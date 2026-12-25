'use strict';

let revisionDialog = null;
const seededDrafts = new Set();
const pendingSteers = new Map();

function resetRevisions() {
  revisionDialog = null;
  seededDrafts.clear();
  revisionGroups.clear();
  pendingSteers.clear();
}
function attachmentPayload(files) {
  const attachments = files.map(({path,size,sha256})=>({path,size,...(sha256 ? {sha256} : {})}));
  return attachments.length ? {attachments} : {};
}
function originalText(message) {
  const text = String(message.text || '');
  const suffix = list(message.attachments).map(item=>item.path).join('\n');
  if (!suffix) return text;
  if (text === suffix) return '';
  return text.endsWith('\n' + suffix) ? text.slice(0, -suffix.length - 1) : text;
}
function appendToComposer(text, sessionID = active()?.id) {
  const field = document.getElementById('prompt');
  if (!field || !sessionID || active()?.id !== sessionID || !text) return false;
  const prior = field.value;
  field.value = prior + (prior.trim() && !prior.endsWith('\n') ? '\n' : '') + text;
  fitPrompt(field);
  field.focus();
  field.setSelectionRange(field.value.length,field.value.length);
  field.scrollTop = field.scrollHeight;
  return true;
}
function copyToDraft(id,index) {
  if (active()?.id !== id) return;
  const source = active().messages[index];
  if (source?.role === 'user') appendToComposer(source.text,id);
}
function revisionBlock(row, mode) {
  if (!row || row !== active() || task()) return localText('Return to this conversation first.','请先返回这条对话。');
  if (mode === 'resend' && conversationBusy(row) && !queueTarget(row))
    return localText('Check or cancel the previous turn before resending in this chat.','请先检查或取消上一轮，再在此对话中重发。');
  if (mode === 'resend' && list(row.followUps?.items).length >= 8)
    return tr('Queue full. Remove a message to make room.');
  if (mode !== 'rewind' && mode !== 'edit' && !currentModel() && !row.composerModel)
    return tr('Choose an available model before sending.');
  return executionBlockReason();
}
function savedBoundary(row,message) {
  // Only the prefix and the selected row identify the branch. A later
  // streaming response or a newly queued message can change independently.
  const end = list(row?.messages).findIndex(item=>item.id===message?.id);
  if (end < 0) return '';
  return JSON.stringify(row.messages.slice(0,end+1).map(item=>[
    item.id,item.role,item.text,item.completion,item.operationID,
    [item.canonicalAnchor?.anchorID,item.canonicalAnchor?.conversationID,item.canonicalAnchor?.operationID],
    list(item.attachments).map(file=>[file.path,file.size,file.sha256]),
  ]));
}
function revisable(row,message) {
  return !!(row?.canonicalBinding && !row.textOnly && !row.archived && message?.role === 'user' &&
    message.canRevise && message.operationID && message.id && row.transcriptRevision);
}
function revisionTitle(mode) {
  return {
    edit:localText('Edit & resend','编辑并重发'),resend:localText('Resend','原样重发'),
    rewind:localText('Rewind','回到这一步'),regenerate:localText('Regenerate','重新生成'),
  }[mode];
}
function messageActions(row, message, index, disabled, rewindDisabled) {
  if (!row || !message.text?.trim() || row.textOnly || row.repairTicketID) return '';
  const enabled = revisable(row,message);
  const renderAction = (mode,handler,symbol) => {
    const reason=mode==='rewind' ? rewindDisabled : disabled;
    const attr=reason ? `disabled title="${esc(reason)}"` : '';
    return uiButton(icon(symbol)+revisionTitle(mode),handler,[row.id,message.id],'past-action',attr);
  };
  const actions = enabled ?
    renderAction('edit','editPast','edit') + renderAction('resend','resendPast','repeat') + renderAction('rewind','rewindPast','rewind')
    : uiButton(localText('Copy to draft','复制到草稿'),'copyToDraft',[row.id,index],'past-action',tip(localText('No saved position for this message','这条消息没有可用的历史位置')));
  return `<div class="past-actions ${index < list(row.messages).length-2 ? 'older' : ''}">${actions}</div>`;
}
function regenerateAction(row, items, index, disabled) {
  if (!row || row.repairTicketID) return '';
  const previous = items[index-1];
  if (!revisable(row,previous)) return '';
  return uiButton(revisionTitle('regenerate'),'regeneratePast',[row.id,previous.id],'secondary',disabled?`disabled title="${esc(disabled)}"`:'');
}
function openRevision(sessionID,messageID,mode) {
  const row = active();
  const message = row?.messages.find(m=>m.id===messageID);
  if (sessionID !== row?.id || !revisable(row,message) || revisionBlock(row,mode)) return;
  rememberFocus();
  const id = operationID();
  revisionDialog = {sessionID,messageID,mode,message,expectedRevision:row.transcriptRevision,operationID:id,
    boundary:savedBoundary(row,message),files:list(message.attachments).map(item=>({...item,name:item.path.split(/[\\/]/).at(-1)})), pending:false};
  render();
  const editor = document.getElementById('revision-prompt');
  if (editor) {
    editor.value = originalText(message);
    draftFiles.set(editor,revisionDialog.files);
    editor.focus();
    editor.setSelectionRange(editor.value.length,editor.value.length);
  } else document.querySelector('[data-call="closeDialog"]')?.focus();
}
function revisionReason() {
  const dialog = revisionDialog;
  if (dialog.pending) return localText('Saving…','保存中…');
  const row = active();
  if (row?.id !== dialog.sessionID || savedBoundary(row,dialog.message) !== dialog.boundary ||
      (dialog.mode === 'resend' && !queueTarget(row) && row.transcriptRevision !== dialog.expectedRevision) ||
      !revisable(row,row?.messages.find(m=>m.id===dialog.messageID)))
    return localText('Conversation changed. Reopen the message to review it.','对话有变化，请重新打开这条消息核对。');
  if (dialog.mode === 'edit' && previewPending(dialog.files)) return tr('Preparing preview…');
  if (dialog.mode === 'rewind' && dialog.restoreMode && dialog.restoreMode !== 'chat' && projectWorkRunning(row))
    return projectError('busy');
  return revisionBlock(row,dialog.mode);
}
function projectWorkRunning(row) {
  return state.sessions.some(other=>other.workspacePath === row?.workspacePath && conversationBusy(other));
}
function revisionStartsDraft(row) {
  return conversationBusy(row) || !currentModel() && !row?.composerModel || !!modelSignInReason();
}
function revisionMarkup() {
  const {mode, message, files, operationID:id, pending, error} = revisionDialog;
  const block = revisionReason();
  const hint = {
    edit:localText('Sends from this point in a new version. Your original conversation stays available.','从这句话之前另开一版，旧对话和后续回复都会保留。'),
    resend:localText('Appends this message to the current chat. This may repeat earlier actions.','在当前对话末尾再发一次，可能重复执行原来的操作。'),
    regenerate:localText('Answers the same question again in a new version. Both replies are kept.','从当时的上下文重新回答，原来的回复保留在旧版。'),

  }[mode];
  const editor = mode === 'edit' ? `${filePreviews('revision-prompt',files)}
    <label class="sr-only" for="revision-prompt">${revisionTitle('edit')}</label>
    <textarea rows="5" id="revision-prompt" data-draft="revision:${esc(id)}" ${pending?'disabled':''}></textarea>`
    : `<pre class="past-text">${esc(message.text)}</pre>`;
  const workspace = active()?.workspacePath;
  const workspaceText = workspace || localText('Conversation folder','对话目录');
  const attachmentNote = files.length && !previewPending(files) && files.some(f=>!f.sha256) ?
    localText('An attachment cannot be verified. Edit to remove or replace it.','有附件无法核对，请在编辑时移除或替换。') : '';
  const body = `<div class="revision-dialog"><p>${hint}</p>${editor}
    <p class="revision-folder">${icon('folder')}<span>${esc(workspaceText)}</span></p>
    ${mode === 'resend' ? '' : `<p class="caption">${localText('Versions use the same project files. Switching chats keeps your files as they are.','各版本共用项目文件，切换对话不会改动文件。')}</p>`}
    ${attachmentNote ? `<p class="caption">${esc(attachmentNote)}</p>` : ''}
    ${block || error ? `<p class="disabled-reason" role="${pending?'status':'alert'}">${esc(block||error)}</p>` : ''}</div>`;
  const draftOnly = ['edit','regenerate'].includes(mode) && revisionStartsDraft(active());
  const queued = mode === 'resend' && !!queueTarget(active());
  const label = draftOnly ? localText('Open as draft','另开草稿') : queued ? localText('Queue resend','排队重发') : revisionTitle(mode);
  const explanation = draftOnly ? localText('This version opens with a draft you can send.','新版会打开一份可发送的草稿。') : '';
  const footer = uiButton(pending ? tr('Close') : tr('Cancel'),'closeDialog')+
    uiButton(pending ? tr('Sending…') : label,'commitRevision',[],'primary',block?'disabled':'');
  return dialogMarkup(revisionTitle(mode),body+(explanation ? panelHint(explanation) : ''),footer);
}
function commitRevision() {
  if (!revisionDialog || revisionReason()) return;
  const {sessionID,messageID,mode,operationID,message} = revisionDialog;
  const expectedRevision = active().transcriptRevision;
  const predecessor = mode === 'resend' && queueTarget(active());
  if (predecessor) {
    const posted = send('message.queue',{sessionID,after:predecessor,itemID:operationID,text:message.text,
      ...attachmentPayload(list(message.attachments))});
    if (posted) { clearRevision(); render(); }
    return;
  }
  let restore;
  if (mode==='rewind' && revisionDialog.restoreMode && revisionDialog.restoreMode!=='chat') {
    restore=selectedRestore(revisionDialog);
    if (!restore || revisionDialog.result || revisionDialog.writing) return;
    if (revisionDialog.restoreMode==='files') { fileRestore(revisionDialog,restore); return; }
  }
  const edit = mode === 'edit' ? messageDraft('revision-prompt') : null;
  if (mode === 'edit' && !edit) return;
  const text = edit ? edit.text : mode === 'rewind' ? originalText(message) : message.text;
  revisionDialog.pending = true;
  const posted = send('conversation.revise',{sessionID,messageID,mode,operationID,expectedRevision,text,
    ...(['edit','regenerate'].includes(mode) && revisionStartsDraft(active()) ? {draftOnly:true} : {}),
    ...(restore?{restore}:{}),...attachmentPayload(edit?.files || [])});
  if (!posted && revisionDialog) { revisionDialog.pending=false; render(); }
}
function clearRevision() {
  if (revisionDialog) discardDrafts('revision:');
  revisionDialog = null;
}
function revisionFailure(action,message) {
  if (revisionDialog?.pending && ['conversation.revise','conversation','store.save'].includes(action)) {
    revisionDialog.error = message;
    revisionDialog.pending = false;
  }
  if (action === 'message.steer') pendingSteers.clear();
}
function reconcileRevisions() {
  indexVersions();
  if (revisionDialog && (list(state.conversationIntents).some(item=>item.id===revisionDialog.operationID) ||
    state.sessions.some(row=>row.fork?.revisionOperationID===revisionDialog.operationID))) clearRevision();
  for (const [id,item] of pendingSteers) {
    const turn = list(state.conversationIntents).find(job=>job.id===item.operationID && job.conversationID===id);
    const receipt = list(turn?.steers).find(note=>note.id === item.itemID);
    if (receipt?.status === 'accepted') clearSubmittedDraft(item);
    if ((receipt && receipt.status !== 'pending') || !turn || !operationUnresolved(turn)) pendingSteers.delete(id);
  }
}
function seedRewind() {
  const row = active(), fork = row?.fork;
  const prompt = document.getElementById('prompt');
  if (!prompt || !fork?.revisionOperationID || typeof fork.rewindDraft !== 'string' ||
      seededDrafts.has(fork.revisionOperationID) || row.messages?.length) return;
  seededDrafts.add(fork.revisionOperationID);
  if (!prompt.value) prompt.value = fork.rewindDraft;
}

const revisionGroups = new Map();
function indexVersions() {
  revisionGroups.clear();
  if (!state.sessions.some(row=>row.fork?.revisionMode)) return;
  const visible = new Map(state.sessions.filter(row=>!row.archived).map(row=>[row.id,row]));
  const children = new Map(), roots = [];
  for (const row of visible.values()) {
    const parent = row.fork?.revisionMode && visible.get(row.fork.parentSessionID);
    if (!parent) { roots.push(row); continue; }
    if (!children.has(parent)) children.set(parent,[]);
    children.get(parent).push(row);
  }
  const order = new Map(list(state.hatchReceipts).map((receipt,i)=>[receipt.childSessionID,i]));
  for (const root of roots) {
    if (!children.has(root)) continue;
    const versions = [root];
    for (const parent of versions) {
      for (const child of children.get(parent) || []) versions.push(child);
    }
    order.set(root.id,-1);
    versions.sort((a,b)=>(order.get(a.id)??Infinity)-(order.get(b.id)??Infinity));
    versions.forEach((item,i)=>revisionGroups.set(item,{versions,number:i+1}));
  }
}
function versionPicker(row) {
  const group = revisionGroups.get(row);
  if (!group) return '';
  const {versions,number} = group;
  const options = versions.map((item,i)=>{
    const label = i ? revisionTitle(item.fork.revisionMode) : localText('Original','原对话');
    const snippet = item.messages?.find(m=>m.role==='user')?.text || item.fork?.rewindDraft || baseConversationTitle(item);
    const name = 'V'+(i+1)+' · '+label+' · '+snippet.slice(0,80);
    return button(esc(name),'session.select',{id:item.id},{pressed:item===row,className:'version-link',label:name});
  }).join('');
  return `<details class="versions" data-detail-key="versions:${esc(row.id)}"><summary>${icon('branch')}${localText('Version','版本')} ${number} / ${versions.length}${icon('down')}</summary><div>${options}<small>${localText('Project files are shared','共用项目文件')}</small></div></details>`;
}
function revisionContext(session) {
  const fork = session.fork, prefix = list(fork.inheritedMessages);
  const detail = prefix.length ? `<details class="revision-prefix" data-detail-key="past:${esc(session.id)}" ${prefix.length<=6?'open':''}>
      <summary>${localText('Earlier messages','之前的对话')} · ${prefix.length}</summary>${messages(prefix,null)}</details>` : '';
  const label = fork.revisionMode === 'rewind' ? localText('Rewound to draft','已退回草稿') : revisionTitle(fork.revisionMode);
  return detail+`<div class="revision-origin">${icon('branch')}<span>${esc(label)} · ${localText('Shared files','共用项目文件')}</span>
    ${button(localText('Previous version','上一版'),'session.select',{id:fork.parentSessionID})}</div>`;
}
function steerBlock(row) {
  if (!row || !runningSubmit(row.id)?.canSteer || task() || questionFor(row.id) || pendingCommand(row.id))
    return tr('Wait for the current work to finish.');
  if (previewFiles(draftNodes.get('prompt:'+row.id)).length)
    return localText('Queue attachments for the next turn.','带附件的内容请排到下一轮。');
  if (pendingSteers.has(row.id) || pendingMainSend) return tr('Sending…');
  return executionBlockReason();
}
function steerButton(row) {
  if (!runningSubmit(row.id)?.canSteer || questionFor(row.id) || pendingCommand(row.id)) return '';
  const reason = steerBlock(row);
  const help = localText('Add text at the next step. Completed work stays in place.','在本轮下一步补充，已执行的操作会保留。');
  return uiButton(localText('Add now','现在补充'),'steerNow',[],'secondary steer-now',
    `title="${esc(reason || help)}" ${reason ? 'disabled' : ''}`);
}
function steerNow() {
  const row = active(), draft = messageDraft('prompt');
  if (!draft || draft.files.length || steerBlock(row)) return;
  const itemID = operationID(), turn = runningSubmit(row.id);
  pendingSteers.set(row.id,{...draft,operationID:turn.id,itemID});
  if (!send('message.steer',{sessionID:row.id,operationID:turn.id,itemID,text:draft.text})) {
    pendingSteers.delete(row.id);
    render();
  }
}
function steeringSummary(row) {
  const lastTurn = conversationOperations(row).filter(item=>item.kind==='submit' && item.conversationID===row?.id).at(-1);
  const notes = list(lastTurn?.steers);
  const receipt = notes.at(-1);
  if (!receipt) return '';
  const label = {
    pending:localText('Waiting for the next step','等待本轮接收'),
    accepted:localText('Included in this turn','本轮已接收'),
    missed:localText('Missed this turn. Your draft is still here.','错过本轮，内容仍在草稿里。'),
    unknown:localText('Unconfirmed. Check the result before sending again.','接收情况未知，请先核对结果。'),
  };
  const more = notes.map(note=>`<p><strong>${esc(label[note.status])}</strong> · ${esc(note.text)}</p>`).join('');
  const check = receipt.status === 'unknown' ? button(tr('Check status'),'conversation.reconcile',{operationID:lastTurn.id}) : '';
  return `<details class="steer-receipt ${receipt.status==='accepted'?'':'attention'}" data-detail-key="steer:${esc(lastTurn.id)}">
    <summary>${esc(label[receipt.status])} · ${esc(receipt.text.slice(0,45))}</summary>${more}${check}</details>`;
}
function queueOrder(item, index, session) {
  const move = direction => {
    const label = direction<0 ? localText('Move up','上移') : localText('Move down','下移');
    return button(icon(direction<0?'chevronUp':'down'),'queue.move',{sessionID:session.id,itemID:item.id,direction},
      {className:'secondary reorder-queue',label:label+' '+(index+1)});
  };
  return (index>0 ? move(-1) : '') + (index+1<session.followUps.items.length ? move(1) : '');
}
const revisionHandlers = {
  editPast:(id,m)=>openRevision(id,m,'edit'), resendPast:(id,m)=>openRevision(id,m,'resend'),
  rewindPast:(id,m)=>openRevision(id,m,'rewind'), regeneratePast:(id,m)=>openRevision(id,m,'regenerate'),
  commitRevision,copyToDraft,steerNow,
};
