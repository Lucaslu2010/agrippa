'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {createDecipheriv,randomBytes} = require('node:crypto');
const {existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {Vault} = require('../host/storage.cjs');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'agrippa-vault-'));
  t.after(() => rmSync(root,{recursive:true,force:true}));
  const records = new Map();
  const storage = {
    available:true, generation:1,
    isAsyncEncryptionAvailable() { return this.available; },
    getSelectedStorageBackend() { return 'gnome_libsecret'; },
    async encryptStringAsync(result) {
      if (this.refuseWrite) throw new Error('keyring locked');
      const token = randomBytes(32);
      records.set(token.toString('hex'),{result,generation:this.generation});
      return token;
    },
    async decryptStringAsync(token) {
      const record = records.get(token.toString('hex'));
      if (!record) throw new Error('unrecognized keyring data');
      return {result:record.result,shouldReEncrypt:record.generation !== this.generation};
    },
  };
  async function open() {
    const vault = new Vault(root,storage);
    await vault.open();
    return vault;
  }
  return {file:join(root,'credentials.bin'),open,storage,records};
}

test('fresh vault, overlapping authorization and edits, deletion and restart',async t => {
  const {file,open,records} = fixture(t);
  const vault = await open();
  assert.equal(vault.status,'ready');
  assert.equal(vault.transient,false);
  const original = {apiKey:'synthetic vault credential'};
  await vault.put('provider',original);
  const first = readFileSync(file);
  const [[handle,{result}]] = records;
  assert.match(result,/^[0-9a-f]{64}$/);
  const key = Buffer.from(result,'hex');
  assert.equal(first.includes(key),false);
  assert.equal(first.includes(original.apiKey),false);
  const wrapped = Buffer.from(handle,'hex');
  const wrappedStart = first.indexOf(wrapped);
  assert.ok(wrappedStart >= 4);
  assert.equal(first.readUInt32BE(wrappedStart - 4),wrapped.length);
  const headerEnd = wrappedStart + wrapped.length;
  const nonce = first.subarray(headerEnd,headerEnd + 12);
  const decipher = createDecipheriv('aes-256-gcm',key,nonce,{authTagLength:16});
  decipher.setAAD(first.subarray(0,headerEnd));
  decipher.setAuthTag(first.subarray(-16));
  const clear = Buffer.concat([decipher.update(first.subarray(headerEnd + 12,-16)),decipher.final()]);
  assert.deepEqual(JSON.parse(clear.toString()).values,{provider:original});
  assert.deepEqual((await open()).get('provider'),original);
  await Promise.all([vault.put('account',{token:'new'}),vault.open(),vault.put('provider',null)]);
  const reopened = await open();
  assert.deepEqual(reopened.get('account'),{token:'new'});
  assert.equal(reopened.get('provider'),null);
  assert.equal(readFileSync(file).equals(first),false);
});

test('legacy credentials migrate after decoding and retain all entries after restart',async t => {
  const {file,open,storage} = fixture(t);
  const values = {account:{device_id:'fixture'},provider:{apiKey:'fixture'}};
  const legacy = await storage.encryptStringAsync(JSON.stringify({format:1,values}));
  writeFileSync(file,legacy);
  assert.deepEqual((await open()).get('account'),values.account);
  const migrated = readFileSync(file);
  assert.notDeepEqual(migrated,legacy);
  assert.deepEqual((await open()).get('provider'),values.provider);
  assert.deepEqual(readFileSync(file),migrated);
});

test('invalid legacy data and a failed migration preserve the original file',async t => {
  const {file,open,storage} = fixture(t);
  const invalid = await storage.encryptStringAsync('{"format":1,"values":[]}');
  const valid = await storage.encryptStringAsync('{"format":1,"values":{"provider":{"apiKey":"old"}}}');
  for (const original of [randomBytes(32),invalid,valid]) {
    writeFileSync(file,original);
    storage.refuseWrite = original === valid;
    const vault = await open();
    assert.equal(vault.status,'authorization_required');
    assert.throws(() => vault.get('provider'),{code:'vault'});
    await assert.rejects(vault.put('provider',{apiKey:'replacement'}),{code:'vault'});
    assert.deepEqual(readFileSync(file),original);
  }
  storage.refuseWrite = false;
  assert.deepEqual((await open()).get('provider'),{apiKey:'old'});
});

test('changes to a sealed vault lock it and leave its bytes untouched',async t => {
  const {file,open,storage,records} = fixture(t);
  const vault = await open();
  await vault.put('provider',{apiKey:'synthetic'});
  const sealed = readFileSync(file);
  storage.generation++;
  const [[handle,record]] = records;
  const wrapped = Buffer.from(handle,'hex');
  const wrappedStart = sealed.indexOf(wrapped);
  const alias = Buffer.from(wrapped);
  alias[0] ^= 1;
  records.set(alias.toString('hex'),record);
  for (const offset of [0,wrappedStart,wrappedStart + wrapped.length,sealed.length - 17,sealed.length - 1]) {
    const changed = Buffer.from(sealed);
    changed[offset] ^= 1;
    writeFileSync(file,changed);
    const locked = await open();
    assert.equal(locked.status,'authorization_required');
    await assert.rejects(locked.put('provider',null),{code:'vault'});
    assert.deepEqual(readFileSync(file),changed);
  }
});

test('an unavailable backend permits transient use only while the vault file is absent',async t => {
  const {file,open,storage} = fixture(t);
  storage.available = false;
  const temporary = await open();
  await temporary.put('provider',{apiKey:'transient'});
  assert.deepEqual(temporary.get('provider'),{apiKey:'transient'});
  assert.equal(temporary.transient,true);
  assert.equal(existsSync(file),false);
  storage.available = true;
  const persistent = await open();
  assert.equal(persistent.get('provider'),null);
  await persistent.put('provider',{apiKey:'durable'});
  const before = readFileSync(file);
  storage.available = false;
  await assert.rejects(persistent.put('provider',null),{code:'vault'});
  assert.deepEqual(persistent.get('provider'),{apiKey:'durable'});
  assert.equal((await open()).status,'authorization_required');
  assert.deepEqual(readFileSync(file),before);
});

test('backend key rotation waits for a successful reseal and preserves the credentials',async t => {
  const {file,open,storage} = fixture(t);
  await (await open()).put('provider',{apiKey:'rotation'});
  const original = readFileSync(file);
  storage.generation++;
  storage.refuseWrite = true;
  assert.equal((await open()).status,'authorization_required');
  assert.deepEqual(readFileSync(file),original);
  storage.refuseWrite = false;
  assert.deepEqual((await open()).get('provider'),{apiKey:'rotation'});
  const rotated = readFileSync(file);
  assert.notDeepEqual(rotated,original);
  assert.deepEqual((await open()).get('provider'),{apiKey:'rotation'});
  assert.deepEqual(readFileSync(file),rotated);
});

test('batch imports preserve existing keys, roll back failed metadata, and remain encrypted after reopening',async t=>{
  const {file,open,storage}=fixture(t);
  const vault=await open();
  const old={apiKey:'synthetic-old'};
  const id='c6f8f792-b9c2-46dd-8fe2-52a9ee9a5db7';
  const another='d247e80d-671a-4548-acd6-90825894d820';
  const tokens={tokens:{access_token:'synthetic-imported',refresh_token:'synthetic-refresh'}};
  const records=new Map([[id,tokens],[another,{apiKey:'synthetic-new'}]]);
  await vault.put('account',old);
  const original=readFileSync(file);
  let attempts=0;
  await assert.rejects(vault.addProviders(records,()=>{attempts++;throw new Error('metadata unavailable');}),/metadata unavailable/);
  assert.equal(attempts,1);
  assert.deepEqual(readFileSync(file),original);
  assert.equal(vault.get(id),null);
  assert.equal((await open()).get(another),null);
  storage.refuseWrite=true;
  await assert.rejects(vault.addProviders(records,()=>attempts++),{code:'vault'});
  assert.equal(attempts,1);
  assert.deepEqual(readFileSync(file),original);
  storage.refuseWrite=false;
  await vault.addProviders(records,()=>attempts++);
  await assert.rejects(vault.addProviders(records,()=>attempts++),{code:'vault'});
  await assert.rejects(vault.addProviders(new Map([['account',tokens]]),()=>attempts++),{code:'vault'});
  assert.equal(attempts,2);
  const restored=await open();
  assert.deepEqual(restored.get(id),tokens);
  assert.deepEqual(restored.get('account'),old);
  assert.deepEqual(restored.get(another),{apiKey:'synthetic-new'});
  assert(!readFileSync(file).includes('synthetic-'));
});
