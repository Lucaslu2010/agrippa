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

const [appRoot,python,launch,device,central] = process.argv.slice(2).map(p=>resolve(p));
const {Desktop} = require(join(appRoot,'host/desktop.cjs'));

async function stopClient(client) {
  if (!client || client.closed) return;
  const waiting = [client.engine?.child,client.network.device?.child].filter(p=>p &&
    p.exitCode == null && p.signalCode == null).map(p=>once(p,'exit'));
  await client.close();
  await Promise.all(waiting);
}

async function run() {
  const model = await localModel();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(),'Agrippa snapshot ')));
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
  async function client(label) {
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
    const b = await client('two');
    assert.notEqual(a.account.device_id,b.account.device_id);
    assert.equal(a.account.account_id,b.account.account_id);
    console.log('PASS website registration and two separate desktop sign-ins');
    await a.action('agrippa.devices');
    await a.action('guardian.refresh');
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
