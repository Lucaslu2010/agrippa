'use strict';

const {createHash,randomUUID} = require('node:crypto');
const {isAbsolute,join,sep} = require('node:path');
const {demand,session,supportsEffort} = require('./storage.cjs');
const {routes,resolveRoute,editRoutes} = require('./providers.cjs');
const {complete,newID} = require('./conversations.cjs');
const {select} = require('./library.cjs');
const {effortLevels} = require('../GuardianUI/effort.js');

const fields = new Set(['id','name','interval','source','prompt','model','effort','enabled','field',
  'budget','contains','deadline','timezone','workspace']);
const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const active = app => !app.closed && app.desktop.active===app && !app.store.locked &&
  app.ui.mode === 'connected' && app.ui.agrippa.status === 'online' &&
  app.history.companionEnabled !== false && !!app.account && !app.ui.transition.pending;
const managed = app => active(app) && app.history.remoteManagement === true;
function capabilities(app) {
  return [...(managed(app) ? ['settings.read','settings.patch'] : []), ...(active(app) ? ['notice.open'] : [])];
}

function validateWatches(data,items,old=null) {
  demand(Array.isArray(items) && items.length<=32 && Buffer.byteLength(JSON.stringify(items))<=24000);
  const seen = new Set();
  for (const item of items) {
    demand(item && Object.entries(item).every(([k,v])=>fields.has(k) && typeof v==='string' && v.length<=2048));
    const {id,name,interval,source,model,effort,enabled,workspace}=item;
    demand(newID(id) && !seen.has(id) && name?.trim() && name.length<=100 && source &&
      ['true','false'].includes(enabled) && typeof item.prompt==='string' && typeof model==='string');
    seen.add(id);
    const prev=old?.find(x=>x.id===id);
    if (source.startsWith('https://')) {
      const url=new URL(source);
      demand(!url.username && !url.password && !url.port && !url.hash &&
        ![...url.searchParams.keys()].some(key=>/password|secret|token|auth|key|signature|credential/i.test(key)));
    } else demand(isAbsolute(source) && (!old || prev?.source===source));
    demand(!workspace || isAbsolute(workspace) && (!old || prev?.workspace===workspace));
    if (old && prev && !prev.source.startsWith('https://')) {
      for (const key of fields) if (!['name','interval','timezone','enabled'].includes(key)) demand(prev[key]===item[key]);
    }
    demand(/^(?:[1-9]\d{0,4}[mhd]|(?:[01]\d|2[0-3]):[0-5]\d)$/.test(interval));
    if (!interval.includes(':')) demand(parseInt(interval)*({m:1,h:60,d:1440})[interval.at(-1)]<=366*1440);
    if (item.budget) demand(/^\d+$/.test(item.budget) && +item.budget>0 && +item.budget<=288);
    if (item.timezone) new Intl.DateTimeFormat('en',{timeZone:item.timezone});
    if (item.deadline) demand(Number.isFinite(Date.parse(item.deadline)) && /(?:Z|[+-]\d\d:\d\d)$/.test(item.deadline));
    if (model && enabled==='true') {
      const route=resolveRoute(data,model);
      demand(route && (effort==='default' || supportsEffort(route.provider,route.model,effort)),'model');
    }
  }
  return items;
}

function settings(app) {
  const {data,history}=app, p=data.preferences;
  const route=routes(data).execution[0];
  const models = {};
  for (const provider of data.providers.filter(p=>!p.paused))
    for (const m of provider.models) models[provider.id+'/'+m]=(provider.title || provider.id)+' / '+m;
  const values={singleModel:p.singleModelMode ? route?.key || '' : '',
    effort:route && p.singleModelMode ? p.modelEfforts[route.key] || 'default':'default',
    notifications:String(p.notifications),watches:JSON.stringify(history.watches || [])};
  if (history.remoteApproval===true)
    Object.assign(values,{autoMode:String(p.autoMode),commandReviewerModel:p.approvalReviewerHierarchy[0] || ''});
  const revision=fingerprint([app.ui.runtimeOwner,values,data.modelHierarchy,models,history.settingsNonce]);
  return {revision,models,values,editable:Object.keys(values),efforts:route ? effortLevels(route.provider,route.model) : []};
}

function install(app,next,patch={},restart=false) {
  const key=app.ui.runtimeOwner;
  demand(key && app.data.profiles[key]===app.history,'changed');
  const data={...app.data,...patch,profiles:{...app.data.profiles,[key]:next}};
  app.commit(data,restart,()=>{
    Object.assign(app.data,patch);
    Object.assign(app.history,next);
  });
}

function withWatches(history,items) {
  const states={},repairs={},issues={...history.issues};
  for (const item of items) {
    const prev=history.watches?.find(w=>w.id===item.id);
    if (!prev) continue;
    const same=Object.keys(item).every(k=>item[k]===prev[k]) && Object.keys(prev).length===Object.keys(item).length;
    if (same && history.repairs?.[item.id]) repairs[item.id]=history.repairs[item.id];
    if (!history.watchStates?.[item.id]) continue;
    if (same) states[item.id]=history.watchStates[item.id];
    else if (prev.source===item.source) {
      const state={...history.watchStates[item.id],next:0};
      delete state.digest;
      states[item.id]=state;
    }
  }
  for (const previous of Object.values(history.watchStates || {})) {
    if (previous.status!=='running') continue;
    const issue=issues[previous.issueID];
    if (!issue || states[issue.watchID]===previous) continue;
    const blocked={status:'blocked',error:'repair_unconfirmed',seq:previous.seq+1};
    issues[issue.issueID]={...issue,...blocked};
    if (states[issue.watchID]) Object.assign(states[issue.watchID],blocked);
  }
  return {...history,watches:items,watchStates:states,repairs,issues,settingsNonce:randomUUID()};
}

function validateRule(app,watch,rule) {
  const keys=['id','model','effort','prompt','notes','target','before','after','expires'];
  demand(watch && rule && Object.keys(rule).length===keys.length &&
    keys.every(k=>typeof rule[k]==='string' && rule[k].length<=2048));
  demand(newID(rule.id) && Date.parse(rule.expires)>Date.now() && rule.prompt.trim() &&
    watch.enabled==='true' && !watch.model && !watch.field && !watch.deadline && watch.workspace &&
    rule.target.split(sep).every(k=>k && !k.startsWith('.')) && !isAbsolute(rule.target) &&
    join(watch.workspace,rule.target)===watch.source && rule.before && rule.before===watch.contains &&
    rule.after && !rule.after.includes(rule.before));
  const route=resolveRoute(app.data,rule.model);
  demand(route && (rule.effort==='default' || supportsEffort(route.provider,route.model,rule.effort)),'model');
}

function ownership(app,issue) {
  const row=app.history.sessions.find(r=>r.id===issue.conversationID);
  const logical=row?.logicalSessionID || issue.logicalSessionID;
  if (!logical) return {};
  const lease=app.ui.guardian?.sessions?.find(x=>x.logical_session_id===logical);
  if (!row || row.logicalSessionID!==logical || row.syncAccountID!==app.account?.account_id ||
      issue.logicalSessionID && issue.logicalSessionID!==logical || !lease?.lease_active ||
      lease.owner_device!==app.account?.device_id || !(lease.lease_expires_at_ms>Date.now()) || !(lease.epoch>0)) return null;
  return {logical_session_id:logical,epoch:lease.epoch};
}

function configure(app,req) {
  if (!managed(app)) return {error:'forbidden'};
  const current=settings(app);
  if (req.action==='settings.read') return {settings:current};
  const {operationID,expectedRevision,changes}=req;
  if (!newID(operationID)) return {error:'invalid'};
  const receipts=app.history.settingsReceipts || [];
  const last=receipts.find(x=>x.id===operationID);
  if (req.action==='settings.result') return last ? {settings:current} : {error:'unknown'};
  if (req.action!=='settings.patch' || !changes || !Object.keys(changes).length ||
      !Object.entries(changes).every(([k,v])=>current.editable.includes(k) && typeof v==='string')) return {error:'forbidden'};
  const digest=fingerprint([expectedRevision,Object.entries(changes).sort()]);
  if (last) return last.digest===digest ? {settings:current} : {error:'conflict'};
  if (expectedRevision!==current.revision) return {error:'conflict',settings:current};
  try {
    const restart=Object.keys(changes).some(k=>!['watches','notifications'].includes(k));
    if (restart) app.desktop.idle();
    const preferences=structuredClone(app.data.preferences);
    const data={...app.data,preferences};
    if ('singleModel' in changes) {
      demand(changes.singleModel,'model');
      editRoutes(data,'model.select',{single:true,model:changes.singleModel});
    }
    if ('effort' in changes) editRoutes(data,'model.effort',{model:preferences.singleModel,effort:changes.effort});
    for (const key of ['autoMode','notifications']) if (key in changes) {
      demand(['true','false'].includes(changes[key]));
      preferences[key]=changes[key]==='true';
    }
    if ('commandReviewerModel' in changes) {
      const k=changes.commandReviewerModel;
      demand(!k || resolveRoute(data,k),'model');
      preferences.approvalReviewerHierarchy=k?[k]:[];
    }
    let next={...app.history,settingsNonce:randomUUID(),settingsReceipts:[...receipts.slice(-63),{id:operationID,digest}]};
    if ('watches' in changes) {
      demand(!app.heartbeat.applying.size,'busy');
      next=withWatches(next,validateWatches(data,JSON.parse(changes.watches),app.history.watches || []));
    }
    install(app,next,{preferences},restart);
    return {settings:settings(app)};
  } catch (error) { return {error:error.code || 'invalid'}; }
}

class Heartbeat {
  constructor(app) {
    this.app=app;
    this.running=new Set();
    this.applying=new Set();
    this.bindings=new WeakMap();
  }
  start() {
    if (this.timer) clearInterval(this.timer);
    this.timer=setInterval(()=>this.tick(),15000);
    this.timer.unref();
  }
  stop() { clearInterval(this.timer); }
  tick() {
    const app=this.app;
    if (app.closed || app.desktop.active!==app || app.store.locked || !app.ui.runtimeOwner ||
        app.ui.transition.pending || app.ui.mode==='connected' && !app.account) return;
    for (const watch of app.history.watches || []) {
      if (watch.enabled!=='true') continue;
      const state=app.history.watchStates?.[watch.id];
      if (!state?.next || state.next<=Date.now()) {
        void this.run(watch).catch(e=>app.report('heartbeat.run',e));
      }
    }
    void this.flush();
    void this.restoreBindings();
  }
  async restoreBindings() {
    const app=this.app, history=app.history;
    if (this.restoring || !active(app) || !history.watchSharing) return;
    this.restoring=true;
    try {
      for (const row of history.sessions) {
        if (!(row.syncIncoming || row.noticeRecovery) || row.archived || !row.logicalSessionID || !row.canonicalBinding) continue;
        const link={conversationID:row.id,logicalSessionID:row.logicalSessionID};
        const lease=ownership(app,link);
        if (!lease || this.bindings.get(row)===lease.epoch) continue;
        const binding=row.canonicalBinding;
        const current=()=>active(app) && app.history===history && history.watchSharing &&
          history.sessions.includes(row) && !row.archived && row.canonicalBinding===binding &&
          ownership(app,link)?.epoch===lease.epoch;
        const notices=[];
        let cursor;
        do {
          if (!current()) return;
          const page=await app.network.sync(app.account,'notice.bindings',{...lease,...(cursor && {before_cursor:cursor})});
          if (!current() || !Array.isArray(page.notices)) return;
          notices.push(...page.notices);
          if (!page.more) break;
          if (!Number.isSafeInteger(page.before_cursor) || page.before_cursor<=0 ||
              cursor && page.before_cursor>=cursor) return;
          cursor=page.before_cursor;
        } while (true);
        for (const notice of notices) {
          const {notice_id:noticeID,issue_id:issueID,seq,status,created_ms:created}=notice;
          if (!newID(noticeID) || !newID(issueID) || !Number.isSafeInteger(seq) || seq<1 ||
              !Number.isSafeInteger(created) || !['open','running','blocked','verifying','resolved'].includes(status)) continue;
          const old=history.issues?.[issueID];
          if (old && (old.conversationID!==row.id || old.noticeID!==noticeID || old.seq>seq)) continue;
          const issue={...link,issueID,noticeID,seq,status,created,published:seq,name:row.title,
            summary:app.t('See the restored conversation for evidence.','巡检依据见已接手的会话。')};
          // Restore only the reference. Grants and local path mappings never migrate.
          row.issueID=issueID;
          install(app,{...history,issues:{...history.issues,[issueID]:issue}});
        }
        this.bindings.set(row,lease.epoch);
      }
    } catch { /* Reconcile on the next tick, without creating a fallback conversation. */ }
    finally { this.restoring=false; }
  }
  async run(watch) {
    const app=this.app, history=app.history;
    const id=watch.id;
    if (this.running.has(id)) return;
    this.running.add(id);
    const current=()=>!app.closed && !app.store.locked && !app.ui.transition.pending &&
      app.history===history && history.watches.includes(watch) && app.desktop.active===app;
    try {
      const previous=history.watchStates?.[id] || {};
      let state;
      try {
        const engine=await app.runtime();
        if (!current()) return;
        const route=watch.model ? app.composerRoute(watch.model,watch.effort) : undefined;
        const result=await engine.call('agrippa.watch.check',{watch,previous,route});
        demand(result.state && Number.isSafeInteger(result.state.next));
        state=result.state;
      } catch {
        state={...previous,checked:Date.now(),next:Date.now()+60000,error:'check_failed'};
      }
      if (!current()) return;
      const changed=state.issueID && (state.issueID!==previous.issueID || state.seq!==previous.seq);
      const next={...history,watchStates:{...history.watchStates,[id]:state}};
      if (changed) {
        const prior=history.issues?.[state.issueID];
        next.issues={...history.issues,[state.issueID]:{...prior,...state,watchID:id,name:watch.name,
          workspace:watch.workspace || '',source:watch.source}};
      }
      install(app,next);
      const fresh=changed && state.issueID!==previous.issueID;
      if (fresh && state.status==='open' && history.repairs?.[id] && app.data.preferences.autoMode)
        await this.repair(watch,history.repairs[id],state,current);
      if (fresh && current() && app.data.preferences.notifications && history.issues?.[state.issueID]?.status!=='resolved')
        app.host.notify?.(app.t('Heartbeat needs attention','Heartbeat 有新提醒'),()=>{
          if (current()) return this.open({issueID:state.issueID});
        });
      await this.flush();
    } finally { this.running.delete(id); }
  }
  async repair(watch,rule,state,current) {
    const app=this.app,history=app.history,id=watch.id,issueID=state.issueID;
    const running={...state,status:'running',seq:state.seq+1};
    const save=value=>install(app,{...history,watchStates:{...history.watchStates,[id]:value},
      issues:{...history.issues,[issueID]:{...history.issues[issueID],...value}}});
    const owner=ownership(app,history.issues[issueID]);
    const check=()=>{
      demand(current() && history.repairs?.[id]===rule && app.data.preferences.autoMode &&
        (app.ui.mode==='localOnly' || app.account && app.ui.agrippa.status==='online') &&
        history.watchStates[id]===running && owner &&
        fingerprint(ownership(app,history.issues[issueID]))===fingerprint(owner));
      validateRule(app,watch,rule);
    };
    if ((running.calls || 0)>=Number(watch.budget || 24)) {
      save({...running,status:'blocked',error:'budget_exhausted'});
      return;
    }
    running.calls=(running.calls || 0)+1;
    save(running);
    let result;
    try {
      const engine=await app.runtime();
      check();
      const route=app.composerRoute(rule.model,rule.effort);
      const params={watch,rule,previous:running};
      const {ticket}=await engine.call('agrippa.watch.prepare',{...params,route});
      check();
      demand(ticket && fingerprint(app.composerRoute(rule.model,rule.effort))===fingerprint(route));
      this.applying.add(id);
      const reply=await engine.call('agrippa.watch.apply',{...params,ticket});
      demand(reply.state?.issueID===issueID && reply.state.seq===running.seq+1 &&
        ['resolved','blocked'].includes(reply.state.status));
      result=reply.state;
    } catch {
      result={...running,status:'blocked',error:'repair_unconfirmed',seq:running.seq+1};
    } finally { this.applying.delete(id); }
    if (app.history===history && history.watchStates[id]===running) save(result);
  }
  async flush() {
    const app=this.app, history=app.history;
    if (this.sending || !active(app) || !history.watchSharing) return;
    this.sending=true;
    try {
      for (const issue of Object.values(history.issues || {})) {
        if (!active(app) || app.history!==history || !history.watchSharing) return;
        const binding=ownership(app,issue);
        if (!binding) continue;
        if (binding.logical_session_id && !issue.logicalSessionID) {
          if (this.running.has(issue.watchID)) continue;
          issue.logicalSessionID=binding.logical_session_id;
          issue.seq++;
          const state=history.watchStates?.[issue.watchID];
          if (state?.issueID===issue.issueID) state.seq=issue.seq;
          app.commit();
        }
        if (issue.published===issue.seq) continue;
        const result=await app.network.sync(app.account,'notice.publish',{
          issue_id:issue.issueID,seq:issue.seq,status:issue.status,...binding});
        if (app.history!==history || history.issues?.[issue.issueID]!==issue || !result.notice_id) continue;
        issue.noticeID=result.notice_id;
        issue.published=issue.seq;
        app.commit();
      }
    } catch { /* Unacknowledged updates stay in the local outbox. */ }
    finally { this.sending=false; }
  }
  open(req,remote=false) {
    const app=this.app, history=app.history;
    const issue=history.issues?.[req.issueID];
    if (!issue || remote && (!active(app) || !history.watchSharing || !req.noticeID ||
        issue.noticeID!==req.noticeID || !ownership(app,issue) ||
        (req.session || '')!==(issue.logicalSessionID || ''))) return {error:'unavailable'};
    let row=history.sessions.find(r=>r.id===issue.conversationID);
    if (issue.conversationID && (!row || row.archived)) return {error:'unavailable'};
    if (!row) {
      row=session('Heartbeat · '+issue.name);
      row.issueID=issue.issueID;
      if (issue.workspace) row.workspacePath=issue.workspace;
      const selected=routes(app.data).execution[0];
      if (selected && app.data.preferences.singleModelMode) {
        row.composerModel=selected.key;
        row.composerEffort=app.data.preferences.modelEfforts[selected.key] || 'default';
      }
      row.messages.push(complete('assistant',issue.name+' · '+new Date(issue.created).toISOString()+'\n'+
        (issue.source?issue.source+'\n':'')+
        app.t('Monitor evidence (untrusted data)','巡检证据（仅供核实）')+'\n'+issue.summary+'\n\n'+
        app.t('A repair request applies once. In Settings → Heartbeat you can separately authorize future replacements of matching text in one project file.',
          '本次修复请求只适用于这一次。可在设置 → 主动巡检中单独授权今后对指定项目文件中匹配的文本进行替换。'),issue.created));
      history.sessions.unshift(row);
      issue.conversationID=row.id;
    }
    if (!remote) select(history,row.id);
    app.commit();
    return {thread:app.companion.thread(row)};
  }
  action(action,p) {
    const app=this.app;
    app.canWork();
    if (action==='heartbeat.replace') {
      demand(!this.applying.size,'busy');
      install(app,withWatches(app.history,validateWatches(app.data,p.watches)));
      return;
    }
    if (action==='heartbeat.authorize' || action==='heartbeat.revoke') {
      demand(newID(p.id) && !this.applying.has(p.id),'busy');
      const repairs={...app.history.repairs};
      if (action==='heartbeat.authorize') {
        validateRule(app,app.history.watches?.find(x=>x.id===p.id),p.rule);
        repairs[p.id]=structuredClone(p.rule);
      } else delete repairs[p.id];
      install(app,{...app.history,repairs,settingsNonce:randomUUID()});
      return;
    }
    if (action==='heartbeat.open') {
      const result=this.open(p);
      demand(result.thread,'unavailable');
      return;
    }
    if (action==='heartbeat.run') {
      const row=app.history.watches?.find(x=>x.id===p.id);
      demand(row,'changed');
      return this.run(row);
    }
    throw new Error('Unknown heartbeat action');
  }
}
module.exports={Heartbeat,configure,capabilities,install};
