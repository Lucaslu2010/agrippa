'use strict';
// Browser test using the production desktop shell. All account data is synthetic.
const assert = require('node:assert/strict');
const {chromium}=require('../../../../agrippa-runtime/node_modules/playwright-core');
const {mkdirSync}=require('node:fs');
const {resolve}=require('node:path');
const {pathToFileURL}=require('node:url');

const providers=[
  {id:'auth',adapter:'openai_codex',title:'ChatGPT',kind:'subscription',hasCredential:true,endpoint:'https://chatgpt.com/backend-api/codex'},
  {id:'api',adapter:'anthropic',title:'Claude',kind:'api',hasCredential:true,endpoint:'https://api.anthropic.com/v1'},
  {id:'local',adapter:'openai_compatible',title:'Ollama',kind:'api',endpoint:'http://127.0.0.1:11434/v1'},
].map(p=>({...p,models:['fixture'],paused:false}));
const state={sessions:[{id:'a',title:'周末计划',messages:[]}],selectedSessionID:'a',openSessionIDs:['a'],providers,
  preferences:{language:'Chinese',appearance:'light',singleModelMode:true,singleModel:'auth/fixture'},runtimeStatuses:{}};
const devices=[
  {id:'a',name:'工作电脑',platform:'macOS',online:true},
  {id:'b-58ae31cb',name:'Studio',platform:'Linux',online:true},
  {id:'c-824ea64b',name:'笔记本',platform:'Windows',online:false}
];
const link={mode:'connected',runtimeOwner:'account-1',credentialVault:{status:'ready'},transition:{pending:false},
  agrippa:{status:'online',account:{id:'1',username:'test'},devices,device_id:'a',selected_device_id:devices[2].id}};
const out=resolve('build/sync-models');
mkdirSync(out,{recursive:true});
async function run(){
  const browser=await chromium.launch({headless:true,
    ...(process.env.AGRIPPA_SINGLE_PROCESS==='1'?{args:['--single-process','--no-zygote']}:{}),
    ...(process.env.AGRIPPA_CHROMIUM?
    {executablePath:process.env.AGRIPPA_CHROMIUM}:{channel:'chrome'})});
  try {
    const page=await browser.newPage({viewport:{width:1220,height:840},reducedMotion:'reduce'});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.setDefaultTimeout(5000);
    await page.addInitScript(()=>{
      window.actions=[];
      window.agrippaDesktop={subscribe(){},postMessage:({action,payload})=>{
        if(action==='agrippa.syncModels'){
          const {password,...other}=payload;
          window.actions.push({action,correct:password==='synthetic-password',...other});
        }
      }};
    });
    await page.goto(pathToFileURL(resolve(__dirname,'../../GuardianUI.html')).href);
    const publish=(conn=link)=>page.evaluate(([s,c])=>window.guardian.receive(s,c),[state,conn]);
    await publish();
    await page.evaluate(()=>openView('settings','connection'));
    const rows=page.locator('.device-row'),buttons=page.locator('[data-call=openModelSync]');
    assert.equal(await buttons.count(),2);
    assert(await buttons.nth(1).isDisabled());
    assert.equal(await rows.first().locator('[data-call=openModelSync]').count(),0);
    await buttons.first().scrollIntoViewIfNeeded();
    await page.screenshot({path:resolve(out,'devices.png')});
    await buttons.first().click();
    const pw=page.locator('#model-sync-password'), ok=page.locator('[form=model-sync-form]');
    assert.equal(await page.evaluate(()=>document.activeElement?.id),'model-sync-password');
    assert.match(await page.locator('#dialog-title').textContent(),/Studio/);
    assert.equal(await page.locator('.sync-source :checked').count(),3);
    await page.screenshot({path:resolve(out,'confirm.png')});
    await pw.fill('synthetic-password');
    await publish();
    assert.equal(await pw.inputValue(),'synthetic-password');
    await page.locator('#sync-source-2').uncheck();
    assert.equal(await pw.inputValue(),'synthetic-password');
    await pw.press('Enter');
    const first=await page.evaluate(()=>window.actions.at(-1));
    assert(first.correct);
    assert.deepEqual(first.provider_ids,['auth','api']);
    assert.equal(first.device_id,devices[1].id);
    assert(!await page.evaluate(()=>document.documentElement.innerHTML.includes('synthetic-password')));
    const reply=(status,other={})=>({...link,modelSync:{operationID:first.operation_id,deviceID:first.device_id,status,...other}});
    await publish(reply('checking'));
    assert(await ok.isDisabled());
    await publish(reply('error',{code:'model_password'}));
    assert.equal(await pw.inputValue(),'');
    assert.match(await page.locator('#sync-error').textContent(),/密码/);
    await page.setViewportSize({width:420,height:620});
    await page.screenshot({path:resolve(out,'retry.png')});
    assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth && !!document.querySelector('.app-shell[inert]')));
    await pw.fill('synthetic-password');
    await ok.click();
    const second=await page.evaluate(()=>window.actions.at(-1));
    assert.notEqual(first.operation_id,second.operation_id);
    await publish(reply('sending',{operationID:second.operation_id}));
    assert.equal(await pw.count(),0);
    await publish(reply('saved',{operationID:second.operation_id,added:1,skipped:1}));
    assert.match(await rows.nth(1).textContent(),/新增 1/);
    await buttons.first().click();
    await pw.fill('synthetic-password');
    await page.keyboard.press('Escape');
    assert.equal(await pw.count(),0);
    await buttons.first().click();
    assert.equal(await pw.inputValue(),'');
    await pw.fill('synthetic-password');
    await publish({...link,agrippa:{...link.agrippa,devices:devices.map(d=>({...d,online:d.id==='a'}))}});
    assert.equal(await pw.count(),0);
    await publish();
    await buttons.first().click();
    assert.equal(await pw.inputValue(),'');
    await pw.fill('synthetic-password');
    await publish({...link,agrippa:{...link.agrippa,account:{id:'other'}}});
    assert.equal(await pw.count(),0);
    state.preferences={...state.preferences,language:'English',appearance:'dark'};
    await publish();
    assert.equal(await buttons.first().textContent(),'Sync models');
    await buttons.first().click();
    await page.screenshot({path:resolve(out,'compact-en.png')});
    await page.locator('#sync-source-0').uncheck();
    await page.locator('#sync-source-1').uncheck();
    await page.locator('#sync-source-2').uncheck();
    assert(await ok.isDisabled());
    assert.equal(await page.evaluate(()=>window.actions.length),2);
    assert.deepEqual(errors,[]);
    console.log('PASS production device list, targeting, password retry and clearing, selection, Escape, account change, feedback, narrow screen and Chinese/English');
  }finally{await browser.close()}
}
run().catch(e=>{console.error(e);process.exitCode=1});
