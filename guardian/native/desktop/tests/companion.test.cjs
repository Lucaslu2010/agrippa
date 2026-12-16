'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync,readFileSync,rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {runInNewContext} = require('node:vm');
const {webcrypto,randomUUID} = require('node:crypto');
const {Companion,CompanionHost} = require('../host/companion.cjs');
const {Desktop} = require('../host/desktop.cjs');
const {Network} = require('../host/network.cjs');
const {Device} = require('../host/transport.cjs');
const {complete} = require('../host/conversations.cjs');

const source = readFileSync(join(__dirname,'../../../crates/agrippa-central/web/companion.js'),'utf8');
const BrowserClient = runInNewContext(source + '\nAgrippaCompanion', {
  crypto:webcrypto, TextEncoder, TextDecoder, btoa, atob,
});

test('browser requests use independent keys and authenticate both directions with Electron', async () => {
  const id = randomUUID();
  const host = new CompanionHost(id);
  const device = {id,online:true,chat_available:true,chat_public_key:host.publicKey};
  const publicKeys = new Set();
  let requests = 0, alterReply = false;
  const relay = async (_url,_method,{device_id,request_id,payload}) => {
    assert.equal(device_id,id);
    const raw = Buffer.from(payload,'base64url');
    assert.equal(raw[0],4);
    assert.equal(raw.includes('list-private-threads'),false);
    publicKeys.add(raw.subarray(0,65).toString('base64url'));
    assert.equal(host.receive(randomUUID(),payload,assert.fail),'');
    assert.equal(host.receive(request_id,payload + '=',assert.fail),'');
    const corrupted = Buffer.from(raw);
    corrupted[corrupted.length - 1] ^= 1;
    assert.equal(host.receive(request_id,corrupted.toString('base64url'),assert.fail),'');
    corrupted.fill(0,1,65);
    assert.equal(host.receive(request_id,corrupted.toString('base64url'),assert.fail),'');
    const response = host.receive(request_id,payload,message => {
      requests++;
      return {action:message.action};
    });
    if (!response) return {payload:''};
    assert.equal(host.receive(request_id,payload,assert.fail),'');
    const returned = Buffer.from(response,'base64url');
    assert.equal(returned.includes('list-private-threads'),false);
    if (alterReply) returned[returned.length - 1] ^= 1;
    return {payload:returned.toString('base64url')};
  };
  const client = await BrowserClient.connect(device,relay);
  const message = {action:'list-private-threads'};
  assert.equal((await client.call(message)).action,message.action);
  alterReply = true;
  await assert.rejects(client.call(message),/unavailable/);
  assert.equal(requests,2);
  assert.equal(publicKeys.size,2);
  host.close();
  await assert.rejects(client.call(message),/unavailable/);
  assert.equal(requests,2);
});

test('resending a message saved by an older desktop preserves its thread and contents', () => {
  const messageID = randomUUID();
  const row = {id:randomUUID(),title:'Saved thread',textOnly:true,transcriptRevision:randomUUID(),
    messages:[{id:'previous-' + messageID,role:'user',text:'First text'}]};
  const chat = new Companion({history:{sessions:[row]},ui:{transition:{}},turns:{busy:()=>false}});
  assert.equal(chat.request({action:'send',messageID,text:'First text'}).thread.id,row.id);
  assert.deepEqual(chat.request({action:'send',messageID,text:'Different text'}),{error:'changed'});
  assert.equal(row.messages.length,1);
});

test('older Central keeps the same profile without advertising or sending incompatible files', async () => {
  const server = 'http://127.0.0.1:12345', device_id = randomUUID();
  const frame = {status:'online',account:{id:'first'},device_id,devices:[]};
  const calls = [];
  const app = {
    data:{mode:'connected'},history:{},store:{},publish(){},report(){},
    vault:{get:()=>({server,account_id:'first',device_id})},
    ui:{runtimeOwner:'account-first',transition:{},companionEnabled:true,agrippa:{}},
    setOwner(owner){ assert.equal(owner,'account-first'); },
  };
  const network = new Network(app,server);
  network.device = {async command(name) { calls.push(name); }};
  network.state({...frame,upgrade_required:true});
  assert.deepEqual(calls,[]);
  assert.equal(app.ui.agrippa.status,'online');
  assert.equal(app.ui.agrippa.upgrade_required,true);
  await assert.rejects(network.action('guardian.refresh',{}),{code:'upgrade'});
  await network.action('agrippa.devices',{});
  assert.deepEqual(calls,['devices']);
  network.state({...frame,upgrade_required:false});
  assert.deepEqual(calls,['devices','companion_mode']);
});

test('chat sharing retries a failed change only while it is still wanted', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const app = {
    data:{mode:'connected'},history:{},store:{},commit(){},publish(){},report(){},
    ui:{runtimeOwner:'account-first',transition:{},companionEnabled:true,
      agrippa:{account:{id:'first'},device_id:randomUUID(),status:'online'}},
  };
  const network = new Network(app);
  const attempts = [];
  let fail = true;
  network.device = {async command(command,{public_key}) {
    assert.equal(command,'companion_mode');
    attempts.push(public_key);
    if (fail) throw Error('temporarily unavailable');
  },stop(){}};
  await network.startCompanion();
  assert.equal(attempts.length,1);
  assert.ok(attempts[0]);
  fail = false;
  t.mock.timers.tick(5000);
  assert.deepEqual(attempts,[attempts[0],attempts[0]]);
  fail = true;
  await network.setEnabled(false);
  fail = false;
  t.mock.timers.tick(5000);
  assert.deepEqual(attempts.slice(2),[null,null]);
  fail = true;
  await network.setEnabled(true);
  fail = false;
  await network.setEnabled(false);
  t.mock.timers.tick(15000);
  assert.deepEqual(attempts.slice(4),[attempts[4],null]);
  assert.notEqual(attempts[4],attempts[0]);
  fail = true;
  await network.setEnabled(true);
  network.stop();
  t.mock.timers.tick(15000);
  assert.equal(attempts.length,7);
});

test('sharing follows account, connectivity and the saved Settings preference', async t => {
  const root = mkdtempSync(join(tmpdir(),'agrippa-companion-'));
  const server = 'http://127.0.0.1:12345';
  let app, bridge, deviceID, accountID, advertised, reply, pause;
  const announcements = [], errors = [];
  const state = status => {
    bridge.emit('state',{status,account:{id:accountID,username:accountID},device_id:deviceID,
      devices:[{id:deviceID,online:status === 'online',chat_available:!!advertised,chat_public_key:advertised}]});
  };
  t.mock.method(Device.prototype,'start',function() { bridge = this; });
  t.mock.method(Device.prototype,'command',async function(command,fields) {
    if (command === 'login' || command === 'resume') {
      accountID = fields.username ?? fields.credentials.account_id;
      deviceID = fields.credentials?.device_id ?? randomUUID();
      advertised = null;
      await this.persist({account_id:accountID,device_id:deviceID,server});
      state('online');
    } else if (command === 'companion_mode') {
      announcements.push(fields.public_key);
      if (fields.public_key === null && pause) await pause.promise;
      advertised = fields.public_key;
      state('online');
    } else if (command === 'companion_reply') reply = fields;
    else if (command !== 'logout') assert.fail('Unexpected bridge command ' + command);
  });
  t.after(async () => { await app?.close(); rmSync(root,{recursive:true,force:true}); });
  const open = async () => {
    if (app) await app.close();
    app = new Desktop({root,paths:{},server,locale:'en',
      storage:{isAsyncEncryptionAvailable:async () => false},
      host:{publish(){},error:e=>errors.push(e)}});
    await app.open();
  };
  const login = async username => {
    await app.action('connection.setMode',{mode:'connected'});
    await app.action('agrippa.login',{username,password:'fixture'});
  };
  const client = () => BrowserClient.connect(app.ui.agrippa.devices[0],async (_url,_method,{request_id,payload}) => {
    reply = null;
    bridge.emit('request',{request_id,payload});
    assert.equal(reply?.request_id,request_id);
    return reply;
  });
  const configure = enabled => app.action('companion.setEnabled',{enabled});
  await open();
  await login('first');
  assert.equal(app.ui.companionActive,true);
  const firstKey = advertised, first = await client();
  const row = app.history.sessions[0];
  row.title = 'Private desktop history';
  row.messages = [complete('user','hello')];
  app.commit();
  assert.equal((await first.call({action:'list'})).threads[0].title,row.title);
  state('online');
  state('online');
  assert.deepEqual(announcements,[firstKey]);

  state('reconnecting');
  assert.equal(app.ui.companionActive,false);
  await assert.rejects(first.call({action:'list'}),/unavailable/);
  state('online');
  assert.notEqual(advertised,firstKey);
  await assert.rejects(first.call({action:'list'}),/unavailable/);
  const reconnected = await client();
  assert.equal((await reconnected.call({action:'list'})).threads[0].title,row.title);
  pause = Promise.withResolvers();
  const disabling = configure(false);
  assert.equal(app.ui.companionActive,false);
  assert.equal(app.ui.companionEnabled,false);
  await assert.rejects(reconnected.call({action:'list'}),/unavailable/);
  pause.resolve();
  await disabling;
  assert.equal(advertised,null);
  await open();
  await login('first');
  assert.equal(app.ui.companionEnabled,false);
  assert.equal(app.ui.companionActive,false);
  assert.equal(advertised,null);
  const lastBridge = bridge;
  await app.action('agrippa.logout');
  await login('second');
  assert.equal(app.ui.companionEnabled,true);
  const second = await client();
  assert.equal((await second.call({action:'list'})).threads.length,0);
  await assert.rejects(reconnected.call({action:'list'}),/unavailable/);
  lastBridge.emit('state',{status:'reconnecting'});
  assert.equal(app.ui.companionActive,true);
  await app.action('connection.setMode',{mode:'localOnly'});
  assert.equal(app.ui.companionActive,false);
  await assert.rejects(configure(true),{code:'offline'});
  await app.action('connection.setMode',{mode:'connected'});
  assert.equal(app.ui.companionActive,true);
  await assert.rejects(second.call({action:'list'}),/unavailable/);
  await app.action('agrippa.logout');
  await login('first');
  assert.equal(app.ui.companionEnabled,false);
  await configure(true);
  assert.equal(app.ui.companionActive,true);
  assert.equal((await (await client()).call({action:'list'})).threads[0].title,row.title);
  await assert.rejects(reconnected.call({action:'list'}),/unavailable/);
  assert.deepEqual(errors,[]);
});
