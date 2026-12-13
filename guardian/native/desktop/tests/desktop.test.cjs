'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync,rmSync,readFileSync,existsSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {randomUUID} = require('node:crypto');
const {setImmediate:tick} = require('node:timers/promises');
const {EventEmitter} = require('node:events');
const {Desktop} = require('../host/desktop.cjs');

class Runtime extends EventEmitter {
  constructor() {
    super();
    this.submitted = [];
    this.receipts = new Map();
  }
  async start() { return this; }
  async call(method,params) {
    const {conversation_id,operation_id} = params;
    if (method === 'agrippa.conversation.open') {
      return {conversation_id,session_id:conversation_id,stored_session_id:'stored-' + conversation_id};
    }
    if (method === 'agrippa.conversation.submit') {
      this.submitted.push(params);
      const receipt = {kind:'submit',status:'running',conversation_id,operation_id};
      this.receipts.set(operation_id,receipt);
      return receipt;
    }
    if (method === 'agrippa.conversation.cancel') this.complete(params.operation_id,'failed');
    if (method === 'agrippa.conversation.operation' || method === 'agrippa.conversation.cancel')
      return this.receipts.get(operation_id) ?? {operation_id,status:'not_found'};
    throw new Error('Unexpected RPC ' + method);
  }
  complete(id,status = 'complete') {
    const receipt = this.receipts.get(id);
    Object.assign(receipt,{status,text:'Saved reply',anchor_id:randomUUID()});
    this.emit('update',{type:'message.complete',session_id:receipt.conversation_id,payload:{agrippa:receipt}});
  }
  reply(id,result) { this.response = {id,result}; }
  stop() {}
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(),'Agrippa 测试 '));
  const storage = {isAsyncEncryptionAvailable:async () => false};
  const runtime = new Runtime();
  const output = {errors:[]};
  const host = {
    publish:(state,ui) => Object.assign(output,structuredClone({state,ui})),
    error:error => output.errors.push(error),
    export:async (name,text) => Object.assign(output,{name,text}),
    workspace:async () => root,
  };
  let app;
  t.after(async () => { await app?.close(); rmSync(root,{recursive:true,force:true}); });
  const open = async () => {
    if (app) await app.close();
    app = new Desktop({root,paths:{},host,storage,locale:'en',makeRuntime:()=>runtime,
      request:async () => ({data:[{id:'local/model'}]})});
    await app.open();
    return app;
  };
  await open();
  const send = (action,payload = {}) => app.action(action,payload);
  const configure = async () => {
    await send('provider.create',{title:'My provider',adapter:'openai_compatible',
      endpoint:'http://127.0.0.1:1234/v1',apiKey:'fixture-do-not-store'});
    const model = output.state.providers[0].id + '/local/model';
    await send('model.select',{single:true,model});
    return model;
  };
  return {root,runtime,output,open,send,configure};
}

test('a replacement runtime and window close both wait for the previous child to exit',async t => {
  const {open,configure,runtime} = await fixture(t);
  const app = await open();
  await configure();
  let release;
  const stopping = new Promise(resolve=>{release=resolve;});
  runtime.stop = () => stopping;
  let starts = 0;
  runtime.start = async () => { ++starts; };
  await app.runtime();
  app.restart();
  const next = app.runtime();
  await tick();
  const beforeExit = starts;
  release();
  await next;
  assert.equal(beforeExit,1);
  assert.equal(starts,2);

  let finish;
  const last = new Promise(resolve=>{finish=resolve;});
  runtime.stop = () => last;
  let closed = 0;
  const closes = [app.close(),app.close()].map(task=>task.then(()=>++closed));
  await tick();
  const beforeClose = closed;
  finish();
  await Promise.all(closes);
  assert.equal(beforeClose,0);
  assert.equal(closed,2);
});

test('local first launch, two model modes, export and restart keep user work but no transient keys',async t => {
  const {root,runtime,output,open,send,configure} = await fixture(t);
  assert.equal(output.ui.mode,'localOnly');
  assert.equal(output.ui.credentialVault.transient,true);
  const id = output.state.selectedSessionID;
  const model = await configure();
  await send('model.select',{single:false});
  assert.deepEqual(output.state.modelHierarchy,[model]);
  await send('model.select',{single:true});
  assert.equal(output.state.preferences.singleModel,model);
  await send('message.send',{sessionID:id,text:'中文 第一条'});
  await tick();
  runtime.complete(runtime.submitted[0].operation_id);
  await tick();
  await send('session.export',{id});
  assert.match(output.text,/中文 第一条[\s\S]*Saved reply/);
  assert.doesNotMatch(JSON.stringify(output),/fixture-do-not-store/);
  assert.doesNotMatch(readFileSync(join(root,'desktop.json'),'utf8'),/fixture-do-not-store/);
  assert.equal(existsSync(join(root,'credentials.bin')),false);
  await open();
  assert.equal(output.state.sessions[0].messages[1].text,'Saved reply');
  assert.equal(output.state.providers[0].hasCredential,false);
  await assert.rejects(send('message.send',{sessionID:id,text:'Please keep my draft'}),{code:'vault'});
  assert.equal(output.state.sessions[0].messages.length,2);
  assert.equal(output.state.conversationIntents.length,1);
  await send('provider.credentials',{id:output.state.providers[0].id,apiKey:'new-test-key'});
  await send('message.send',{sessionID:id,text:'Please keep my draft'});
  await tick();
  assert.equal(runtime.submitted.length,2);
});

test('queue consumes the confirmed turn once and pauses after cancellation',async t => {
  const {runtime,output,send,configure} = await fixture(t);
  await configure();
  const sessionID = output.state.selectedSessionID;
  const second = randomUUID();
  await send('message.send',{sessionID,text:'first'});
  await tick();
  const first = runtime.submitted[0].operation_id;
  for (const itemID of [second,randomUUID()])
    await send('message.queue',{sessionID,itemID,after:first,text:itemID === second ? 'second':'third'});
  assert.equal(runtime.submitted.length,1);
  runtime.complete(first);
  await tick();
  assert.deepEqual(runtime.submitted.map(item=>item.text),['first','second']);
  await send('conversation.cancel',{sessionID,operationID:second});
  await tick();
  const queue = output.state.sessions[0].followUps;
  assert.equal(queue.after,null);
  assert.equal(queue.items[0].text,'third');
  assert.equal(runtime.submitted.length,2);
  await send('queue.resume',{sessionID,itemID:queue.items[0].id});
  await tick();
  assert.equal(runtime.submitted[2].text,'third');
});

test('on restart a queued message waits even when the previous operation finished',async t => {
  const {runtime,output,open,send,configure} = await fixture(t);
  await configure();
  const sessionID = output.state.selectedSessionID;
  await send('message.send',{sessionID,text:'start'});
  await tick();
  const operationID = runtime.submitted[0].operation_id;
  await send('message.queue',{sessionID,itemID:randomUUID(),after:operationID,text:'next'});
  await open();
  assert.equal(output.state.sessions[0].followUps.after,null);
  assert.equal(output.state.conversationIntents[0].status,'unknown');
  assert.equal(runtime.submitted.length,1);
});

test('a command prompt must be resolved for its own conversation',async t => {
  const {runtime,output,send,configure} = await fixture(t);
  await configure();
  const sessionID = output.state.selectedSessionID;
  await send('message.send',{sessionID,text:'Review my project'});
  await tick();
  runtime.emit('approval',{rpcID:'rpc',session_id:sessionID,request_id:'req',command:'pwd'});
  assert.equal(output.state.pendingApprovals[0].gatewaySessionID,sessionID);
  await send('command.reject',{id:output.state.pendingApprovals[0].id});
  assert.deepEqual(runtime.response,{id:'rpc',result:{choice:'deny'}});
  assert.equal(output.state.pendingApprovals.length,0);
});

test('restored history uses only visible text and never invents executable anchors', () => {
  const {recoveredTranscript} = require('../host/sync.cjs');
  const transcript = recoveredTranscript([
    {role:'system',text:'internal'}, {role:'user',text:'hello'},
    {role:'assistant',text:'  ',reasoning:'internal'}, {role:'tool',text:'internal'},
    {role:'assistant',text:'reply',details:'internal',canonicalAnchor:{id:'unrelated'}},
  ]);
  assert.deepEqual(transcript.map(m=>[m.role,m.text]),[['user','hello'],['assistant','reply']]);
  assert(!JSON.stringify(transcript).includes('internal'));
  assert(!transcript.some(m=>m.canonicalAnchor));
});

test('model diagnostics compare the documented baseline with exactly the chosen version',async () => {
  const {Providers} = require('../host/providers.cjs');
  const provider = {id:'test',adapter:'openai_codex',endpoint:'https://example.test/v1'};
  const versions = [], ui = {};
  const models = new Providers({ui,vault:{get:()=>({tokens:{access_token:'synthetic'}})},publish(){},
    request:async url=>{
      const version = new URL(url).searchParams.get('client_version');
      versions.push(version);
      return {models:[{slug:'model-'+version}]};
    }});
  await models.compare(provider,'1.2.3');
  assert.deepEqual(versions,['0.0.0','1.2.3']);
  assert.deepEqual(ui.modelComparison.test.baseline.models,['model-0.0.0']);
  assert.deepEqual(ui.modelComparison.test.candidate.models,['model-1.2.3']);
  await assert.rejects(models.compare(provider,'0.0.0'));
});
