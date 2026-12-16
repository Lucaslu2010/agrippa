'use strict';
const assert=require('node:assert/strict');
const {fixture,tool}=require('./managed-workflow.cjs');
const {until}=require('./local-model.cjs');
const {join}=require('node:path');
const {writeFileSync,readFileSync,existsSync}=require('node:fs');
const {randomUUID}=require('node:crypto');
const {execFileSync}=require('node:child_process');

async function check() {
  const sequence = [
    tool('read_file',{path:'index.html'}),
    tool('write_file',{path:'index.html',content:'<h1>摄影社</h1>\n'}),
    tool('write_file',{path:'docs.txt',content:'招新\n'}),'制作完成',
  ];
  const f=await fixture((_,n)=>sequence[n-1]||'unexpected');
  try {
    const {app,project,model,errors}=f, sessionID=f.state.selectedSessionID;
    const current=()=>f.state.sessions.find(s=>s.id===sessionID);
    const file=join(project,'index.html');
    const notes=join(project,'docs.txt');
    const other=join(project,'other.txt');
    const git=(...args)=>execFileSync('git',['-C',project,'-c','user.name=Sample','-c','user.email=sample@example.invalid',...args],{stdio:'pipe'});
    git('init','-q');
    writeFileSync(file,'before\n');writeFileSync(other,'untouched\n');
    git('add','index.html','other.txt');git('commit','-qm','initial');
    const api=async(method,params={})=>{
      const result=await app.workspace({sessionID,method,params});
      assert.equal(result.error,undefined,method+' failed: '+result.error);
      return result;
    };
    assert.equal((await api('list')).entries.length,2);
    assert.equal((await api('search',{query:'index'})).entries[0].name,'index.html');
    const before=await api('read',{path:'index.html'});
    assert.equal(before.text,'before\n');
    assert.equal(model.calls.length,0);
    await app.action('message.send',{sessionID,text:'更新首页和说明文件'});
    await until(()=>errors.length || f.state.conversationIntents.at(-1)?.status==='complete','write files',75000);
    assert.deepEqual(errors,[]);
    const msg=current().messages[0];
    assert.ok(msg.canRevise);
    const operation_id=msg.operationID;
    if (process.env.AGRIPPA_TEST_DIAGNOSTICS) {
      for (const call of model.calls.slice(1)) console.log(call.messages.filter(m=>m.role==='tool').at(-1)?.content.slice(0,270));
    }
    assert.equal(readFileSync(file,'utf8'),'<h1>摄影社</h1>\n');
    assert.equal((await app.workspace({sessionID,method:'read',params:{path:'index.html',version:before.version}})).error,'changed');
    const edits=await api('changes',{scope:'turn',operation_id,path:'index.html'});
    assert.match(edits.diff,/^\+<h1>摄影社/m);
    assert.deepEqual((await api('outputs')).files.map(o=>o.path).sort(),['docs.txt','index.html']);
    writeFileSync(other,'user\n');
    assert.equal((await api('changes',{scope:'project'})).files.length,3);
    const {preview_id}=await api('restore.preview',{operation_id});
    const applied=await api('restore.apply',{preview_id,paths:['index.html']});
    assert.equal(applied.status,'complete');
    assert.equal(readFileSync(file,'utf8'),'before\n');
    assert.equal(readFileSync(notes,'utf8'),'招新\n');
    assert.equal(current().messages.length,2);
    await app.restart();
    assert.equal((await api('history')).undo_id,applied.undo_id);
    assert.equal((await api('restore.undo',{undo_id:applied.undo_id})).status,'complete');
    assert.equal(readFileSync(file,'utf8'),'<h1>摄影社</h1>\n');
    console.log('PASS browser, search, drift, model outputs, two diff scopes and selective undo after restart');
    const preview=await api('restore.preview',{operation_id});
    writeFileSync(notes,'manual\n');
    const revision=restore=>app.action('conversation.revise',{sessionID,mode:'rewind',operationID:randomUUID(),
      messageID:msg.id,expectedRevision:current().transcriptRevision,restore});
    await revision({preview_id:preview.preview_id,paths:['docs.txt']});
    assert.equal(f.state.selectedSessionID,sessionID,'conflict must not start a new version');
    assert.equal(readFileSync(notes,'utf8'),'manual\n');
    assert.equal(f.state.conversationIntents.at(-1).status,'failed');
    errors.length=0;
    const safe=await api('restore.preview',{operation_id});
    await revision({preview_id:safe.preview_id,paths:['index.html']});
    assert.deepEqual(errors,[]);
    assert.notEqual(f.state.selectedSessionID,sessionID);
    assert.equal(f.state.sessions[0].fork.rewindDraft,msg.text);
    assert.equal(readFileSync(file,'utf8'),'before\n');
    assert.equal(readFileSync(notes,'utf8'),'manual\n');
    assert.equal(readFileSync(other,'utf8'),'user\n');
    assert.equal(model.calls.length,sequence.length);
    console.log('PASS combined rewind refuses drift, keeps the original, opens the draft only after selected files are restored');
    await app.action('session.select',{id:sessionID});
    const tree=await api('worktree');
    assert.equal(tree.dirty,true);
    assert.equal(f.state.selectedSessionID,tree.sessionID);
    assert.equal(f.state.sessions[0].workspacePath,tree.path);
    assert.equal(readFileSync(join(tree.path,'other.txt'),'utf8'),'untouched\n');
    assert(!existsSync(join(tree.path,'docs.txt')));
    assert.equal(model.calls.length,sequence.length);
    console.log('PASS fresh conversation in an independent committed Git worktree, local edits preserved');
  } finally {await f.close();}
}
check().catch(error=>{console.error(error);process.exitCode=1;});
