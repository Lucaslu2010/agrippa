'use strict';

const {spawn} = require('node:child_process');
const {randomUUID, randomBytes} = require('node:crypto');
const {EventEmitter} = require('node:events');
const {dirname} = require('node:path');
const {createInterface} = require('node:readline');
const WebSocket = require('ws');
const {fault, demand} = require('./storage.cjs');

function environment() {
  const keys = ['PATH','HOME','USER','LANG','LC_ALL','TMPDIR','TEMP','TMP','TZ','SHELL',
    'SystemRoot','SYSTEMDRIVE','COMSPEC','USERNAME','USERPROFILE','LOCALAPPDATA','APPDATA',
    'PATHEXT','HOMEDRIVE','HOMEPATH','ProgramFiles','ProgramFiles(x86)','ProgramData',
    'PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS','XDG_DATA_HOME','XDG_CONFIG_HOME','XDG_RUNTIME_DIR'];
  return Object.fromEntries(keys.filter(k => process.env[k]).map(k => [k, process.env[k]]));
}

// An interpreter can still be flushing the current profile after SIGTERM.
function stopChild(child) {
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return;
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(deadline);
      child.off('exit',done);
      child.off('error',done);
      resolve();
    };
    const deadline = setTimeout(()=>child.kill('SIGKILL'),8000);
    child.once('exit',done);
    child.once('error',done);
    child.kill();
  });
}

class Requests extends EventEmitter {
  constructor() {
    super();
    this.pending = new Map();
  }
  track(id, timeout, send) {
    demand(this.pending.size < 128, 'busy');
    return new Promise((resolve,reject) => {
      const timer = setTimeout(() => this.finish(id, null, fault('timeout')), timeout);
      this.pending.set(id, {timer, resolve, reject});
      try { send(); } catch (error) { this.finish(id, null, error); }
    });
  }
  finish(id, value, error) {
    const job = this.pending.get(id);
    if (!job) return;
    clearTimeout(job.timer);
    this.pending.delete(id);
    if (error) job.reject(error);
    else job.resolve(value);
  }
  drain(error) {
    for (const id of this.pending.keys()) this.finish(id, null, error);
  }
}

const REQUIRED = ['open','submit','operation','hatch','summary.attach','sync','cancel','chat'];
class Runtime extends Requests {
  constructor({paths, home, profile, transport, rotated}) {
    super();
    this.paths = paths;
    this.home = home;
    this.profile = profile;
    this.transport = transport;
    this.rotated = rotated;
    this.counter = 1;
    this.ended = false;
  }

  async start({proposal, secrets, account}) {
    const {paths,home} = this;
    demand(!this.child && !this.ended, 'runtime');
    // The shared YAML reader requires a block mapping. Each value is JSON, a
    // YAML subset, so endpoint and model text can never become new properties.
    const routing = Object.entries(proposal)
      .map(([key,value]) => key + ': ' + JSON.stringify(value) + '\n').join('');
    demand(Buffer.byteLength(routing) <= 128 * 1024,'model');
    const token = randomBytes(32).toString('hex');
    const env = {...environment(), ...secrets, GUARDIAN_HARNESS:'1',
      AGRIPPA_HOME:home, GUARDIAN_HARNESS_HOME:home, AGRIPPA_RUNTIME_TOKEN:token};
    if (paths.source) env.AGRIPPA_TUI_SOURCE = paths.source;
    if (paths.packages) env.AGRIPPA_TUI_PACKAGES = paths.packages;
    const child = this.child = spawn(paths.python, ['-I','-S','-B','-u','-X','utf8', paths.launch,
      '--routing-stdin','runtime','--port','0','--parent-pid',String(process.pid)], {
      cwd:dirname(paths.launch), env, stdio:['pipe','pipe','pipe'], windowsHide:true,
    });
    const stop = () => this.disconnected();
    child.stdin.on('error',stop);
    child.stdin.end(routing);
    child.once('exit', stop);
    child.once('error', stop);
    // Runtime diagnostics can contain provider data. Do not display or write them.
    child.stderr.resume();
    const lines = createInterface({input:child.stdout});
    const port = await this.track('startup', 180000, () => {
      lines.on('line', line => {
        if (this.ended || line.length > 512 * 1024) return;
        const ready = /^AGRIPPA_RUNTIME_READY version=1 port=(\d{1,5})$/.exec(line);
        if (ready && +ready[1] <= 65535 && +ready[1] > 0) this.finish('startup', +ready[1]);
        const prefix = 'GUARDIAN_PRIVATE_CREDENTIAL_UPDATE ';
        if (!line.startsWith(prefix)) return;
        try {
          const frame = JSON.parse(line.slice(prefix.length));
          Promise.resolve(this.rotated(frame)).catch(() => this.emit('vaultError'));
        } catch { this.emit('vaultError'); }
      });
    });
    const headers = {Authorization:'Bearer ' + token};
    const origin = '127.0.0.1:' + port;
    const response = await fetch('http://' + origin + '/api/runtime',
      {headers, redirect:'error', signal:AbortSignal.timeout(10000)});
    demand(response.ok, 'runtime');
    const info = await response.json();
    demand(!this.ended && info.product === 'agrippa' && info.api_version === 1 &&
      info.rpc_protocol === 'tui-jsonrpc' && info.websocket_path === '/api/ws' &&
      info.features?.execution_context_fork && Array.isArray(info.methods) &&
      REQUIRED.every(name => info.methods.includes('agrippa.conversation.' + name)), 'runtime');
    await this.track('socket', 15000, () => {
      const socket = this.socket = new WebSocket('ws://' + origin + '/api/ws', {
        headers, handshakeTimeout:12000, followRedirects:false, perMessageDeflate:false,
        maxPayload: 32 * 1024 * 1024,
      });
      socket.once('open', () => this.finish('socket', true));
      socket.on('error', stop);
      socket.on('close', stop);
      socket.on('message', raw => {
        if (this.ended) return;
        try { this.receive(JSON.parse(raw.toString())); }
        catch { this.disconnected(); }
      });
    });
    if (account) await this.connectAccount(account);
    return this;
  }

  async connectAccount(account) {
    this.account = account;
    try { return await this.call('guardian.configure', account); }
    catch (error) { this.account = null; throw error; }
  }

  send(message) {
    demand(!this.ended && this.socket?.readyState === WebSocket.OPEN, 'runtime');
    this.socket.send(JSON.stringify({jsonrpc:'2.0', ...message}));
  }
  call(method, params = {}) {
    const id = this.counter++;
    // Opening or resuming a saved workspace can load the provider and tool catalog.
    const timeout = ['agrippa.conversation.open','agrippa.conversation.submit','agrippa.conversation.hatch',
      'session.create','session.resume','agrippa.conversation.chat','guardian.takeover','agrippa.recovery.preview',
      'agrippa.conversation.sync','guardian.configure','guardian.session.create'].includes(method) ? 180000 : 45000;
    return this.track(id, timeout, () => this.send({id,method,params}));
  }
  reply(id, result) { this.send({id,result}); }

  receive({id,method,params,result,error}) {
    if (!method && typeof id === 'number') {
      const failure = error && (error.code === 4704 ? fault('project',error.data?.reason) :
        error.code === 4703 ? fault('recovery',error.data?.recovery_reason) :
        fault(error.code === 4701 ? 'sync' : 'operation'));
      this.finish(id, result, failure);
      return;
    }
    if (method === 'guardian.sync' && id != null) {
      this.sync(id,params);
    } else if (method === 'approval' && typeof id === 'string') {
      this.emit('approval', {id, ...params, rpcID:id});
    } else if (method === 'clarify' && typeof id === 'string' && this.listenerCount('clarify')) {
      this.emit('clarify', {id,params});
    } else if (method === 'event') {
      this.emit('update', params);
    } else if (method === 'guardian.update') {
      this.emit('update', {type:method, payload:params});
    } else if (id != null) {
      this.send({id, error:{code:-32601,message:'Unsupported desktop request'}});
    }
  }
  async sync(id, params) {
    const bound = this.account;
    let frame = {ok:false,result:{},error:'Device unavailable'};
    if (bound && params.account_id === bound.account_id && params.device_id === bound.device_id &&
        typeof params.operation === 'string' && params.payload && typeof params.session_id === 'string') {
      try {
        const result = await this.transport(bound, params.operation, params.payload);
        frame = {ok:true,result};
      } catch { /* The runtime will keep its unconfirmed state. */ }
    }
    if (!this.ended && this.account === bound) {
      try { this.reply(id,frame); } catch { this.disconnected(); }
    }
  }
  disconnected() {
    if (this.ended) return;
    this.stop();
    this.emit('disconnected');
  }
  stop() {
    if (this.ended) return this.stopping;
    this.ended = true;
    this.drain(fault('runtime'));
    this.socket?.terminate();
    this.stopping = stopChild(this.child);
    return this.stopping;
  }
}

// One Rust helper per signed-in profile. Credentials and relay payloads stay
// in the main process. The reader drains replies even while a sync RPC awaits it.
class Device extends Requests {
  constructor(path, persist) {
    super();
    this.path = path;
    this.persist = persist;
    this.ended = false;
    this.receiving = Promise.resolve();
  }
  start(receiveModels = false) {
    demand(!this.child && !this.ended, 'offline');
    const child = this.child = spawn(this.path, receiveModels ? ['bridge','--model-vault'] : ['bridge'], {
      env:environment(), stdio:['pipe','pipe','ignore'], windowsHide:true,
    });
    const stop = () => {
      if (this.ended) return;
      this.stop();
      this.emit('disconnected');
    };
    child.stdin.on('error', stop);
    child.on('error', stop);
    child.once('exit', stop);
    const lines = createInterface({input:child.stdout});
    lines.on('line', data => {
      this.receiving = this.receiving.then(async () => {
        if (this.ended) return;
        const frame = JSON.parse(data);
        switch (frame.event) {
          case 'credentials': await this.persist(frame.credentials ?? null); break;
          case 'state': this.emit('state', frame); break;
          case 'result': {
            const code = typeof frame.error === 'string' && /^model_[a-z_]{1,32}$/.test(frame.error) ? frame.error : 'network';
            this.finish(frame.id, frame.result ?? {}, frame.ok === true ? null : fault(code));
            break;
          }
          case 'model_sync_incoming': this.emit('models',frame); break;
          case 'companion_request': this.emit('request', frame); break;
        }
      }).catch(stop);
    });
  }
  command(command, fields = {}) {
    demand(!this.ended && this.child?.stdin?.writable, 'offline');
    const id = randomUUID();
    return this.track(id, command === 'model_sync_send' ? 105000 : command === 'sync' ? 90000 : 45000, () =>
      this.child.stdin.write(JSON.stringify({...fields,command,id}) + '\n'));
  }
  stop() {
    if (this.ended) return this.stopping;
    this.ended = true;
    this.drain(fault('offline'));
    this.child?.stdin.end();
    this.stopping = stopChild(this.child);
    return this.stopping;
  }
}
module.exports = {Runtime,Device,environment};
