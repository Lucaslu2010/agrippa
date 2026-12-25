'use strict';

const {randomUUID} = require('node:crypto');
const {setTimeout:wait} = require('node:timers/promises');
const {demand,fault,orderedEfforts,supportsEffort,modelEfforts} = require('./storage.cjs');

const CODEX = 'https://chatgpt.com/backend-api/codex';
const SIGN_IN = 'https://auth.openai.com';
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const VERSION = /^(?!0\.0\.0$)\d{1,3}\.\d{1,3}\.\d{1,3}$/;
const keyName = id => 'GUARDIAN_HARNESS_' + id.replace(/-/g,'_').toUpperCase() + '_API_KEY';
const clean = (value, limit) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= limit && !/[\r\n\0]/.test(value);
const loopback = url => ['localhost','127.0.0.1','[::1]'].includes(url.hostname);

function endpoint(input) {
  demand(clean(input,2048),'endpoint');
  const url = new URL(input.trim());
  demand(!url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && loopback(url))), 'endpoint');
  return url.toString().replace(/\/+$/,'');
}
function resolveRoute(data,key) {
  if (typeof key !== 'string') return;
  const slash = key.indexOf('/');
  if (slash < 1) return;
  const provider = data.providers.find(p => p.id === key.slice(0,slash) && !p.paused);
  const model = key.slice(slash+1);
  if (!provider?.models.includes(model)) return;
  return {provider,model,key};
}

function executionEffort(data, route) {
  if (!data.preferences.singleModelMode || !route) return;
  const effort = data.preferences.modelEfforts?.[route.key];
  if (supportsEffort(route.provider,route.model,effort)) return effort;
}
function routes(data) {
  const selected = data.preferences.singleModelMode ? [data.preferences.singleModel] : data.modelHierarchy;
  const valid = keys => keys.map(key => resolveRoute(data,key)).filter(Boolean);
  return {execution:valid(selected), approval:valid(data.preferences.approvalReviewerHierarchy)};
}

function composerCodex(data) {
  const {execution,approval} = routes(data);
  const current = [...execution,...approval].find(r => r.provider.adapter === 'openai_codex');
  return current?.provider;
}

function composerRoute(data,vault,key,effort) {
  demand(typeof key === 'string' && typeof effort === 'string','model');
  if (!key) return {};
  const route = resolveRoute(data,key);
  demand(route && (effort === 'default' || supportsEffort(route.provider,route.model,effort)),'model');
  const {provider,model} = route;
  if (provider.adapter === 'openai_codex') {
    demand(composerCodex(data)?.id === provider.id,'subscription');
    return {model,effort,provider:'openai-codex'};
  }
  const keyRecord = provider.hasCredential ? vault.get(provider.id) : null;
  demand(!provider.hasCredential || keyRecord?.apiKey,'vault');
  return {model,effort,provider:'custom',base_url:endpoint(provider.endpoint),
    api_mode:provider.adapter === 'anthropic' ? 'anthropic_messages' : 'chat_completions',
    ...(keyRecord && {api_key:keyRecord.apiKey})};
}

function launchConfig(data, vault) {
  const {execution,approval} = routes(data);
  const secrets = {};
  const granted = new Set();
  function route({provider:p,model}, primary = false) {
    const entry = {[primary ? 'default':'model']:model};
    const credential = p.hasCredential ? vault.get(p.id) : null;
    if (p.hasCredential) demand(credential,'vault');
    if (p.adapter === 'openai_codex') {
      demand(credential?.tokens?.access_token && credential.tokens.refresh_token,'signin');
      granted.add(p.id);
      demand(granted.size === 1,'subscription');
      Object.assign(secrets, {GUARDIAN_HARNESS_CODEX_TOKENS:JSON.stringify(credential.tokens),
        GUARDIAN_HARNESS_CODEX_PROVIDER_ID:p.id,GUARDIAN_HARNESS_CODEX_CREDENTIAL_EPOCH:credential.epoch});
      return {...entry,provider:'openai-codex'};
    }
    const base = endpoint(p.endpoint);
    const key = keyName(p.id);
    if (credential?.apiKey) secrets[key] = credential.apiKey;
    const result = {...entry, provider:'custom', base_url:base, key_env:key};
    if (p.adapter === 'anthropic') result.api_mode = 'anthropic_messages';
    if (!credential) result[loopback(new URL(base)) ? 'agrippa_local' : 'agrippa_no_auth'] = true;
    return result;
  }
  const primary = execution.length ? route(execution[0],true) : {default:'',provider:'auto'};
  const effort = executionEffort(data,execution[0]);
  if (effort !== undefined) primary.agrippa_reasoning_effort = effort;
  const proposal = {
    toolsets:['agrippa-cli'],agrippa_capabilities:data.capabilities,
    approvals:{mode:data.preferences.autoMode && approval.length ? 'smart':'manual'},
    model:primary,
    fallback_providers:execution.slice(1).map(item => route(item)),
    auxiliary:{title_generation:{enabled:false},approval:{...(approval.length ? route(approval[0]) : {model:'',provider:'auto'}),
      timeout:30, fallback_chain:approval.slice(1).map(item => route(item))}},
  };
  return {proposal,secrets};
}

function editRoutes(data, action, payload) {
  const pref = data.preferences;
  const key = payload.model;
  if (action === 'model.effort') {
    const route = pref.singleModelMode && key === pref.singleModel && resolveRoute(data,key);
    demand(route,'model');
    const {effort} = payload;
    if (effort === 'default') delete pref.modelEfforts[key];
    else {
      demand(supportsEffort(route.provider,route.model,effort),'model');
      pref.modelEfforts[key] = effort;
    }
    return;
  }
  if (action === 'model.select') {
    demand(typeof payload.single === 'boolean');
    if (payload.single) {
      if (key) demand(resolveRoute(data,key),'model');
      pref.singleModel = key || resolveRoute(data,pref.singleModel)?.key || routes(data).execution[0]?.key || null;
    } else if (!data.modelHierarchy.length && resolveRoute(data,pref.singleModel)) {
      data.modelHierarchy.push(pref.singleModel);
    }
    pref.singleModelMode = payload.single;
    return;
  }
  const keys = action.startsWith('approvalReviewer.') ? pref.approvalReviewerHierarchy : data.modelHierarchy;
  const operation = action.split('.')[1];
  if (operation === 'enable') {
    demand(resolveRoute(data,key),'model');
    if (!keys.includes(key)) {
      const index = payload.index;
      keys.splice(Number.isInteger(index) && index >= 0 ? index : keys.length,0,key);
    }
  } else if (operation === 'disable') {
    if (keys.includes(key)) keys.splice(keys.indexOf(key),1);
  } else if (operation === 'reorder') {
    const {from,to} = payload;
    demand([from,to].every(n => Number.isInteger(n) && n >= 0 && n < keys.length));
    keys.splice(to,0,keys.splice(from,1)[0]);
  } else throw fault('invalid');
}

async function responseJSON(url, options = {}) {
  const response = await fetch(url, {redirect:'error', signal:AbortSignal.timeout(20000), ...options});
  if (!response.ok) {
    await response.body?.cancel();
    throw Object.assign(fault('catalog'), {status:response.status});
  }
  let length = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    length += chunk.length;
    demand(length <= 4 * 1024 * 1024, 'catalog');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function catalog(provider, credential, version, request = responseJSON) {
  const headers = {Accept:'application/json'};
  let url = endpoint(provider.endpoint) + '/models';
  const codex = provider.adapter === 'openai_codex';
  if (codex) {
    demand((version === '0.0.0' || VERSION.test(version)) && credential?.tokens?.access_token, 'signin');
    url = CODEX + '/models?client_version=' + version;
    headers.Authorization = 'Bearer ' + credential.tokens.access_token;
    headers.originator = 'codex_cli_rs';
    try {
      const claims = JSON.parse(Buffer.from(credential.tokens.access_token.split('.')[1],'base64url'));
      const account = claims['https://api.openai.com/auth']?.chatgpt_account_id;
      if (clean(account,160)) headers['ChatGPT-Account-Id'] = account;
    } catch { /* Some access grants are opaque. */ }
  } else if (provider.adapter === 'anthropic') {
    headers['anthropic-version'] = '2023-06-01';
    if (credential?.apiKey) headers['x-api-key'] = credential.apiKey;
  } else if (credential?.apiKey) headers.Authorization = 'Bearer ' + credential.apiKey;
  const reply = await request(url,{headers});
  const entries = codex ? reply.models : reply.data;
  demand(Array.isArray(entries) && entries.length <= 12000, 'catalog');
  const models = new Set(), reasoningLevels = [];
  for (const item of entries) {
    if (codex && ['hide','hidden'].includes(String(item?.visibility).trim().toLowerCase())) continue;
    const model = codex ? item?.slug : item?.id;
    demand(clean(model,512),'catalog');
    if (models.has(model)) continue;
    models.add(model);
    const levels = Array.isArray(item.supported_reasoning_levels) ? item.supported_reasoning_levels : item.supported_reasoning_efforts;
    if (Array.isArray(levels)) {
      reasoningLevels.push([model,orderedEfforts(levels.map(level => typeof level === 'string' ? level : level?.effort))]);
    }
  }
  return {models:[...models],reasoningLevels:reasoningLevels.length ? Object.fromEntries(reasoningLevels) : undefined};
}

class Providers {
  constructor({data, vault, ui, commit, publish, idle, restart, external, report, request = responseJSON}) {
    Object.assign(this,{data,vault,ui,commit,publish,idle,restart,external,report,request});
    this.signins = new Map();
    this.loginCodes = new Map();
    Object.assign(ui,{modelRefresh:{},modelComparison:{}});
  }
  list() {
    return this.data.providers.map(p => ({...p,authCode:this.loginCodes.get(p.id),
      hasCredential:this.vault.status === 'ready' ? !!this.vault.get(p.id) : !!p.hasCredential}));
  }
  missingCredential() {
    const {execution,approval} = routes(this.data);
    return [...execution,...approval].find(({provider:p}) => p.hasCredential &&
      (this.vault.status !== 'ready' || !this.vault.get(p.id)))?.provider;
  }
  ready() {
    demand(routes(this.data).execution.length,'model');
    demand(!this.missingCredential(),'vault');
  }
  provider(id) {
    const p = this.data.providers.find(p => p.id === id);
    demand(p,'provider');
    return p;
  }
  async rotate({provider_id:id,credential_epoch:epoch,tokens}) {
    const current = this.vault.get(id);
    if (current && current.epoch === epoch && tokens?.access_token && tokens.refresh_token &&
        this.data.providers.some(p => p.id === id && p.adapter === 'openai_codex')) {
      await this.vault.put(id,{epoch,tokens});
    }
  }
  version() {
    if (this.lookup) return this.lookup;
    this.ui.codexVersion = {status:'pending'};
    this.publish();
    this.lookup = this.request('https://api.github.com/repos/openai/codex/releases/latest')
      .then(result => {
        const version = String(result.tag_name).replace(/^(rust-v|v)/,'');
        demand(VERSION.test(version) && !result.prerelease && !result.draft, 'catalog');
        this.ui.codexVersion = {status:'success',version};
        return version;
      }).catch(() => {
        this.ui.codexVersion = {status:'error',message:'Could not check the latest version.'};
        throw fault('catalog');
      }).finally(() => { this.lookup = null; this.publish(); });
    return this.lookup;
  }
  async refresh(p) {
    if (p.paused || this.ui.modelRefresh[p.id]?.status === 'pending') return;
    const pending = this.ui.modelRefresh[p.id] = {status:'pending'};
    this.publish();
    const current = () => this.data.providers.includes(p) && !p.paused && this.ui.modelRefresh[p.id] === pending;
    try {
      const version = p.adapter === 'openai_codex' ? await this.version() : null;
      const credential = p.hasCredential ? this.vault.get(p.id) : null;
      demand(!p.hasCredential || credential,'vault');
      const catalogData = await catalog(p, credential, version, this.request);
      if (!current()) return;
      demand(catalogData.models.length > 0,'catalog');
      const update = {...catalogData,lastRefresh:new Date().toISOString()};
      const providers = this.data.providers.map(v => v === p ? {...p,...update} : v);
      const preferences = {...this.data.preferences,modelEfforts:modelEfforts(this.data.preferences.modelEfforts,providers)};
      const candidate = {...this.data,providers,preferences};
      const previous = routes(this.data), next = routes(candidate);
      const keys = routes => JSON.stringify(routes.map(route => route.key));
      const changed = keys(previous.execution) !== keys(next.execution) || keys(previous.approval) !== keys(next.approval) ||
        executionEffort(this.data,previous.execution[0]) !== executionEffort(candidate,next.execution[0]);
      if (changed) this.idle();
      Object.assign(pending,{status:'success',message:'Catalog received.'});
      this.commit(candidate,changed,() => {
        Object.assign(p,update);
        if (!p.reasoningLevels) delete p.reasoningLevels;
        this.data.preferences = preferences;
      });
    } catch (e) {
      if (current()) {
        this.ui.modelRefresh[p.id] = {status:'error',message:e.code === 'busy'
          ? 'Finish running work before refreshing the catalog.' : 'Could not refresh models. Check the endpoint and credentials.'};
        this.publish();
      }
    }
  }
  async compare(p,version) {
    demand(p.adapter === 'openai_codex' && VERSION.test(version) && !p.paused);
    const result = this.ui.modelComparison[p.id] = {status:'pending'};
    this.publish();
    try {
      const baseline = '0.0.0';
      await Promise.all([['baseline',baseline],['candidate',version]].map(async ([side,v]) => {
        result[side] = {status:'pending',version:v};
        try {
          const {models} = await catalog(p, this.vault.get(p.id), v, this.request);
          result[side] = {status:'success',models,version:v,message:'Catalog received.'};
        } catch { result[side] = {status:'error',version:v,message:'Could not fetch models.'}; }
        this.publish();
      }));
      result.status = ['baseline','candidate'].every(k => result[k].status === 'success') ? 'success':'error';
    } catch { result.status = 'error'; }
    this.publish();
  }

  async connect(p) {
    demand(p.adapter === 'openai_codex' && !p.paused);
    this.signins.get(p.id)?.abort();
    const controller = new AbortController();
    this.signins.set(p.id,controller);
    const {signal} = controller;
    const post = (endpoint,values) => this.request(SIGN_IN + '/api/accounts/deviceauth/' + endpoint, {
      headers:{'Content-Type':'application/json'}, method:'POST', body:JSON.stringify(values),
      signal:AbortSignal.any([signal, AbortSignal.timeout(15000)])});
    try {
      const grant = await post('usercode',{client_id:CLIENT_ID});
      demand(clean(grant.user_code,100) && clean(grant.device_auth_id,2048),'signin');
      if (signal.aborted) return;
      this.loginCodes.set(p.id,grant.user_code);
      this.publish();
      await this.external(SIGN_IN + '/codex/device');
      const until = Date.now() + 15 * 60000;
      while (Date.now() < until) {
        await wait(Math.min(30,Math.max(5,Number(grant.interval) || 5)) * 1000,undefined,{signal});
        let response;
        try { response = await post('token',{device_auth_id:grant.device_auth_id,user_code:grant.user_code}); }
        catch (e) { if ([403,404].includes(e.status)) continue; throw e; }
        demand(response?.authorization_code && response.code_verifier,'signin');
        const tokens = await this.request(SIGN_IN + '/oauth/token',{method:'POST',
          body:new URLSearchParams({client_id:CLIENT_ID,grant_type:'authorization_code',code:response.authorization_code,
            redirect_uri:SIGN_IN + '/deviceauth/callback',code_verifier:response.code_verifier})});
        if (signal.aborted) return;
        demand(tokens.access_token && tokens.refresh_token,'signin');
        this.idle();
        await this.vault.put(p.id,{epoch:randomUUID(),tokens});
        if (signal.aborted) return;
        p.hasCredential = true;
        this.restart();
        this.commit();
        await this.refresh(p);
        return;
      }
      throw fault('signin');
    } catch {
      if (!signal.aborted) this.report('provider.connect',fault('signin'));
    } finally {
      if (this.signins.get(p.id) === controller) {
        this.signins.delete(p.id);
        this.loginCodes.delete(p.id);
        this.publish();
      }
    }
  }

  async action(action, payload) {
    const data = this.data;
    if (action === 'models.refresh') return Promise.all(data.providers.map(p => this.refresh(p)));
    if (action === 'codex.version.refresh') return this.version();
    if (action === 'provider.create') {
      const {title,apiKey,adapter} = payload;
      demand(clean(title,160) && ['openai_codex','openai_compatible','anthropic'].includes(adapter));
      const subscription = adapter === 'openai_codex';
      const p = {id:randomUUID(),kind:subscription ? 'subscription':'api',adapter,title:title.trim(),
        endpoint:subscription ? CODEX : endpoint(payload.endpoint),paused:false,models:[],lastRefresh:'Not refreshed'};
      if (!subscription && apiKey) {
        demand(clean(apiKey,131072));
        await this.vault.put(p.id,{apiKey});
        p.hasCredential = true;
      }
      data.providers.push(p);
      this.commit();
      if (subscription) void this.connect(p);
      else await this.refresh(p);
      return;
    }
    const p = this.provider(payload.id);
    if (action === 'provider.refresh') return this.refresh(p);
    if (action === 'provider.compareModels') return this.compare(p,payload.version);
    if (action === 'provider.rename') {
      demand(clean(payload.title,160));
      p.title = payload.title.trim();
      this.commit();
      return;
    }
    this.idle();
    this.signins.get(p.id)?.abort();
    delete this.ui.modelRefresh[p.id];
    if (action === 'provider.connect') { demand(!p.paused && p.adapter === 'openai_codex'); void this.connect(p); return; }
    if (action === 'provider.pause') p.paused = !p.paused;
    else if (action === 'provider.credentials') {
      demand(p.kind === 'api' && clean(payload.apiKey,131072));
      await this.vault.put(p.id,{apiKey:payload.apiKey});
      p.hasCredential = true;
    } else if (action === 'provider.delete') {
      if (p.hasCredential) await this.vault.put(p.id,null);
      const keep = key => !key?.startsWith(p.id + '/');
      data.providers = data.providers.filter(other => other !== p);
      data.modelHierarchy = data.modelHierarchy.filter(keep);
      const pref = data.preferences;
      pref.approvalReviewerHierarchy = pref.approvalReviewerHierarchy.filter(keep);
      pref.modelEfforts = Object.fromEntries(Object.entries(pref.modelEfforts).filter(([key]) => keep(key)));
      if (!keep(pref.singleModel)) pref.singleModel = null;
      delete this.ui.modelComparison[p.id];
    } else throw fault('invalid');
    this.restart();
    this.commit();
    if (action === 'provider.credentials') await this.refresh(p);
  }
}
module.exports = {composerRoute,Providers,editRoutes,executionEffort,launchConfig,routes,resolveRoute,catalog,endpoint};
