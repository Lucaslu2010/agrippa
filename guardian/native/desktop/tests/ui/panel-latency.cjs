'use strict';

const {webContents}=require('electron');
const {writeFileSync,appendFileSync}=require('node:fs');
const {join}=require('node:path');
const assert=require('node:assert/strict');

exports.measure=async function measure({output,page,call,click,fill,ready,check,evaluate}) {
  const samples={}, path=join(output,'panels.csv');
  writeFileSync(path,'iteration,action,ms\n',{flag:'wx'});
  const clock=()=>performance.now();
  const paint=()=>evaluate('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true))))');
  for(let i=0;i<=30;i++){
    const stamp=(key,start)=>{
      const elapsed=Number((clock()-start).toFixed(1));
      if(i) (samples[key]??=[]).push(elapsed);
      appendFileSync(path,[i,key,elapsed].join(',')+'\n');
    };
    await fill('#prompt','');
    const web=clock();
    await call('openWebPreview');
    await ready('.web-bar');
    await paint();
    stamp('D6_panel',web);
    await check('document.querySelector(".browser-mount") && !bench().page.loading');
    const guest=webContents.getAllWebContents().find(w=>w!==page && w.getURL().startsWith('http://127.0.0.1:'));
    assert.ok(guest);
    const pos=await guest.executeJavaScript('(()=>{const b=document.getElementById("join"),r=b.getBoundingClientRect();return {x:Math.round(r.x+15),y:Math.round(r.y+15),title:b.textContent}})()');
    assert.equal(pos.title,'加入我们');
    stamp('D6_local_page',web);
    await call('annotatePage');
    await ready('.browser-picking');
    guest.focus();
    for (const type of ['mouseMove','mouseDown','mouseUp']) guest.sendInputEvent({type,x:pos.x,y:pos.y,button:'left',clickCount:1});
    await fill('#browser-comment','加宽按钮 '+i);
    const add=clock();
    await call('addBrowserNote');
    await check('document.querySelector("#prompt").value.includes("加入我们")');
    await paint();
    stamp('D6_note',add);
    await call('closePage');
    await check('!bench().page');
    await fill('#prompt','');
    const terminal=clock();
    await click('[data-call="switchBench"][data-args*="terminal"]');
    await ready('.terminal-bar');
    await paint();
    stamp('D5_tab',terminal);
    await check('document.querySelector(".xterm-rows")?.textContent.includes("$")');
    const token='CLUB_'+i;
    await evaluate('bench().shell.term.input('+JSON.stringify('echo '+token+'\r')+',true)');
    await check('(()=>{const t=bench().shell.term,b=t.buffer.active; for(let i=0;i<b.length;i++){if(b.getLine(i)?.translateToString(true)==="'+token+'"){t.selectLines(i,i);return true;}}})()');
    stamp('D5_input_echo',terminal);
    await call('quoteTerminal');
    const quote=clock();
    await call('addTerminalQuote');
    await check('document.querySelector("#prompt").value.includes("'+token+'")');
    await paint();
    stamp('D5_quote',quote);
    await call('closeTerminal');
    await call('confirmTerminalClose');
    await check('!bench().shell');
    await call('closeBench');
  }
  console.log('Electron',process.versions.electron,'30 warmed rounds after one separately recorded first launch. P95 ms');
  for(const [key,values] of Object.entries(samples)) console.log(key,values.sort((a,b)=>a-b)[28]);
};
