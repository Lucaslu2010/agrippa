'use strict';

// Browser transport uses the real Companion protocol. All HTTP endpoints are
// intercepted in this test context. No credentials or hosted accounts are used.
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {mkdirSync}=require('node:fs');
const {join}=require('node:path');
const {chromium}=require('../agrippa-runtime/node_modules/playwright-core');
const {CompanionHost,Companion}=require('../native/desktop/host/companion.cjs');
const {Heartbeat}=require('../native/desktop/host/heartbeat.cjs');
const {session}=require('../native/desktop/host/storage.cjs');
const {complete}=require('../native/desktop/host/conversations.cjs');

const output=process.env.AGRIPPA_TEST_WEB_OUTPUT;
const source=join(__dirname,'../crates/agrippa-central/web');
const vendor=join(__dirname,'../native/desktop/GuardianUI/vendor');
const noticeID=randomUUID(),issueID=randomUUID();
const sharedID=randomUUID();
const actions=[];
function computer(id) {
  const host=new CompanionHost(id);
  const device={id,name:'Same <name>',online:true,platform:'desktop',chat_available:true,
    chat_public_key:host.publicKey,last_seen_ms:Date.now()};
  const row=session('Existing chat',sharedID);
  row.messages.push(complete('assistant','Hello'));
  const history={sessions:[row],sideTasks:[],conversationIntents:[],issues:{},agentSharing:true,
    remoteManagement:true,remoteApproval:true,watchSharing:true};
  const app={history,ui:{mode:'connected',agrippa:{status:'online'},runtimeOwner:'owner',transition:{}},
    account:{device_id:id,account_id:'owner'},desktop:{idle(){}},turns:{busy:()=>false},statuses:{},
    data:{profiles:{owner:history},modelHierarchy:[],providers:[{id:'local',title:'Fixture',models:['base','user']}],
      preferences:{singleModelMode:true,singleModel:'local/base',notifications:false,modelEfforts:{},autoMode:true,
        approvalReviewerHierarchy:[]}},
    commit(_data,_restart,apply){apply?.();},t:(en)=>en};
  app.desktop.active=app;
  app.store={locked:false};
  app.heartbeat=new Heartbeat(app);
  app.companion=new Companion(app);
  return {host,app,device};
}

(async()=>{
  if(process.argv.includes('--local'))return localPortal();
  const a=computer('abcd1000-0000-4000-8000-000000000001');
  const b=computer('abcd2000-0000-4000-8000-000000000002');
  const alert={notice_id:noticeID,issue_id:issueID,origin_device_id:a.device.id,origin_name:a.device.name,
    device_code:'ABCD1000',executor_device_id:b.device.id,epoch:2,seq:2,online:true,
    read_at_ms:0,updated_at_ms:Date.now(),created_at_ms:Date.now(),status:'open'};
  b.app.history.issues[issueID]={issueID,noticeID,name:'Service monitor',created:Date.now(),summary:'Fixture alert'};
  let loseReply=false,loseRequest=0;
  let devices=[a.device,b.device];
  const browser=await chromium.launch({channel:'chrome',headless:true});
  try {
    const page=await browser.newPage({locale:'en-US',viewport:{width:1280,height:860}});
    page.setDefaultTimeout(6000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',async route=>{
      const req=route.request(),url=new URL(req.url()),path=url.pathname;
      if(url.origin!=='https://agrippa.test')return route.abort();
      const reply=json=>route.fulfill({json});
      if(path==='/v1/me')return reply({id:'owner',username:'Fixture'});
      if(path==='/v1/devices')return reply({devices});
      if(path==='/v1/notices')return reply({notices:[alert],cursor:3,more:false});
      if(path==='/v1/notices/'+noticeID)return reply(alert);
      if(path==='/v1/notices/'+noticeID+'/read') {
        assert.equal(req.postDataJSON().seq,alert.seq);
        if(req.postDataJSON().action==='snooze')alert.snoozed_until_ms=Date.now()+3600000;
        if(req.postDataJSON().action==='ignore'){alert.ignored=true;alert.snoozed_until_ms=0;}
        alert.read_at_ms=Date.now();
        return route.fulfill({status:204});
      }
      if(path==='/v1/companion') {
        const msg=req.postDataJSON();
        const target=[a,b].find(h=>h.device.id===msg.device_id);
        if(loseRequest && --loseRequest===0)return route.abort();
        let patch=false;
        const payload=target.host.receive(msg.request_id,msg.payload,request=>{
          actions.push({device:target.device.id,...request});
          patch=request.action==='settings.patch';
          return target.app.companion.request(request);
        });
        if(patch && loseReply){loseReply=false;return route.abort();}
        return reply({payload});
      }
      if(/^\/(index.html|app.js|style.css|chat.js|companion.js|mark.png|portrait.png)?$/.test(path)) {
        return route.fulfill({path:join(source,path==='/'?'index.html':path)});
      }
      if(['/math.js','/katex.min.js'].includes(path))return route.fulfill({path:join(vendor,path==='/math.js'?'..':'.',path)});
      return route.fulfill({status:404});
    });
    const $=selector=>page.locator(selector);
    const ready=selector=>$(selector).first().waitFor({state:'visible'});
    async function capture(name,width,height){
      await page.setViewportSize({width,height});
      await page.evaluate(async()=>{
        await document.fonts.ready;
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      });
      assert.equal(await page.evaluate(()=>document.body.scrollWidth<=innerWidth+1),true,name+' overflow');
      assert.equal(await $('#top nav').evaluate(n=>n.scrollWidth<=n.clientWidth+1),true,name+' clipped header');
      if(output){
        mkdirSync(output,{recursive:true});
        await page.screenshot({path:join(output,name+'.png'),animations:'disabled'});
      }
    }
    await page.goto('https://agrippa.test/#devices');
    await ready('[data-device-settings]');
    assert.deepEqual(await $('.device-code').allTextContents(),['ABCD1000','ABCD2000']);
    if(process.argv.includes('--directory-latency')){
      const many=[a.device,b.device,...Array.from({length:48},(_,i)=>({...a.device,id:randomUUID(),name:'Lab '+i}))];
      const data={two:[],fifty:[],chat:[],list:[],patch:[],readback:[]};
      const p95=values=>values.sort((a,b)=>a-b)[28].toFixed(2);
      const sample=(key,start,i)=>{if(i>0)data[key].push(performance.now()-start);};
      for(let i=0;i<31;i++){
        for(const n of [50,2]){
          devices=n===2?[a.device,b.device]:many;
          const start=performance.now();
          await $('#refresh').evaluate(node=>node.click());
          await page.waitForFunction(count=>document.querySelectorAll('#devices .device').length===count,n,{polling:5});
          sample(n===2?'two':'fifty',start,i);
        }
        const start=performance.now();
        await $('[data-open-chat="0"]').click();
        await $('.thread').first().click();
        await ready('#draft');
        sample('chat',start,i);
        await $('#top a[href="#devices"]').click();
        await ready('[data-device-settings]');
        const call=req=>a.app.companion.request(req);
        let t=performance.now();
        assert(call({action:'list'}).threads.length);
        sample('list',t,i);
        const expectedRevision=call({action:'settings.read'}).settings.revision;
        const notifications=String(!a.app.data.preferences.notifications);
        t=performance.now();
        assert(call({action:'settings.patch',operationID:randomUUID(),expectedRevision,changes:{notifications}}).settings);
        sample('patch',t,i);
        assert.equal(call({action:'settings.read'}).settings.values.notifications,notifications);
        sample('readback',t,i);
      }
      assert.deepEqual(errors,[]);
      console.log('PASS synthetic Chrome + in-memory Companion, 30 samples p95 ms',JSON.stringify(
        Object.fromEntries(Object.entries(data).map(([k,v])=>[k,p95(v)]))));
      return;
    }
    await $('[data-device-settings="0"]').click();
    await ready('#remote-general select');
    await $('select[name=singleModel]').selectOption('local/user');
    await $('#remote-add').click();
    await $('input[name=name]').fill('Status');
    await $('input[name=source]').fill('https://example.test/status');
    await capture('device-settings',1280,860);
    loseReply=true;
    await $('#remote-save').click();
    await page.waitForFunction(()=>document.querySelector('#remote-watches summary')?.textContent==='Status');
    assert.equal(a.app.data.preferences.singleModel,'local/user');
    assert.equal(b.app.data.preferences.singleModel,'local/base');
    assert.equal(a.app.history.watches.length,1);
    assert.equal(actions.filter(x=>x.action==='settings.patch').length,1);
    assert.equal(actions.filter(x=>x.action==='settings.result').length,1);
    await $('select[name=notifications]').selectOption('true');
    a.app.history.settingsNonce='changed-locally';
    await $('#remote-save').click();
    await page.getByText(/Settings changed elsewhere/).waitFor();
    assert.equal(a.app.data.preferences.notifications,false);
    await $('#remote-read').click();
    await page.waitForFunction(()=>document.querySelector('#remote-status').textContent.includes('Loaded version'));
    await $('select[name=notifications]').selectOption('true');
    a.device.online=false;
    await $('#remote-save').click();
    await page.getByText(/computer is offline/).waitFor();
    assert.equal(actions.filter(x=>x.action==='settings.patch').length,2);
    a.device.online=true;
    loseRequest=2;
    await $('#remote-save').click();
    await page.getByText(/save result is unknown/).waitFor();
    assert.equal(await $('#remote-save').isDisabled(),true);
    page.once('dialog',d=>d.accept());
    await $('#remote-current').click();
    await page.waitForFunction(()=>document.querySelector('#remote-status').textContent.includes('Loaded version'));
    assert.equal(await $('select[name=notifications]').inputValue(),'false');
    assert.equal(actions.filter(x=>x.action==='settings.patch').length,2);
    await $('select[name=autoMode]').selectOption('false');
    page.once('dialog',d=>d.dismiss());
    await $('#remote-save').click();
    assert.equal(actions.filter(x=>x.action==='settings.patch').length,2);
    await $('select[name=autoMode]').selectOption('true');
    await $('#remote-watches summary').click();
    await $('input[name=name]').fill('Edited');
    await $('select[name=enabled]').selectOption('false');
    await $('#remote-save').click();
    await page.waitForFunction(()=>document.querySelector('#remote-watches summary')?.textContent==='Edited');
    assert.equal(a.app.history.watches[0].enabled,'false');
    await $('#remote-watches summary').click();
    page.once('dialog',d=>d.accept());
    await $('#remote-watches .remove').click();
    await $('#remote-save').click();
    await page.waitForFunction(()=>!document.querySelector('#remote-save').disabled);
    assert.equal(a.app.history.watches.length,0);
    console.log('PASS unknown receipt recovery, sensitive setting cancellation, watch edit/pause/delete');
    await $('#settings-close').click();
    b.app.history.remoteManagement=false;
    await $('[data-device-settings="1"]').click();
    await page.getByText(/Check remote management/).waitFor();
    assert.equal(await $('#remote-save').isDisabled(),true);
    await $('#settings-close').click();
    console.log('PASS scoped settings, watch creation, receipt loss, conflict, offline and ungranted edits');
    await $('[data-open-chat="0"]').click();
    await $('.thread').first().click();
    await $('#draft').fill('first device only');
    await $('#disconnect').click();
    await $('[data-computer="1"]').click();
    await $('.thread').first().click();
    assert.equal(await $('#draft').inputValue(),'');
    await $('#draft').fill('second device only');
    await $('#disconnect').click();
    await $('[data-computer="0"]').click();
    await $('.thread').first().click();
    assert.equal(await $('#draft').inputValue(),'first device only');
    console.log('PASS per-device drafts for identical thread IDs');
    const inbox=()=>$('#top a[href="#inbox"]').click();
    await inbox();
    await ready('[data-open-notice]');
    await capture('device-inbox-compact',320,640);
    await capture('device-inbox',360,780);
    await $('[data-action=snooze]').click();
    await page.getByText(/Snoozed until/).first().waitFor();
    assert.equal(await $('[data-action=snooze]').count(),0);
    assert.ok(alert.snoozed_until_ms>Date.now());
    await $('[data-open-notice]').click();
    await page.getByText(/Fixture alert/).first().waitFor();
    assert.match(await $('#send-target').textContent(),/ABCD2000/);
    assert.equal(await $('#agent-toggle').isDisabled(),true);
    assert.equal(actions.filter(x=>['send','continue','agent.send'].includes(x.action)).length,0);
    await inbox();
    await ready('[data-open-notice]');
    await $('[data-open-notice]').click();
    await page.getByText(/Fixture alert/).first().waitFor();
    assert.equal(b.app.history.sessions.length,2);
    assert.equal(a.app.history.sessions.length,1);
    assert.ok(alert.read_at_ms);
    b.device.online=false;
    await inbox();
    await ready('[data-open-notice]');
    assert.equal(await $('[data-open-notice]').isDisabled(),true);
    await $('[data-action=ignore]').click();
    await page.getByText(/Ignored this occurrence/).first().waitFor();
    assert.equal(await $('[data-action=ignore]').count(),0);
    assert.equal(alert.ignored,true);
    console.log('PASS snooze, ignore, compact 320/360 layout');
    assert.deepEqual(errors,[]);
    console.log('PASS current executor routing, exact thread reuse, no text fork, unavailable target disabled');
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});

// Run against disposable Go binaries built by scripts/build-agrippa-go.py.
// AGRIPPA_TEST_MODEL_CENTRAL and AGRIPPA_TEST_MODEL_DEVICE point to those binaries.
// The optional AGRIPPA_TEST_SWIFT_CLIENT reads temporary credentials over stdin.
async function localPortal(){
  const {once}=require('node:events');
  const {spawn}=require('node:child_process');
  const {fixture}=require('./portal-fixture.cjs');
  const {Device,environment}=require('../native/desktop/host/transport.cjs');
  const server=await fixture();
  const {origin}=server;
  const bridge=new Device(process.env.AGRIPPA_TEST_MODEL_DEVICE || 'target/debug/agrippa-device',async()=>{});
  let browser;
  try{
    assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
    browser=await chromium.launch({channel:'chrome',headless:true});
    const page=await browser.newPage({locale:'en-US'});
    page.setDefaultTimeout(10000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    const username='local_'+randomUUID().slice(0,8),password=randomUUID();
    const $=s=>page.locator(s);
    await page.goto(origin+'/#register');
    await $('#username').fill(username);
    await $('#password').fill(password);
    await $('#repeat').fill(password);
    await $('#credentials [type=submit]').click();
    await $('#logout').waitFor();
    let state;
    bridge.on('state',value=>{state=value;});
    const waitFor=async(test,what)=>{
      for(let i=0;i<300;i++){
        if(test())return;
        await new Promise(resolve=>setTimeout(resolve,50));
      }
      throw new Error('Timeout waiting for '+what);
    };
    bridge.start();
    const {device_id}=await bridge.command('login',{username,password,server:origin,device_name:'Studio'});
    await waitFor(()=>state?.status==='online','device');
    const {app,host}=computer(device_id);
    app.network={sync:(_account,operation,payload)=>bridge.command('sync',{operation,payload})};
    bridge.on('request',frame=>{
      const payload=host.receive(frame.request_id,frame.payload,request=>{
        actions.push({action:request.action,at:Date.now()});
        return app.companion.request(request);
      });
      bridge.command('companion_reply',{request_id:frame.request_id,payload}).catch(e=>errors.push(e.message));
    });
    await bridge.command('companion_mode',{public_key:host.publicKey});
    await waitFor(()=>state.devices.some(d=>d.id===device_id && d.chat_public_key===host.publicKey),'authenticated Companion');
    const issue=app.history.issues[issueID]={issueID,name:'Service monitor',created:Date.now(),summary:'Fixture alert',seq:1,status:'open'};
    await app.heartbeat.flush();
    assert.ok(issue.noticeID,'Missing Central notice receipt');
    console.log('PASS local signed publication and Go receipt');
    const swift=process.env.AGRIPPA_TEST_SWIFT_CLIENT;
    if(swift){
      const child=spawn(swift,[],{stdio:['pipe','inherit','inherit'],env:environment(),timeout:30000});
      child.stdin.end(JSON.stringify({origin,username,password,device_id,notice_id:issue.noticeID})+'\n');
      const [code]=await once(child,'exit');
      assert.equal(code,0,'Swift client diagnostic failed');
      assert.ok(issue.conversationID);
    }
    await $('#top a[href="#devices"]').click();
    await $('[data-device-settings]').first().click();
    await $('select[name=singleModel]').selectOption('local/user');
    await $('#remote-save').click();
    await waitFor(()=>app.data.preferences.singleModel==='local/user','applied model');
    await $('#settings-close').click();
    console.log('PASS web settings through Go to Electron Companion');
    if (!swift) {
      await $('[data-open-chat]').first().click();
      await page.getByText(/Heartbeat alert.*Studio/).waitFor();
      await $('#chat-heartbeat-open').click();
      await page.getByText(/Fixture alert/).first().waitFor();
      console.log('PASS opens the latest unread Heartbeat alert from the web conversation');
    }
    for(let i=0;i<2;i++){
      await $('#top a[href="#inbox"]').click();
      await $('[data-open-notice]').click();
      await page.getByText(/Fixture alert/).first().waitFor();
    }
    if(process.argv.includes('--latency')){
      const direct=[],notices=[];
      for(let i=0;i<31;i++){
        for(const incident of [false,true]){
          // Respect Central's normal budget of 48 encrypted requests per ten seconds.
          const recent=actions.at(-43);
          if(recent)await new Promise(resolve=>setTimeout(resolve,Math.max(0,recent.at+10100-Date.now())));
          await $('#top a[href="#inbox"]').click();
          await $('[data-open-notice]').waitFor();
          const button=incident?$('[data-open-notice]'):$('#top a[href="#chat"]');
          const start=performance.now();
          await button.click();
          await page.getByText(/Fixture alert/).first().waitFor();
          if(i>0)(incident?notices:direct).push(performance.now()-start);
        }
      }
      const p95=values=>values.sort((a,b)=>a-b)[28].toFixed(1);
      console.log('PASS loopback 30 alternating pairs p95 direct chat '+p95(direct)+'ms alerts '+p95(notices)+'ms');
    }
    assert.equal(app.history.sessions.length,2);
    assert.ok(issue.conversationID);
    assert.equal(actions.filter(x=>['send','continue','agent.send'].includes(x.action)).length,0);
    assert.deepEqual(errors,[]);
    console.log('PASS repeated alerts reused one local conversation without sending');

    // Two actual device identities, using a disposable account-wide test session.
    const second=new Device(process.env.AGRIPPA_TEST_MODEL_DEVICE || 'target/debug/agrippa-device',async()=>{});
    try{
      let online=false;
      second.on('state',value=>online=value.status==='online');
      second.start();
      const acquired=await second.command('login',{username,password,server:origin,device_name:'Studio'});
      await waitFor(()=>online,'second device');
      const sync=(station,operation,payload)=>station.command('sync',{operation,payload});
      const session_id=randomUUID();
      await sync(bridge,'session.create',{session_id,workspace_id:'fixture',executor:'agent',runtime_version:'1'});
      const {epoch}=await sync(bridge,'session.claim',{session_id,expected_revision:null});
      const binding={logical_session_id:session_id,epoch};
      const bound=await sync(bridge,'notice.publish',{issue_id:issueID,seq:2,status:'running',...binding});
      assert.equal(bound.notice_id,issue.noticeID);
      await assert.rejects(sync(second,'notice.bindings',binding));
      await sync(bridge,'session.release',{session_id,epoch});
      const latest=await sync(second,'session.claim',{session_id,expected_revision:null,expected_epoch:epoch});
      await assert.rejects(sync(bridge,'notice.bindings',binding));
      await assert.rejects(sync(bridge,'notice.publish',{issue_id:issueID,seq:3,status:'resolved',...binding}));
      const imported=await sync(second,'notice.bindings',{...binding,epoch:latest.epoch});
      assert.deepEqual(imported.notices.map(n=>[n.notice_id,n.issue_id,n.status]),[[issue.noticeID,issueID,'running']]);
      const route=await page.evaluate(async id=>(await fetch('/v1/notices/'+id)).json(),issue.noticeID);
      assert.equal(route.executor_device_id,acquired.device_id);
      assert.equal(route.origin_device_id,device_id);
      const restored=computer(acquired.device_id);
      const next=restored.app;
      const restoredRow=next.history.sessions[0];
      Object.assign(restoredRow,{syncIncoming:true,canonicalBinding:true,syncAccountID:next.account.account_id,logicalSessionID:session_id});
      next.ui.guardian={sessions:[{...latest,lease_active:true,logical_session_id:session_id}]};
      next.network={sync:(_account,operation,payload)=>sync(second,operation,payload)};
      await next.heartbeat.restoreBindings();
      const linked=next.history.issues[issueID];
      assert.equal(linked?.noticeID,issue.noticeID);
      assert.equal(linked.conversationID,restoredRow.id);
      const opened=next.heartbeat.open({issueID,noticeID:issue.noticeID,session:session_id},true);
      assert.equal(opened.thread?.id,restoredRow.id);
      assert.equal(next.history.sessions.length,1);
      console.log('PASS two Go devices, lease transfer, old owner fenced, restored fixture thread');
    } finally { await second.stop(); }
  } finally {
    await bridge.stop();
    await browser?.close();
    server.close();
  }
}
