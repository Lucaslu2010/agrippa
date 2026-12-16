'use strict';

// The renderer supplies only a destination, source IDs and a password. Provider
// credentials stay on the private host/helper pipe, including during import.
const {randomUUID} = require('node:crypto');
const {demand,fault,orderedEfforts} = require('./storage.cjs');
const {endpoint} = require('./providers.cjs');

const CODEX = 'https://chatgpt.com/backend-api/codex';
const tokenFields = ['access_token','refresh_token','id_token','token_type','scope','expires_in','expires_at','last_refresh'];
const limits = Object.freeze({count:128, bytes:1024*1024});
const allowed = ['openai_compatible','anthropic','openai_codex'];
const validText = (s,n) => typeof s === 'string' && !!s.trim() && s.length <= n && !/[\x00-\x1f\x7f]/.test(s);

function oauth(tokens) {
  demand(validText(tokens?.access_token,131072) && validText(tokens.refresh_token,131072),'model_invalid');
  return Object.fromEntries(tokenFields.filter(k=>typeof tokens[k] === 'string' || typeof tokens[k] === 'number')
    .map(k=>[k,tokens[k]]));
}
function config(item) {
  demand(allowed.includes(item?.adapter) && validText(item.title,160) && typeof item.paused === 'boolean' &&
    Array.isArray(item.models) && item.models.length<=12000 && item.models.every(m=>validText(m,512)),'model_invalid');
  let url;
  try { url=endpoint(item.endpoint); } catch { throw fault('model_endpoint'); }
  demand(item.adapter!=='openai_codex' || url===CODEX,'model_endpoint');
  const out = {adapter:item.adapter,title:item.title.trim(),endpoint:url,paused:item.paused,models:[...item.models]};
  if (item.reasoningLevels) {
    const names=new Set(out.models);
    out.reasoningLevels=Object.fromEntries(Object.entries(item.reasoningLevels)
      .filter(([name,levels])=>names.has(name) && Array.isArray(levels))
      .map(([name,levels])=>[name,orderedEfforts(levels)]));
  }
  return out;
}

function packageModels(app,ids) {
  demand(Array.isArray(ids) && ids.length && ids.length<=limits.count &&
    new Set(ids).size===ids.length,'model_invalid');
  const providers=ids.map(id=>{
    const p=app.data.providers.find(item=>item.id===id);
    demand(p && id!=='account' && !app.providers.signins.has(id),'model_changed');
    const out=config(p);
    const secret=app.vault.get(p.id);
    if (p.adapter==='openai_codex') out.tokens=oauth(secret?.tokens);
    else if (secret?.apiKey) out.apiKey=secret.apiKey;
    else demand(!p.hasCredential,'model_vault');
    return out;
  });
  const bundle={version:1,providers};
  demand(Buffer.byteLength(JSON.stringify(bundle))<=limits.bytes,'model_large');
  return bundle;
}

// A matching endpoint alone is not a duplicate. Two subscriptions or API
// accounts can legitimately use the same endpoint and display name.
function sameProvider(provider,local,incoming,secret) {
  if (provider.adapter!==incoming.adapter) return false;
  try { if (endpoint(provider.endpoint)!==incoming.endpoint) return false; } catch {return false;}
  if (incoming.adapter==='openai_codex')
    return !!local?.tokens && (local.tokens.access_token===secret.tokens.access_token ||
      local.tokens.refresh_token===secret.tokens.refresh_token);
  return local?.apiKey===secret?.apiKey && (!provider.hasCredential || !!local);
}
async function importModels(app,bundle,current) {
  demand(bundle?.version===1 && Array.isArray(bundle.providers) && bundle.providers.length &&
    bundle.providers.length<=limits.count,'model_invalid');
  demand(!app.vault.transient && app.vault.status==='ready','vault');
  const added=[], secrets=new Map();
  const original=app.data.providers.slice();
  const existing=original.map(p=>[p,app.vault.get(p.id)]);
  for (const item of bundle.providers) {
    const metadata=config(item);
    const subscription=metadata.adapter==='openai_codex';
    let secret;
    if (subscription) {
      demand(item.apiKey==null,'model_invalid');
      secret={epoch:randomUUID(),tokens:oauth(item.tokens)};
    } else {
      demand(item.tokens==null,'model_invalid');
      if (item.apiKey!=null) {
        demand(validText(item.apiKey,131072),'model_invalid');
        secret={apiKey:item.apiKey};
      }
    }
    if (existing.some(([p,v])=>sameProvider(p,v,metadata,secret))) continue;
    const prefix=metadata.title;
    let suffix=2;
    while (existing.some(([p])=>p.title===metadata.title)) {
      const n=' ('+(suffix++)+')';
      const clipped=prefix.slice(0,160-n.length).replace(/[\uD800-\uDBFF]$/,'');
      metadata.title=clipped+n;
    }
    const p={...metadata,id:randomUUID(),kind:subscription?'subscription':'api',
      lastRefresh:'Not refreshed',hasCredential:!!secret};
    if (secret) secrets.set(p.id,secret);
    existing.push([p,secret]);
    added.push(p);
  }
  demand(current(),'model_offline');
  if (added.length) await app.vault.addProviders(secrets,()=>{
    demand(current() && !app.store.locked,'model_offline');
    demand(original.length===app.data.providers.length &&
      original.every((p,i)=>app.data.providers[i]===p),'model_busy');
    const providers=original.concat(added);
    app.store.save({...app.data,providers});
    app.data.providers=providers;
  });
  return {added:added.length,skipped:bundle.providers.length-added.length};
}

class ModelSync {
  constructor(app) { this.app=app; }
  clear() {
    this.app.ui.modelSync=null;
    this.app.ui.modelsReceived=null;
  }
  valid(device,account,peer) {
    const app=this.app;
    return !!device && device===app.network.device && !app.closed && !app.store.locked &&
      !app.ui.transition.pending && app.data.mode==='connected' && app.ui.agrippa.status==='online' &&
      !app.ui.agrippa.upgrade_required && !!account && app.account?.account_id===account.account_id &&
      app.account?.device_id===account.device_id && peer!==account.device_id &&
      app.ui.agrippa.devices.some(d=>d.id===peer && d.online===true);
  }
  async send(device,p) {
    const app=this.app, account=app.account;
    const to=p.device_id, ids=p.provider_ids;
    demand(typeof p.operation_id==='string' && /^[a-f0-9-]{36}$/i.test(p.operation_id) && !this.sending,'busy');
    const progress=this.sending={deviceID:to,operationID:p.operation_id,status:'checking'};
    app.ui.modelSync=progress;
    app.publish();
    try {
      demand(this.valid(device,account,to) && p.account_id===account.account_id,'model_offline');
      demand(app.vault.status==='ready','model_vault');
      demand(typeof p.password==='string' && p.password.length>0 && p.password.length<=128,'model_password');
      const auth=device.command('model_sync_authorize',{to,password:p.password});
      p.password='';
      const {permit}=await auth;
      demand(this.valid(device,account,to) && typeof permit==='string','model_offline');
      const bundle=packageModels(app,ids);
      progress.status='sending';
      app.publish();
      const result=await device.command('model_sync_send',{to,permit,package:bundle});
      demand(result && [result.added,result.skipped].every(n=>Number.isInteger(n)&&n>=0) &&
        result.added+result.skipped===bundle.providers.length,'model_failed');
      Object.assign(progress,{status:'saved',added:result.added,skipped:result.skipped});
    } catch (e) {
      const code=e?.code;
      progress.code=/^model_[a-z_]{1,32}$/.test(code) ? code :
        code==='vault'?'model_vault':code==='timeout'?'model_timeout':'model_network';
      progress.status='error';
    } finally {
      p.password='';
      this.sending=null;
      app.publish();
    }
  }
  async receive(device,event) {
    const app=this.app, peer=event.from, account=app.account;
    const current=()=>this.valid(device,account,peer) && event.device_id===account.device_id && event.account_id===account.account_id;
    let result={status:'failed',added:0,skipped:0};
    try {
      demand(current(),'model_offline');
      const outcome=await importModels(app,event.package,current);
      result={...outcome,status:'saved'};
      if (!this.sending && app.ui.modelSync?.deviceID===peer) app.ui.modelSync=null;
      app.ui.modelsReceived={deviceID:peer,...outcome};
    } catch(e) {
      if (e.code==='vault') result.status='vault';
      if (e.code==='model_busy') result.status='busy';
      if (e.code==='model_invalid' || e.code==='model_endpoint') result.status='invalid';
    }
    if (device!==app.network.device || app.closed) return;
    await device.command('model_sync_receipt',{receipt:event.receipt,...result}).catch(()=>{});
    app.publish();
  }
}
module.exports = {ModelSync,packageModels,importModels};
