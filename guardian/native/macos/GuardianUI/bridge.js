'use strict';

// Native remains authoritative. No credentials, draft text, or bridge payloads are
// persisted by this page. Only the exact main-file native bridge can deliver state.
let state = { sessions: [], sideTasks: [], providers: [], modelHierarchy: [], preferences: {} };
let connection = { mode: 'localOnly', transition: { pending: false, busyReason: null } };
let view = 'chat';
let settingTab = 'connection';
let modeRequest = null;
let modeTransitionSeen = false;
let actionNotice = null;
let pendingOperation = null;
let pendingTimer = null;

const esc = value => String(value ?? '').replace(/[&<>"']/g, character => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);
const jsAttr = value => esc(JSON.stringify(String(value ?? '')));
const jsonAttr = value => esc(JSON.stringify(value));
const list = value => Array.isArray(value) ? value : [];
const active = () => state.sessions.find(session => session.id === state.selectedSessionID && !session.archived);
const task = () => state.sideTasks.find(item => item.id === state.selectedSideTaskID && item.sessionID === state.selectedSessionID);
const isConnectedMode = () => connection.mode === 'connected';
const isOnline = () => isConnectedMode() && connection.agrippa?.status === 'online' && !!connection.agrippa?.account?.id;
const transitionPending = () => !!modeRequest || connection.transition?.pending === true;
const nativeBusyReason = () => connection.transition?.busyReason || '';
const tip = label => `title="${esc(label)}" aria-label="${esc(label)}"`;

function callAttrs(name, args = []) {
  return `data-call="${esc(name)}" data-args="${jsonAttr(args)}"`;
}
function actionAttrs(action, payload = {}) {
  return `data-action="${esc(action)}" data-payload="${jsonAttr(payload)}"`;
}
function button(label, action, payload = {}, options = {}) {
  const reason = options.reason || (pendingOperation?.action === action ? 'Waiting for native confirmation.' : '');
  return `<button type="button" class="${esc(options.className || 'secondary')}" ${actionAttrs(action, payload)} ${reason ? `disabled title="${esc(reason)}"` : ''} ${options.label ? tip(options.label) : ''}>${label}</button>`;
}
function uiButton(label, name, args = [], className = 'secondary', extra = '') {
  return `<button type="button" class="${esc(className)}" ${callAttrs(name, args)} ${extra}>${label}</button>`;
}

function connectionStatus() {
  if (!isConnectedMode()) return { label: 'Local only', detail: 'Agrippa transport and cross-device sync are off.', tone: 'neutral' };
  const status = connection.agrippa?.status;
  if (status === 'signed_out') return { label: 'Signed out', detail: 'Connected mode is selected. Sign in to use your device network.', tone: 'neutral' };
  if (status === 'connecting') return { label: 'Connecting', detail: 'Waiting for Agrippa. Your runtime profile has not been changed by a network retry.', tone: 'pending' };
  if (status === 'online' && connection.agrippa?.account?.id) return { label: 'Online', detail: 'Your account device network is available. Conversations are not enrolled automatically.', tone: 'success' };
  if (status === 'offline' || status === 'error' || status === 'disconnected') return { label: 'Offline', detail: 'The account connection is unavailable. Your account runtime remains separate from local history.', tone: 'warning' };
  return { label: 'Connection unknown', detail: 'Waiting for confirmed account and transport status. No connection success has been reported.', tone: 'neutral' };
}
function transportReason(requireOnline = true) {
  if (!isConnectedMode()) return 'Choose Connected mode to use Agrippa. Remote model APIs are configured separately.';
  if (transitionPending()) return 'Wait for the current mode transition.';
  if (requireOnline && !isOnline()) return 'An online Agrippa account is required.';
  return '';
}
function workBusyReason() {
  if (transitionPending()) return 'Wait for the current mode transition.';
  if (nativeBusyReason()) return nativeBusyReason();
  if (Object.values(state.runtimeStatuses || {}).some(status => status?.active)) return 'Wait for all running work to finish.';
  if (list(state.pendingApprovals).length) return 'Resolve the pending command approvals first.';
  if (state.sideTasks.some(item => ['running', 'intervened', 'ending', 'summarizing'].includes(item.state))) return 'Wait for side tasks to finish or use End & merge.';
  return '';
}
function extensionRevision() {
  const metadata = connection.guardian?.extensions || {};
  const revision = metadata.pending_revision || metadata.revision;
  return typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision) ? revision : null;
}
function takeoverReason(metadata) {
  const unavailable = transportReason() || workBusyReason();
  if (unavailable) return unavailable;
  if (!metadata?.logical_session_id) return 'Refresh sync to load this session identifier.';
  if (metadata.executor !== 'hermes' || metadata.runtime_version !== 'guardian-hermes-snapshot-1') return 'Automatic resume unsupported for this executor or runtime version.';
  if (metadata.revision == null || metadata.revision === '' || metadata.revision === 0 || metadata.revision === '0') return 'No committed snapshot is available to restore.';
  return '';
}
function repairReason(issue) {
  return transportReason() || workBusyReason() || (!issue?.ticket_id ? 'Refresh sync to load this issue.' : '') ||
    (['resolved', 'closed'].includes(issue.status) ? 'This issue is already closed.' : '');
}
function enableSyncReason() {
  const session = active();
  return transportReason() || workBusyReason() || (!session ? 'Select a conversation first.' : '') ||
    (session?.repairTicketID ? 'Isolated repair sessions cannot be synchronized.' : '') ||
    (session?.logicalSessionID || session?.syncAccountID ? 'This conversation is already enrolled.' : '');
}
function actionBlockReason(action, payload) {
  if (action === 'models.refresh') {
    const eligible = state.providers.filter(provider => !provider.paused);
    if (!eligible.length) return 'Add or resume a provider to refresh its models.';
    if (eligible.some(provider => connection.modelRefresh?.[provider.id]?.status === 'pending')) return 'Wait for the current model refresh to finish.';
  }
  if (action === 'provider.refresh') {
    const provider = state.providers.find(item => item.id === payload.id);
    if (!provider || provider.paused) return 'Add or resume this provider to refresh its models.';
    if (connection.modelRefresh?.[provider.id]?.status === 'pending') return 'Refreshing models for this provider.';
  }
  if (action === 'connection.setMode') return '';
  if (action.startsWith('agrippa.')) {
    const reason = transportReason(!['agrippa.login', 'agrippa.register', 'agrippa.logout', 'agrippa.restore'].includes(action));
    if (reason) return reason;
    if (['agrippa.login', 'agrippa.register', 'agrippa.logout', 'agrippa.restore'].includes(action)) return workBusyReason();
  }
  if (action.startsWith('guardian.')) {
    const reason = transportReason();
    if (reason) return reason;
    if (action === 'guardian.enableSync') return enableSyncReason();
    if (action === 'guardian.takeover') return takeoverReason(list(connection.guardian?.sessions).find(item => item.logical_session_id === payload.logical_session_id));
    if (action === 'guardian.repair') return repairReason(list(connection.guardian?.issues).find(item => item.ticket_id === payload.ticket_id));
    if (action === 'guardian.extensions.rescan' && !extensionRevision()) return 'Refresh sync to load a valid extension revision first.';
  }
  if (['message.send', 'task.start', 'task.message'].includes(action)) return executionBlockReason();
  if (transitionPending() && action === 'session.new') return 'Wait for the current mode transition.';
  return '';
}

// An operation is acknowledged only by a relevant state change, never by an
// unrelated periodic receive. Store a nonsecret observation, not its payload.
function operationObservation(action) {
  if (action.startsWith('provider.')) return JSON.stringify(state.providers.map(provider => ({ id: provider.id, title: provider.title, paused: provider.paused, models: provider.models, lastRefresh: provider.lastRefresh, authCode: !!provider.authCode })));
  if (action === 'guardian.takeover' || action === 'guardian.repair' || action === 'guardian.enableSync') return JSON.stringify([state.selectedSessionID, state.sessions.map(session => [session.id, session.logicalSessionID, session.repairTicketID, session.workspaceID, session.workspacePath])]);
  if (action.startsWith('guardian.')) return JSON.stringify(connection.guardian || {});
  if (action.startsWith('agrippa.')) {
    const account = connection.agrippa || {};
    return JSON.stringify([account.status, account.account?.id, account.devices, account.selected_device_id, account.last_result]);
  }
  return '';
}
function send(action, payload = {}) {
  const reason = actionBlockReason(action, payload);
  if (reason) { showActionError({ action, message: reason }); return false; }
  const native = window.webkit?.messageHandlers?.guardian;
  if (!native) { showActionError({ action, message: 'The native bridge is unavailable. No action was sent.' }); return false; }
  if (['session.new', 'session.select', 'task.select'].includes(action)) {
    view = 'chat'; openMenu = null; sidebarOpen = false;
  }
  const tracked = /^(agrippa\.|guardian\.|provider\.(create|connect))/.test(action);
  if (tracked && pendingOperation?.action === action) return false;
  if (tracked) {
    pendingOperation = { action, baseline: operationObservation(action) };
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => {
      if (pendingOperation?.action !== action) return;
      pendingOperation = null;
      actionNotice = { tone: 'warning', text: 'No confirmation received yet. Check the current status before retrying; the native operation may still be running.' };
      render();
    }, 20000);
  }
  actionNotice = null;
  try { native.postMessage({ action, payload }); }
  catch (_) {
    showActionError({ action, message: 'Could not send the action to Guardian. Try again.' });
    return false;
  }
  render();
  return true;
}
function requestMode(mode) {
  if (!['localOnly', 'connected'].includes(mode) || mode === connection.mode || transitionPending()) return;
  const busy = workBusyReason();
  if (busy) { showActionError({ action: 'connection.setMode', message: busy }); return; }
  modeRequest = mode;
  modeTransitionSeen = false;
  if (!send('connection.setMode', { mode })) modeRequest = null;
  render();
}
function showActionError(error) {
  const action = String(error?.action || 'Action');
  actionNotice = { tone: 'error', text: `${action}: ${String(error?.message || 'Action failed. Try again.')}` };
  if (action === 'connection.setMode' || action === 'connection') { modeRequest = null; modeTransitionSeen = false; }
  if (pendingOperation && (action === pendingOperation.action || action === 'guardian' || action === 'agrippa')) {
    pendingOperation = null;
    clearTimeout(pendingTimer);
  }
  render();
}
function receive(next, incoming) {
  const priorOwner = connection.runtimeOwner;
  state = { ...next, sessions: list(next?.sessions), sideTasks: list(next?.sideTasks), providers: list(next?.providers), modelHierarchy: list(next?.modelHierarchy), preferences: next?.preferences || {} };
  connection = { ...incoming, mode: incoming?.mode === 'connected' ? 'connected' : 'localOnly', transition: incoming?.transition || { pending: false, busyReason: null } };
  if (modeRequest) {
    if (connection.transition.pending) modeTransitionSeen = true;
    if (connection.mode === modeRequest || (!connection.transition.pending && (modeTransitionSeen || connection.transition.busyReason))) {
      modeRequest = null;
      modeTransitionSeen = false;
    }
  }
  if (priorOwner !== undefined && priorOwner !== connection.runtimeOwner) resetPrivateSurface();
  if (!isConnectedMode()) clearVisibleSecrets('agrippa');
  if (pendingOperation && operationObservation(pendingOperation.action) !== pendingOperation.baseline) {
    pendingOperation = null;
    clearTimeout(pendingTimer);
  }
  if (awaitingDeletedSessionID && !state.sessions.some(session => session.id === awaitingDeletedSessionID)) {
    awaitingDeletedSessionID = null;
    actionNotice = { tone: 'success', text: 'Conversation deleted' };
  }
  applyAppearance();
  render();
}

// This object is the production native interface. Test fakes live outside the
// shipped resource directory and use this same receive/actionError interface.
window.guardian = { receive, actionError: showActionError };
