'use strict';
// Real loopback Central, Rust device peers and desktop vault files. Only the
// OS key-wrapping boundary and the provider catalog are simulated.
const assert=require('node:assert/strict');
const {randomUUID,randomBytes}=require('node:crypto');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {readFileSync,mkdtempSync,rmSync}=require('node:fs');
const {fixture}=require('./portal-fixture.cjs');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const hostDir=process.env.AGRIPPA_TEST_MODEL_HOST || resolve(__dirname,'../native/desktop/host');
const {environment}=require(join(hostDir,'transport.cjs'));
const {Desktop}=require(join(hostDir,'desktop.cjs'));
const {launchConfig}=require(join(hostDir,'providers.cjs'));
const {localModel,until}=require('../native/desktop/tests/local-model.cjs');

const synthetic=()=>randomBytes(32).toString('base64url');
const password=synthetic(),apiKey=synthetic(),setup=synthetic(),existing=synthetic();
const tokens={access_token:synthetic(),refresh_token:synthetic(),id_token:synthetic()};
const restricted=[password,apiKey,setup,existing,...Object.values(tokens)];
const root=mkdtempSync(join(tmpdir(),'agrippa-sync-models-'));
const user={username:'sync_'+randomBytes(6).toString('hex'),password};
const keys=new Map();
const keyring={
  isAsyncEncryptionAvailable:async()=>true,
  getSelectedStorageBackend:()=>'gnome_libsecret',
  async encryptStringAsync(result){const key=randomBytes(32); keys.set(key.toString('hex'),result);return key;},
  async decryptStringAsync(key){return {result:keys.get(key.toString('hex'))};}
};
function noSecrets(bytes) {
  for(const value of restricted) assert(!bytes.includes(value),'secret reached the UI or an unencrypted file');
}
const suffix=process.platform==='win32'?'.exe':'';
const device=process.env.AGRIPPA_TEST_MODEL_DEVICE || resolve('target/debug/agrippa-device'+suffix);
const server=process.env.AGRIPPA_TEST_MODEL_CENTRAL || resolve('target/debug/agrippa-central'+suffix);
const instances=[];
const python=process.env.AGRIPPA_TEST_MODEL_PYTHON, launchPath=process.env.AGRIPPA_TEST_MODEL_LAUNCH;
let service,model,expectedAdapter='openai_compatible',authorizedCalls=0,authorizationError;
async function start(label,login=true,secure=true) {
  const storage=secure?keyring:{isAsyncEncryptionAvailable:async()=>false};
  const leaks=[];
  const inspect=(...args)=>{try{noSecrets(JSON.stringify(args))}catch(e){leaks.push(e)}};
  const app=new Desktop({root:join(root,label),paths:{device,python,launch:launchPath},locale:'en',server:service.origin,storage,
    host:{publish:inspect,error:inspect},request:async()=>({data:[{id:'model-a'}]})});
  app.leaks=leaks;
  instances.push(app);
  await app.open();
  if(login){
    await app.action('connection.setMode',{mode:'connected'});
    await app.action('agrippa.login',{...user});
  }
  await until(()=>app.ui.agrippa.status==='online',label+' online',15000);
  return app;
}
async function run(){
  service=await fixture(device,server,environment);
  assert.equal(new URL(service.origin).hostname,'127.0.0.1');
  const registration=await fetch(service.origin+'/v1/auth/register',{method:'POST',
    headers:{Origin:service.origin,'Content-Type':'application/json'},body:JSON.stringify(user)});
  assert.equal(registration.status,200);
  const a=await start('sender'), b=await start('target'), c=await start('untouched');
  const bid=b.account.device_id;
  await until(()=>a.ui.agrippa.devices.filter(d=>d.online).length===3,'directory');
  await b.action('companion.setEnabled',{enabled:false});
  if(python && launchPath){
    model=await localModel(()=> 'Transferred key accepted by '+expectedAdapter,{
      authorize(header,url,messagesKey){
        if(url.split('?')[0]==='/v1/messages'){
          if(expectedAdapter!=='anthropic' || messagesKey!==setup || header){
            authorizationError='wrong Messages route or credential';
            return false;
          }
          authorizedCalls++;
          return true;
        }
        if(url!=='/v1/chat/completions')return header==='Bearer '+apiKey || messagesKey===setup;
        if(expectedAdapter!=='openai_compatible' || messagesKey || header!=='Bearer '+apiKey){
          authorizationError=!header?'missing header':header==='Bearer '+existing?'old provider key':
            header==='Bearer '+setup?'unselected key':header==='Bearer no-key-required'?'anonymous placeholder':
            header.startsWith('Bearer ')?'unexpected bearer':'wrong scheme';
          return false;
        }
        authorizedCalls++;
        return true;
      }
    });
  }
  const base={title:'Provider',endpoint:model?.endpoint || 'https://provider.example/v1',adapter:'openai_compatible'};
  await a.action('provider.create',{...base,apiKey});
  await a.action('provider.create',{title:'Claude',endpoint:model?.endpoint || 'https://api.anthropic.com/v1',adapter:'anthropic',apiKey:setup});
  await a.action('provider.create',{title:'Local',endpoint:'http://127.0.0.1:11434/v1',adapter:'openai_compatible'});
  await b.action('provider.create',{...base,apiKey:existing});
  const before=b.data.providers[0];
  await b.action('model.select',{single:true,model:before.id+'/model-a'});
  const defaults=JSON.stringify([b.data.preferences,b.data.modelHierarchy]);
  const codex={id:randomUUID(),kind:'subscription',title:'Codex',adapter:'openai_codex',paused:false,
    endpoint:'https://chatgpt.com/backend-api/codex',hasCredential:true,models:['fixture-model'],
    reasoningLevels:{'fixture-model':['low','high']},lastRefresh:'yesterday'};
  await a.vault.put(codex.id,{tokens,epoch:randomUUID()});
  a.data.providers.push(codex);
  a.commit();
  const ids=a.data.providers.map(p=>p.id);
  const sync=async(to,pw=password,provider_ids=ids)=>{
    const p={device_id:to,account_id:a.account.account_id,provider_ids,password:pw,operation_id:randomUUID()};
    await a.action('agrippa.syncModels',p);
    assert.equal(p.password,'');
    return a.ui.modelSync;
  };
  assert.equal((await sync(bid,synthetic())).code,'model_password');
  assert.equal(b.data.providers.length,1);
  assert.equal((await sync(a.account.device_id)).code,'model_offline');
  assert.equal((await sync(randomUUID())).code,'model_offline');
  console.log('PASS invalid password, self and nonexistent device rejected');
  const first=await sync(bid);
  assert.equal(first.status,'saved',first.code);
  assert.equal(first.added,4);
  assert.equal(c.data.providers.length,0);
  assert.equal(b.data.providers.length,5);
  assert.equal(b.data.providers[0],before);
  assert.equal(b.vault.get(before.id).apiKey,existing);
  assert.equal(JSON.stringify([b.data.preferences,b.data.modelHierarchy]),defaults);
  const imported=b.data.providers.slice(1);
  assert(imported.every(p=>!ids.includes(p.id)));
  assert.equal(b.vault.get(imported[0].id).apiKey,apiKey);
  assert.equal(b.vault.get(imported[1].id).apiKey,setup);
  assert.equal(b.vault.get(imported[2].id),null);
  assert.deepEqual(b.vault.get(imported[3].id).tokens,tokens);
  assert.notEqual(a.vault.get(codex.id).epoch,b.vault.get(imported[3].id).epoch);
  assert.equal(b.ui.companionEnabled,false);
  console.log('PASS OAuth, two API credentials and local endpoint delivered only to target, routing unchanged, chat sharing off');
  const second=await sync(bid);
  assert.equal(second.status,'saved',second.code);
  assert.equal(second.added,0);
  assert.equal(second.skipped,4);
  const long=synthetic()+'Z'.repeat(88000);
  restricted.push(long.slice(0,40));
  await a.action('provider.create',{...base,apiKey:long,title:'Multi-part'});
  const longID=a.data.providers.at(-1).id;
  const more=await sync(bid,password,[longID]);
  assert.equal(more.status,'saved',more.code);
  assert.equal(more.added,1);
  assert.equal(b.vault.get(b.data.providers.at(-1).id).apiKey,long);
  assert.equal(b.data.providers.length,6);
  console.log('PASS exact duplicate skipped and 88 KiB single selection transferred in encrypted parts');
  await b.close();
  const restored=await start('target',false);
  assert.equal(restored.account.device_id,bid);
  assert.equal(restored.data.providers.length,6);
  const prefs={...restored.data.preferences,singleModelMode:true,singleModel:imported[3].id+'/fixture-model'};
  const launch=launchConfig({...restored.data,preferences:prefs},restored.vault);
  assert.equal(JSON.parse(launch.secrets.GUARDIAN_HARNESS_CODEX_TOKENS).access_token,tokens.access_token);
  const locked=await start('locked',true,false);
  await until(()=>a.ui.agrippa.devices.some(d=>d.id===locked.account.device_id && d.online),'non-persistent target');
  assert.equal((await sync(locked.account.device_id)).code,'model_target_vault');
  assert.equal(locked.data.providers.length,0);
  if(model){
    // Exercise the normal model picker on the recipient. The original
    // default has a different key and cannot authenticate this request.
    model.seed(restored.home,python,launchPath);
    for(const [i,credential] of [apiKey,setup].entries()){
      if(i)await restored.action('session.new',{});
      expectedAdapter=imported[i].adapter;
      const route=imported[i].id+'/model-a';
      await restored.action('model.select',{single:true,model:route});
      const active=launchConfig(restored.data,restored.vault);
      assert(active.secrets[active.proposal.model.key_env]===credential,'wrong selected credential');
      const sessionID=restored.history.selectedSessionID;
      await restored.action('message.send',{sessionID,text:'Test the selected model'});
      await until(()=>{
        if(authorizationError)throw Error('Loopback model authentication failed: '+authorizationError);
        const message=restored.history.sessions.find(s=>s.id===sessionID)?.messages.at(-1);
        if(message?.completion==='interrupted')throw Error(expectedAdapter+' turn interrupted after '+authorizedCalls+' authenticated calls');
        return message?.text==='Transferred key accepted by '+expectedAdapter && message.completion==='complete';
      },'authenticated completion using the imported '+expectedAdapter+' key',90000);
      assert.equal(authorizedCalls,i+1);
      assert.equal(model.calls[i].model,'model-a');
      console.log('PASS recipient selected the imported '+expectedAdapter+' provider after restart and made an authenticated chat completion');
    }
  }
  await restored.close();
  await until(()=>!a.ui.agrippa.devices.some(d=>d.id===bid && d.online),'offline target');
  assert.equal((await sync(bid)).code,'model_offline');
  if(process.env.AGRIPPA_TEST_MODEL_PEER){
    // Bootstrap a disposable peer on the loopback server. Only synthetic
    // fixture data crosses this pipe. It never goes into argv or the logs.
    // Reuse the third peer's identity. A fresh login would make reverse
    // authorization exceed the real 12-per-minute source IP limit.
    assert.equal(c.data.providers.length,0);
    const account=c.vault.get('account');
    assert.equal(account.server,service.origin);
    const target=account.device_id;
    await c.close();
    await until(()=>!a.ui.agrippa.devices.some(d=>d.id===target && d.online),'bootstrap peer closed');
    const native=spawn(process.env.AGRIPPA_TEST_MODEL_PEER,[],{env:{...environment(),HOME:root,TMPDIR:root+'/'},
      stdio:['pipe','pipe','pipe']});
    const exited=once(native,'close');
    let output='';
    native.stdout.on('data',v=>{output+=v;});
    native.stderr.resume();
    native.stdin.on('error',()=>{});
    native.stdin.end(JSON.stringify({account,password,source:a.account.device_id,
      expected:[apiKey,setup,...Object.values(tokens),long.slice(0,40)]})+'\n');
    try{
      await until(()=>output.includes('READY') || native.exitCode!=null || native.signalCode,'native ready',45000);
      assert(output.includes('READY'),'Swift did not restore the test identity');
      await until(()=>a.ui.agrippa.devices.some(d=>d.id===target && d.online),'Swift registered');
      const result=await sync(target,password,[...ids,longID]);
      assert.equal(result.status,'saved',result.code);
      assert.equal(result.added,5);
      const [code,signal]=await exited;
      noSecrets(output);
      assert.equal(code,0,signal || 'Swift round trip failed');
      assert.match(output,/PASS Swift/);
      assert.equal(a.ui.modelsReceived.deviceID,target);
      assert.equal(a.ui.modelsReceived.skipped,5);
      assert.equal(a.data.providers.length,5);
      console.log('PASS Swift and Electron host interop in both directions, 88 KiB native IPC and encrypted vault reopen');
    }finally{
      if (native.exitCode==null && !native.signalCode) native.kill();
    }
  }
  for(const app of instances)assert.equal(app.leaks.length,0);
  for(const label of ['sender','target','untouched']){
    for(const file of ['credentials.bin','desktop.json'])noSecrets(readFileSync(join(root,label,file)));
  }
  console.log('PASS persisted through restart, usable by harness, non-persistent vault and offline target refused, no secrets on renderer or plaintext disk');
}
run().catch(error=>{console.error(error.stack);process.exitCode=1}).finally(async()=>{
  await Promise.allSettled(instances.map(app=>app.close()));
  model?.close();
  service?.close();
  rmSync(root,{recursive:true,force:true});
});
