'use strict';
const {fixture}=require('./managed-workflow.cjs');
const {until}=require('./local-model.cjs');
const {randomUUID}=require('node:crypto');
const assert=require('node:assert/strict');

async function check() {
  const f = await fixture();
  const {model,app,errors}=f;
  const action = (name,p)=>app.action(name,p);
  const state = ()=>app.history;
  const current = ()=>state().sessions.find(r=>r.id === state().selectedSessionID);
  const ready = ()=>until(()=>errors.length || state().conversationIntents.every(i=>['complete','failed'].includes(i.status)),'completion',60000);
  try {
    const sessionID = current().id;
    for (const text of ['first A','second B','third C']) {
      await action('message.send',{sessionID,text});
      await ready();
      assert.deepEqual(errors,[]);
      assert.ok(current().messages.at(-2).canRevise);
    }
    const source = structuredClone(current());
    const update = async(mode,index,text) => {
      const op = {sessionID,mode,operationID:randomUUID(),text,expectedRevision:source.transcriptRevision,messageID:source.messages[index].id};
      await action('session.select',{id:sessionID});
      await Promise.all([action('conversation.revise',op),action('conversation.revise',op)]);
      await ready();
      assert.deepEqual(errors,[]);
    };
    await update('edit',2,'new B');
    assert.equal(model.calls.length,4);
    let wire=JSON.stringify(model.calls.at(-1).messages);
    assert(wire.includes('first A') && wire.includes('new B') && !wire.includes('second B') && !wire.includes('third C'));
    assert.deepEqual(state().sessions.find(s=>s.id===sessionID),source);
    await update('rewind',0);
    assert.equal(model.calls.length,4);
    assert.equal(current().fork.rewindDraft,'first A');
    await update('regenerate',0,'not used');
    assert.equal(model.calls.length,5);
    wire=JSON.stringify(model.calls.at(-1).messages);
    assert(wire.includes('first A') && !wire.includes('second B') && !wire.includes('third C') && !wire.includes('not used'));
    await update('resend',2,'not used');
    assert.equal(model.calls.length,6);
    assert.equal(current().id,sessionID);
    assert.equal(current().messages.length,8);
    assert.equal(current().messages[6].text,'second B');
    model.pause();
    await action('message.send',{sessionID,text:'busy'});
    await until(()=>model.calls.length===7,'held turn');
    const op = state().conversationIntents.at(-1);
    assert.ok(op.canSteer);
    await action('message.steer',{sessionID,operationID:op.id,itemID:randomUUID(),text:'late correction'});
    assert.equal(op.steers[0].status,'pending');
    const items = [randomUUID(),randomUUID()];
    for(const itemID of items) await action('message.queue',{sessionID,itemID,text:itemID,after:op.id});
    await action('queue.move',{sessionID,itemID:items[1],direction:-1});
    model.release();
    await ready();
    assert.equal(op.steers[0].status,'missed');
    assert.equal(model.calls.length,9);
    assert.equal(JSON.stringify(model.calls).includes('late correction'),false);
    assert.deepEqual(model.calls.slice(-2).map(call=>call.messages.at(-1).content),items.reverse());

    console.log('PASS original context, all four revision paths, double click, missed note and reordered queue');
    model.tool('read_file',{path:'example.txt'});
    model.pause();
    await action('message.send',{sessionID,text:'Check a possible file.'});
    await until(()=>model.calls.length===10,'wait for model');
    const active = state().conversationIntents.at(-1);
    await action('message.steer',{sessionID,operationID:active.id,itemID:randomUUID(),text:'Keep the footer.'});
    model.release();
    await ready();
    assert.deepEqual(errors,[]);
    assert.equal(active.steers[0].status,'accepted');
    assert.equal(model.calls.length,11);
    assert.equal(JSON.stringify(model.calls.at(-1).messages).split('Keep the footer.').length,2);
    console.log('PASS current-turn note received exactly once after tool result');
  } finally {
    model.release();
    await f.close();
  }
}
check().catch(error=>{console.error(error);process.exitCode=1;});
