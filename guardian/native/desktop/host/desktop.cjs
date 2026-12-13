'use strict';

const {randomUUID} = require('node:crypto');
const {Store,Vault,demand,fault,emptyHistory} = require('./storage.cjs');
const {Runtime} = require('./transport.cjs');
const {Providers,editRoutes,launchConfig} = require('./providers.cjs');
const {Conversations,pending} = require('./conversations.cjs');
const {Companion} = require('./companion.cjs');
const {message} = require('./errors.cjs');
const {select,sessionAction,chooseWorkspace,libraryAction,preference} = require('./library.cjs');
const {Network} = require('./network.cjs');
const {Tasks} = require('./tasks.cjs');

class Desktop {
  constructor({root,paths,storage,host,locale,request,server,makeRuntime = options => new Runtime(options)}) {
    Object.assign(this,{paths,host,locale,makeRuntime});
    this.store = new Store(root);
    this.data = this.store.data;
    this.vault = new Vault(root,storage);
    this.ui = {transition:{pending:false},mode:this.data.mode,pairedChat:false,
      agrippa:{status:'signed_out',devices:[]},guardian:{},credentialVault:{status:'uninitialized'}};
    this.providers = new Providers({data:this.data,vault:this.vault,ui:this.ui,request,
      commit:()=>this.commit(), publish:()=>this.publish(), idle:()=>this.idle(), restart:()=>this.restart(),
      external:url=>host.external(url), report:(action,e)=>this.report(action,e)});
    this.companion = new Companion(this);
    this.network = new Network(this,server);
    this.setOwner(this.data.mode === 'localOnly' ? 'local' : null);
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
    this.ui.credentialVault = {status:this.vault.status,transient:!!this.vault.transient};
    this.publish();
    if (this.vault.status !== 'ready') this.report('credentialVault',fault('vault'));
  }
  get account() { return this.network.account; }
  setOwner(key) {
    if (key === this.ui.runtimeOwner) return;
    this.restart();
    this.history = key ? this.store.selectProfile(key,this.untitled()) :
      {...emptyHistory(''),sessions:[],selectedSessionID:null,openSessionIDs:[]};
    this.home = key && this.store.runtimeHome(key);
    this.ui.runtimeOwner = key;
    this.statuses = {};
    this.approvals = new Map();
    this.turns = new Conversations(this);
    this.tasks = new Tasks(this);
    this.ui.guardian = {};
  }
  canWork() {
    demand(!this.closed && !this.store.locked,'storage');
    demand(!this.ui.transition.pending,'busy');
    demand(this.ui.runtimeOwner && (this.data.mode === 'localOnly' || this.account),'offline');
  }
  idle() {
    demand(!this.ui.transition.pending && !this.approvals.size &&
      !Object.values(this.statuses).some(s=>s.active) && !this.history.conversationIntents.some(pending),'busy');
  }
  add(row) {
    this.history.sessions.unshift(row);
    select(this.history,row.id);
  }
  commit() {
    this.store.save();
    this.publish();
  }
  publish() {
    clearTimeout(this.paint);
    this.paint = null;
    if (this.closed) return;
    const {preferences,capabilities,modelHierarchy} = this.data;
    this.ui.missingCredential = this.providers.missingCredential()?.id;
    const {pairedReceipts,sideTasks,...history} = this.history;
    this.host.publish({...history,preferences,capabilities,modelHierarchy,
      sideTasks:sideTasks.map(({messages,seed,...task})=>({...task,transcript:messages})),
      providers:this.providers.list(),runtimeStatuses:this.statuses,
      pendingApprovals:[...this.approvals.values()].map(({rpcID,requestID,...publicFields})=>publicFields)},this.ui);
  }
  report(action,error) {
    if (this.closed) return;
    if (this.store.locked) {
      this.restart();
      error = fault('storage');
    }
    this.host.error({action,message:message(this,error)});
  }
  progress(id,phase,detail = '') {
    const old = this.statuses[id];
    const now = new Date().toISOString();
    if (!old?.active || old.phase !== phase || old.detail !== detail) {
      const steps = old?.active ? old.steps.slice(-16) : [];
      if (steps.length) steps.at(-1).active = false;
      steps.push({phase,detail,active:true});
      this.statuses[id] = {startedAt:old?.active ? old.startedAt : now,active:true,phase,detail,steps};
      if (phase === 'tool') {
        this.history.activities.unshift({tool:detail,summary:'',state:'running',sessionID:id});
        this.history.activities.length = Math.min(120,this.history.activities.length);
      }
    }
    this.paint ??= setTimeout(()=>this.publish(),40);
  }
  done(id,ok) {
    const state = this.statuses[id];
    if (state) {
      state.active = false;
      state.phase = ok ? 'ready':'error';
      state.steps.at(-1).active = false;
    }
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
    this.ui.guardian = {};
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
    if (this.starting) return this.starting;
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
    listen('vaultError',()=>this.report('credentialVault',fault('vault')));
    listen('update',event=>{
      if (event.type === 'guardian.update') return this.network.update(event.payload);
      if (event.type === 'request.cancel') this.removeApproval(event.payload?.id);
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
    this.starting = engine.start({...config,account:this.account}).then(()=>{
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
    if (!owner || !this.statuses[owner]?.active || typeof p.command !== 'string') {
      this.engine.reply(p.rpcID,{choice:'deny'});
      return;
    }
    const id = randomUUID();
    this.approvals.set(id,{id,rpcID:p.rpcID,requestID:p.request_id,gatewaySessionID:owner,
      command:p.command,reason:p.description,context:p.context,reviewerFailure:p.reviewer_failure});
    this.progress(owner,'waiting');
    this.publish();
  }
  removeApproval(request) {
    if (!request) return;
    for (const [key,p] of this.approvals) if ([p.rpcID,p.requestID].includes(request)) {
      this.approvals.delete(key);
      this.publish();
    }
  }
  resolveApproval(id,allow) {
    const prompt = this.approvals.get(id);
    demand(prompt && this.engine,'changed');
    this.engine.reply(prompt.rpcID,{choice:allow ? 'once':'deny'});
    this.approvals.delete(id);
    this.progress(prompt.gatewaySessionID,'thinking');
    this.publish();
  }
  async action(action,p = {}) {
    demand(!this.closed && typeof action === 'string' && p && typeof p === 'object' && !Array.isArray(p));
    if (action === 'app.quit') return this.host.quit();
    if (action === 'credentialVault.authorize') return this.authorize();
    if (action === 'command.approve' || action === 'command.reject') return this.resolveApproval(p.id,action === 'command.approve');
    demand(!this.store.locked,'storage');
    demand(!this.ui.transition.pending,'busy');
    if (/^(connection|agrippa|guardian|companion)\./.test(action)) return this.network.action(action,p);
    if (action === 'preference.update') return preference(this,p);
    if (/^(provider\.|models\.refresh$|codex\.version\.refresh$)/.test(action)) return this.providers.action(action,p);
    if (/^(model|approvalReviewer)\./.test(action)) {
      this.idle();
      editRoutes(this.data,action,p);
      this.restart();
      return this.commit();
    }
    this.canWork();
    const turns = this.turns;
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
        return turns.submit(row,p.text);
      }
      case 'conversation.workspace': return chooseWorkspace(this,turns.row(p.sessionID));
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
    clearTimeout(this.paint);
    for (const controller of this.providers.signins.values()) controller.abort();
    this.closing = Promise.all([this.network.stop(),this.restart(),this.vault.flush()]);
    return this.closing;
  }
}
module.exports = {Desktop};
