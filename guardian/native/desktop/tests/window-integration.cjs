'use strict';

// This entry point is run by a separate Electron SDK, never shipped in the client.
const {app} = require('electron');
const {strict:assert} = require('node:assert');
const {tmpdir} = require('node:os');
const {mkdirSync,mkdtempSync,writeFileSync} = require('node:fs');
const {join,resolve} = require('node:path');
const {setTimeout:wait} = require('node:timers/promises');
const {localModel,until} = require('./local-model.cjs');
const [appRoot,python,launch,device,results,icon] = process.argv.slice(2).map(v=>resolve(v));
const {createDesktopWindow} = require(join(appRoot,'host/window.cjs'));
const root = mkdtempSync(join(tmpdir(),'agrippa-ui-'));
app.setPath('userData',root);
mkdirSync(results,{recursive:true});

app.whenReady().then(async ()=>{
  const model = await localModel();
  let instance;
  try {
    const settings = {root:join(root,'state'),paths:{python,launch,device},icon};
    if (process.platform === 'darwin') settings.storage = {isAsyncEncryptionAvailable:async()=>false};
    instance = await createDesktopWindow(settings);
    const {win,desktop} = instance;
    const page = win.webContents;
    page.on('console-message',event=>{ if (event.level === 'error') console.error(event.message); });
    model.seed(desktop.home,python,launch);
    const evaluate = expression=>page.executeJavaScript(expression,true);
    const check = async (expression,label,ms=12000)=>{
      const stop = Date.now()+ms;
      while (Date.now() < stop) {
        if (await evaluate(expression)) return;
        await wait(100);
      }
      throw Error('UI timeout: ' + label);
    };
    const element = selector=>'document.querySelector(' + JSON.stringify(selector) + ')';
    const click = async selector=>{
      const node = element(selector);
      await check(node + '?.getBoundingClientRect().width && !' + node + '.disabled',selector);
      await evaluate(node + '.click()');
    };
    const type = (selector,value)=>evaluate('(()=>{const node=' + element(selector) +
      '; node.focus();node.value=' + JSON.stringify(value) + ';node.dispatchEvent(new Event("input",{bubbles:true}));})()');
    const capture = async name=>{
      await wait(210);
      const shot = await page.capturePage();
      assert(shot.getSize().width >= 430);
      writeFileSync(join(results,name + '.png'),shot.toPNG());
      assert(await evaluate('document.documentElement.scrollWidth <= innerWidth + 1'),'horizontal scroll in ' + name);
    };
    await check("!!document.querySelector('.tab.active') && !!document.querySelector('#prompt')",'initial view');
    assert(await evaluate("typeof require === 'undefined' && typeof process === 'undefined' && !!window.agrippaDesktop"));
    console.log('PASS renderer isolation and preload delivery',process.platform,desktop.ui.credentialVault.status);
    await capture('first-run');
    assert(await evaluate("document.querySelector('.sidebar .new').offsetHeight <= 44"),
      'New chat and its keyboard shortcut should fit one row');
    await type('#prompt','保留这条草稿');
    // Synthetic DOM events cannot reach an isolated preload's trusted gesture
    // handler. Dispatch a Chromium file drag inside this offline test window.
    const dropped = ['附件 #1.unknown','README'].map(name=>join(root,name));
    dropped.forEach(path=>writeFileSync(path,'fixture'));
    page.debugger.attach('1.3');
    try {
      for (const [index, selector] of ['.thread','#prompt'].entries()) {
        const point = await evaluate('(()=>{const r=' + element(selector) +
          '.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};})()');
        const data = {items:[],files:[dropped[index]],dragOperationsMask:1};
        for (const event of ['dragEnter','dragOver','drop']) {
          await page.debugger.sendCommand('Input.dispatchDragEvent',{type:event,...point,data});
        }
        await check(`document.querySelectorAll('.composer-file .file-preview .icon').length===${index+1}`,
          'file icon after drop on ' + selector);
      }
    } finally { page.debugger.detach(); }
    assert.equal(await evaluate("document.querySelector('#prompt').value"),'保留这条草稿');
    assert.deepEqual(await evaluate("Array.from(document.querySelectorAll('.composer-file'),e=>e.title)"),dropped);
    await capture('file-drop');
    for (const _ of dropped) await click('[data-call="removePastedFile"]');
    console.log('PASS trusted drops on chat and prompt preserve text and show fallback icons');
    await click('.empty .primary');
    await click('[data-call="showProviderForm"][data-args*="endpoint"]');
    await type('#provider-name','Local');
    await type('#provider-endpoint',model.endpoint);
    await click('#provider-form [type=submit]');
    await until(()=>desktop.data.providers[0]?.models.length,'provider catalog');
    await click('.settings-nav [data-args*="models"]');
    await type('#model-search','small');
    await check("document.querySelectorAll('.catalog-results .model-row').length === 1",'model search');
    await click('.catalog-results [data-action="model.select"]');
    await click('.mode-choices .mode-choice:nth-child(2)');
    await check("document.querySelector('.mode-choices .mode-choice:nth-child(2)').getAttribute('aria-pressed') === 'true'",'hierarchy');
    await type('#model-search','large');
    await click('.catalog-results [data-action="model.enable"]');
    await until(()=>desktop.data.modelHierarchy.length === 2,'two routes');
    await capture('models');
    await click('.mode-choices .mode-choice:first-child');
    await click('.settings-nav [data-args*="appearance"]');
    await evaluate('(()=>{const n=document.querySelector("#language"); n.value="Chinese"; n.dispatchEvent(new Event("change",{bubbles:true}));})()');
    await check("document.documentElement.lang.startsWith('zh')",'Chinese interface');
    await click('.settings-workspace .workspace-header [data-args*="chat"]');
    await check("document.querySelector('#prompt')?.value === '保留这条草稿'",'restored draft');
    console.log('PASS model setup, search, both modes, Chinese and draft preservation');
    await check("document.querySelector('#composer-effort')?.value === 'default'",'single-model effort');
    await evaluate('(()=>{const n=document.querySelector("#composer-effort"); n.value="high"; n.dispatchEvent(new Event("change",{bubbles:true}));})()');
    await check("document.querySelector('#composer-effort')?.dataset.current === 'high'",'saved high effort');
    assert.equal(await evaluate("document.querySelector('#prompt').value"),'保留这条草稿');
    model.pause();
    await click('.send');
    await check("document.querySelector('.send')?.textContent.includes('下轮再做')",'queue mode');
    await until(()=>model.calls.length === 1,'first model request',330000);
    await click('.thread [data-call="editPast"]');
    await check("document.querySelector('#revision-prompt')?.value === '保留这条草稿'",'edit dialog during turn');
    await click('.confirm-card [data-call="closeDialog"]');
    await click('.thread [data-call="rewindPast"]');
    await check("document.querySelector('.confirm-card .recovery-panel') && !document.querySelector('.confirm-card [data-call=commitRevision]').disabled",
      'chat rewind available during turn');
    await click('.confirm-card [data-call="closeDialog"]');
    console.log('PASS edit and chat rewind controls during a running turn');
    await click('.model-toggle');
    await click('.composer-model-options [data-args*="fixture-large"]');
    await check("document.querySelector('.model-toggle').textContent.includes('fixture-large')",'model switched during turn');
    await evaluate('(()=>{const n=document.querySelector("#composer-effort"); n.value="low"; n.dispatchEvent(new Event("change",{bubbles:true}));})()');
    await check("document.querySelector('#composer-effort')?.dataset.current === 'low'",'saved effort during turn');
    await type('#prompt','下一条问题');
    await click('.send');
    await until(()=>desktop.history.sessions[0].followUps.items.length,'queued item');
    assert.equal(desktop.history.sessions[0].title,'保留这条草稿');
    assert(await evaluate("document.querySelector('.tab.active').textContent.includes('保留这条草稿')"));
    assert(await evaluate("!document.querySelector('#composer-effort').disabled"));
    await capture('queue');
    model.release();
    await check("document.querySelectorAll('.message.assistant .copy-reply').length === 2",'two model replies',330000);
    await capture('conversation');
    assert.equal(model.calls.length,2);
    assert.deepEqual(model.calls.map(call=>[call.model,call.reasoning_effort]),
      [['fixture-small','high'],['fixture-large','low']]);
    const stamps = await evaluate("Array.from(document.querySelectorAll('.message time'), n=>[n.dateTime,n.textContent,n.title])");
    assert.equal(stamps.length,4);
    assert(stamps.every(([instant,clock,full])=>Date.parse(instant)>0 && clock && full));
    await click('.tab.active .tab-rename');
    await type('#editor-title','演示安排');
    await click('button[form="editor-form"]');
    await check("document.querySelector('.tab.active').textContent.includes('演示安排') && document.querySelector('.sidebar').textContent.includes('演示安排')",'rename in tab and sidebar');
    assert.equal(desktop.history.sessions[0].title,'演示安排');
    console.log('PASS automatic and edited titles, model effort on both requests, four dated messages');
    console.log('PASS real GUI submit, queue and replies');
    win.setContentSize(480,720);
    await wait(250);
    await click('.model-toggle');
    await capture('compact-picker');
    await click('.model-toggle');
    await capture('compact');
    console.log('PASS compact layout and model picker');
    const child = desktop.engine.child;
    await desktop.close();
    assert(child.exitCode !== null || child.signalCode !== null, 'Window closed before its interpreter stopped');
    console.log('PASS window waits for the interpreter to exit');
    app.exit(0);
  } catch (error) {
    console.error(error);
    if (instance?.win) {
      const page = instance.win.webContents;
      console.error(await page.executeJavaScript('document.body.innerText.slice(0,500)'));
      const image = await page.capturePage();
      writeFileSync(join(results,'error.png'),image.toPNG());
      await instance.desktop.close();
    }
    app.exit(1);
  } finally { model.close(); }
}).catch(e=>{console.error(e);app.exit(1);});
