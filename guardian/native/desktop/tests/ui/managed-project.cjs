'use strict';
const {journey}=require('./desktop-journeys.cjs');
const {fixture,tool,plan}=require('../managed-workflow.cjs');
const {until}=require('../local-model.cjs');
const {existsSync,readFileSync,writeFileSync}=require('node:fs');
const {join}=require('node:path');
const {execFileSync}=require('node:child_process');
const assert=require('node:assert/strict');

async function managedProject({page,publish,capture,click,resize}) {
  const body='<main>\n  <h1>校摄影社</h1>\n  <button>立即报名</button>\n</main>\n<footer><button>立即报名</button></footer>\n';
  const post = [
    plan('pending'),tool('clarify',{question:'报名按钮应该放在哪里？',choices:['首屏','底部','两处']}),
    plan('in_progress'),tool('write_file',{path:'index.html',content:body}),
    plan('completed'),'已在首页和底部放好报名按钮。打开 `index.html:3` 查看按钮文字。','新文案可以用「加入我们」。',
  ];
  const f=await fixture((_,n)=>post[n-1] || '页面已检查。');
  try {
    const {app,model,project,errors}=f;
    const file=join(project,'index.html');
    writeFileSync(join(project,'notes.txt'),'活动说明\n每周五 16:30\n');
    const git=(...args)=>execFileSync('git',['-C',project,'-c','user.name=Sample','-c','user.email=sample@example.invalid',
      '-c','core.hooksPath=',...args],{stdio:'pipe'});
    git('init','-q','-b','main');
    git('add','notes.txt');
    git('commit','-qm','Initial');
    const pushed=app.host.publish;
    let stream=Promise.resolve();
    const issues=[];
    const calls=[];
    app.host.publish=(s,ui)=>{
      pushed(s,ui);
      const snapshot=structuredClone([s,ui]);
      stream=stream.then(()=>publish(...snapshot)).catch(e=>issues.push(e.message));
    };
    await page.exposeFunction('workspaceRequest',async req=>{
      calls.push(req.method);
      return app.workspace(req);
    });
    await page.exposeFunction('nativeAction',async ({action,payload})=>{
      try {await app.action(action,payload);}
      catch (e) {app.report(action,e);}
    });
    await page.evaluate(()=>{
      window.webkit.messageHandlers.workspace={postMessage:window.workspaceRequest};
      window.webkit.messageHandlers.guardian={postMessage:window.nativeAction};
    });
    const tab = name=>page.locator('[data-call="switchBench"][data-args*="'+name+'"]').click();
    const visible = selector=>page.locator(selector).first().waitFor({state:'visible',timeout:50000});
    const prompt=page.locator('#prompt');
    await app.action('preference.update',{language:'Chinese'});
    await app.action('session.rename',{id:f.state.selectedSessionID,title:'秋季招新页'});
    await app.action('memory.add',{text:'摄影社每周五下午在图书馆集合。'});
    await app.action('memory.add',{text:'上次海报选择了橘色背景。'});
    await app.action('skill.save',{name:'招新文案',content:'用一句话告诉新同学什么时候参加、去哪里报名。'});
    await stream;
    await prompt.fill('给校摄影社做个招新页，加上「立即报名」按钮。');
    await click('showSources');
    await click('toggleSource');
    await capture('live-sources');
    await resize(390,700);
    await capture('live-sources-mobile');
    await resize(1290,840);
    await click('closeDialog');
    assert.match(await page.locator('.source-count').textContent(),/2\/3/);
    await prompt.press('Enter');
    await visible('.question-card');
    await stream;
    await click('chooseAnswer',2);
    await capture('live-question');
    await click('submitQuestion');
    await until(()=>errors.length || f.state.conversationIntents[0]?.status==='complete','complete first turn',60000);
    assert.deepEqual(errors,[]);
    await stream;
    await visible('[data-call="openProjectFile"]');
    assert.equal(model.calls.length,6);
    for (const call of model.calls) {
      const sent=JSON.stringify(call.messages);
      assert.match(sent,/摄影社每周五下午在图书馆集合/);
      assert.doesNotMatch(sent,/上次海报选择了橘色背景/);
      assert.match(sent,/用一句话告诉新同学/);
    }
    assert.match(await page.locator('.source-count').textContent(),/3$/);
    console.log('PASS chosen memory and skill only across all model calls. Next draft reset');
    assert.ok(JSON.stringify(model.calls[2].messages).includes('两处'));
    await click('openProjectFile');
    await visible('.file-line');
    await capture('live-file');
    await page.locator('.file-line[data-line="2"]').click({modifiers:['Shift']});
    await click('quoteFile');
    await page.waitForFunction(()=>document.querySelector('#prompt').value.includes('立即报名'));
    assert.match(await prompt.inputValue(),/index\.html:2-3/);
    await tab('changes');
    await visible('[data-call="openChange"]');
    await click('openChange');
    await visible('.diff-line.plus');
    const buttons=page.locator('.diff-line.plus').filter({hasText:'立即报名'});
    assert.equal(await buttons.count(),2);
    await buttons.last().click();
    await page.locator('#diff-note').fill('请把按钮改成「加入我们」。');
    await capture('live-diff');
    await click('addChangeNote');
    await page.waitForFunction(()=>document.querySelector('#prompt').value.includes('加入我们'));
    await tab('outputs');await visible('.output-row');
    await capture('live-outputs');
    await page.keyboard.press('Meta+p');
    await visible('#project-search');
    await page.locator('#project-search').fill('notes');
    await visible('.project-row:has-text("notes.txt")');
    await page.locator('.project-row:has-text("notes.txt")').first().click();
    await visible('.file-line');
    await resize(460,730);
    await capture('live-project-narrow');
    await click('closeBench');await resize(1290,840);
    assert.match(await prompt.inputValue(),/加入我们/);
    await click('resendPast');
    await capture('live-resend');
    await click('closeDialog');
    await click('rewindPast');await click('rewindFiles');
    await visible('.restore-row');
    await page.locator('.restore-row summary').click();
    await capture('live-preview');
    await click('commitRevision');
    await visible('[data-call="undoFileRestore"]');
    assert.equal(existsSync(file),false);
    await capture('live-restored');
    await click('undoFileRestore');
    await visible('.confirm-card h2:has-text("已撤销")');
    await click('closeDialog');
    assert.match(readFileSync(file,'utf8'),/校摄影社/);
    assert.equal(model.calls.length,6);
    await click('editPast');
    await page.locator('#revision-prompt').fill('把按钮改成「加入我们」。');
    await capture('live-edit');
    await click('commitRevision');
    await visible('.revision-origin');
    await until(()=>model.calls.length===7 && f.state.conversationIntents.at(-1).status==='complete','complete revised prompt');
    await stream;
    assert.equal(f.state.sessions[0].fork.revisionMode,'edit');
    assert.doesNotMatch(JSON.stringify(model.calls.at(-1).messages),/上次海报选择了橘色背景|摄影社每周五下午在图书馆集合|用一句话告诉新同学/);
    assert.equal(f.state.sessions[1].messages.length,2);
    await page.locator('.versions summary').click();
    await capture('live-versions');
    await page.locator('.version-link').first().click();
    await page.waitForFunction(()=>document.querySelector('#prompt').value.includes('加入我们'));
    await click('rewindPast');await click('rewindBoth');
    await visible('.restore-row');
    await click('commitRevision');
    await visible('.revision-origin');
    assert.equal(existsSync(file),false);
    assert.equal(f.state.sessions[0].fork.revisionMode,'rewind');
    assert.match(await prompt.inputValue(),/给校摄影社/);
    await capture('live-rewind');
    assert.equal(model.calls.length,7);
    writeFileSync(join(project,'秋季报名.html'),body);
    writeFileSync(join(project,'notes.txt'),'原目录有我的笔记\n');
    if(!await page.locator('.workbench').count())await click('toggleBench');
    await tab('outputs');
    await click('locateOutput');
    await visible('.result-copies .project-row');
    await capture('live-copy');
    await page.locator('.result-copies .project-row').click();
    await visible('.file-line');
    assert.match(await page.locator('.workbench').innerText(),/秋季报名/);
    await tab('changes');
    await click('prepareWorktree');
    await visible('[data-call="makeWorktree"]:not(:disabled)');
    await capture('live-before-worktree');
    const previous=f.state.selectedSessionID;
    await click('makeWorktree');
    await until(()=>f.state.selectedSessionID!==previous,'fresh project');
    await stream;
    const branch=f.state.sessions.find(s=>s.id===f.state.selectedSessionID).workspacePath;
    assert.match(branch,/-agrippa-/);
    writeFileSync(join(branch,'notes.txt'),'新方案\n');
    writeFileSync(join(branch,'test.txt'),'新工作区的日程\n');
    if(!await page.locator('.workbench').count())await click('toggleBench');
    await tab('changes');
    await page.locator('.bench-switch button').filter({hasText:'合并预览'}).click();
    await visible('.compare-row');
    await capture('live-compare');
    assert.match(await page.locator('.workbench').innerText(),/两边有改动/);
    assert.equal(readFileSync(join(project,'notes.txt'),'utf8'),'原目录有我的笔记\n');
    assert.equal(model.calls.length,7);
    assert.deepEqual(errors,[]);assert.deepEqual(issues,[]);
    console.log('PASS live host bridge, question, automatic plan, read and cite, diff, version actions, file restore with undo and combined rewind',calls.join(' '));
  } finally {await f.close();}
}
if(require.main===module)journey(managedProject).catch(error=>{console.error(error);process.exitCode=1;});
