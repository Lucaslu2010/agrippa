'use strict';

// Isolated native profile and real Python RPC; the provider only listens on loopback.
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {realpathSync,readFileSync,writeFileSync}=require('node:fs');
const {join}=require('node:path');
const {fixture,tool}=require('./managed-workflow.cjs');
const {until}=require('./local-model.cjs');

async function run() {
  const chat=[
    tool('work_note',{stage:'finding',text:'Health endpoint is down. Check status.txt before acting.'}),
    tool('read_file',{path:'status.txt'}),
    tool('work_note',{stage:'next',text:'Check status again and stop if the text has changed.'}),
    'Recorded the evidence.',
    tool('session_inspect',{view:'sessions',query:'Health endpoint'}),
    'Read the previous journal.',
  ];
  const f=await fixture(body=>body.stream?chat.shift():JSON.stringify({problem:true,summary:'Test evidence'}));
  try {
    const {app,model,errors}=f;
    const id=randomUUID(),workspace=realpathSync(f.project),source=join(workspace,'status.txt');
    const provider=f.state.providers[0].id;
    const watch={id,name:'Test',source,workspace,model:provider+'/fixture-large',effort:'low',
      prompt:'Detect downtime',enabled:'true',interval:'1h'};
    const check=async()=>{await app.action('heartbeat.run',{id});return app.history.watchStates[id];};
    writeFileSync(source,'service down');
    await app.action('heartbeat.replace',{watches:[watch]});
    const state=await check();
    assert.equal(state.status,'open',JSON.stringify({error:state.error,calls:model.calls.length,errors}));
    assert.equal(model.calls[0].model,'fixture-large');
    assert(!model.calls[0].tools);
    assert.equal((await check()).issueID,state.issueID);
    assert.equal(model.calls.length,1);
    console.log('PASS isolated monitor, pinned provider and unchanged suppression');
    await app.action('heartbeat.open',{issueID:state.issueID});
    const send=async text=>{
      const sessionID=f.state.selectedSessionID;
      await app.action('message.send',{sessionID,text});
      await until(()=>errors.length || (!f.state.runtimeStatuses[sessionID]?.active &&
        f.state.conversationIntents.some(j=>j.conversationID===sessionID && j.status==='complete')),
        'managed follow-up',60000);
      assert.deepEqual(errors,[]);
    };
    await send('Please diagnose and record this issue.');
    const calls=model.calls.filter(c=>c.stream);
    assert.equal(calls[0].model,'fixture-small');
    assert.match(JSON.stringify(calls[0].messages),/separate grant/);
    for(const name of ['work_note','session_inspect']) assert(calls[0].tools.some(t=>t.function.name===name),name);
    const notes=calls.at(-1).messages.filter(m=>m.role==='tool');
    assert.equal(JSON.parse(notes[0].content).version,1,notes[0].content.slice(0,150));
    assert.equal(JSON.parse(notes[2].content).version,2);
    const first=f.state.selectedSessionID;
    await app.action('session.new',{});
    await app.action('conversation.workspace',{sessionID:f.state.selectedSessionID});
    await send('Find prior notes.');
    const reply=model.calls.filter(c=>c.stream).at(-1).messages;
    assert(reply.some(m=>m.role==='system' && JSON.stringify(m.content).includes('Health endpoint')));
    const recalled=JSON.parse(reply.filter(m=>m.role==='tool').at(-1).content);
    assert(recalled.sessions.some(s=>s.work_id===first));
    console.log('PASS default-model notice conversation, first-fix prompt and fresh session recall');
    await app.action('preference.update',{autoMode:true});
    const fixed={...watch,id:randomUUID(),model:'',contains:'down'};
    await app.action('heartbeat.replace',{watches:[fixed]});
    await app.action('heartbeat.authorize',{id:fixed.id,rule:{id:randomUUID(),model:watch.model,effort:'low',
      prompt:'Replace an exact outage indication',notes:'Probe test',before:'down',after:'up',target:'status.txt',
      expires:new Date(Date.now()+300000).toISOString()}});
    await app.action('heartbeat.run',{id:fixed.id});
    const final=app.history.watchStates[fixed.id];
    assert.equal(final.status,'resolved',JSON.stringify({status:final.status,error:final.error,calls:model.calls.length}));
    assert.equal(readFileSync(source,'utf8'),'service up');
    assert.equal(model.calls.at(-1).model,'fixture-large');
    console.log('PASS real local model protocol, ticket, one-file repair and recheck');
  } finally { await f.close(); }
}
run().catch(error=>{console.error(error);process.exitCode=1;});
