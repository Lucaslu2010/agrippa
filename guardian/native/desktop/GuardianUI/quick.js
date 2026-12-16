'use strict';

let quick=null;
function shortcut(key) {return (window.agrippaDesktop?'Ctrl+':'⌘')+key;}
function quickButton(row) {
  if (!benchEligible(row) || task()) return '';
  return uiButton(icon('shortcuts'),'showQuick',[],'secondary quick-toggle',
    tip(localText('Quick actions','快捷操作')+' · '+shortcut('K')));
}
function showQuick() {
  if (view!=='chat' || task() || !bench() || document.querySelector('.confirm-card')) return;
  rememberFocus();
  openMenu=null;
  hierarchyPopoverOpen=false;
  quick={id:active().id,query:'',index:0};
  render();
  document.getElementById('quick-search')?.focus();
}
function quickOptions() {
  const row=active();
  if (!quick || row?.id!==quick.id) return [];
  const options=[];
  const add=(key,symbol,en,zh,run,hotkey='')=>{
    const label=localText(en,zh);
    if ((en+' '+zh).toLowerCase().includes(quick.query.trim().toLowerCase())) options.push({key,symbol,label,run,hotkey});
  };
  if (questionFor(row.id)) add('question','question','Answer the current question','回答当前问题',()=>{
    if (innerWidth<=980 && benchShown()) closeBench();
    focusQuestion();
  });
  if (!questionFor(row.id) && !pendingCommand(row.id) && !cancellingTurn(row.id) && list(state.plans?.[row.id]?.todos).length) add('plan','check','View plan','查看计划',()=>{
    if (innerWidth<=980 && benchShown()) closeBench();
    const details=document.querySelector('.thread .turn-progress details');
    if (details) {
      details.open=true;
      details.scrollIntoView?.({block:'center'});
      details.querySelector('summary')?.focus({preventScroll:true});
    }
  });
  if (canReviewSources(row)) add('sources','outputs','Review sources for this turn','查看本轮资料',showSources);
  add('files','folder','Find a project file','查找项目文件',findProjectFile,shortcut('P'));
  add('changes','changes','Review this turn','查看本轮改动',()=>{
    const item=bench();
    item.scope='turn';item.operation=null;item.changePath=null;
    switchBench('changes',true);
  });
  add('terminal','terminal','Open terminal','打开终端',()=>{switchBench('terminal');bench()?.shell?.term?.focus();},'Ctrl+`');
  add('page','browser','Open browser','打开内置浏览器',()=>{switchBench('browser');focusWebAddress();},shortcut('L'));
  add('results','outputs','Find project results','查看项目成果',()=>switchBench('outputs'));
  if (row.workspacePath) {
    add('history','history','Recovery history','查看恢复记录',showRecoveryHistory);
    add('worktree','branch','New Git worktree…','新建独立工作区…',prepareWorktree);
  }
  const message=list(row.messages).findLast(m=>revisable(row,m));
  if (message && !revisionBlock(row,'edit')) add('edit','edit','Edit last message…','编辑上一条消息…',()=>openRevision(row.id,message.id,'edit'));
  if (message && !revisionBlock(row,'rewind')) add('rewind','rewind','Rewind to last message…','回到上一条消息…',()=>openRevision(row.id,message.id,'rewind'));
  add('focus','compose','Return to message','回到输入框',()=>{
    if (innerWidth<=980 && benchShown()) closeBench();
    document.getElementById('prompt')?.focus();
  });
  return options;
}
function quickItems() {
  const options=quickOptions();
  quick.index=Math.max(0,Math.min(quick.index,options.length-1));
  const html=options.map(({key,symbol,label,hotkey},index)=>
    uiButton(icon(symbol)+`<span>${esc(label)}</span>${hotkey?`<kbd>${esc(hotkey)}</kbd>`:''}`,
      'runQuick',[key],'quick-item',`id="quick-${index}" role="option" tabindex="-1" aria-selected="${quick.index===index}"`)).join('');
  return html || `<p class="bench-hint">${localText('No matching actions','没有匹配的操作')}</p>`;
}
function quickMarkup() {
  const label=localText('Quick actions','快捷操作');
  const list=quickItems();
  return `<div class="confirm-scrim"><section class="confirm-card quick-card" role="dialog" aria-modal="true" aria-label="${label}">
    <div>${icon('search')}<input id="quick-search" role="combobox" aria-expanded="true" aria-controls="quick-list" autocomplete="off"
      aria-activedescendant="quick-${quick.index}" value="${esc(quick.query)}" aria-label="${label}" placeholder="${localText('Search actions…','搜索操作…')}">
      ${uiButton('Esc','closeDialog',[],'secondary',tip(localText('Close','关闭')))}</div>
    <div id="quick-list" data-scroll-key="quick" role="listbox" aria-label="${label}">${list}</div></section></div>`;
}
function refreshQuick() {
  const results=document.getElementById('quick-list');
  if (!results || !quick) return;
  results.innerHTML=quickItems();
  const id='quick-'+quick.index;
  const search=document.getElementById('quick-search');
  if (document.getElementById(id)) search.setAttribute('aria-activedescendant',id);
  else search.removeAttribute('aria-activedescendant');
  document.getElementById(id)?.scrollIntoView?.({block:'nearest'});
}
function runQuick(key) {
  const chosen=quickOptions().find(item=>item.key===key);
  closeDialog();
  chosen?.run();
}
function quickKeyboard(event) {
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase()==='k') {
    if (quick) closeDialog();
    else if (!document.querySelector('.confirm-card') && view==='chat' && !task() && bench()) showQuick();
    else return false;
    return true;
  }
  if (!quick || event.target.id!=='quick-search') return false;
  if (!['ArrowUp','ArrowDown','Enter'].includes(event.key)) return false;
  const options=quickOptions();
  if (!options.length) return true;
  if (event.key==='Enter') runQuick(options[quick.index]?.key);
  else {
    quick.index=(quick.index+options.length+(event.key==='ArrowDown'?1:-1))%options.length;
    refreshQuick();
  }
  return true;
}
document.addEventListener('input',event=>{
  if (event.target.id!=='quick-search' || !quick || composing) return;
  quick.query=event.target.value;
  quick.index=0;
  refreshQuick();
});
