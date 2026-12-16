'use strict';

const {app,webContents}=require('electron');
const {createDesktopWindow}=require('../host/window.cjs');
const {strict:assert}=require('node:assert');
const {createServer}=require('node:http');
const {readFileSync,writeFileSync,mkdirSync,mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join,resolve}=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');
const root=mkdtempSync(join(tmpdir(),'agrippa-web-'));
const media=resolve(process.env.AGRIPPA_REVIEW||'build/desktop-next/media');
app.setPath('userData',root);
mkdirSync(media,{recursive:true});
const sample=readFileSync(join(__dirname,'ui/preview-project.html'),'utf8');
let revised=false;
const server=createServer((req,res)=>{
  res.setHeader('Content-Type','text/html; charset=utf-8');
  if (req.url.startsWith('/schedule')) res.end('<h1>活动日历</h1>');
  else res.end(revised?sample.replace('立即报名','候补报名'):sample);
});
function listen(port=0){return new Promise(resolve=>server.listen(port,'127.0.0.1',resolve));}
function offline(){return new Promise(resolve=>{server.close(resolve);server.closeAllConnections();});}
app.whenReady().then(async()=>{
  await listen();
  const port=server.address().port;
  const url='http://127.0.0.1:'+port;
  const paths={python:resolve('.venvs/agrippa-harness/bin/python'),launch:resolve('native/desktop/launch.py')};
  const {win,desktop}=await createDesktopWindow({root:join(root,'state'),paths,storage:{isAsyncEncryptionAvailable:async()=>false}});
  const page=win.webContents;
  const evaluate=code=>page.executeJavaScript(code,true);
  const problems=[];
  page.on('console-message',event=>{if (event.level==='error') problems.push(event.message);});
  const until=async (test,title)=>{
    for(let i=0;i<100;i++) {if(await test())return;await wait(55);}
    throw Error(title+' • '+problems.join(' / '));
  };
  const check=code=>until(()=>evaluate(code),code);
  const el=s=>'document.querySelector('+JSON.stringify(s)+')';
  const click=async name=>{
    const node=el('[data-call="'+name+'"]');
    await check(node+' && !'+node+'.disabled');
    await evaluate(node+'.click()');
  };
  const fill=async (selector,value)=>evaluate('(()=>{const f='+el(selector)+'; f.focus(); f.value='+JSON.stringify(value)+';f.dispatchEvent(new Event("input",{bubbles:true}));})()');
  const photo=async name=>{
    await wait(220);
    const shot=await page.capturePage(undefined,{stayAwake:true});
    for(const view of win.contentView.children) {
      if(!view.getVisible() || !view.webContents || view.webContents===page) continue;
      const guest=await view.webContents.capturePage(undefined,{stayAwake:true});
      assert.ok(!guest.isEmpty());
      writeFileSync(join(media,'D6-'+name+'-page.png'),guest.toPNG());
      const css=await evaluate('JSON.stringify(document.querySelector(".browser-mount").getBoundingClientRect())');
      const rect=JSON.parse(css);
      writeFileSync(join(media,'D6-'+name+'-placement.json'),JSON.stringify({rect,frame:win.getContentBounds()}));
      for (const key of ['x','y','width','height']) assert.ok(Math.abs(rect[key]-view.getBounds()[key])<=1,'aligned '+key);
    }
    writeFileSync(join(media,'D6-'+name+'.png'),shot.toPNG());
    assert(await evaluate('document.documentElement.scrollWidth<=innerWidth+1'));
  };
  try {
    desktop.data.preferences.language='Chinese';
    const row=desktop.history.sessions[0];
    row.title='秋季招新页';
    row.workspacePath=root;
    row.messages=[{role:'user',text:'给校摄影社做一个秋季招新页。'},
      {role:'assistant',text:'已加上报名按钮。[查看招新页]('+url+'/home?campaign=sample)',completion:'complete'}];
    desktop.publish();
    await check('!!document.querySelector("#prompt")');
    await fill('#prompt','保留我的草稿。');
    await click('openWebPreview');
    const previews=()=>webContents.getAllWebContents().filter(w=>w!==page);
    await until(()=>previews().some(w=>w.getURL().includes('/home') && !w.isLoading()),'open preview');
    const content=previews().find(w=>w.getURL().includes('/home'));
    const inspect=code=>content.executeJavaScript(code,true);
    assert.equal(await inspect('typeof window.agrippaDesktop + typeof require + typeof window.guardian'),'undefinedundefinedundefined');
    assert.notEqual(content.session,page.session);
    await check('!!document.querySelector(".browser-mount")');
    await until(()=>win.contentView.children.some(v=>v.webContents===content && v.getVisible()),'preview visible');
    await photo('preview');
    const shown=()=>win.contentView.children.find(v=>v.webContents===content)?.getVisible();
    await evaluate('document.querySelector(".session-sync summary").click()');
    await until(()=>shown()===false,'sync menu stays above the webpage');
    await evaluate('document.querySelector("#prompt").click()');
    await until(()=>shown()===true,'dismissing sync brings the page back');
    await click('openSessionMenu');
    await until(()=>shown()===false,'conversation menu');
    await evaluate('document.querySelector("#prompt").click()');
    await until(()=>shown()===true,'dismiss conversation menu');
    await click('showQuick');
    await until(()=>shown()===false,'quick actions');
    await click('closeDialog');
    await until(()=>shown()===true,'close quick actions');
    await inspect("document.getElementById('schedule').click()");
    await until(()=>content.getURL().includes('/schedule'),'follow');
    await click('browserBack');
    await until(()=>content.getURL().includes('/home') && !content.isLoading(),'back');
    await click('browserForward');
    await until(()=>content.getURL().includes('/schedule'),'forward');
    await click('browserBack');
    await until(()=>content.getURL().includes('/home') && !content.isLoading(),'back to sample');
    await click('browserNarrow');
    await until(()=>inspect('innerWidth<=390'),'narrow');
    await photo('mobile');
    await click('annotatePage');
    await check('!!document.querySelector(".browser-picking")');
    const {x,y}=await inspect('(()=>{const r=document.getElementById("join").getBoundingClientRect();return {x:Math.round(r.x+10),y:Math.round(r.y+12)};})()');
    function select() {
      content.focus();
      for(const type of ['mouseMove','mouseDown','mouseUp']) content.sendInputEvent({type,x,y,button:'left',clickCount:1});
    }
    select();
    await check('!!document.getElementById("browser-comment")');
    await fill('#browser-comment','窄一点。');
    await photo('note');
    await click('addBrowserNote');
    await check('document.getElementById("prompt").value.includes("窄一点。")');
    const draft=await evaluate('document.getElementById("prompt").value');
    assert.ok(draft.startsWith('保留我的草稿。') && draft.includes('立即报名') && !draft.includes('campaign='));
    assert.equal(row.messages.length,2);
    await photo('quoted');
    await click('annotatePage');
    await check('!!document.querySelector(".browser-picking")');
    select();
    await check('!!document.getElementById("browser-comment")');
    await fill('#browser-comment','只修改旧按钮');
    revised=true;
    await click('browserReload');
    await until(()=>inspect('document.querySelector("#join")?.innerText==="候补报名"'),'new sample');
    await click('addBrowserNote');
    await check('!!document.querySelector(".browser-stale")');
    assert.equal(await evaluate('document.getElementById("prompt").value'),draft);
    await photo('stale');
    await click('discardBrowserNote');
    await click('closeBench');
    await until(()=>win.contentView.children.find(v=>v.webContents===content)?.getVisible()===false,'preview hidden');
    await click('toggleBench');
    await offline();
    await click('browserReload');
    await check('!!document.querySelector(".browser-problem")');
    await photo('offline');
    await listen(port);
    await click('browserReload');
    await until(()=>!content.isLoading() && inspect('!!document.getElementById("join")'),'retry');
    await until(()=>win.contentView.children.some(v=>v.webContents===content && v.getVisible()),'retry visible');
    await photo('reconnected');
    await click('closePage');
    await until(()=>content.isDestroyed(),'close');
    assert.equal(await evaluate('document.getElementById("prompt").value'),draft);
    assert.deepEqual(problems,[]);
    console.log('PASS independent native browser, local navigation, annotation, stale record, offline retry and close');
  } catch(error) {
    await photo('failure');
    console.error((await evaluate('document.querySelector(".workbench")?.innerText || document.body.innerText')).slice(-350));
    throw error;
  } finally {
    if (server.listening) await offline();
    await desktop.close();win.destroy();
    rmSync(root,{recursive:true,force:true,maxRetries:6,retryDelay:100});
  }
}).then(()=>app.exit(0)).catch(error=>{console.error(error);app.exit(1);});
