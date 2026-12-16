'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require('../../../../agrippa-runtime/node_modules/playwright-core');

const model = 'local/atlas';
const project = '/Users/sample/摄影社';
const parent = {
  id:'photo', title:'秋季招新页', workspacePath:project, pinned:true, transcriptRevision:'r1',canonicalBinding:{storedSessionID:'s1'},
  messages:[
    {id:'m1',role:'user',text:'给校摄影社做一个秋季招新页。',canRevise:true,operationID:'start'},
    {id:'m2',role:'assistant',text:'首页已经搭好。打开 `index.html` 就可以预览。',completion:'complete',canonicalAnchor:{conversationID:'photo',operationID:'start'}},
    {id:'m3',role:'user',text:'加个报名按钮，使用「立即报名」。',canRevise:true,operationID:'op'},
  ],
};
const extra = {id:'class',title:'社团活动预算',messages:[]};
const job = {id:'op',kind:'submit',status:'running',purpose:'normal',conversationID:parent.id,canSteer:true};
const question = {id:'card',gatewaySessionID:'photo',answers:{},questions:[
  {qid:'q0',question:'报名按钮应该放在哪里？',choices:['首屏 (Recommended)','底部','两处'],multi_select:false},
]};
const progress = {phase:'tool',active:true,detail:'Using clarify',startedAt:new Date().toISOString(),
  steps:[{phase:'thinking'},{phase:'writing'},{phase:'tool',detail:'Using read_file'},{phase:'tool',detail:'Using clarify'}]};
const base = {sessions:[parent,extra],selectedSessionID:'photo',openSessionIDs:['photo'],sideTasks:[],
  providers:[{id:'local',kind:'api',title:'Local',models:['atlas']}],modelHierarchy:[model],preferences:{language:'Chinese',appearance:'light'},
  capabilities:{files:true,terminal:true,skills:true,memory:true},pendingApprovals:[],runtimeStatuses:{photo:progress},
  conversationIntents:[job],pendingQuestions:[question]};
const idle = {...base,conversationIntents:[],pendingQuestions:[],runtimeStatuses:{}};
const connection = {mode:'localOnly',runtimeOwner:'sample',transition:{pending:false}};
const media = path.resolve(process.env.AGRIPPA_REVIEW || 'build/desktop-next/media');

async function journey(suite) {
  fs.mkdirSync(media,{recursive:true});
  const browser = await chromium.launch({channel:'chrome',headless:true});
  const problems = [];
  try {
    const page = await browser.newPage({viewport:{width:1290,height:840},reducedMotion:'reduce'});
    page.setDefaultTimeout(4500);
    page.on('pageerror',e=>{problems.push(e.message);console.warn(e.message);});
    await page.addInitScript(()=>{
      window.events=[];
      window.webkit={messageHandlers:{guardian:{postMessage:item=>window.events.push(item)}}};
    });
    await page.goto(pathToFileURL(path.resolve(__dirname,'../../GuardianUI.html')).href);
    const publish = (state,link=connection)=>page.evaluate(([state,link])=>window.guardian.receive(state,link),[state,link]);
    const click = (call,index=0)=>page.locator('[data-call="'+call+'"]').nth(index).click();
    const capture = async name=>{
      await page.evaluate(()=>document.fonts.ready);
      const overflow = await page.evaluate(()=>Array.from(document.querySelectorAll('.thread,.chat,.composer,.answer-choice,.question-card,.confirm-card,.side,.workbench,.bench-bar,.pane-toolbar'))
        .filter(el=>el.clientWidth && el.scrollWidth>el.clientWidth+2).map(el=>el.className+':'+(el.scrollWidth-el.clientWidth)));
      if(overflow.length) problems.push([name,overflow]);
      await page.screenshot({path:path.join(media,name+'.png')});
    };
    const events = ()=>page.evaluate(()=>window.events);
    const resize = (width,height)=>page.setViewportSize({width,height});
    await suite({page,publish,click,capture,events,resize});
    assert.deepEqual(problems,[]);
    console.log('PASS',suite.name);
  } finally {await browser.close();}
}
async function questions({page,publish,click,capture,events,resize}) {
  await publish(base);
  const field=page.locator('#prompt');
  await capture('D1-question');
  await field.fill('保留这条未发送的草稿');
  await field.press('Enter');
  assert.deepEqual(await events(),[]);
  await click('chooseAnswer',1);
  await publish(base);
  await capture('D1-selected');
  await click('submitQuestion');
  await publish(base);
  assert.equal(await page.locator('[data-call="submitQuestion"]').isDisabled(),true);
  assert.deepEqual(await events(),[{action:'clarify.answer',payload:{id:'card',sessionID:'photo',answers:{q0:'底部'}}}]);
  await publish({...base,pendingQuestions:[],questionReceipts:{photo:{id:'card',status:'answered'}}});
  assert.equal(await field.inputValue(),'保留这条未发送的草稿');
  const todos=[{id:'a',content:'检查现有报名链接',status:'completed'}, {id:'b',content:'在页脚加入报名按钮',status:'in_progress'},
    {id:'c',content:'在窄屏检查显示效果',status:'pending'}];
  const writing={phase:'tool',detail:'write_file',subject:'index.html'};
  await publish({...base,pendingQuestions:[],plans:{photo:{phase:'executing',revision:3,todos}},
    questionReceipts:{photo:{id:'card',status:'answered'}},
    runtimeStatuses:{photo:{...progress,...writing,steps:[...progress.steps,writing]}}});
  assert.match(await page.locator('.step-title').textContent(),/index\.html/);
  assert.match(await page.locator('.answer-receipt').textContent(),/已回答 · 底部/);
  await capture('plan-collapsed');
  await page.locator('.turn-progress summary').click();
  assert.equal((await page.locator('.turn-progress').innerText()).split('在页脚加入报名按钮').length,2);
  await capture('plan-open');
  await click('focusPlanNote');
  assert.equal(await field.inputValue(),'保留这条未发送的草稿');
  assert.equal((await events()).length,1);
  await resize(418,700);
  const long = {...question, id:'batch',questions:[{...question.questions[0],multi_select:true,
    question:'哪些社团会参与这次活动？我会把它们列在报名表下方。',choices:['校摄影社 (Recommended)','天文协会','校报','戏剧社']},
    {qid:'q1',question:'什么时候截止？',choices:[]}]};
  const dark = {...base,pendingQuestions:[long],preferences:{...base.preferences,appearance:'dark'}};
  await publish(dark);
  await click('chooseAnswer',1);
  await click('chooseAnswer',2);
  const text=page.locator('.answer-text');
  await text.fill('还有校合唱团');
  await publish(dark);
  await capture('D1-mobile');
  await click('submitQuestion');
  const first=(await events()).at(-1);
  assert.deepEqual(JSON.parse(first.payload.answer),['天文协会','校报','还有校合唱团']);
  await publish({...dark,pendingQuestions:[{...long,answers:{q0:first.payload.answer}}]});
  await text.fill('下周二');
  await capture('D1-batch');
  await text.press('Enter');
  assert.equal((await events()).at(-1).payload.answer,'下周二');
}
module.exports={journey,questions,base,idle,parent,extra,question,job,progress,connection,media};
if(require.main===module)journey(questions).catch(e=>{console.error(e);process.exitCode=1;});
