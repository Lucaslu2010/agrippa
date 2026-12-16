'use strict';
const assert = require('node:assert/strict');
const {fixture}=require('./managed-workflow.cjs');
const {until}=require('./local-model.cjs');

async function verifyUpgrade(source) {
  assert.ok(source,'Pass the path to the previous runtime source tree');
  const test=await fixture((_,n)=>n===1?'已确认入口。':'沿用入口。',{source});
  try {
    const sessionID=test.state.selectedSessionID;
    const current=()=>test.state.sessions.find(s=>s.id===sessionID);
    const send=async text=>{
      const before = test.state.conversationIntents.length;
      await test.app.action('message.send',{sessionID,text});
      await until(()=>test.errors.length || (test.state.conversationIntents.length>before &&
        ['complete','failed','unknown'].includes(test.state.conversationIntents.at(-1).status)),'saved response',60000);
      assert.deepEqual(test.errors,[]);
      assert.equal(test.state.conversationIntents.at(-1).status,'complete');
    };
    await send('报名表放在北门。');
    const stored=current().canonicalBinding.storedSessionID;
    assert.ok(stored);
    await test.upgrade();
    await send('继续上次的设计。');
    assert.equal(current().canonicalBinding.storedSessionID,stored);
    assert.equal(test.model.calls.length,2);
    const messages=test.model.calls[1].messages;
    assert.ok(messages.some(m=>m.role==='user'&&m.content.includes('报名表放在北门')));
    assert.ok(messages.some(m=>m.role==='assistant'&&m.content.includes('已确认入口')));
    assert.equal(current().messages.at(-1).text,'沿用入口。');
    console.log('PASS earlier desktop history resumed with the same canonical conversation and model context');
  }finally{await test.close();}
}
verifyUpgrade(process.argv[2]).catch(e=>{console.error(e);process.exitCode=1;});
