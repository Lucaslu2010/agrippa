'use strict';
// Run from guardian/. Real Central accounts, a disposable desktop and a loopback-only provider.
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {randomBytes,randomUUID} = require('node:crypto');
const {copyFileSync,mkdtempSync,readFileSync,realpathSync,rmSync,symlinkSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join,resolve} = require('node:path');
const {runInThisContext} = require('node:vm');
const {fixture} = require('./portal-fixture.cjs');
const {Desktop} = require('../native/desktop/host/desktop.cjs');
const {localModel,until} = require('../native/desktop/tests/local-model.cjs');

const {marker,secret,issuer,database,seal,unseal,localServer,authenticated} = require('./model-sharing-fixture.cjs');
const {privateTest} = require('./model-sharing-private.cjs');
const loopback = url => assert.equal(new URL(url).hostname,'127.0.0.1');

async function request(url,{method='GET',body,token,origin,expected=200}={}) {
  loopback(url);
  const response = await fetch(url,{
    method,redirect:'error',signal:AbortSignal.timeout(20000),
    headers:{...(body && {'Content-Type':'application/json'}),...(origin && {Origin:origin}),
      ...(token && {Authorization:'Bearer '+token})},
    body:body && JSON.stringify(body)
  });
  assert.equal(response.status,expected,method+' '+new URL(url).pathname+' HTTP '+response.status);
  return response.status===204 ? null : response.json();
}

async function accounts(origin) {
  const register = async () => {
    const user={username:'share_'+randomBytes(8).toString('hex'),password:secret()};
    const result=await request(origin+'/v1/auth/register',{origin,method:'POST',body:user});
    assert.equal(result.token,undefined);
    return user;
  };
  const login = user=>request(origin+'/v1/auth/login',{method:'POST',body:user});
  const owner=await register(), other=await register();
  const first=await login(owner),second=await login(owner),outsider=await login(other);
  assert.ok(first.token && second.token && first.token!==second.token);
  assert.equal(first.account.id,second.account.id);
  assert.notEqual(first.account.id,outsider.account.id);
  console.log('PASS two independent Agrippa sessions and one unrelated account');
  return {owner,first,second,outsider};
}

async function serverTest(origin,root,{first,second,outsider}) {
  const duplicate=issuer(), copy=duplicate.exchange(duplicate.code);
  const collision=await Promise.allSettled([duplicate.refresh(copy.refresh_token),duplicate.refresh(copy.refresh_token)]);
  assert.deepEqual(collision.map(r=>r.status).sort(),['fulfilled','rejected']);
  assert.equal(collision.find(r=>r.status==='rejected').reason.message,'invalid_grant');
  console.log('PASS negative control: two independent users of the same rotating refresh token produce one invalid_grant');

  const apiKey=secret(), question=marker(), answer=marker(), oauth=issuer(), wrappingKey=randomBytes(32);
  const seen=new Set();
  const model=await localModel(()=>answer,{authorize(header){
    return header==='Bearer '+apiKey || (oauth.access && header==='Bearer '+oauth.access);
  }});
  loopback(model.endpoint);
  const scope=(owner,kind)=>JSON.stringify(['fixture-only',owner,kind,model.endpoint]);
  let db, gateway, clock=0;
  let interceptRefresh;
  const refresh=new Map();
  const put=(id,kind,credential)=>db.put(id,kind,seal(wrappingKey,scope(id,kind),credential));
  async function resolveCredential(id,kind) {
    const blob=db.get(id,kind);
    if (!blob) return;
    const credential=unseal(wrappingKey,scope(id,kind),blob);
    if (kind==='api') return credential.key;
    if (credential.expires>clock) return credential.access_token;
    // One process, one in-flight refresh per bound subscription. A production
    // deployment with multiple replicas would need cross-process coordination.
    if (!refresh.has(id)) {
      if (credential.refresh_token) seen.add('OAuth refresh token');
      const updating=oauth.refresh(credential.refresh_token).then(async next=>{
        if (interceptRefresh) await interceptRefresh();
        // Disconnecting while refresh is in flight must not revive a deleted binding.
        const current=db.get(id,kind);
        if (!current || !Buffer.from(current).equals(blob)) return;
        put(id,kind,{...next,expires:clock+1});
        return next.access_token;
      }).finally(()=>refresh.delete(id));
      refresh.set(id,updating);
    }
    return refresh.get(id);
  }
  async function start() {
    db=database(root);
    gateway=await localServer(async (req,body)=>{
      const id=await authenticated(origin,req.headers.authorization);
      if (!id) return [401,{}];
      const {kind}=body;
      if (!['api','oauth'].includes(kind) || req.method!=='POST') return [400,{}];
      if (req.url==='/bind') {
        if (kind==='api' && body.key!==apiKey) return [400,{}];
        put(id,kind,kind==='api' ? {key:body.key} : {...oauth.exchange(body.code),expires:clock+1});
        return [200,{bound:true}];
      }
      if (req.url==='/disconnect') {
        db.drop(id,kind);
        return [200,{bound:false}];
      }
      if (req.url!=='/chat' || body.text!==question) return [400,{}];
      const value=await resolveCredential(id,kind);
      if (!value) return [404,{}];
      // Probe the exact values the gateway needs at runtime. Retain only labels.
      if (value===apiKey) seen.add('API key');
      if (value===oauth.access) seen.add('OAuth access token');
      if (body.text===question) seen.add('prompt');
      const result=await request(model.endpoint+'/chat/completions',{token:value,method:'POST',
        body:{model:'fixture-small',messages:[{role:'user',content:body.text}]}});
      if (result.choices[0].message.content===answer) seen.add('reply');
      return [200,result];
    });
  }
  const post=(user,path,body,expected=200)=>request(gateway.url+path,{method:'POST',body,token:user?.token,expected});
  const ask=async (user,kind,expected=200)=>{
    const result=await post(user,'/chat',{kind,text:question,claimedOwner:first.account.id},expected);
    if (expected===200) assert(result.choices[0].message.content===answer);
    assert(!JSON.stringify(result).includes(apiKey) && !JSON.stringify(result).includes(oauth.access));
  };
  const owner=first.account.id;
  try {
    await start();
    await post(first,'/bind',{kind:'api',key:apiKey});
    await post(first,'/bind',{kind:'oauth',code:oauth.code});
    const stored=unseal(wrappingKey,scope(owner,'oauth'),db.get(owner,'oauth'));
    assert.throws(()=>unseal(randomBytes(32),scope(owner,'api'),db.get(owner,'api')));
    assert.throws(()=>unseal(wrappingKey,scope(outsider.account.id,'api'),db.get(owner,'api')));
    const tampered=Buffer.from(db.get(owner,'api'));
    tampered[15]^=1;
    assert.throws(()=>unseal(wrappingKey,scope(owner,'api'),tampered));
    await ask(first,'api');
    await ask(second,'api');
    await ask(second,'oauth');
    assert.equal(model.calls.length,3);
    await ask(null,'api',401);
    await ask(outsider,'api',404);
    await ask(outsider,'oauth',404);
    assert.equal(model.calls.length,3);
    console.log('PASS account gateway: both sessions use one binding, unauthenticated and unrelated sessions reach no model');

    clock++;
    await Promise.all(Array.from({length:8},(_,i)=>ask(i%2?first:second,'oauth')));
    assert.equal(model.calls.length,11);
    assert.deepEqual(oauth.count,{grants:1,refreshes:1,invalid:0});
    const rotated=unseal(wrappingKey,scope(owner,'oauth'),db.get(owner,'oauth'));
    assert(rotated.refresh_token!==stored.refresh_token);
    console.log('PASS one OAuth grant, eight overlapping requests across two sessions, one refresh, eight successes');
    db.check([apiKey,stored.access_token,stored.refresh_token,rotated.access_token,rotated.refresh_token,
      first.token,second.token,question,answer,oauth.code]);
    assert.deepEqual([...seen].sort(),['API key','OAuth access token','OAuth refresh token','prompt','reply']);
    console.log('PASS no markers in SQLite, modified ciphertext and wrong account/key rejected');
    console.log('OBSERVED gateway runtime can read API key, OAuth tokens, prompt and reply');
    gateway.close();
    db.close();
    await start();
    clock++;
    await ask(first,'oauth');
    await ask(second,'api');
    assert.deepEqual(oauth.count,{grants:1,refreshes:2,invalid:0});
    console.log('PASS reopened encrypted store, rotated credential survives and is usable without another grant');

    const before=model.calls.length;
    await post(first,'/disconnect',{kind:'api'});
    await ask(second,'api',404);
    await request(origin+'/v1/auth/logout',{token:second.token,method:'POST',expected:204});
    await ask(second,'oauth',401);
    await ask(first,'oauth');
    assert.equal(model.calls.length,before+1);
    console.log('PASS account unlink blocks both sessions, logout blocks only the signed-out session');
    clock++;
    const started=Promise.withResolvers(),proceed=Promise.withResolvers();
    interceptRefresh=()=>{ started.resolve();return proceed.promise; };
    const inFlight=ask(first,'oauth',404);
    try {
      await Promise.race([started.promise,inFlight.then(()=>{throw Error('Expected refresh to be in progress');})]);
      await post(first,'/disconnect',{kind:'oauth'});
    } finally { proceed.resolve(); }
    await inFlight;
    await ask(first,'oauth',404);
    assert.equal(db.get(owner,'oauth'),undefined);
    assert.equal(model.calls.length,before+1);
    console.log('PASS disconnect during refresh cannot resurrect the old grant or send another model request');
  } finally {
    gateway?.close();
    db?.close();
    model.close();
    wrappingKey.fill(0);
  }
}

function runtimePaths(root) {
  const win = process.platform==='win32';
  const venv=resolve('.venvs/agrippa-harness');
  const python=join(venv,win?'Scripts/python.exe':'bin/python');
  for (const file of ['launch.py','project-terminal.py']) copyFileSync(resolve('native/desktop',file),join(root,file));
  symlinkSync(resolve('agrippa-runtime'),join(root,'source'),win?'junction':'dir');
  symlinkSync(join(venv,win?'Lib/site-packages':'lib/python3.13/site-packages'),join(root,'packages'),win?'junction':'dir');
  return {python,launch:join(root,'launch.py'),device:resolve('target/debug/agrippa-device'+(win?'.exe':''))};
}

async function hostTest(origin,root,{owner,first,second,outsider}) {
  const paths=runtimePaths(root);
  const Companion=runInThisContext('(()=>{'+readFileSync('crates/agrippa-central/web/companion.js','utf8')+
    '\nreturn AgrippaCompanion;})()',{filename:'companion.js'});
  const apiKey=secret(), prompt=marker(), answer=marker();
  let authorized=0;
  const model=await localModel(()=>answer,{authorize(header,path) {
    const valid=header==='Bearer '+apiKey;
    if (valid && path==='/v1/chat/completions') authorized++;
    return valid;
  }});
  const failures=[];
  const desktop=new Desktop({root:join(root,'host'),server:origin,paths,locale:'en',
    storage:{isAsyncEncryptionAvailable:async()=>false},host:{publish(){},error:e=>failures.push(e.action)}});
  try {
    await desktop.open();
    await desktop.action('connection.setMode',{mode:'connected'});
    await desktop.action('agrippa.login',owner);
    await until(()=>desktop.ui.agrippa.status==='online','desktop login');
    model.seed(desktop.home,paths.python,paths.launch);
    await desktop.action('provider.create',{title:'Test only',adapter:'openai_compatible',endpoint:model.endpoint,apiKey});
    await desktop.action('model.select',{single:true,model:desktop.data.providers[0].id+'/fixture-small'});
    await until(()=>desktop.ui.companionActive,'encrypted text sharing');
    const devices=await request(origin+'/v1/devices',{token:first.token});
    const device=devices.devices.find(item=>item.id===desktop.account.device_id);
    assert.ok(device && Companion.available(device));
    let calls=0;
    const connect=token=>Companion.connect(device,async (path,method,body)=>{
      assert.equal(path,'/v1/companion');
      assert.deepEqual(Object.keys(body).sort(),['device_id','payload','request_id']);
      const response=await request(origin+path,{token,method,body});
      for (const message of [body,response]) {
        const bytes=Buffer.from(message.payload,'base64url');
        for (const text of [apiKey,prompt,answer]) {
          assert(!JSON.stringify(message).includes(text) && !bytes.includes(text),'plaintext in companion envelope');
        }
      }
      calls++;
      return response;
    });
    const a=await connect(first.token), b=await connect(second.token);
    const receipt=await a.call({action:'send',text:prompt,messageID:randomUUID()});
    await until(()=>!desktop.turns.busy(receipt.thread.id),'host reply',90000);
    const {messages}=await b.call({action:'read',session:receipt.thread.id});
    assert.equal(messages.length,2);
    assert(messages[0].text===prompt && messages[1].text===answer,'Host failed to return local provider response');
    assert.equal(authorized,1);
    assert.equal(calls,2);
    assert.deepEqual(failures,[]);
    const others=await request(origin+'/v1/devices',{token:outsider.token});
    assert(!others.devices.some(item=>item.id===device.id));
    const outside=await connect(outsider.token);
    await assert.rejects(outside.call({action:'list'}),/HTTP 404/);
    console.log('PASS actual companion route: A sends, B reads, one authenticated provider call, no plaintext markers on Central');
    await desktop.action('companion.setEnabled',{enabled:false});
    await until(()=>!desktop.ui.companionActive,'disable chat sharing');
    await assert.rejects(b.call({action:'list'}),/HTTP 404/);
    assert.equal(authorized,1);
    console.log('PASS host sharing disabled: no further access or upstream calls');
  } finally {
    const stopped=[desktop.engine?.child,desktop.network.device?.child]
      .filter(p=>p && p.exitCode==null && p.signalCode==null).map(p=>once(p,'exit'));
    await desktop.close();
    await Promise.all(stopped);
    model.close();
  }
}

async function main() {
  const root=realpathSync.native(mkdtempSync(join(tmpdir(),'agrippa-sharing-')));
  let service;
  try {
    service=await fixture();
    const users=await accounts(service.origin);
    await hostTest(service.origin,root,users);
    await privateTest(service.origin,root,users,request);
    await serverTest(service.origin,root,users);
  } finally {
    service?.close();
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:250});
  }
}

main().catch(error=>{ console.error(error.stack);process.exitCode=1; });
