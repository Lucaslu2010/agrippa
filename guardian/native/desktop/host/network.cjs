'use strict';

const {Device} = require('./transport.cjs');
const {CompanionHost} = require('./companion.cjs');
const {demand,fault} = require('./storage.cjs');
const {WorkspaceSync} = require('./sync.cjs');
const {ModelSync} = require('./model-sync.cjs');

const publicDevice = ({id,name,platform,online,chat_available,chat_public_key}) => ({
  id,name,platform,online,chat_available,...(online && chat_available ? {chat_public_key} : {}),
});
const signedOut = () => ({status:'signed_out',devices:[]});

class Network {
  constructor(app,server = 'https://agrippa.wh1spered.com') {
    this.app = app;
    this.server = server;
    this.workspaces = new WorkspaceSync(app);
    this.models = new ModelSync(app);
  }
  get account() {
    const {account,device_id} = this.app.ui.agrippa;
    if (!account?.id || !device_id || this.app.ui.runtimeOwner !== 'account-' + account.id) return null;
    return {account_id:account.id,device_id};
  }
  online() {
    demand(this.device && this.app.ui.agrippa.status === 'online' && this.account,'offline');
    return this.device;
  }
  sync(bound,operation,payload) {
    demand(!this.app.ui.agrippa.upgrade_required,'upgrade');
    const account = this.account;
    demand(account && bound.account_id === account.account_id && bound.device_id === account.device_id,'offline');
    return this.online().command('sync',{operation,payload});
  }
  update(payload) { this.workspaces.update(payload); }
  state({status,account,device_id,devices,upgrade_required = false}) {
    const app = this.app;
    const previous = app.ui.agrippa;
    if (status !== 'online' || previous.device_id !== device_id || upgrade_required) this.clearCompanion();
    const credentials = app.vault.get('account');
    if (status === 'login_required') {
      this.disconnect('signed_out');
      app.report('agrippa',fault('signin'));
      return;
    }
    if (account?.id && device_id && credentials?.account_id === account.id &&
        credentials.device_id === device_id && credentials.server === this.server) {
      const profile = 'account-' + account.id;
      if (app.ui.runtimeOwner && app.ui.runtimeOwner !== profile) throw fault('offline');
      app.setOwner(profile);
      const items = (devices || []).map(publicDevice);
      app.ui.agrippa = {server:this.server,status:status === 'reconnecting' ? 'offline':status,
        account:{id:account.id,username:account.username},device_id,devices:items,upgrade_required,
        selected_device_id:items.find(d=>d.id === previous.selected_device_id)?.id,last_result:previous.last_result};
      const own = items.find(d=>d.id === device_id);
      app.ui.companionActive = !!(this.companionHost && own?.online && own.chat_available &&
        own.chat_public_key === this.companionHost.publicKey);
      if (status === 'online' && (!app.engine || previous.status !== 'online' || previous.upgrade_required))
        this.workspaces.start();
      void this.startCompanion();
    } else {
      this.clearCompanion();
      if (this.account && !app.ui.transition.pending) return this.disconnect('offline');
      if (!app.ui.transition.pending) app.ui.agrippa = signedOut();
    }
    app.publish();
  }
  disconnect(status) {
    const app = this.app;
    this.stop();
    if (status === 'offline' && this.account) {
      // A transport outage does not invalidate a running account runtime.
      app.ui.agrippa = {...app.ui.agrippa,status,devices:[]};
      app.publish();
      return;
    }
    if (app.engine) app.engine.disconnected();
    app.setOwner(null);
    app.ui.agrippa = {...signedOut(),status};
    app.publish();
  }
  stop() {
    this.workspaces.stop();
    this.models.clear();
    this.clearCompanion();
    if (this.device) this.stopping = this.device.stop();
    this.device = null;
    return this.stopping;
  }
  suspend() {
    this.stop();
    this.app.ui.guardian = {};
    if (this.account) this.app.ui.agrippa = {...this.app.ui.agrippa,status:'offline',devices:[]};
  }
  async resume() {
    const app = this.app;
    const saved = app.vault.status === 'ready' && app.vault.get('account');
    if (!saved) return;
    const sameOwner = this.account && saved.server === this.server &&
      saved.account_id === this.account.account_id && saved.device_id === this.account.device_id;
    if (this.account && !sameOwner) app.idle();
    await this.authenticate(null,sameOwner);
  }
  async authenticate(p,retain = false) {
    const app = this.app;
    const credentials = p ? null : app.vault.get('account');
    if (!p) demand(credentials && credentials.server === this.server,'signin');
    else demand(!this.account && typeof p.username === 'string' && p.username.trim() &&
      typeof p.password === 'string' && p.password && app.vault.status === 'ready','signin');
    this.stop();
    if (!retain) app.setOwner(null);
    app.ui.agrippa = {...(retain ? app.ui.agrippa : {}),status:'connecting',devices:[]};
    app.publish();
    const device = this.device = new Device(app.paths.device,async value=>{
      demand(device === this.device && (!value || value.server === this.server),'offline');
      await app.vault.put('account',value);
    });
    device.on('state',frame=>{ if (device === this.device) this.state(frame); });
    device.on('disconnected',()=>{
      if (device === this.device) this.disconnect('offline');
    });
    device.on('request',({request_id,payload})=>{
      if (device !== this.device) return;
      const payloadOut = this.canShare() && this.companionHost ?
        this.companionHost.receive(request_id,payload,request=>app.companion.request(request)) : '';
      void device.command('companion_reply',{request_id,payload:payloadOut}).catch(()=>{});
    });
    device.on('models',frame=>{
      if (device===this.device) void this.models.receive(device,frame).catch(()=>app.report('agrippa.syncModels',fault('vault')));
    });
    try {
      device.start(app.vault.status==='ready' && !app.vault.transient);
      if (p) await device.command('login',{server:this.server,username:p.username.trim(),password:p.password,
        device_name:'Agrippa ' + ({win32:'Windows',darwin:'macOS',linux:'Linux'}[process.platform] || 'Desktop')});
      else await device.command('resume',{credentials});
      demand(this.account && device === this.device,'signin');
    } catch (error) {
      if (device !== this.device) return;
      if (retain) { this.suspend(); app.publish(); }
      else this.disconnect(p ? 'signed_out':'offline');
      throw p ? fault('signin') : error;
    }
  }
  async transition(action,p) {
    const app = this.app;
    app.idle();
    this.clearCompanion();
    app.ui.transition.pending = true;
    app.publish();
    try {
      if (action === 'agrippa.logout') {
        try { if (this.device) await this.device.command('logout'); }
        finally {
          this.stop();
          app.setOwner(null);
          app.ui.agrippa = signedOut();
          await app.vault.put('account',null);
        }
      } else await this.authenticate(action === 'agrippa.login' ? p : null);
    } finally {
      app.ui.transition.pending = false;
      void this.startCompanion();
      app.publish();
    }
  }
  clearCompanion() {
    clearTimeout(this.companionRetry);
    this.companionHost?.close();
    this.companionHost = null;
    this.app.ui.companionActive = false;
  }
  canShare() {
    const app = this.app;
    return this.device && this.account && app.data.mode === 'connected' && app.ui.agrippa.status === 'online' &&
      !app.ui.agrippa.upgrade_required && app.ui.companionEnabled && !app.ui.transition.pending && !app.closed && !app.store.locked;
  }
  async startCompanion() {
    if (this.companionHost || !this.canShare()) return;
    clearTimeout(this.companionRetry);
    this.companionHost = new CompanionHost(this.account.device_id);
    await this.advertiseCompanion(this.companionHost);
  }
  async advertiseCompanion(host,retry = false) {
    const device = this.device;
    const current = () => device && device === this.device && host === this.companionHost &&
      this.app.ui.agrippa.status === 'online' && !this.app.ui.agrippa.upgrade_required &&
      (host ? this.canShare() : !this.app.ui.companionEnabled);
    if (!current()) return;
    try {
      await device.command('companion_mode',{public_key:host?.publicKey ?? null});
    } catch (error) {
      if (!current()) return;
      clearTimeout(this.companionRetry);
      this.companionRetry = setTimeout(()=>{
        if (current()) void this.advertiseCompanion(host,true);
      },5000);
      if (!retry) this.app.report('companion.setEnabled',error);
    }
  }
  async setEnabled(enabled) {
    const app = this.app;
    demand(this.account,'signin');
    demand(typeof enabled === 'boolean');
    if (!enabled) {
      app.history.agentSharing = app.ui.agentSharing = false;
      app.history.remoteApproval = app.history.remoteManagement = app.history.watchSharing = false;
      app.history.settingsReceipts = [];
    }
    app.history.companionEnabled = app.ui.companionEnabled = enabled;
    if (!enabled) this.clearCompanion();
    try { app.commit(); }
    finally {
      if (!enabled) await this.advertiseCompanion(null);
    }
    if (enabled) await this.startCompanion();
  }
  async action(action,p) {
    const app = this.app;
    demand(app.data.mode === 'connected','offline');
    if (['agrippa.login','agrippa.logout','agrippa.restore'].includes(action))
      return this.transition(action,p);
    const access = {'companion.setManagement':'remoteManagement','companion.setApproval':'remoteApproval',
      'companion.setWatchSharing':'watchSharing'}[action];
    if (access) {
      demand(this.account && app.ui.companionEnabled && typeof p.enabled==='boolean','signin');
      demand(access!=='remoteApproval' || app.history.remoteManagement===true);
      app.history[access]=p.enabled;
      if (!p.enabled && access==='remoteManagement') {
        app.history.remoteApproval=false;
        app.history.settingsReceipts=[];
      }
      app.history.settingsNonce=require('node:crypto').randomUUID();
      return app.commit();
    }
    if (action === 'companion.setAgent') {
      demand(this.account && app.ui.companionEnabled && typeof p.enabled==='boolean','signin');
      app.history.agentSharing = app.ui.agentSharing = p.enabled;
      return app.commit();
    }
    if (action === 'companion.setEnabled') return this.setEnabled(p.enabled);
    const device = this.online();
    if (action.startsWith('guardian.')) {
      demand(!app.ui.agrippa.upgrade_required,'upgrade');
      return this.workspaces.action(action,p);
    }
    if (action === 'agrippa.syncModels') return this.models.send(device,p);
    if (action === 'agrippa.devices') {
      await device.command('devices');
      return;
    }
    const account = app.ui.agrippa;
    const target = account.devices.find(d=>d.id === p.device_id && d.id !== account.device_id);
    demand(target,'changed');
    if (action === 'agrippa.select') account.selected_device_id = target.id;
    else if (action === 'agrippa.ping') {
      account.last_result = {pending:true};
      app.publish();
      try {
        await device.command('ping',{to:target.id,payload:{message:'Agrippa'}});
        app.ui.agrippa.last_result = {pending:false};
      } catch {
        app.ui.agrippa.last_result = {error:app.t('No reply. Check the device connection.','对方没有响应，请检查设备连接。')};
      }
    } else throw fault('invalid');
    app.publish();
  }
}
module.exports = {Network};
