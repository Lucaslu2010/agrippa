'use strict';

const fs = require('node:fs');
const {join,dirname} = require('node:path');
const {createCipheriv,createDecipheriv,randomBytes,randomUUID} = require('node:crypto');

function fault(code, detail) {
  return Object.assign(new Error(code), {code, detail});
}
function demand(ok, code = 'invalid') {
  if (!ok) throw fault(code);
}
function privateDir(dir) {
  fs.mkdirSync(dir, {recursive:true, mode:0o700});
  const info = fs.lstatSync(dir);
  demand(info.isDirectory() && !info.isSymbolicLink(), 'storage');
  if (process.platform !== 'win32') {
    demand(info.uid === process.getuid(), 'storage');
    if (info.mode & 0o077) fs.chmodSync(dir, 0o700);
  }
}

function atomic(file, data, prefix = '.') {
  const parent = dirname(file);
  const temp = join(parent, prefix + randomUUID() + '.writing');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temp, file);
    if (process.platform !== 'win32') {
      const folder = fs.openSync(parent, 'r');
      try { fs.fsyncSync(folder); }
      finally { fs.closeSync(folder); }
    }
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
}

function read(file) {
  let info;
  try { info = fs.lstatSync(file); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  demand(info.isFile() && info.nlink === 1 && !info.isSymbolicLink(), 'storage');
  return fs.readFileSync(file);
}

const vaultMagic = Buffer.from('Agrippa desktop vault v2\0');

async function secureStorageAvailable(storage) {
  const available = await storage.isAsyncEncryptionAvailable();
  const backend = process.platform === 'linux' ? storage.getSelectedStorageBackend?.() : undefined;
  return available && !['basic_text','unknown'].includes(backend);
}

function vaultValues(json) {
  const data = JSON.parse(json);
  demand(data?.format === 1 && data.values !== null && typeof data.values === 'object' &&
    !Array.isArray(data.values),'vault');
  return data.values;
}

async function saveVault(file,storage,values) {
  demand(await secureStorageAvailable(storage),'vault');
  const key = randomBytes(32);
  try {
    const wrapped = await storage.encryptStringAsync(key.toString('hex'));
    demand(Buffer.isBuffer(wrapped) && wrapped.length > 0,'vault');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(wrapped.length);
    const header = Buffer.concat([vaultMagic,length,wrapped]);
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm',key,nonce,{authTagLength:16});
    cipher.setAAD(header);
    const ciphertext = cipher.update(JSON.stringify({format:1,values}),'utf8');
    atomic(file,Buffer.concat([header,nonce,ciphertext,cipher.final(),cipher.getAuthTag()]),'.vault-');
  } finally { key.fill(0); }
}

async function loadVault(encrypted,storage) {
  if (!encrypted.subarray(0,vaultMagic.length).equals(vaultMagic)) {
    const {result} = await storage.decryptStringAsync(encrypted);
    return {values:vaultValues(result),rewrite:true};
  }
  const wrappedStart = vaultMagic.length + 4;
  const wrappedEnd = wrappedStart + encrypted.readUInt32BE(vaultMagic.length);
  demand(wrappedEnd > wrappedStart && encrypted.length > wrappedEnd + 12 + 16,'vault');
  const {result,shouldReEncrypt} = await storage.decryptStringAsync(encrypted.subarray(wrappedStart,wrappedEnd));
  demand(typeof result === 'string' && /^[a-f0-9]{64}$/.test(result),'vault');
  const key = Buffer.from(result,'hex');
  try {
    const nonce = encrypted.subarray(wrappedEnd,wrappedEnd + 12);
    const decipher = createDecipheriv('aes-256-gcm',key,nonce,{authTagLength:16});
    decipher.setAAD(encrypted.subarray(0,wrappedEnd));
    decipher.setAuthTag(encrypted.subarray(-16));
    const clear = Buffer.concat([decipher.update(encrypted.subarray(wrappedEnd + 12,-16)),decipher.final()]);
    return {values:vaultValues(clear.toString('utf8')),rewrite:shouldReEncrypt};
  } finally { key.fill(0); }
}

// Desktop credentials are independent of the runtime profile. A locked
// existing vault is never overwritten by a new in-memory session.
class Vault {
  #data = {};
  #tail = Promise.resolve();

  constructor(directory, storage) {
    this.file = join(directory,'credentials.bin');
    this.storage = storage;
    this.status = 'uninitialized';
  }
  #enqueue(work) {
    const operation = this.#tail.then(work);
    this.#tail = operation.catch(() => {});
    return operation;
  }
  open() {
    return this.#enqueue(async () => {
      try {
        const encrypted = read(this.file);
        const available = await secureStorageAvailable(this.storage);
        if (encrypted) {
          demand(available,'vault');
          const {values,rewrite} = await loadVault(encrypted,this.storage);
          if (rewrite) await saveVault(this.file,this.storage,values);
          this.#data = values;
        }
        this.transient = !available;
        this.status = 'ready';
      } catch {
        this.status = 'authorization_required';
      }
    });
  }
  get(key) {
    demand(this.status === 'ready','vault');
    return Object.hasOwn(this.#data,key) ? structuredClone(this.#data[key]) : null;
  }
  put(key,value) {
    return this.#enqueue(async () => {
      demand(this.status === 'ready','vault');
      const next = {...this.#data};
      if (value == null) delete next[key];
      else next[key] = structuredClone(value);
      if (!this.transient) {
        try { await saveVault(this.file,this.storage,next); }
        catch { throw fault('vault'); }
      }
      this.#data = next;
    });
  }
  flush() { return this.#tail; }
}

function session(title, id = randomUUID()) {
  return {id, title, messages:[], pinned:false, archived:false,
    transcriptRevision:randomUUID(), followUps:{items:[], after:null}};
}
function emptyHistory(title) {
  const initial = {...session(title),untitled:true};
  return {sessions:[initial], selectedSessionID:initial.id, openSessionIDs:[initial.id],
    sideTasks:[], selectedSideTaskID:null, memories:[], skills:[], activities:[],
    conversationIntents:[], hatchReceipts:[], pairedReceipts:[]};
}
function initial() {
  return {version:1,mode:'localOnly', providers:[], modelHierarchy:[],
    preferences:{language:'System', appearance:'system', density:'comfortable',
      singleModelMode:true, singleModel:null, autoMode:false, notifications:false,
      reducedMotion:false, approvalReviewerHierarchy:[]},
    capabilities:{files:true,terminal:true,memory:true,skills:true}, profiles:{}, devices:{}};
}
function recover(history) {
  for (const row of history.sessions) {
    row.followUps.after = null;
    for (const message of row.messages) {
      if (message.completion === 'streaming') message.completion = 'failed';
    }
  }
  for (const intent of history.conversationIntents) {
    if (!['complete','failed'].includes(intent.status)) {
      intent.status = intent.kind === 'text' ? 'failed' : 'unknown';
    }
  }
  for (const task of history.sideTasks) {
    if (['running','intervened','ending','summarizing'].includes(task.state)) task.state = 'failed';
  }
}

class Store {
  constructor(root) {
    privateDir(root);
    this.root = root;
    this.file = join(root,'desktop.json');
    const saved = read(this.file);
    this.data = saved === null ? initial() : JSON.parse(saved.toString('utf8'));
    demand(this.data.version === 1 && this.data.profiles && Array.isArray(this.data.providers),'storage');
    for (const history of Object.values(this.data.profiles)) recover(history);
    this.locked = false;
    this.save();
  }
  save() {
    demand(!this.locked,'storage');
    try { atomic(this.file, JSON.stringify(this.data)); }
    catch { this.locked = true; throw fault('storage'); }
  }
  selectProfile(key, title) {
    demand(key === 'local' || /^account-[a-z0-9-]{1,96}$/i.test(key));
    if (!Object.hasOwn(this.data.profiles,key)) {
      this.data.profiles[key] = emptyHistory(title);
      this.save();
    }
    return this.data.profiles[key];
  }
  runtimeHome(key) {
    demand(Object.hasOwn(this.data.profiles,key));
    return join(this.root,'profiles',key);
  }
}

module.exports = {Store,Vault,atomic,privateDir,fault,demand,session,emptyHistory};
