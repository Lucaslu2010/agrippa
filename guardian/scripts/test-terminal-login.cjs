'use strict';
// Exercise the packaged bridge and session lifecycle against a disposable local Central.
const assert=require('node:assert/strict');
const {randomBytes}=require('node:crypto');
const {mkdtempSync,rmSync,readFileSync}=require('node:fs');
const {join,resolve}=require('node:path');
const {tmpdir}=require('node:os');
const {fixture}=require('./portal-fixture.cjs');
const {Desktop}=require('../native/desktop/host/desktop.cjs');
const {settings}=require('../native/desktop/tui/settings.cjs');
const {Keyring,fileKey}=require('../native/desktop/tui/keyring.cjs');
const {until}=require('../native/desktop/tests/local-model.cjs');

async function test(device,central){
  const service=await fixture(device,central);
  const root=mkdtempSync(join(tmpdir(),'terminal-session-'));
  const username='terminal_'+randomBytes(6).toString('hex'),password=randomBytes(32).toString('base64url');
  const responses=[username,password];
  const ctx={ui:{ask:async()=>{assert(responses.length,'unexpected credential prompt');return responses.shift();},status(){}}};
  const host={publish:(s,u)=>Object.assign(ctx,{s,connection:u}),error:e=>console.error(e.message)};
  let app;
  async function start(){
    const storage=new Keyring(root,process.platform==='win32'?undefined:create=>fileKey(join(root,'keys'),'test',create));
    app=new Desktop({root,host,storage,paths:{device},locale:'en',server:service.origin});
    await app.open();
    return settings(Object.assign(ctx,{app,storage,act:(name,p)=>app.action(name,p)}));
  }
  try{
    assert.equal(new URL(service.origin).hostname,'127.0.0.1');
    const result=await fetch(service.origin+'/v1/auth/register',{method:'POST',
      headers:{Origin:service.origin,'Content-Type':'application/json'},body:JSON.stringify({username,password})});
    assert.equal(result.status,200);
    const first=await start();
    await first.login[1]();
    await until(()=>ctx.connection.agrippa.status==='online','first login');
    const original=app.account;
    const token=app.vault.get('account').token;
    assert(token);
    await app.close();
    for(const name of ['desktop.json','credentials.bin']){
      const bytes=readFileSync(join(root,name));
      assert(!bytes.includes(password)&&!bytes.includes(token));
    }
    const next=await start();
    await until(()=>ctx.connection.agrippa.status==='online','automatic login');
    assert.deepEqual(app.account,original);
    console.log('PASS restored the original account and device without prompts');
    await next.logout[1]();
    await app.close();
    await start();
    assert.equal(app.account,null);
    assert.equal(app.vault.get('account'),null);
    console.log('PASS signed out across restart');
  }finally{
    await app?.close();
    service.close();
    rmSync(root,{recursive:true,force:true});
  }
}
test(resolve(process.argv[2]),resolve(process.argv[3]||'target/debug/agrippa-central')).catch(e=>{console.error(e);process.exitCode=1;});
