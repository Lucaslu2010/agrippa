'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {Desktop}=require('../host/desktop.cjs');
const {settings}=require('../tui/settings.cjs');

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'tui-watch-'));
  const answers=[], choices=[], confirmations=[], views=[];
  const ctx={ui:{
    async ask(_,initial){return answers.shift()??initial;},
    async confirm(text){confirmations.push(text);},
    async view(title,text){views.push([title,text]);},
    status(text){ctx.last=text;},
  },async menu(title,entries){
    const name=choices.shift(), entry=entries.find(x=>x&&x[0]===name);
    assert.ok(entry,'Missing option '+name+' in '+title);
    return entry[1]();
  }, async pick(title,list){
    const index=choices.shift();
    assert.ok(index<list.length,'Missing choice in '+title);
    return list[index];
  }};
  const app=new Desktop({root,paths:{},storage:{},locale:'en',host:{publish(s,u){ctx.s=s;ctx.connection=u;}}});
  t.after(async()=>{await app.close();rmSync(root,{recursive:true,force:true});});
  app.data.providers=[{id:'fixture',title:'Fixture',models:['monitor','regular'],endpoint:'https://example.invalid'}];
  app.data.preferences.singleModel='fixture/regular';
  ctx.app=app;
  ctx.act=(name,payload)=>app.action(name,payload);
  app.publish();
  const commands=settings(ctx);
  const run=arg=>commands.heartbeat[1]('watch '+arg);
  return {ctx,app,answers,choices,confirmations,views,commands,run};
}

test('TUI settings and /heartbeat watch use ordinary desktop operations, keep issue thread and default model',async t=>{
  const {ctx,app,answers,choices,views,commands,run}=fixture(t);
  const issueID=randomUUID();
  let calls=0;
  app.active.runtime=async()=>({call:async(method,{route})=>{
    assert.equal(method,'agrippa.watch.check');
    assert.equal(route.model,'monitor');
    calls++;
    return {state:{summary:'CI stalled',issueID,seq:1,created:Date.now(),next:Date.now()+60000,status:'open'}};
  }});
  answers.push('CI report','https://example.invalid/check','10m','Check status');
  choices.push('Heartbeat','New check','Monitor model and effort',1,0,'Save');
  await commands.settings[1]();
  const id=app.history.watches[0].id;
  assert.equal(app.history.watches[0].model,'fixture/monitor');
  await run('pause CI report');
  assert.equal(app.history.watches[0].enabled,'false');
  choices.push('Interval or daily time · 15m / 09:00','Save');
  answers.push('19:00');
  await run('edit '+id.slice(0,8));
  assert.equal(app.history.watches[0].interval,'19:00');
  await run('enable '+id);
  await run('run '+id);
  assert.equal(calls,1);
  assert.equal(ctx.last,'CI stalled');
  await run('list');
  assert.match(views[0][1],/CI stalled/);
  choices.push(0);
  await run('issues');
  const selected=app.history.selectedSessionID;
  await run('open '+issueID);
  assert.equal(app.history.selectedSessionID,selected);
  assert.equal(app.history.sessions.find(x=>x.id===selected).composerModel,'fixture/regular');
  await run('delete '+id);
  assert.deepEqual(app.history.watches,[]);
  assert.throws(()=>commands.heartbeat[1]('15m'),/session heartbeat/);
});

test('latest opens the newest unopened active issue',async t=>{
  const {ctx,app,run}=fixture(t);
  const base={name:'Fixture',summary:'Alert',status:'open'};
  app.history.issues={
    first:{...base,issueID:'first',created:100},
    second:{...base,issueID:'second',created:200},
    resolved:{...base,issueID:'resolved',created:300,status:'resolved'},
  };
  app.publish();
  await run('latest');
  assert.equal(app.history.sessions.find(row=>row.id===app.history.selectedSessionID).issueID,'second');
  await run('latest');
  assert.equal(app.history.sessions.find(row=>row.id===app.history.selectedSessionID).issueID,'first');
  await run('latest');
  assert.match(ctx.last,/No new Heartbeat/);
});

test('repair rules require explicit confirmation, support revocation and reject stale drafts',async t=>{
  const {ctx,app,run,answers,choices,confirmations}=fixture(t);
  const id=randomUUID(), workspace=join(tmpdir(),'fixture');
  const row={id,name:'Build',source:join(workspace,'status.txt'),workspace,contains:'fail',interval:'15m',
    enabled:'true',prompt:'',model:'',effort:'default'};
  await app.action('heartbeat.replace',{watches:[row]});
  choices.push(0,0);
  answers.push('Check the exact failure','ok','Only if reproducible');
  await run('authorize Build');
  assert.match(confirmations[0],/"fail" → "ok"/);
  assert.equal(app.history.repairs[id].target,'status.txt');
  await run('revoke Build');
  assert.equal(app.history.repairs[id],undefined);
  choices.push('Name','Save');
  ctx.ui.ask=async()=>{
    await app.action('heartbeat.replace',{watches:[{...row,name:'Newer name'}]});
    return 'Stale name';
  };
  await assert.rejects(run('edit Build'),/Settings changed/);
  assert.equal(app.history.watches[0].name,'Newer name');
});

test('TUI keeps companion management, approval and notice permissions separate',async t=>{
  const {app,choices,confirmations,run}=fixture(t);
  const profile=app.profile('connected');
  app.active=profile;
  app.data.mode='connected';
  profile.setOwner('account-demo');
  profile.ui.agrippa={status:'online',device_id:'A',account:{id:'demo'}};
  app.publish();
  choices.push('Remote settings','Remote approval settings','Share issue notices');
  await run('access');
  assert.equal(app.history.remoteManagement,true);
  assert.ok(!app.history.remoteApproval&&!app.history.watchSharing);
  await run('access');
  await run('access');
  assert.ok(app.history.remoteApproval&&app.history.watchSharing);
  assert.equal(confirmations.length,3);
});

test('TUI project experience sends the selected session and version, respects memory permission',async t=>{
  const {ctx,app,choices,answers}=fixture(t);
  ctx.row={workspacePath:'/synthetic/project'};
  const requests=[];
  app.workspace=async req=>{
    requests.push(req);
    return {items:[{id:1,title:'CI issue',enabled:true,version:4,session_id:'selected',text:'Original'}]};
  };
  const command=require('../tui/project.cjs').project(ctx).experience[1];
  choices.push(0,1);
  answers.push('Recheck build result');
  await command();
  assert.equal(requests[1].method,'experience');
  assert.deepEqual(requests[1].params,{session_id:'selected',version:4,action:'edit',text:'Recheck build result'});
  ctx.s.capabilities.memory=false;
  await assert.rejects(command(),/memory enabled/);
  assert.equal(requests.length,2);
});
