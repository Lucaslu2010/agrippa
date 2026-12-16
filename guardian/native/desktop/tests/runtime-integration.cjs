'use strict';

// Run with Node or with the packaged Electron executable in Node mode.
const {strict:assert} = require('node:assert');
const {join,resolve} = require('node:path');
const {tmpdir} = require('node:os');
const {randomUUID} = require('node:crypto');
const {mkdtempSync,rmSync} = require('node:fs');
const {once} = require('node:events');
const {localModel,until} = require('./local-model.cjs');
const [appRoot,python,launch,device,serverPath] = process.argv.slice(2).map(v=>resolve(v));
const {Desktop} = require(join(appRoot,'host/desktop.cjs'));

async function run() {
  const model = await localModel();
  const root = mkdtempSync(join(tmpdir(),'Agrippa 临时 '));
  const errors = [];
  let state,ui,app;
  const host = {publish:(s,u)=>{ state = s; ui = u; },error:e=>{ errors.push(e); console.error(e); }};
  const start = async () => {
    app = new Desktop({root,host,locale:'zh',paths:{python,launch,device},
      storage:{isAsyncEncryptionAvailable:async()=>false}});
    await app.open();
  };
  const stop = async () => {
    const process = app.engine?.child;
    const ended = process && process.exitCode === null && process.signalCode === null && once(process,'exit');
    await app.close();
    if (ended) await ended;
  };
  const act = (a,p) => app.action(a,p);
  const current = () => state.sessions.find(s=>s.id === state.selectedSessionID);
  const idle = () => until(()=> {
    if (errors.length) throw Error('Desktop reported an error');
    return !Object.values(state.runtimeStatuses).some(s=>s.active);
  },'assistant reply',330000);
  try {
    await start();
    model.seed(app.home,python,launch);
    assert.equal(ui.mode,'localOnly');
    await act('provider.create',{title:'Local',adapter:'openai_compatible',endpoint:model.endpoint});
    const p = state.providers[0];
    assert.deepEqual(p.models,['fixture-small','fixture-large']);
    await act('model.select',{single:true,model:p.id+'/fixture-small'});
    const route = p.id+'/fixture-small';
    await act('model.effort',{model:route,effort:'high'});
    assert.equal(state.preferences.modelEfforts[route],'high');
    console.log('PASS local launch and model discovery');
    const sessionID = state.selectedSessionID;
    model.pause();
    await act('message.send',{sessionID,text:'第一条消息'});
    const after = state.conversationIntents[0].id;
    await act('message.queue',{sessionID,after,itemID:randomUUID(),text:'第二条消息'});
    await until(()=>{ if (errors.length) throw Error('First turn failed'); return model.calls.length; },'request at loopback model',330000);
    assert.equal(current().followUps.items.length,1);
    assert.equal(current().title,'第一条消息');
    assert.equal(current().messages.filter(m=>m.timestampMs).length,1);
    model.release();
    await idle();
    assert.equal(model.calls.length,2);
    assert.deepEqual(model.calls.map(call=>call.reasoning_effort),['high','high']);
    const stamps = current().messages.map(m=>m.timestampMs);
    assert.equal(stamps.length,4);
    assert(stamps.every(ms=>Number.isSafeInteger(ms) && ms > 0));
    assert.equal(current().title,'第一条消息');
    await act('session.rename',{id:sessionID,title:'演示安排'});
    assert.equal(current().title,'演示安排');
    assert.match(JSON.stringify(model.calls[1].messages),/第一条消息/);
    assert.match(JSON.stringify(model.calls[1].messages),/第二条消息/);
    assert.equal(current().messages.at(-1).text,'Agrippa 验收 2 ✅');
    assert.equal(current().followUps.items.length,0);
    const first = current().messages[1];
    assert(first.canonicalAnchor);
    console.log('PASS authenticated runtime, two ordered local turns, canonical receipts and Unicode');
    await act('conversation.hatch',{operationID:randomUUID(),parentSessionID:sessionID,
      parentMessageID:first.id,expectedRevision:current().transcriptRevision,title:'冻结的分支'});
    const child = current();
    assert.notEqual(child.id,sessionID);
    assert.equal(child.fork.inheritedMessages.length,2);
    assert.deepEqual(child.fork.inheritedMessages.map(m=>m.timestampMs),stamps.slice(0,2));
    await act('message.send',{sessionID:child.id,text:'跟进'});
    await idle();
    assert.doesNotMatch(JSON.stringify(model.calls.at(-1).messages),/第二条消息/);
    await act('conversation.summary.generate',{sessionID:child.id});
    await idle();
    const summary = state.conversationIntents.at(-1);
    const parent = state.sessions.find(v=>v.id===sessionID);
    assert(summary.text);
    await act('conversation.summary.attach',{sessionID:child.id,parentID:sessionID,
      operationID:randomUUID(),summaryOperationID:summary.id,targetRevision:parent.transcriptRevision});
    await act('session.select',{id:sessionID});
    const omit = {memory:[],skills:[],summaries:[]};
    assert.equal(current().messages.at(-1).pendingSummaryID,summary.id);
    await act('message.send',{sessionID,text:'这轮暂不带入摘要',contextSelection:omit});
    await idle();
    assert(!JSON.stringify(model.calls.at(-1).messages).includes(summary.text));
    assert(!current().messages.at(-3).summaryTurnID);
    await act('message.send',{sessionID,text:'确认交接',contextSelection:{...omit,summaries:[summary.id]}});
    await idle();
    assert(JSON.stringify(model.calls.at(-1).messages).includes(summary.text));
    console.log('PASS branch at an earlier turn, frozen context, confirmed handoff');
    const tools = call=>(call.tools || []).map(t=>t.function?.name);
    const checkTask = () => {
      const call = model.calls.at(-1);
      assert.match(JSON.stringify(call.messages),/第二条消息/);
      assert.deepEqual(tools(call).filter(v=>['memory','session_search'].includes(v)),[],
        'Side tasks must only use their selected conversation');
    };
    await act('task.start',{sessionID,title:'子任务'});
    await idle();
    assert.equal(state.sideTasks[0].state,'completed');
    checkTask();
    const taskID = state.sideTasks[0].id;
    await stop();
    await start();
    assert.equal(current().title,'演示安排');
    assert.deepEqual(current().messages.slice(0,4).map(m=>m.timestampMs),stamps);
    assert.equal(state.preferences.modelEfforts[route],'high');
    await act('task.message',{id:taskID,text:'重启后继续子任务'});
    await idle();
    assert.equal(state.sideTasks[0].state,'completed');
    checkTask();
    assert.match(JSON.stringify(model.calls.at(-1).messages),/重启后继续子任务/);
    assert.equal(model.calls.at(-1).reasoning_effort,'high');
    console.log('PASS per-model effort, queued sends, automatic and edited titles and message times after restart');
    await act('task.end',{id:state.sideTasks[0].id});
    await idle();
    assert.equal(state.sideTasks[0].state,'merged');
    assert.match(current().messages.at(-1).text,/子任务/);
    const handoff = current().messages.at(-1);
    await act('message.send',{sessionID,text:'先不带支线',contextSelection:omit});
    await idle();
    assert(!model.calls.at(-1).messages.at(-1).content.includes(handoff.text));
    assert(!current().messages.at(-3).summaryTurnID);
    console.log('PASS side task, isolated tools before and after restart, summary');
    const before = model.calls.length;
    await stop();
    await start();
    assert.equal(current().id,sessionID);
    await act('message.send',{sessionID,text:'重启后继续',contextSelection:{...omit,summaries:[handoff.id]}});
    await idle();
    assert.equal(model.calls.length,before+1);
    assert.match(JSON.stringify(model.calls.at(-1).messages),/确认交接/);
    assert.match(JSON.stringify(model.calls.at(-1).messages),/子任务/);
    assert(model.calls.at(-1).messages.at(-1).content.includes(handoff.text));
    console.log('PASS restart resumes exactly once with saved conversation and selected summaries');
    const {thread} = app.companion.request({action:'continue',session:sessionID,revision:current().transcriptRevision,
      messageID:randomUUID(),text:'只聊文字'});
    assert(thread.chat);
    await idle();
    const answer = app.companion.request({action:'read',session:thread.id}).messages.at(-1);
    assert.equal(answer.state,'complete');
    assert.match(answer.text,/Agrippa 验收/);
    assert.equal(model.calls.at(-1).tools?.length || 0,0);
    console.log('PASS cross-device chat stays text-only');
    const defaults = tools(model.calls[0]);
    assert(defaults.includes('read_file') && defaults.includes('terminal'),JSON.stringify(defaults));
    await act('memory.add',{text:'Use the term redwood-487 in examples.'});
    await act('skill.save',{name:'Editorial guidelines',content:'Prefer the phrase silk-592 in reports.'});
    await act('session.new');
    await act('message.send',{sessionID:current().id,text:'Use the saved desktop preferences.'});
    await idle();
    const prompt = ()=>JSON.stringify(model.calls.at(-1).messages);
    assert(prompt().includes('redwood-487'),'memory missing from the current work turn');
    assert(prompt().includes('silk-592'),'enabled skill missing from the current work turn');
    assert.doesNotMatch(JSON.stringify(current().messages),/redwood-487|silk-592/);
    await act('skill.toggle',{id:state.skills[0].id});
    await act('memory.delete',{id:state.memories[0].id});
    await act('message.send',{sessionID:current().id,text:'The saved preferences have changed.'});
    await idle();
    assert(!/redwood-487|silk-592/.test(prompt()),'disabled desktop guidance was sent');
    console.log('PASS enabled profile guidance follows edits and stays outside chat history');
    const question = {question:'报名按钮放在哪里？',choices:['首屏','底部']};
    const callID = model.tool('clarify',{questions:[question]});
    const beforeQuestion = model.calls.length;
    const beforeMessages = current().messages.length;
    await act('message.send',{sessionID:current().id,text:'请先问我按钮的位置。'});
    const promptCard = await until(()=>{
      if (errors.length || model.calls.length > beforeQuestion + 1) throw Error('Question failed to reach the desktop');
      return state.pendingQuestions.find(card=>card.gatewaySessionID === current().id);
    },'clarification question',60000);
    assert.equal(promptCard.questions[0].question,question.question);
    await act('clarify.answer',{sessionID:current().id,id:promptCard.id,answers:{[promptCard.questions[0].qid]:'底部'}});
    await idle();
    assert.equal(model.calls.length,beforeQuestion + 2);
    const replies = model.calls.at(-1).messages.filter(m=>m.role === 'tool' && m.tool_call_id === callID);
    assert.equal(replies.length,1);
    const response = JSON.parse(replies[0].content);
    assert.deepEqual(response.responses.map(item=>item.user_response),['底部']);
    assert.notEqual(response.timed_out,true);
    assert.equal(current().messages.length,beforeMessages + 2);
    assert.equal(current().followUps.items.length,0);
    assert.equal(state.pendingQuestions.length,0);
    console.log('PASS clarification resumes the waiting model turn once without creating a follow-up');
    for (const name of ['files','terminal','skills','memory']) await act('capability.toggle',{name});
    await act('session.new');
    await act('message.send',{sessionID:current().id,text:'Which tools are available?'});
    await idle();
    const disabled = ['read_file','write_file','search_files','patch','terminal','process_manage',
      'execute_code','memory','skills_list','skill_view','skill_manage','session_search'];
    assert.deepEqual(tools(model.calls.at(-1)).filter(t=>disabled.includes(t)),[]);
    console.log('PASS capability switches change the actual tools seen by the model');
    assert.deepEqual(errors,[]);
  } catch(error) {
    console.error('Synthetic state',JSON.stringify({mode:ui?.mode,turns:state?.conversationIntents?.map(i=>[i.kind,i.status]),
      phases:Object.values(state?.runtimeStatuses || {}).map(s=>s.phase),requests:model.calls.map(v=>[v.model,v.messages.at(-1).role,String(v.messages.at(-1).content).slice(0,95),v.tools?.length])}));
    throw error;
  } finally {
    model.close();
    if (app) await stop();
    rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:500});
  }
}
run().catch(error=>{ console.error(error); process.exitCode=1; });
