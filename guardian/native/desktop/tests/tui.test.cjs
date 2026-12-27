'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {PassThrough}=require('node:stream');
const {setImmediate:tick}=require('node:timers/promises');
const {mkdtempSync,rmSync,readFileSync}=require('node:fs');
const {join}=require('node:path');
const {tmpdir}=require('node:os');
const {Screen,wrap}=require('../tui/screen.cjs');
const {Keyring}=require('../tui/runtime.cjs');
const {Desktop}=require('../host/desktop.cjs');
const {work}=require('../tui/work.cjs');

function terminal(t){
  const input=new PassThrough();
  const out=new PassThrough();
  let output='',raw=false;
  input.setRawMode=value=>{raw=value;};
  out.columns=60;out.rows=18;
  out.on('data',chunk=>{output+=chunk;});
  const ui=new Screen(input,out);
  ui.snapshot=()=>({version:'v1',messages:[['assistant','safe\x1b]52;bad\x07']],model:'model',folder:'folder'});
  ui.error=e=>e.message;
  ui.start();
  t.after(()=>{ui.stop();assert.equal(raw,false);});
  return {ui,input,output:()=>output};
}

test('composer handles split bracketed paste, emoji deletion, and terminal escape injection',async t=>{
  const {ui,input,output}=terminal(t);
  const sent=[];
  ui.submit=async line=>sent.push(line);
  input.write('\x1b[200~hello\r\n');
  input.write('/quit\x1b[201~');
  await tick();
  assert.deepEqual(sent,[]);
  assert.equal(ui.draft,'hello\n/quit');
  input.write('👩‍💻\x7f\r');
  await tick();
  assert.deepEqual(sent,['hello\n/quit']);
  assert(!output().includes('\x1b]52'));
  assert.deepEqual(wrap('A你好👩‍💻',4),['A你','好👩‍💻']);
});

test('Ctrl+G opens the latest Heartbeat notice without consuming the draft',async t=>{
  const {ui,input}=terminal(t);
  const sent=[];
  ui.submit=async line=>sent.push(line);
  ui.set('keep this draft');
  input.write('\x07');
  await tick();
  assert.deepEqual(sent,['/heartbeat watch latest']);
  assert.equal(ui.draft,'keep this draft');
});

test('keyboard picker filters long lists and preserves the original index and draft',async t=>{
  const {ui,input}=terminal(t);
  ui.set('finish this');
  const choice=ui.choose('Models',Array.from({length:13},(_,i)=>'Model '+i));
  input.write('12\r');
  assert.equal(await choice,12);
  assert.equal(ui.draft,'finish this');
});

test('a password stays out of rendered output and input history',async t=>{
  const {ui,input,output}=terminal(t);
  const password=ui.ask('Key','',true);
  input.write('test-only-secret');
  await tick();
  assert(!output().includes('test-only-secret'));
  input.write('\r');
  assert.equal(await password,'test-only-secret');
  assert.deepEqual(ui.history,[]);
  assert.equal(ui.draft,'');
});

test('approval uses the live desktop RPC, defaults to deny and restores a pending draft',async t=>{
  const root=mkdtempSync(join(tmpdir(),'terminal-'));
  const {ui,input,output}=terminal(t);
  const ctx={ui};
  const host={publish:s=>{ctx.s=s;}};
  const app=new Desktop({root,host,locale:'en',storage:new Keyring(),paths:{}});
  t.after(async()=>{await app.close();rmSync(root,{recursive:true,force:true});});
  await app.open();
  const replies=[];
  const profile=app.active;
  profile.engine={reply:(id,value)=>replies.push([id,value.choice]),stop:()=>{}};
  const sessionID=ctx.s.selectedSessionID;
  profile.turns.runtimeIDs.set('runtime',sessionID);
  profile.progress(sessionID,'thinking');
  ctx.app=app;
  ctx.act=(action,payload)=>app.action(action,payload);
  work(ctx);
  ui.set('unfinished');
  for(const [id,keys] of [['a','\r'],['b','\x1b[B\r']]){
    profile.approvePrompt({session_id:'runtime',rpcID:id,command:'echo example'});
    ui.idle();
    await tick();
    assert(output().includes('Allow once'));
    input.write(keys);
    await tick();
    assert.equal(ui.draft,'unfinished');
  }
  assert.deepEqual(replies,[['a','deny'],['b','once']]);
});

test('CLI vault reopens with the passphrase and a failed unlock cannot overwrite it',async t=>{
  const root=mkdtempSync(join(tmpdir(),'terminal-vault-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const storage=new Keyring(),host={publish(){},error(){}};
  const make=()=>new Desktop({root,storage,host,locale:'en',paths:{}});
  const first=make();
  storage.unlock('synthetic');
  await first.open();
  await first.vault.put('provider',{apiKey:'synthetic-secret'});
  await first.close();
  const encrypted=readFileSync(join(root,'credentials.bin'));
  assert(!encrypted.includes('synthetic-secret'));
  const next=make();
  storage.unlock('wrong');
  await next.open();
  assert.equal(next.vault.status,'authorization_required');
  await assert.rejects(next.vault.put('provider',null));
  assert.deepEqual(readFileSync(join(root,'credentials.bin')),encrypted);
  storage.unlock('synthetic');
  await next.action('credentialVault.authorize');
  assert.equal(next.vault.get('provider').apiKey,'synthetic-secret');
  await next.close();
});

const {fileKey}=require('../tui/keyring.cjs');
const {settings}=require('../tui/settings.cjs');

test('terminal sync sends policy, chat and folder choices and offers continuation only for idle replicas',async()=>{
  const actions=[];
  let choice,steps,labels;
  const guardian={policy:{mode:'off',devices:[]},eligible_devices:['laptop','server'],issues:[],sessions:[
    {title:'Busy',automatic:true,status:'remote',lease_active:true,active_turn:true},
    {title:'Idle',automatic:true,logical_session_id:'idle',status:'standby',lease_active:false,active_turn:false},
  ]};
  const ctx={
    row:{id:'chat',workspacePath:'/work',syncDevices:[]},
    connection:{guardian,agrippa:{device_id:'laptop',devices:[
      {id:'laptop',name:'Here',online:true},{id:'server',name:'Server',online:false},{id:'phone',name:'Phone',online:true}
    ]}},
    ui:{choose:async(title,items)=>{
      assert.equal(items.length,2);
      assert.match(items[1],/Server.*offline/);
      return steps.shift();
    }},
    menu:async(title,entries)=>{
      labels=entries.filter(Boolean).map(entry=>entry[0]);
      assert.ok(!labels.some(label=>label.includes('Busy')));
      const item=entries.find(entry=>entry&&entry[0]===choice);
      assert.ok(item,choice);
      return item[1]();
    },
    act:async(action,payload)=>actions.push([action,payload]),
  };
  const commands=settings(ctx);
  assert.equal(commands.enroll,undefined);
  const run=async(label,action,payload)=>{
    choice=label;steps=[1,0];
    await commands.sync[1]();
    assert.deepEqual(actions.splice(0),[['guardian.refresh',undefined],[action,payload]]);
  };
  await run('Full sync','guardian.policy',{mode:'all',devices:['server']});
  await run('Selective sync','guardian.policy',{mode:'selective',devices:[]});
  guardian.policy.mode='selective';
  await run('Devices for this chat','guardian.targets',{sessionID:'chat',devices:['server'],scope:'conversation'});
  ctx.row.syncDevices=['server'];ctx.row.syncOverride=true;
  await run('Save for this folder','guardian.targets',{sessionID:'chat',devices:['server'],scope:'folder'});
  ctx.row.syncFolder=true;
  await run('Devices for this chat','guardian.targets',{sessionID:'chat',devices:[],scope:'conversation'});
  await run('Use folder default','guardian.targets',{sessionID:'chat',devices:[],scope:'inherit'});
  await run('Continue here · Idle','guardian.takeover',{logical_session_id:'idle'});
});
const fs=require('node:fs');

test('one successful legacy unlock migrates credentials, missing keys cannot replace them',{skip:process.platform==='win32'},async t=>{
  const root=mkdtempSync(join(tmpdir(),'terminal-key-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const keyDir=join(root,'keys');
  const load=create=>fileKey(keyDir,'test',create);
  const make=storage=>new Desktop({root,storage,host:{publish(){},error(){}},locale:'en',paths:{}});
  const legacy=new Keyring();
  legacy.unlock('first');
  const old=make(legacy);
  await old.open();
  await old.vault.put('provider',{apiKey:'fixture-only'});
  await old.close();
  const encrypted=()=>readFileSync(join(root,'credentials.bin'));
  const original=encrypted();
  const storage=new Keyring(root,load);
  const app=make(storage);
  await app.open();
  assert.equal(app.vault.status,'authorization_required');
  assert.equal(storage.needsPassphrase,true);
  const passwords=['wrong','first'];
  const commands=settings({app,storage,connection:app.ui,ui:{ask:async()=>passwords.shift(),status(){}}});
  await assert.rejects(commands.unlock[1](),/locked/);
  assert.deepEqual(encrypted(),original);
  await commands.unlock[1]();
  assert.equal(app.vault.get('provider').apiKey,'fixture-only');
  await app.close();
  const migrated=encrypted();
  assert(!migrated.includes('fixture-only'));
  assert.notDeepEqual(migrated,original);
  const next=make(new Keyring(root,load));
  await next.open();
  assert.equal(next.vault.get('provider').apiKey,'fixture-only');
  await next.close();
  fs.unlinkSync(join(keyDir,'test'));
  const locked=make(new Keyring(root,load));
  await locked.open();
  assert.equal(locked.vault.status,'authorization_required');
  await assert.rejects(locked.vault.put('provider',null));
  assert.deepEqual(encrypted(),migrated);
  await locked.close();
});

test('direct login resumes a saved session after a restart until logout',{skip:process.platform==='win32'},async t=>{
  const root=mkdtempSync(join(tmpdir(),'terminal-login-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const device=join(root,'device');
  fs.writeFileSync(device,`#!/usr/bin/env node
    const send=value=>console.log(JSON.stringify(value));
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const {id,command,server,password,credentials}=JSON.parse(line);
      if(command==='login'||command==='resume'){
        if(command==='login' ? password!=='mock-password' : credentials.token!=='mock-token')process.exit(1);
        send({event:'credentials',credentials:credentials||{server,account_id:'a',device_id:'d',token:'mock-token'}});
        send({event:'state',account:{id:'a',username:'tester'},device_id:'d',status:'online'});
      }
      send({event:'result',id,ok:true});
    });`,{mode:0o700});
  const answers=['tester','mock-password'];
  async function launch(){
    const ctx={ui:{ask:()=>answers.shift(),status(){}}};
    const storage=new Keyring(root,create=>fileKey(join(root,'keys'),'fixture',create));
    const host={publish:(s,u)=>Object.assign(ctx,{s,connection:u}),error:e=>assert.fail(e.message)};
    const app=new Desktop({root,host,paths:{device},storage,locale:'en'});
    t.after(()=>app.close());
    await app.open();
    const commands=settings(Object.assign(ctx,{app,storage,act:(name,p)=>app.action(name,p)}));
    return {app,commands};
  }
  const first=await launch();
  await first.commands.appearance[1]('light');
  await first.commands.login[1]();
  assert.equal(first.app.account.account_id,'a');
  await first.app.close();
  for(const path of ['credentials.bin','desktop.json']){
    const data=readFileSync(join(root,path));
    assert(!data.includes('mock-password')&&!data.includes('mock-token'));
  }
  const second=await launch();
  assert.equal(second.app.account.account_id,'a');
  assert.equal(second.app.data.preferences.appearance,'light');
  await second.commands.logout[1]();
  await second.app.close();
  const third=await launch();
  assert.equal(third.app.account,null);
  assert.equal(third.app.vault.get('account'),null);
  await third.app.close();
});

test('fixed header, distinct transcript rows and selection bar survive resizing',async t=>{
  const {ui,input}=terminal(t);
  let progress='';
  ui.snapshot=()=>({messages:[['user','Hello'],['tool','read_file  ·  proof.txt','completed'],['assistant','你好']],
    progress,version:'v2',folder:'folder',model:'test',placeholder:'Write'});
  const plain=()=>ui.previous.map(line=>line.replace(/\x1b\[[\d;]*m/g,''));
  await tick();
  const before=plain();
  for(const text of ['╭─ YOU','✓ TOOL  read_file','◆ AGRIPPA','╭─ Message'])assert(before.some(line=>line.includes(text)));
  progress='Verifying';
  ui.draw();
  await tick();
  assert(plain()[2].includes(progress));
  assert.deepEqual(plain().slice(-4),before.slice(-4));
  ui.commands=['/tasks','/task','/takeover'].map(label=>({label,detail:'Choose an action'}));
  ui.set('/task');
  await tick();
  assert(plain().some(line=>line.includes('◆ /task ')));
  assert(ui.previous.some(line=>/48;5;.*◆ \/task .*\x1b\[0m/.test(line)));
  input.write('\x1b[B');
  await tick();
  assert(plain().some(line=>line.includes('◆ /tasks ')));
  for(const [columns,rows] of [[32,12],[10,6],[90,30]]){
    Object.assign(ui.out,{columns,rows});
    ui.out.emit('resize');
    await tick();
    assert.equal(plain().length,rows);
    for(const line of plain())assert.equal(wrap(line,columns-2).length,1);
  }
});

test('Windows DPAPI reopens a saved vault key under the same Windows user',{skip:process.platform!=='win32'},t=>{
  const root=mkdtempSync(join(tmpdir(),'terminal-win-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const saved=new Keyring(root).encryptStringAsync('fixture-key');
  assert(!saved.includes('fixture-key'));
  assert.equal(new Keyring(root).decryptStringAsync(saved).result,'fixture-key');
});
