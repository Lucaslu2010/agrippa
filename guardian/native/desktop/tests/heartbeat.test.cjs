'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {Desktop}=require('../host/desktop.cjs');

function desktop(t) {
  const root=mkdtempSync(join(tmpdir(),'agrippa-watch-'));
  const d=new Desktop({root,paths:{},server:'test',locale:'en',storage:{},host:{publish(){}}});
  t.after(async()=>{await d.close();rmSync(root,{recursive:true,force:true});});
  const profile=d.profile('connected');
  d.active=profile;
  d.data.mode='connected';
  profile.setOwner('account-demo');
  profile.ui.agrippa={status:'online',device_id:'A',account:{id:'demo'}};
  d.data.providers=[{id:'p',title:'Provider',models:['monitor','user'],endpoint:'https://private.invalid',apiKey:'hidden'}];
  d.data.preferences.singleModel='p/user';
  return d;
}
function watch() {
  return {id:randomUUID(),name:'CI',source:'https://example.com/ci',interval:'15m',model:'p/monitor',
    effort:'default',enabled:'true',prompt:'check CI'};
}

test('settings require local grants, preserve CAS and deduplicate after retries',async t=>{
  const d=desktop(t);
  const call=req=>d.companion.request(req);
  assert.equal(call({action:'settings.read'}).error,'forbidden');
  await d.action('companion.setManagement',{enabled:true});
  const {settings}=call({action:'settings.read'});
  assert.doesNotMatch(JSON.stringify(settings),/hidden|private.invalid/);
  const request={action:'settings.patch',operationID:randomUUID(),expectedRevision:settings.revision,
    changes:{autoMode:'true'}};
  assert.equal(call(request).error,'forbidden');
  await d.action('companion.setApproval',{enabled:true});
  assert.equal(call(request).error,'conflict');
  request.expectedRevision=call({action:'settings.read'}).settings.revision;
  request.changes.watches=JSON.stringify([watch()]);
  const saved=call(request).settings;
  assert.equal(saved.values.autoMode,'true');
  assert.equal(call(request).settings.revision,saved.revision);
  assert.equal(call({...request,changes:{autoMode:'false'}}).error,'conflict');
  assert.equal(call({...request,operationID:randomUUID()}).error,'conflict');
  assert.equal(call({action:'settings.result',operationID:request.operationID}).settings.revision,saved.revision);
  const unsafe={...request,operationID:randomUUID(),expectedRevision:saved.revision,
    changes:{watches:JSON.stringify([{...watch(),source:'/private/file'}]),notifications:'true'}};
  assert.ok(call(unsafe).error);
  assert.equal(d.data.preferences.notifications,false);
  await d.action('companion.setManagement',{enabled:false});
  assert.equal(call(request).error,'forbidden');
});

test('monitor publishes once, clicks open the same session and never use the monitor route',async t=>{
  const d=desktop(t), app=d.active, w=watch(), issueID=randomUUID(), noticeID=randomUUID();
  let calls=0,sends=0;
  app.runtime=async()=>({call:async(method,{route})=>{
    assert.equal(method,'agrippa.watch.check');
    assert.equal(route.model,'monitor');calls++;
    return {state:{issueID,created:Date.now(),next:Date.now()+60000,seq:1,status:'open',summary:'CI failed'}};
  }});
  app.network.sync=async(_,op,body)=>{
    assert.equal(op,'notice.publish');
    assert.equal(body.issue_id,issueID);
    assert.doesNotMatch(JSON.stringify(body),/CI|example/);
    sends++;
    return {notice_id:noticeID};
  };
  await d.action('heartbeat.replace',{watches:[w]});
  await d.action('companion.setWatchSharing',{enabled:true});
  await Promise.all([d.action('heartbeat.run',{id:w.id}),d.action('heartbeat.run',{id:w.id})]);
  assert.equal(calls,1);
  await d.action('heartbeat.run',{id:w.id});
  assert.equal(sends,1);
  const request={action:'notice.open',issueID,noticeID};
  const {thread}=d.companion.request(request);
  assert.equal(thread.noticeID,noticeID);
  assert.equal(d.companion.request(request).thread.id,thread.id);
  const row=d.history.sessions.find(s=>s.id===thread.id);
  assert.equal(row.composerModel,'p/user');
  assert.equal(row.messages.length,1);
  assert.equal(d.companion.request({action:'continue',session:thread.id}).error,'agent_disabled');
  assert.equal(d.companion.request({...request,noticeID:randomUUID()}).error,'unavailable');
  await d.action('heartbeat.replace',{watches:[]});
  assert.equal(d.history.watches.length,0);
  await d.action('companion.setWatchSharing',{enabled:false});
  assert.equal(d.companion.request(request).error,'unavailable');
});

test('the desktop notification selects the issue once and rejects a stale click',async t=>{
  const d=desktop(t), app=d.active, w=watch(), issueID=randomUUID();
  d.data.preferences.notifications=true;
  const notifications=[];
  app.host.notify=(_,open)=>notifications.push(open);
  app.runtime=async()=>({call:async()=>({state:{issueID,created:Date.now(),next:Date.now()+60000,
    seq:1,status:'open',summary:'CI failed'}})});
  await d.action('heartbeat.replace',{watches:[w]});
  await d.action('heartbeat.run',{id:w.id});
  await d.action('heartbeat.run',{id:w.id});
  assert.equal(notifications.length,1);
  const open=notifications[0];
  const {thread}=open();
  assert.equal(d.history.selectedSessionID,thread.id);
  assert.equal(open().thread.id,thread.id);
  d.active=d.profile('localOnly');
  assert.equal(open(),undefined);
});

function repairSetup(t) {
  const d=desktop(t), app=d.active, issueID=randomUUID();
  const workspace=join(tmpdir(),'example');
  const w={...watch(),source:join(workspace,'status.txt'),workspace,contains:'down',model:''};
  const rule={id:randomUUID(),model:'p/user',effort:'low',prompt:'health check',notes:'known status',
    target:'status.txt',before:'down',after:'up',expires:new Date(Date.now()+60000).toISOString()};
  const actions=[];
  app.runtime=async()=>({call:async(method,params)=>{
    actions.push([method,params]);
    if (method==='agrippa.watch.check') return {state:{issueID,created:Date.now(),next:Date.now()+60000,
      seq:1,status:'open',summary:'matched',...params.previous}};
    if (method==='agrippa.watch.prepare') return {ticket:'one-use'};
    return {state:{...params.previous,seq:3,status:'resolved'}};
  }});
  d.data.preferences.autoMode=true;
  return {d,app,w,rule,actions,issueID};
}

test('local rule uses dedicated model and applies once, only while Auto is enabled',async t=>{
  for (const auto of [true,false]) {
    const {d,app,w,rule,actions,issueID}=repairSetup(t);
    d.data.preferences.autoMode=auto;
    await d.action('heartbeat.replace',{watches:[w]});
    await d.action('heartbeat.authorize',{id:w.id,rule});
    await d.action('heartbeat.run',{id:w.id});
    await d.action('heartbeat.run',{id:w.id});
    assert.equal(app.history.issues[issueID].status,auto?'resolved':'open');
    assert.equal(actions.length,auto?4:2);
    if (auto) {
      assert.equal(actions[1][1].route.model,'user');
      assert.equal(actions[1][1].route.effort,'low');
      assert.equal(actions[2][1].ticket,'one-use');
    }
    await d.action('heartbeat.replace',{watches:[{...w,interval:'20m'}]});
    assert.deepEqual(app.history.repairs,{});
  }
});

test('revoke between prepare and apply denies the write and survives another check',async t=>{
  const {d,app,w,rule,actions,issueID}=repairSetup(t);
  await d.action('heartbeat.replace',{watches:[w]});
  await d.action('heartbeat.authorize',{id:w.id,rule});
  const runtime=await app.runtime();
  app.runtime=async()=>({call:async(method,params)=>{
    if (method==='agrippa.watch.prepare') await d.action('heartbeat.revoke',{id:w.id});
    return runtime.call(method,params);
  }});
  await d.action('heartbeat.run',{id:w.id});
  assert.equal(app.history.issues[issueID].status,'blocked');
  await d.action('heartbeat.run',{id:w.id});
  assert(!actions.some(([key])=>key.endsWith('apply')));
});

test('a binding requires current ownership even if the reply is late, and never brings a grant',async t=>{
  const d=desktop(t), app=d.active, row=d.history.sessions[0];
  const issueID=randomUUID(),noticeID=randomUUID(),logical=randomUUID();
  await d.action('companion.setWatchSharing',{enabled:true});
  Object.assign(row,{logicalSessionID:logical,syncAccountID:app.account.account_id,syncIncoming:true,
    canonicalBinding:{storedSessionID:'stored'}});
  const lease={logical_session_id:logical,epoch:2,owner_device:'A',lease_active:true,lease_expires_at_ms:Date.now()+50000};
  app.ui.guardian={sessions:[lease]};
  let requests=0;
  app.network.sync=async(_,op,body)=>{
    assert.equal(op,'notice.bindings');
    assert.equal(body.logical_session_id,logical);
    if (++requests===1) lease.epoch=3;
    return {notices:[{notice_id:noticeID,issue_id:issueID,status:'open',seq:2,created_ms:Date.now()}]};
  };
  const req={action:'notice.open',issueID,noticeID,session:logical};
  await app.heartbeat.restoreBindings();
  assert.equal(d.companion.request(req).error,'unavailable');
  await app.heartbeat.restoreBindings();
  assert.equal(d.companion.request(req).thread.id,row.id);
  assert.equal(app.history.repairs,undefined);
  assert.equal(app.history.sessions.length,1);
  lease.owner_device='B';
  assert.equal(d.companion.request(req).error,'unavailable');
});

test('two schedules persist and a missed interval coalesces without entering a busy conversation',async t=>{
  const d=desktop(t), app=d.active;
  const a={...watch(),interval:'09:15',timezone:'Asia/Singapore',effort:'low'},b={...watch(),enabled:'false'};
  await d.action('heartbeat.replace',{watches:[a,b]});
  const {Store}=require('../host/storage.cjs');
  const reopened=()=>new Store(d.store.root).data.profiles['account-demo'];
  assert.deepEqual(reopened().watches,[a,b]);
  const routes=[],initial=structuredClone(app.history.sessions),issueID=randomUUID();
  app.statuses[app.history.selectedSessionID]={active:true};
  app.runtime=async()=>({call:async(method,{route,watch})=>{
    routes.push([watch.id,route.model,route.effort]);
    return {state:{checked:Date.now(),next:Date.now()+60000,created:Date.now(),seq:1,issueID,
      summary:'monitor only',status:'open'}};
  }});
  const turn=()=>new Promise(resolve=>setImmediate(resolve));
  app.heartbeat.tick();app.heartbeat.tick();
  await turn();
  assert.deepEqual(routes,[[a.id,'monitor','low']]);
  app.history.watchStates[a.id].next=Date.now()-48*3600000;
  app.heartbeat.tick();app.heartbeat.tick();
  await turn();
  assert.equal(routes.length,2);
  assert.equal(Object.keys(reopened().issues).length,1);
  assert.deepEqual(app.history.sessions,initial);
  await d.action('heartbeat.replace',{watches:[{...a,enabled:'false'},{...b,enabled:'true'}]});
  app.heartbeat.tick();await turn();
  assert.equal(routes.at(-1)[0],b.id);
  await d.action('heartbeat.replace',{watches:[{...a,enabled:'false'}]});
  app.heartbeat.tick();await turn();
  assert.equal(routes.length,3);
  assert.equal(reopened().watches.length,1);
  await d.action('heartbeat.replace',{watches:[a]});
  d.data.providers[0].paused=true;
  app.heartbeat.tick();await turn();
  assert.equal(reopened().watchStates[a.id].error,'check_failed');
  assert.equal(routes.length,3);
});

test('changing model before opening an alert captures the latest default once',async t=>{
  const d=desktop(t),app=d.active,w=watch(),issueID=randomUUID();
  app.data.providers[0].models.push('new-default');
  app.runtime=async()=>({call:async()=>({state:{created:Date.now(),next:Date.now()+60000,
    seq:1,issueID,status:'open',summary:'check service'}})});
  await d.action('heartbeat.replace',{watches:[w]});
  await d.action('heartbeat.run',{id:w.id});
  const before=structuredClone(app.history.sessions[0]);
  app.data.preferences.singleModel='p/new-default';
  await d.action('heartbeat.open',{issueID});
  const row=app.history.sessions[0];
  assert.match(row.messages[0].text,/separately authorize/);
  assert.equal(row.composerModel,'p/new-default');
  app.data.preferences.singleModel='p/user';
  await d.action('heartbeat.open',{issueID});
  assert.equal(row.composerModel,'p/new-default');
  assert.deepEqual(app.history.sessions[1],before);
  assert.equal(app.history.sessions.length,2);
});

test('an interrupted automatic replacement is fenced across reload and budget exhaustion stops review',async t=>{
  const {d,app,w,rule,actions,issueID}=repairSetup(t);
  w.budget='1';
  await d.action('heartbeat.replace',{watches:[w]});
  await d.action('heartbeat.authorize',{id:w.id,rule});
  app.history.watchStates={[w.id]:{calls:1}};
  await d.action('heartbeat.run',{id:w.id});
  assert.equal(app.history.issues[issueID].error,'budget_exhausted');
  assert.deepEqual(actions.map(a=>a[0]),['agrippa.watch.check']);
  app.history.watchStates[w.id].status='running';
  app.commit();
  const {Store}=require('../host/storage.cjs');
  const restored=new Store(d.store.root).data.profiles['account-demo'];
  assert.equal(restored.watchStates[w.id].status,'blocked');
  assert.equal(restored.issues[issueID].error,'repair_unconfirmed');
});
