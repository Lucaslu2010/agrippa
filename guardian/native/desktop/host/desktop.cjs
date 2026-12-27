'use strict';

const {policyFor,selectionFor} = require('./sync-policy.cjs');

const {randomUUID} = require('node:crypto');
const {homedir} = require('node:os');
const {Store,Vault,demand,fault,emptyHistory} = require('./storage.cjs');
const {Runtime} = require('./transport.cjs');
const {Providers,editRoutes,executionEffort,launchConfig,routes,composerRoute} = require('./providers.cjs');
const {Conversations,pending} = require('./conversations.cjs');
const {Heartbeat} = require('./heartbeat.cjs');
const {Companion} = require('./companion.cjs');
const {message} = require('./errors.cjs');
const {select,sessionAction,chooseWorkspace,libraryAction,preference} = require('./library.cjs');
const {Network} = require('./network.cjs');
const {Workspace} = require('./workspace.cjs');
const {Tasks} = require('./tasks.cjs');

function fileSubject(name,path) {
  if (!['read_file','write_file','edit_file','apply_patch','patch'].includes(name) || typeof path !== 'string') return;
  const file=path.split(/[\\/]/).at(-1);
  if (file && !/^[.]|[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]|(?:credential|private[_-]?key|secret|token|password|\.pem$)/i.test(file))
    return [...file].slice(0,96).join('');
}

class Desktop {
  constructor({root,paths,storage,host,locale,request,server,makeRuntime = options => new Runtime(options)}) {
    Object.assign(this,{paths,host,locale,makeRuntime});
    this.store = new Store(root);
    this.data = this.store.data;
    this.vault = new Vault(root,storage);
    this.sharedUI = {credentialVault:{status:'uninitialized'}};
    this.profiles = new Map();
    this.providers = new Providers({data:this.data,vault:this.vault,ui:this.sharedUI,request,
      commit:(...args)=>this.commit(...args), publish:()=>this.publish(), idle:()=>this.idle(), restart:()=>this.restartAll(),
      external:url=>host.external(url), report:(action,e)=>this.report(action,e)});
    this.server = server;
    this.active = this.profile(this.data.mode);
  }
  profile(mode) {
    if (!this.profiles.has(mode)) this.profiles.set(mode,new Profile(this,mode));
    return this.profiles.get(mode);
  }
  async switchMode(mode) {
    demand(['localOnly','connected'].includes(mode));
    const previous = this.active;
    if (previous.ui.mode === mode) return;
    demand(!previous.ui.transition.pending && !previous.project.writes.size && !previous.heartbeat.applying.size,'busy');
    const next = this.profile(mode);
    this.store.save({...this.data,mode});
    this.data.mode = mode;
    previous.network.suspend();
    this.active = next;
    this.publish();
    if (mode === 'connected') await next.network.resume();
  }
  get working() {
    return [...this.profiles.values()].some(p=>p.ui.transition.pending || p.approvals.size ||
      Object.values(p.statuses).some(status=>status.active));
  }
  idle() {
    for (const profile of this.profiles.values()) profile.idle();
  }
  restartAll() { return Promise.all([...this.profiles.values()].map(p=>p.restart())); }
  async close() {
    if (!this.closing) {
      for (const controller of this.providers.signins.values()) controller.abort();
      this.closing = Promise.all([this.vault.flush(),...[...this.profiles.values()].map(p=>p.close())]);
    }
    return this.closing;
  }
  get ui() { return this.active.ui; }
  get history() { return this.active.history; }
  get network() { return this.active.network; }
  get turns() { return this.active.turns; }
  get statuses() { return this.active.statuses; }
  get approvals() { return this.active.approvals; }
  get companion() { return this.active.companion; }
  get home() { return this.active.home; }
  get account() { return this.active.account; }
  get engine() { return this.active.engine; }
  setOwner(key) { this.active.setOwner(key); }
  publish() { this.active.publish(); }
  report(...args) { this.active.report(...args); }
  commit(...args) { return this.active.commit(...args); }
  add(row) { this.active.add(row); }
  restart() { return this.active.restart(); }
  runtime() { return this.active.runtime(); }
  t(...args) { return this.active.t(...args); }
  canWork() { return this.active.canWork(); }
  open() { return this.active.open(); }
  async workspace(input) {
    const profile = this.active;
    const result = await profile.workspace(input);
    return profile === this.active ? result : {error:'changed'};
  }
  async action(action,p) {
    const profile = this.active;
    try { return await profile.action(action,p); }
    catch (error) {
      if (this.active === profile || action === 'connection.setMode') throw error;
      profile.report(action,error);
    }
  }
}

// Async work, event handlers and approvals keep this object for their entire
// lifetime. Only the window follows Desktop.active across profile switches.
class Profile {
  constructor(desktop,mode) {
    this.desktop = desktop;
    const {paths,host,locale,makeRuntime,store,data,vault,providers,server} = desktop;
    Object.assign(this,{paths,host,locale,makeRuntime,store,data,vault,providers});
    this.ui = {homeFolder:homedir(),transition:{pending:false},mode,companionEnabled:true,companionActive:false,
      agrippa:{status:'signed_out',devices:[]},guardian:{},...desktop.sharedUI};
    this.companion = new Companion(this);
    this.heartbeat = new Heartbeat(this);
    this.heartbeat.start();
    this.network = new Network(this,server);
    this.setOwner(mode === 'localOnly' ? 'local' : null);
  }
  t(en,zh) {
    const lang = this.data.preferences.language;
    return lang === 'Chinese' || (lang === 'System' && /^zh/i.test(this.locale)) ? zh : en;
  }
  untitled() { return this.t('New conversation','新对话'); }
  async open() {
    await this.authorize();
    if (this.data.mode === 'connected' && this.vault.status === 'ready' && this.vault.get('account'))
      await this.network.action('agrippa.restore',{}).catch(e=>this.report('agrippa',e));
  }
  async authorize() {
    await this.vault.open();
    this.desktop.sharedUI.credentialVault = {status:this.vault.status,transient:!!this.vault.transient};
    this.publish();
    if (this.vault.status !== 'ready') this.report('credentialVault',fault('vault'));
  }
  get account() { return this.network.account; }
  setOwner(key) {
    if (key === this.ui.runtimeOwner) return;
    this.restart();
    this.history = key ? this.store.selectProfile(key,this.untitled()) :
      {...emptyHistory(''),sessions:[],selectedSessionID:null,openSessionIDs:[]};
    this.ui.companionEnabled = this.history.companionEnabled !== false;
    this.ui.agentSharing = this.history.agentSharing === true;
    this.home = key && this.store.runtimeHome(key);
    this.ui.runtimeOwner = key;
    this.statuses = {};
    this.approvals = new Map();
    this.turns = new Conversations(this);
    this.tasks = new Tasks(this);
    this.ui.guardian = {};
  }
  project = new Workspace(this);
  workspace(input) { return this.project.request(input); }
  composerRoute(key,effort) { return composerRoute(this.data,this.vault,key,effort); }
  canWork() {
    demand(!this.closed && !this.store.locked,'storage');
    demand(!this.ui.transition.pending,'busy');
    demand(this.ui.runtimeOwner && (this.ui.mode === 'localOnly' || this.account),'offline');
  }
  get busyReason() {
    if (this.heartbeat?.applying.size) return this.t('Waiting for repair verification.','正在等待修复验证。');
    if (this.history.conversationIntents.some(pending)) return 'Reconcile saved conversation operations before changing profiles.';
    if (this.approvals.size) return 'Resolve the pending command approvals first.';
    if (this.project.writes.size || Object.values(this.statuses).some(s=>s.active))
      return 'Wait for all running work to finish.';
    return null;
  }
  idle() {
    demand(!this.ui.transition.pending && !this.busyReason,'busy');
  }
  add(row) {
    this.history.sessions.unshift(row);
    select(this.history,row.id);
  }
  commit(candidate = this.data, changed = false, install = null) {
    this.store.save(candidate);
    if (install) install();
    else if (candidate !== this.data) Object.assign(this.data,candidate);
    if (changed) this.desktop.restartAll();
    this.publish();
  }
  publish() {
    clearTimeout(this.paint);
    this.paint = null;
    if (this.closed || this.desktop.active !== this) return;
    Object.assign(this.ui,this.desktop.sharedUI);
    this.ui.transition.modeBusyReason = this.project.writes.size ? 'Finish workspace selection before changing profiles.' : null;
    const {preferences,capabilities,modelHierarchy} = this.data;
    this.ui.transition.busyReason = this.busyReason;
    this.ui.remoteManagement=this.history.remoteManagement===true;
    this.ui.remoteApproval=this.history.remoteApproval===true;
    this.ui.watchSharing=this.history.watchSharing===true;
    this.ui.heartbeat={watches:this.history.watches || [],states:this.history.watchStates || {},
      repairs:this.history.repairs || {},issues:this.history.issues || {}};
    this.ui.missingCredential = this.providers.missingCredential()?.id;
    const {sessions,selectedSessionID,openSessionIDs,sideTasks,selectedSideTaskID,memories,
      skills,activities,conversationIntents,hatchReceipts} = this.history;
    const owned = item => ({...item,owner:this.ui.runtimeOwner});
    if (this.account) this.ui.guardian.policy = policyFor(this.history);
    const rows = this.account ? sessions.map(row=>{
      if (row.syncIncoming) {
        const shared = this.ui.guardian.sessions?.find(s=>s.logical_session_id === row.logicalSessionID);
        return {...row,syncDevices:shared?.peers || [],syncOverride:false,syncFolder:false};
      }
      return {...row,...selectionFor(this.history,row)};
    }) : sessions;
    this.host.publish({sessions:rows,selectedSessionID,openSessionIDs,selectedSideTaskID,
      memories:memories.map(owned),skills:skills.map(owned),activities,conversationIntents,
      hatchReceipts,preferences,capabilities,modelHierarchy,
      sideTasks:sideTasks.map(({messages,seed,...task})=>({...task,transcript:messages})),
      providers:this.providers.list(),runtimeStatuses:this.statuses,
      ...this.interactions.snapshot(),
      pendingApprovals:[...this.approvals.values()].map(({rpcID,requestID,...publicFields})=>publicFields)},this.ui);
  }
  report(action,error) {
    if (this.closed) return;
    if (this.store.locked) {
      this.restart();
      error = fault('storage');
    }
    if (this.desktop.active === this || this.store.locked) this.host.error({action,message:message(this,error)});
  }
  toolProgress(id,payload,started=true) {
    const tool = String(payload.name || payload.tool || '').slice(0,160);
    const subject=fileSubject(tool,payload.args?.path);
    this.progress(id,'tool',tool,subject);
    if (!started) return;
    const messageID = this.turns.executing.get(id)?.messageID || this.tasks.active.get(id)?.reply.id;
    this.history.activities.unshift({tool,summary:'',state:'running',sessionID:id,
      ...(messageID && {messageID}),...(subject && {subject})});
    this.history.activities.length = Math.min(120,this.history.activities.length);
  }
  progress(id,phase,detail = '',subject) {
    const old = this.statuses[id];
    if (!old?.active) this.interactions.begin(id);
    const now = new Date().toISOString();
    if (!old?.active || old.phase !== phase || old.detail !== detail || old.subject !== subject) {
      const steps = old?.active ? old.steps.slice(-16) : [];
      if (steps.length) steps.at(-1).active = false;
      const step = {phase,detail,active:true,...(subject && {subject})};
      steps.push(step);
      this.statuses[id] = {startedAt:old?.active ? old.startedAt : now,...step,steps};
    }
    this.paint ??= setTimeout(()=>this.publish(),40);
  }
  finishStatus(id,ok) {
    const state = this.statuses[id];
    if (state) {
      state.active = false;
      state.phase = ok ? 'ready':'error';
      state.steps.at(-1).active = false;
    }
  }
  done(id,ok) {
    this.interactions.end(id);
    this.finishStatus(id,ok);
    for (const a of this.history.activities) if (a.sessionID === id && a.state === 'running')
      a.state = ok ? 'completed':'failed';
    for (const [key,a] of this.approvals) if (a.gatewaySessionID === id) this.approvals.delete(key);
    if (this.data.preferences.notifications) this.host.notify?.(ok ? this.t('Reply ready','已收到回复') :
      this.t('A task stopped. Check its status.','任务已停止，请检查状态。'));
  }
  restart() {
    if (this.engine) this.retiring = this.engine.stop();
    this.engine = null;
    this.starting = null;
    this.turns?.runtimeIDs.clear();
    this.interactions = new Interactions(this);
    this.ui.guardian = {};
    this.network.workspaces.start();
    return this.retiring;
  }
  async runtime() {
    this.canWork();
    const owner = this.turns;
    while (this.retiring) {
      const previous = this.retiring;
      await previous;
      if (this.retiring === previous) this.retiring = null;
      this.canWork();
      demand(owner === this.turns,'changed');
    }
    const {status,upgrade_required} = this.ui.agrippa;
    const account = status === 'online' && !upgrade_required ? this.account : null;
    if (this.starting) {
      if (!this.syncDeferred || !account) return this.starting;
      this.syncDeferred = false;
      const started = this.starting;
      this.starting = started.then(async engine=>{
        demand(engine === this.engine,'changed');
        try { await engine.connectAccount(account); }
        catch (error) {
          if (engine === this.engine) {
            this.starting = started;
            this.syncDeferred = true;
          }
          throw error;
        }
        demand(engine === this.engine,'changed');
        return engine;
      });
      return this.starting;
    }
    const config = launchConfig(this.data,this.vault);
    const engine = this.engine = this.makeRuntime({
      home:this.home,profile:this.ui.runtimeOwner,paths:this.paths,
      transport:(bound,op,payload)=>this.network.sync(bound,op,payload),
      rotated:frame=>this.providers.rotate(frame),
    });
    const listen = (name,fn) => engine.on(name,frame => {
      if (engine !== this.engine) return;
      try { fn(frame); } catch (e) { this.report('conversation',e); }
    });
    listen('approval',request=>this.approvePrompt(request));
    listen('clarify',frame=>this.interactions.receive(frame));
    listen('vaultError',()=>this.report('credentialVault',fault('vault')));
    listen('update',event=>{
      if (event.type === 'guardian.update') return this.network.update(event.payload);
      if (this.interactions.update(event)) return;
      if (!this.tasks.update(event)) this.turns.update(event);
    });
    listen('disconnected',()=>{
      this.restart();
      this.turns.disconnected();
      this.tasks.disconnected();
      this.approvals.clear();
      this.publish();
      this.report('conversation',fault('runtime'));
    });
    this.syncDeferred = !!this.account && !account;
    this.starting = engine.start({...config,account}).then(()=>{
      demand(this.engine === engine,'runtime');
      return engine;
    }).catch(e=>{
      if (this.engine === engine) this.restart();
      throw e;
    });
    return this.starting;
  }
  approvePrompt(p) {
    const owner = this.turns.runtimeIDs.get(p.session_id);
    if (this.data.preferences.autoMode || !owner || !this.statuses[owner]?.active || typeof p.command !== 'string') {
      this.engine.reply(p.rpcID,{choice:'deny'});
      return;
    }
    const id = randomUUID();
    this.approvals.set(id,{id,rpcID:p.rpcID,requestID:p.request_id,gatewaySessionID:owner,
      command:p.command,reason:p.description,context:p.context,reviewerFailure:p.reviewer_failure});
    this.progress(owner,'waiting');
    this.publish();
  }
  removeApproval(request,owner) {
    if (!request) return;
    for (const [key,p] of this.approvals) if (p.gatewaySessionID === owner && [p.rpcID,p.requestID].includes(request)) {
      this.approvals.delete(key);
      this.publish();
    }
  }
  resolveApproval(id,allow) {
    return this.resolveApprovals([id],allow);
  }
  resolveApprovals(ids,allow,sessionID) {
    demand(!allow || !this.data.preferences.autoMode,'changed');
    demand(Array.isArray(ids) && ids.length && new Set(ids).size === ids.length,'changed');
    const prompts = ids.map(id => this.approvals.get(id));
    demand(this.engine && prompts.every(prompt => prompt &&
      (sessionID === undefined || prompt.gatewaySessionID === sessionID)),'changed');
    for (const prompt of prompts) {
      this.engine.reply(prompt.rpcID,{choice:allow ? 'once':'deny'});
      this.approvals.delete(prompt.id);
    }
    const owner = prompts[0].gatewaySessionID;
    if (![...this.approvals.values()].some(prompt => prompt.gatewaySessionID === owner))
      this.progress(owner,'thinking');
    this.publish();
  }
  async action(action,p = {}) {
    demand(!this.closed && typeof action === 'string' && p && typeof p === 'object' && !Array.isArray(p));
    if (action === 'app.quit') return this.host.quit();
    if (action === 'credentialVault.authorize') return this.authorize();
    if (action === 'command.approve' || action === 'command.reject') return this.resolveApproval(p.id,action === 'command.approve');
    if (action === 'command.approveShown') {
      demand(typeof p.sessionID === 'string' && p.sessionID && p.ids?.length >= 2,'changed');
      return this.resolveApprovals(p.ids,true,p.sessionID);
    }
    demand(!this.store.locked,'storage');
    demand(!this.ui.transition.pending,'busy');
    if (action === 'connection.setMode') return this.desktop.switchMode(p.mode);
    if (/^(agrippa|guardian|companion)\./.test(action)) return this.network.action(action,p);
    if (action.startsWith('heartbeat.')) return this.heartbeat.action(action,p);
    if (action === 'preference.update') return preference(this,p);
    if (/^(provider\.|models\.refresh$|codex\.version\.refresh$)/.test(action)) return this.providers.action(action,p);
    if (/^(model|approvalReviewer)\./.test(action)) {
      this.desktop.idle();
      const {preferences,modelHierarchy} = this.data;
      const candidate = {...this.data,modelHierarchy:[...modelHierarchy],preferences:{...preferences,
        approvalReviewerHierarchy:[...preferences.approvalReviewerHierarchy],modelEfforts:{...preferences.modelEfforts}}};
      editRoutes(candidate,action,p);
      const changed = action !== 'model.effort' ||
        executionEffort(this.data,routes(this.data).execution[0]) !== executionEffort(candidate,routes(candidate).execution[0]);
      return this.commit(candidate,changed);
    }
    this.canWork();
    const turns = this.turns;
    if (['clarify.answer','clarify.lock','clarify.cancel'].includes(action)) return this.interactions.respond(action,p);
    if (action === 'runtime.restart') {
      demand(!this.project.writes.size,'busy');
      const job = this.history.conversationIntents.find(item=>item.id === p.operationID);
      demand(job?.kind === 'submit' && ['unknown','not_found','cancel_requested'].includes(job.status),'changed');
      const retirement = this.restart();
      turns.disconnected();
      this.tasks.disconnected();
      this.approvals.clear();
      this.publish();
      await retirement;
      if (this.turns === turns && pending(job)) await turns.cancel({operationID:job.id,sessionID:job.conversationID});
      return;
    }
    if (action === 'composer.route') {
      const row = turns.row(p.sessionID);
      demand(row.id === this.history.selectedSessionID && !row.textOnly && !row.repairTicketID,'changed');
      const route = this.composerRoute(p.model,p.effort);
      const previous = [row.composerModel,row.composerEffort,row.composerRouteRevision];
      route.revision = (row.composerRouteRevision || 0) + 1;
      row.composerModel = p.model;
      row.composerEffort = p.effort;
      row.composerRouteRevision = route.revision;
      try { this.commit(); }
      catch (error) { [row.composerModel,row.composerEffort,row.composerRouteRevision] = previous; throw error; }
      if (turns.executing.has(row.id) && this.engine)
        await this.engine.call('agrippa.conversation.route',{conversation_id:row.id,route});
      return;
    }
    if (action.startsWith('session.')) return sessionAction(this,action,p);
    if (action.startsWith('task.')) return this.tasks.action(action,p);
    if (/^(memory|skill|capability)\./.test(action)) return libraryAction(this,action,p);
    if (action.startsWith('queue.') || action === 'message.queue') return turns.queue(turns.row(p.sessionID),action,p);
    switch (action) {
      case 'message.send': {
        const row = turns.row(p.sessionID);
        demand(row.id === this.history.selectedSessionID,'changed');
        if (row.textOnly) {
          const result = this.companion.request({action:'send',session:row.id,revision:row.transcriptRevision,
            messageID:randomUUID(),text:p.text});
          if (result.error) throw fault(result.error);
          return;
        }
        if (row.repairTicketID) return this.tasks.repair(row,p.text);
        return turns.submit(row,p.text,'normal',undefined,{attachments:p.attachments,contextSelection:p.contextSelection});
      }
      case 'message.steer': return turns.steer(p);
      case 'conversation.revise': return turns.revise(p);
      case 'conversation.workspace': return chooseWorkspace(this,turns.row(p.sessionID),p.create===true);
      case 'conversation.hatch': return turns.hatch(p);
      case 'conversation.cancel': return turns.cancel(p);
      case 'conversation.reconcile': return turns.reconcile(p.operationID);
      case 'conversation.summary.generate': {
        const row = turns.row(p.sessionID);
        demand(row.fork || row.canonicalParentID,'changed');
        return turns.submit(row,this.t('Summarize this branch for the parent conversation. Include decisions, evidence and remaining work.',
          '为原对话总结本分支的决定、证据和待办事项。'),'summary');
      }
      case 'conversation.summary.attach': return turns.attach(p);
      default: throw fault('invalid');
    }
  }
  async close() {
    if (this.closed) return this.closing;
    this.closed = true;
    this.heartbeat.stop();
    clearTimeout(this.paint);
    this.closing = Promise.all([this.network.stop(),this.restart()]);
    return this.closing;
  }
}

function parseQuestions(params) {
  const rows = params.questions ?? [{...params,qid:'q0'}];
  if (!Array.isArray(rows) || !rows.length || rows.length > 5) return;
  const ids = new Set(), questions = [];
  for (const row of rows) {
    const {qid,question,multi_select = false} = row || {};
    const choices = row?.choices ?? [];
    if (typeof qid !== 'string' || !qid.trim() || ids.has(qid) ||
        typeof question !== 'string' || !question.trim() || typeof multi_select !== 'boolean' ||
        !Array.isArray(choices) || choices.length > 4 || !choices.every(v=>typeof v === 'string')) return;
    questions.push({qid,question,choices,multi_select});
    ids.add(qid);
  }
  return questions;
}

function validAnswer(question,answer) {
  if (!question || typeof answer !== 'string') return false;
  if (!question.multi_select || answer === '') return true;
  try {
    const values = JSON.parse(answer);
    return Array.isArray(values) && values.length > 0 && values.every(v=>typeof v === 'string' && v.trim());
  } catch { return false; }
}

class Interactions {
  constructor(app) {
    this.app = app;
    this.requests = new Map();
    this.receipts = new Map();
    this.contextUsage = new Map();
    this.closed = new Set();
    this.ended = new Set();
    this.plans = new Map();
    this.revisions = new Map();
  }
  snapshot() {
    return {pendingQuestions:[...this.requests.values()].map(r=>r.prompt),
      questionReceipts:Object.fromEntries(this.receipts),plans:Object.fromEntries(this.plans),
      contextUsage:Object.fromEntries(this.contextUsage)};
  }
  close(id,status = 'cancelled') {
    const prompt = this.requests.get(id)?.prompt;
    if (prompt) this.receipts.set(prompt.gatewaySessionID,{id:prompt.id,status});
    this.closed.add(id);
    this.requests.delete(id);
  }
  answered(id,answers) {
    this.close(id,Object.values(answers).every(value=>value === '') ? 'skipped':'answered');
  }
  begin(owner) {
    this.ended.delete(owner);
    this.plans.delete(owner);
    this.receipts.delete(owner);
    this.contextUsage.delete(owner);
  }
  end(owner) {
    this.ended.add(owner);
    for (const [id,r] of this.requests) if (r.prompt.gatewaySessionID === owner) this.close(id);
  }
  unbind(owner) {
    this.end(owner);
    this.begin(owner);
    this.revisions.delete(owner);
  }
  restore(owner,sid,snapshot) {
    if (snapshot?.todo_state) this.plan(owner,snapshot.todo_state);
    const frames = snapshot?.pending_questions ?? snapshot?.open_requests;
    if (!Array.isArray(frames)) return;
    for (const frame of frames)
      if (frame?.method === 'clarify' && frame.params?.session_id === sid) this.receive(frame);
  }
  receive({id,params}) {
    if (typeof id !== 'string' || !id || this.closed.has(id)) return;
    const app = this.app, sid = params?.session_id;
    const owner = app.turns.runtimeIDs.get(sid);
    const questions = owner && parseQuestions(params);
    const current = this.requests.get(id);
    if (!questions || !app.statuses[owner]?.active || this.ended.has(owner)) {
      if (current) return;
      this.close(id);
      app.engine.send({id,error:{code:-32602,message:'Question unavailable on this desktop'}});
      if (owner && !questions) app.report('clarify',fault('question_invalid'));
      return;
    }
    if (current && current.sid !== sid) return;
    const prompt = current?.prompt || {id:randomUUID(),gatewaySessionID:owner,questions,answers:{}};
    const confirmed = prompt.questions.filter(q=>validAnswer(q,params.answers?.[q.qid]));
    if (current && !confirmed.length) return;
    prompt.answers = {...prompt.answers,...Object.fromEntries(confirmed.map(q=>[q.qid,params.answers[q.qid]]))};
    if (!current) {
      this.requests.set(id,{sid,prompt,rpcID:id,batch:Array.isArray(params.questions)});
      if (app.data.preferences.notifications) app.host.notify?.(app.t('A task needs your answer.','有一项任务等你回答。'));
    }
    app.publish();
  }
  plan(owner,{todos,revision,phase}) {
    if (!Array.isArray(todos) || !Number.isSafeInteger(revision) || revision < 0 ||
        revision <= (this.revisions.get(owner) ?? -1) ||
        !todos.every(t=>typeof t?.id === 'string' && typeof t.content === 'string' &&
          ['pending','in_progress','completed','cancelled'].includes(t.status))) return false;
    if (!['planning','executing','finished'].includes(phase))
      phase = todos.some(t=>t.status === 'in_progress') ? 'executing' : todos.some(t=>t.status === 'pending') ? 'planning':'finished';
    this.revisions.set(owner,revision);
    this.plans.set(owner,{revision,phase,todos:todos.map(({id,content,status,parent})=>
      ({id,content,status,...(typeof parent === 'string' ? {parent}:{})}))});
    return true;
  }
  update({type,session_id:sid,payload = {}}) {
    const app = this.app, owner = app.turns.runtimeIDs.get(sid);
    if (!owner) return false;
    if (type === 'todo.updated') {
      if (this.plan(owner,payload)) app.publish();
      return true;
    }
    if (type === 'request.cancel') {
      const {id,method,reason} = payload;
      if ((!method || method === 'clarify') && this.requests.get(id)?.sid === sid) {
        this.close(id,reason === 'timeout' ? 'expired':'cancelled');
        app.publish();
        if (reason === 'timeout') app.report('clarify',fault('question_expired'));
      } else if (!method || method === 'approval') app.removeApproval(id,owner);
      return true;
    }
    if (type === 'message.complete' || type === 'error') {
      const turn = app.turns.executing.get(owner);
      if (payload.agrippa?.operation_id && payload.agrippa.operation_id !== turn?.id) return true;
      this.end(owner);
      if (type === 'message.complete' && payload.usage && (!payload.status || payload.status==='complete')) {
        const {context_used:used,context_max:limit,context_source,context_estimated} = payload.usage;
        if (Number.isSafeInteger(used) && used>0 && Number.isSafeInteger(limit) && limit>0)
          this.contextUsage.set(owner,{used,limit,estimated:context_source!=='provider_usage' || context_estimated===true});
      }
      if (!turn) app.finishStatus(owner,type === 'message.complete' && (!payload.status || payload.status === 'complete'));
      app.publish();
    }
    return false;
  }
  async respond(action,{id,sessionID,answers,qid,answer}) {
    const app = this.app;
    const req = [...this.requests.values()].find(r=>r.prompt.id === id);
    demand(req && req.prompt.gatewaySessionID === sessionID && app.engine &&
      app.turns.runtimeIDs.get(req.sid) === sessionID && app.statuses[sessionID]?.active,'changed');
    const {prompt,rpcID,batch,sid} = req;
    if (action === 'clarify.cancel') {
      demand(app.tasks.active.has(sessionID),'changed');
      this.end(sessionID);
      app.publish();
      const result = await app.engine.call('session.interrupt',{session_id:sid});
      demand(result.status === 'interrupted','operation');
      return;
    }
    demand(!req.locking,'busy');
    if (action === 'clarify.lock') {
      demand(batch && validAnswer(prompt.questions.find(q=>q.qid === qid),answer));
      req.locking = true;
      let reply;
      try { reply = await app.engine.call('clarify.lock',{request_id:rpcID,question_id:qid,answer}); }
      finally { req.locking = false; }
      if (app.interactions !== this || this.requests.get(rpcID) !== req) return;
      if (reply.status === 'expired') {
        this.close(rpcID,'expired');
        app.publish();
        throw fault('question_expired');
      }
      demand(reply.status === 'ok' && Array.isArray(reply.remaining) && !reply.remaining.includes(qid),'operation');
      prompt.answers = {...prompt.answers,[qid]:answer};
      if (!reply.remaining.length) this.answered(rpcID,prompt.answers);
    } else {
      demand(answers && typeof answers === 'object' && !Array.isArray(answers) &&
        Object.keys(answers).length === prompt.questions.length &&
        prompt.questions.every(q=>Object.hasOwn(answers,q.qid) && validAnswer(q,answers[q.qid])));
      app.engine.reply(rpcID,batch ? {answers}:{answer:answers.q0});
      this.answered(rpcID,answers);
    }
    app.publish();
  }
}
module.exports = {Desktop};
