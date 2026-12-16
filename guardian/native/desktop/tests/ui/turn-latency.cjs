'use strict';
const assert = require('node:assert/strict');
const {appendFileSync,writeFileSync}=require('node:fs');
const {join}=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');

exports.reply=(_,n)=>{
  switch(n%3){
    case 1: return {tool:'clarify',params:{question:'把报名按钮放在哪里？',choices:['底部','首屏']}};
    case 2: return {tool:'read_file',params:{path:'instructions.txt'}};
    default: return '会保留页脚的报名按钮。';
  }
};
exports.measure=async function measure({fixture,call,fill,evaluate,output,complete}){
  const {app,project,model,errors}=fixture;
  const results={}, path=join(output,'turns.csv');
  writeFileSync(path,'iteration,action,ms\n',{flag:'wx'});
  writeFileSync(join(project,'instructions.txt'),'活动在周五举行。\n');
  const publish=app.host.publish;
  let received;
  app.host.publish=(state,ui)=>{
    if(!received && state.pendingQuestions.length) received=performance.now();
    publish(state,ui);
  };
  async function until(test){
    const start=performance.now();
    while(!(await test())){
      assert.deepEqual(errors,[]);
      if(performance.now()-start>30000)throw Error('No result for '+String(test));
      await wait(5);
    }
  }
  const painted=selector=>evaluate(`new Promise((resolve,reject)=>{
    const start=performance.now();
    function check(){
      const node=document.querySelector(${JSON.stringify(selector)});
      if(node && !node.disabled && node.offsetHeight)requestAnimationFrame(()=>resolve(true));
      else if(performance.now()-start>30000)reject(new Error('Missing '+${JSON.stringify(selector)}));
      else requestAnimationFrame(check);
    }
    requestAnimationFrame(check);
  })`);
  for(let i=0;i<=30;i++){
    const record=(key,start)=>{
      assert.ok(start);
      const elapsed=Number((performance.now()-start).toFixed(1));
      if(i)(results[key]??=[]).push(elapsed);
      appendFileSync(path,[i,key,elapsed].join(',')+'\n');
    };
    const prompt='检查摄影社招新页 '+i;
    received=0;
    if(i===0){
      await fill('#prompt',prompt);
      await call('sendMain');
    } else {
      const editor=performance.now();
      await call('editPast');
      await painted('#revision-prompt');
      record('D2_edit',editor);
      await fill('#revision-prompt',prompt);
      const before=fixture.state.selectedSessionID;
      const version=performance.now();
      await call('commitRevision');
      await until(()=>fixture.state.selectedSessionID!==before);
      await painted('.revision-origin');
      record('D2_version',version);
    }
    await painted('.answer-choice');
    record('D1_card',received);
    await call('chooseAnswer');
    model.pause();
    const answer=performance.now();
    await call('submitQuestion');
    await until(()=>model.calls.length===3*i+2);
    assert.match(JSON.stringify(model.calls.at(-1).messages.at(-1)),/底部/);
    record('D1_answer_to_model',answer);
    await painted('[data-call="steerNow"]');
    const note='请保留时间 '+i;
    await fill('#prompt',note);
    const submit=performance.now();
    await call('steerNow');
    await painted('.steer-receipt');
    record('D3_submit',submit);
    const accept=performance.now();
    model.release();
    await until(()=>evaluate('document.querySelector(".steer-receipt")?.textContent.includes("本轮已接收")'));
    await painted('.steer-receipt');
    record('D3_accept',accept);
    await complete(3*(i+1));
    assert.equal(JSON.stringify(model.calls.at(-1).messages).split(note).length,2);
    assert.equal(await evaluate('document.querySelector("#prompt").value'),'');
    assert.equal(fixture.state.pendingQuestions.length,0);
  }
  console.log('30 warmed rounds with the real local runtime. P95 ms');
  for(const [key,values] of Object.entries(results))console.log(key,values.sort((a,b)=>a-b)[28]);
};
