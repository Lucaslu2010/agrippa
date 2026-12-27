'use strict';

// One render coordinator. Components return markup; event delegation is bound
// once. Draft controls are moved, not serialized, across native state pushes.
let openMenu = null;
let menuPoint = { x: 8, y: 8 };
let sidebarOpen = false;
let sidebarFolded = false;
let sessionSearch = '';
const expandedConversations = new Set();
let revealedConversation = null;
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
let composing = null;
let hatchChoice = null;
let restartChoice = null;
let summaryPreview = null;
// One WebKit handoff at a time, only until native publishes its saved user row.
// This is ephemeral UI state, not a runtime operation or permission to retry.
let pendingMainSend = null;
let continueHereSessionID = null;
function operationID() { return crypto.randomUUID(); }
let renderDeferred = false;
const draftNodes = new Map();
const draftFiles = new WeakMap();
const fileWarnings = new WeakMap();
const fileLimit = 8;
const scrollPositions = new Map();

function sessionBadge(session) {
  if (session?.textOnly) return tr("Text chat");
  if (session.repairTicketID) return tr("Isolated repair");
  if (session.syncPending) return localText('Sync pending','同步设置待生效');
  const metadata = syncMetadata(session);
  if (metadata?.automatic) return automaticSyncLabel(metadata.status);
  if (list(session.syncDevices).length || (!session.syncDevices && session.logicalSessionID)) return tr("Sync enabled");
  return syncMode() === 'selective' ? localText('Sync devices','同步设备') : tr("Local");
}
function syncMetadata(session) {
  return session?.logicalSessionID && list(connection.guardian?.sessions).find(item => item.logical_session_id === session.logicalSessionID);
}
// These paths are fixed UI symbols. No conversation text is used as SVG markup.
const symbols = {
  pencil: 'm15 5 4 4M4 20l4.5-1L20 7.5a2.8 2.8 0 0 0-4-4L4.5 15 4 20Z',
  lock:'M5 10h14v11H5zM8 10V7a4 4 0 1 1 8 0v3M12 14v3',
  shortcuts:'M2 5h20v14H2zM6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15h8',
  browser:'M3 4h18v16H3ZM3 9h18M6 6.5h.1M9 6.5h.1',
  narrow:'M6 2h12v20H6zM11 19h2',
  external:'M14 3h7v7M21 3 10 14M10 5H4v15h15v-6',
  aim:'M3 3l7 18 2-8 8-3zM19 1v4M17 3h4',
  terminal:'M3 4h18v16H3zM6 9l3.5 3L6 15m6 0h5',
  plus:'M12 5v14M5 12h14',
  copy:'M9 8h11v13H9zM6 16H4V3h11v2',
  interrupt:'M5 5h14v14H5z',
  clear:'M3 16 14 4l7 7-9 9H7zm5-5 8 5M9 20h12',
  panel:'M3 4h18v16H3zM14 4v16',
  sidebar:'M3 4h18v16H3zM10 4v16',
  changes:'M5 3h14v18H5zM9 9h6m-3-3v6m-3 4h6',
  outputs:'m3 7 9-4 9 4-9 4-9-4Zm0 5 9 4 9-4M3 17l9 4 9-4',
  history:'M3 11a9 9 0 1 1 3 7M3 5v6h6M12 7v5l3 2',
  close:'M6 6l12 12M6 18 18 6',
  back:'M19 12H5m7 7-7-7 7-7',
  refresh:'M20 10a8 8 0 1 0 0 5M20 4v6h-6',
  quote:'M4 6h6v7l-4 5H4l3-5H4zM14 6h6v7l-4 5h-2l3-5h-3z',
  edit:'M4 17l-1 4 4-1L21 6l-3-3L4 17Zm11-11 3 3M4 17l3 3',
  repeat:'M2 12c0-4 3-7 7-7h11m-4-4 4 4-4 4M22 12c0 4-3 7-7 7H4m4-4-4 4 4 4',
  rewind:'M4 5v6h6M4 11a8 8 0 1 1 2 7M12 8v5l3 2',
  chevronUp:'M6 15l6-6 6 6',
  question:'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM9 9a3 3 0 0 1 6 0c0 2-3 2.5-3 4M12 17h.01',
  check:'m5 12 4 4L19 6',
  next:'M4 12h16m-7-7 7 7-7 7',
  compose: 'M12 5H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-7 M10 14l1-4L19 2l3 3-8 8-4 1Z',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6',
  settings: 'M3 7h9m4 0h5M3 17h4m4 0h10M16 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM11 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
  folder: 'M3 6a1 1 0 0 1 1-1h6l2 2h8a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1ZM3 10h18',
  file: 'M6 3h8l5 5v13H5V3ZM14 3v6h5M9 13h6M9 17h4',
  photo: 'M3 4h18v16H3zM3 17l5-5 3 3 5-6 5 6M10 8a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
  sheet: 'M3 4h18v16H3zM3 9h18M3 14h18M9 9v11M15 9v11',
  archive: 'M4 8h16v13H4zM3 3h18v5H3zM10 12h4',
  codeFile: 'M8 7l-5 5 5 5m8-10 5 5-5 5M14 4l-4 16',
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
  const number = revisionGroups.get(session)?.number;
  const title = baseConversationTitle(session);
  return number ? `V${number} · ${title}` : title;
}
function editableTitle(session) {
  const title = session.title || '';
  if (session.untitled === false) return title;
  return /^(?:untitled|new session|new conversation|新对话|新建对话)$/i.test(title.trim()) ? '' : title;
}
function baseConversationTitle(session) { return editableTitle(session) || tr("New conversation"); }
function sessionRow(session, branch = null) {
  const selected = view === 'chat' && !session.archived && session.id === state.selectedSessionID;
  const title = esc(conversationTitle(session));
  const approval = list(state.pendingApprovals).some(item => item.gatewaySessionID === session.id);
  const status = questionFor(session.id) ? localText('Waiting for you','等你回答') : approval ? tr("Approval needed") : state.runtimeStatuses?.[session.id]?.active ? tr("Working…") : sessionBadge(session);
  const label = session.archived
    ? `<div class="session archived" title="${title}"><span class="name">${title}</span></div>${uiButton(tr("Restore"), 'sessionMenuAction', ['session.archive', session.id], 'restore', tip(`${tr("Restore")} ${session.title || 'conversation'}`))}`
    : `<button type="button" class="session ${selected ? 'selected' : ''}" title="${title}" aria-current="${selected ? 'page' : 'false'}" ${actionAttrs('session.select', { id: session.id })}><span class="name">${title}</span>${status === tr("Local") ? '' : `<span class="session-state">${status}</span>`}</button>`;
  const disclosure = branch?.count ? uiButton(icon('down'), 'toggleConversationChildren', [session.id],
    'session-branch-toggle', `aria-expanded="${branch.open}" ${branch.open ? `aria-controls="children-${esc(session.id)}"` : ''} ${tip(`${branch.open ? localText('Collapse nested conversations','折叠子对话') : localText('Expand nested conversations','展开子对话')} · ${conversationTitle(session)} (${branch.count})`)}`) : '';
  return `<div class="session-row" data-session-id="${esc(session.id)}">${disclosure}${label}${uiButton('…', 'openSessionMenu', [session.id], 'ellipsis', `${tip(tr("Conversation actions"))} aria-haspopup="menu" aria-expanded="${openMenu === session.id}"`)}</div>`;
}
function taskRow(item, parent) {
  const selected = view === 'chat' && item.id === task()?.id;
  const status = questionFor(item.id) ? localText('Waiting for you','等你回答') : list(state.pendingApprovals).some(approval => approval.gatewaySessionID === item.id) ? tr("Approval needed") : tr(item.state);
  return `<button type="button" class="session ${selected ? 'selected' : ''}" title="${esc(item.title)}" ${actionAttrs('task.select', { id: item.id })}><span class="name">${esc(item.title)}</span><span class="session-state">${esc(status)} · ${esc(conversationTitle(parent))}</span></button>`;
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
      hits.push(uiButton(`<span class="name">${esc(conversationTitle(owner))}</span><span class="snippet">${esc(snippet)}</span>`,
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
function toggleConversationChildren(id) {
  if (!expandedConversations.delete(id)) expandedConversations.add(id);
  render();
}
function conversationRows(sessions, query, matches) {
  const parent = new Map(), children = new Map();
  for (const row of sessions.values()) {
    const id = row.fork?.parentSessionID || row.canonicalParentID;
    if (sessions.has(id)) parent.set(row.id, id);
  }
  // A stale parent or a corrupt cycle must never make a conversation unreachable.
  const visited = new Set();
  for (const id of parent.keys()) {
    const path = new Set();
    for (let node = id; parent.has(node) && !visited.has(node); node = parent.get(node)) {
      if (path.has(node)) {
        let member = node;
        do {
          const next = parent.get(member);
          parent.delete(member);
          member = next;
        } while (member !== node);
        break;
      }
      path.add(node);
    }
    for (const item of path) visited.add(item);
  }
  if (revealedConversation !== state.selectedSessionID) {
    revealedConversation = state.selectedSessionID;
    for (let id = parent.get(revealedConversation); id; id = parent.get(id)) expandedConversations.add(id);
  }
  const visible = new Set(), pinned = new Set();
  const includePath = (set, id) => {
    for (; id && !set.has(id); id = parent.get(id)) set.add(id);
  };
  for (const row of sessions.values()) {
    if (row.pinned) includePath(pinned, row.id);
    if (matches(row)) includePath(visible, row.id);
  }
  const roots = [];
  for (const row of sessions.values()) {
    if (!visible.has(row.id)) continue;
    const id = parent.get(row.id);
    if (!id) { roots.push(row); continue; }
    if (!children.has(id)) children.set(id, []);
    children.get(id).push(row);
  }
  const node = row => {
    const items = children.get(row.id) || [];
    const open = items.length > 0 && (!!query || expandedConversations.has(row.id));
    const content = sessionRow(row, query ? null : {open, count:items.length});
    const group = open ? `<div class="session-children" id="children-${esc(row.id)}">${items.map(node).join('')}</div>` : '';
    return `<div data-conversation-node="${esc(row.id)}"${query && matches(row) ? ' data-title-match' : ''}>${content}${group}</div>`;
  };
  return {pinned:roots.filter(row=>pinned.has(row.id)).map(node), other:roots.filter(row=>!pinned.has(row.id)).map(node)};
}
function sidebar() {
  const query = sessionSearch.trim().toLocaleLowerCase();
  const matches = item => !query || conversationTitle(item).toLocaleLowerCase().includes(query);
  const parents = new Map(state.sessions.filter(item => !item.archived).map(item => [item.id, item]));
  const visible = conversationRows(parents, query, matches);
  const archived = state.sessions.filter(session => session.archived && matches(session));
  const tasks = state.sideTasks.filter(item => parents.has(item.sessionID) && matches(item));
  const group = (label, rows) => rows.length ? `<h2 class="list-heading">${label}</h2>${rows.join('')}` : '';
  const groups = group(icon('pin') + tr("Pinned"), visible.pinned) +
    group(tr("Conversations"), visible.other) +
    group(tr("Side tasks"), tasks.map(item => taskRow(item, parents.get(item.sessionID)))) +
    messageMatches(parents, query) + group(tr("Archived"), archived.map(sessionRow));
  return `<aside class="sidebar" aria-label="${tr("Conversations")}"><div class="brand"><strong>Agrippa</strong>${sidebarToggle(true)}</div>
    ${button(icon('compose') + tr('New chat') + (window.agrippaDesktop ? '<kbd>Ctrl+N</kbd>' : '<kbd>⌘N</kbd>'), 'session.new', {}, { className: 'new', reason: transitionPending() ? tr("Wait for the mode change.") : '' })}
    <label class="search-label" for="session-search">${icon('search')}<span class="sr-only">${tr("Search conversations and side tasks")}</span><input class="search" id="session-search" type="search" data-draft="session-search" placeholder="${tr("Search chats and tasks")}" value="${esc(sessionSearch)}"></label>
    <div class="session-list" data-scroll-key="sidebar">${query ? '' : taskCenter(parents,tasks)}${groups || `<p class="sidebar-empty">${query ? tr("No results") : tr("No conversations yet")}</p>`}</div>
    <footer class="sidebar-footer">
      ${uiButton(icon('settings') + tr('Settings'), 'openView', ['settings', 'connection'], 'navbtn', view === 'settings' ? 'aria-current="page"' : '')}
      <button type="button" class="connection-summary" ${tip(tr("Connection settings"))} ${callAttrs('openView', ['settings', 'connection'])}>${icon('device')}${isConnectedMode() ? tr("Connected") : tr("Local only")}<span>${transitionPending() ? tr("Switching…") : isConnectedMode() ? connectionStatus().label : tr("This computer")}</span></button>
    </footer>
  </aside>`;
}
function sidebarToggle(close=false) {
  const label=close ? localText('Hide conversations','收起对话列表') : tr('Open conversation sidebar');
  return uiButton(icon('sidebar'),'toggleSidebar',[],'secondary sidebar-switch',tip(label));
}
function executionBlockReason() {
  if (active()?.syncAccountID && centralUpgradeReason()) return centralUpgradeReason();
  if (transitionPending()) return tr("Wait for the mode transition before starting work.");
  if (isConnectedMode() && !connection.agrippa?.account?.id) return tr("Sign in to Agrippa, or switch to Local only, before starting work in this mode.");
  const sync = syncMetadata(active());
  if (sync?.automatic && sync.status === 'recovering') return localText('Agrippa is restoring this conversation.', 'Agrippa 正在恢复此对话。');
  if (sync?.automatic && (sync.owner_device !== connection.agrippa?.device_id || ['standby','remote'].includes(sync.status))) {
    if (sync.lease_active) return localText('Another device is running this conversation.', '此对话正在另一台设备运行。');
    if (sync.status === 'blocked') return syncRecoveryHint(sync.reason);
    if (canContinueSync(sync)) return localText('Choose “Continue here” in conversation sync to open the latest copy.', '在对话同步中选择“在此继续”，即可打开最新副本。');
    return localText('Waiting for automatic handoff.', '正在等待自动接管。');
  }
  return '';
}
function sessionSyncSummary(session) {
  if (session?.textOnly) return '<span class="badge neutral" title="' + tr("No tools or workspace in this chat.") + '">' + tr("Text chat") + '</span>';
  if (!session) return '';
  const metadata = syncMetadata(session), reason = transportReason() || centralUpgradeReason();
  const excluded = session.repairTicketID ? tr("Changes are isolated from the active extension.") :
    session.fork && !session.canonicalBinding ? tr("Legacy display-only hatch cannot be synchronized.") : '';
  return `<details class="session-sync" data-detail-key="sync:${esc(session.id)}"><summary>${sessionBadge(session)} ${icon('down')}</summary>
    <div class="sync-panel" data-scroll-key="sync:${esc(session.id)}"><h3>${tr("Conversation sync")}</h3>
    ${metadata?.automatic ? automaticSyncDetail(metadata) + continueSyncButton(metadata) : metadata?.revision ?
      `<p class="caption">${tr("Last committed revision:")} ${esc(metadata.revision)}</p>` : ''}
    ${session.workspacePath ? `<p class="caption">${esc(session.workspacePath)}</p>` : ''}
    ${excluded || reason ? `<p class="disabled-reason">${esc(excluded || reason)}</p>` : conversationSyncChoices(session)}
    ${excluded ? '' : uiButton(tr("Connection settings"), 'openView', ['settings', 'connection'])}</div></details>`;
}
function conversationSyncChoices(session) {
  const metadata = syncMetadata(session);
  if (metadata?.automatic && (metadata.owner_device !== connection.agrippa?.device_id ||
      ['standby','remote','recovering'].includes(metadata.status))) return '';
  const mode = syncMode(), devices = list(session.syncDevices);
  const note = session.syncPending || state.runtimeStatuses?.[session.id]?.active ? syncTimingNote() : '';
  if (session.syncIncoming && mode !== 'selective') {
    const names = devices.map(syncDeviceName).map(esc).join(' · ');
    return `<p>${localText('This chat keeps its original sync devices.', '接手后沿用这条对话原来的同步设备。')}</p>${names ? `<p>${names}</p>` : ''}`;
  }
  if (mode === 'off') return `<p>${localText('Sync from this computer is off.', '本机已关闭对外同步。')}</p>`;
  if (mode === 'all') {
    const names = devices.map(syncDeviceName).map(esc).join(' · ');
    return `<p>${localText('Full sync','全同步')} · ${names || localText('No devices selected','尚未选择设备')}</p>${note}`;
  }
  const scope = !session.syncOverride && session.syncFolder ? localText('Using folder default','跟随文件夹设置') : localText('This chat only','仅此对话');
  const save = session.workspacePath && (session.syncOverride || !session.syncFolder && devices.length) ?
    button(localText('Save for this folder','保存为文件夹默认设置'),'guardian.targets',{sessionID:session.id,scope:'folder',devices}) : '';
  const reset = session.syncOverride ? button(session.syncFolder ? localText('Use folder default','恢复文件夹默认设置') : localText('Reset selection','重置选择'),
    'guardian.targets',{sessionID:session.id,scope:'inherit',devices:[]}) : '';
  return `<p>${scope}</p>${syncDeviceChoices(session)}${note}
    ${save ? `<p class="caption">${localText('The folder default applies to existing and new chats unless they have their own selection.', '文件夹默认设置适用于现有和新建的对话，已单独设置的对话除外。')}</p>` : ''}
    ${save || reset ? `<div class="row-actions">${save}${reset}</div>` : ''}`;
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
  return !!questionFor(session?.id) || !!state.runtimeStatuses?.[session?.id]?.active || conversationOperations(session).some(operationUnresolved) ||
    list(state.pendingApprovals).some(item => item.gatewaySessionID === session?.id) ||
    state.sideTasks.some(item => item.sessionID === session?.id && ['running', 'intervened', 'ending', 'summarizing'].includes(item.state));
}
function conversationContext(session) {
  if (!session) return '';
  if (session.fork?.revisionMode) return revisionContext(session);
  const inherited = session.fork ? `<details class="inherited-context" data-detail-key="inherited:${esc(session.id)}"><summary>${tr("Inherited context · frozen at the selected parent reply")}</summary><p class="caption">${tr("Display provenance only. The runtime keeps the canonical model and tool history separately. Workspace files are shared, not isolated.")}</p>${messages(session.fork.inheritedMessages, null)}</details><div class="row-actions">${button(tr("Back to parent"), 'session.select', { id: session.fork.parentSessionID })}${session.canonicalBinding ? button(tr("Generate return summary"), 'conversation.summary.generate', { sessionID: session.id }, { reason: conversationBusy(session) ? tr("Wait for saved operations and running work to finish.") : executionBlockReason() }) : `<span class="disabled-reason">${tr("Legacy display-only hatch: execution is unavailable.")}</span>`}</div>` : '';
  const remoteParent = !session.fork && session.canonicalParentID ? `<div class="notice"><p>${tr("Recovered canonical child. Its inherited display prefix is not available on this device.")}</p>${state.sessions.some(item => item.id === session.canonicalParentID) ? button(tr("Back to parent"), 'session.select', { id: session.canonicalParentID }) : `<p class="caption">${tr("The immediate parent is not available in this profile on this device.")}</p>`}${button(tr("Generate return summary"), 'conversation.summary.generate', { sessionID: session.id }, { reason: conversationBusy(session) ? tr("Wait for current operations.") : '' })}</div>` : '';
  return inherited + remoteParent + heartbeatFollowup(session);
}
function interruptionNotice() {
  return `<div class="notice warning" role="status">${tr("This step didn’t finish. Check any changes before you try again.")}</div>`;
}
function conversationUpdates(session) {
  if (!session) return '';
  const operations = conversationOperations(session);
  const pending = operations.filter(operationUnresolved).map(item => {
    const canceling = item.status === 'cancel_requested';
    const active = ['pending', 'running'].includes(item.status);
    if (item.kind === 'submit' && active && (questionFor(session.id) || (state.runtimeStatuses?.[session.id]?.active && !pendingCommand(session.id)))) return '';
    const inProgress = item.kind === 'hatch' ? tr('Creating a branch…') :
      item.kind === 'summaryAttach' ? tr('Returning the summary…') :
      item.purpose === 'summary' ? tr('Writing a summary…') :
      item.status === 'pending' ? tr('Sending…') : tr('Working on your reply…');
    const status = active ? inProgress : canceling
      ? tr('Waiting for cancellation. Any changes already made will remain.')
      : tr('We haven’t received confirmation. Check the status before sending again.');
    const check = button(tr('Check status'), 'conversation.reconcile', {operationID: item.id});
    const cancel = item.kind === 'submit' ? button(canceling ? localText('Retry cancel','重试取消') : tr('Cancel this turn'), 'conversation.cancel',
      {sessionID: item.conversationID, operationID: item.id}) : '';
    const restart = item.kind === 'submit' && !active ? uiButton(localText('Restart runtime…','重启运行时…'),
      'confirmRuntimeRestart',[item.id],'secondary') : '';
    return `<section class="notice${active ? ' in-progress' : ' warning'}" role="status"><p>${esc(status)}</p><div class="row-actions">${check}${cancel}${restart}</div></section>`;
  }).join('');
  const latest = operations.at(-1);
  const failureNotice = latest?.status === 'failed' && !list(session.messages).some(message =>
    message.id && message.id === latest.messageID && message.completion === 'interrupted') ? interruptionNotice() : '';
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
function queueTarget(session) {
  if (!session || session.textOnly || session.repairTicketID || session.archived) return null;
  return queuePredecessor(session) || conversationOperations(session).find(item=>
    item.kind==='submit' && item.purpose==='normal' && item.conversationID===session.id &&
    ['unknown','not_found','cancel_requested'].includes(item.status))?.id;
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
      ${queueOrder(item,index,session)}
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
  if (pendingSteers.has(session?.id)) return localText('Waiting for this turn to receive your note.','等待本轮接收补充。');
  if (questionFor(session?.id)) return localText('Finish the question before sending.','回答后可发送新消息。');
  return executionBlockReason() ||
    (!session ? tr("Start a conversation first.") : '') ||
    (!currentModel() ? tr("Choose an available model before sending.") : '') ||
    modelSignInReason() ||
    (pendingMainSend ? tr("Sending…") : '') ||
    (session?.fork && !session.canonicalBinding ? tr("This legacy hatch contains display provenance only; execution is unavailable.") : '') ||
    (queueTarget(session)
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
  if (questionFor(session?.id)) return '';
  if (!reason) return '';
  const approvals = list(state.pendingApprovals).some(item => item.gatewaySessionID === session?.id);
  const pending = conversationOperations(session).some(item => operationUnresolved(item) &&
    !(item.kind === 'submit' && state.runtimeStatuses?.[session?.id]?.active && item.status !== 'cancel_requested'));
  const side = state.sideTasks.find(item => item.sessionID === session?.id && ['running', 'intervened', 'ending', 'summarizing'].includes(item.state));
  if (approvals || pending) return `<div class="composer-block">${uiButton(approvals ? tr("Review pending command") : tr("View turn controls"), 'showTurn')}</div>`;
  if (side) return `<div class="composer-block">${button(tr("View running side task"), 'task.select', { id: side.id })}</div>`;
  if (!blocked && reason === modelSignInReason()) return `<div class="composer-block" role="status"><span>${esc(reason)}</span>${uiButton(tr("Manage providers"), 'openView', ['settings', 'providers'])}</div>`;
  if (!session?.messages?.length && (blocked || !currentModel() || !session)) return '';
  return `<div class="composer-block" role="status"><span>${esc(reason)}</span>${blocked ? uiButton(tr("Connection settings"), 'openView', ['settings', 'connection']) : !currentModel() ? modelSetup() : ''}</div>`;
}
function showTurn() {
  const node = document.querySelector('.thread .command-approval') || document.querySelector('.thread .turn-progress.active') || document.querySelector('.turn-updates');
  node?.scrollIntoView?.({ block: 'center' });
  (node?.querySelector('summary') || node)?.focus({ preventScroll: true });
}

function fileSize(bytes) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) { bytes /= 1024; unit++; }
  return Math.round(bytes * 10) / 10 + ' ' + units[unit];
}
function previewPending(files) { return files.some(item => !item.path); }
function previewFiles(field) { return active()?.textOnly ? [] : draftFiles.get(field) || []; }
function fileIcon(type) {
  if (/^(PNG|JPE?G|HEI[FC]|GIF|WEBP|BMP|TIFF?|AVIF|SVG)$/.test(type)) return 'photo';
  if (/^(XLSX?|CSV|TSV|ODS|NUMBERS)$/.test(type)) return 'sheet';
  if (/^(ZIP|RAR|TAR|GZ|7Z|XZ)$/.test(type)) return 'archive';
  if (/^(JSX?|TSX?|PY|HTML|CSS|JSON|SWIFT|GO|RS|CPP|JAVA)$/.test(type)) return 'codeFile';
  return 'file';
}
function fileCard(file, id, index) {
  const name = file.name || file.path.split(/[\\/]/).at(-1);
  const type = name.match(/^.+\.([a-z0-9]{1,10})$/i)?.[1].toUpperCase();
  const image = id && /^data:image\/(png|jpeg);base64,[a-zA-Z0-9+/]+=*$/.test(file.thumbnail)
    ? `<img src="${esc(file.thumbnail)}" alt="">` : '';
  return `<div class="${id ? 'composer-file' : 'message-file'}" role="listitem" title="${esc(file.path)}">
    <span class="file-preview">${icon(fileIcon(type))}${image}</span>
    <span class="file-detail"><bdi class="name">${esc(name)}</bdi><span>${esc(type || tr('File'))} · ${fileSize(file.size)}</span></span>
    ${id ? uiButton('×', 'removePastedFile', [id,index], 'file-remove', tip(tr('Remove file') + ' ' + name)) : ''}
  </div>`;
}
function userMessage(message) {
  const files = list(message.attachments);
  if (!files.length) return esc(message.text).replace(/\n/g, '<br>');
  return `${esc(originalText(message)).replace(/\n/g, '<br>')}<div class="message-files" role="list" aria-label="${tr('Local files')}">
    ${files.map(file => fileCard(file)).join('')}
  </div>`;
}
function filePreviews(id, files) {
  const issue = fileWarnings.get(files);
  const warning = issue ? `<div class="file-warning" role="status"><span>${esc(tr(issue))}</span>${uiButton('×','dismissFileWarning',[id],'file-remove',tip(tr('Dismiss')))}</div>` : '';
  if (!files.length) return warning;
  const key = id === 'prompt' ? active()?.id : task()?.id;
  return `${warning}<div class="composer-files" role="list" aria-label="${tr('Local files')}" data-scroll-key="files:${id}:${esc(key)}">
    ${files.map((file, index) => file.path ? fileCard(file, id, index)
      : `<span class="caption" role="status">${icon('file')} ${tr("Preparing preview…")}</span>`).join('')}
  </div>`;
}
function dismissFileWarning(id) {
  const field = document.getElementById(id);
  if (!field) return;
  fileWarnings.delete(draftFiles.get(field));
  render();
  field.focus({ preventScroll: true });
}
function removePastedFile(id, index) {
  const field = document.getElementById(id), files = draftFiles.get(field);
  if (!files?.[index]?.path) return;
  files.splice(index, 1);
  dismissFileWarning(id);
}
function pasteAsText(field, ticket, text, later = []) {
  text = text.replace(/\r\n?/g, '\n');
  const start = Math.min(ticket.start, field.value.length);
  const end = field.value.slice(start, ticket.end) === ticket.selected ? ticket.end : start;
  const offset = position => position < start ? position : start + text.length + Math.max(0, position - end);
  const selection = [offset(field.selectionStart), offset(field.selectionEnd), field.selectionDirection];
  field.value = field.value.slice(0, start) + text + field.value.slice(end);
  field.setSelectionRange(...selection);
  for (const next of later) if (!next.path) {
    next.start = offset(next.start);
    next.end = offset(next.end);
  }
}
function canAttach(field) {
  const session = active();
  return session && !session.textOnly && field && !field.disabled && !field.readOnly &&
    ['prompt', 'taskprompt', 'revision-prompt'].includes(field.id) &&
    (!document.querySelector('.confirm-card') || field.id === 'revision-prompt');
}
function carriesFiles(data) {
  return data.files?.length || Array.from(data.types || []).includes('Files') ||
    Array.from(data.items || []).some(item => item.kind === 'file');
}
function pasteFiles(event) {
  const field = event.target, data = event.clipboardData;
  if (!data || !canAttach(field)) return;
  const desktop = window.agrippaDesktop, web = window.webkit?.messageHandlers?.pastedFiles;
  if (!desktop?.pastedFiles && !web?.postMessage) return;
  const text = data.getData('text/plain');
  const types = Array.from(data.types || []);
  const hasFiles = carriesFiles(data) || types.some(type => type.startsWith('image/') || type === 'x-special/gnome-copied-files') ||
    (types.includes('text/uri-list') && /(?:^|\n)[ \t]*file:\/\//i.test(data.getData('text/uri-list')));
  const path = /^\s*["']?(?:\/(?!\/)|~\/|file:\/\/(?:localhost)?\/|[a-z]:[\\/])/i;
  if (!hasFiles) {
    if (text && !text.trim().split(/\r?\n/).every(line => path.test(line))) return;
    // A native paste can be opaque to WebKit. Do not intercept HTML or plain text.
    if (!text && (types.length || !web)) return;
  }
  event.preventDefault();
  attachFiles(field, data, hasFiles ? '' : text, () => {
    if (desktop?.pastedFiles) return desktop.pastedFiles(text);
    // Names let the host detect a changed Finder selection. Only native URLs confer access.
    return web.postMessage(hasFiles ? Array.from(data.files || [], file => file.name) : text);
  });
}
function clearFileDrop() {
  document.querySelector('[data-file-drop]')?.removeAttribute('data-file-drop');
}
function fileDrag(event) {
  const data = event.dataTransfer;
  if (!data || !carriesFiles(data)) return false;
  // Always stop the web view from navigating to a file or inserting its raw path.
  event.preventDefault();
  const desktop = window.agrippaDesktop, web = window.webkit?.messageHandlers?.droppedFiles;
  const panel = event.target.closest?.('.chat, .side, .revision-dialog');
  const field = panel?.querySelector('#prompt, #taskprompt, #revision-prompt');
  const allowed = canAttach(field) && (desktop?.droppedFiles || web?.postMessage);
  data.dropEffect = allowed ? 'copy' : 'none';
  if (event.type === 'drop') {
    clearFileDrop();
    if (allowed) {
      field.focus({ preventScroll: true });
      attachFiles(field, data, '', () => desktop?.droppedFiles ? desktop.droppedFiles() : web.postMessage(null));
    }
  } else if (!allowed || !panel.hasAttribute('data-file-drop')) {
    clearFileDrop();
    if (allowed) panel.setAttribute('data-file-drop', tr('Drop to attach files'));
  }
  return true;
}
async function attachFiles(field, data, fallback, read) {
  const files = draftFiles.get(field) || [];
  draftFiles.set(field, files);
  fileWarnings.delete(files);
  const start = field.selectionStart, end = field.selectionEnd;
  const ticket = { start, end, selected: field.value.slice(start, end) };
  const limitMessage = 'You can preview up to 8 files per message.';
  if (files.length + (data.files?.length || 1) > fileLimit) {
    if (fallback) pasteAsText(field, ticket, fallback);
    fileWarnings.set(files, limitMessage);
    render();
    return;
  }
  files.push(ticket);
  let response;
  try {
    // Consume this native gesture synchronously, before rebuilding the composer.
    const pending = read();
    render();
    response = await pending;
  } catch { response = []; }
  if (draftFiles.get(field) !== files) return;
  const index = files.indexOf(ticket);
  if (index < 0) return;
  const results = list(response);
  const overflow = response?.error === 'tooMany' || files.length - 1 + results.length > fileLimit;
  if (!overflow && results.length && results.every(item => typeof item?.path === 'string' && item.path &&
      typeof item.name === 'string' && item.name && Number.isFinite(item.size) && item.size >= 0)) {
    files.splice(index, 1, ...results.map(file => ({ ...file })));
  } else {
    files.splice(index, 1);
    if (fallback) pasteAsText(field, ticket, fallback, files.slice(index));
    if (overflow) fileWarnings.set(files, limitMessage);
    else if (response?.error === 'folder') fileWarnings.set(files, 'Select files inside the folder, then try again.');
    else if (response?.error === 'changed') fileWarnings.set(files, 'The clipboard changed. Copy the files again or drop them here.');
    else if (!fallback && response?.error !== 'empty') fileWarnings.set(files, 'No files added. Check that the files are downloaded and readable, then try again.');
  }
  if (document.getElementById(field.id) === field) render();
}
function chat(frame) {
  const session = active(), side = task(), blocked = executionBlockReason();
  const panel = bench(session);
  const asking = !!questionFor(session?.id);
  const sendBlocked = mainSendBlockReason(session), queueing = !asking && queueTarget(session);
  const files = previewFiles(draftNodes.get('prompt:' + session?.id));
  const sendReason = sendBlocked || (previewPending(files) ? tr("Preparing preview…") : '');
  const open = list(state.openSessionIDs).map(id => state.sessions.find(item => item.id === id && !item.archived)).filter(Boolean);
  if (session && !open.includes(session)) open.push(session);
  const tabs = open.map(item => {
    const title = conversationTitle(item), current = item === session;
    return `<div class="tab ${current ? 'active' : ''}">
      <button type="button" class="tab-label" title="${esc(title)}" ${actionAttrs('session.select', { id: item.id })} ${current ? 'aria-current="page"' : ''}>${esc(title)}</button>
      ${current ? uiButton(icon('pencil'), 'renameSession', [item.id], 'tab-rename', tip(tr("Rename conversation"))) : ''}
      ${button('×', 'session.closeTab', { id: item.id }, { className: 'tab-close', label: `${tr("Close tab")} · ${title}` })}</div>`;
  }).join('');
  const taskBlock = blocked || modelSignInReason() || (!session || session.fork ? tr("Use Continue on a completed reply to start a new branch.") : '');
  const starting = pendingTaskStart?.sessionID === session?.id && !!pendingTaskStart;
  const draft = sideTaskDraftOpen ? `<div class="side-task-draft"><label for="side-task-title">${tr("New side task")}</label><input id="side-task-title" data-draft="task-title:${esc(session?.id)}" placeholder="${tr("What should this task investigate?")}"><div class="row-actions"><span class="caption">${tr("Only the summary returns to this chat when you merge.")}</span>${uiButton(tr("Cancel"), 'cancelTaskDraft')}${uiButton(starting ? tr("Sending…") : tr("Start task"), 'createSideTask', [], 'primary', taskBlock || starting ? 'disabled' : '')}</div></div>` : '';
  const approvals = session ? safetyApprovals(session.id) : '';
  const updates = conversationUpdates(session) + approvals + steeringSummary(session);
  const empty = !session?.messages?.length && !updates && !asking && !session?.fork?.revisionMode;
  const key = session?.composerModel || currentModel(), model = key ? modelLabel(key) : tr("Models");
  return `<main class="workspace">
    <header class="workspace-header tabs">${sidebarToggle()}<nav class="tab-strip" data-scroll-key="tabs" aria-label="${tr("Open conversations")}">${tabs}</nav>${versionPicker(session)}${sessionSyncSummary(session)}${quickButton(session)}${benchToggle(session)}</header>
    <div class="content ${side ? 'has-side' : ''} ${benchContainer(panel)}" style="--bench-width:${panel?benchWidth(panel):0}px">
      <section class="chat ${empty ? 'fresh' : ''}" aria-label="${tr("Conversation")}">
        <div class="thread" data-scroll-key="thread:${esc(session?.id || 'new')}" data-follow="true">${conversationContext(session)}${empty ? emptyThread(session, blocked) : messages(session?.messages, session?.id, frame)}${updates ? `<div class="turn-updates" tabindex="-1">${updates}</div>` : ''}</div>
        ${followTurn(session?.id)}
        <div class="composer-wrap">
          ${hierarchyPopoverOpen ? hierarchyPreview() : ''}
          ${composerNotice(session, blocked, sendBlocked || (queueing && approvals ? tr("Review pending command") : ''))}
          ${workspaceChoice(session)}
          ${queuedPrompts(session)}
          <div class="composer">
            ${draft}
            ${filePreviews('prompt', files)}
            <label class="sr-only" for="prompt">${tr("Message Agrippa")}</label><textarea id="prompt" data-draft="prompt:${esc(session?.id || 'new')}" rows="2" placeholder="${asking ? localText('Write a draft while you decide…','可以先写草稿，回答后再发送…') : tr("Message Agrippa")}"></textarea>
            <div class="composer-actions">
              <div class="composer-model">
                ${uiButton(`<span>${esc(key ? key.slice(key.indexOf('/') + 1) : tr("Models"))}</span>${icon('down')}`, 'toggleHierarchyPreview', [], 'secondary model-toggle', `aria-expanded="${hierarchyPopoverOpen}" ${tip(model)}`)}
                ${benchEligible(session) ? effortSetting(key, true) : ''}
              </div>
              ${uiButton(icon('settings') + tr("Agent"), 'openView', ['settings', 'agent'], 'secondary', tip(tr("Global agent settings")))}
              ${session?.textOnly ? '' : uiButton(icon('branch') + tr("Side task"), 'startTask', [], 'secondary', taskBlock ? `disabled title="${esc(taskBlock)}"` : '')}
              ${queueing ? steerButton(session) : ''}
              ${uiButton((queueing ? localText('Queue','下轮再做') : tr("Send")) + icon('up'), 'sendMain', [], 'primary send', sendReason ? `disabled title="${esc(sendReason)}"` : '')}
            </div>
          </div>
          <div class="composer-meta">${sourceCount(session,files)}<span>${asking ? localText('Your draft stays here while you answer','回答问题时，草稿会保留') : queueing ? !queuePredecessor(session) || session.followUps?.items?.length && !session.followUps.after ? tr("Enter to queue · Paused until you resume") : tr("Enter to queue · Sends after a successful reply") : tr("Enter to send · Shift+Enter for a new line")}</span></div>
        </div>
      </section>${side ? sidePane(side) : benchMarkup(panel)}
    </div>
  </main>`;
}
function sidePane(item) {
  const locked = ['running', 'intervened', 'ending', 'summarizing', 'merged'].includes(item.state);
  const canEnd = ['running', 'intervened', 'completed'].includes(item.state);
  const blocked = executionBlockReason();
  const waiting = pendingSideSend?.id === item.id;
  const files = previewFiles(draftNodes.get('taskprompt:' + item.id));
  const needsModel = item.state === 'needs model' && !currentModel();
  const reason = blocked || modelSignInReason() || (waiting ? tr("Sending…") : needsModel ? tr("Choose an available model before sending.") : '') || (locked ? tr("Wait for this task to finish before sending another message.") : '');
  const sendReason = reason || (previewPending(files) ? tr("Preparing preview…") : '');
  const label = { ending: tr("Finishing reply…"), summarizing: tr("Summarizing…"), merged: tr("Merged") }[item.state] || tr("End & merge");
  const visible = list(item.transcript).filter(message => message.role !== 'system');
  return `<aside class="side" aria-label="${tr("Side task")}"><header class="sidehead"><div><strong>${tr("Side task")}</strong><span class="badge">${esc(tr(item.state))}</span></div>${button(tr("Back to conversation"), 'task.closePane', {}, { label: tr("Hide side task") })}</header>
    <div class="sidebody" data-scroll-key="side:${esc(item.id)}" data-follow="true"><h2>${esc(item.title)}</h2>${visible.length ? messages(visible, item.id) : `<p class="caption">${tr("Preparing this side task…")}</p>${runtimeStatusMarkup(item.id)}`}${safetyApprovals(item.id)}</div>
    <div class="side-composer-wrap">
      ${item.state === 'merged' ? `<p>${tr('The summary is in the parent conversation.')}</p>${button(tr('Back to conversation'), 'task.closePane')}` : `
      ${needsModel ? modelSetup() : ''}
      ${filePreviews('taskprompt', files)}
      <label class="sr-only" for="taskprompt">${tr("Message side task")}</label><textarea id="taskprompt" data-draft="taskprompt:${esc(item.id)}" placeholder="${tr('Message side task')}" rows="2" ${reason && !waiting ? `disabled title="${esc(reason)}"` : ''}></textarea><div class="side-tools">${uiButton(tr("Send"), 'sendTask', [], 'primary', sendReason ? `disabled title="${esc(sendReason)}"` : '')}${item.state === 'running' ? button(tr("Intervene"), 'task.intervene', { id: item.id }, { reason: blocked, label: tr("Mark this task as intervened. This does not stop it.") }) : ''}${button(label, 'task.end', { id: item.id }, { reason: canEnd ? blocked : tr("This task cannot be ended again.") })}</div><p class="caption">${tr("Context from this conversation. End & merge waits for the reply, then summarizes into the parent.")}</p>`}</div>
  </aside>`;
}
function messages(items, owner, frame) {
  const xs = list(items);
  const session = state.sessions.find(item => item.id === owner);
  const disabled = session && revisionBlock(session,'edit');
  const rewindDisabled = session && revisionBlock(session,'rewind');
  const markup = xs.map((message, index) => {
    const role = ['assistant', 'user', 'system'].includes(message.role) ? message.role : 'system';
    const interrupted = role === 'assistant' && message.completion === 'interrupted' &&
      !(session && conversationOperations(session).some(op => op.messageID === message.id && operationUnresolved(op)));
    if (role === 'assistant' && !interrupted && !message.text?.trim() && state.runtimeStatuses?.[owner]?.active) return '';
    const content = role === 'assistant' ? (frame ? frame.markdown(index,message.text) : renderModelText(message.text)) :
      role === 'user' ? userMessage(message) : esc(message.text).replace(/\n/g, '<br>');
    const canHatch = session && message.canonicalAnchor?.conversationID === owner && message.completion === 'complete' && role === 'assistant' && message.text?.trim();
    const hatch = canHatch ? uiButton(tr("Continue…"), 'chooseContinuation', [owner, message.id], 'secondary') : '';
    const revise = role === 'assistant' && message.text?.trim() ? regenerateAction(session,xs,index,disabled) : '';
    const actions = role === 'user' ? messageActions(session,message,index,disabled,rewindDisabled) : '';
    const source = xs[index-1];
    const review = role==='assistant' && session?.workspacePath && benchEligible(session) && source?.role==='user' && source.operationID ?
      uiButton(localText('View changes','查看改动'),'turnChanges',[source.operationID],'secondary',tip(localText('Changes in this turn','只看这轮的文件变更'))) : '';
    const copy = message.text && role === 'assistant' ? uiButton(tr("Copy reply"), 'copyReply', [owner, index], 'copy-reply') : '';
    const author = role === 'assistant' ? 'Agrippa' : role === 'user' ? tr("You") : tr('System') + sourceReceipt(message);
    const time = role === 'system' ? '' : messageTime(message.timestampMs);
    const html = `<div tabindex="-1" data-owner="${esc(owner)}" data-index="${index}" class="message ${role}" data-message-id="${esc(message.id || '')}"><span class="message-role">${author}${time}</span>${content}${interrupted ? interruptionNotice() : ''}${hatch || copy || revise || review ? `<div class="row-actions">${copy}${review}${revise}${hatch}</div>` : ''}</div>${actions}`;
    return frame ? frame.message(index,html) : html;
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
function safetyApprovals(sessionID) {
  const approvals = list(state.pendingApprovals).filter(item => item.gatewaySessionID === sessionID);
  const cards = approvals.map(safetyApprovalCard).join('');
  if (approvals.length < 2) return cards;
  const ids = approvals.map(item => item.id);
  const label = tr("Approve all {count} shown commands").replace('{count}', String(ids.length));
  return `${cards}<div class="row-actions">${button(label, 'command.approveShown', { sessionID, ids })}</div>`;
}
function safetyApprovalCard(approval) {
  return `<section tabindex="-1" class="command-approval ${approval.reviewerFailure ? 'review-failed' : ''}"><div class="section-heading"><strong>${approval.reviewerFailure ? tr("Review failed — approval required") : tr("Command approval required")}</strong></div><pre>${esc(approval.command)}</pre><p>${esc(approval.reason)}</p>${approval.reviewerFailure ? `<p><strong>${tr("Reviewer unavailable:")}</strong> ${esc(approval.reviewerFailure)}</p>` : ''}<details data-detail-key="approval:${esc(approval.id)}"><summary>${tr("Why does Agrippa want this?")}</summary><p>${esc(approval.context || tr("No additional context."))}</p></details><div class="row-actions">${button(tr("Reject"), 'command.reject', { id: approval.id })}${button(tr("Approve command"), 'command.approve', { id: approval.id }, { className: 'primary' })}</div></section>`;
}
function copyReply(owner, index) {
  const items = owner === null ? active()?.fork?.inheritedMessages : owner === active()?.id ? active()?.messages : task()?.transcript?.filter(message => message.role !== 'system');
  const message = items?.[index];
  if (message?.role === 'assistant') copyText(message.text);
}
function composerModelOptions(row) {
  const reason = executionBlockReason();
  const configuredCodex = [...executionKeys(), ...list(state.preferences.approvalReviewerHierarchy)]
    .map(key=>state.providers.find(provider=>key.startsWith(provider.id+'/')))
    .find(provider=>provider?.adapter === 'openai_codex' && !provider.paused);
  const search = modelSearch.trim().toLocaleLowerCase();
  const options = modelCatalog().filter(({provider,label}) => !provider.paused &&
    (provider.adapter !== 'openai_codex' || provider.id === configuredCodex?.id) &&
    label.toLocaleLowerCase().includes(search));
  return uiButton(localText('Use app default','使用应用默认值'),'selectComposerModel',[''],'secondary',
    `aria-pressed="${!row.composerModel}" ${reason ? 'disabled' : ''}`) +
    options.map(({key,label})=>uiButton(esc(label),'selectComposerModel',[key],'secondary',
      `aria-pressed="${row.composerModel === key}" ${reason ? 'disabled' : ''}`)).join('');
}
function hierarchyPreview() {
  const row = active();
  if (benchEligible(row)) {
    const search = tr("Search models or providers");
    return `<section class="hierarchy-popover" aria-label="${tr("Execution models")}">
      <div class="section-heading"><h2>${localText('Conversation model','对话模型')}</h2>${uiButton(tr("Close"), 'toggleHierarchyPreview')}</div>
      <p class="caption">${localText('Changes apply on the next model request.','更改将在下一次模型请求时生效。')}</p>
      <input type="search" id="model-search" data-draft="model-search" value="${esc(modelSearch)}" aria-label="${search}" placeholder="${search}">
      <div class="composer-model-options catalog-results">${composerModelOptions(row)}</div>
      ${uiButton(tr("Model settings"), 'openView', ['settings', 'models'])}</section>`;
  }
  return `<section class="hierarchy-popover" aria-label="${tr("Execution models")}">
    <div class="section-heading"><h2>${tr("Execution models")}</h2>${uiButton(tr("Close"), 'toggleHierarchyPreview')}</div>
    ${modelModes()}
    ${state.preferences.singleModelMode ? '' : routeRows(state.modelHierarchy)}
    ${catalogPicker()}
    ${uiButton(tr("Model settings"), 'openView', ['settings', 'models'])}</section>`;
}
function selectComposerModel(model) {
  const row = active();
  if (!benchEligible(row) || executionBlockReason()) return;
  const effort = state.preferences.modelEfforts?.[model] || 'default';
  if (send('composer.route',{sessionID:row.id,model,effort})) toggleHierarchyPreview();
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
function messageDraft(id) {
  const field = document.getElementById(id);
  if (!field) return null;
  const files = previewFiles(field);
  if (previewPending(files)) return null;
  const text = [field.value.trim(), ...files.map(item => item.path)].filter(Boolean).join('\n');
  if (!text) { field.focus(); return null; }
  return { field, value: field.value, files: files.slice(), text };
}
function clearSubmittedDraft({ field, value, files }) {
  if (field.value === value) field.value = '';
  const current = draftFiles.get(field);
  if (!current) return;
  fileWarnings.delete(current);
  for (const file of files) {
    const index = current.indexOf(file);
    if (index !== -1) current.splice(index, 1);
  }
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
  const accepted = list(side.transcript).slice(pending.count).some(item => item.role === 'user' && item.text === pending.text);
  if (!accepted) return;
  clearSubmittedDraft(pending);
  pendingSideSend = null;
}
function sendMain() {
  const draft = messageDraft('prompt'), session = active();
  if (!draft || mainSendBlockReason(session)) return;
  const { text } = draft;
  const after = queueTarget(session), itemID = after ? operationID() : null;
  pendingMainSend = { ...draft, owner: connection.runtimeOwner, sessionID: session?.id, itemID,
    count: list(session?.messages).length, messageIDs: new Set(list(session?.messages).map(item => item.id).filter(Boolean)) };
  const payload = {text, sessionID:session?.id, ...attachmentPayload(draft.files), ...sourcePayload(session,after)};
  const posted = after ? send('message.queue', { ...payload, after, itemID }) : send('message.send', payload);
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
    list(session.followUps?.items).some(item => item.id === pending.itemID && item.text === pending.text) ||
    list(state.conversationIntents).some(item => item.id === pending.itemID && item.conversationID === session.id) :
    list(session?.messages).slice(pending.count).some(item => item.role === 'user' &&
    String(item.text).trim() === pending.text && (!item.id || !pending.messageIDs.has(item.id)));
  if (!accepted) return;
  // The user may already be writing a different draft, even in another tab.
  clearSubmittedDraft(pending);
  draftSources.delete(pending.sessionID);
  pendingMainSend = null;
}
function sendTask() {
  const item = task(), draft = messageDraft('taskprompt');
  if (!item || !draft || draft.field.disabled || executionBlockReason() || pendingSideSend) return;
  pendingSideSend = { ...draft, id: item.id, count: list(item.transcript).length };
  send('task.message', { id: item.id, text: draft.text });
}
function openView(next, tab) {
  const nextTab = tab === 'agrippa' ? 'connection' : tab || settingTab;
  const enteringModels = next === 'settings' && nextTab === 'models' && (view !== 'settings' || settingTab !== 'models');
  if (next !== view || nextTab !== settingTab) { clearModelSync(); clearVisibleSecrets(); }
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
function toggleSidebar() {
  const mobile = innerWidth<=620;
  if (mobile) sidebarOpen = !sidebarOpen;
  else sidebarFolded = !sidebarFolded;
  render();
  const shown = mobile ? sidebarOpen : !sidebarFolded;
  document.querySelector(shown ? '.sidebar .sidebar-switch' : '.workspace-header .sidebar-switch')?.focus({preventScroll:true});
}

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
function renameSession(id) {
  const item = state.sessions.find(session => session.id === id);
  if (!item) return;
  const title = editableTitle(item);
  openEditor('session', tr("Rename conversation"), { title }, id);
  document.getElementById('editor-title')?.setSelectionRange(0, title.length);
}
function renameProvider(id) { const item = state.providers.find(provider => provider.id === id); if (item) openEditor('provider', tr("Rename provider"), { title: item.title }, id); }
function addMemory() { openEditor('memory', tr("Add memory"), { title: '' }); }
function editMemory(id) { const item = list(state.memories).find(memory => memory.id === id); if (item) openEditor('memory', tr("Edit memory"), { title: item.text }, id); }
function addSkill() { openEditor('skill', tr("Create skill"), { title: '', content: '' }); }
function editSkill(id) { const item = list(state.skills).find(skill => skill.id === id); if (item) openEditor('skill', tr("Edit skill"), { title: item.name, content: item.content }, id); }
function saveEditor() {
  const input = document.getElementById('editor-title');
  const title = input?.value.trim();
  if (editor?.kind === 'session' && input) {
    const error = !title ? tr("Enter a conversation name.") :
      new TextEncoder().encode(title).length > 1000 ? tr("Choose a shorter conversation name.") : '';
    input.setCustomValidity?.(error);
    if (error) {
      input.focus();
      input.reportValidity?.();
      return;
    }
  }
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
  if (!session || !message?.canonicalAnchor || executionBlockReason()) return;
  rememberFocus();
  hatchChoice = { operationID: operationID(), parentSessionID: sessionID, parentMessageID: messageID,
    expectedRevision: session.transcriptRevision, boundary:savedBoundary(session,message), title: `Hatched: ${session.title || 'conversation'}`.slice(0, 200) };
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
  const {boundary,...request} = hatchChoice;
  const parent = state.sessions.find(row=>row.id===request.parentSessionID);
  if (savedBoundary(parent,{id:request.parentMessageID}) !== boundary) return;
  send('conversation.hatch', {...request,expectedRevision:parent.transcriptRevision});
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
function confirmRuntimeRestart(id) {
  if (executionBlockReason()) return;
  rememberFocus();
  restartChoice = id;
  render();
}
function restartRuntime() {
  if (!restartChoice) return;
  const operationID = restartChoice;
  if (send('runtime.restart',{operationID})) closeDialog();
}
function closeDialog() {
  if (recoveryBusy()) return;
  clearModelSync();
  quick=null;
  projectDialogClosed();
  clearRevision();
  hatchChoice = null; summaryPreview = null; restartChoice = null;
  pendingDeleteSessionID = null;
  confirmProviderID = null;
  editor = null;
  openMenu = null;
  discardDrafts('editor-');
  render(); restoreFocus();
}
function menu() {
  if (restartChoice) return dialogMarkup(localText('Restart the runtime?','重启运行时？'),
    panelHint(localText('This interrupts all running conversations and side tasks. Work already done stays in place. Check the affected turns before sending again.',
      '这会中断所有正在运行的对话和支线任务。已经完成的操作会保留，请先检查受影响的轮次，再发送消息。')),
    uiButton(tr('Cancel'),'closeDialog',[],'secondary') + uiButton(localText('Restart runtime','重启运行时'),'restartRuntime',[],'primary'));
  if (modelSyncDialog) return modelSyncMarkup();
  if (quick) return quickMarkup();
  if (projectDialog?.kind==='sources') return sourceDialog();
  if (projectDialog) return projectModalMarkup();
  if (revisionDialog?.mode==='rewind') return rewindMarkup();
  if (revisionDialog) return revisionMarkup();
  if (hatchChoice) {
    const pending = list(state.conversationIntents).find(item => item.id === hatchChoice.operationID);
    const session = state.sessions.find(item => item.id === hatchChoice.parentSessionID);
    const stale = savedBoundary(session,{id:hatchChoice.parentMessageID}) !== hatchChoice.boundary;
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
    return dialogMarkup(tr("Delete conversation?"), `<p>“${esc(session ? conversationTitle(session) : tr("This conversation"))}${tr("” and its side tasks will be permanently deleted. This cannot be undone.")}</p>${session?.followUps?.items.length ? `<p>${tr("Unsent messages will also be deleted.")}</p>` : ''}`, `${uiButton(tr("Cancel"), 'cancelSessionDelete')}${uiButton(tr("Delete"), 'confirmSessionDelete', [], 'primary confirm-delete')}`, true);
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
  for (const [key, node] of draftNodes) if (key.startsWith(prefix)) {
    draftFiles.delete(node);
    node.value = '';
    draftNodes.delete(key);
  }
  // A form may still be mounted until the next render. Do not recapture its
  // discarded controls and let an old value override the next editor's defaults.
  document.querySelectorAll('[data-draft]').forEach(node => {
    if (node.dataset.draft.startsWith(prefix)) { draftFiles.delete(node); node.value = ''; node.removeAttribute('data-draft'); }
  });
}
// Keep only conversation composers across a mode switch. Account changes
// and sign-out discard the old account's drafts, including any attachments.
const profileDrafts = new Map();
function switchPrivateSurface(previous) {
  heartbeatDraft = null;
  heartbeatOnce.clear();
  const owner = previous.runtimeOwner;
  if (previous.mode !== connection.mode && owner && owner !== 'connected:signed-out') {
    document.querySelectorAll('[data-draft]').forEach(node => draftNodes.set(node.dataset.draft,node));
    const drafts = new Map();
    for (const [key,node] of draftNodes) {
      if (!/^(prompt|taskprompt|task-title):/.test(key) || node === pendingMainSend?.field ||
          node === pendingSideSend?.field || node === pendingTaskStart?.field) continue;
      if (!node.value && !draftFiles.get(node)?.length) continue;
      drafts.set(key,node);
      draftNodes.delete(key);
      node.removeAttribute('data-draft');
    }
    profileDrafts.set(owner,{drafts,sources:new Map(draftSources)});
  } else if (owner) profileDrafts.delete(owner);
  composing = null;
  resetPrivateSurface();
  const restored = profileDrafts.get(connection.runtimeOwner);
  if (!restored) return;
  profileDrafts.delete(connection.runtimeOwner);
  for (const [key,node] of restored.drafts) {
    node.setAttribute('data-draft',key);
    draftNodes.set(key,node);
  }
  for (const [id,selection] of restored.sources) draftSources.set(id,selection);
}
function resetPrivateSurface() {
  actionNotice = null;
  awaitingDeletedSessionID = null;
  pendingOperation = null;
  clearTimeout(pendingTimer);
  clearModelSync();
  quick=null;
  draftSources.clear();
  answerDrafts.clear();
  chosenLabels.clear();
  resetRevisions();
  resetBench();
  projectDialogClosed();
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
  expandedConversations.clear(); revealedConversation = null;
  modelSearch = ''; messageTarget = null; hierarchyPopoverOpen = false;
}
function noticeMarkup() {
  if (actionNotice) return `<div class="noticebar ${actionNotice.tone}" role="${actionNotice.tone === 'error' ? 'alert' : 'status'}"><span>${esc(actionNotice.text)}</span>${uiButton(tr("Dismiss"), 'dismissNotice')}</div>`;
  if (['guardian.policy','guardian.targets'].includes(pendingOperation?.action)) return `<div class="noticebar pending" role="status">${localText('Saving sync settings…','正在保存同步设置…')}</div>`;
  if (pendingOperation) return `<div class="noticebar pending" role="status"><span>${tr("Request sent:")} ${esc(pendingOperation.action)}${tr(". Waiting for native confirmation.")}</span></div>`;
  return '';
}
let displayedNotice = '';
function renderNotice() {
  const markup = noticeMarkup() + heartbeatAlert();
  if (markup === displayedNotice) return;
  document.getElementById('notice-slot').innerHTML = markup;
  displayedNotice = markup;
}
function dismissNotice() {
  actionNotice = null;
  renderNotice();
}
function fitPrompt(field) {
  if (!field) return;
  field.style.height = 'auto';
  if (field.value) field.style.height = `${field.scrollHeight}px`;
}
function render() {
  const root = document.getElementById('root');
  if (!document.getElementById('notice-slot')) {
    root.innerHTML = '<div class="app-shell"><div id="notice-slot" style="display:contents"></div><div class="app"></div></div><div id="menu-slot" style="display:contents"></div>';
  }
  renderNotice();
  if (composing) { renderDeferred = true; return; }
  renderDeferred = false;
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
  const frame = transcriptFrame();
  const main = document.querySelector('.app');
  const content = sidebar() + (view === 'settings' ? settings() : chat(frame));
  const overlay = menu();
  main.className = `app ${sidebarOpen ? 'sidebar-open' : ''} ${sidebarFolded?'sidebar-folded':''}`;
  main.innerHTML = content;
  document.getElementById('menu-slot').innerHTML = overlay;
  frame.restore();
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
  seedRewind();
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
  const shell = document.querySelector('.app-shell');
  if (document.querySelector('.confirm-card')) shell.setAttribute('inert', '');
  else shell.removeAttribute('inert');
  const focus = findFocus(identity);
  if (focus && !focus.disabled) {
    focus.focus({ preventScroll: true });
    if (selection && focus.setSelectionRange) focus.setSelectionRange(...selection);
  } else if (identity && !pendingDeleteSessionID && !confirmProviderID && !editor && !continueHereSessionID) {
    fallbackFocus()?.focus({ preventScroll: true });
  }
  frame.restoreReading();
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
  updateTurnJump();
  syncBench();
  mountConversationImages();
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
  ...heartbeatHandlers, showQuick, runQuick, selectComposerModel, ...sourceHandlers, ...flowHandlers, ...revisionHandlers, ...benchHandlers, ...browserHandlers, ...terminalHandlers, ...projectHandlers, ...subagentHandlers, ...recoveryHandlers,
  locateMessage, copyReply, editQueued, showTurn, chooseContinuation, continueHere, continueHatched, confirmRuntimeRestart, restartRuntime, previewSummary, confirmSummaryReturn,
  openView, openModelSync, toggleSidebar, toggleConversationChildren, requestMode, showProviderForm, showProviderCredentials, createCodexProvider, authorizeCredentialVault,
  copyProviderCode, copySetupCommand, compareProviderModels, renameProvider, confirmDeleteProvider,
  toggleHierarchyPreview, startTask, cancelTaskDraft, createSideTask, sendMain, sendTask, removePastedFile, dismissFileWarning,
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
  const picker = document.querySelector('.versions');
  if (picker && !picker.contains(event.target)) picker.open = false;
  const sync = document.querySelector('.session-sync');
  if (sync && !sync.contains(event.target)) sync.open = false;
  if (openMenu && control?.dataset.call !== 'openSessionMenu' &&
      (!event.target.closest?.('.menu') || control?.dataset.action === 'session.export')) {
    openMenu = null;
    document.querySelector('.menu')?.remove();
    document.querySelectorAll('.ellipsis').forEach(node => node.setAttribute('aria-expanded', 'false'));
    syncBench();
  }
  if (control && !control.disabled) {
    if (control.dataset.call === 'selectFileLine' && event.shiftKey) {
      selectFileLine(...JSON.parse(control.dataset.args),true);
      return;
    }
    if (control.dataset.call === 'copyCode') {
      copyText(control.closest('.code-block').querySelector('code').textContent);
      return;
    }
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
});
document.addEventListener('submit', event => {
  const kind = event.target.dataset.submit;
  if (!kind) return;
  event.preventDefault();
  ({ agrippa: () => submitAgrippa(), 'sync-models': submitModelSync, endpoint: submitEndpoint, 'provider-credentials': submitProviderCredentials, editor: saveEditor })[kind]?.();
});
document.addEventListener('change', event => {
  const node = event.target;
  if (node.dataset.change === 'workspace-device') return toggleSyncDevice(node);
  if (node.dataset.change === 'sync-provider' && modelSyncDialog && !modelSyncDialog.request) {
    if (node.checked) modelSyncDialog.selected.add(node.value);
    else modelSyncDialog.selected.delete(node.value);
    render();
    return;
  }
  if (node.dataset.change === 'model-effort') {
    const model = node.dataset.model, effort = node.value;
    // Keep both selectors on the host-confirmed value if a route change is rejected.
    node.value = node.dataset.current;
    if (!node.disabled && effort !== node.value) {
      const row = active();
      if (node.id === 'composer-effort' && benchEligible(row) && !executionBlockReason() &&
          model === (row.composerModel || currentModel())) send('composer.route',{sessionID:row.id,model,effort});
      else if (node.id === 'model-effort' && state.preferences.singleModelMode &&
          model === currentModel() && !routeBusyReason()) send('model.effort',{model,effort});
    }
    return;
  }
  if (node.dataset.preference) send('preference.update', { [node.dataset.preference]: node.type === 'checkbox' ? node.checked : node.value });
  if (node.dataset.change === 'reviewer' && node.value) { const model = node.value; node.value = ''; send('approvalReviewer.enable', { model }); }
});
document.addEventListener('paste', pasteFiles);
document.addEventListener('error', event => {
  const image = event.target;
  if (image.tagName === 'IMG' && image.closest('.file-preview')) image.remove();
}, true);
document.addEventListener('input', event => {
  if (event.target.id === 'editor-title') event.target.setCustomValidity?.('');
  answerInput(event.target);
  projectInput(event.target);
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
function finishComposition(event) {
  if (!composing || event.target !== composing) return;
  composing = null;
  if (renderDeferred) render();
}
document.addEventListener('compositionstart', event => { composing = event.target; });
document.addEventListener('compositionend', finishComposition);
// An IME may lose focus to the notice bar without sending compositionend.
document.addEventListener('focusout', finishComposition);
document.addEventListener('keydown', event => {
  if (event.isComposing || composing || event.keyCode === 229) return;
  if (event.target.closest?.('.terminal-island')) return;
  if (quickKeyboard(event) || benchKeyboard(event)) { event.preventDefault(); return; }
  if (event.target?.id === 'revision-prompt' && event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
    event.preventDefault(); commitRevision(); return;
  }
  if (event.target?.dataset?.question && event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submitQuestion(event.target.dataset.question,event.target.dataset.qid);
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f' && !document.querySelector('.confirm-card')) {
    event.preventDefault();
    const models = document.getElementById('model-search');
    if (!models && (innerWidth <= 620 ? !sidebarOpen : sidebarFolded)) toggleSidebar();
    const search = models || document.getElementById('session-search');
    search?.focus(); search?.select?.();
    return;
  }
  if (event.key === 'Escape') {
    const picker = document.querySelector('.versions');
    if (picker?.open) { picker.open=false; picker.querySelector('summary')?.focus(); return; }
    const sync = document.querySelector('.session-sync');
    if (sync?.open) { sync.open = false; sync.querySelector('summary')?.focus(); return; }
    if (modelSyncDialog || pendingDeleteSessionID || confirmProviderID || editor || hatchChoice || restartChoice || summaryPreview || revisionDialog || projectDialog || quick || openMenu) { event.preventDefault(); closeDialog(); }
    else if (providerForm) { event.preventDefault(); showProviderForm(null); }
    else if (hierarchyPopoverOpen) { event.preventDefault(); toggleHierarchyPreview(); }
    else if (sideTaskDraftOpen) { event.preventDefault(); cancelTaskDraft(); }
    else if (innerWidth<=620 && sidebarOpen) { event.preventDefault(); toggleSidebar(); }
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
    (document.querySelector('[data-title-match] button.session') || document.querySelector('.session-list button.session'))?.click();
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
document.addEventListener('dragenter', fileDrag);
document.addEventListener('dragleave', event => {
  if (!event.relatedTarget?.closest?.('[data-file-drop]')) clearFileDrop();
});
window.addEventListener?.('blur', clearFileDrop);
document.addEventListener('dragover', event => {
  if (fileDrag(event)) return;
  const row = event.target.closest?.('[data-hierarchy-index], [data-drop-tail]');
  if (!row) return;
  const proxy = { preventDefault: () => event.preventDefault(), dataTransfer: event.dataTransfer, currentTarget: row, clientY: event.clientY };
  if (row.dataset.dropTail) hierarchyTailDragOver(proxy); else hierarchyDragOver(proxy, Number(row.dataset.hierarchyIndex));
});
document.addEventListener('drop', event => {
  if (fileDrag(event)) return;
  const row = event.target.closest?.('[data-hierarchy-index], [data-drop-tail]');
  if (row) dropHierarchy(event, row.dataset.dropTail ? state.modelHierarchy.length : Number(row.dataset.hierarchyIndex));
});
document.addEventListener('dragend', () => { clearFileDrop(); clearHierarchyPreview(); hierarchyDrag = null; });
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
