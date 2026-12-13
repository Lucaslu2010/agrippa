'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const {webcrypto,createCipheriv,randomBytes,randomUUID} = require('node:crypto');
const {Pairing} = require('../host/companion.cjs');

const source = readFileSync(join(__dirname,'../../../crates/agrippa-central/web/companion.js'),'utf8');
const BrowserClient = runInNewContext(source + '\nAgrippaCompanion', {
  crypto:webcrypto, TextEncoder, TextDecoder, btoa, atob,
});

test('browser client pairs with Electron and authenticates both directions', async () => {
  const device = {id:randomUUID()};
  const host = new Pairing(device.id);
  const code = host.code();
  assert.match(code,/^[0-9A-F]{4}(?:-[0-9A-F]{4}){15}$/);
  assert.notEqual(code,new Pairing(device.id).code());
  let requests = 0;
  let alterReply = false;
  const relay = async (_url,_method,envelope) => {
    const perform = message => {
      assert.equal(message.action,'list');
      requests++;
      return {more:false};
    };
    const {device_id,request_id,payload} = envelope;
    assert.equal(device_id,device.id);
    const response = host.receive(request_id,payload,perform);
    assert.ok(response);
    assert.equal(host.receive(request_id,payload,perform),'');
    const raw = Buffer.from(response,'base64url');
    assert.equal(raw.length,12 + Buffer.byteLength('{"more":false}') + 16);
    if (alterReply) raw[raw.length - 1] ^= 1;
    return {payload:raw.toString('base64url')};
  };
  const client = await BrowserClient.pair(device,code.toLowerCase().replaceAll('-',' -\n'),relay);
  assert.equal((await client.call({action:'list'})).more,false);
  alterReply = true;
  await assert.rejects(client.call({action:'list'}),/pairing_required/);
  assert.equal(requests,2);
  for (const invalid of [null, 'a'.repeat(32), 'f'.repeat(63), 'f'.repeat(65), 'z'.repeat(64)]) {
    await assert.rejects(BrowserClient.pair(device,invalid,relay),/pairing_code_format/);
  }
});

test('Electron rejects the previous AAD domain even with a valid AES-256-GCM tag', () => {
  const device = randomUUID(), id = randomUUID();
  const host = new Pairing(device);
  const key = Buffer.from(host.code().replaceAll('-',''),'hex');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',key,nonce);
  cipher.setAAD(Buffer.from(['agrippa-companion-v1','request',device,id].join('\n')));
  const body = JSON.stringify({action:'list',issued:Date.now()});
  const frame = Buffer.concat([nonce,cipher.update(body),cipher.final(),cipher.getAuthTag()]);
  assert.equal(host.receive(id,frame.toString('base64url'),assert.fail),'');
});
