'use strict';

const assert = require('node:assert/strict');
const {mkdtempSync,symlinkSync,mkdirSync,copyFileSync,readFileSync,existsSync,unlinkSync,rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join,resolve} = require('node:path');
const {Desktop} = require('../host/desktop.cjs');
const {localModel,until} = require('./local-model.cjs');

function tool(tool,params) {return {tool,params};}
function plan(status) {
  return tool('todo_list',{todos:[
    {id:'location',content:'确定报名位置',status},
    {id:'page',content:'更新招新页',status:status==='completed'?'completed':'pending'}
  ]});
}
const ask = tool('clarify',{questions:[
  {question:'报名按钮放在哪里？',choices:['首屏','底部']},
  {question:'使用哪些颜色？',choices:['绿','蓝','金'],multi_select:true}
]});
const script=[
  ask, plan('pending'),
  tool('write_file',{path:'before.txt',content:'must not exist'}),
  plan('in_progress'),tool('write_file',{path:'project.txt',content:'校摄影社\n'}),
  plan('completed'), '演示完成'
];

async function fixture(respond,{source=resolve('agrippa-runtime'),createWindow}={}) {
  const scratch=mkdtempSync(join(tmpdir(),'agrippa-turn-'));
  const project=join(scratch,'项目');
  mkdirSync(project);
  const dirs={HOME:process.env.HOME,TMPDIR:process.env.TMPDIR};
  const model=await localModel(respond);
  const python=resolve('.venvs/agrippa-harness/bin/python');
  const launch=join(scratch,'launch.py');
  copyFileSync(join(__dirname,'../launch.py'),launch);
  copyFileSync(join(__dirname,'../project-terminal.py'),join(scratch,'project-terminal.py'));
  const runtimeSource = join(scratch,'source');
  symlinkSync(source,runtimeSource,'dir');
  symlinkSync(resolve('.venvs/agrippa-harness/lib/python3.13/site-packages'),join(scratch,'packages'),'dir');
  process.env.HOME=scratch;
  process.env.TMPDIR=scratch;
  const seen=[],errors=[];
  let state;
  const host={publish:s=>{state=s;const p=s.plans?.[s.selectedSessionID]?.phase;if(p&&p!==seen.at(-1))seen.push(p);},
    workspace:async()=>project,error:e=>errors.push(e)};
  const options={root:join(scratch,'state'),host,locale:'zh',paths:{python,launch},
    storage:{isAsyncEncryptionAvailable:async()=>false}};
  let app,win;
  async function upgrade(){
    await app.restart();
    unlinkSync(runtimeSource);
    symlinkSync(resolve('agrippa-runtime'),runtimeSource,'dir');
  }
  async function close(){
    try{await app?.close();}finally{
      if(win && !win.isDestroyed())win.destroy();
      model.close();
      for(const [key,v] of Object.entries(dirs)) if(v==null)delete process.env[key];else process.env[key]=v;
      rmSync(scratch,{recursive:true,force:true});
    }
  }
  try{
    if(createWindow) {
      ({desktop:app,win}=await createWindow(options));
      const desktopHost=app.host;
      const publish=desktopHost.publish,error=desktopHost.error;
      desktopHost.workspace=host.workspace;
      desktopHost.publish=(s,ui)=>{host.publish(s);publish(s,ui);};
      desktopHost.error=e=>{host.error(e);error(e);};
      app.publish();
    } else {
      app=new Desktop(options);
      await app.open();
    }
    model.seed(app.home,python,launch);
    await app.action('provider.create',{title:'Local',adapter:'openai_compatible',endpoint:model.endpoint});
    await app.action('model.select',{single:true,model:state.providers[0].id+'/fixture-small'});
    await app.action('conversation.workspace',{sessionID:state.selectedSessionID});
    return {app,win,project,model,seen,errors,close,upgrade,get state(){return state;}};
  }catch(error){await close();throw error;}
}

async function run() {
  const f=await fixture((_,n)=>script[n-1] || 'unexpected');
  try {
    const {app,project,model,seen,errors}=f;
    const sessionID=f.state.selectedSessionID;
    const current=()=>f.state.sessions.find(row=>row.id===sessionID);
    await app.action('message.send',{sessionID,text:'请确认位置再制作招新网页。'});
    await until(()=>f.state.pendingQuestions?.length || errors.length || model.calls.length>1,'question card',75000);
    assert.deepEqual(errors,[]);
    assert.equal(model.calls.length,1,'model advanced without the answer');
    const [card]=f.state.pendingQuestions;
    assert.equal(card.gatewaySessionID,sessionID);
    assert.deepEqual(card.questions.map(q=>q.question),ask.params.questions.map(q=>q.question));
    const answers={q0:'底部',q1:'["绿","金"]'};
    await app.action('clarify.answer',{sessionID,id:card.id,answers});
    await until(()=>errors.length || (!f.state.runtimeStatuses[sessionID]?.active &&
      f.state.conversationIntents.at(-1)?.status === 'complete'),'finished automatic plan',75000);
    assert.deepEqual(errors,[]);
    const input=model.calls[1].messages.find(m=>m.role==='tool'&&m.tool_call_id==='tool_1');
    assert.deepEqual(JSON.parse(input.content).responses.map(x=>x.user_response),['底部',['绿','金']]);
    assert.equal(current().messages.filter(m=>m.role==='user').length,1);
    assert.equal(current().followUps.items.length,0);
    assert.equal(f.state.pendingQuestions.length,0);
    if (process.env.AGRIPPA_TEST_DIAGNOSTICS) {
      console.log('tools',model.calls[0].tools?.map(t=>t.function?.name).join(' '));
      console.log('planning prompt',model.calls[0].messages.some(m=>m.content?.includes?.('Choose planning mode yourself')));
      for(const call of model.calls.slice(1)) console.log('step',call.messages.filter(m=>m.role==='tool').at(-1)?.content?.slice(0,220));
    }
    assert.ok(model.calls[0].messages.some(m=>m.content?.includes?.('Choose planning mode yourself')));
    for(const name of ['clarify','todo_list']) assert.ok(model.calls[0].tools.some(t=>t.function.name===name),name);
    assert.deepEqual(seen,['planning','executing','finished']);
    assert.equal(existsSync(join(project,'before.txt')),false);
    assert.equal(readFileSync(join(project,'project.txt'),'utf8'),'校摄影社\n');
    assert.equal(f.state.pendingApprovals.length,0);
    assert.equal(current().messages.at(-1).text,'演示完成');
    assert.equal(model.calls.length,script.length);
    console.log('PASS in-turn questions, original answers, no extra user turn or queued prompt');
    console.log('PASS model-entered read-only planning, automatic execution, finished plan, no plan approval');
  } finally {await f.close();}
}
module.exports={fixture,tool,plan,ask};
if(require.main===module)run().catch(err=>{console.error(err);process.exitCode=1;});
