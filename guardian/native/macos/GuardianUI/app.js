'use strict';

// One render coordinator. Components return markup; event delegation is bound
// once. Draft controls are moved, not serialized, across native state pushes.
let openMenu = null;
let menuPoint = { x: 8, y: 8 };
let sidebarOpen = false;
let sessionSearch = '';
let sideTaskDraftOpen = false;
let hierarchyPopoverOpen = false;
let pendingDeleteSessionID = null;
let awaitingDeletedSessionID = null;
let pendingArchiveFocusID = null;
let editor = null;
let confirmProviderID = null;
let returnFocus = null;
let composing = false;
let renderDeferred = false;
const draftNodes = new Map();
const scrollPositions = new Map();

function sessionBadge(session) {
  return session.repairTicketID ? 'Isolated repair' : session.logicalSessionID ? 'Sync enabled' : 'Local';
}
function sessionRow(session) {
  const selected = session.id === state.selectedSessionID;
  return `<div class="session-row" data-session-id="${esc(session.id)}"><button type="button" class="session ${selected ? 'selected' : ''}" aria-current="${selected ? 'page' : 'false'}" ${actionAttrs('session.select', { id: session.id })}><span class="name">${session.pinned ? '<span aria-label="Pinned">◆ </span>' : ''}${esc(session.title || 'Untitled')}</span><span class="session-state">${sessionBadge(session)}</span></button>${uiButton('…', 'openSessionMenu', [session.id], 'ellipsis', `${tip('Conversation actions')} aria-haspopup="menu" aria-expanded="${openMenu === session.id}"`)}</div>`;
}
function taskRow(item) {
  const parent = state.sessions.find(session => session.id === item.sessionID && !session.archived);
  if (!parent) return '';
  return `<button type="button" class="session ${item.id === state.selectedSideTaskID && item.sessionID === state.selectedSessionID ? 'selected' : ''}" ${actionAttrs('task.select', { id: item.id })}><span class="name">${esc(item.title)}</span><span class="session-state">${esc(item.state)} · ${esc(parent.title)}</span></button>`;
}
function sidebar() {
  const query = sessionSearch.toLocaleLowerCase();
  const matches = session => !query || String(session.title || '').toLocaleLowerCase().includes(query);
  const visible = state.sessions.filter(session => !session.archived && matches(session));
  const archived = state.sessions.filter(session => session.archived && matches(session));
  const tasks = state.sideTasks.filter(item => !query || String(item.title || '').toLocaleLowerCase().includes(query));
  const status = connectionStatus();
  return `<aside class="sidebar" aria-label="Conversations"><div class="brand"><strong>Guardian</strong>${uiButton('Close', 'toggleSidebar', [], 'secondary mobile-only')}</div>
    ${button('New conversation', 'session.new', {}, { className: 'primary new', reason: transitionPending() ? 'Wait for the mode change.' : '' })}
    ${uiButton('Settings', 'openView', ['settings', 'connection'], 'navbtn', view === 'settings' ? 'aria-current="page"' : '')}
    <label class="search-label" for="session-search">Search conversations</label><input class="search" id="session-search" type="search" data-draft="session-search" placeholder="Search…" value="${esc(sessionSearch)}">
    <div class="session-list" data-scroll-key="sidebar">
      ${visible.some(session => session.pinned) ? `<h2 class="list-heading">Pinned</h2>${visible.filter(session => session.pinned).map(sessionRow).join('')}` : ''}
      <h2 class="list-heading">Conversations</h2>${visible.filter(session => !session.pinned).map(sessionRow).join('') || '<p class="sidebar-empty">No matching conversations</p>'}
      ${tasks.length ? `<h2 class="list-heading">Side tasks</h2>${tasks.map(taskRow).join('')}` : ''}
      ${archived.length ? `<h2 class="list-heading">Archived</h2>${archived.map(sessionRow).join('')}` : ''}
    </div>
    <button type="button" class="connection-summary" ${callAttrs('openView', ['settings', 'connection'])}><strong>${isConnectedMode() ? 'Connected mode' : 'Local only'}</strong><span>${isConnectedMode() ? status.label : 'This device · model APIs separate'}</span><span class="caption">${transitionPending() ? 'Mode change pending' : 'Connection settings'}</span></button>
  </aside>`;
}
function sidebarToggle() { return uiButton('Conversations', 'toggleSidebar', [], 'secondary mobile-only', 'aria-label="Open conversation sidebar"'); }
function executionBlockReason() {
  if (transitionPending()) return 'Wait for the mode transition before starting work.';
  if (isConnectedMode() && !connection.agrippa?.account?.id) return 'Sign in to Agrippa, or switch to Local only, before starting work in this mode.';
  return '';
}
function sessionSyncSummary(session) {
  if (!session) return '';
  const metadata = list(connection.guardian?.sessions).find(item => item.logical_session_id === session.logicalSessionID);
  const reason = enableSyncReason();
  return `<div class="session-sync"><span class="badge">${sessionBadge(session)}</span><span class="caption">${session.repairTicketID ? 'Changes are isolated from the active extension.' : session.logicalSessionID ? `Last committed revision: ${esc(metadata?.revision ?? 'not reported')}. Pending edits and live processes may not transfer.` : 'Only on this device. Sign-in does not enroll this conversation.'}</span>${!session.logicalSessionID && !session.repairTicketID ? button('Enable sync', 'guardian.enableSync', {}, { reason, label: 'Enable sync for this conversation' }) : ''}${!session.logicalSessionID && reason ? `<span class="disabled-reason">${esc(reason)}</span>` : ''}</div>`;
}
function chat() {
  const session = active(), side = task(), blocked = executionBlockReason();
  const open = list(state.openSessionIDs || [session?.id]).map(id => state.sessions.find(item => item.id === id && !item.archived)).filter(Boolean);
  const tabs = open.map(item => `<div class="tab ${item.id === session?.id ? 'active' : ''}"><button type="button" class="tab-label" ${actionAttrs('session.select', { id: item.id })} ${item.id === session?.id ? 'aria-current="page"' : ''}>${esc(item.title || 'Untitled')}</button>${button('×', 'session.closeTab', { id: item.id }, { className: 'tab-close', label: `Close ${item.title || 'conversation'} tab` })}</div>`).join('');
  const draft = sideTaskDraftOpen ? `<div class="side-task-draft"><label for="side-task-title">New side task</label><input id="side-task-title" data-draft="task-title:${esc(session?.id || 'new')}" placeholder="Describe the parallel task"><div class="row-actions">${uiButton('Cancel', 'cancelTaskDraft')}${uiButton('Start task', 'createSideTask', [], 'primary', blocked ? `disabled title="${esc(blocked)}"` : '')}</div></div>` : '';
  return `<main class="workspace">
    <header class="workspace-header tabs">${sidebarToggle()}${tabs || '<strong class="untitled-tab">Conversation</strong>'}${side ? `<div class="tab side-tab"><span class="tab-label">Side task: ${esc(side.title)}</span>${button('×', 'task.closePane', {}, { className: 'tab-close', label: 'Close side task pane' })}</div>` : ''}</header>
    <div class="content ${side ? 'has-side' : ''}">
      <section class="chat" aria-label="Conversation">
        <div class="thread" data-scroll-key="thread:${esc(session?.id || 'new')}" data-follow="true">${sessionSyncSummary(session)}${list(state.pendingApprovals).map(safetyApprovalCard).join('')}${session?.messages?.length ? messages(session.messages, session.id) : `<div class="empty"><h1>What are we working on?</h1><p>Start a conversation or run a focused side task beside it.</p>${!state.modelHierarchy.length ? uiButton('Choose an execution model', 'openView', ['settings', 'models'], 'primary') : ''}</div>`}</div>
        <div class="composer-wrap">${hierarchyPopoverOpen ? hierarchyPreview() : ''}
          ${blocked ? `<div class="composer-block notice warning"><span>${esc(blocked)}</span>${uiButton('Connection settings', 'openView', ['settings', 'connection'])}</div>` : ''}
          <div class="composer"><label class="sr-only" for="prompt">Message Guardian</label><textarea id="prompt" data-draft="prompt:${esc(session?.id || 'new')}" rows="2" placeholder="Message Guardian"></textarea>
            <div class="composer-actions"><div class="row-actions">${uiButton('Agent', 'openView', ['settings', 'agent'], 'secondary', tip('Global agent settings'))}${uiButton('Models', 'toggleHierarchyPreview', [], 'secondary', `aria-expanded="${hierarchyPopoverOpen}"`)}${uiButton('Side task', 'startTask', [], 'secondary', blocked ? `disabled title="${esc(blocked)}"` : '')}</div>${uiButton('Send', 'sendMain', [], 'primary send', blocked ? `disabled title="${esc(blocked)}"` : '')}</div>${draft}
            <div class="composer-meta"><span>${state.modelHierarchy.length ? 'Execution route configured' : 'No execution model selected'}</span><span>Enter to send · Shift+Enter for a new line</span></div>
          </div>
        </div>
      </section>${side ? sidePane(side) : ''}
    </div>
  </main>`;
}
function sidePane(item) {
  const locked = ['running', 'intervened', 'ending', 'summarizing', 'merged'].includes(item.state);
  const canEnd = ['running', 'intervened', 'completed'].includes(item.state);
  const blocked = executionBlockReason();
  const reason = blocked || (locked ? 'Wait for this task to finish before sending another message.' : '');
  const label = { ending: 'Finishing reply…', summarizing: 'Summarizing…', merged: 'Merged' }[item.state] || 'End & merge';
  const visible = list(item.transcript).filter(message => message.role !== 'system');
  return `<aside class="side" aria-label="Side task"><header class="sidehead"><div><strong>Side task</strong><span class="badge">${esc(item.state)}</span></div>${button('Back to conversation', 'task.closePane', {}, { label: 'Hide side task' })}</header>
    <div class="sidebody" data-scroll-key="side:${esc(item.id)}" data-follow="true"><h2>${esc(item.title)}</h2>${visible.length ? messages(visible, item.id) : `<p class="caption">Preparing this side task…</p>${runtimeStatusMarkup(item.id)}`}</div>
    <div class="side-composer-wrap"><label class="sr-only" for="taskprompt">Message side task</label><textarea id="taskprompt" data-draft="taskprompt:${esc(item.id)}" placeholder="Message side task" rows="2" ${reason ? `disabled title="${esc(reason)}"` : ''}></textarea><div class="side-tools">${uiButton('Send', 'sendTask', [], 'primary', reason ? `disabled title="${esc(reason)}"` : '')}${button('Intervene', 'task.intervene', { id: item.id }, { reason: item.state === 'running' ? blocked : 'Only available while the task is running.' })}${button(label, 'task.end', { id: item.id }, { reason: canEnd ? blocked : 'This task cannot be ended again.' })}</div><p class="caption">Context from this conversation. End & merge waits for the reply, then summarizes into the parent.</p></div>
  </aside>`;
}
function messages(items, owner) {
  const xs = list(items);
  let last = -1;
  for (let index = xs.length - 1; index >= 0; index--) if (xs[index].role === 'assistant') { last = index; break; }
  const markup = xs.map((message, index) => {
    const role = ['assistant', 'user', 'system'].includes(message.role) ? message.role : 'system';
    const content = role === 'assistant' ? renderModelText(message.text) : esc(message.text).replace(/\n/g, '<br>');
    return `<div class="message ${role}"><span class="message-role">${role === 'assistant' ? 'Guardian' : role === 'user' ? 'You' : 'System'}</span>${content}</div>${owner && index === last ? runtimeStatusMarkup(owner) : ''}`;
  }).join('');
  return markup + (owner && last < 0 ? runtimeStatusMarkup(owner) : '');
}
function processLabel(phase) {
  return { thinking: 'Thinking', writing: 'Writing response', running: 'Running command', reading: 'Reading files', searching: 'Searching files', writing_file: 'Writing files', tool: 'Using tool', waiting: 'Waiting for approval', ready: 'Response complete', error: 'Stopped' }[phase] || phase;
}
function processElapsed(iso) {
  const date = new Date(iso).getTime();
  if (!Number.isFinite(date)) return '—';
  const seconds = Math.max(0, Math.floor((Date.now() - date) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
function runtimeStatusMarkup(id) {
  const status = state.runtimeStatuses?.[id];
  if (!status) return '';
  const phase = String(status.phase || 'thinking');
  const steps = list(status.steps).length ? status.steps : [{ phase, detail: status.detail, active: status.active }];
  const rows = steps.map(step => `<div class="trace-step ${step.active ? 'active' : ''}"><strong>${esc(processLabel(step.phase || 'tool'))}</strong>${step.detail ? `<span class="trace-detail">${esc(step.detail)}</span>` : ''}</div>`).join('');
  return `<details class="process-trace ${['error', 'waiting'].includes(phase) ? phase : ''}" data-detail-key="trace:${esc(id)}" ${status.active ? 'open' : ''}><summary>${esc(processLabel(phase))}${status.active ? ` <span class="process-elapsed" data-started="${esc(status.startedAt || status.updatedAt || '')}">${processElapsed(status.startedAt || status.updatedAt)}</span>` : ''}</summary><div class="trace-steps">${rows}</div></details>`;
}
function safetyApprovalCard(approval) {
  return `<section class="command-approval ${approval.reviewerFailure ? 'review-failed' : ''}"><div class="section-heading"><strong>${approval.reviewerFailure ? 'Review failed — approval required' : 'Command approval required'}</strong></div><pre>${esc(approval.command)}</pre><p>${esc(approval.reason)}</p>${approval.reviewerFailure ? `<p><strong>Reviewer unavailable:</strong> ${esc(approval.reviewerFailure)}</p>` : ''}<details data-detail-key="approval:${esc(approval.id)}"><summary>Why does Guardian want this?</summary><p>${esc(approval.context || 'No additional context.')}</p></details><div class="row-actions">${button('Reject', 'command.reject', { id: approval.id })}${button('Approve command', 'command.approve', { id: approval.id }, { className: 'primary' })}</div></section>`;
}
function hierarchyPreview() {
  return `<section class="hierarchy-popover" aria-label="Model hierarchy"><div class="section-heading"><h2>Execution model priority</h2>${uiButton('Close', 'toggleHierarchyPreview')}</div>${state.modelHierarchy.map((key, index) => `<div class="model-row"><span class="rank">${index + 1}</span><span>${esc(modelLabel(key))}</span></div>`).join('') || '<p>No execution route selected.</p>'}${uiButton('Edit model routes', 'openView', ['settings', 'models'], 'primary')}</section>`;
}
function toggleHierarchyPreview() { hierarchyPopoverOpen = !hierarchyPopoverOpen; render(); }
function startTask() { if (executionBlockReason()) return; sideTaskDraftOpen = true; render(); document.getElementById('side-task-title')?.focus(); }
function cancelTaskDraft() { sideTaskDraftOpen = false; render(); document.getElementById('prompt')?.focus(); }
function createSideTask() {
  const field = document.getElementById('side-task-title'), title = field?.value.trim(), parent = active();
  if (!title || !parent || executionBlockReason()) return;
  if (send('task.start', { title, sessionID: parent.id })) { field.value = ''; sideTaskDraftOpen = false; render(); }
}
function sendMain() {
  const field = document.getElementById('prompt'), text = field?.value.trim();
  if (!text || executionBlockReason()) return;
  if (send('message.send', { text })) field.value = '';
}
function sendTask() {
  const item = task(), field = document.getElementById('taskprompt'), text = field?.value.trim();
  if (!item || !text || field.disabled || executionBlockReason()) return;
  if (send('task.message', { id: item.id, text })) field.value = '';
}
function openView(next, tab) {
  const nextTab = tab === 'agrippa' ? 'connection' : tab || settingTab;
  if (next !== view || nextTab !== settingTab) clearVisibleSecrets();
  if (next !== 'settings' || nextTab !== 'providers') providerForm = null;
  view = next;
  settingTab = nextTab;
  openMenu = null;
  hierarchyPopoverOpen = false;
  sidebarOpen = false;
  render();
}
function toggleSidebar() { sidebarOpen = !sidebarOpen; render(); }

function focusIdentity(node = document.activeElement) {
  if (!node) return null;
  if (node.id) return { id: node.id };
  if (node.dataset?.action) return { action: node.dataset.action, payload: node.dataset.payload };
  if (node.dataset?.call) return { call: node.dataset.call, args: node.dataset.args };
  return null;
}
function findFocus(identity) {
  if (!identity) return null;
  if (identity.id) return document.getElementById(identity.id);
  return Array.from(document.querySelectorAll('[data-action], [data-call]')).find(node => identity.action ? node.dataset.action === identity.action && node.dataset.payload === identity.payload : node.dataset.call === identity.call && node.dataset.args === identity.args);
}
function rememberFocus() { returnFocus = focusIdentity(); }
function fallbackFocus() { return view === 'settings' ? document.querySelector('.settings-link.selected') : document.getElementById('prompt') || document.querySelector('.new'); }
function restoreFocus() { const target = findFocus(returnFocus) || fallbackFocus(); target?.focus({ preventScroll: true }); returnFocus = null; }
function openSessionMenu(id, event) {
  event?.preventDefault(); event?.stopPropagation();
  rememberFocus();
  openMenu = openMenu === id ? null : id;
  const rect = event?.target?.getBoundingClientRect?.();
  menuPoint = { x: Math.max(8, Math.min(innerWidth - 210, rect?.left || event?.clientX || 8)), y: Math.max(8, Math.min(innerHeight - 260, rect?.bottom || event?.clientY || 8)) };
  render();
  document.querySelector('.menu button')?.focus();
}
function sessionMenuAction(action, id) {
  openMenu = null;
  if (action === 'session.archive') { pendingArchiveFocusID = id; sessionSearch = ''; const search = document.getElementById('session-search'); if (search) search.value = ''; }
  send(action, { id });
}
function duplicateSession(id) { openMenu = null; send('session.duplicate', { id }); }
function deleteSession(id) {
  if (!state.sessions.some(session => session.id === id)) return;
  if (!returnFocus) rememberFocus();
  openMenu = null;
  pendingDeleteSessionID = id;
  render();
  document.querySelector('[data-call="cancelSessionDelete"]')?.focus();
}
function cancelSessionDelete() { pendingDeleteSessionID = null; render(); restoreFocus(); }
function confirmSessionDelete() {
  const id = pendingDeleteSessionID;
  if (!id) return;
  pendingDeleteSessionID = null;
  awaitingDeletedSessionID = id;
  send('session.delete', { id });
  restoreFocus();
}
function confirmDeleteProvider(id) { rememberFocus(); confirmProviderID = id; render(); document.querySelector('[data-call="closeDialog"]')?.focus(); }
function deleteProviderConfirmed() { const id = confirmProviderID; confirmProviderID = null; if (id) send('provider.delete', { id }); restoreFocus(); }
function openEditor(kind, title, values, id) {
  if (!openMenu) rememberFocus();
  openMenu = null; editor = { kind, title, values, id }; render(); document.getElementById('editor-title')?.focus();
}
function renameSession(id) { const item = state.sessions.find(session => session.id === id); if (item) openEditor('session', 'Rename conversation', { title: item.title }, id); }
function renameProvider(id) { const item = state.providers.find(provider => provider.id === id); if (item) openEditor('provider', 'Rename provider', { title: item.title }, id); }
function addMemory() { openEditor('memory', 'Add memory', { title: '' }); }
function editMemory(id) { const item = list(state.memories).find(memory => memory.id === id); if (item) openEditor('memory', 'Edit memory', { title: item.text }, id); }
function addSkill() { openEditor('skill', 'Create skill', { title: '', content: '' }); }
function editSkill(id) { const item = list(state.skills).find(skill => skill.id === id); if (item) openEditor('skill', 'Edit skill', { title: item.name, content: item.content }, id); }
function saveEditor() {
  const title = document.getElementById('editor-title')?.value.trim();
  if (!title || !editor) return;
  const { kind, id } = editor;
  const content = document.getElementById('editor-content')?.value.trim();
  if (kind === 'skill' && !content) return;
  const actions = {
    session: ['session.rename', { id, title }], provider: ['provider.rename', { id, title }],
    memory: [id ? 'memory.update' : 'memory.add', id ? { id, text: title } : { text: title }],
    skill: ['skill.save', { ...(id ? { id } : {}), name: title, content }],
  };
  editor = null;
  discardDrafts('editor-');
  send(...actions[kind]);
  restoreFocus();
}
function closeDialog() {
  pendingDeleteSessionID = null;
  confirmProviderID = null;
  editor = null;
  openMenu = null;
  discardDrafts('editor-');
  render(); restoreFocus();
}
function menu() {
  if (pendingDeleteSessionID) {
    const session = state.sessions.find(item => item.id === pendingDeleteSessionID);
    return dialogMarkup('Delete conversation?', `<p>“${esc(session?.title || 'This conversation')}” and its side tasks will be permanently deleted. This cannot be undone.</p>`, `${uiButton('Cancel', 'cancelSessionDelete')}${uiButton('Delete', 'confirmSessionDelete', [], 'primary confirm-delete')}`, true);
  }
  if (confirmProviderID) return dialogMarkup('Delete provider?', '<p>This removes the provider and its execution routes. You can add it again later.</p>', `${uiButton('Cancel', 'closeDialog')}${uiButton('Delete provider', 'deleteProviderConfirmed', [], 'primary confirm-delete')}`, true);
  if (editor) return dialogMarkup(editor.title, `<form id="editor-form" data-submit="editor"><label>${editor.kind === 'memory' ? 'Memory' : 'Name'}<input id="editor-title" data-draft="editor-title" value="${esc(editor.values.title)}" required></label>${editor.kind === 'skill' ? `<label>Instructions<textarea id="editor-content" data-draft="editor-content" rows="7" required>${esc(editor.values.content)}</textarea></label>` : ''}</form>`, `${uiButton('Cancel', 'closeDialog')}<button type="submit" form="editor-form" class="primary">Save</button>`);
  const session = state.sessions.find(item => item.id === openMenu);
  if (!session) return '';
  return `<div class="menu" role="menu" aria-label="Conversation actions" style="left:${menuPoint.x}px;top:${menuPoint.y}px">${uiButton('Rename', 'renameSession', [session.id], 'menuitem', 'role="menuitem"')}${uiButton(session.pinned ? 'Unpin' : 'Pin', 'sessionMenuAction', ['session.pin', session.id], 'menuitem', 'role="menuitem"')}${uiButton(session.archived ? 'Restore' : 'Archive', 'sessionMenuAction', ['session.archive', session.id], 'menuitem', 'role="menuitem"')}${uiButton('Duplicate', 'duplicateSession', [session.id], 'menuitem', 'role="menuitem"')}${uiButton('Delete', 'deleteSession', [session.id], 'menuitem danger', 'role="menuitem"')}</div>`;
}
function dialogMarkup(title, body, actions, alert = false) {
  return `<div class="confirm-scrim"><section class="confirm-card" role="${alert ? 'alertdialog' : 'dialog'}" aria-modal="true" aria-labelledby="dialog-title" aria-describedby="dialog-body"><h2 id="dialog-title">${esc(title)}</h2><div id="dialog-body">${body}</div><div class="confirm-actions">${actions}</div></section></div>`;
}
function clearVisibleSecrets(group) {
  document.querySelectorAll('[data-secret]').forEach(node => { if (!group || node.dataset.secret === group) node.value = ''; });
}
function discardDrafts(prefix) {
  for (const key of draftNodes.keys()) if (key.startsWith(prefix)) { draftNodes.get(key).value = ''; draftNodes.delete(key); }
  // A form may still be mounted until the next render. Do not recapture its
  // discarded controls and let an old value override the next editor's defaults.
  document.querySelectorAll('[data-draft]').forEach(node => {
    if (node.dataset.draft.startsWith(prefix)) { node.value = ''; node.removeAttribute('data-draft'); }
  });
}
function resetPrivateSurface() {
  clearVisibleSecrets();
  draftNodes.forEach(node => { node.value = ''; });
  draftNodes.clear(); scrollPositions.clear();
  editor = null; confirmProviderID = null; pendingDeleteSessionID = null; openMenu = null;
  providerForm = null; sideTaskDraftOpen = false; sessionSearch = '';
}
function noticeMarkup() {
  if (actionNotice) return `<div class="noticebar ${actionNotice.tone}" role="${actionNotice.tone === 'error' ? 'alert' : 'status'}"><span>${esc(actionNotice.text)}</span>${uiButton('Dismiss', 'dismissNotice')}</div>`;
  if (pendingOperation) return `<div class="noticebar pending" role="status"><span>Request sent: ${esc(pendingOperation.action)}. Waiting for native confirmation.</span></div>`;
  return '';
}
function dismissNotice() { actionNotice = null; render(); }
function render() {
  if (composing) { renderDeferred = true; return; }
  const root = document.getElementById('root');
  const focused = document.activeElement;
  const identity = focusIdentity(focused);
  const selection = focused && typeof focused.selectionStart === 'number' ? [focused.selectionStart, focused.selectionEnd, focused.selectionDirection] : null;
  const secrets = Array.from(document.querySelectorAll('[data-secret]'));
  const details = new Map(Array.from(document.querySelectorAll('[data-detail-key]')).map(node => [node.dataset.detailKey, node.open]));
  document.querySelectorAll('[data-draft]').forEach(node => draftNodes.set(node.dataset.draft, node));
  document.querySelectorAll('[data-scroll-key]').forEach(node => scrollPositions.set(node.dataset.scrollKey, {
    top: node.scrollTop, left: node.scrollLeft,
    follow: node.dataset.follow === 'true' && node.scrollHeight - node.scrollTop - node.clientHeight < 40,
  }));
  root.innerHTML = `<div class="app-shell">${noticeMarkup()}<div class="app ${sidebarOpen ? 'sidebar-open' : ''}">${sidebar()}${view === 'settings' ? settings() : chat()}</div></div>${menu()}`;
  document.querySelectorAll('[data-draft]').forEach(placeholder => {
    const existing = draftNodes.get(placeholder.dataset.draft);
    if (!existing) return;
    existing.disabled = placeholder.disabled;
    existing.placeholder = placeholder.placeholder;
    placeholder.replaceWith(existing);
  });
  // Secret nodes are kept only in a local render variable. Reuse their exact DOM
  // node in the same open form; never read/copy the password during a receive.
  secrets.forEach(existing => {
    const replacement = document.getElementById(existing.id);
    if (replacement?.dataset.secret === existing.dataset.secret) replacement.replaceWith(existing);
    else existing.value = '';
  });
  document.querySelectorAll('[data-detail-key]').forEach(node => { if (details.has(node.dataset.detailKey)) node.open = details.get(node.dataset.detailKey); });
  if (pendingDeleteSessionID || confirmProviderID || editor) document.querySelector('.app-shell')?.setAttribute('inert', '');
  const focus = findFocus(identity);
  if (focus && !focus.disabled) {
    focus.focus({ preventScroll: true });
    if (selection && focus.setSelectionRange) focus.setSelectionRange(...selection);
  } else if (identity && !pendingDeleteSessionID && !confirmProviderID && !editor) {
    fallbackFocus()?.focus({ preventScroll: true });
  }
  document.querySelectorAll('[data-scroll-key]').forEach(node => {
    const prior = scrollPositions.get(node.dataset.scrollKey);
    if (prior) { node.scrollTop = prior.follow ? node.scrollHeight : prior.top; node.scrollLeft = prior.left; }
    else if (node.dataset.follow === 'true') node.scrollTop = node.scrollHeight;
  });
  if (pendingArchiveFocusID) {
    const row = Array.from(document.querySelectorAll('[data-session-id]')).find(node => node.dataset.sessionId === pendingArchiveFocusID);
    row?.scrollIntoView({ block: 'nearest' });
    if (row) pendingArchiveFocusID = null;
  }
}

// Drag priority destination is an index in the list with the source removed.
let hierarchyDrag = null;
let hierarchyDropIndex = null;
function clearHierarchyPreview() {
  hierarchyDropIndex = null;
  document.querySelectorAll('.drop-before, .drop-tail-active, .drag-source').forEach(node => node.classList.remove('drop-before', 'drop-tail-active', 'drag-source'));
}
function hierarchyDragStart(event, index) {
  hierarchyDrag = { kind: 'hierarchy', from: index };
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('hierarchy', String(index));
}
function catalogDragStart(event, model) {
  hierarchyDrag = { kind: 'catalog', model };
  event.dataTransfer.effectAllowed = 'copyMove';
  event.dataTransfer.setData('model', model);
}
function hierarchyMoveDestination(index, before) {
  const from = hierarchyDrag?.from;
  if (!Number.isInteger(from) || index === from) return index;
  return before ? (index > from ? index - 1 : index) : (index > from ? index : index + 1);
}
function setHierarchyPreview(index, from) {
  document.querySelectorAll('.drop-before, .drop-tail-active, .drag-source').forEach(node => node.classList.remove('drop-before', 'drop-tail-active', 'drag-source'));
  const rawIndex = Number.isInteger(from) ? state.modelHierarchy.map((_, i) => i).filter(i => i !== from)[index] : index;
  const rows = Array.from(document.querySelectorAll('[data-hierarchy-index]'));
  rows.find(node => Number(node.dataset.hierarchyIndex) === from)?.classList.add('drag-source');
  const row = rows.find(node => Number(node.dataset.hierarchyIndex) === rawIndex);
  if (row) row.classList.add('drop-before'); else document.querySelector('[data-drop-tail]')?.classList.add('drop-tail-active');
}
function hierarchyDragOver(event, index) {
  event.preventDefault();
  const rect = event.currentTarget.getBoundingClientRect();
  const before = event.clientY < rect.top + rect.height / 2;
  hierarchyDropIndex = hierarchyDrag?.kind === 'hierarchy' ? hierarchyMoveDestination(index, before) : index + (before ? 0 : 1);
  setHierarchyPreview(hierarchyDropIndex, hierarchyDrag?.from);
}
function hierarchyTailDragOver(event) {
  event.preventDefault();
  hierarchyDropIndex = hierarchyDrag?.kind === 'hierarchy' ? state.modelHierarchy.length - 1 : state.modelHierarchy.length;
  setHierarchyPreview(hierarchyDropIndex, hierarchyDrag?.from);
}
function dropHierarchy(event, index) {
  event.preventDefault();
  const model = event.dataTransfer.getData('model') || hierarchyDrag?.model;
  const text = event.dataTransfer.getData('hierarchy');
  const from = text === '' ? hierarchyDrag?.from : Number(text);
  const target = Number.isInteger(hierarchyDropIndex) ? hierarchyDropIndex : index;
  clearHierarchyPreview(); hierarchyDrag = null;
  if (model && Number.isInteger(target)) send('model.enable', { model, index: target });
  else if (Number.isInteger(from) && Number.isInteger(target) && target !== from) send('model.reorder', { from, to: target });
}

const uiHandlers = {
  openView, toggleSidebar, requestMode, submitAgrippa, showProviderForm, createCodexProvider,
  copyProviderCode, copySetupCommand, renameProvider, confirmDeleteProvider,
  toggleHierarchyPreview, startTask, cancelTaskDraft, createSideTask, sendMain, sendTask,
  openSessionMenu, sessionMenuAction, duplicateSession, deleteSession, cancelSessionDelete,
  confirmSessionDelete, closeDialog, deleteProviderConfirmed, renameSession,
  addMemory, editMemory, addSkill, editSkill, dismissNotice,
};
document.addEventListener('click', event => {
  const control = event.target.closest?.('[data-action], [data-call]');
  if (control && !control.disabled) {
    if (control.dataset.action) send(control.dataset.action, JSON.parse(control.dataset.payload || '{}'));
    else if (control.dataset.call === 'openSessionMenu') openSessionMenu(...JSON.parse(control.dataset.args || '[]'), event);
    else uiHandlers[control.dataset.call]?.(...JSON.parse(control.dataset.args || '[]'));
    return;
  }
  if (openMenu && !event.target.closest?.('.menu')) { openMenu = null; render(); restoreFocus(); }
});
document.addEventListener('submit', event => {
  const kind = event.target.dataset.submit;
  if (!kind) return;
  event.preventDefault();
  ({ agrippa: () => submitAgrippa(false), endpoint: submitEndpoint, editor: saveEditor })[kind]?.();
});
document.addEventListener('change', event => {
  const node = event.target;
  if (node.dataset.preference) send('preference.update', { [node.dataset.preference]: node.type === 'checkbox' ? node.checked : node.value });
  if (node.dataset.change === 'reviewer' && node.value) { const model = node.value; node.value = ''; send('approvalReviewer.enable', { model }); }
});
document.addEventListener('input', event => {
  if (event.target.id === 'session-search') { sessionSearch = event.target.value; render(); }
});
document.addEventListener('compositionstart', () => { composing = true; });
document.addEventListener('compositionend', () => { composing = false; if (renderDeferred) { renderDeferred = false; render(); } });
document.addEventListener('keydown', event => {
  if (event.isComposing || composing || event.keyCode === 229) return;
  if (event.key === 'Escape') {
    if (pendingDeleteSessionID || confirmProviderID || editor || openMenu) { event.preventDefault(); closeDialog(); }
    else if (providerForm) { event.preventDefault(); showProviderForm(null); }
    else if (hierarchyPopoverOpen) { event.preventDefault(); toggleHierarchyPreview(); }
    else if (sideTaskDraftOpen) { event.preventDefault(); cancelTaskDraft(); }
    else if (sidebarOpen) { event.preventDefault(); toggleSidebar(); }
    return;
  }
  const dialog = document.querySelector('.confirm-card');
  if (dialog && event.key === 'Tab') {
    const controls = Array.from(dialog.querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled])'));
    const first = controls[0], last = controls[controls.length - 1];
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    return;
  }
  if (openMenu && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    const items = Array.from(document.querySelectorAll('.menu button'));
    const current = items.indexOf(document.activeElement);
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    event.preventDefault(); items[index]?.focus(); return;
  }
  if (event.key === 'Enter' && !event.shiftKey && ['prompt', 'taskprompt', 'side-task-title'].includes(event.target.id)) {
    event.preventDefault();
    ({ prompt: sendMain, taskprompt: sendTask, 'side-task-title': createSideTask })[event.target.id]();
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'n' && !dialog) { event.preventDefault(); send('session.new'); }
});
document.addEventListener('dragstart', event => {
  const row = event.target.closest?.('[data-drag-kind]');
  if (!row) return;
  if (row.dataset.dragKind === 'catalog') catalogDragStart(event, row.dataset.model);
  else hierarchyDragStart(event, Number(row.dataset.hierarchyIndex));
});
document.addEventListener('dragover', event => {
  const row = event.target.closest?.('[data-hierarchy-index], [data-drop-tail]');
  if (!row) return;
  const proxy = { preventDefault: () => event.preventDefault(), dataTransfer: event.dataTransfer, currentTarget: row, clientY: event.clientY };
  if (row.dataset.dropTail) hierarchyTailDragOver(proxy); else hierarchyDragOver(proxy, Number(row.dataset.hierarchyIndex));
});
document.addEventListener('drop', event => {
  const row = event.target.closest?.('[data-hierarchy-index], [data-drop-tail]');
  if (row) dropHierarchy(event, row.dataset.dropTail ? state.modelHierarchy.length : Number(row.dataset.hierarchyIndex));
});
document.addEventListener('dragend', () => { clearHierarchyPreview(); hierarchyDrag = null; });
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', applyAppearance);
window.matchMedia?.('(prefers-reduced-motion: reduce)').addEventListener?.('change', applyAppearance);
setInterval(() => document.querySelectorAll('.process-elapsed').forEach(node => { node.textContent = processElapsed(node.dataset.started); }), 1000);
applyAppearance();
render();
