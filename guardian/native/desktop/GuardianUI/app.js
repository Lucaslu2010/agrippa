'use strict';

// One render coordinator. Components return markup; event delegation is bound
// once. Draft controls are moved, not serialized, across native state pushes.
let openMenu = null;
let menuPoint = { x: 8, y: 8 };
let sidebarOpen = false;
let sessionSearch = '';
let messageTarget = null;
let pendingSideSend = null;
let pendingTaskStart = null;
let lastNavigation = '';
let sideTaskDraftOpen = false;
let hierarchyPopoverOpen = false;
let pendingDeleteSessionID = null;
let awaitingDeletedSessionID = null;
let pendingArchiveFocusID = null;
let editor = null;
let confirmProviderID = null;
let returnFocus = null;
let composing = false;
let hatchChoice = null;
let summaryPreview = null;
// One WebKit handoff at a time, only until native publishes its saved user row.
// This is ephemeral UI state, not a runtime operation or permission to retry.
let pendingMainSend = null;
let continueHereSessionID = null;
function operationID() { return crypto.randomUUID(); }
let renderDeferred = false;
const draftNodes = new Map();
const scrollPositions = new Map();

function sessionBadge(session) {
  if (session?.textOnly) return tr("Text chat");
  return session.repairTicketID ? tr("Isolated repair") : session.logicalSessionID ? tr("Sync enabled") : tr("Local");
}
// These paths are fixed UI symbols. No conversation text is used as SVG markup.
const symbols = {
  compose: 'M12 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7 M10 14l1-4L19 2l3 3-8 8-4 1Z',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6',
  settings: 'M3 7h9m4 0h5M3 17h4m4 0h10M16 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM11 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
  folder: 'M3 6a1 1 0 0 1 1-1h6l2 2h8a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1ZM3 10h18',
  branch: 'M6 3v18M6 15c0-7 12 0 12-9M15 6a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z',
  down: 'M6 9l6 6 6-6',
  up: 'M12 20V4m-7 7 7-7 7 7',
  device: 'M4 4h16v12H4ZM8 20h8m-4-4v4',
  pin: 'M9 3h6M10 3v6l-4 5h12l-4-5V3M12 14v7',
};
function icon(name) {
  return `<svg class="icon" aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${symbols[name]}"></path></svg>`;
}
function conversationTitle(session) {
  const title = session.title;
  return !title || ['Untitled', 'New session', 'New conversation'].includes(title) ? tr("New conversation") : title;
}
function sessionRow(session) {
  const selected = view === 'chat' && !session.archived && session.id === state.selectedSessionID;
  const title = esc(conversationTitle(session));
  const approval = list(state.pendingApprovals).some(item => item.gatewaySessionID === session.id);
  const status = approval ? tr("Approval needed") : state.runtimeStatuses?.[session.id]?.active ? tr("Working…") : sessionBadge(session);
  const label = session.archived
    ? `<div class="session archived" title="${title}"><span class="name">${title}</span></div>${uiButton(tr("Restore"), 'sessionMenuAction', ['session.archive', session.id], 'restore', tip(`${tr("Restore")} ${session.title || 'conversation'}`))}`
    : `<button type="button" class="session ${selected ? 'selected' : ''}" title="${title}" aria-current="${selected ? 'page' : 'false'}" ${actionAttrs('session.select', { id: session.id })}><span class="name">${title}</span>${status === tr("Local") ? '' : `<span class="session-state">${status}</span>`}</button>`;
  return `<div class="session-row" data-session-id="${esc(session.id)}">${label}${uiButton('…', 'openSessionMenu', [session.id], 'ellipsis', `${tip(tr("Conversation actions"))} aria-haspopup="menu" aria-expanded="${openMenu === session.id}"`)}</div>`;
}
function taskRow(item, parent) {
  const selected = view === 'chat' && item.id === task()?.id;
  const status = list(state.pendingApprovals).some(approval => approval.gatewaySessionID === item.id) ? tr("Approval needed") : tr(item.state);
  return `<button type="button" class="session ${selected ? 'selected' : ''}" title="${esc(item.title)}" ${actionAttrs('task.select', { id: item.id })}><span class="name">${esc(item.title)}</span><span class="session-state">${esc(status)} · ${esc(parent.title)}</span></button>`;
}
function messageMatches(parents, query) {
  if (!query) return '';
  const hits = [];
  const scan = (owner, items, side) => {
    list(items).forEach((message, index) => {
      if (!['user', 'assistant'].includes(message.role)) return;
      const text = String(message.text || ''), start = text.toLocaleLowerCase().indexOf(query);
      if (start < 0) return;
      const snippet = (start > 20 ? '…' : '') + text.slice(Math.max(0, start - 20), start + query.length + 50);
      hits.push(uiButton(`<span class="name">${esc(owner.title)}</span><span class="snippet">${esc(snippet)}</span>`,
        'locateMessage', [owner.id, side, message.id || '', index], 'session hit'));
    });
  };
  for (const session of parents.values()) scan(session, session.messages, false);
  for (const side of state.sideTasks) if (parents.has(side.sessionID)) scan(side, list(side.transcript).filter(item => item.role !== 'system'), true);
  return hits.length ? `<h2 class="list-heading">${tr("Messages ·")} ${hits.length}</h2>${hits.join('')}` : '';
}
function locateMessage(id, side, messageID, index) {
  messageTarget = { id, side, messageID, index, reveal: true };
  if (!send(side ? 'task.select' : 'session.select', { id })) messageTarget = null;
}
function revealMatch() {
  if (!messageTarget || view !== 'chat') return;
  const { id, side, messageID, index } = messageTarget;
  if ((side ? task()?.id : active()?.id) !== id || (!side && task())) return;
  const rows = document.querySelectorAll(side ? '.sidebody .message' : '.thread .message');
  const row = Array.from(rows).find(node => node.dataset.owner === id &&
    (messageID ? node.dataset.messageId === messageID : Number(node.dataset.index) === index));
  if (!row) return;
  row.classList.add('match');
  if (messageTarget.reveal) {
    row.scrollIntoView({ block: 'center' });
    row.focus({ preventScroll: true });
    messageTarget.reveal = false;
  }
}
function sidebar() {
  const query = sessionSearch.trim().toLocaleLowerCase();
  const matches = item => !query || conversationTitle(item).toLocaleLowerCase().includes(query);
  const parents = new Map(state.sessions.filter(item => !item.archived).map(item => [item.id, item]));
  const visible = [...parents.values()].filter(matches);
  const archived = state.sessions.filter(session => session.archived && matches(session));
  const tasks = state.sideTasks.filter(item => parents.has(item.sessionID) && matches(item));
  const group = (label, rows) => rows.length ? `<h2 class="list-heading">${label}</h2>${rows.join('')}` : '';
  const groups = group(icon('pin') + tr("Pinned"), visible.filter(item => item.pinned).map(sessionRow)) +
    group(tr("Conversations"), visible.filter(item => !item.pinned).map(sessionRow)) +
    group(tr("Side tasks"), tasks.map(item => taskRow(item, parents.get(item.sessionID)))) +
    messageMatches(parents, query) + group(tr("Archived"), archived.map(sessionRow));
  return `<aside class="sidebar" aria-label="${tr("Conversations")}"><div class="brand"><strong>Agrippa</strong>${uiButton(tr("Close"), 'toggleSidebar', [], 'secondary mobile-only')}</div>
    ${button(icon('compose') + tr('New chat') + (window.agrippaDesktop ? '<kbd>Ctrl+N</kbd>' : '<kbd>⌘N</kbd>'), 'session.new', {}, { className: 'new', reason: transitionPending() ? tr("Wait for the mode change.") : '' })}
    <label class="search-label" for="session-search">${icon('search')}<span class="sr-only">${tr("Search conversations and side tasks")}</span><input class="search" id="session-search" type="search" data-draft="session-search" placeholder="${tr("Search chats and tasks")}" value="${esc(sessionSearch)}"></label>
    <div class="session-list" data-scroll-key="sidebar">${groups || `<p class="sidebar-empty">${query ? tr("No results") : tr("No conversations yet")}</p>`}</div>
    <footer class="sidebar-footer">
      ${uiButton(icon('settings') + tr('Settings'), 'openView', ['settings', 'connection'], 'navbtn', view === 'settings' ? 'aria-current="page"' : '')}
      <button type="button" class="connection-summary" ${tip(tr("Connection settings"))} ${callAttrs('openView', ['settings', 'connection'])}>${icon('device')}${isConnectedMode() ? tr("Connected") : tr("Local only")}<span>${transitionPending() ? tr("Switching…") : isConnectedMode() ? connectionStatus().label : tr("This computer")}</span></button>
    </footer>
  </aside>`;
}
function sidebarToggle() { return uiButton(tr("Conversations"), 'toggleSidebar', [], 'secondary mobile-only', tip(tr('Open conversation sidebar'))); }
function executionBlockReason() {
  if (transitionPending()) return tr("Wait for the mode transition before starting work.");
  if (isConnectedMode() && !connection.agrippa?.account?.id) return tr("Sign in to Agrippa, or switch to Local only, before starting work in this mode.");
  return '';
}
function sessionSyncSummary(session) {
  if (session?.textOnly) return '<span class="badge neutral" title="' + tr("No tools or workspace in this chat.") + '">' + tr("Text chat") + '</span>';
  if (!session) return '';
  const metadata = list(connection.guardian?.sessions).find(item => item.logical_session_id === session.logicalSessionID);
  const reason = enableSyncReason();
  const canSync = !session.logicalSessionID && !session.repairTicketID;
  const detail = session.repairTicketID ? tr("Changes are isolated from the active extension.") : session.logicalSessionID ?
    `${tr("Last committed revision:")} ${esc(metadata?.revision ?? tr("not reported"))} · ${tr("Pending edits and live processes may not transfer.")}` :
    tr("This conversation stays on this computer until you enable sync.");
  return `<details class="session-sync" data-detail-key="sync:${esc(session.id)}"><summary>${sessionBadge(session)} ${icon('down')}</summary>
    <div class="sync-panel"><h3>${tr("Conversation sync")}</h3><p>${detail}</p>
    ${session.workspacePath ? `<p class="caption">${esc(session.workspacePath)}</p>` : ''}
    ${canSync && reason ? `<p class="disabled-reason">${esc(reason)}</p>` : ''}
    ${canSync && !isOnline() ? uiButton(tr("Connection settings"), 'openView', ['settings', 'connection']) : canSync ? button(tr("Enable sync"), 'guardian.enableSync', {}, { reason, label: tr("Enable sync for this conversation") }) : ''}</div></details>`;
}
function workspaceChoice(session) {
  if (!session || session.canonicalBinding || session.fork || session.logicalSessionID || session.messages?.length || session.repairTicketID) return '';
  const path = session.workspacePath;
  return `<div class="workspace-choice">${button(icon('folder') + (path ? tr("Change folder") : tr("Choose project folder")), 'conversation.workspace', { sessionID: session.id }, { reason: executionBlockReason() })}<span title="${esc(path)}">${path ? esc(path) : tr("Optional · choose before your first message")}</span></div>`;
}
function conversationOperations(session) {
  return list(state.conversationIntents).filter(item => item.conversationID === session?.id || item.parentID === session?.id);
}
function operationUnresolved(item) { return !['complete', 'failed'].includes(item.status); }
function conversationBusy(session) {
  return !!state.runtimeStatuses?.[session?.id]?.active || conversationOperations(session).some(operationUnresolved) ||
    list(state.pendingApprovals).some(item => item.gatewaySessionID === session?.id) ||
    state.sideTasks.some(item => item.sessionID === session?.id && ['running', 'intervened', 'ending', 'summarizing'].includes(item.state));
}
function conversationContext(session) {
  if (!session) return '';
  const inherited = session.fork ? `<details class="inherited-context" data-detail-key="inherited:${esc(session.id)}"><summary>${tr("Inherited context · frozen at the selected parent reply")}</summary><p class="caption">${tr("Display provenance only. The runtime keeps the canonical model and tool history separately. Workspace files are shared, not isolated.")}</p>${messages(session.fork.inheritedMessages, null)}</details><div class="row-actions">${button(tr("Back to parent"), 'session.select', { id: session.fork.parentSessionID })}${session.canonicalBinding ? button(tr("Generate return summary"), 'conversation.summary.generate', { sessionID: session.id }, { reason: conversationBusy(session) ? tr("Wait for saved operations and running work to finish.") : executionBlockReason() }) : `<span class="disabled-reason">${tr("Legacy display-only hatch: execution is unavailable.")}</span>`}</div>` : '';
  const remoteParent = !session.fork && session.canonicalParentID ? `<div class="notice"><p>${tr("Recovered canonical child. Its inherited display prefix is not available on this device.")}</p>${state.sessions.some(item => item.id === session.canonicalParentID) ? button(tr("Back to parent"), 'session.select', { id: session.canonicalParentID }) : `<p class="caption">${tr("The immediate parent is not available in this profile on this device.")}</p>`}${button(tr("Generate return summary"), 'conversation.summary.generate', { sessionID: session.id }, { reason: conversationBusy(session) ? tr("Wait for current operations.") : '' })}</div>` : '';
  return inherited + remoteParent;
}
function conversationUpdates(session) {
  if (!session) return '';
  const operations = conversationOperations(session);
  const pending = operations.filter(operationUnresolved).map(item => {
    const canceling = item.status === 'cancel_requested';
    const active = ['pending', 'running'].includes(item.status);
    const inProgress = item.kind === 'hatch' ? tr('Creating a branch…') :
      item.kind === 'summaryAttach' ? tr('Returning the summary…') :
      item.purpose === 'summary' ? tr('Writing a summary…') :
      item.status === 'pending' ? tr('Sending…') : tr('Working on your reply…');
    const status = active ? inProgress : canceling
      ? tr('Waiting for cancellation. Any changes already made will remain.')
      : tr('We haven’t received confirmation. Check the status before sending again.');
    const check = active ? '' : button(tr('Check status'), 'conversation.reconcile', {operationID: item.id});
    const cancel = item.kind === 'submit' && !canceling ? button(tr('Cancel this turn'), 'conversation.cancel',
      {sessionID: item.conversationID, operationID: item.id}) : '';
    return `<section class="notice${active ? ' in-progress' : ' warning'}" role="status"><p>${esc(status)}</p>${check || cancel ? `<div class="row-actions">${check}${cancel}</div>` : ''}</section>`;
  }).join('');
  const failure = operations.at(-1)?.status === 'failed';
  const failureNotice = failure ? `<div class="notice warning" role="status">${tr("This step didn’t finish. Check any changes before you try again.")}</div>` : '';
  const summaries = operations.filter(item => item.conversationID === session.id && item.kind === 'submit' && item.purpose === 'summary' && item.status === 'complete' && item.text);
  const summary = summaries.at(-1);
  const returned = summary && operations.some(item => item.kind === 'summaryAttach' && item.summaryOperationID === summary.id);
  return pending + failureNotice + (summary && !returned ? `<div class="notice"><p>${tr("A generated summary is saved. Nothing has been sent to the parent.")}</p>${uiButton(tr("Preview return summary"), 'previewSummary', [session.id, summary.id])}</div>` : '');
}
function queuePredecessor(session) {
  if (!session || session.textOnly || session.repairTicketID || session.archived) return null;
  return conversationOperations(session).find(item => item.kind === 'submit' && item.purpose === 'normal' &&
    item.conversationID === session.id && ['pending', 'running'].includes(item.status))?.id;
}
function queuedPrompts(session) {
  const items = list(session?.followUps?.items);
  if (!items.length) return '';
  const paused = !session.followUps.after;
  const payload = item => ({sessionID: session.id, itemID: item.id});
  const reason = executionBlockReason() || (!currentModel() ? tr("Choose an available model before sending.") :
      conversationBusy(session) ? tr("Wait for the current work to finish.") : '');
  const control = paused
    ? button(tr("Resume queue"), 'queue.resume', payload(items[0]), { reason })
    : button(tr("Pause"), 'queue.pause', payload(items[0]));
  return `<section class="prompt-queue" aria-label="${tr("Queued messages")}">
    <header><span role="status">${paused ? tr("Queue paused") : tr("After this reply")} · ${items.length}</span>${control}</header>
    <ol data-scroll-key="queue:${esc(session.id)}">${items.map((item, index) => `<li>
      <span class="queued-text" title="${esc(item.text)}">${index + 1}. ${esc(item.text)}</span>
      ${uiButton(tr("Edit"),'editQueued',[item.id],'secondary',`aria-label="${tr("Edit queued message")} ${index+1}"`)}
      ${button(tr("Remove"),'queue.remove',payload(item),{label:tr("Remove queued message") + ' ' + (index+1)})}
    </li>`).join('')}</ol>
    ${paused ? `<p class="caption">${esc(reason || tr("Check the model before resuming. Messages will send in order."))}</p>` : ''}
  </section>`;
}
function editQueued(itemID) {
  const session = active();
  const item = list(session?.followUps?.items).find(entry => entry.id === itemID);
  if (!item) return;
  if (session.followUps.after && !send('queue.pause',{sessionID: session.id, itemID})) return;
  openEditor('queue',tr("Edit queued message"),{title:item.text, sessionID:session.id},itemID);
}
function modelSignInReason() {
  const provider = connection.missingCredential && state.providers.find(item=>item.id === connection.missingCredential);
  if (!provider) return '';
  return provider.title + ' · ' + (provider.kind === 'subscription' ? tr("Sign in again to send messages.") : tr("Re-enter your API key to send messages."));
}
function mainSendBlockReason(session = active()) {
  return executionBlockReason() ||
    (!session ? tr("Start a conversation first.") : '') ||
    (!currentModel() ? tr("Choose an available model before sending.") : '') ||
    modelSignInReason() ||
    (pendingMainSend ? tr("Sending…") : '') ||
    (session?.fork && !session.canonicalBinding ? tr("This legacy hatch contains display provenance only; execution is unavailable.") : '') ||
    (queuePredecessor(session)
      ? list(session.followUps?.items).length >= 8 ? tr("Queue full. Remove a message to make room.") : ''
      : session?.followUps?.items?.length ? tr("Resume or remove the paused messages first.")
      : conversationBusy(session) ? tr("Wait for the current work to finish.") : '');
}
function modelSetup() {
  const providers = !state.providers.length || state.providers.every(item => item.paused);
  return uiButton(providers ? state.providers.length ? tr("Manage providers") : tr("Add a model provider") : tr("Choose a model"),
    'openView', ['settings', providers ? 'providers' : 'models'], 'primary');
}
function emptyThread(session, blocked) {
  if (!session && !blocked) return `<div class="empty">${button(tr("New conversation"), 'session.new', {}, { className: 'primary' })}</div>`;
  if (blocked) return `<div class="empty"><h1>${tr("Connection")}</h1><p>${esc(blocked)}</p>${uiButton(tr("Connection settings"), 'openView', ['settings', 'connection'], 'primary')}</div>`;
  if (!currentModel()) return `<div class="empty"><h1>${tr("Set up your first conversation")}</h1><p>${!state.providers.length ? tr("Connect a subscription or an API, then choose a model. You can write your message now.") : tr("Choose a model to send your message. Your draft will stay here.")}</p>${modelSetup()}</div>`;
  return `<div class="empty"><h1>${session.fork ? tr("Continue from the selected reply") : tr("What are we working on?")}</h1></div>`;
}
function composerNotice(session, blocked, reason) {
  if (!reason) return '';
  const approvals = list(state.pendingApprovals).some(item => item.gatewaySessionID === session?.id);
  const pending = conversationOperations(session).some(operationUnresolved);
  const side = state.sideTasks.find(item => item.sessionID === session?.id && ['running', 'intervened', 'ending', 'summarizing'].includes(item.state));
  if (approvals || pending) return `<div class="composer-block">${uiButton(approvals ? tr("Review pending command") : tr("View turn controls"), 'showTurn')}</div>`;
  if (side) return `<div class="composer-block">${button(tr("View running side task"), 'task.select', { id: side.id })}</div>`;
  if (!blocked && reason === modelSignInReason()) return `<div class="composer-block" role="status"><span>${esc(reason)}</span>${uiButton(tr("Manage providers"), 'openView', ['settings', 'providers'])}</div>`;
  if (!session?.messages?.length && (blocked || !currentModel() || !session)) return '';
  return `<div class="composer-block" role="status"><span>${esc(reason)}</span>${blocked ? uiButton(tr("Connection settings"), 'openView', ['settings', 'connection']) : !currentModel() ? modelSetup() : ''}</div>`;
}
function showTurn() {
  const node = document.querySelector('.thread .command-approval') || document.querySelector('.turn-updates');
  node?.scrollIntoView({ block: 'center' });
  node?.focus({ preventScroll: true });
}
function chat() {
  const session = active(), side = task(), blocked = executionBlockReason();
  const sendBlocked = mainSendBlockReason(session), queueing = queuePredecessor(session);
  const open = list(state.openSessionIDs).map(id => state.sessions.find(item => item.id === id && !item.archived)).filter(Boolean);
  if (session && !open.includes(session)) open.push(session);
  const tabs = open.map(item => `<div class="tab ${item === session ? 'active' : ''}"><button type="button" class="tab-label" title="${esc(conversationTitle(item))}" ${actionAttrs('session.select', { id: item.id })} ${item === session ? 'aria-current="page"' : ''}>${esc(conversationTitle(item))}</button>${button('×', 'session.closeTab', { id: item.id }, { className: 'tab-close', label: `${tr("Close tab")} · ${item.title || tr("Conversation")}` })}</div>`).join('');
  const taskBlock = blocked || modelSignInReason() || (!session || session.fork ? tr("Use Continue on a completed reply to start a new branch.") : '');
  const starting = pendingTaskStart?.sessionID === session?.id && !!pendingTaskStart;
  const draft = sideTaskDraftOpen ? `<div class="side-task-draft"><label for="side-task-title">${tr("New side task")}</label><input id="side-task-title" data-draft="task-title:${esc(session?.id)}" placeholder="${tr("What should this task investigate?")}"><div class="row-actions"><span class="caption">${tr("Only the summary returns to this chat when you merge.")}</span>${uiButton(tr("Cancel"), 'cancelTaskDraft')}${uiButton(starting ? tr("Sending…") : tr("Start task"), 'createSideTask', [], 'primary', taskBlock || starting ? 'disabled' : '')}</div></div>` : '';
  const approvals = list(state.pendingApprovals).filter(item => item.gatewaySessionID === session?.id).map(safetyApprovalCard).join('');
  const updates = conversationUpdates(session) + approvals;
  const empty = !session?.messages?.length && !updates;
  const key = currentModel(), model = key ? modelLabel(key) : tr("Models");
  return `<main class="workspace">
    <header class="workspace-header tabs">${sidebarToggle()}<nav class="tab-strip" data-scroll-key="tabs" aria-label="${tr("Open conversations")}">${tabs}</nav>${sessionSyncSummary(session)}</header>
    <div class="content ${side ? 'has-side' : ''}">
      <section class="chat ${empty ? 'fresh' : ''}" aria-label="${tr("Conversation")}">
        <div class="thread" data-scroll-key="thread:${esc(session?.id || 'new')}" data-follow="true">${conversationContext(session)}${empty ? emptyThread(session, blocked) : messages(session?.messages, session?.id)}${updates ? `<div class="turn-updates" tabindex="-1">${updates}</div>` : ''}</div>
        <div class="composer-wrap">
          ${hierarchyPopoverOpen ? hierarchyPreview() : ''}
          ${composerNotice(session, blocked, sendBlocked || (queueing && approvals ? tr("Review pending command") : ''))}
          ${workspaceChoice(session)}
          ${queuedPrompts(session)}
          <div class="composer">
            ${draft}
            <label class="sr-only" for="prompt">${tr("Message Agrippa")}</label><textarea id="prompt" data-draft="prompt:${esc(session?.id || 'new')}" rows="2" placeholder="${tr("Message Agrippa")}"></textarea>
            <div class="composer-actions">
              ${uiButton(`<span>${esc(key ? key.slice(key.indexOf('/') + 1) : tr("Models"))}</span>${icon('down')}`, 'toggleHierarchyPreview', [], 'secondary model-toggle', `aria-expanded="${hierarchyPopoverOpen}" ${tip(model)}`)}
              ${uiButton(icon('settings') + tr("Agent"), 'openView', ['settings', 'agent'], 'secondary', tip(tr("Global agent settings")))}
              ${session?.textOnly ? '' : uiButton(icon('branch') + tr("Side task"), 'startTask', [], 'secondary', taskBlock ? `disabled title="${esc(taskBlock)}"` : '')}
              ${uiButton((queueing ? tr("Queue") : tr("Send")) + icon('up'), 'sendMain', [], 'primary send', sendBlocked ? `disabled title="${esc(sendBlocked)}"` : '')}
            </div>
          </div>
          <div class="composer-meta"><span>${queueing ? session.followUps?.items?.length && !session.followUps.after ? tr("Enter to queue · Paused until you resume") : tr("Enter to queue · Sends after a successful reply") : tr("Enter to send · Shift+Enter for a new line")}</span></div>
        </div>
      </section>${side ? sidePane(side) : ''}
    </div>
  </main>`;
}
function sidePane(item) {
  const locked = ['running', 'intervened', 'ending', 'summarizing', 'merged'].includes(item.state);
  const canEnd = ['running', 'intervened', 'completed'].includes(item.state);
  const blocked = executionBlockReason();
  const waiting = pendingSideSend?.id === item.id;
  const needsModel = item.state === 'needs model' && !currentModel();
  const reason = blocked || modelSignInReason() || (waiting ? tr("Sending…") : needsModel ? tr("Choose an available model before sending.") : '') || (locked ? tr("Wait for this task to finish before sending another message.") : '');
  const label = { ending: tr("Finishing reply…"), summarizing: tr("Summarizing…"), merged: tr("Merged") }[item.state] || tr("End & merge");
  const visible = list(item.transcript).filter(message => message.role !== 'system');
  return `<aside class="side" aria-label="${tr("Side task")}"><header class="sidehead"><div><strong>${tr("Side task")}</strong><span class="badge">${esc(tr(item.state))}</span></div>${button(tr("Back to conversation"), 'task.closePane', {}, { label: tr("Hide side task") })}</header>
    <div class="sidebody" data-scroll-key="side:${esc(item.id)}" data-follow="true"><h2>${esc(item.title)}</h2>${visible.length ? messages(visible, item.id) : `<p class="caption">${tr("Preparing this side task…")}</p>${runtimeStatusMarkup(item.id)}`}${list(state.pendingApprovals).filter(approval => approval.gatewaySessionID === item.id).map(safetyApprovalCard).join('')}</div>
    <div class="side-composer-wrap">
      ${item.state === 'merged' ? `<p>${tr('The summary is in the parent conversation.')}</p>${button(tr('Back to conversation'), 'task.closePane')}` : `
      ${needsModel ? modelSetup() : ''}
      <label class="sr-only" for="taskprompt">${tr("Message side task")}</label><textarea id="taskprompt" data-draft="taskprompt:${esc(item.id)}" placeholder="${tr('Message side task')}" rows="2" ${reason && !waiting ? `disabled title="${esc(reason)}"` : ''}></textarea><div class="side-tools">${uiButton(tr("Send"), 'sendTask', [], 'primary', reason ? `disabled title="${esc(reason)}"` : '')}${item.state === 'running' ? button(tr("Intervene"), 'task.intervene', { id: item.id }, { reason: blocked, label: tr("Mark this task as intervened. This does not stop it.") }) : ''}${button(label, 'task.end', { id: item.id }, { reason: canEnd ? blocked : tr("This task cannot be ended again.") })}</div><p class="caption">${tr("Context from this conversation. End & merge waits for the reply, then summarizes into the parent.")}</p>`}</div>
  </aside>`;
}
function messages(items, owner) {
  const xs = list(items);
  const markup = xs.map((message, index) => {
    const role = ['assistant', 'user', 'system'].includes(message.role) ? message.role : 'system';
    const content = role === 'assistant' ? renderModelText(message.text) : esc(message.text).replace(/\n/g, '<br>');
    const session = state.sessions.find(item => item.id === owner);
    const canHatch = session && message.canonicalAnchor?.conversationID === owner && message.completion === 'complete' && role === 'assistant' && message.text?.trim();
    const hatch = canHatch ? uiButton(tr("Continue…"), 'chooseContinuation', [owner, message.id], 'secondary', conversationBusy(session) ? `disabled title="${tr('Wait for this conversation to become idle.')}"` : '') : '';
    const copy = message.text && role === 'assistant' ? uiButton(tr("Copy reply"), 'copyReply', [owner, index], 'copy-reply') : '';
    return `<div tabindex="-1" data-owner="${esc(owner)}" data-index="${index}" class="message ${role}" data-message-id="${esc(message.id || '')}"><span class="message-role">${role === 'assistant' ? 'Agrippa' : role === 'user' ? tr("You") : tr('System')}</span>${content}${hatch || copy ? `<div class="row-actions">${copy}${hatch}</div>` : ''}</div>`;
  }).join('');
  return markup + (owner ? runtimeStatusMarkup(owner) : '');
}
function processLabel(phase) {
  return { starting: tr("Starting the local engine"), thinking: tr("Thinking"), writing: tr("Writing response"), running: tr("Running command"), reading: tr("Reading files"), searching: tr("Searching files"), writing_file: tr("Writing files"), tool: tr("Using tool"), waiting: tr("Waiting for approval"), ready: tr("Response complete"), error: tr("Stopped") }[phase] || phase;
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
  const rows = steps.map(step => `<div class="trace-step ${step.active ? 'active' : ''}"><strong>${esc(processLabel(step.phase || 'tool'))}</strong>${step.detail ? `<span class="trace-detail">${esc(tr(step.detail))}</span>` : ''}</div>`).join('');
  return `<details class="process-trace ${['error', 'waiting'].includes(phase) ? phase : ''}" data-detail-key="trace:${esc(id)}:${status.active ? 'progress' : 'result'}" ${status.active ? 'open' : ''}><summary>${esc(processLabel(phase))}${status.active ? ` <span class="process-elapsed" data-started="${esc(status.startedAt || status.updatedAt || '')}">${processElapsed(status.startedAt || status.updatedAt)}</span>` : ''}</summary><div class="trace-steps">${rows}</div></details>`;
}
function safetyApprovalCard(approval) {
  return `<section tabindex="-1" class="command-approval ${approval.reviewerFailure ? 'review-failed' : ''}"><div class="section-heading"><strong>${approval.reviewerFailure ? tr("Review failed — approval required") : tr("Command approval required")}</strong></div><pre>${esc(approval.command)}</pre><p>${esc(approval.reason)}</p>${approval.reviewerFailure ? `<p><strong>${tr("Reviewer unavailable:")}</strong> ${esc(approval.reviewerFailure)}</p>` : ''}<details data-detail-key="approval:${esc(approval.id)}"><summary>${tr("Why does Agrippa want this?")}</summary><p>${esc(approval.context || tr("No additional context."))}</p></details><div class="row-actions">${button(tr("Reject"), 'command.reject', { id: approval.id })}${button(tr("Approve command"), 'command.approve', { id: approval.id }, { className: 'primary' })}</div></section>`;
}
function copyReply(owner, index) {
  const items = owner === null ? active()?.fork?.inheritedMessages : owner === active()?.id ? active()?.messages : task()?.transcript?.filter(message => message.role !== 'system');
  const message = items?.[index];
  if (message?.role === 'assistant') copyText(message.text);
}
function hierarchyPreview() {
  return `<section class="hierarchy-popover" aria-label="${tr("Execution models")}">
    <div class="section-heading"><h2>${tr("Execution models")}</h2>${uiButton(tr("Close"), 'toggleHierarchyPreview')}</div>
    ${modelModes()}
    ${state.preferences.singleModelMode ? '' : routeRows(state.modelHierarchy)}
    ${catalogPicker()}
    ${uiButton(tr("Model settings"), 'openView', ['settings', 'models'])}</section>`;
}
function fitModelPicker() {
  const picker = document.querySelector('.hierarchy-popover');
  if (!picker) return;
  const trigger = document.querySelector('.composer').getBoundingClientRect();
  const bounds = document.querySelector('.chat').getBoundingClientRect();
  picker.style.bottom = `${bounds.bottom - trigger.top + 6}px`;
  picker.style.maxHeight = `${Math.max(100, trigger.top - bounds.top - 16)}px`;
}
window.addEventListener?.('resize', fitModelPicker);
function toggleHierarchyPreview() {
  hierarchyPopoverOpen = !hierarchyPopoverOpen;
  modelSearch = '';
  discardDrafts('model-search');
  render();
  document.querySelector(hierarchyPopoverOpen ? '.hierarchy-popover button' : '.model-toggle')?.focus();
}
function startTask() { if (executionBlockReason() || !active() || active().fork || active().textOnly) return; hierarchyPopoverOpen = false; sideTaskDraftOpen = true; render(); document.getElementById('side-task-title')?.focus(); }
function cancelTaskDraft() { sideTaskDraftOpen = false; render(); document.getElementById('prompt')?.focus(); }
function createSideTask() {
  const field = document.getElementById('side-task-title'), title = field?.value.trim(), parent = active();
  if (!title) { field?.focus(); return; }
  if (!parent || parent.fork || executionBlockReason() || pendingTaskStart) return;
  pendingTaskStart = { sessionID: parent.id, field, value: field.value, prior: new Set(state.sideTasks.map(item => item.id)) };
  send('task.start', { title, sessionID: parent.id });
}
function acknowledgeSideWork() {
  const start = pendingTaskStart;
  if (start) {
    const created = state.sideTasks.some(item => item.sessionID === start.sessionID && !start.prior.has(item.id) && item.title === start.value.trim());
    if (created && start.field.value === start.value) {
      start.field.value = '';
      if (start.sessionID === state.selectedSessionID) sideTaskDraftOpen = false;
    }
    if (created || !state.sessions.some(item => item.id === start.sessionID)) pendingTaskStart = null;
  }
  const pending = pendingSideSend;
  if (!pending) return;
  const side = state.sideTasks.find(item => item.id === pending.id);
  if (!side) { pendingSideSend = null; return; }
  const accepted = list(side.transcript).slice(pending.count).some(item => item.role === 'user' && item.text === pending.value.trim());
  if (!accepted) return;
  if (pending.field.value === pending.value) pending.field.value = '';
  pendingSideSend = null;
}
function sendMain() {
  const field = document.getElementById('prompt'), text = field?.value.trim(), session = active();
  if (!text) { field?.focus(); return; }
  if (mainSendBlockReason(session)) return;
  const after = queuePredecessor(session), itemID = after ? operationID() : null;
  pendingMainSend = { owner: connection.runtimeOwner, sessionID: session?.id, field, value: field.value, itemID,
    count: list(session?.messages).length, messageIDs: new Set(list(session?.messages).map(item => item.id).filter(Boolean)) };
  const posted = after ? send('message.queue', { text, sessionID:session.id, after, itemID }) :
    send('message.send', { text, sessionID: session?.id });
  if (!posted) { pendingMainSend = null; render(); }
}
function acknowledgeMainSend() {
  const pending = pendingMainSend;
  if (!pending || pending.owner !== connection.runtimeOwner) return;
  const session = state.sessions.find(item => item.id === pending.sessionID);
  if (!session) { pendingMainSend = null; return; }
  // A periodic push, old identical text or another conversation is not an ACK.
  // Native's published user row confirms admission, not model success. An
  // unknown/failed runtime intent still keeps its own fence.
  const accepted = pending.itemID ?
    list(session.followUps?.items).some(item => item.id === pending.itemID && item.text === pending.value.trim()) ||
    list(state.conversationIntents).some(item => item.id === pending.itemID && item.conversationID === session.id) :
    list(session?.messages).slice(pending.count).some(item => item.role === 'user' &&
    String(item.text).trim() === pending.value.trim() && (!item.id || !pending.messageIDs.has(item.id)));
  if (!accepted) return;
  // The user may already be writing a different draft, even in another tab.
  if (pending.field.value === pending.value) pending.field.value = '';
  pendingMainSend = null;
}
function sendTask() {
  const item = task(), field = document.getElementById('taskprompt'), text = field?.value.trim();
  if (!text) { field?.focus(); return; }
  if (!item || field.disabled || executionBlockReason() || pendingSideSend) return;
  pendingSideSend = { id: item.id, count: list(item.transcript).length, field, value: field.value };
  send('task.message', { id: item.id, text });
}
function openView(next, tab) {
  const nextTab = tab === 'agrippa' ? 'connection' : tab || settingTab;
  const enteringModels = next === 'settings' && nextTab === 'models' && (view !== 'settings' || settingTab !== 'models');
  if (next !== view || nextTab !== settingTab) clearVisibleSecrets();
  if (next !== 'settings' || nextTab !== 'providers') providerForm = null;
  if (enteringModels) { modelSearch = ''; discardDrafts('model-search'); }
  view = next;
  settingTab = nextTab;
  openMenu = null;
  hierarchyPopoverOpen = false;
  sidebarOpen = false;
  // Entry is the only automatic request trigger; renders and state pushes never retry.
  if (enteringModels && eligibleCodexProviders().length && !connection.codexVersion?.status && !codexVersionPending()) send('codex.version.refresh', {});
  render();
  if (next === 'chat') {
    const field = document.getElementById(task() ? 'taskprompt' : 'prompt');
    if (field && !field.disabled) field.focus({ preventScroll: true });
  }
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
function renameSession(id) { const item = state.sessions.find(session => session.id === id); if (item) openEditor('session', tr("Rename conversation"), { title: item.title }, id); }
function renameProvider(id) { const item = state.providers.find(provider => provider.id === id); if (item) openEditor('provider', tr("Rename provider"), { title: item.title }, id); }
function addMemory() { openEditor('memory', tr("Add memory"), { title: '' }); }
function editMemory(id) { const item = list(state.memories).find(memory => memory.id === id); if (item) openEditor('memory', tr("Edit memory"), { title: item.text }, id); }
function addSkill() { openEditor('skill', tr("Create skill"), { title: '', content: '' }); }
function editSkill(id) { const item = list(state.skills).find(skill => skill.id === id); if (item) openEditor('skill', tr("Edit skill"), { title: item.name, content: item.content }, id); }
function saveEditor() {
  const title = document.getElementById('editor-title')?.value.trim();
  if (!title || !editor) return;
  const { kind, id } = editor;
  const content = document.getElementById('editor-content')?.value.trim();
  if (kind === 'skill' && !content) return;
  const actions = {
    queue: ['queue.edit', {sessionID:editor.values.sessionID,itemID:id,text:title}],
    session: ['session.rename', { id, title }], provider: ['provider.rename', { id, title }],
    memory: [id ? 'memory.update' : 'memory.add', id ? { id, text: title } : { text: title }],
    skill: ['skill.save', { ...(id ? { id } : {}), name: title, content }],
  };
  editor = null;
  discardDrafts('editor-');
  send(...actions[kind]);
  restoreFocus();
}
function chooseContinuation(sessionID, messageID) {
  const session = state.sessions.find(item => item.id === sessionID);
  const message = session?.messages.find(item => item.id === messageID);
  if (!session || !message?.canonicalAnchor || conversationBusy(session)) return;
  rememberFocus();
  hatchChoice = { operationID: operationID(), parentSessionID: sessionID, parentMessageID: messageID,
    expectedRevision: session.transcriptRevision, title: `Hatched: ${session.title || 'conversation'}`.slice(0, 200) };
  render(); document.querySelector('[data-call="continueHere"]')?.focus();
}
function continueHere() {
  const parent = hatchChoice?.parentSessionID;
  hatchChoice = null; returnFocus = null; continueHereSessionID = parent || null;
  if (parent && state.selectedSessionID !== parent) send('session.select', { id: parent });
  render();
}
function continueHatched() {
  if (!hatchChoice) return;
  send('conversation.hatch', { ...hatchChoice });
}
function previewSummary(sessionID, summaryOperationID) {
  const item = list(state.conversationIntents).find(item => item.id === summaryOperationID && item.conversationID === sessionID && item.purpose === 'summary' && item.status === 'complete');
  if (!item) return;
  const source = state.sessions.find(s => s.id === sessionID);
  const parentID = source?.fork?.parentSessionID || source?.canonicalParentID;
  const parent = state.sessions.find(s => s.id === parentID);
  const messages = list(source?.messages);
  const end = messages.findIndex(m => m.id === item.messageID);
  const label = end < 0 ? '' : messages.slice(0, Math.max(0,end - 1)).reverse()
    .find(m => m.role === 'user')?.text;
  rememberFocus();
  summaryPreview = {
    sessionID, summaryOperationID, operationID: operationID(), text: item.text,
    parentID, targetRevision: parent?.transcriptRevision,
    sourceTitle: source ? conversationTitle(source) : tr("Unavailable"),
    parentTitle: parent ? conversationTitle(parent) : tr("Unavailable"),
    lastQuestion: label ? String(label).slice(0, 200) : ''
  };
  render(); document.querySelector('[data-call="closeDialog"]')?.focus();
}
function summaryReturnBlock() {
  const preview = summaryPreview;
  if (!preview) return tr("Unavailable");
  const source = state.sessions.find(s => s.id === preview.sessionID);
  const parent = state.sessions.find(s => s.id === preview.parentID);
  if (!source || !parent || parent.archived || (source.fork?.parentSessionID || source.canonicalParentID) !== preview.parentID)
    return tr("Open the original conversation in this profile before returning the summary.");
  if (parent.transcriptRevision !== preview.targetRevision)
    return tr("The parent changed. Close this preview and review it again.");
  if (conversationBusy(source) || conversationBusy(parent)) return tr("Wait for the current work to finish.");
  return executionBlockReason();
}
function confirmSummaryReturn() {
  if (!summaryPreview) return;
  if (summaryReturnBlock()) return;
  const { sessionID, summaryOperationID, operationID, parentID, targetRevision } = summaryPreview;
  send('conversation.summary.attach', { sessionID, summaryOperationID, operationID, parentID, targetRevision });
}
function closeDialog() {
  hatchChoice = null; summaryPreview = null;
  pendingDeleteSessionID = null;
  confirmProviderID = null;
  editor = null;
  openMenu = null;
  discardDrafts('editor-');
  render(); restoreFocus();
}
function menu() {
  if (hatchChoice) {
    const pending = list(state.conversationIntents).find(item => item.id === hatchChoice.operationID);
    const session = state.sessions.find(item => item.id === hatchChoice.parentSessionID);
    const stale = session?.transcriptRevision !== hatchChoice.expectedRevision;
    return dialogMarkup(tr("Where do you want to continue?"), `<p>${tr("The child inherits canonical model and tool context through this completed reply. Creating it sends no prompt. Your parent draft stays here; the child starts with its own empty draft.")}</p><p class="caption">${tr("Workspace references are shared; active processes and approvals are not copied.")}</p>${pending ? `<p role="status">${tr("Saved operation:")} ${esc(tr(pending.status))}${tr(". Close this dialog to check its status in the parent.")}</p>` : stale ? `<p role="alert">${tr("The parent changed. Close and choose a reply again.")}</p>` : ''}`, `${uiButton(tr("Continue here"), 'continueHere')}${uiButton(tr("Continue in hatched conversation"), 'continueHatched', [], 'primary', pending || stale ? 'disabled' : '')}`);
  }
  if (summaryPreview) {
    const pending = list(state.conversationIntents).find(item => item.id === summaryPreview.operationID);
    const reason = pending ? '' : summaryReturnBlock();
    return dialogMarkup(tr("Return summary to parent?"), `<dl class="summary-info">
      <dt>${tr("From")}</dt><dd>${esc(summaryPreview.sourceTitle)}</dd>
      <dt>${tr("Return to")}</dt><dd>${esc(summaryPreview.parentTitle)}</dd>
      <dt>${tr("Includes")}</dt><dd>${tr("Saved summary only")} · ${Array.from(summaryPreview.text).length} ${tr("characters")}</dd>
      ${summaryPreview.lastQuestion ? `<dt>${tr("Last question before summary")}</dt><dd>${esc(summaryPreview.lastQuestion)}</dd>` : ''}
    </dl><p>${tr("Only this saved summary will be queued for the immediate parent's next turn. No automatic merge, prompt submission, or rewrite of past context.")}</p><pre class="summary-preview">${esc(summaryPreview.text)}</pre>${reason ? `<p class="disabled-reason" role="alert">${esc(reason)}</p>` : ''}${pending ? `<p role="status">${tr("Return operation:")} ${esc(tr(pending.status))}</p>` : ''}`, `${uiButton(tr("Cancel"), 'closeDialog')}${uiButton(tr("Confirm return to parent"), 'confirmSummaryReturn', [], 'primary', pending || reason ? 'disabled' : '')}`);
  }
  if (pendingDeleteSessionID) {
    const session = state.sessions.find(item => item.id === pendingDeleteSessionID);
    return dialogMarkup(tr("Delete conversation?"), `<p>“${esc(session?.title || tr("This conversation"))}${tr("” and its side tasks will be permanently deleted. This cannot be undone.")}</p>${session?.followUps?.items.length ? `<p>${tr("Unsent messages will also be deleted.")}</p>` : ''}`, `${uiButton(tr("Cancel"), 'cancelSessionDelete')}${uiButton(tr("Delete"), 'confirmSessionDelete', [], 'primary confirm-delete')}`, true);
  }
  if (confirmProviderID) return dialogMarkup(tr("Delete provider?"), `<p>${tr("This removes the provider and its execution routes. You can add it again later.")}</p>`, `${uiButton(tr("Cancel"), 'closeDialog')}${uiButton(tr("Delete provider"), 'deleteProviderConfirmed', [], 'primary confirm-delete')}`, true);
  if (editor?.kind === 'queue') return dialogMarkup(editor.title,
    `<form id="editor-form" data-submit="editor"><label>${tr("Message")}<textarea id="editor-title" data-draft="editor-title" rows="6" required>${esc(editor.values.title)}</textarea></label></form><p class="caption">${tr("Review and resume the queue after editing.")}</p>`,
    `${uiButton(tr("Cancel"),'closeDialog')}<button type="submit" form="editor-form" class="primary">${tr("Save")}</button>`);
  if (editor) return dialogMarkup(editor.title, `<form id="editor-form" data-submit="editor"><label>${editor.kind === 'memory' ? tr("Memory") : tr("Name")}<input id="editor-title" data-draft="editor-title" value="${esc(editor.values.title)}" required></label>${editor.kind === 'skill' ? `<label>${tr("Instructions")}<textarea id="editor-content" data-draft="editor-content" rows="7" required>${esc(editor.values.content)}</textarea></label>` : ''}</form>`, `${uiButton(tr("Cancel"), 'closeDialog')}<button type="submit" form="editor-form" class="primary">${tr("Save")}</button>`);
  const session = state.sessions.find(item => item.id === openMenu);
  if (!session) return '';
  return `<div class="menu" role="menu" aria-label="${tr("Conversation actions")}" style="left:${menuPoint.x}px;top:${menuPoint.y}px">${uiButton(tr("Rename"), 'renameSession', [session.id], 'menuitem', 'role="menuitem"')}${uiButton(session.pinned ? tr("Unpin") : tr("Pin"), 'sessionMenuAction', ['session.pin', session.id], 'menuitem', 'role="menuitem"')}${uiButton(session.archived ? tr("Restore") : tr("Archive"), 'sessionMenuAction', ['session.archive', session.id], 'menuitem', 'role="menuitem"')}${session.fork ? '' : uiButton(tr("Duplicate"), 'duplicateSession', [session.id], 'menuitem', 'role="menuitem"')}${button(tr("Export Markdown…"), 'session.export', { id: session.id }, { className: 'menuitem' })}${uiButton(tr("Delete"), 'deleteSession', [session.id], 'menuitem danger', 'role="menuitem"')}</div>`;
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
  if (pendingMainSend) pendingMainSend.field.value = '';
  pendingMainSend = null; continueHereSessionID = null;
  pendingSideSend = null; pendingTaskStart = null; lastNavigation = '';
  clearVisibleSecrets();
  discardDrafts('');
  codexVersionInFlight = false;
  codexVersionRequestState = '';
  scrollPositions.clear();
  editor = null; confirmProviderID = null; pendingDeleteSessionID = null; openMenu = null;
  hatchChoice = null; summaryPreview = null;
  providerForm = null; sideTaskDraftOpen = false; sessionSearch = '';
  modelSearch = ''; messageTarget = null; hierarchyPopoverOpen = false;
}
function noticeMarkup() {
  if (actionNotice) return `<div class="noticebar ${actionNotice.tone}" role="${actionNotice.tone === 'error' ? 'alert' : 'status'}"><span>${esc(actionNotice.text)}</span>${uiButton(tr("Dismiss"), 'dismissNotice')}</div>`;
  if (pendingOperation) return `<div class="noticebar pending" role="status"><span>${tr("Request sent:")} ${esc(pendingOperation.action)}${tr(". Waiting for native confirmation.")}</span></div>`;
  return '';
}
function dismissNotice() { actionNotice = null; render(); }
function fitPrompt(field) {
  if (!field) return;
  field.style.height = 'auto';
  if (field.value) field.style.height = `${field.scrollHeight}px`;
}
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
    for (const name of ['title', 'aria-label']) {
      if (placeholder.hasAttribute(name)) existing.setAttribute(name, placeholder.getAttribute(name));
      else existing.removeAttribute(name);
    }
    placeholder.replaceWith(existing);
  });
  fitPrompt(document.getElementById('prompt'));
  // Reused draft nodes need explicit automatic-version updates.
  document.querySelectorAll('[data-input="model-comparison-version"]').forEach(reconcileModelComparisonVersion);
  // Secret nodes are kept only in a local render variable. Reuse their exact DOM
  // node in the same open form; never read/copy the password during a receive.
  secrets.forEach(existing => {
    const replacement = document.getElementById(existing.id);
    if (replacement?.dataset.secret === existing.dataset.secret) replacement.replaceWith(existing);
    else existing.value = '';
  });
  document.querySelectorAll('[data-detail-key]').forEach(node => { if (details.has(node.dataset.detailKey)) node.open = details.get(node.dataset.detailKey); });
  if (pendingDeleteSessionID || confirmProviderID || editor || hatchChoice || summaryPreview) document.querySelector('.app-shell')?.setAttribute('inert', '');
  const focus = findFocus(identity);
  if (focus && !focus.disabled) {
    focus.focus({ preventScroll: true });
    if (selection && focus.setSelectionRange) focus.setSelectionRange(...selection);
  } else if (identity && !pendingDeleteSessionID && !confirmProviderID && !editor && !continueHereSessionID) {
    fallbackFocus()?.focus({ preventScroll: true });
  }
  document.querySelectorAll('[data-scroll-key]').forEach(node => {
    const prior = scrollPositions.get(node.dataset.scrollKey);
    if (prior) { node.scrollTop = prior.follow ? node.scrollHeight : prior.top; node.scrollLeft = prior.left; }
    else if (node.dataset.follow === 'true') node.scrollTop = node.scrollHeight;
  });
  const locationKey = view === 'chat' ? `chat:${state.selectedSessionID}` : `settings:${settingTab}`;
  if (lastNavigation !== locationKey) {
    document.querySelector(view === 'chat' ? '.tab.active' : '.settings-link.selected')?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    lastNavigation = locationKey;
  }
  fitModelPicker();
  revealMatch();
  if (continueHereSessionID && continueHereSessionID === active()?.id && view === 'chat') {
    const thread = document.querySelector('.thread');
    if (thread) thread.scrollTop = thread.scrollHeight;
    document.getElementById('prompt')?.focus({ preventScroll: true });
    continueHereSessionID = null;
  }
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
  locateMessage, copyReply, editQueued, showTurn, chooseContinuation, continueHere, continueHatched, previewSummary, confirmSummaryReturn,
  openView, toggleSidebar, requestMode, showProviderForm, showProviderCredentials, createCodexProvider, authorizeCredentialVault,
  copyProviderCode, copySetupCommand, compareProviderModels, renameProvider, confirmDeleteProvider,
  toggleHierarchyPreview, startTask, cancelTaskDraft, createSideTask, sendMain, sendTask,
  openSessionMenu, sessionMenuAction, duplicateSession, deleteSession, cancelSessionDelete,
  confirmSessionDelete, closeDialog, deleteProviderConfirmed, renameSession,
  addMemory, editMemory, addSkill, editSkill, dismissNotice,
};
document.addEventListener('click', event => {
  const control = event.target.closest?.('[data-action], [data-call]');
  if (hierarchyPopoverOpen && !event.target.closest?.('.hierarchy-popover, .model-toggle')) {
    hierarchyPopoverOpen = false;
    document.querySelector('.hierarchy-popover')?.remove();
    document.querySelector('.model-toggle')?.setAttribute('aria-expanded', 'false');
  }
  const sync = document.querySelector('.session-sync');
  if (sync && !sync.contains(event.target)) sync.open = false;
  if (control && !control.disabled) {
    if (control.dataset.call === 'copyCode') {
      copyText(control.closest('.code-block').querySelector('code').textContent);
      return;
    }
    if (openMenu && !control.closest('.menu') && control.dataset.call !== 'openSessionMenu') openMenu = null;
    if (control.dataset.action === 'session.export') openMenu = null;
    if (control.dataset.action === 'session.new') {
      sessionSearch = '';
      discardDrafts('session-search');
    }
    if (['session.select', 'session.new', 'task.select'].includes(control.dataset.action)) messageTarget = null;
    if (control.dataset.action) send(control.dataset.action, JSON.parse(control.dataset.payload || '{}'));
    else if (control.dataset.call === 'openSessionMenu') openSessionMenu(...JSON.parse(control.dataset.args || '[]'), event);
    else uiHandlers[control.dataset.call]?.(...JSON.parse(control.dataset.args || '[]'));
    return;
  }
  if (openMenu && !event.target.closest?.('.menu')) {
    openMenu = null;
    document.querySelector('.menu')?.remove();
    document.querySelectorAll('.ellipsis').forEach(node => node.setAttribute('aria-expanded', 'false'));
  }
});
document.addEventListener('submit', event => {
  const kind = event.target.dataset.submit;
  if (!kind) return;
  event.preventDefault();
  ({ agrippa: () => submitAgrippa(), endpoint: submitEndpoint, 'provider-credentials': submitProviderCredentials, editor: saveEditor })[kind]?.();
});
document.addEventListener('change', event => {
  const node = event.target;
  if (node.dataset.preference) send('preference.update', { [node.dataset.preference]: node.type === 'checkbox' ? node.checked : node.value });
  if (node.dataset.change === 'reviewer' && node.value) { const model = node.value; node.value = ''; send('approvalReviewer.enable', { model }); }
});
document.addEventListener('input', event => {
  if (event.target.id === 'prompt') fitPrompt(event.target);
  if (event.target.dataset.input === 'model-comparison-version') event.target.dataset.versionManaged = 'manual';
  if (event.target.id === 'session-search') {
    messageTarget = null;
    sessionSearch = event.target.value;
    render();
    document.querySelector('.session-list').scrollTop = 0;
  }
  if (event.target.id === 'model-search') {
    modelSearch = event.target.value;
    if (!composing) refreshCatalog();
    else renderDeferred = true;
  }
});
document.addEventListener('compositionstart', () => { composing = true; });
document.addEventListener('compositionend', () => { composing = false; if (renderDeferred) { renderDeferred = false; render(); } });
document.addEventListener('keydown', event => {
  if (event.isComposing || composing || event.keyCode === 229) return;
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f' && !document.querySelector('.confirm-card')) {
    event.preventDefault();
    const models = document.getElementById('model-search');
    if (!models && innerWidth <= 620 && !sidebarOpen) toggleSidebar();
    const search = models || document.getElementById('session-search');
    search?.focus(); search?.select?.();
    return;
  }
  if (event.key === 'Escape') {
    const sync = document.querySelector('.session-sync');
    if (sync?.open) { sync.open = false; sync.querySelector('summary')?.focus(); return; }
    if (pendingDeleteSessionID || confirmProviderID || editor || hatchChoice || summaryPreview || openMenu) { event.preventDefault(); closeDialog(); }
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
  if (event.key === 'Enter' && event.target.id === 'session-search' && sessionSearch.trim()) {
    event.preventDefault();
    document.querySelector('.session-list button.session')?.click();
    return;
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

window.agrippaDesktop?.subscribe(window.guardian.receive, window.guardian.actionError, action => {
  if (pendingOperation?.action === action) {
    pendingOperation = null;
    clearTimeout(pendingTimer);
    render();
  }
});
