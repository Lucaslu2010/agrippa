'use strict';

const {Device} = require('./transport.cjs');
const {Pairing} = require('./companion.cjs');
const {demand,fault} = require('./storage.cjs');
const {WorkspaceSync} = require('./sync.cjs');

const publicDevice = ({id,name,platform,online,chat_available}) => ({id,name,platform,online,chat_available});
const signedOut = () => ({status:'signed_out',devices:[]});

class Network {
  constructor(app,server = 'https://agrippa.wh1spered.com') {
    this.app = app;
    this.server = server;
    this.workspaces = new WorkspaceSync(app);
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
    const account = this.account;
    demand(account && bound.account_id === account.account_id && bound.device_id === account.device_id,'offline');
    return this.online().command('sync',{operation,payload});
  }
  update(payload) { this.workspaces.update(payload); }
  state({status,account,device_id,devices}) {
    const app = this.app;
    const previous = app.ui.agrippa;
    if (status !== 'online') this.clearPairing();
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
        account:{id:account.id,username:account.username},device_id,devices:items,
        selected_device_id:items.find(d=>d.id === previous.selected_device_id)?.id,last_result:previous.last_result};
    } else if (!app.ui.transition.pending && !this.account) app.ui.agrippa = signedOut();
    app.publish();
  }
  disconnect(status) {
    const app = this.app;
    this.stop();
    if (app.engine) app.engine.disconnected();
    app.setOwner(null);
    app.ui.agrippa = {...signedOut(),status};
    app.publish();
  }
  stop() {
    this.clearPairing();
    if (this.device) this.stopping = this.device.stop();
    this.device = null;
    return this.stopping;
  }
  async authenticate(p) {
    const app = this.app;
    const credentials = p ? null : app.vault.get('account');
    if (!p) demand(credentials && credentials.server === this.server,'signin');
    else demand(!this.account && typeof p.username === 'string' && p.username.trim() &&
      typeof p.password === 'string' && p.password && app.vault.status === 'ready','signin');
    this.stop();
    app.setOwner(null);
    app.ui.agrippa = {status:'connecting',devices:[]};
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
      if (device !== this.device || !this.pairing || app.ui.transition.pending) return;
      const encrypted = this.pairing.receive(request_id,payload,request=>app.companion.request(request));
      // An empty reply ends a failed pairing immediately. No reply looks like an offline desktop.
      void device.command('companion_reply',{request_id,payload:encrypted}).catch(()=>{
        if (device === this.device) { this.clearPairing(); app.publish(); }
      });
    });
    device.start();
    try {
      if (p) await device.command('login',{server:this.server,username:p.username.trim(),password:p.password,
        device_name:'Agrippa ' + ({win32:'Windows',darwin:'macOS',linux:'Linux'}[process.platform] || 'Desktop')});
      else await device.command('resume',{credentials});
      demand(this.account && device === this.device,'signin');
    } catch (error) {
      if (device === this.device) this.disconnect(p ? 'signed_out':'offline');
      throw p ? fault('signin') : error;
    }
  }
  async transition(action,p) {
    const app = this.app;
    app.idle();
    app.ui.transition.pending = true;
    app.publish();
    try {
      if (action === 'connection.setMode') {
        demand(['localOnly','connected'].includes(p.mode));
        if (p.mode === app.data.mode) return;
        this.stop();
        app.ui.agrippa = signedOut();
        app.data.mode = app.ui.mode = p.mode;
        app.setOwner(p.mode === 'localOnly' ? 'local':null);
        app.commit();
        if (p.mode === 'connected' && app.vault.status === 'ready' && app.vault.get('account'))
          await this.authenticate(null);
      } else if (action === 'agrippa.logout') {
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
      app.publish();
    }
  }
  clearPairing() {
    clearTimeout(this.timer);
    this.pairing?.close();
    this.pairing = null;
    this.app.ui.pairedChat = false;
  }
  async disable() {
    this.clearPairing();
    this.app.publish();
    if (this.device) await this.device.command('companion_mode',{enabled:false});
  }
  async pair() {
    const device = this.online();
    if (!this.pairing) {
      await device.command('companion_mode',{enabled:true});
      demand(device === this.online(),'offline');
      this.pairing = new Pairing(this.account.device_id);
      this.app.ui.pairedChat = true;
      this.timer = setTimeout(()=>void this.disable().catch(()=>{}),this.pairing.expires - Date.now());
      this.app.publish();
    }
    return this.app.host.pair(this.pairing.code());
  }
  async action(action,p) {
    const app = this.app;
    if (action !== 'connection.setMode') demand(app.data.mode === 'connected','offline');
    if (['connection.setMode','agrippa.login','agrippa.logout','agrippa.restore'].includes(action))
      return this.transition(action,p);
    if (action === 'companion.stop') return this.disable();
    if (action === 'companion.pair') return this.pair();
    const device = this.online();
    if (action.startsWith('guardian.')) return this.workspaces.action(action,p);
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
