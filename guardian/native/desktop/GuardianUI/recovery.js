'use strict';

let projectDialog = null;
function projectModal() { return projectDialog || (revisionDialog?.mode==='rewind'?revisionDialog:null); }
function projectDialogClosed() {
  projectDialog=null;
}
function clearFileViews(item) {
  if (!item) return;
  item.file=null;
  item.changes=null;
  item.changePath=null;
  item.diffIndex=null;
  item.directory=null;
  item.outputs=null;
  item.copies=null;
  item.selection=null;
  item.seq++;
  item.loading=false;
  item.error='';
  if (benchShown(item) && ['changes','outputs','files'].includes(item.tab)) benchTabs.get(item.tab).activate(item,true);
}
function recoveryBusy() {
  const dialog=projectModal();
  return !!dialog?.writing;
}
async function dialogCall(dialog,method,params,apply,writing=false) {
  const item=bench();
  if (projectModal()!==dialog || dialog.writing || !isHere(item) || dialog.sessionID!==item.id) return;
  const token=operationID();
  dialog.ticket=token;
  dialog.loading=true;
  dialog.writing=writing;
  dialog.error='';
  render();
  try {
    const result=await workspaceCall(item,method,params);
    if (projectModal()===dialog && token===dialog.ticket) apply(result);
  } catch(error) {
    if (token===dialog.ticket) dialog.error=projectError(error.message);
  } finally {
    if (token===dialog.ticket) {
      dialog.loading=false;
      dialog.writing=false;
      if (projectModal()===dialog && connection.runtimeOwner===item.owner) render();
    }
  }
}
function restoreChoice(mode) {
  const dialog=revisionDialog;
  if (!dialog || dialog.mode!=='rewind' || dialog.pending || dialog.writing || dialog.result) return;
  dialog.restoreMode=mode;
  dialog.ticket=null;
  dialog.error='';
  dialog.preview=null;
  dialog.loading=false;
  dialog.paths=new Set();
  if (mode==='chat') { render(); return; }
  const operation_id=dialog.message.operationID;
  dialogCall(dialog,'restore.preview',{operation_id},result=>{
    if (result.operation_id!==operation_id || !result.preview_id) throw new Error('changed');
    dialog.preview=result;
    dialog.paths=new Set(result.files.filter(file=>file.restorable).map(file=>file.path));
  });
}
function selectRestorePath(path) {
  const dialog=revisionDialog;
  if (dialog?.pending || dialog?.writing || !dialog?.preview?.files.some(file=>file.path===path && file.restorable)) return;
  if (dialog.paths.has(path)) dialog.paths.delete(path);
  else dialog.paths.add(path);
  render();
}
function selectedRestore(dialog) {
  if (!dialog.preview || dialog.loading || !dialog.paths?.size || dialog.error) return null;
  const paths=dialog.preview.files.filter(file=>file.restorable && dialog.paths.has(file.path)).map(file=>file.path);
  return paths.length ? {preview_id:dialog.preview.preview_id, paths} : null;
}
function recoveryPathList(listTitle,paths) {
  return paths?.length ? `<div class="recovery-paths"><strong>${listTitle}</strong>${paths.map(path=>`<code>${esc(path)}</code>`).join('')}</div>` : '';
}
function fileRestore(dialog,restore) {
  dialogCall(dialog,'restore.apply',restore,result=>{
    dialog.result=result;
    dialog.preview=null;
    clearFileViews(bench());
  },true);
}
function undoFileRestore() {
  const dialog=projectModal();
  const undo_id=dialog?.result?.undo_id || dialog?.history?.undo_id;
  if (!undo_id || dialog.loading) return;
  dialogCall(dialog,'restore.undo',{undo_id},result=>{
    dialog.result=result;
    dialog.undo=true;
    clearFileViews(bench());
  },true);
}
function recoveryResult(dialog) {
  const {result,undo,loading,error}=dialog;
  const title = result.status==='complete' ? undo ? localText('Restore undone','已撤销文件恢复') : localText('Files restored','已恢复所选文件')
    : result.status==='conflict' ? localText('Files changed since preview','文件在预览后有变化') : localText('Check remaining files','部分文件仍需核对');
  const note = localText('Your conversation is unchanged.','原对话没有变化。');
  const body = `<p>${note}</p>${recoveryPathList(localText('Verified','已核对'),result.paths)}
    ${recoveryPathList(localText('Left in place or awaiting review','未改动或需要核对'),result.conflicts)}
    ${error?`<p role="alert" class="disabled-reason">${esc(error)}</p>`:''}`;
  const control=result.undo_id ? uiButton(loading?localText('Checking…','核对中…'):localText('Undo file restore','撤销文件恢复'),'undoFileRestore',[],'secondary',loading?'disabled':''):'';
  return dialogMarkup(title,body,control+uiButton(tr('Close'),'closeDialog',[],'primary',loading?'disabled':''));
}
function restoreRow(file,dialog) {
  const symbol = file.restorable ?
    uiButton(icon('check'),'selectRestorePath',[file.path],'restore-select',
      `aria-pressed="${dialog.paths.has(file.path)}" ${tip(file.path)} ${dialog.pending||dialog.writing?'disabled':''}`) : icon('lock');
  const change = file.status==='added' ? localText('Will remove','将删除') :
    file.status==='deleted'?localText('Recreate','还原已删文件'):file.old_path?localText('Restore name','恢复原名'):localText('Restore','还原');
  const name=file.old_path ? file.path+' → '+file.old_path : file.path;
  const diff = file.diff ? `<details data-detail-key="restore:${esc(dialog.operationID)}:${esc(file.path)}">
    <summary>${esc(name)}</summary><div class="restore-diff">${diffMarkup(file.diff)}</div>
    ${file.truncated?panelHint(localText('Diff shortened','只展示了部分差异')):''}</details>` : `<span>${esc(name)}</span>`;
  return `<div class="restore-row">${symbol}${diff}<small>${file.restorable ? change : changeReason(file.reason)}</small></div>`;
}
function rewindMarkup() {
  const dialog=revisionDialog;
  if (dialog.result) return recoveryResult(dialog);
  const mode=dialog.restoreMode||'chat', preview=dialog.preview;
  const buttonFor=(name,key,handler)=>uiButton(name,handler,[],'secondary',`aria-pressed="${key===mode}" ${dialog.pending||dialog.writing?'disabled':''}`);
  const choices=active()?.workspacePath ? `<div class="bench-switch restore-mode">
    ${buttonFor(localText('Chat only','只退对话'),'chat','rewindChat')}
    ${buttonFor(localText('Files only','只恢复文件'),'files','rewindFiles')}
    ${buttonFor(localText('Both','两者都退'),'both','rewindBoth')}</div>` : '';
  const block=revisionReason();
  const disabled=block || dialog.loading || (mode!=='chat' && !selectedRestore(dialog));
  const prompt=mode==='files'?localText('Only the files you select will change. This chat stays here.','只恢复勾选的文件，对话保持不变。')
    : localText('Open a new version just before this message. The original is kept. The draft is not sent.','另开一版，回到这句话之前。原对话保留，草稿不会自动发送。');
  const available=preview?.files.some(file=>file.restorable);
  const files=preview?`<div class="restore-rows">${preview.files.map(file=>restoreRow(file,dialog)).join('')}</div>
    ${available && preview.partial?panelHint(localText('Some changes could not be verified. Only selected files are restored.','部分改动无法核对，只能恢复已选文件。')):''}
    ${panelHint(available ? localText('From this turn onward · ','从本轮开始 · ')+dialog.paths.size+localText(' selected',' 个已选') :
    localText('No files can be safely restored. Your changes stay in place. Choose Chat only to rewind the conversation.',
      '没有可安全恢复的文件。现有改动都会保留，你可以选择「只退对话」。'))}`:'';
  const title = mode==='chat'?localText('Rewind chat only','只退对话'):mode==='files'?localText('Restore selected','恢复所选文件'):localText('Restore & rewind','恢复文件并退对话');
  const caption = mode==='chat' ? localText('Project files stay as they are. Reattach files if needed.','项目文件不会变化。需要的附件请重新粘贴。') :
    localText('All versions share these files. Commands, messages sent and published changes cannot be reversed here.','各版本共用这些文件。执行过的命令、发出的消息和已发布的内容无法在这里撤销。');
  const body=`<div class="revision-dialog recovery-panel" data-scroll-key="rewind:${esc(dialog.operationID)}">
    ${choices}<p>${prompt}</p><pre class="past-text">${esc(originalText(dialog.message)||dialog.message.text)}</pre>
    ${dialog.loading?`<p role="status">${dialog.writing?localText('Checking files…','核对并恢复文件…'):localText('Preparing preview…','准备预览…')}</p>`:''}
    ${files}<p class="caption">${caption}</p>${block||dialog.error?`<p role="alert" class="disabled-reason">${esc(block||dialog.error)}</p>`:''}</div>`;
  const buttons=uiButton(tr('Cancel'),'closeDialog',[],'secondary',dialog.writing?'disabled':'')+
    uiButton(dialog.pending?localText('Saving…','保存中…'):title,'commitRevision',[],'primary',disabled?'disabled':'');
  return dialogMarkup(revisionTitle('rewind'),body,buttons);
}
function showExperience() {
  if (!bench()?.root || !state.capabilities?.memory) return;
  rememberFocus();
  const dialog=projectDialog={kind:'experience',sessionID:active().id};
  dialogCall(dialog,'experience',{action:'list'},reply=>{dialog.items=reply.items;});
}
function changeExperience(action,index) {
  const d=projectDialog, item=d?.items?.[index];
  if (d?.kind!=='experience' || d.loading || !item || !state.capabilities?.memory) return;
  if (action==='delete' && d.confirm!==index) { d.confirm=index; render(); return; }
  const params={action,session_id:item.session_id,version:item.version};
  if (action==='edit') params.text=d.drafts?.[index]??item.text;
  dialogCall(d,'experience',params,reply=>{d.items=reply.items; d.drafts={}; delete d.confirm;},true);
}
document.addEventListener('input',event=>{
  if (projectDialog?.kind==='experience' && event.target.dataset?.experience!==undefined)
    (projectDialog.drafts??={})[event.target.dataset.experience]=event.target.value;
});
function experiencePanel(d) {
  const l=localText;
  if (!state.capabilities?.memory) return panelHint(l('Memory is disabled.','记忆已关闭。'));
  if (!d.items) return '';
  if (!d.items.length) return panelHint(l('No notes linked to a successful check yet.','暂无关联成功验证记录的经验。'));
  return `<div class="revision-dialog" data-scroll-key="experience">${d.items.map((x,i)=>{
    const act=(a,label)=>uiButton(label,'changeExperience',[a,i],'secondary',d.loading?'disabled':'');
    const stateLabel=!x.enabled?l('Disabled','已停用'):x.verified?
      l('Check passed','验证命令通过')+' · '+new Date(x.verified_at_ms).toLocaleString():l('Needs a new check','需重新验证');
    return `<section class="heartbeat-panel"><strong>${esc(x.title)}</strong> · v${x.version}
      <p>${stateLabel}</p><p class="caption">${esc(x.session_id)} · ${esc(x.operation_id)} · ${esc(x.tool_call_id)}</p>
      <div class="heartbeat-grid"><label class="full">${l('Notes · edits require rechecking','经验笔记 · 修改后须重新验证')}
      <textarea id="experience-${i}" data-experience="${i}" maxlength="1600">${esc(d.drafts?.[i]??x.text)}</textarea></label></div>
      <div class="row-actions">${act('edit',tr('Save'))}${x.enabled?act('disable',l('Disable','停用')):''}
      ${act('delete',d.confirm===i?l('Confirm deletion','确认删除'):tr('Delete'))}</div></section>`;
  }).join('')}</div>`;
}
function showRecoveryHistory() {
  if (!bench()?.root) return;
  rememberFocus();
  const dialog=projectDialog={kind:'history',sessionID:active().id};
  dialogCall(dialog,'history',{},info=>{dialog.history=info;});
  document.querySelector('[data-call="closeDialog"]')?.focus();
}
function clearFileHistory() {
  const dialog=projectDialog;
  if (!dialog?.history || dialog.loading || dialog.history.recovery) return;
  if (!dialog.confirmClear) { dialog.confirmClear=true; render(); return; }
  dialogCall(dialog,'history.clear',{confirm:true},info=>{
    dialog.history=info;
    dialog.confirmClear=false;
    dialog.cleared=true;
    clearFileViews(bench());
  },true);
}
function prepareWorktree() {
  const item=bench();
  if (!item?.root || !isHere(item)) return;
  rememberFocus();
  const dialog=projectDialog={kind:'worktree',sessionID:item.id};
  dialogCall(dialog,'changes',{scope:'project'},result=>{dialog.source=result;});
  document.querySelector('[data-call="closeDialog"]')?.focus();
}
function makeWorktree() {
  const dialog=projectDialog;
  if (!dialog?.source?.commit || dialog.loading) return;
  dialogCall(dialog,'worktree',{},result=>{
    projectDialog=null;
    actionNotice=result.comparison_unavailable ?
      {tone:'warning',text:localText('Worktree opened. Comparison with the original is unavailable.','已打开独立工作区，暂时无法和原目录对比。')} :
      {tone:'success',text:localText('Opened independent worktree · ','已新建独立工作区 · ')+result.branch};
    render();
    document.getElementById('prompt')?.focus();
  },true);
}
function projectModalMarkup() {
  const dialog=projectDialog;
  if (dialog.result) return recoveryResult(dialog);
  const working = dialog.loading;
  const close=uiButton(tr('Close'),'closeDialog',[],'secondary',dialog.writing?'disabled':'');
  const status=dialog.error ? `<p role="alert" class="disabled-reason">${esc(dialog.error)}</p>` :
    working?`<p role="status">${localText('Checking…','正在核对…')}</p>`:'';
  if (dialog.kind==='experience') return dialogMarkup(localText('Project experience','项目处理经验'),experiencePanel(dialog)+status,close);
  if (dialog.kind==='worktree') {
    const source=dialog.source;
    const info=source?.git && source.commit ? `<div class="revision-folder">${icon('branch')}${esc(source.branch || 'HEAD')} · ${esc(source.commit.slice(0,9))}</div>
      <p>${esc(source.root)}</p><p>${localText('Start a new chat and branch from this commit in a separate folder.','从这次提交创建独立目录、新分支和新对话。')}</p>
      <p class="caption">${source.dirty?localText('Uncommitted edits stay in the original folder.','有未提交改动，会保留在原目录，不带到新分支。'):localText('Closing the chat keeps this folder and branch.','关闭对话后，目录和分支仍会保留。')}</p>` :
      source?panelHint(projectError('git')):'';
    return dialogMarkup(localText('New worktree','新建独立工作区'),info+status,close+
      uiButton(localText('Create & open','创建并打开'),'makeWorktree',[],'primary',source?.commit && !working && !dialog.error?'':'disabled'));
  }
  const history=dialog.history, recovery=history?.recovery;
  const description=history ? `<p>${localText('Local history · ','本机记录 · ')}${fileSize(history.used_bytes)} / ${fileSize(history.max_bytes)}</p>
    <p class="caption">${localText('Kept on this device until cleared. Maximum per file · ','仅保存在本机，直到手动清除。单文件上限 · ')}${fileSize(history.max_file_bytes)}</p>
    ${recovery ? `<p role="alert">${localText('An earlier restore was interrupted. Check the paths before undoing.','上次恢复未结束，请核对以下文件后再撤销。')}</p>
      ${recoveryPathList(localText('Restored','已恢复'),recovery.paths)}${recoveryPathList(localText('Unchanged','未变动'),recovery.pending)}
      ${recoveryPathList(localText('Check first','需要核对'),recovery.uncertain)}` : ''}
    ${dialog.confirmClear?`<p role="alert">${localText('Remove file history and undo records for this chat? This cannot be undone.','将删除本对话的文件历史和撤销记录，此操作无法撤销。')}</p>`:''}
    ${dialog.cleared?`<p role="status">${localText('History cleared for this conversation.','已清除此对话的文件记录。')}</p>`:''}`:'';
  const clear=history && !recovery && !dialog.cleared ? uiButton(dialog.confirmClear?localText('Confirm deletion','确认清除'):localText('Clear history','清除记录'),'clearFileHistory',[],'secondary danger',working?'disabled':''):'';
  const undo=history?.undo_id ? uiButton(localText('Undo file restore','撤销文件恢复'),'undoFileRestore',[],'primary',working?'disabled':''):'';
  return dialogMarkup(localText('Recovery history','恢复记录'),description+status,clear+close+undo);
}
const recoveryHandlers={rewindChat:()=>restoreChoice('chat'),rewindFiles:()=>restoreChoice('files'),rewindBoth:()=>restoreChoice('both'),
  selectRestorePath,undoFileRestore,showRecoveryHistory,clearFileHistory,prepareWorktree,makeWorktree,showExperience,changeExperience};
