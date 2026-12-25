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

    for (const mode of ['direct','queued','restart']) {
      const old = `Interrupted ${mode}`, next = `Follow-up ${mode}`;
      const count = model.calls.length;
      model.pause();
      await action('message.send',{sessionID,text:old});
      await until(()=>model.calls.length>count,'held request');
      const operationID = state().conversationIntents.at(-1).id, itemID=randomUUID();
      if (mode!=='direct') await action('message.queue',{sessionID,after:operationID,itemID,text:next});
      if (mode==='restart') {
        // Drop only the first cancel RPC to force an unconfirmed cancellation.
        const turns=app.turns, perform=turns.perform;
        turns.perform=async function(job,method,...args) {
          if(method==='cancel') { this.perform=perform; return; }
          return perform.call(this,job,method,...args);
        };
      }
      await action('conversation.cancel',{sessionID,operationID});
      if (mode==='restart') await action('runtime.restart',{operationID});
      await ready();
      assert.equal(state().conversationIntents.at(-1).status,'failed');
      assert.equal(model.calls.length,count+1);
      model.release();
      if(mode==='direct') await action('message.send',{sessionID,text:next});
      else await action('queue.resume',{sessionID,itemID});
      await ready();
      assert.deepEqual(errors,[]);
      assert.equal(model.calls.length,count+2);
      const messages=model.calls.at(-1).messages;
      assert.equal(messages.at(-1).content,next);
      assert.equal(messages.at(-2).role,'assistant');
      assert.match(messages.at(-2).content,/interrupted/i);
      assert.equal(messages.at(-3).content,old);
      assert.equal(current().messages.at(-3).completion,'interrupted');
    }
    console.log('PASS canceled instructions stay historical across direct sends, queued sends and runtime restart');
  } finally {
    model.release();
    await f.close();
  }
}
check().catch(error=>{console.error(error);process.exitCode=1;});
