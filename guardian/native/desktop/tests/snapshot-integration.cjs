'use strict';

// Local-only acceptance. Both clients use fresh profiles and a real account service.
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {randomBytes} = require('node:crypto');
const {mkdtempSync,mkdirSync,readFileSync,writeFileSync,existsSync,realpathSync,rmSync} = require('node:fs');
const {createServer} = require('node:net');
const {tmpdir} = require('node:os');
const {join,resolve} = require('node:path');
const {setTimeout:wait} = require('node:timers/promises');
const {localModel,until} = require('./local-model.cjs');

const [appRoot,python,launch,device,central] = process.argv.slice(2,7).map(p=>resolve(p));
const {Desktop} = require(join(appRoot,'host/desktop.cjs'));

async function stopClient(client) {
  if (!client || client.closed) return;
  const waiting = [client.engine?.child,client.network.device?.child].filter(p=>p &&
    p.exitCode == null && p.signalCode == null).map(p=>once(p,'exit'));
  await client.close();
  await Promise.all(waiting);
}

async function automatic(a,b,model,source,errors,previews,reopen) {
  const devices = [b.account.device_id];
  const peer = id=>b.ui.guardian.sessions?.find(item=>item.logical_session_id === id);
  const selected = b.history.selectedSessionID;
  await until(()=>a.ui.guardian.eligible_devices?.includes(devices[0]),'automatic device discovery');
  await a.action('guardian.policy',{mode:'all',devices});
  const first = a.history.selectedSessionID;
  await a.action('conversation.workspace',{sessionID:first});
  await a.action('message.send',{sessionID:first,text:'Remember these files.'});
  await until(()=>!a.turns.busy(first) && peer(first)?.status === 'standby' && !peer(first)?.active_turn,
    'first complete snapshot');
  assert.equal(a.history.conversationIntents.at(-1).status,'complete');
  assert.equal(model.calls.length,1);
  await a.action('session.archive',{id:first});
  await a.action('guardian.policy',{mode:'off',devices:[]});
  await until(()=>!a.history.sessions.find(s=>s.id===first).logicalSessionID && !peer(first),'revoked archived snapshot');
  await a.action('session.archive',{id:first});
  await a.action('guardian.policy',{mode:'selective',devices:[]});
  await a.action('guardian.targets',{sessionID:first,scope:'folder',devices});
  await until(()=>peer(first)?.status === 'standby','folder applies to existing conversations');
  console.log('PASS automatic discovery, full sync, revocation and folder selection');
  await a.action('session.new',{});
  const cancelled = a.history.selectedSessionID;
  await a.action('guardian.targets',{sessionID:cancelled,scope:'conversation',devices});
  model.pause();
  try {
    await a.action('message.send',{sessionID:cancelled,text:'Stop this task when I cancel.'});
    await until(()=>model.calls.length === 2 && peer(cancelled)?.active_turn,'sync a chat without a project');
    const operationID = a.history.conversationIntents.at(-1).id;
    await a.action('conversation.cancel',{sessionID:cancelled,operationID});
    await until(()=>peer(cancelled)?.active_turn === false,'cancelled turn removed from automatic handoff');
  } finally { model.release(); }
  await until(()=>!a.turns.busy(cancelled),'cancellation receipt');
  console.log('PASS explicit cancellation stops automatic handoff even without a project folder');
  await a.action('session.new',{});
  const id = a.history.selectedSessionID;
  const credentials = a.vault.get('account');
  await a.action('conversation.workspace',{sessionID:id});
  const request = 'Write the result to answer.txt and test the change.';
  model.pause();
  try {
    await a.action('message.send',{sessionID:id,text:request});
    await until(()=>model.calls.length === 3 && peer(id)?.active_turn && peer(id)?.status === 'standby',
      'folder applies to new conversation during a running task');
    assert.equal(peer(id).owner_device,a.account.device_id);
    assert(!b.history.sessions.some(s=>s.id===id));
    await a.action('guardian.targets',{sessionID:id,scope:'conversation',devices:[]});
    await until(()=>!a.turns.row(id).logicalSessionID && !peer(id),'stop sharing the running chat only');
    assert.equal(peer(first).status,'standby');
    await a.action('guardian.targets',{sessionID:id,scope:'inherit',devices:[]});
    await until(()=>peer(id)?.active_turn && peer(id).status === 'standby','select a server mid-turn');
    assert.equal(model.calls.length,3);
    console.log('PASS changing devices while a model request is in flight');
    await stopClient(a);
  } finally { model.release(); }
  model.tool('write_file',{path:'answer.txt',content:'ready'});
  await until(()=>b.history.conversationIntents.some(job=>job.conversationID === id && job.status === 'complete'),
    'unattended response on the receiving desktop',90000);
  const recovered = b.turns.row(id);
  assert.equal(b.history.selectedSessionID,selected);
  assert.equal(readFileSync(join(recovered.workspacePath,'answer.txt'),'utf8').trim(),'ready');
  assert.equal(readFileSync(join(recovered.workspacePath,'小结.txt'),'utf8'),'阶段一\n');
  assert.deepEqual(recovered.messages.map(m=>[m.role,m.text]),[['user',request],['assistant','Agrippa 验收 5 ✅']]);
  assert.equal(peer(id).owner_device,b.account.device_id);
  assert.equal(model.calls.length,5);
  assert(!b.history.sessions.some(s=>s.id===cancelled));
  assert.equal(peer(first).status,'standby');
  assert(!b.history.sessions.some(s=>s.id===first));
  assert.deepEqual(previews,[]);
  assert.deepEqual(errors,[]);
  console.log('PASS automatic continuation, live desktop receipt and completed sessions stay idle');
  await b.action('guardian.takeover',{logical_session_id:first});
  assert.equal(b.history.selectedSessionID,first);
  assert.deepEqual(previews,[]);
  assert.equal(model.calls.length,5);
  console.log('PASS opening idle conversation without a recovery dialog or extra model turn');
  const returned = await reopen('one',credentials);
  const latest = () => returned.ui.guardian.sessions?.find(row=>row.logical_session_id === id);
  await until(()=>latest()?.status === 'standby' && latest().owner_device === b.account.device_id,
    'original device follows the new owner');
  assert.equal(returned.turns.busy(id),false,'the original operation must not leave the laptop busy forever');
  assert.equal(returned.turns.row(id).messages[0].text,request);
  assert.deepEqual(returned.turns.row(id).messages.map(m=>m.text),[request,'Agrippa 验收 5 ✅']);
  assert.equal(returned.turns.row(id).messages.at(-1).completion,'complete');
  assert.equal(returned.turns.row(id).messages.at(-1).canonicalAnchor,undefined);
  assert.throws(()=>returned.turns.ready(returned.turns.row(id)),/sync/);
  assert.equal(latest().revision,peer(id).revision);
  assert.equal(model.calls.length,5);
  assert.deepEqual(errors,[]);
  console.log('PASS the original desktop rejoins as a standby without retrying or taking back the conversation');
  await until(()=>returned.ui.guardian.sessions.some(s=>s.logical_session_id === cancelled && s.status === 'replicated'),
    'restored local lease on the idle conversation');
  await returned.action('session.delete',{id:cancelled});
  await until(()=>!peer(cancelled),'removing an owned conversation retires its share');
  assert(!returned.history.sessions.some(s=>s.id===cancelled));
  assert.equal(model.calls.length,5);
  console.log('PASS deleting a shared chat stops its background sync without another model call');
}

async function run() {
  const model = await localModel();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(),'Agrippa snapshot ')));
  process.env.HOME = process.env.USERPROFILE = root;
  const probe = createServer();
  probe.listen(0,'127.0.0.1');
  await once(probe,'listening');
  const host = '127.0.0.1:' + probe.address().port;
  const server = 'http://' + host;
  probe.close();
  await once(probe,'close');
  const service = spawn(central,[],{cwd:root,env:{PATH:process.env.PATH,HOME:root,AGRIPPA_PUBLIC_ORIGIN:server,
    AGRIPPA_STUN_URLS:'',AGRIPPA_BIND:host,AGRIPPA_DATABASE:join(root,'data.sqlite3')},stdio:'ignore'});
  const account = {username:'qa_'+randomBytes(6).toString('hex'),password:randomBytes(22).toString('hex')};
  const source = join(root,'项目 A'), destination = join(root,'恢复 B');
  const filename = '小结.txt';
  const clients = [];
  const errors = [];
  const previews = [];
  let accept = false;
  async function client(label,credentials) {
    const ui = {publish(){},error:error=>{console.error(error);errors.push(error);},
      confirmDevice:async()=>true,confirmWorkspace:async path=>path===source,workspace:async()=>source,
      recovery:async (preview,blockers)=>{
        previews.push(preview);
        if (blockers.length) console.error('Snapshot blockers',preview.blockers);
        return accept && !blockers.length ? destination : undefined;
      }};
    const app = new Desktop({root:join(root,label),paths:{python,launch,device},server,locale:'en',host:ui,
      storage:{isAsyncEncryptionAvailable:async()=>false}});
    clients.push(app);
    if (credentials) {
      await app.vault.open();
      await app.vault.put('account',credentials);
      await app.open();
      await until(()=>app.ui.agrippa.status === 'online',label+' reconnected');
      return app;
    }
    await app.open();
    const localID = app.history.selectedSessionID;
    await app.action('connection.setMode',{mode:'connected'});
    assert.equal(app.history.sessions.length,0);
    await app.action('agrippa.login',account);
    await until(()=>app.ui.agrippa.status === 'online',label+' online');
    assert.notEqual(localID,app.history.selectedSessionID);
    model.seed(app.home,python,launch);
    await app.action('provider.create',{title:'Local',adapter:'openai_compatible',endpoint:model.endpoint});
    await app.action('model.select',{single:true,model:app.data.providers[0].id+'/fixture-small'});
    return app;
  }
  try {
    const untilTime = Date.now()+15000;
    while (Date.now()<untilTime) {
      if (service.exitCode != null) throw Error('Local account service unavailable');
      if (await fetch(server+'/health').then(r=>r.ok,()=>false)) break;
      await wait(80);
    }
    const response = await fetch(server+'/v1/auth/register',{method:'POST',
      headers:{Origin:server,'Content-Type':'application/json'},body:JSON.stringify(account)});
    assert(response.ok);
    assert.equal((await response.json()).token,undefined);
    const a = await client('one');
    // The old recovery flow requires an existing archive on the enrolling
    // device. With background startup either client can register first.
    if (process.argv[7] !== '--automatic') await a.action('guardian.refresh');
    const b = await client('two');
    assert.notEqual(a.account.device_id,b.account.device_id);
    assert.equal(a.account.account_id,b.account.account_id);
    console.log('PASS website registration and two separate desktop sign-ins');
    await a.action('agrippa.devices');
    if (process.argv[7] === '--automatic') {
      mkdirSync(source,{mode:0o700});
      writeFileSync(join(source,filename),'阶段一\n');
      return await automatic(a,b,model,source,errors,previews,client);
    }
    await b.action('guardian.refresh');
    await a.action('guardian.enroll',{device_id:b.account.device_id});
    console.log('PASS device enrollment and account metadata');
    mkdirSync(source,{mode:0o700});
    writeFileSync(join(source,filename),'阶段一\n');
    const id = a.history.selectedSessionID;
    await a.action('conversation.workspace',{sessionID:id});
    const started = Date.now();
    await a.action('message.send',{sessionID:id,text:'请记住，文件来自红杉项目。'});
    await until(()=>!a.turns.busy(id),'initial model turn',90000);
    const completed = Date.now();
    assert.equal(a.history.conversationIntents[0].status,'complete');
    assert.equal(a.turns.row(id).title,'请记住，文件来自红杉项目。');
    await a.action('guardian.enableSync');
    assert.equal(a.turns.row(id).logicalSessionID,id);
    const revision = async previous=>{
      const deadline = Date.now()+90000;
      while (Date.now() < deadline) {
        await b.action('guardian.refresh');
        const current = b.ui.guardian.sessions.find(s=>s.logical_session_id===id);
        if (current?.revision && current.revision!==previous) return current;
        await wait(750);
      }
      throw Error('No committed snapshot appeared on the second desktop');
    };
    const initial = await revision();
    assert.equal(initial.title,'Account session');
    const title = '红杉项目小结';
    await a.action('session.rename',{id,title});
    assert.equal(a.turns.row(id).title,title);
    writeFileSync(join(source,filename),'阶段二\n');
    const changed = await revision(initial.revision);
    assert.equal(changed.title,'Account session','Remote lists must not reveal local titles');
    console.log('PASS two immutable revisions and a workspace change');
    await stopClient(a);
    const lease = changed.lease_expires_at_ms;
    assert(Number.isFinite(lease));
    await wait(Math.max(0,lease-Date.now()+1500));
    await b.action('guardian.refresh');
    await b.action('guardian.takeover',{logical_session_id:id});
    assert.equal(previews[0].revision,changed.revision);
    assert.equal(previews[0].file_count,1);
    assert.deepEqual(previews[0].file_names,[filename]);
    assert.deepEqual(previews[0].blockers,[]);
    assert(!existsSync(destination));
    const after = b.ui.guardian.sessions.find(s=>s.logical_session_id===id);
    assert.equal(after.owner_device,changed.owner_device);
    assert.equal(after.epoch,changed.epoch);
    console.log('PASS preview and cancel without acquiring ownership or writing project files');
    accept = true;
    await b.action('guardian.takeover',{logical_session_id:id});
    assert.equal(readFileSync(join(destination,filename),'utf8'),'阶段二\n');
    assert.equal(b.history.selectedSessionID,id);
    const transcript = b.turns.row(id).messages;
    assert.deepEqual(transcript.map(m => [m.role,m.text]),
      [['user','请记住，文件来自红杉项目。'], ['assistant','Agrippa 验收 1 ✅']]);
    assert.equal(transcript.some(m=>m.canonicalAnchor),false);
    assert.equal(b.turns.row(id).title,title);
    const times = transcript.map(m=>m.timestampMs);
    assert(times.every(ms=>Number.isSafeInteger(ms) && ms >= started-1000 && ms <= completed+1000),
      'Restored message times must come from the original turn');
    console.log('PASS recovered desktop displays original conversation title, message text and historical times');
    const afterOfflineRename = '本机离线修改的名称';
    const status = b.ui.agrippa.status;
    b.ui.agrippa.status = 'offline';
    await b.action('session.rename',{id,title:afterOfflineRename});
    b.ui.agrippa.status = status;
    assert.equal(b.turns.row(id).title,afterOfflineRename);
    await b.action('message.send',{sessionID:id,text:'恢复后继续'});
    await until(()=>!b.turns.busy(id),'first turn after recovery',90000);
    assert.equal(b.history.conversationIntents.at(-1)?.status,'complete');
    assert.deepEqual(b.turns.row(id).messages.slice(0,2).map(m=>m.timestampMs),times);
    assert.match(JSON.stringify(model.calls.at(-1).messages),/红杉项目/);
    assert.match(JSON.stringify(model.calls.at(-1).messages),/恢复后继续/);
    assert(!JSON.stringify(model.calls.at(-1).messages).includes(afterOfflineRename));
    await b.action('guardian.refresh');
    assert.equal(b.ui.guardian.sessions.find(s=>s.logical_session_id===id).title,afterOfflineRename);
    assert.deepEqual(errors,[]);
    console.log('PASS recovery and model continuation on the second desktop with original context');
  } finally {
    await Promise.all(clients.map(stopClient));
    model.close();
    if (service.exitCode == null) {
      const exit = once(service,'exit');
      service.kill();
      await exit;
    }
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:500});
  }
}
run().catch(e=>{console.error(e);process.exitCode=1;});
