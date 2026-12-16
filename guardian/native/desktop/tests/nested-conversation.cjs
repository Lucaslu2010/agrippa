'use strict';
const {fixture,tool}=require('./managed-workflow.cjs');
const {until}=require('./local-model.cjs');
const assert=require('node:assert/strict');

async function run() {
  const f=await fixture((_,n)=>n===1 ? tool('start_nested_conversation',{title:'Nested topic'}) :
    n===2 ? 'The nested conversation is queued and will open after this reply.' : 'Child answer');
  try {
    const {app,model,errors}=f;
    const parentID=f.state.selectedSessionID;
    await app.action('message.send',{sessionID:parentID,text:'Start a nested conversation for me'});
    await until(()=>errors.length || f.state.sessions.length===2 ||
      f.state.conversationIntents.some(i=>i.kind==='submit' && ['complete','failed'].includes(i.status)),
      'nested conversation',75000);
    await until(()=>errors.length || f.state.sessions.length===2 ||
      (f.state.conversationIntents.length===1 && !f.state.runtimeStatuses[parentID]?.active),
      'nested receipt',75000);
    assert.deepEqual(errors,[]);
    const parent=f.state.sessions.find(row=>row.id===parentID);
    const child=f.state.sessions.find(row=>row.id!==parentID);
    assert.ok(model.calls[0].tools.some(t=>t.function.name==='start_nested_conversation'));
    const result=JSON.parse(model.calls[1].messages.find(m=>m.role==='tool').content);
    assert.equal(result.status,'queued');
    assert.equal(child.title,'Nested topic');
    assert.equal(child.fork.parentSessionID,parentID);
    assert.deepEqual(child.fork.inheritedMessages,parent.messages);
    assert.ok(child.canonicalBinding);
    assert.deepEqual(child.messages,[]);
    assert.equal(model.calls.length,2,'creating a child must not submit another prompt');
    const parentTurn=f.state.conversationIntents.find(i=>i.kind==='submit');
    const receipt=await app.engine.call('agrippa.conversation.operation',{operation_id:parentTurn.id});
    assert.equal(receipt.nested_conversation.operation_id,result.operation_id);
    app.turns.accept(parentTurn,receipt);
    assert.equal(f.state.sessions.length,2,'replayed completion must not duplicate child');
    await app.action('message.send',{sessionID:child.id,text:'Continue the nested topic'});
    await until(()=>errors.length || f.state.conversationIntents.every(i=>['complete','failed'].includes(i.status)),
      'child reply',75000);
    assert.deepEqual(errors,[]);
    const wire=JSON.stringify(model.calls.at(-1).messages);
    assert.ok(wire.includes('Start a nested conversation for me') && wire.includes('Continue the nested topic'));
    assert.equal(parent.messages.length,2,'child conversation must not mutate parent');
    console.log('PASS model-visible tool → durable queued request → canonical child → replay deduplication → child continuation');
  } catch (error) {
    console.error(JSON.stringify({errors:f.errors,calls:f.model.calls.map(c=>({tools:c.tools?.map(t=>t.function.name),messages:c.messages})),
      intents:f.state.conversationIntents,sessions:f.state.sessions},null,2));
    throw error;
  } finally {await f.close();}
}
run().catch(error=>{console.error(error);process.exitCode=1;});
