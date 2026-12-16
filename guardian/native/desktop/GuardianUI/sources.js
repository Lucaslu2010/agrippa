'use strict';

const draftSources = new Map();

function canReviewSources(row) {
  return benchEligible(row) && (!row.logicalSessionID || row.canonicalBinding);
}
function sourceList(row) {
  if (!canReviewSources(row)) return [];
  const sources=[];
  const eligible=item=>item.owner!=null && item.owner===connection.runtimeOwner;
  if (!row.fork && !row.canonicalParentID) {
    if (state.capabilities?.memory) for (const m of list(state.memories).filter(eligible).slice(0,200))
      sources.push({kind:'memory',id:m.id,text:m.text});
    if (state.capabilities?.skills) for (const s of list(state.skills).filter(s=>s.enabled && eligible(s)).slice(0,200))
      sources.push({kind:'skills',id:s.id,text:s.name+'\n'+s.content});
  }
  for (const m of list(row.messages)) {
    if (m.role==='system' && !m.summaryTurnID && (m.handoff || m.pendingSummaryID))
      sources.push({kind:'summaries',id:m.pendingSummaryID || m.id,text:m.text});
  }
  return sources;
}
function selectedSources(row,sources) {
  const allowed=draftSources.get(row.id);
  const selected={memory:[],skills:[],summaries:[]};
  for (const {kind,id} of sources) if (!allowed || allowed[kind].includes(id)) selected[kind].push(id);
  return selected;
}
function sourcePayload(row,queueing) {
  if (!canReviewSources(row)) return {};
  if (!draftSources.has(row.id) && !queueing) return {};
  const sources=sourceList(row);
  if (!sources.length && !draftSources.has(row.id)) return {};
  return {contextSelection:selectedSources(row,sources)};
}
function reconcileSources() {
  const open=new Set(state.sessions.filter(canReviewSources).map(s=>s.id));
  for (const id of draftSources.keys()) if (!open.has(id)) draftSources.delete(id);
  if (projectDialog?.kind==='sources' && (view!=='chat' || active()?.id!==projectDialog.sessionID || !open.has(projectDialog.sessionID))) projectDialogClosed();
}
function sourceReceipt(message) {
  if (message.role!=='system' || !message.pendingSummaryID && !message.handoff) return '';
  if (!message.summaryTurnID) return localText(' · Available for the next turn',' · 下轮可用');
  const job=list(state.conversationIntents).find(item=>item.id===message.summaryTurnID);
  if (!job) return '';
  if (job.status==='complete') return localText(' · Included',' · 已带入');
  if (job.status==='failed') return localText(' · Included in an interrupted turn',' · 已带入中断的任务');
  return job.status==='unknown' ? localText(' · Check delivery',' · 待核对') : localText(' · Sending with this turn',' · 随本轮发送中');
}
function sourceUsage(row) {
  const value=state.contextUsage?.[row.id];
  if (!value || !Number.isSafeInteger(value.used) || value.used<=0 || !Number.isSafeInteger(value.limit) || value.limit<=0) return;
  const ratio=Math.round(100*value.used/value.limit);
  const prefix=value.estimated ? localText('~','约 ') : '';
  return {...value,percent:prefix+(ratio?Math.min(100,ratio):'<1')+'%'};
}
function sourceCount(row,files) {
  if (!canReviewSources(row)) return '';
  const sources=sourceList(row);
  const local=files.filter(f=>f.path).length;
  const total=local+sources.length;
  const picked=Object.values(selectedSources(row,sources)).reduce((n,ids)=>n+ids.length,local);
  const usage=sourceUsage(row);
  if (!total && !usage && !draftSources.has(row.id)) return '';
  const label=usage && !total && !draftSources.has(row.id) ? localText('Last context','上轮上下文')+' · '+esc(usage.percent) :
    localText('Sources','本轮资料')+' · '+picked+(total>picked?'/'+total:'');
  return uiButton(icon('outputs')+label,'showSources',[],'source-count'+(total>picked?' custom':''),
    'aria-haspopup="dialog" '+(pendingMainSend?.sessionID===row.id?'disabled':''));
}
function showSources() {
  const row=active();
  if (!canReviewSources(row) || pendingMainSend?.sessionID===row.id) return;
  rememberFocus();
  projectDialog={kind:'sources',sessionID:row.id,expanded:new Set()};
  render();
  document.querySelector('[data-call="closeDialog"]')?.focus();
}
function sourceSession() {
  const row=active();
  return projectDialog?.kind==='sources' && projectDialog.sessionID===row?.id && canReviewSources(row) &&
    pendingMainSend?.sessionID!==row.id ? row : null;
}
function toggleSource(kind,id) {
  const row=sourceSession();
  if (!row) return;
  const sources=sourceList(row);
  if (!sources.some(s=>s.kind===kind && s.id===id)) return;
  const selection=selectedSources(row,sources);
  const ids=selection[kind], index=ids.indexOf(id);
  if (index<0) ids.push(id);
  else ids.splice(index,1);
  draftSources.set(row.id,selection);
  render();
}
function chooseSources(all) {
  const row=sourceSession();
  if (!row) return;
  if (all) draftSources.delete(row.id);
  else draftSources.set(row.id,{memory:[],skills:[],summaries:[]});
  render();
}
function expandSource(key) {
  if (!sourceSession()) return;
  const expanded=projectDialog.expanded;
  if (!expanded.delete(key)) expanded.add(key);
  render();
}
function removeSourceFile(index) {
  if (!sourceSession()) return;
  removePastedFile('prompt',index);
  document.querySelector('[data-call="closeDialog"]')?.focus();
}
function sourceRow(source,checked,oversize) {
  const {kind,id,text}=source, key=kind+':'+id;
  const long=text.length>130 || text.split('\n').length>3;
  const expanded=projectDialog.expanded.has(key);
  const label=long && !expanded ? text.slice(0,125).split('\n').slice(0,3).join('\n').trimEnd()+'…' : text;
  const control=uiButton(`<span class="source-check">${checked?icon('check'):''}</span><span>${esc(label)}</span>`,
    'toggleSource',[kind,id],'source-option',`aria-pressed="${checked}"`);
  const more=long ? uiButton(expanded?localText('Show less','收起'):localText('Show more','展开全文'),'expandSource',[key],
    'source-expand',`aria-expanded="${expanded}"`) : '';
  const warning=oversize ? `<span class="source-warning">${localText('Too long to include','超出本轮容量，将跳过')}</span>` : '';
  return `<div class="source-row">${control}${more}${warning}</div>`;
}
function sourceDialog() {
  const row=active(), sources=sourceList(row), selected=selectedSources(row,sources);
  const files=previewFiles(draftNodes.get('prompt:'+row.id));
  const encoder=new TextEncoder();
  let budget=32000;
  const groups={memory:localText('Memory','记忆'),skills:localText('Skills','技能'),summaries:localText('Summaries','摘要')};
  const sections=Object.entries(groups).map(([kind,title])=>{
    const items=sources.filter(s=>s.kind===kind);
    if (!items.length) return '';
    const choices=items.map(item=>{
      const checked=selected[kind].includes(item.id);
      const size=checked && kind!=='summaries' ? encoder.encode(item.text).length : 0;
      const oversize=size>budget;
      if (!oversize) budget-=size;
      return sourceRow(item,checked,oversize);
    }).join('');
    return `<h3>${title}<span>${selected[kind].length} / ${items.length}</span></h3>${choices}`;
  }).join('');
  const attachments=files.map((file,i)=>file.path?`<div class="source-file">${icon('file')}<bdi>${esc(file.path)}</bdi>
    ${uiButton(icon('close'),'removeSourceFile',[i],'file-remove',tip(tr('Remove file')+' '+file.name))}</div>`:'').join('');
  const hint=localText('These choices apply to your next message on this computer. Skipped summaries stay available. Earlier conversation stays in context.',
    '只影响这台电脑的下一条消息。未选的摘要会留到下次，已有对话记录仍会保留。');
  const usage=sourceUsage(row);
  const reading=usage ? `<div class="source-usage"><strong>${localText('Last request','上次请求')} · ${esc(usage.percent)}</strong>
    <span>${usage.used.toLocaleString()} / ${usage.limit.toLocaleString()} tokens</span>
    <small>${usage.estimated?localText('Estimated','估算'):localText('Reported','服务商返回')}</small></div>` : '';
  const body=`<div class="source-list" data-scroll-key="sources:${esc(row.id)}"><p class="caption">${hint}</p>${reading}
    ${attachments?`<h3>${localText('File paths','文件路径')}</h3>${attachments}`:''}
    ${sections||(!attachments?`<p>${localText('No extra sources.','没有额外资料。')}</p>`:'')}</div>`;
  const any=Object.values(selected).some(ids=>ids.length);
  const select=sources.length ? uiButton(any?localText('Deselect all','取消全选'):localText('Select all','全部勾选'),'chooseSources',[!any]) : '';
  return dialogMarkup(localText('Sources for this turn','本轮资料'),body,select+uiButton(localText('Done','完成'),'closeDialog',[],'primary'));
}
const sourceHandlers={showSources,toggleSource,chooseSources,expandSource,removeSourceFile};
