'use strict';

const {app,webContents}=require('electron');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {createServer}=require('node:http');
const {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync,rmSync}=require('node:fs');
const {join,resolve}=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');
const os=require('node:os');
const hostname=os.hostname;
os.hostname=()=>'Studio';
process.env.SHELL='/bin/sh';
const {createDesktopWindow}=require('../host/window.cjs');
os.hostname=hostname;
const {fixture,tool}=require('./managed-workflow.cjs');
const turnTimings=process.argv.includes('--measure-turns') ? require('./ui/turn-latency.cjs') : null;
const root=mkdtempSync(join(os.tmpdir(),'agrippa-window-'));
app.setPath('userData',root);

function script(url) {
  const sample=readFileSync(join(__dirname,'ui/preview-project.html'),'utf8');
  const original=sample.replace('</nav>','</nav>\n<article><button id="early">立即报名</button></article>');
  const revised=sample.replace('立即报名','加入我们');
  const plan=(first,second)=>tool('todo_list',{todos:[
    {id:'location',content:'确定报名按钮的位置',status:first},
    {id:'write',content:'更新招新页面',status:second},
  ]});
  const output=(html)=>tool('write_file',{path:'index.html',content:html});
  const link='[打开预览]('+url+')';
  const steps=[
    plan('pending','pending'),
    tool('clarify',{question:'报名按钮放在哪里？',choices:['首屏','底部','两处']}),
    plan('completed','in_progress'),output(original),plan('completed','completed'),
    '首屏和底部各有一个按钮。你可以查看 `index.html` 或者'+link+'。',
    tool('read_file',{path:'index.html'}),output(revised),'只保留底部按钮，文字已改为「加入我们」。'+link,
  ];
  return {original,revised,steps};
}

async function walkthrough(win,fixture,content,record) {
  const {app:desktop,errors,model,project}=fixture;
  const path=join(project,'index.html');
  const page=win.webContents;
  const issues=[];
  page.on('console-message',event=>{if(event.level==='error')issues.push(event.message);});
  const evaluate=code=>page.executeJavaScript(code,true);
  async function check(code) {
    const start=Date.now();
    do {
      if (issues.length) throw Error(issues[0]);
      if (await evaluate('!!('+code+')')) return;
      await wait(50);
    } while(Date.now()-start<30000);
    throw Error('Timed out waiting for '+code+' • '+await evaluate('document.body.innerText.slice(-250)'));
  }
  const select=css=>'document.querySelector('+JSON.stringify(css)+')';
  const ready=css=>check(select(css));
  const action=name=>'[data-call="'+name+'"]';
  const pause=async(ms=900)=>{if(record)await wait(ms);};
  const click=async css=>{
    const el=select(css);
    await check(el+' && !'+el+'.disabled');
    await evaluate(el+'.scrollIntoView({block:"nearest"})');
    await pause(310);
    await evaluate(el+'.click()');
  };
  const call=name=>click(action(name));
  const fill=async (css,text)=>{
    await ready(css);
    await evaluate('(()=>{const f='+select(css)+';f.focus();f.value='+JSON.stringify(text)+';f.dispatchEvent(new InputEvent("input",{bubbles:true}));})()');
    await pause(920);
  };
  const capture=async name=>{
    await wait(160);
    record?.cue(name);
    const img=await page.capturePage(undefined,{stayAwake:true});
    writeFileSync(join(output,name+'.png'),img.toPNG());
    console.log(name);
    await pause(1150);
  };
  const complete=async n=>{
    await check('state.conversationIntents.at(-1)?.status==="complete" && !state.runtimeStatuses[active().id]?.active');
    assert.deepEqual(errors,[]);
    assert.equal(model.calls.length,n);
  };
  await desktop.action('preference.update',{language:'Chinese'});
  await desktop.action('session.rename',{id:fixture.state.selectedSessionID,title:'校摄影社 · 秋季招新'});
  await ready('#prompt');
  if(turnTimings)return turnTimings.measure({fixture,call,fill,evaluate,output,complete});
  if(record)await record.start(win);
  await fill('#prompt','给校摄影社做个招新页，加上「立即报名」按钮。');
  await call('sendMain');
  await ready('.question-card');
  record?.cue('question');
  await pause();
  await click(action('chooseAnswer')+'[data-args*=",2"]');
  await capture('walk-question');
  await call('submitQuestion');
  await check('document.querySelector(".turn-progress .step-title")?.textContent.includes("更新招新页面")');
  await click('.turn-progress summary');
  await capture('walk-auto');
  model.release();
  await ready(action('openProjectFile'));
  await complete(6);
  assert.match(JSON.stringify(model.calls[2].messages),/两处/);
  assert.equal(readFileSync(path,'utf8'),content.original);
  await call('openProjectFile');
  await ready('.file-line');
  await capture('walk-file');
  await call('turnChanges');
  await call('openChange');
  await ready('.diff-line.plus');
  await capture('walk-diff');
  await call('closeBench');
  await call('editPast');
  await fill('#revision-prompt','做摄影社的招新页。只在底部放一个「加入我们」按钮。');
  await capture('walk-edit');
  await call('commitRevision');
  await ready('.revision-origin');
  await complete(9);
  assert.match(JSON.stringify(model.calls[7].messages.at(-1)),/立即报名/);
  assert.doesNotMatch(model.calls[8].messages.at(-1).content,/"error":/,model.calls[8].messages.at(-1).content.slice(0,320));
  assert.equal(readFileSync(path,'utf8'),content.revised);
  await click('.versions summary');
  await capture('walk-versions');
  await click('.versions summary');
  if (process.argv.includes('--measure')) {
    await require('./ui/panel-latency.cjs').measure({output,page,call,click,fill,ready,check,evaluate});
    assert.deepEqual(errors,[]);
    assert.deepEqual(issues,[]);
    assert.equal(model.calls.length,9);
    return;
  }
  await call('openWebPreview');
  await check('document.querySelector(".browser-mount") && !bench().page.loading');
  const guest=webContents.getAllWebContents().find(w=>w!==page && w.getURL().startsWith('http://127.0.0.1:'));
  assert.ok(guest);
  const inspect=code=>guest.executeJavaScript(code,true);
  assert.deepEqual(await inspect('Array.from(document.querySelectorAll("button"),b=>b.textContent)'),['加入我们']);
  record?.cue('web-page');
  await pause(1350);
  await call('annotatePage');
  await ready('.browser-picking');
  const {x,y}=await inspect('(()=>{const r=document.getElementById("join").getBoundingClientRect();return {x:Math.round(r.x+15),y:Math.round(r.y+15)};})()');
  guest.focus();
  for(const type of ['mouseMove','mouseDown','mouseUp'])guest.sendInputEvent({type,x,y,button:'left',clickCount:1});
  await fill('#browser-comment','请让按钮再宽一点。');
  record?.cue('web-comment');
  await pause();
  await call('addBrowserNote');
  await check('document.querySelector("#prompt").value.includes("加入我们")');
  await pause();
  assert.equal(await inspect('document.querySelector("#join").textContent'),'加入我们');
  await call('closePage');

  await click('[data-call="switchBench"][data-args*="terminal"]');
  await check('document.querySelector(".xterm-rows")?.textContent.includes("$")');
  const command="grep -o '加入我们</button>' index.html";
  await evaluate('bench().shell.term.input('+JSON.stringify(command+'\r')+',true)');
  await check('(()=>{const t=bench().shell.term,b=t.buffer.active;for(let i=0;i<b.length;i++){if(b.getLine(i)?.translateToString(true)==="加入我们</button>"){t.selectLines(i,i);return true;}}})()');
  await call('quoteTerminal');
  await capture('walk-terminal');
  await call('addTerminalQuote');
  await check('document.querySelector("#prompt").value.includes("</button>")');
  const draft=await evaluate('document.querySelector("#prompt").value');
  assert.match(draft,/再宽一点/);
  await call('closeTerminal');
  await call('confirmTerminalClose');
  await call('closeBench');
  const rewind=async()=>{
    await call('rewindPast');
    await pause();
    await call('rewindFiles');
    await ready('.restore-row');
  };
  await rewind();
  await click('.restore-row summary');
  await capture('walk-preview');
  await call('commitRevision');
  await ready(action('undoFileRestore'));
  await capture('walk-restored');
  assert.equal(readFileSync(path,'utf8'),content.original);
  await call('undoFileRestore');
  await check('document.querySelector(".confirm-card h2")?.textContent.includes("已撤销")');
  await capture('walk-undone');
  await call('closeDialog');
  assert.equal(readFileSync(path,'utf8'),content.revised);
  await rewind();
  assert.equal(await evaluate(select(action('commitRevision'))+'.disabled'),false);
  await call('closeDialog');
  const manual=content.revised.replace('加入我们','社团报名');
  writeFileSync(path,manual);
  await rewind();
  assert.equal(await evaluate(select(action('commitRevision'))+'.disabled'),true);
  await capture('walk-conflict');
  assert.equal(readFileSync(path,'utf8'),manual);
  await call('closeDialog');
  assert.equal(await evaluate('document.querySelector("#prompt").value'),draft);
  assert.equal(model.calls.length,9);
  assert.deepEqual(errors,[]);
  assert.deepEqual(issues,[]);
  console.log('PASS one window, real project, automatic plan, selected answer, file, diff, edit, web annotation, PTY quote, drift guard, restore, undo and intact draft');
}

const output=resolve(process.env.AGRIPPA_REVIEW||'build/desktop-next/media');
async function main() {
  mkdirSync(output,{recursive:true});
  let f;
  const server=createServer((_req,res)=>{
    const file=f && join(f.project,'index.html');
    if(!file || !existsSync(file)) {res.writeHead(404);res.end();return;}
    res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
    res.end(readFileSync(file));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const content=script('http://127.0.0.1:'+server.address().port+'/');
  const record=process.argv.includes('--record') ? require('./ui/window-video.cjs').recorder(output) : null;
  try {
    f=await fixture(turnTimings?.reply || ((_,n)=>{
      if(n===4)f.model.pause();
      return content.steps[n-1]||'Unexpected turn';
    }),{createWindow:createDesktopWindow});
    await walkthrough(f.win,f,content,record);
  } finally {
    try {await record?.finish();} finally {
      server.close();
      server.closeAllConnections();
      f?.model.release();
      await f?.close();
      rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:120});
    }
  }
}
app.whenReady().then(main).then(()=>app.exit(0)).catch(e=>{console.error(e);app.exit(1);});
