'use strict';
// A real Chromium page running the production UI against the offline test bridge.
// The browser receives synthetic conversation data only. No production site.
const assert = require('node:assert/strict');
const {mkdirSync,readFileSync} = require('node:fs');
const {join, resolve} = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require('../agrippa-runtime/node_modules/playwright-core');
const output = process.env.AGRIPPA_TEST_DESKTOP_OUTPUT || 'build/agrippa-v3/qa/desktop';
mkdirSync(output, {recursive:true});
const input = pathToFileURL(resolve('native/desktop/tests/ui/index.html')).href;

async function exercise(browser, width, height) {
  const page = await browser.newPage({viewport:{width,height},locale:'zh-CN',reducedMotion:'reduce'});
  const problems = [];
  page.on('pageerror', e => problems.push(e.message));
  page.setDefaultTimeout(5000);
  const at = selector => page.locator(selector);
  const call = name => at('[data-call="' + name + '"]');
  const shot = async name => {
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    });
    const layout = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth, width:innerWidth, internal:document.querySelector('#root').scrollWidth
    }));
    assert.ok(layout.scroll <= layout.width + 1 && layout.internal <= layout.width + 1, name+' overflow '+JSON.stringify(layout));
    await page.screenshot({path:join(output,name+'-'+width+'.png'), animations:'disabled'});
  };
  const last = () => page.evaluate(() => window.GuardianFixture.actions().at(-1));
  // The system clipboard belongs to the user. Test exactly what the page
  // asks to copy without replacing that clipboard.
  await page.addInitScript(() => {
    Object.defineProperty(navigator,'clipboard',{value:{writeText:async value=>{window.copiedText=value;}}});
  });
  await page.goto(input);
  await at('#prompt').waitFor();
  await page.evaluate(() => {
    const {state} = window.GuardianFixture.snapshot();
    state.preferences.language = 'Chinese';
    state.sessions[0].title = '周五的产品演示';
    state.sessions[0].messages[0].timestampMs = Date.UTC(2026,11,13,16,4);
    state.sessions[0].messages[1].timestampMs = Date.UTC(2026,11,13,16,5);
    state.sessions[0].messages[0].text = '周五只有 15 分钟，怎么安排？';
    state.sessions[0].messages[1].text = '先让大家看到成品。\n\n- 2 分钟讲清楚要解决的问题\n- 8 分钟演示一次完整操作\n- 5 分钟留给提问\n\n```python\nminutes = [2, 8, 5]\n```';
    state.sessions[1].title = '之前的笔记';
    state.sideTasks[0].title = '对比演示方案';
    state.providers[0].title = '工作账户';
    state.providers[1].title = '本机服务';
    window.GuardianFixture.push({state,connection:{systemClock:{locale:'en-US',timeZone:'Asia/Singapore',hour12:false}}});
  });
  assert.deepEqual(await at('.thread .message-role time').allTextContents(),['00:04','00:05']);
  for (const role of ['user','assistant']) {
    assert(await at('.thread .message.'+role+' .message-role').evaluate(author=>{
      const rect=author.getBoundingClientRect(), time=author.querySelector('time').getBoundingClientRect();
      return rect.width >= time.width && rect.height >= time.height && time.width > 0 && getComputedStyle(author).clipPath === 'none';
    }),role+' timestamp must be visible');
  }
  const previews = [
    {path:'/tmp/海边 合照.png',name:'海边 合照.png',size:10412,
      thumbnail:'data:image/png;base64,' + readFileSync('crates/agrippa-central/web/portrait.png').toString('base64')},
    {path:'/tmp/项目计划.pdf',name:'项目计划.pdf',size:253800},
  ];
  await at('#prompt').fill('请结合这两个文件给出建议。');
  await page.evaluate(files=>{
    const data = new DataTransfer();
    data.setData('text/plain',files.map(file=>file.path).join('\n'));
    window.webkit.messageHandlers.pastedFiles = {postMessage:async text=>text === data.getData('text/plain') ? files:[]};
    document.querySelector('#prompt').dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:data}));
  },previews);
  await at('.composer-file img').evaluate(image=>image.decode());
  assert.equal(await at('.composer-file').count(),2);
  assert.equal(await at('#prompt').inputValue(),'请结合这两个文件给出建议。');
  assert.equal(await at('#prompt').evaluate(field=>field === document.activeElement),true);
  await shot('files');
  await call('removePastedFile').first().click();
  await call('removePastedFile').first().click();
  assert.equal(await at('.composer-file').count(),0);
  await at('#prompt').fill('');
  // Use the keyboard shortcut to find and focus an exact message, including
  // when the sidebar starts collapsed.
  await page.keyboard.press('Control+f');
  await at('#session-search').fill('完整操作');
  assert.equal(await call('locateMessage').count(), 1);
  await call('locateMessage').click();
  await at('.thread .message.match').waitFor();
  assert.match(await at('.thread .message.match').innerText(),/先让大家看到成品/);
  await call('copyReply').click();
  assert.equal(await page.evaluate(() => window.copiedText),
    await page.evaluate(() => window.GuardianFixture.snapshot().state.sessions[0].messages[1].text));
  await call('copyCode').click();
  assert.equal((await page.evaluate(() => window.copiedText)).trim(), 'minutes = [2, 8, 5]');
  await page.keyboard.press('Control+f');
  await at('#session-search').fill('');
  const row = at('.session-row[data-session-id="fixture-local"]');
  await row.hover();
  await row.locator('[data-call="openSessionMenu"]').click();
  await at('[data-action="session.export"]').click();
  assert.deepEqual(await last(), {action:'session.export',payload:{id:'fixture-local'}});
  await page.keyboard.press('Escape');
  // Switch the next model request while the current turn is still active.
  await page.evaluate(() => {
    const {state} = window.GuardianFixture.snapshot();
    state.runtimeStatuses = {[state.selectedSessionID]:{active:true,phase:'thinking'}};
    window.GuardianFixture.push({state});
  });
  await at('.model-toggle').click();
  await at('#model-search').fill('reviewer');
  const choose = at('.composer-model-options [data-call="selectComposerModel"]').filter({hasText:'model-reviewer'});
  await choose.waitFor();
  assert.equal(await choose.count(),1);
  await shot('model-single');
  await choose.click();
  await page.waitForFunction(() => document.querySelector('.model-toggle span')?.textContent==='model-reviewer');
  await at('#composer-effort').selectOption('high');
  await page.waitForFunction(() => document.getElementById('composer-effort')?.dataset.current==='high');
  await shot('effort');
  assert(await at('.composer-actions').evaluate(actions=>actions.scrollWidth <= actions.clientWidth+1));
  await at('#composer-effort').selectOption('default');
  await page.waitForFunction(() => document.getElementById('composer-effort')?.dataset.current==='default');
  await at('.model-toggle').click();
  await at('.composer-model-options [data-call="selectComposerModel"]').first().click();
  await page.waitForFunction(() => document.querySelector('.model-toggle span')?.textContent==='model-primary');
  assert.deepEqual(await page.evaluate(() => window.GuardianFixture.snapshot().state.modelHierarchy),
      ['fixture-api/model-primary','fixture-local-model/local-model']);
  await page.evaluate(() => {
    const {state} = window.GuardianFixture.snapshot();
    state.runtimeStatuses = {};
    window.GuardianFixture.push({state});
  });
  // Hold the bridge receipt to verify the draft stays until native acceptance.
  await page.evaluate(() => {
    window.GuardianFixture.setAutoRespond(false);
    window.GuardianFixture.push({state: {conversationIntents:[{
      id:'turn',kind:'submit',purpose:'normal',conversationID:'fixture-local',status:'running'
    }]}});
  });
  const question = '再帮我压缩成一份三分钟的版本。';
  await at('#prompt').fill(question);
  await call('sendMain').click();
  const receipt = await last();
  assert.equal(receipt.action, 'message.queue');
  assert.equal(receipt.payload.after, 'turn');
  assert.equal(await at('#prompt').inputValue(), question);
  await page.evaluate(({itemID,text}) => {
    const {state} = window.GuardianFixture.snapshot();
    state.sessions[0].followUps = {after:'turn',items:[{id:itemID,text},{id:'other',text:'最后列出需要准备的材料。'}]};
    window.GuardianFixture.push({state});
  }, receipt.payload);
  assert.equal(await at('#prompt').inputValue(), '');
  await shot('queued');
  await call('editQueued').first().click();
  assert.equal((await last()).action, 'queue.pause');
  assert.equal(await at('#editor-title').inputValue(), question);
  await at('#editor-title').fill('改成一分钟的开场。');
  await at('[type=submit][form=editor-form]').click();
  assert.equal((await last()).action, 'queue.edit');
  assert.equal((await last()).payload.text, '改成一分钟的开场。');
  await page.evaluate(() => {
    const {state} = window.GuardianFixture.snapshot();
    delete state.sessions[0].followUps;
    const parent = state.sessions[0];
    const child = {id:'child', title:'演示时间分配', archived:false, pinned:false,
      canonicalBinding:{}, messages:[
        {id:'question',role:'user',text:'最后给提问留几分钟？'},
        {id:'answer',role:'assistant',text:'留五分钟，最少也要三分钟。'},
        {id:'summary-request',role:'user',text:'生成摘要'},
        {id:'summary-response',role:'assistant',text:'给提问留出五分钟。'}],
      fork:{parentSessionID:parent.id,parentMessageID:parent.messages[1].id,
        parentRevision:parent.transcriptRevision,inheritedMessages:parent.messages}};
    state.sessions=[parent,child];
    state.selectedSessionID=child.id;
    state.openSessionIDs=[parent.id,child.id];
    state.conversationIntents=[{id:'sum',kind:'submit',purpose:'summary',status:'complete',
        conversationID:child.id,messageID:'summary-response',text:'给提问留出五分钟。'}];
    window.GuardianFixture.push({state});
  });
  await call('previewSummary').click();
  const text = await at('[role=dialog]').innerText();
  for (const value of ['演示时间分配','周五的产品演示','最后给提问留几分钟？','给提问留出五分钟。']) {
    assert.ok(text.includes(value),'missing summary detail '+value);
  }
  await shot('return');
  await page.evaluate(() => {
    const {state} = window.GuardianFixture.snapshot();
    state.sessions[0].transcriptRevision='updated';
    window.GuardianFixture.push({state});
  });
  assert.ok(await call('confirmSummaryReturn').isDisabled(), 'parent revision guard');
  await at('[role=dialog] [data-call="closeDialog"]').first().click();
  await call('previewSummary').click();
  await call('confirmSummaryReturn').click();
  assert.equal((await last()).action,'conversation.summary.attach');
  assert.equal((await last()).payload.summaryOperationID,'sum');
  assert.deepEqual(problems,[]);
  console.log('PASS desktop '+width+'×'+height+' · message search, copy, export request, live model switching, queue, editing and return confirmation');
  await page.close();
}

(async () => {
  const browser = await chromium.launch({channel:'chrome',headless:true});
  try {
    for (const [width,height] of [[1260,820],[860,680],[390,844]]) await exercise(browser,width,height);
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode=1; });
