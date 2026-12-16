'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {join}=require('node:path');
const {mkdtempSync,rmSync,realpathSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {setTimeout:delay}=require('node:timers/promises');
const {ProjectTerminals}=require('../host/terminal.cjs');

function setup(t) {
  const root=realpathSync(mkdtempSync(join(tmpdir(),'agrippa-term-')));
  const row={id:'chat',workspacePath:root};
  const app={history:{selectedSessionID:row.id,sessions:[row]},ui:{runtimeOwner:'local'},
    turns:{row:()=>row},canWork(){}};
  const paths={python:process.env.AGRIPPA_PYTHON || 'python3',launch:join(__dirname,'../launch.py')};
  const pool=new ProjectTerminals(app,paths,{...process.env,HOME:root,USERPROFILE:root,SHELL:'/bin/sh',AGRIPPA_TEST_HIDDEN:'privateValue'});
  const call=(op,id,params={})=>pool.request({op,id,sessionID:'chat',...params});
  t.after(async()=>{await pool.close();rmSync(root,{recursive:true,force:true});});
  async function collect(id,match) {
    let text='', packet;
    for(let i=0;i<200;i++) {
      packet=await call('poll',id);
      assert.equal(packet.error,undefined);
      text+=Buffer.from(packet.data,'base64').toString();
      if (match(text,packet)) return {text,packet};
      await delay(25);
    }
    assert.fail('Timeout waiting for terminal output '+JSON.stringify({text:text.slice(-250),exit:packet.exited,status:packet.exitCode}));
  }
  return {call,pool,app,row,root,collect};
}

test('only an explicitly selected project can open a local shell', async t=>{
  const {call,pool,row,root,app}=setup(t);
  app.history.selectedSessionID='other';
  assert.ok((await call('open')).error);
  app.history.selectedSessionID='chat';row.workspacePath='';
  assert.ok((await call('open')).error);
  row.workspacePath=root;
  const first=await call('open',null,{cwd:tmpdir()});
  assert.equal(first.directory,root);
  assert.ok(first.host && first.id);
  const second=await call('open');
  assert.notEqual(first.id,second.id);
  assert.ok((await call('write',first.id,{data:'a'.repeat(65537)})).error);
  assert.ok((await call('write','unrelated',{data:'\r'})).error);
  app.history.selectedSessionID='other';
  assert.ok((await call('write',first.id,{data:'x'})).error);
  app.history.selectedSessionID='chat';
  await call('close',first.id);
  assert.ok((await call('poll',first.id)).error);
  assert.equal((await call('poll',second.id)).error,undefined);
  app.ui.runtimeOwner='different';
  pool.prune();
  assert.ok((await call('poll',second.id)).error);
});

test('interactive input, geometry, interrupt, clean environment and shell exit', {skip:process.platform==='win32'},async t=>{
  const {call,root,collect}=setup(t);
  const {id}=await call('open');
  const write=data=>call('write',id,{data:data+'\r'});
  await call('resize',id,{rows:31,cols:94});
  await write("pwd; stty size; echo v=$AGRIPPA_TEST_HIDDEN; read name; printf 'hello-%s\\n' \"$name\"");
  await write('风景');
  const {text}=await collect(id,s=>s.includes('hello-风景'));
  assert.ok(text.includes(root) && text.includes('31 94') && !text.includes('privateValue'));
  await write('sleep 20');
  await delay(250);
  await call('interrupt',id);
  await write("printf 'ready-%s\\n' ok; exit 13");
  const final=await collect(id,(_,msg)=>msg.exited);
  assert.match(final.text,/ready-ok/);
  assert.equal(final.packet.exitCode,13);
  assert.ok((await call('write',id,{data:'again'})).error);
});

test('bounded stream keeps the tail and close ends a foreground child', {skip:process.platform==='win32'},async t=>{
  const {call,collect}=setup(t);
  const {id}=await call('open');
  await call('write',id,{data:"yes output | head -n 140000; printf 'finished-%s\\n' ok; sh -c 'echo PID=$$; exec sleep 60'\r"});
  await delay(1200);
  const first=await call('poll',id);
  assert.ok(first.dropped,JSON.stringify([first.exitCode,Buffer.from(first.data,'base64').toString().slice(-400)]));
  assert.ok(Buffer.from(first.data,'base64').length<=65536);
  const {text}=await collect(id,s=>s.match(/PID=\d+\s/));
  const pid=Number(text.match(/PID=(\d+)/)[1]);
  assert.match(text,/finished-ok/);
  await call('close',id);
  for(let i=0;i<40;i++) {
    try { process.kill(pid,0); } catch (err) { if(err.code==='ESRCH') return;throw err; }
    await delay(50);
  }
  assert.fail('The terminal left its child alive');
});
