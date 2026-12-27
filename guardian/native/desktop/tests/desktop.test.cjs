'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync,rmSync,readFileSync,existsSync,writeFileSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {randomUUID} = require('node:crypto');
const {setImmediate:tick} = require('node:timers/promises');
const {EventEmitter,once} = require('node:events');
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
      this.opened = params;
      return {conversation_id,session_id:conversation_id,turn_actions:true,stored_session_id:'stored-' + conversation_id};
    }
    if (method === 'agrippa.workspace.subagents') {
      return {conversation_id,subagents:[{id:'worker',status:'running'}],messages:[],truncated:false};
    }
    if (method === 'agrippa.conversation.submit') {
      this.submitted.push(params);
      this.emit('submitted',params);
      const receipt = {kind:'submit',status:'running',conversation_id,operation_id,can_revise:true,can_steer:true};
      this.receipts.set(operation_id,receipt);
      return receipt;
    }
    if (method === 'agrippa.conversation.revise' || method === 'agrippa.conversation.hatch') {
      this.revised ??= [];
      this.revised.push(params);
      const receipt = {kind:'hatch',status:'complete',conversation_id:params.child_conversation_id,operation_id};
      this.receipts.set(operation_id,receipt);
      return receipt;
    }
    if (method === 'agrippa.conversation.steer') {
      const receipt = this.receipts.get(operation_id);
      receipt.steers ??= [];
      receipt.steers.push({item_id:params.item_id,status:'pending'});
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
    this.emit('update',{type:'message.complete',session_id:this.sessionID || receipt.conversation_id,payload:{agrippa:receipt}});
  }
  reply(id,result) { this.response = {id,result}; }
  stop() {}
}

async function fixture(t,request = async () => ({data:[{id:'local/model'}]})) {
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
      request});
    await app.open();
    return app;
  };
  await open();
  const send = (action,payload = {}) => app.action(action,payload);
  const configure = async (apiKey = 'fixture-do-not-store') => {
    await send('provider.create',{title:'My provider',adapter:'openai_compatible',
      endpoint:'http://127.0.0.1:1234/v1',apiKey});
    const model = output.state.providers[0].id + '/local/model';
    await send('model.select',{single:true,model});
    return model;
  };
  return {root,runtime,output,open,send,configure};
}

test('Electron keeps an unresolved operation in its profile across a switch',async t=>{
  const {open,output,runtime,send,configure} = await fixture(t);
  const app = await open();
  await configure('');
  const sessionID = app.history.selectedSessionID;
  await send('message.send',{sessionID,text:'Check the marginal benefit'});
  await tick();
  const job = app.history.conversationIntents.at(-1);
  job.status = 'unknown';
  app.publish();
  assert.match(output.ui.transition.busyReason,/saved conversation operations/);
  await send('connection.setMode',{mode:'connected'});
  assert.equal(output.state.conversationIntents.length,0);
  await send('connection.setMode',{mode:'localOnly'});
  assert.equal(app.history.conversationIntents.at(-1),job);
  assert.equal(app.data.mode,'localOnly');
  runtime.complete(job.id);
  await tick();
  await send('conversation.reconcile',{operationID:job.id});
  assert.equal(job.status,'complete');
  assert.equal(output.ui.transition.busyReason,null);
  await send('connection.setMode',{mode:'connected'});
  assert.equal(app.data.mode,'connected');
});

test('nested requests use the confirmed anchor once and never run on failed or cancelled turns',async t => {
  for (const outcome of ['failed','cancelled','complete']) {
    const {open,configure,send,runtime} = await fixture(t);
    const app = await open();
    await configure();
    const parent = app.history.sessions.find(r=>r.id===app.history.selectedSessionID);
    await send('message.send',{sessionID:parent.id,text:'Start a nested conversation'});
    await tick();
    const job = app.history.conversationIntents.at(-1);
    const receipt = {kind:'submit',operation_id:job.id,conversation_id:parent.id,
      status:outcome === 'failed' ? 'failed':'complete',text:'Queued',anchor_id:randomUUID(),
      nested_conversation:{operation_id:randomUUID(),title:'Nested topic'}};
    if (outcome === 'cancelled') job.status = 'cancel_requested';
    app.turns.accept(job,receipt);
    await tick();
    app.turns.accept(job,receipt);
    if (outcome === 'complete') {
      assert.equal(runtime.revised.length,1);
      assert.equal(runtime.revised[0].anchor_id,receipt.anchor_id);
      const child=app.history.sessions.find(r=>r.id!==parent.id);
      assert.equal(child.fork.parentSessionID,parent.id);
      assert.deepEqual(child.messages,[]);
      assert.equal(runtime.submitted.length,1);
    } else assert.equal(app.history.sessions.length,1);
  }
});

test('ordinary chats reuse the runtime and a deferred sync joins only once after Central upgrades',async t => {
  const {open,configure,runtime} = await fixture(t);
  const app = await open();
  await configure();
  app.data.mode = 'connected';
  const account = {id:randomUUID()};
  const device_id = randomUUID();
  app.setOwner('account-' + account.id);
  app.ui.agrippa = {account,device_id,status:'online',upgrade_required:false};
  const started = [], joined = [];
  runtime.start = async options=>{ started.push(options.account); };
  runtime.connectAccount = async bound=>{ joined.push(bound); await tick(); };
  await app.runtime();
  await app.runtime();
  assert.deepEqual(started,[app.account]);
  assert.deepEqual(joined,[]);
  app.restart();
  app.ui.agrippa.upgrade_required = true;
  await app.runtime();
  await app.runtime();
  assert.deepEqual(started,[app.account,null]);
  app.ui.agrippa.upgrade_required = false;
  app.ui.agrippa.status = 'offline';
  await app.runtime();
  assert.deepEqual(joined,[]);
  app.ui.agrippa.status = 'online';
  await Promise.all([app.runtime(),app.runtime()]);
  await app.runtime();
  assert.deepEqual(joined,[app.account]);
});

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

test('first user message supplies the persisted title after an earlier note',async t => {
  const {root,runtime,output,open,send,configure} = await fixture(t);
  const app = await open();
  const row = app.history.sessions[0];
  row.messages.push({id:randomUUID(),role:'system',completion:'complete',text:'Earlier note'});
  const path = join(root,'private report.txt');
  writeFileSync(path,'fixture');
  const text = '- **Review   the report** `' + path + '`\nExtra details\n' + path;
  await assert.rejects(send('message.send',{sessionID:row.id,text}),{code:'model'});
  assert.equal(output.state.sessions[0].title,'New conversation');
  await configure();
  const admitted = once(runtime,'submitted');
  await send('message.send',{sessionID:row.id,text,attachments:[{path,size:7}]});
  const readRow = () => JSON.parse(readFileSync(join(root,'desktop.json'),'utf8')).profiles.local.sessions[0];
  assert.equal(readRow().title,'Review the report');
  assert.equal(readRow().messages[1].text,text);
  await admitted;
  runtime.complete(runtime.submitted[0].operation_id);
  await tick();
  const later = once(runtime,'submitted');
  await send('message.send',{sessionID:row.id,text:'A later prompt'});
  assert.equal(readRow().title,'Review the report');
  await later;
  runtime.complete(runtime.submitted[1].operation_id);
  await tick();

  await send('session.new');
  const fileOnly = once(runtime,'submitted');
  await send('message.send',{sessionID:output.state.selectedSessionID,text:path,attachments:[{path,size:7}]});
  assert.equal(readRow().title,'private report.txt');
  await fileOnly;
  runtime.complete(runtime.submitted[2].operation_id);
});

test('history load titles eligible conversations using only admitted user content',async t => {
  const {open,output} = await fixture(t);
  const app = await open();
  const reply = (text,fields) => ({id:randomUUID(),role:'user',completion:'complete',text,...fields});
  const emoji = '👩🏽‍💻';
  const attachment = String.raw`C:\Private Folder\example.txt`;
  const rows = [
    [' Untitled ', 'Recovered heading', [reply('> ## **Recovered   heading**\nMore text')]],
    ['New session', 'example.txt', [reply('"' + attachment + '"',{attachments:[{path:attachment,size:0}]})]],
    ['新建对话', emoji.repeat(49) + '…', [reply(emoji.repeat(51))], {untitled:true}],
    ['', 'Explain the result', [reply('/home/example/private\nTOKEN=fixture-key\nExplain the result')]],
    ['新对话', '新对话', [reply('Only a manual title')], {untitled:false}],
    ['New conversation', 'New conversation', [reply('Inherited text')], {fork:{inheritedMessages:[]}}],
    ['New conversation', 'New conversation', [reply('Canonical child text')], {canonicalParentID:'parent'}],
    ['New conversation', 'New conversation', [reply('Repair instructions')], {repairTicketID:'ticket'}],
    ['New conversation', 'New conversation', [reply('Assistant answer',{role:'assistant'}),
      reply('Unfinished text',{completion:'streaming'})], {followUps:{after:null,items:[{text:'Queued draft'}]}}],
    ['New conversation', 'New conversation', [reply('ghp_' + 'a'.repeat(36))]],
    ['New conversation', 'Review configuration', [reply('TOKEN=fixture'),reply('Review configuration')]],
    ['Untitled', 'Untitled', [reply('-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-only\n-----END OPENSSH PRIVATE KEY-----')]],
    ['Untitled', 'Untitled', [reply('/private/.env\n/private/token.pem',
      {attachments:[{path:'/private/.env',size:12},{path:'/private/token.pem',size:30}]})]],
    ['Untitled', 'New topic', [reply('检查 repo/secret.env'),reply('New topic')]],
    ['New conversation', 'New conversation', [reply('/private/reports/draft.xlsx')]],
    ['New conversation', 'Safe companion question', [reply('Borrowed desktop context'),
      reply('Safe companion question',{id:'companion-' + randomUUID()})], {textOnly:true}],
  ];
  const saved = app.history.sessions[0];
  app.history.sessions = rows.map(([title,,messages,fields])=>({...saved,id:randomUUID(),title,messages,...fields,
    untitled:fields?.untitled}));
  const revision = reply('A revised prompt');
  app.history.sessions.push({...saved,id:randomUUID(),messages:[revision]});
  app.history.conversationIntents.push({id:randomUUID(),kind:'submit',status:'complete',userMessageID:revision.id,
    revisionRequest:{mode:'resend'}});
  const titles = [...rows.map(row=>row[1]),'New conversation'];
  app.commit();
  await open();
  assert.deepEqual(output.state.sessions.map(row=>row.title),titles);
  await open();
  assert.deepEqual(output.state.sessions.map(row=>row.title),titles);
});

test('a text-only conversation preserves copied timestamps and keeps them out of model input',async t => {
  const {root,open,configure} = await fixture(t);
  const app = await open();
  await configure();
  let now = 1_800_000_000_000;
  t.mock.method(Date,'now',()=>now);
  const answer = Promise.withResolvers();
  let request;
  app.active.runtime = async () => ({call:async (_method,params) => {
    request = params;
    return answer.promise;
  }});
  const source = app.history.sessions[0];
  source.messages.push({id:randomUUID(),role:'user',completion:'complete',text:'Borrowed topic',timestampMs:now-20},
    {id:randomUUID(),role:'assistant',completion:'complete',text:'Borrowed answer'});
  const sent = app.companion.request({action:'continue',session:source.id,revision:source.transcriptRevision,
    messageID:randomUUID(),text:'> **Start a smaller task**\nSecond line'});
  assert.equal(sent.thread?.title,'Start a smaller task');
  const saved = JSON.parse(readFileSync(join(root,'desktop.json'),'utf8')).profiles.local.sessions[0];
  assert.equal(saved.title,'Start a smaller task');
  assert.equal(saved.messages[0].text,'Borrowed topic');
  assert.deepEqual(saved.messages.map(m=>m.timestampMs),[now-20,undefined,now,undefined]);
  await tick();
  assert.deepEqual(request.messages,[
    {role:'user',content:'Borrowed topic'},
    {role:'assistant',content:'Borrowed answer'},
    {role:'user',content:'> **Start a smaller task**\nSecond line'},
  ]);
  now += 30;
  answer.resolve({text:'Fixture answer'});
  await tick();
  const page = app.companion.request({action:'read',session:sent.thread.id});
  assert.deepEqual(page.messages.map(m=>m.timestampMs),[now-50,undefined,now-30,now]);
  assert.equal(Object.hasOwn(page.messages[1],'timestampMs'),false);
});

test('a Guardian takeover replaces a default title when it saves the recovered transcript',async t => {
  const id = randomUUID(), revision = randomUUID();
  const {root,open,output} = await fixture(t);
  const app = await open();
  const {WorkspaceSync} = require('../host/sync.cjs');
  app.setOwner('account-fixture');
  app.ui.agrippa = {account:{id:'fixture'},device_id:randomUUID()};
  app.ui.guardian.sessions = [{logical_session_id:id,revision,title:'Account session'}];
  app.network.online = () => {};
  app.host.recovery = async (_preview,blockers) => {
    assert.deepEqual(blockers,[]);
    return join(root,'restored');
  };
  const results = {
    'agrippa.recovery.preview':{logical_session_id:id,revision,blockers:[]},
    'guardian.takeover':{logical_session_id:id,session_id:'runtime-session'},
    'session.history':{messages:[{role:'assistant',text:'Earlier answer'},
      {role:'user',text:'## Recovered topic\nLonger details'}]},
  };
  app.active.engine = {call:async method=>results[method],stop(){}};
  await new WorkspaceSync(app).recover(app.engine,id);
  assert.equal(output.state.sessions.find(row=>row.id === id).title,'Recovered topic');
  const saved = JSON.parse(readFileSync(join(root,'desktop.json'),'utf8')).profiles['account-fixture'].sessions[0];
  assert.equal(saved.title,'Recovered topic');
});

test('takeover adds timestamps only to an exact transcript prefix and keeps its revision',async t => {
  const {root,open,output} = await fixture(t);
  const app = await open();
  const {WorkspaceSync} = require('../host/sync.cjs');
  const {session} = require('../host/storage.cjs');
  app.setOwner('account-fixture');
  app.ui.agrippa = {account:{id:'fixture'},device_id:randomUUID()};
  app.network.online = () => {};
  for (const matches of [true,false]) {
    const row = session('Keep existing title');
    row.syncAccountID = 'fixture';
    row.messages.push({id:randomUUID(),role:'user',text:'Question',completion:'complete'},
      {id:randomUUID(),role:'assistant',text:'Answer',completion:'complete',timestampMs:1_799_999_999_000});
    const ids = row.messages.map(m=>m.id);
    app.add(row);
    const revision = randomUUID();
    app.ui.guardian.sessions = [{logical_session_id:row.id,revision}];
    app.host.recovery = async () => join(root,'restored-' + row.id);
    const results = {
      'agrippa.recovery.preview':{logical_session_id:row.id,revision,blockers:[]},
      'guardian.takeover':{logical_session_id:row.id,session_id:'runtime-session'},
      'session.history':{messages:[
        {role:'user',text:'Question',timestamp:1_800_000_000.125},
        {role:'assistant',text:matches ? 'Answer':'Different answer',timestamp:1_800_000_000.250},
      ]},
    };
    app.active.engine = {call:async method=>results[method],stop(){}};
    const transcriptRevision = row.transcriptRevision;
    await new WorkspaceSync(app).recover(app.engine,row.id);
    const restored = output.state.sessions[0];
    assert.deepEqual(restored.messages.map(m=>m.timestampMs),[matches ? 1_800_000_000_125:undefined,1_799_999_999_000]);
    assert.deepEqual(restored.messages.map(m=>m.id),ids);
    assert.equal(restored.transcriptRevision,transcriptRevision);
  }
});

test('desktop transcripts save the first visible assistant timestamp before restart',async t => {
  const {root,runtime,output,open,send,configure} = await fixture(t);
  await configure();
  const sessionID = output.state.selectedSessionID;
  const admitted = 1_800_000_000_000;
  let now = admitted;
  t.mock.method(Date,'now',()=>now);
  await send('message.send',{sessionID,text:'First question'});
  assert.deepEqual(output.state.sessions[0].messages.map(m=>m.timestampMs),[admitted,undefined]);
  await tick();
  const delta = text => runtime.emit('update',{type:'message.delta',session_id:sessionID,payload:{text}});
  const saved = () => JSON.parse(readFileSync(join(root,'desktop.json'),'utf8')).profiles.local.sessions[0].messages;
  now++;
  delta('');
  delta('  ');
  assert.equal(Object.hasOwn(saved()[1],'timestampMs'),false);
  const firstReply = ++now;
  delta('First');
  assert.equal(saved()[1].text,'  First');
  assert.equal(saved()[1].timestampMs,firstReply);
  now++;
  delta(' reply');
  runtime.complete(runtime.submitted[0].operation_id);
  await tick();
  assert.deepEqual(saved().map(m=>m.timestampMs),[admitted,firstReply]);
  await send('message.send',{sessionID,text:'Interrupted question'});
  await tick();
  delta('Partial reply');
  const interruptedReply = now;
  now++;
  await open();
  const reply = output.state.sessions[0].messages.at(-1);
  assert.equal(reply.text,'Partial reply');
  assert.equal(reply.timestampMs,interruptedReply);
  assert.equal(reply.completion,'failed');
});

test('duplicating a conversation preserves the recorded timestamps and undated history',async t => {
  const {open,output,send} = await fixture(t);
  const app = await open();
  const row = app.history.sessions[0];
  row.messages.push({id:randomUUID(),role:'user',text:'Question',completion:'complete',timestampMs:1_800_000_000_000},
    {id:randomUUID(),role:'assistant',text:'Answer',completion:'complete'});
  await send('session.duplicate',{id:row.id});
  assert.deepEqual(output.state.sessions[0].messages.map(m=>m.timestampMs),[1_800_000_000_000,undefined]);
  assert.equal(Object.hasOwn(output.state.sessions[0].messages[1],'timestampMs'),false);
});

test('side task messages timestamp genuine input and visible replies',async t => {
  const {update,output,sessionID,send,open} = await interactive(t);
  const admitted = 1_800_000_000_000;
  let now = admitted;
  t.mock.method(Date,'now',()=>now);
  await send('task.start',{sessionID,title:'Explore'});
  await tick();
  let transcript = () => output.state.sideTasks[0].transcript;
  assert.deepEqual(transcript().map(m=>m.timestampMs),[admitted,undefined]);
  now++;
  update('message.delta',{text:'  '},'side');
  const firstReply = ++now;
  update('message.delta',{text:'Some results'},'side');
  now++;
  update('message.complete',{text:'Some results.',status:'complete'},'side');
  assert.deepEqual(transcript().map(m=>m.timestampMs),[admitted,firstReply]);
  await send('task.end',{id:output.state.sideTasks[0].id});
  await tick();
  assert.equal(transcript()[2].role,'system');
  assert.equal(Object.hasOwn(transcript()[2],'timestampMs'),false);
  assert.equal(Object.hasOwn(transcript()[3],'timestampMs'),false);
  now++;
  update('message.complete',{text:'Summary',status:'complete'},'side');
  assert.equal(transcript()[3].timestampMs,now);
  assert.equal(Object.hasOwn(output.state.sessions[0].messages.at(-1),'timestampMs'),false);
  await open();
  assert.deepEqual(transcript().map(m=>m.timestampMs),[admitted,firstReply,undefined,now]);
});

test('queue consumes the confirmed turn once and pauses after cancellation',async t => {
  const {runtime,output,send,configure} = await fixture(t);
  await configure();
  const sessionID = output.state.selectedSessionID;
  const second = randomUUID();
  let now = 1_800_000_000_000;
  t.mock.method(Date,'now',()=>now);
  await send('message.send',{sessionID,text:'first'});
  await tick();
  const first = runtime.submitted[0].operation_id;
  for (const itemID of [second,randomUUID()])
    await send('message.queue',{sessionID,itemID,after:first,text:itemID === second ? 'second':'third'});
  assert.equal(runtime.submitted.length,1);
  assert(output.state.sessions[0].followUps.items.every(item=>!Object.hasOwn(item,'timestampMs')));
  now += 50;
  runtime.complete(first);
  await tick();
  assert.deepEqual(runtime.submitted.map(item=>item.text),['first','second']);
  assert.deepEqual(output.state.sessions[0].messages.map(m=>m.timestampMs),[now-50,now,now,undefined]);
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

test('shared desktop and CLI host keep synced workers and approvals with the managed turn',async t => {
  const {root,open,runtime,output,send,configure} = await fixture(t);
  const app = await open();
  app.setOwner('account-fixture');
  app.ui.agrippa = {account:{id:'fixture'},device_id:randomUUID(),status:'online'};
  await configure();
  const row = app.history.sessions[0];
  const sessionID = row.id;
  Object.assign(row,{syncAccountID:'fixture',logicalSessionID:randomUUID(),
    workspaceID:randomUUID(),workspacePath:root});
  await send('message.send',{sessionID,text:'Use a worker'});
  await tick();
  assert.deepEqual(runtime.opened.sync,{logical_session_id:row.logicalSessionID,workspace_id:row.workspaceID});
  const panel = await app.workspace({sessionID,method:'subagents'});
  assert.equal(panel.conversation_id,runtime.submitted[0].conversation_id);
  assert.equal(panel.subagents[0].id,'worker');
  runtime.emit('approval',{rpcID:'rpc',session_id:sessionID,request_id:'req',command:'pwd'});
  assert.equal(output.state.pendingApprovals[0].gatewaySessionID,sessionID);
  await send('command.reject',{id:output.state.pendingApprovals[0].id});
  runtime.complete(runtime.submitted[0].operation_id);
  await tick();
  assert.equal(output.state.sessions[0].messages.at(-1).text,'Saved reply');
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

test('approving shown commands sends one-time replies only for the reviewed requests',async t => {
  const {runtime,output,send,configure} = await fixture(t);
  const replies = [];
  runtime.reply = (id,result) => replies.push({id,result});
  await configure();
  const sessionID = output.state.selectedSessionID;
  await send('message.send',{sessionID,text:'Review my project'});
  await tick();
  const request = (id,command) => runtime.emit('approval',{rpcID:id,session_id:sessionID,request_id:id,command});
  request('first','pwd');
  request('second','git status');
  const ids = output.state.pendingApprovals.map(prompt => prompt.id);
  request('later','git diff');
  const later = output.state.pendingApprovals[2].id;

  await assert.rejects(send('command.approveShown',{sessionID:'other',ids}));
  await assert.rejects(send('command.approveShown',{sessionID,ids:[ids[0],'expired']}));
  assert.deepEqual(replies,[]);
  await send('command.approveShown',{sessionID,ids});
  assert.deepEqual(replies,[
    {id:'first',result:{choice:'once'}},
    {id:'second',result:{choice:'once'}},
  ]);
  assert.deepEqual(output.state.pendingApprovals.map(prompt => prompt.id),[later]);
  await assert.rejects(send('command.approveShown',{sessionID,ids:[ids[0],later]}));
  assert.equal(replies.length,2);
});

test('restored history uses only visible text and never invents executable anchors', () => {
  const {recoveredTranscript} = require('../host/sync.cjs');
  const transcript = recoveredTranscript([
    {role:'system',text:'internal',timestamp:1}, {role:'user',text:'hello',timestamp:1_800_000_000.125},
    {role:'assistant',text:'  ',reasoning:'internal'}, {role:'tool',text:'internal'},
    {role:'assistant',text:'reply',details:'internal',canonicalAnchor:{id:'unrelated'},timestampMs:1_800_000_000_200},
    ...[null,'1800000000',0,Infinity,NaN,-1].map(timestamp=>({role:'user',text:'undated',timestamp})),
  ]);
  assert.deepEqual(transcript.slice(0,2).map(m=>[m.role,m.text,m.timestampMs]),[
    ['user','hello',1_800_000_000_125],['assistant','reply',1_800_000_000_200],
  ]);
  assert(transcript.slice(2).every(m=>!Object.hasOwn(m,'timestampMs')));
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

test('single-model effort follows the model across catalog refreshes and desktop restart',async t => {
  let catalog = [
    {id:'local/model',supported_reasoning_levels:[{effort:'high',details:'private catalog metadata'},'none','high','ultra']},
    {id:'other/model',supported_reasoning_efforts:[]},
    {id:'legacy-model'},
  ];
  const {root,runtime,output,open,send,configure} = await fixture(t,async () => ({data:catalog}));
  const app = await open();
  const model = await configure('');
  const provider = output.state.providers[0].id;
  const other = provider + '/other/model';
  const legacy = provider + '/legacy-model';
  assert.deepEqual(output.state.providers[0].reasoningLevels,{'local/model':['high','none'],'other/model':[]});
  assert.deepEqual(output.state.preferences.modelEfforts,{});
  assert.doesNotMatch(JSON.stringify(output.state),/private catalog metadata|ultra/);
  await assert.rejects(send('model.effort',{model:other,effort:'high'}));
  await assert.rejects(send('model.effort',{model,effort:'ultra'}));
  await assert.rejects(send('model.effort',{model,effort:'low'}));
  await send('model.effort',{model,effort:'none'});
  let proposal, starts = 0;
  runtime.start = async options => { proposal = options.proposal; starts++; };
  await send('approvalReviewer.enable',{model});
  await app.runtime();
  assert.equal(proposal.model.agrippa_reasoning_effort,'none');
  assert.equal(proposal.auxiliary.approval.agrippa_reasoning_effort,undefined);
  assert.deepEqual(output.state.preferences.modelEfforts,{[model]:'none'});
  const save = app.store.save;
  app.store.save = () => { throw new Error('Synthetic storage write failure'); };
  await assert.rejects(send('model.effort',{model,effort:'high'}),/Synthetic storage write failure/);
  app.store.save = save;
  assert.deepEqual(app.data.preferences.modelEfforts,{[model]:'none'});
  await app.runtime();
  assert.equal(starts,1);
  app.approvals.set('synthetic-pending',{});
  await assert.rejects(send('model.effort',{model,effort:'high'}),{code:'busy'});
  catalog = [{id:'local/model',supported_reasoning_levels:['high']},...catalog.slice(1)];
  await send('provider.refresh',{id:provider});
  assert.equal(output.ui.modelRefresh[provider].status,'error');
  await app.runtime();
  assert.equal(starts,1);
  app.approvals.clear();
  await send('provider.refresh',{id:provider});
  await app.runtime();
  assert.equal(starts,2);
  assert.equal(proposal.model.agrippa_reasoning_effort,undefined);
  await send('model.effort',{model,effort:'high'});
  await send('model.select',{single:true,model:other});
  await assert.rejects(send('model.effort',{model:other,effort:'none'}));
  await send('model.select',{single:true,model:legacy});
  await assert.rejects(send('model.effort',{model:legacy,effort:'max'}));
  catalog[2] = {id:'legacy-model',supported_reasoning_levels:['max']};
  await send('provider.refresh',{id:provider});
  await send('model.effort',{model:legacy,effort:'max'});
  await app.runtime();
  assert.equal(proposal.model.agrippa_reasoning_effort,'max');
  catalog[2] = {id:'legacy-model'};
  await send('provider.refresh',{id:provider});
  await app.runtime();
  assert.equal(proposal.model.agrippa_reasoning_effort,undefined,'An invisible level cannot stay active');
  await send('model.effort',{model:legacy,effort:'high'});
  await send('model.select',{single:false});
  await assert.rejects(send('model.effort',{model:legacy,effort:'high'}));
  await app.runtime();
  assert.equal(proposal.model.agrippa_reasoning_effort,undefined);
  await send('model.select',{single:true,model});
  await (await open()).runtime();
  assert.equal(proposal.model.agrippa_reasoning_effort,'high');
  await send('model.effort',{model,effort:'default'});
  const saved = JSON.parse(readFileSync(join(root,'desktop.json'),'utf8'));
  assert.deepEqual(saved.preferences.modelEfforts,{[legacy]:'high'});
  saved.preferences.modelEfforts[model] = 'ultra';
  saved.preferences.modelEfforts[other] = 'none';
  writeFileSync(join(root,'desktop.json'),JSON.stringify(saved));
  const restarted = await open();
  await restarted.runtime();
  assert.equal(proposal.model.agrippa_reasoning_effort,undefined);
  assert.deepEqual(output.state.preferences.modelEfforts,{[legacy]:'high'});
  await send('provider.pause',{id:provider});
  await assert.rejects(send('model.effort',{model,effort:'high'}));
  await send('provider.delete',{id:provider});
  assert.deepEqual(output.state.preferences.modelEfforts,{});
  const legacyStore = JSON.parse(readFileSync(join(root,'desktop.json'),'utf8'));
  delete legacyStore.preferences.modelEfforts;
  writeFileSync(join(root,'desktop.json'),JSON.stringify(legacyStore));
  await open();
  assert.deepEqual(output.state.preferences.modelEfforts,{});
});

async function interactive(t, snapshot = {}) {
  const f = await fixture(t);
  const {runtime,send,configure,output} = f;
  const app = await f.open();
  await configure();
  const {Runtime:Wire} = require('../host/transport.cjs');
  const replies = [], locks = [], interrupts = [];
  runtime.sessionID = 'chat';
  runtime.send = frame=>replies.push(frame);
  runtime.reply = Wire.prototype.reply;
  const call = runtime.call.bind(runtime);
  runtime.call = async (method,p) => {
    switch (method) {
      case 'agrippa.conversation.open': return {...await call(method,p),session_id:'chat',...snapshot};
      case 'session.create': return {session_id:'side',stored_session_id:'stored-side'};
      case 'prompt.submit': return {};
      case 'session.interrupt': interrupts.push(p); return {status:'interrupted'};
      case 'clarify.lock': locks.push(p); return {status:'ok',remaining:p.question_id === 'q0' ? ['q1']:[]};
      default: return call(method,p);
    }
  };
  const sessionID = output.state.selectedSessionID;
  await send('message.send',{sessionID,text:'Build the page'});
  await tick();
  const ask = (id,params,sid = 'chat')=>Wire.prototype.receive.call(runtime,
    {method:'clarify',id,params:{session_id:sid,...params}});
  const update = (type,payload,sid = 'chat')=>Wire.prototype.receive.call(runtime,
    {method:'event',params:{session_id:sid,type,payload}});
  return {...f,app,sessionID,ask,update,replies,locks,interrupts};
}

test('clarify uses a local token for one reply to the waiting RPC, separate from approvals and follow-ups',async t => {
  const {ask,update,sessionID,send,runtime,output,replies,root} = await interactive(t);
  const params = {question:'报名按钮放在哪里？',choices:['首屏','底部']};
  update('tool.start',{name:'clarify'});
  assert.deepEqual(output.state.pendingQuestions,[]);
  ask('srq-one',params);
  ask('srq-one',params);
  assert.deepEqual(replies,[]);
  const [prompt] = output.state.pendingQuestions;
  assert.notEqual(prompt.id,'srq-one');
  assert.deepEqual(output.state.pendingQuestions,[{id:prompt.id,gatewaySessionID:sessionID,
    questions:[{...params,qid:'q0',multi_select:false}],answers:{}}]);
  runtime.emit('approval',{rpcID:'approval',session_id:'chat',request_id:'srq-one',command:'pwd'});
  const approval = output.state.pendingApprovals[0];
  const payload = {sessionID,id:prompt.id,answers:{q0:'底部'}};
  await assert.rejects(send('clarify.answer',{...payload,sessionID:'chat'}));
  await assert.rejects(send('clarify.answer',{...payload,id:approval.id}));
  await assert.rejects(send('command.approve',{id:prompt.id}));
  await assert.rejects(send('clarify.answer',{...payload,answers:{}}));
  await send('clarify.answer',payload);
  await assert.rejects(send('clarify.answer',payload));
  ask('srq-one',params);
  assert.deepEqual(output.state.pendingQuestions,[]);
  assert.deepEqual(output.state.questionReceipts[sessionID],{id:prompt.id,status:'answered'});
  assert.deepEqual(output.state.pendingApprovals,[approval]);
  assert.deepEqual(replies,[{id:'srq-one',result:{answer:'底部'}}]);
  assert.equal(runtime.submitted.length,1);
  assert.equal(output.state.sessions[0].followUps.items.length,0);
  assert.doesNotMatch(readFileSync(join(root,'desktop.json'),'utf8'),/报名按钮|底部/);
});

test('batch restores server locks, validates explicit skips and sends a multi-select string only once',async t => {
  const questions = [{qid:'q0',question:'Details?'},{qid:'q1',question:'Clubs?',choices:['艺术','摄影'],multi_select:true}];
  const pending_questions = [{method:'clarify',id:'srq-batch',params:{session_id:'chat',questions,answers:{q0:''}}},
    {method:'clarify',id:'srq-wrong',params:{session_id:'other',questions}}];
  const {sessionID,output,send,replies,ask,locks} = await interactive(t,{pending_questions});
  assert.equal(output.state.pendingQuestions.length,1);
  const [p] = output.state.pendingQuestions;
  assert.deepEqual(p.answers,{q0:''});
  assert.deepEqual(p.questions[0].choices,[]);
  const payload = {id:p.id,sessionID};
  for (const answers of [{q0:'skip'},{q0:'',q1:'艺术,摄影'},{q0:'',q1:[]},{q0:'',q1:'[]',other:''}])
    await assert.rejects(send('clarify.answer',{...payload,answers}));
  const answers = {q0:'',q1:JSON.stringify(['摄影','艺术','其他'])};
  await send('clarify.answer',{...payload,answers});
  assert.deepEqual(replies,[{id:'srq-batch',result:{answers}}]);
  ask('srq-lock',{questions});
  payload.id = output.state.pendingQuestions[0].id;
  await send('clarify.lock',{...payload,qid:'q0',answer:'中文'});
  ask('srq-lock',{questions});
  assert.deepEqual(output.state.pendingQuestions[0].answers,{q0:'中文'});
  await send('clarify.lock',{...payload,qid:'q1',answer:''});
  assert.deepEqual(output.state.pendingQuestions,[]);
  assert.deepEqual(output.state.questionReceipts[sessionID],{id:payload.id,status:'answered'});
  assert.deepEqual(locks,[{request_id:'srq-lock',question_id:'q0',answer:'中文'},
    {request_id:'srq-lock',question_id:'q1',answer:''}]);
  assert.equal(replies.length,1);
});

test('withdrawal, turn cancellation and disconnect expire only their own question tokens',async t => {
  const {ask,update,output,sessionID,send,runtime,replies,interrupts} = await interactive(t);
  await send('task.start',{sessionID,title:'Explore'});
  await tick();
  const taskID = output.state.sideTasks[0].id;
  ask('srq-side',{question:'Side?'},'side');
  ask('srq-main',{question:'Main?'});
  runtime.emit('approval',{rpcID:'rpc-command',session_id:'chat',request_id:'srq-main',command:'pwd'});
  const [side,main] = output.state.pendingQuestions;
  assert.equal(side.gatewaySessionID,taskID);
  const payload = {id:'srq-main',method:'clarify',reason:'timeout'};
  update('request.cancel',payload,'side');
  assert.deepEqual(output.state.pendingQuestions,[side,main]);
  update('request.cancel',payload);
  assert.deepEqual(output.state.pendingQuestions,[side]);
  assert.deepEqual(output.state.questionReceipts[sessionID],{id:main.id,status:'expired'});
  assert.equal(output.state.pendingApprovals.length,1);
  await assert.rejects(send('clarify.answer',{id:main.id,sessionID,answers:{q0:'stale'}}));
  await send('clarify.cancel',{id:side.id,sessionID:taskID});
  assert.deepEqual(output.state.questionReceipts[taskID],{id:side.id,status:'cancelled'});
  assert.deepEqual(interrupts,[{session_id:'side'}]);
  assert.deepEqual(output.state.pendingQuestions,[]);
  ask('srq-next',{question:'Again?'});
  const [next] = output.state.pendingQuestions;
  await send('conversation.cancel',{sessionID,operationID:runtime.submitted[0].operation_id});
  assert.deepEqual(output.state.questionReceipts[sessionID],{id:next.id,status:'cancelled'});
  await assert.rejects(send('clarify.answer',{sessionID,id:next.id,answers:{q0:'late'}}));
  assert.deepEqual(replies,[]);
  await send('session.new');
  const other = output.state.selectedSessionID;
  await send('message.send',{sessionID:other,text:'Next turn'});
  await tick();
  ask('srq-final',{question:'Final?'});
  const [last] = output.state.pendingQuestions;
  runtime.emit('disconnected');
  assert.deepEqual(output.state.pendingQuestions,[]);
  await assert.rejects(send('clarify.answer',{sessionID:other,id:last.id,answers:{q0:'late'}}));
  assert.deepEqual(replies,[]);
});

test('plans follow local bindings and monotonic revisions, survive completion and reset with the engine',async t => {
  const todo = {id:'t',content:'Write copy',status:'pending'};
  const {ask,update,output,sessionID,runtime,app,send} = await interactive(t,{todo_state:{todos:[todo],revision:1}});
  assert.deepEqual(output.state.plans[sessionID],{todos:[todo],revision:1,phase:'planning'});
  update('todo.updated',{todos:[{...todo,status:'in_progress'}],revision:3});
  update('todo.updated',{todos:[],revision:2});
  update('todo.updated',{todos:[],revision:4},sessionID);
  assert.equal(output.state.plans[sessionID].phase,'executing');
  assert.equal(output.state.plans[sessionID].revision,3);
  update('todo.updated',{todos:[todo],revision:4,phase:'executing'});
  assert.equal(output.state.plans[sessionID].phase,'executing');
  update('todo.updated',{todos:[{...todo,status:'completed'}],revision:5});
  ask('srq-complete',{question:'Finished?'});
  const [pending] = output.state.pendingQuestions;
  runtime.complete(runtime.submitted[0].operation_id);
  await tick();
  assert.deepEqual(output.state.pendingQuestions,[]);
  assert.deepEqual(output.state.questionReceipts[sessionID],{id:pending.id,status:'cancelled'});
  assert.equal(output.state.runtimeStatuses[sessionID].active,false);
  assert.equal(output.state.plans[sessionID].phase,'finished');
  await send('message.send',{sessionID,text:'Next'});
  await tick();
  assert.deepEqual(output.state.questionReceipts,{});
  assert.deepEqual(output.state.plans,{});
  update('todo.updated',{todos:[todo],revision:6});
  assert.equal(output.state.plans[sessionID].revision,6);
  app.restart();
  app.publish();
  assert.deepEqual(output.state.plans,{});
});

test('explicit skips differ from expiry, including the final lock and a late acknowledgement',async t => {
  const {ask,update,output,sessionID,send,runtime,replies} = await interactive(t);
  ask('single',{question:'Notes?'});
  const [one] = output.state.pendingQuestions;
  await send('clarify.answer',{id:one.id,sessionID,answers:{q0:''}});
  assert.deepEqual(output.state.questionReceipts[sessionID],{id:one.id,status:'skipped'});
  assert.deepEqual(replies,[{id:'single',result:{answer:''}}]);
  const questions = [{qid:'q0',question:'First?'},{qid:'q1',question:'Second?'}];
  ask('batch',{questions});
  const [batch] = output.state.pendingQuestions;
  for (const {qid} of questions) await send('clarify.lock',{id:batch.id,sessionID,qid,answer:''});
  assert.deepEqual(output.state.questionReceipts[sessionID],{id:batch.id,status:'skipped'});
  ask('timeout',{questions});
  const [expired] = output.state.pendingQuestions;
  const latch = Promise.withResolvers();
  runtime.call = ()=>latch.promise;
  const payload = {id:expired.id,sessionID,qid:'q0',answer:'late'};
  const sent = send('clarify.lock',payload);
  assert.deepEqual(output.state.pendingQuestions[0].answers,{});
  update('request.cancel',{id:'timeout',method:'clarify',reason:'timeout'});
  latch.resolve({status:'ok',remaining:['q1']});
  await sent;
  assert.deepEqual(output.state.pendingQuestions,[]);
  assert.deepEqual(output.state.questionReceipts[sessionID],{id:expired.id,status:'expired'});
  await assert.rejects(send('clarify.lock',payload));
  assert.equal(replies.length,1);
});

test('revising a sent message preserves the original branch, deduplicates and rewinds without executing',async t => {
  const {runtime,output,send,configure} = await fixture(t);
  await configure();
  const sessionID = output.state.selectedSessionID;
  const admitted = 1_800_000_000_000;
  let now = admitted;
  t.mock.method(Date,'now',()=>now);
  for (const text of ['original','later','future']) {
    await send('message.send',{sessionID,text});
    now++;
    await tick();
    runtime.complete(runtime.submitted.at(-1).operation_id);
    await tick();
    now++;
  }
  const source = output.state.sessions[0];
  const request = {sessionID,operationID:randomUUID(),messageID:source.messages[2].id,expectedRevision:source.transcriptRevision,
    mode:'edit',text:'edited'};
  await Promise.all([send('conversation.revise',request),send('conversation.revise',request)]);
  await tick();
  assert.equal(runtime.revised.length,1);
  assert.equal(runtime.revised[0].source_operation_id,source.messages[2].operationID);
  assert.equal(runtime.revised[0].source_message_id,source.messages[2].id);
  assert.equal(runtime.submitted[1].message_id,source.messages[2].id);
  assert.equal(runtime.submitted.length,4);
  assert.equal(runtime.submitted[3].text,'edited');
  const child = output.state.sessions[0];
  assert.equal(output.state.selectedSessionID,child.id);
  assert.equal(child.fork.parentSessionID,sessionID);
  assert.deepEqual(child.fork.inheritedMessages,source.messages.slice(0,2));
  assert.deepEqual(child.fork.inheritedMessages.map(m=>m.timestampMs),[admitted,admitted+1]);
  assert.equal(child.messages[0].timestampMs,now);
  assert.deepEqual(output.state.sessions[1],source);
  runtime.complete(runtime.submitted.at(-1).operation_id);
  await tick();
  await send('session.select',{id:sessionID});
  const first = {...request,operationID:randomUUID(),mode:'rewind',messageID:source.messages[0].id};
  await send('conversation.revise',first);
  await tick();
  assert.equal(output.state.sessions[0].fork.rewindDraft,'original');
  assert.deepEqual(output.state.sessions[0].fork.inheritedMessages,[]);
  assert.equal(runtime.submitted.length,4);
  await send('session.select',{id:sessionID});
  await send('conversation.revise',{...request,operationID:randomUUID(),mode:'regenerate'});
  await tick();
  assert.equal(runtime.submitted.at(-1).text,'later');
  runtime.complete(runtime.submitted.at(-1).operation_id);
  await tick();
  await send('session.select',{id:sessionID});
  const resend = {...request,operationID:randomUUID(),mode:'resend'};
  await send('conversation.revise',resend);
  await send('conversation.revise',resend);
  await tick();
  assert.equal(runtime.submitted.length,6);
  assert.equal(runtime.submitted.at(-1).text,'later');
  assert.equal(runtime.submitted.at(-1).conversation_id,sessionID);
  assert.equal(output.state.sessions.find(row=>row.id === sessionID).messages.length,8);
  await assert.rejects(send('conversation.revise',{...request,operationID:randomUUID()}));
});

test('revisions hold missing and changed pastes until the user removes or reselects them',async t => {
  const {root,runtime,output,send,configure} = await fixture(t);
  await configure();
  const path = join(root,'pasted.txt');
  writeFileSync(path,'initial');
  const [file] = await new (require('../host/pasted-files.cjs').PastedFiles)().read({paths:[path]});
  const sessionID = output.state.selectedSessionID;
  const admitted = once(runtime,'submitted');
  await send('message.send',{sessionID,text:'read\n'+path,attachments:[file]});
  await admitted;
  runtime.complete(runtime.submitted[0].operation_id);
  await tick();
  const source = output.state.sessions[0];
  const request = {sessionID,operationID:randomUUID(),messageID:source.messages[0].id,
    expectedRevision:source.transcriptRevision,mode:'resend'};
  assert.equal(source.messages[0].attachments[0].sha256,file.sha256);
  writeFileSync(path,'changed');
  await assert.rejects(send('conversation.revise',request),{code:'attachment'});
  rmSync(path);
  await assert.rejects(send('conversation.revise',request),{code:'attachment'});
  assert.equal(runtime.submitted.length,1);
  await send('conversation.revise',{...request,mode:'edit',text:'no files'});
  await tick();
  assert.equal(runtime.submitted.at(-1).text,'no files');
});

test('steers stay on a single turn while queue order changes independently',async t => {
  const {runtime,output,send,configure} = await fixture(t);
  await configure();
  const sessionID = output.state.selectedSessionID;
  await send('message.send',{sessionID,text:'work'});
  await tick();
  const operationID = runtime.submitted[0].operation_id;
  const items = [randomUUID(),randomUUID(),randomUUID()];
  for (const itemID of items) await send('message.queue',{sessionID,after:operationID,itemID,text:itemID});
  await send('queue.move',{sessionID,itemID:items[1],direction:-1});
  await send('queue.remove',{sessionID,itemID:items[2]});
  const steer = {sessionID,operationID,itemID:randomUUID(),text:'correct course'};
  await send('message.steer',steer);
  await send('message.steer',steer);
  assert.equal(runtime.receipts.get(operationID).steers.length,1);
  assert.equal(output.state.conversationIntents[0].steers[0].status,'pending');
  const receipt = runtime.receipts.get(operationID);
  receipt.steers[0].status = 'accepted';
  runtime.emit('update',{type:'agrippa.steer',session_id:sessionID,payload:receipt});
  assert.equal(output.state.conversationIntents[0].steers[0].status,'accepted');
  assert.equal(runtime.submitted.length,1);
  runtime.complete(operationID);
  await tick();
  assert.equal(runtime.submitted[1].operation_id,items[1]);
  await send('message.steer',{...steer,itemID:randomUUID()});
  assert.equal(output.state.conversationIntents[0].steers.at(-1).status,'missed');
  runtime.complete(items[1]);
  await tick();
  assert.deepEqual(runtime.submitted.map(x=>x.text),['work',items[1],items[0]]);
});

test('status queries after lost revision acknowledgements recover a draft and never dispatch a prompt',async t => {
  const {runtime,output,send,configure,open} = await fixture(t);
  await configure('');
  const sessionID = output.state.selectedSessionID;
  await send('message.send',{sessionID,text:'first'});
  await tick();
  runtime.complete(runtime.submitted[0].operation_id);
  await tick();
  const row = output.state.sessions[0];
  const originalCall = runtime.call.bind(runtime);
  runtime.call = async (method,params) => {
    const receipt = await originalCall(method,params);
    if (method === 'agrippa.conversation.revise') throw Error('simulated lost acknowledgement');
    return receipt;
  };
  const revision = {sessionID,operationID:randomUUID(),messageID:row.messages[0].id,expectedRevision:row.transcriptRevision,
    mode:'edit',text:'review before running'};
  await assert.rejects(send('conversation.revise',revision));
  assert.equal(output.state.sessions.length,1);
  await open();
  await send('conversation.reconcile',{operationID:revision.operationID});
  await tick();
  assert.equal(output.state.sessions.length,2);
  assert.equal(output.state.sessions[0].fork.rewindDraft,revision.text);
  assert.equal(runtime.submitted.length,1);
});

test('project panel is scoped to the selected conversation and never posts a model prompt',async t=>{
  const {root,runtime,output,open,send}=await fixture(t);
  const app=await open();
  const sessionID=output.state.selectedSessionID;
  const list={method:'list',sessionID,params:{}};
  assert.equal((await app.workspace(list)).error,'unavailable');
  await send('conversation.workspace',{sessionID});
  const route=runtime.call.bind(runtime), calls=[];
  runtime.call=async(name,p)=>{
    calls.push([name,p]);
    if (name==='agrippa.workspace.list') return {...p,entries:[],truncated:false};
    if (name==='agrippa.workspace.worktree') return {...p,branch:'feature',path:root,source_path:root};
    return route(name,p);
  };
  assert.equal((await app.workspace({...list,method:'conversation.submit'})).error,'invalid');
  assert.equal((await app.workspace({...list,sessionID:'other'})).error,'changed');
  assert.equal((await app.workspace({...list,params:{conversation_id:'other'}})).error,'invalid');
  assert.equal(calls.length,0);
  assert.deepEqual((await app.workspace(list)).entries,[]);
  assert.equal(calls[0][1].cwd,require('node:fs').realpathSync.native(root));
  assert.deepEqual(calls[1],['agrippa.workspace.list',{conversation_id:sessionID}]);
  assert.equal(runtime.submitted.length,0);
  const paused = Promise.withResolvers();
  const issued = Promise.withResolvers();
  runtime.call=async(name,p)=>{
    if(name==='agrippa.workspace.read'){ issued.resolve(); await paused.promise; return {...p,text:'incorrect'}; }
    return route(name,p);
  };
  const read=app.workspace({...list,method:'read',params:{path:'one.txt'}});
  await issued.promise;
  await send('session.new');
  paused.resolve();
  assert.deepEqual(await read,{error:'changed'});
});

test('one-turn sources survive queue edits and stay scoped to enabled entries at dispatch', async t=>{
  const {runtime,output,send,configure}=await fixture(t);
  await configure();
  const sessionID=output.state.selectedSessionID;
  await send('memory.add',{text:'Omit green'});
  await send('memory.add',{text:'Use blue'});
  await send('skill.save',{name:'Format',content:'Small headings'});
  const memory=output.state.memories[0].id, skill=output.state.skills[0].id;
  const contextSelection={memory:[memory],skills:[],summaries:[]};
  await send('message.send',{sessionID,text:'first',contextSelection});
  await tick();
  assert.deepEqual(runtime.submitted[0].desktop_context,{memory:['Use blue'],skills:[]});
  assert.deepEqual(runtime.submitted[0].summary_ids,[]);
  const after=runtime.submitted[0].operation_id,itemID=randomUUID();
  const pick={memory:[memory],skills:[skill],summaries:[]};
  await send('message.queue',{sessionID,after,itemID,text:'next',contextSelection:pick});
  await send('queue.edit',{sessionID,itemID,text:'revised'});
  assert.deepEqual(output.state.sessions[0].followUps.items[0].contextSelection,pick);
  await send('skill.toggle',{id:skill});
  await send('memory.delete',{id:memory});
  await send('memory.add',{text:'Added later'});
  runtime.complete(after);
  await tick();
  assert.equal(runtime.submitted.length,1);
  await send('queue.resume',{sessionID,itemID});
  await tick();
  assert.deepEqual(runtime.submitted[1].desktop_context,{memory:[],skills:[]});
  runtime.complete(itemID);
  await tick();
  await send('message.send',{sessionID,text:'third'});
  await tick();
  assert.deepEqual(runtime.submitted[2].desktop_context,{memory:['Added later','Omit green'],skills:[]});
});
test('invalid source selection cannot silently submit everything',async t=>{
  const {runtime,output,send,configure}=await fixture(t);
  await configure();
  for (const contextSelection of [null,{}, {memory:['x'],skills:[],summaries:['']},{memory:['a','a'],skills:[],summaries:[]}]){
    await assert.rejects(send('message.send',{sessionID:output.state.selectedSessionID,text:'do not submit',contextSelection}),{code:'invalid'});
    await tick();
  }
  assert.equal(runtime.submitted.length,0);
  assert.equal(output.state.sessions[0].messages.length,0);
});

test('a reply stays busy until its receipt and a delayed completion cannot withdraw the next question',async t=>{
  const {runtime,send,output,sessionID,ask}=await interactive(t);
  const first=runtime.submitted[0].operation_id;
  const wait=Promise.withResolvers();
  const original=runtime.call.bind(runtime);
  runtime.call=async(method,p)=>{
    if(method==='agrippa.conversation.operation' && p.operation_id===first) await wait.promise;
    return original(method,p);
  };
  runtime.complete(first);
  await tick();
  assert.equal(output.state.runtimeStatuses[sessionID].active,true);
  wait.resolve();
  await tick();
  assert.equal(output.state.runtimeStatuses[sessionID].active,false);
  await send('message.send',{sessionID,text:'next'});
  await tick();
  ask('new-question',{question:'Stay?'});
  assert.equal(output.state.pendingQuestions.length,1);
  runtime.complete(first);
  await tick();
  assert.equal(output.state.pendingQuestions.length,1);
  assert.equal(output.state.runtimeStatuses[sessionID].active,true);
});

test('status exposes a file name and a bounded context measurement without raw arguments',async t=>{
  const {output,sessionID,runtime,update,send,app}=await interactive(t);
  update('tool.start',{name:'write_file',args:{path:'/private/project/首页.html',content:'sample-body'}});
  app.publish();
  assert.equal(output.state.runtimeStatuses[sessionID].subject,'首页.html');
  assert.doesNotMatch(JSON.stringify(output.state.runtimeStatuses),/private|sample-body/);
  update('tool.start',{name:'terminal',args:{command:'echo sample-body'}});
  app.publish();
  assert.equal(output.state.runtimeStatuses[sessionID].subject,undefined);
  const receipt=runtime.receipts.get(runtime.submitted[0].operation_id);
  Object.assign(receipt,{status:'complete',text:'done'});
  update('message.complete',{agrippa:receipt,status:'complete',usage:{context_used:1200,context_max:8000,context_source:'provider_usage',extra:'sample-body'}});
  await tick();
  assert.deepEqual(output.state.contextUsage[sessionID],{used:1200,limit:8000,estimated:false});
  assert.doesNotMatch(JSON.stringify(output.state.contextUsage),/sample-body/);
  await send('message.send',{sessionID,text:'new turn'});
  await tick();
  assert.deepEqual(output.state.contextUsage,{});
});

test('busy conversations keep version drafts, route changes and follow-ups recoverable', async t=>{
  const {runtime,output,send,configure,open} = await fixture(t);
  const app = await open();
  const model = await configure('');
  const sessionID = output.state.selectedSessionID;
  await send('message.send',{sessionID,text:'Keep working'});
  await tick();
  const job = app.history.conversationIntents.at(-1);
  const originalCall = runtime.call.bind(runtime);
  let route;
  runtime.call = async (method,params)=>{
    if (method==='agrippa.conversation.route') {
      route = params;
      return {conversation_id:sessionID,accepted:true};
    }
    if (method==='agrippa.conversation.operation') return {operation_id:params.operation_id,status:'not_found'};
    return originalCall(method,params);
  };
  await send('conversation.reconcile',{operationID:job.id});
  assert.equal(job.status,'running');
  await send('composer.route',{sessionID,model,effort:'default'});
  assert.equal(route.conversation_id,sessionID);
  assert.equal(route.route.model,'local/model');

  const parent = output.state.sessions.find(row=>row.id===sessionID);
  assert.ok(parent.messages[0].canRevise);
  await send('conversation.revise',{
    sessionID,operationID:randomUUID(),messageID:parent.messages[0].id,
    expectedRevision:parent.transcriptRevision,mode:'edit',text:'Edit while pending',
  });
  const version = output.state.sessions.find(row=>row.id===output.state.selectedSessionID);
  assert.equal(version.fork.rewindDraft,'Edit while pending');
  assert.equal(version.composerModel,model);
  assert.equal(runtime.submitted.length,1);

  await send('session.select',{id:sessionID});
  job.status = 'cancel_requested';
  await send('message.queue',{sessionID,after:job.id,itemID:randomUUID(),text:'Run after review'});
  const queued = output.state.sessions.find(row=>row.id===sessionID).followUps;
  assert.equal(queued.after,null);
  assert.equal(queued.items.length,1);
  await send('runtime.restart',{operationID:job.id});
  assert.equal(job.status,'failed');
  assert.equal(runtime.submitted.length,1);
});

test('missing edit can be reconciled after switching modes',async t => {
  const {runtime,output,send,configure,open} = await fixture(t);
  const app = await open();
  await configure('');
  const sessionID = output.state.selectedSessionID;
  await send('message.send',{sessionID,text:'first'});
  await tick();
  runtime.complete(runtime.submitted[0].operation_id);
  await tick();
  const row = output.state.sessions[0], operationID = randomUUID();
  const originalCall = runtime.call.bind(runtime);
  let lookup;
  runtime.call = async (method,params) => {
    if (method === 'agrippa.conversation.revise') throw Error('lost');
    if (method === 'agrippa.conversation.operation') {
      lookup = params;
      return {kind:'hatch',status:'failed',conversation_id:params.close_missing_branch.child_id,operation_id:operationID};
    }
    return originalCall(method,params);
  };
  await assert.rejects(send('conversation.revise',{sessionID,operationID,messageID:row.messages[0].id,
    expectedRevision:row.transcriptRevision,mode:'edit',text:'preserve'}));
  const job = app.history.conversationIntents.at(-1);
  assert.equal(job.status,'unknown');
  await send('connection.setMode',{mode:'connected'});
  assert.equal(output.state.conversationIntents.length,0);
  await send('connection.setMode',{mode:'localOnly'});
  assert.equal(app.history.conversationIntents.at(-1),job);
  await send('conversation.reconcile',{operationID});
  assert.deepEqual(lookup.close_missing_branch,{parent_id:sessionID,child_id:job.conversationID});
  assert.equal(job.status,'failed');
  assert.equal(job.revisionRequest.text,'preserve');
  assert.equal(runtime.submitted.length,1);
  await send('connection.setMode',{mode:'connected'});
  assert.equal(app.data.mode,'connected');
});

test('local and connected runtimes keep their own replies, pending approvals and selected history',async t=>{
  const {Device} = require('../host/transport.cjs');
  const {open,send,configure,output,runtime:local} = await fixture(t);
  const app = await open();
  const connected = new Runtime();
  const launches = [], stopped = [];
  for (const engine of [local,connected]) engine.stop = () => stopped.push(engine);
  app.makeRuntime = opts => {
    launches.push(opts);
    return connected;
  };
  t.mock.method(Device.prototype,'start',function(){});
  t.mock.method(Device.prototype,'command',async function(command,args) {
    if (command !== 'login' && command !== 'resume') return;
    const account = {id:'alice'}, device_id = 'device-A';
    await this.persist({account_id:account.id,device_id,server:app.network.server});
    this.emit('state',{status:'online',account,device_id,devices:[]});
  });
  await configure('');
  const first = app.history.selectedSessionID;
  await send('message.send',{sessionID:first,text:'local-only'});
  await tick();
  const localHome = app.home;
  await send('connection.setMode',{mode:'connected'});
  assert.equal(output.state.sessions.length,0);
  await send('agrippa.login',{username:'alice',password:'fixture'});
  const second = app.history.selectedSessionID;
  assert.notEqual(app.home,localHome);
  await send('message.send',{sessionID:second,text:'account-only'});
  await tick();
  assert.equal(launches[0].profile,'account-alice');
  local.emit('approval',{session_id:first,command:'local approval',rpcID:'local-rpc'});
  assert.equal(output.state.pendingApprovals.length,0);
  assert.equal(output.state.selectedSessionID,second);
  await send('connection.setMode',{mode:'localOnly'});
  assert.equal(app.engine,local);
  assert.equal(output.state.pendingApprovals[0].command,'local approval');
  assert.equal(output.state.selectedSessionID,first);
  await send('connection.setMode',{mode:'connected'});
  assert.equal(app.engine,connected);
  assert.equal(output.state.runtimeStatuses[second].active,true);
  assert.equal(output.state.conversationIntents[0].status,'running');
  assert.deepEqual(output.state.pendingApprovals,[]);
  await send('connection.setMode',{mode:'localOnly'});
  connected.complete(connected.submitted[0].operation_id);
  await tick();
  assert.equal(output.state.selectedSessionID,first);
  assert.equal(output.state.conversationIntents[0].status,'running');
  await send('command.reject',{id:output.state.pendingApprovals[0].id});
  assert.equal(local.response.id,'local-rpc');
  await send('connection.setMode',{mode:'connected'});
  assert.equal(app.engine,connected);
  assert.equal(app.history.selectedSessionID,second);
  assert.equal(output.state.conversationIntents[0].status,'complete');
  local.complete(local.submitted[0].operation_id);
  await tick();
  assert.equal(output.state.selectedSessionID,second);
  assert.ok(!JSON.stringify(output.state).includes('local-only'));
  await send('connection.setMode',{mode:'localOnly'});
  assert.equal(app.history.selectedSessionID,first);
  assert.equal(output.state.conversationIntents[0].status,'complete');
  assert.ok(!JSON.stringify(output.state).includes('account-only'));
  assert.equal(connected.submitted.length,1);
  assert.equal(local.submitted.length,1);
  assert.equal(stopped.length,0);
  await app.close();
  assert.equal(new Set(stopped).size,2);
});

test('a companion joining an existing desktop run can resolve each live request once',async t=>{
  const {app,ask,sessionID,send,runtime,replies} = await interactive(t);
  ask('pending-before-connect',{question:'Where?',choices:['Here','There']});
  app.data.mode = app.ui.mode = 'connected';
  app.ui.runtimeOwner = 'account-remote';
  app.ui.agrippa = {account:{id:'remote'},device_id:'dev',status:'online'};
  const call = (action,extra={})=>app.companion.request({action:'agent.'+action,session:sessionID,...extra});
  assert.equal(call('inspect').error,'agent_disabled');
  await send('companion.setAgent',{enabled:true});
  assert.equal(app.companion.request({action:'list'}).threads[0].waiting,true);
  const {interaction,thread} = call('inspect');
  assert.equal(interaction.questions[0].question,'Where?');
  assert.ok(thread.turnID);
  const response = {requestID:interaction.id,answers:{q0:'Here'}};
  assert.equal(call('answer',{...response,session:'other'}).error,'changed');
  assert.equal(call('answer',response).thread.waiting,false);
  assert.equal(call('answer',response).error,'changed');
  assert.equal(replies.length,1);
  runtime.emit('approval',{rpcID:'approval',session_id:'chat',request_id:'approval-id',command:'pwd'});
  const approval = call('inspect').interaction;
  assert.equal(approval.command,'pwd');
  assert.equal(call('approve',response).error,'changed');
  assert.equal(call('deny',{requestID:approval.id}).thread.waiting,false);
  assert.equal(call('approve',{requestID:approval.id}).error,'changed');
  const start = {session:undefined,text:'another task',messageID:require('node:crypto').randomUUID()};
  const sent = call('send',start);
  assert.ok(sent.thread?.turnID,JSON.stringify(sent));
  assert.equal(call('send',start).thread.id,sent.thread.id);
  await send('companion.setAgent',{enabled:false});
  assert.equal(call('inspect').error,'agent_disabled');
});
