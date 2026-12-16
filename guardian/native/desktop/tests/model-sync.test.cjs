'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');
const {launchConfig} = require('../host/providers.cjs');
const {ModelSync,packageModels,importModels} = require('../host/model-sync.cjs');

const provider = (id,extra={})=>({id,adapter:'openai_compatible',title:'Model',paused:false,
  endpoint:'https://models.example/v1',models:['fast'],hasCredential:true,...extra});
const oauth = {access_token:'synthetic-access',refresh_token:'synthetic-refresh'};
const sub = {adapter:'openai_codex',endpoint:'https://chatgpt.com/backend-api/codex'};
function fixture() {
  const calls=[],reads=[],writes=[],values=new Map([['one',{apiKey:'synthetic-one'}],['two',{tokens:oauth}]]);
  const device={async command(command,fields) {
    calls.push({command,fields});
    if (command==='model_sync_authorize') return {permit:'fixture-permit'};
    return {added:1,skipped:0};
  }};
  const app={
    network:{device},account:{account_id:'account',device_id:'source'},
    data:{mode:'connected',providers:[provider('one'),provider('two',sub)],preferences:{singleModel:'one/fast'}},
    ui:{transition:{pending:false},agrippa:{status:'online',devices:[{id:'target',online:true}]}},
    store:{save(data){ writes.push(data); }},
    vault:{status:'ready',get(id){reads.push(id);return values.get(id);},
      async addProviders(entries,commit){commit(); for(const [key,value] of entries)values.set(key,value);}},
    providers:{signins:new Map()},publish(){}
  };
  const sync=new ModelSync(app);
  const request=()=>({account_id:'account',device_id:'target',operation_id:randomUUID(),password:'test-password',provider_ids:['two']});
  return {app,sync,device,request,calls,reads,writes,values};
}

test('no credential lookup on rejection, expired identity, or stale authorization',async()=>{
  for(const change of ['wrong password','account','device','peer','transition','vault']) {
    const {app,device,sync,request,reads}=fixture();
    device.command=async command=>{
      assert.equal(command,'model_sync_authorize');
      if(change==='wrong password')throw Object.assign(new Error('private details'),{code:'model_password'});
      if(change==='account')app.account={account_id:'other',device_id:'x'};
      if(change==='device')app.network.device=null;
      if(change==='peer')app.ui.agrippa.devices[0].online=false;
      if(change==='transition')app.ui.transition.pending=true;
      if(change==='vault')app.providers.signins.set('two',{});
      return {permit:'fixture-permit'};
    };
    const p=request();
    await sync.send(device,p);
    assert.equal(p.password,'');
    assert.equal(app.ui.modelSync.status,'error');
    assert.deepEqual(reads,[]);
    assert(!JSON.stringify(app.ui).includes('private'));
  }
});

test('only selected, allowlisted fields are sent after approval',async()=>{
  const {app,sync,values,device,request,calls,reads}=fixture();
  values.set('two',{epoch:'old',tokens:{...oauth,account_secret:'private'},privateKey:'hidden'});
  const p=request();
  await sync.send(device,p);
  assert.equal(app.ui.modelSync.status,'saved');
  assert.deepEqual(reads,['two']);
  assert.deepEqual(calls.map(c=>c.command),['model_sync_authorize','model_sync_send']);
  const payload=calls[1].fields;
  assert.deepEqual(payload.package.providers[0],{...sub,title:'Model',paused:false,models:['fast'],tokens:oauth});
  assert.equal(payload.password,undefined);
  assert(!/fixture-permit|synthetic-access|test-password/.test(JSON.stringify(app.ui)));
  assert.throws(()=>packageModels(app,['account']),{code:'model_changed'});
});

test('same name with a different key adds a provider, existing metadata and model selection are preserved',async()=>{
  const {app,writes,values}=fixture();
  const name='🌏'.repeat(80);
  app.data.providers[0].title=name;
  const original=structuredClone(app.data);
  const incoming=packageModels(app,['one','two']);
  incoming.providers[0].apiKey='new-key';
  incoming.providers[1].tokens={...oauth,access_token:'rotated'};
  const result=await importModels(app,incoming,()=>true);
  assert.deepEqual(result,{added:1,skipped:1});
  assert.deepEqual(app.data.providers.slice(0,2),original.providers);
  assert.deepEqual(app.data.preferences,original.preferences);
  assert.equal(writes.length,1);
  const added=app.data.providers.at(-1);
  assert(added.title.length<=160 && added.title.isWellFormed() && added.title.endsWith(' (2)'));
  assert.deepEqual(values.get(added.id),{apiKey:'new-key'});
  assert(!JSON.stringify(writes).includes('new-key'));
  assert.deepEqual(await importModels(app,incoming,()=>true),{added:0,skipped:2});
  assert.equal(writes.length,1);
});

test('keyless imports are explicit and missing saved keys cannot become anonymous',async()=>{
  const {app}=fixture();
  const bundle={version:1,providers:[provider('x',{hasCredential:false}),
    provider('y',{endpoint:'http://localhost:11434/v1',hasCredential:false})]};
  await importModels(app,bundle,()=>true);
  app.data.preferences={singleModelMode:true,approvalReviewerHierarchy:[]};
  for (const [index,marker] of [[2,'agrippa_no_auth'],[3,'agrippa_local']]) {
    const added=app.data.providers[index];
    app.data.preferences.singleModel=added.id+'/fast';
    const {proposal,secrets}=launchConfig(app.data,app.vault);
    assert.equal(proposal.model[marker],true);
    assert.deepEqual(secrets,{});
    added.hasCredential=true;
    assert.throws(()=>launchConfig(app.data,app.vault),{code:'vault'});
  }
});

test('a new account or local edit during vault commit cancels the import',async()=>{
  for(const change of ['account','metadata']){
    const {app,device,sync,writes,calls}=fixture();
    const incoming=packageModels(app,['one']);
    incoming.providers[0].apiKey='different';
    app.vault.addProviders=async(_,commit)=>{
      if(change==='account')app.account=null;
      else app.data.providers.push(provider('another'));
      commit();
    };
    await sync.receive(device,{account_id:'account',device_id:'source',from:'target',receipt:'r',package:incoming});
    assert.equal(writes.length,0);
    assert.equal(calls[0].command,'model_sync_receipt');
    assert.notEqual(calls[0].fields.status,'saved');
    assert(!JSON.stringify(calls).includes('different'));
  }
});
