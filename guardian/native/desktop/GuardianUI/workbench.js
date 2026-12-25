'use strict';

const benchStates = new Map();
const benchViews = new Map();
const benchTabs = new Map();
let benchNavigation = '';
let activeDrag = null;

function projectName(root) { return root?.split(/[\\/]/).filter(Boolean).at(-1) || localText('Workspace','工作区'); }
function benchKey(row) { return JSON.stringify([row?.id,row?.workspaceID,row?.workspacePath]); }
function benchEligible(row) { return row && !row.textOnly && !row.repairTicketID && !row.archived; }
function bench(row = active()) {
  if (!benchEligible(row)) return null;
  const key = benchKey(row);
  if (!benchStates.has(key)) {
    const root = row.workspacePath;
    const projectKey = root || row.id;
    if (!benchViews.has(projectKey)) benchViews.set(projectKey,{width:490,tab:'files',recent:[],visible:false});
    const pref = benchViews.get(projectKey);
    benchStates.set(key,{key,root,owner:connection.runtimeOwner,id:row.id,pref,open:pref.visible,
      folder:'',query:'',directory:null,scope:'turn',tab:pref.tab,seq:0});
  }
  return benchStates.get(key);
}
function isHere(item) {
  return !!item && item.owner===connection.runtimeOwner && benchStates.get(item.key)===item &&
    view==='chat' && item.key===benchKey(active());
}
function benchShown(item=bench()) { return isHere(item) && item.open && !task(); }
function resetBench() {
  for (const tab of benchTabs.values()) tab.reset?.();
  benchStates.clear();
  benchViews.clear();
  benchNavigation = '';
  activeDrag = null;
}
function reconcileBench() {
  const keys = new Set(state.sessions.filter(benchEligible).map(benchKey));
  for (const [key,item] of benchStates) if (!keys.has(key)) {
    for (const tab of benchTabs.values()) tab.dispose?.(item);
    benchStates.delete(key);
  }
  const target = view==='chat' ? active() : null;
  if (!benchEligible(target)) return;
  const item = bench(target);
  const newest = list(target.messages).at(-1);
  const stamp = [target.transcriptRevision,newest?.completion,!!state.runtimeStatuses?.[target.id]?.active].join('/');
  if (item.stamp !== stamp) {
    const refresh = !!item.stamp && !state.runtimeStatuses?.[target.id]?.active;
    item.stamp = stamp;
    if (refresh && benchShown(item)) benchTabs.get(item.tab)?.afterTurn?.(item);
  }
}
function projectError(code) {
  const reasons = {
    path:localText('This file is missing, private or outside the project.','文件不存在、受保护，或位于项目之外。'),
    changed:localText('The file or project changed. Refresh before continuing.','文件或项目已变化，请刷新后再操作。'),
    busy:localText('Wait for work in this folder to finish.','请等待此项目中正在进行的任务结束。'),
    git:localText('A local Git project with a commit is required.','请选择已有提交的本地 Git 项目。'),
    invalid:localText('Check your selection and try again.','请核对选择后重试。'),
    expired:localText('This snapshot expired. Refresh the preview.','记录已过期，请重新预览。'),
    limit:localText('This file or selection exceeds the preview limit.','文件或所选范围超出预览限制。'),
    storage:localText('Could not save the local record. Check disk space.','无法保存本地记录，请检查磁盘空间。'),
    unavailable:localText('The project is unavailable. Check the selected folder and connection.','项目暂时无法使用，请检查所选目录和连接。'),
  };
  return Object.hasOwn(reasons,code) ? reasons[code] : reasons.unavailable;
}
async function workspaceCall(item,method,params={}) {
  if (!isHere(item)) throw new Error('changed');
  const desktop = window.agrippaDesktop;
  const request = {sessionID:item.id,method,params};
  let result;
  try {
    result = await (desktop ? desktop.workspace(request) : window.webkit.messageHandlers.workspace.postMessage(request));
  } catch { throw new Error('unavailable'); }
  if (result?.error) throw new Error(result.error);
  if (result?.conversation_id !== item.id || (!isHere(item) && method!=='worktree')) throw new Error('changed');
  return result;
}
async function loadPanel(item,method,params,apply) {
  if (!isHere(item)) return;
  const seq = ++item.seq;
  item.error = '';
  item.loading = true;
  render();
  try {
    const reply = await workspaceCall(item,method,params);
    if (seq===item.seq) apply(reply);
  } catch(error) {
    if (seq===item.seq && isHere(item)) item.error=projectError(error.message);
  } finally {
    if (seq===item.seq) {
      item.loading=false;
      if (isHere(item)) render();
    }
  }
}
function switchBench(tab, force=false) {
  const item = bench(), spec = benchTabs.get(tab);
  if (!item || !spec) return;
  const previous = item.tab;
  const change = previous !== tab || !item.open || force;
  if (previous !== tab) benchTabs.get(previous)?.hide?.(item);
  item.tab = item.pref.tab = tab;
  item.open = item.pref.visible = true;
  if (task()) { send('task.closePane'); return; }
  if (change) {
    item.seq++;
    item.loading = false;
    item.error = '';
    item.message = '';
    spec.activate?.(item,force);
  }
  render();
}
function toggleBench() {
  const item = bench();
  if (!item) return;
  if (benchShown(item)) closeBench();
  else switchBench(item.tab);
}
function closeBench() {
  const item = bench();
  if (!item) return;
  item.open = item.pref.visible = false;
  benchTabs.get(item.tab)?.hide?.(item);
  render();
  (document.getElementById('prompt') || document.querySelector('.bench-toggle'))?.focus({preventScroll:true});
}
function benchToggle(row) {
  if (!benchEligible(row)) return '';
  const shown = benchShown(bench(row));
  const label = shown ? localText('Hide workspace','收起工作区') : localText('Workspace','工作区');
  return uiButton(icon('panel')+'<span>'+label+'</span>','toggleBench',[],'secondary bench-toggle',
    `aria-expanded="${shown}" ${tip(label)}`);
}
function chooseProjectButton(item,label) {
  const row = active();
  const create = !!(row.canonicalBinding || row.messages.length || row.fork || row.logicalSessionID);
  const explanation = create ? localText('Opens a new chat for this folder.','所选目录会在新对话里打开。') : '';
  return button(icon('folder') + label,'conversation.workspace',{sessionID:row.id,...(create?{create}: {})},
    {className:'secondary bench-choose',reason:executionBlockReason(),label:explanation || label});
}
function noProject(item) {
  const row = active();
  const text = row.messages.length || row.canonicalBinding ?
    localText('A new chat will use the folder you choose. This conversation stays here.','选择文件夹后会打开一条新对话，当前聊天会保留。') :
    localText('Choose a folder to browse local files and review changes beside this chat.','选择一个文件夹，在这里浏览文件、查看改动。');
  return `<div class="bench-empty">${icon('folder')}<strong>${localText('Open a project','打开项目')}</strong><p>${text}</p>
    ${chooseProjectButton(item,tr('Choose project folder'))}</div>`;
}
function benchWidth(item) {
  const sidebar = innerWidth<=620 || sidebarFolded ? 0 : innerWidth<=780 ? 190 : innerWidth<=1100 ? 208 : 236;
  const available = innerWidth - sidebar;
  return Math.min(Math.max(340,item.pref.width),Math.max(340,available-375));
}
function benchContainer(item) {
  return benchShown(item) ? `has-bench` : '';
}
function benchNotice(item) {
  const asking = questionFor(item.id);
  if (!asking && !pendingCommand(item.id)) return '';
  const label = asking ? localText('Answer question','等你回答') : tr("Review pending command");
  const title = conversationTitle(active());
  return uiButton(icon(asking?'question':'lock')+`<strong>${esc(label)}</strong><span>${esc(title)}</span>`+icon('next'),
    'returnToTurn',[],'bench-attention',tip(label+' · '+title));
}
function returnToTurn() {
  if (innerWidth<=980) closeBench();
  if (questionFor(active()?.id)) focusQuestion();
  else if (pendingCommand(active()?.id)) showTurn();
}
function benchMarkup(item) {
  if (!benchShown(item)) return '';
  const spec = benchTabs.get(item.tab);
  if (!spec) return '';
  const tabs = [...benchTabs].map(([key,tab])=>{
    const name = tab.name();
    return uiButton(icon(tab.icon)+`<span>${name}</span>`,'switchBench',[key],'bench-tab',
      `aria-pressed="${key===item.tab}" ${tip(name)}`);
  }).join('');
  const error = item.error ? `<div class="bench-error" role="alert"><span>${esc(item.error)}</span>
    ${uiButton(localText('Refresh','刷新'),'switchBench',[item.tab,true])}</div>` : '';
  const status = item.loading ? `<div class="bench-loading" role="status">${localText('Loading…','正在读取…')}</div>` : '';
  const body = !item.root && !spec.independent ? noProject(item) : spec.markup(item);
  return `<aside class="workbench" aria-label="${localText('Workspace','工作区')}">
    <div class="bench-resize" role="separator" tabindex="0" aria-label="${localText('Resize workspace','调整工作区宽度')}" aria-orientation="vertical" aria-valuenow="${benchWidth(item)}"></div>
    <header class="bench-bar"><nav data-scroll-key="workspace-tabs" aria-label="${localText('Workspace tabs','工作区页签')}">${tabs}</nav>${uiButton(icon('close'),'closeBench',[],'secondary bench-close',tip(localText('Hide workspace','收起工作区')))}</header>
    ${benchNotice(item)}${error}${status}<div class="bench-body" aria-busy="${!!item.loading}">${body}</div>
  </aside>`;
}
function syncBench() {
  const item = bench();
  const shown = benchShown(item);
  const chat = document.querySelector('.chat');
  if (chat) chat.inert = !!shown && innerWidth<=980;
  const next = shown ? item.id + '/' + item.tab + '/' + item.root : '';
  const changed = benchNavigation !== next;
  benchNavigation = next;
  for (const [name,tab] of benchTabs) {
    const live = shown && item.tab === name;
    tab.mount?.(live ? item : null);
    if (live && changed && !item.loading && !item.error && (!tab.ready || !tab.ready(item))) {
      requestAnimationFrame(()=>{
        if (benchNavigation===next && isHere(item) && !item.loading && !item.error) tab.activate?.(item,false);
      });
    }
  }
}
function resizeBench(width) {
  const item = bench();
  if (!benchShown(item)) return;
  item.pref.width = width;
  item.pref.width = benchWidth(item);
  const node = document.querySelector('.has-bench');
  node?.style.setProperty('--bench-width',item.pref.width+'px');
  node?.querySelector('.bench-resize')?.setAttribute('aria-valuenow',item.pref.width);
}
document.addEventListener('pointerdown',event=>{
  if (!event.target.closest?.('.bench-resize') || event.button!==0) return;
  const item = bench();
  activeDrag={start:event.clientX,width:benchWidth(item),id:item.id};
  event.preventDefault();
  document.body.classList.add('resizing-bench');
});
document.addEventListener('pointermove',event=>{
  if (activeDrag && activeDrag.id===active()?.id) resizeBench(activeDrag.width + activeDrag.start - event.clientX);
});
function endBenchResize() {
  if (!activeDrag) return;
  activeDrag=null;
  document.body.classList.remove('resizing-bench');
}
document.addEventListener('pointerup',endBenchResize);
document.addEventListener('pointercancel',endBenchResize);
window.addEventListener?.('blur',endBenchResize);
window.addEventListener?.('resize',()=>{
  const item=bench();
  updateTurnJump();
  if (benchShown(item)) syncBench();
  if (benchShown(item)) document.querySelector('.has-bench')?.style.setProperty('--bench-width',benchWidth(item)+'px');
});
function benchKeyboard(event) {
  if (view!=='chat' || !bench() || document.querySelector('.confirm-card')) return false;
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase()==='l' && !task()) {
    if (!visiblePanel(bench(),'browser')) switchBench('browser');
    focusWebAddress();return true;
  }
  if (event.ctrlKey && !event.shiftKey && (event.code==='Backquote' || event.key==='`')) {
    toggleTerminal(); return true;
  }
  if (event.target.closest?.('.bench-resize') && ['ArrowLeft','ArrowRight'].includes(event.key)) {
    resizeBench(benchWidth(bench())+(event.key==='ArrowLeft'?28:-28)); return true;
  }
  if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase()==='p') {
    findProjectFile(); return true;
  }
  if (event.key==='Escape' && (headerExpanded() || openMenu || hierarchyPopoverOpen)) return false;
  if (event.key==='Escape' && benchShown() && (innerWidth<=980 || event.target.closest?.('.workbench'))) {
    closeBench();return true;
  }
  if (event.key==='Enter' && event.target.id==='project-search') {
    document.querySelector('.file-entries .project-row')?.click();
    return true;
  }
  return false;
}
const benchHandlers = {switchBench,toggleBench,closeBench,returnToTurn};

function headerExpanded() {
  return document.querySelector('.versions')?.open || document.querySelector('.session-sync')?.open;
}
document.addEventListener('toggle',event=>{
  if (event.target.classList?.contains('versions') || event.target.classList?.contains('session-sync')) syncBench();
},true);
function visiblePanel(item,tab) {
  return !!item && benchShown(item) && item.tab===tab && !document.querySelector('.confirm-card') &&
    !(sidebarOpen && innerWidth<=620) && !headerExpanded();
}

async function panelRequest(channel,item,op,fields={}) {
  const input={sessionID:item.id,op,...fields};
  const desktop=window.agrippaDesktop;
  try {
    const reply=await (desktop ? desktop[channel](input) : window.webkit.messageHandlers[channel].postMessage(input));
    return reply || {error:'unavailable'};
  } catch {
    return {error:'unavailable'};
  }
}
function panelButton(name,action,label,disabled=false,args=[]) {
  return uiButton(icon(name),action,args,'secondary bench-icon',tip(label)+(disabled?' disabled':''));
}
