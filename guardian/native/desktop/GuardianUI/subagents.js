'use strict';

let subagentPoll;
let watchedSubagents;

function loadSubagents(item) {
  const id = item.subagentID;
  return loadPanel(item, 'subagents', id ? {subagent_id:id} : {}, reply => { item.subagents = reply; });
}

function showSubagent(id) {
  const item = bench();
  if (!benchShown(item) || item.tab !== 'subagents') return;
  item.subagentID = id;
  item.subagents = null;
  loadSubagents(item);
}

function subagentMarkup(item) {
  const data = item.subagents;
  const selected = list(data?.subagents).find(agent => agent.id === item.subagentID);
  const heading = selected ? benchControl('back',localText('All subagents','所有子代理'),'showSubagent',[null]) : icon('branch');
  const refresh = benchControl('refresh',localText('Refresh','刷新'),'switchBench',['subagents',true]);
  const status = {running:localText('Running','进行中'),finished:localText('Finished','已结束'),stopped:localText('Stopped','已停止')};
  const title = agent => agent.title || agent.model || localText('Subagent','子代理');
  const rows = list(data?.subagents).map(agent => uiButton(
    icon('branch') + `<span>${esc(title(agent))}<small>${esc(status[agent.status] || '')}</small></span>`,
    'showSubagent',[agent.id],'project-row')).join('');
  const messages = list(data?.messages).map(message => `<article class="subagent-message">
    <strong>${message.role === 'user' ? localText('Task','任务') : localText('Subagent','子代理')}</strong>
    <div>${esc(message.text)}</div></article>`).join('');
  const hint = selected ? localText('No messages yet.','还没有消息。') : localText('No subagents in this conversation.','此对话没有子代理。');
  return `<div class="pane-toolbar">${heading}<strong>${esc(selected ? title(selected) : localText('Subagents','子代理'))}</strong>${refresh}</div>
    <div class="pane-scroll" data-scroll-key="subagents:${esc(item.id)}:${esc(item.subagentID || '')}">
    ${(selected ? messages : rows) || (data ? panelHint(hint) : '')}${data?.truncated ? panelHint(localText('Showing recent messages.','仅显示近期消息。')) : ''}</div>`;
}

benchTabs.set('subagents',{
  name:()=>localText('Subagents','子代理'),icon:'branch',independent:true,
  markup:subagentMarkup, ready:item=>!!item.subagents, activate:loadSubagents,
  afterTurn:loadSubagents,
  mount(item) {
    if (watchedSubagents === item) return;
    if (subagentPoll != null) clearTimeout(subagentPoll);
    watchedSubagents = item;
    if (!item) return;
    const poll = async () => {
      if (watchedSubagents !== item) return;
      if (visiblePanel(item,'subagents') && !item.loading && state.runtimeStatuses?.[item.id]?.active) {
        const seq = item.seq, id = item.subagentID;
        try {
          const reply = await workspaceCall(item,'subagents',id ? {subagent_id:id} : {});
          if (visiblePanel(item,'subagents') && seq===item.seq &&
              JSON.stringify(reply)!==JSON.stringify(item.subagents)) {
            item.subagents = reply;
            render();
          }
        } catch { /* The next refresh can recover after a runtime reconnect. */ }
      }
      if (watchedSubagents === item) subagentPoll = setTimeout(poll,2000);
    };
    subagentPoll = setTimeout(poll,2000);
  },
});
const subagentHandlers = {showSubagent};
