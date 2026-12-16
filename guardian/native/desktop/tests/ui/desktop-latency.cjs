'use strict';
const {chromium}=require('../../../../agrippa-runtime/node_modules/playwright-core');
const {pathToFileURL}=require('node:url');
const {resolve,join}=require('node:path');
const {writeFileSync,mkdirSync}=require('node:fs');
const {base,connection}=require('./desktop-journeys.cjs');

async function samples({data,profile,version}) {
  const values={};
  const fresh=version==='current';
  const select=s=>document.querySelector(s);
  const frame=()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  async function time(name,fn,verify) {
    const start=performance.now();
    fn();
    await frame();
    values[name]=Number((performance.now()-start).toFixed(1));
    if (!verify()) throw Error('missing result for '+name);
  }
  const project=data.sessions[0];
  const show=(row,extra={})=>window.guardian.receive({...data,pendingQuestions:[],conversationIntents:[],
    runtimeStatuses:{},sessions:[row],selectedSessionID:row.id,openSessionIDs:[row.id],...extra},profile);
  const notes=n=>Array.from({length:n},(_,index)=>index%2===0?
    {id:'ask'+index,operationID:'op'+index,role:'user',text:'请更新摄影社页面 '+index,canRevise:true}:
    {id:'reply'+index,canonicalAnchor:{conversationID:'photo',operationID:'op'+(index-1)},
      role:'assistant',completion:'complete',text:'完成了第 '+index+' 步，已记录 **改动**。[预览说明](https://example.org/guide) 。'});
  const test={...project,messages:notes(4)},history=notes(20),long=notes(200);
  const live={conversationIntents:data.conversationIntents,runtimeStatuses:data.runtimeStatuses};
  show(test);
  await frame();
  await time('D1_tool',()=>show(test,live),()=>select(fresh?'.turn-progress':'.process-trace'));
  await time('D3_queue',()=>show({...test,followUps:{after:'op',items:[{id:'test',text:'写说明'}]}},live),
    ()=>select('.queued-text')?.textContent.includes('写说明'));
  show({...test,workspacePath:''});
  await time('D4_choose',()=>show(test),()=>select('#prompt') && !select('#prompt').disabled);
  const input=select('#prompt');
  await time('D5_type',()=>{
    input.focus();
    input.value='我要修改';
    input.dispatchEvent(new InputEvent('input',{bubbles:true,data:'改'}));
  },()=>input.value==='我要修改');
  const link=select('.md-link');
  let delegated=false;
  link.addEventListener('click',e=>{e.preventDefault();delegated=true;},{once:true});
  await time('D6_link',()=>link.click(),()=>delegated);
  await time('D7_ten_turns',()=>show({...test,messages:history}),()=>select('[data-index="19"]'));
  await time('D2_history',()=>show({...test,messages:long}),()=>select('[data-index="199"]'));
  const stream=long.slice(0,-1).concat({...long.at(-1),text:'继续更新下一个部分。'});
  await time('D2_refresh',()=>show({...test,messages:stream}),()=>select('[data-index="199"]').textContent.includes('继续更新'));
  if (!fresh) return values;
  const click=name=>select('[data-call="'+name+'"]').click();
  await time('D2_edit',()=>click('editPast'),()=>select('#revision-prompt')===document.activeElement);
  click('closeDialog');
  show(test,live);
  await time('D1_question',()=>show(test,{...live,pendingQuestions:data.pendingQuestions}),()=>select('.question-card'));
  click('chooseAnswer');
  await time('D1_answer_ui',()=>{click('submitQuestion');show(test,{...live,questionReceipts:{photo:{status:'answered'}}});},
    ()=>select('.answer-receipt'));
  show(test);
  await time('D3_quick',()=>click('showQuick'),()=>select('#quick-search')===document.activeElement);
  click('closeDialog');
  await time('D4_panel',()=>click('toggleBench'),()=>select('#project-search'));
  click('closeBench');
  await time('D7_rewind',()=>click('rewindPast'),()=>select('.recovery-panel'));
  click('closeDialog');
  return values;
}

async function measure() {
  const browser=await chromium.launch({channel:'chrome',headless:true});
  const builds={baseline:resolve(process.argv[2]),current:resolve(__dirname,'../..')};
  const out=resolve(process.argv[3]||'build/desktop-next');
  const rounds=Number(process.argv[4]||30);
  mkdirSync(out,{recursive:true});
  const raw=['build,iteration,action,ms'],byMetric={};
  try {
    const tabs={};
    for(const [version,folder] of Object.entries(builds)) {
      const page=await browser.newPage({viewport:{width:1290,height:840},reducedMotion:'reduce'});
      page.on('pageerror',error=>console.error('page',error));
      await page.addInitScript(()=>{
        window.webkit={messageHandlers:{guardian:{postMessage(){}},workspace:{postMessage:async r=>({conversation_id:r.sessionID,entries:[]})}}};
      });
      await page.goto(pathToFileURL(join(folder,'GuardianUI.html')).href);
      tabs[version]=page;
    }
    for(let round=0;round<=rounds;round++) {
      for(const version of Object.keys(tabs)) {
        const page=tabs[version];
        await page.bringToFront();
        const all=await page.evaluate(samples,{profile:connection,data:base,version});
        for(const [metric,value] of Object.entries(all)) {
          raw.push([version,round,metric,value].join(','));
          if(round) (byMetric[metric]??={})[version]=[...(byMetric[metric][version]||[]),value];
        }
        writeFileSync(join(out,'perf.csv'),raw.join('\n')+'\n');
      }
    }
    console.log('Chrome',browser.version(),'alternating warmed rounds',rounds,'P95 ms');
    for(const [key,row] of Object.entries(byMetric)) {
      const p95=xs=>xs?.sort((a,b)=>a-b)[Math.ceil(0.95*rounds)-1];
      const old=p95(row.baseline),current=p95(row.current);
      console.log(key,old||'-',current,old && current>old*1.2 && current>old+20?'REVIEW':'');
    }
  } finally {await browser.close();}
}
measure().catch(e=>{console.error(e);process.exitCode=1;});
