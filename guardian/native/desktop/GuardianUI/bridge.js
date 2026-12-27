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
// Covers the bridge handoff before native publishes its global pending state.
let codexVersionInFlight = false;
let codexVersionRequestState = '';
// Authorization is explicit and independent of ordinary work/mode requests.
// Do not unlock this latch on unrelated state pushes or a UI timeout.
let credentialVaultInFlight = false;
let credentialVaultRequestState = '';
const credentialVaultStatus = () => ['uninitialized', 'ready', 'authorization_required', 'error'].includes(connection.credentialVault?.status) ? connection.credentialVault.status : '';
const credentialVaultReason = () => credentialVaultStatus() && credentialVaultStatus() !== 'ready' ? tr("Authorize encrypted credential storage in Settings before signing in or saving credentials.") : '';
function credentialVaultObservation() { return JSON.stringify([credentialVaultStatus(), connection.credentialVault?.message]); }
function authorizeCredentialVault() {
  if (credentialVaultStatus() && credentialVaultStatus() !== 'ready' && !credentialVaultInFlight) send('credentialVault.authorize', {});
}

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
const nativeBusyReason = () => tr(connection.transition?.busyReason) || '';
const tip = label => `title="${esc(label)}" aria-label="${esc(label)}"`;

function callAttrs(name, args = []) {
  return `data-call="${esc(name)}" data-args="${jsonAttr(args)}"`;
}
function actionAttrs(action, payload = {}) {
  return `data-action="${esc(action)}" data-payload="${jsonAttr(payload)}"`;
}
function button(label, action, payload = {}, options = {}) {
  const reason = options.reason || (pendingOperation?.action === action ? tr("Waiting for native confirmation.") : '');
  return `<button type="button" class="${esc(options.className || 'secondary')}" ${actionAttrs(action, payload)} ${reason ? `disabled title="${esc(reason)}"` : ''} ${options.className === 'menuitem' ? 'role="menuitem"' : ''} ${options.label ? `aria-label="${esc(options.label)}"` : ''} ${options.pressed == null ? '' : `aria-pressed="${options.pressed}"`}>${label}</button>`;
}
function uiButton(label, name, args = [], className = 'secondary', extra = '') {
  return `<button type="button" class="${esc(className)}" ${callAttrs(name, args)} ${extra}>${label}</button>`;
}

function centralUpgradeReason() {
  return isConnectedMode() && connection.agrippa?.upgrade_required ?
    tr("You're signed in. Update Central and reconnect to use encrypted sync and chat sharing. Other conversations still work on this computer.") : '';
}
function connectionStatus() {
  if (!isConnectedMode()) return { label: tr("Local only"), detail: tr("Agrippa device transport and cross-device sync are off. The assistant remains available locally."), tone: 'neutral' };
  const status = connection.agrippa?.status;
  if (status === 'online' && centralUpgradeReason()) return { label: tr("Server update needed"), detail: centralUpgradeReason(), tone: 'warning' };
  if (status === 'signed_out') return { label: tr("Signed out"), detail: tr("Connected mode is selected. Sign in to use your device network."), tone: 'neutral' };
  if (status === 'connecting') return { label: tr("Connecting"), detail: tr("Waiting for Agrippa. Your runtime profile has not been changed by a network retry."), tone: 'pending' };
  if (status === 'online' && connection.agrippa?.account?.id) return { label: tr("Online"), detail: localText('Connected to your account.', '已连接到你的账户。'), tone: 'success' };
  if (status === 'offline' || status === 'error' || status === 'disconnected') return { label: tr("Offline"), detail: tr("The account connection is unavailable. Your account runtime remains separate from local history."), tone: 'warning' };
  return { label: tr("Connection unknown"), detail: tr("Waiting for confirmed account and transport status. No connection success has been reported."), tone: 'neutral' };
}
function transportReason(requireOnline = true) {
  if (!isConnectedMode()) return tr("Choose Connected mode to use Agrippa device sync. Remote model APIs are configured separately.");
  if (transitionPending()) return tr("Wait for the current mode transition.");
  if (requireOnline && !isOnline()) return tr("An online Agrippa account is required.");
  return '';
}
function modeBusyReason() {
  if (!modeRequest && connection.transition?.canReturnLocal && isConnectedMode()) return '';
  return transitionPending() ? tr("Wait for the current mode transition.") : tr(connection.transition?.modeBusyReason) || '';
}
function workBusyReason() {
  if (transitionPending()) return tr("Wait for the current mode transition.");
  if (nativeBusyReason()) return nativeBusyReason();
  if (list(state.conversationIntents).some(operationUnresolved)) return tr("Reconcile saved conversation operations before changing profiles.");
  if (Object.values(state.runtimeStatuses || {}).some(status => status?.active)) return tr("Wait for all running work to finish.");
  if (list(state.pendingQuestions).length) return localText('Answer or cancel the open question first.','请先回答问题或取消本轮。');
  if (list(state.pendingApprovals).length) return tr("Resolve the pending command approvals first.");
  if (state.sideTasks.some(item => ['running', 'intervened', 'ending', 'summarizing'].includes(item.state))) return tr("Wait for side tasks to finish or use End & merge.");
  return '';
}
function extensionRevision() {
  const metadata = connection.guardian?.extensions || {};
  const revision = metadata.pending_revision || metadata.revision;
  return typeof revision === 'string' && /^[a-f0-9]{64}$/.test(revision) ? revision : null;
}
function canContinueSync(metadata) {
  return metadata?.automatic && metadata.logical_session_id && metadata.lease_active === false &&
    metadata.active_turn === false && metadata.status === 'standby';
}
function takeoverReason(metadata) {
  if (metadata?.automatic) return transportReason() || centralUpgradeReason() ||
    (canContinueSync(metadata) ? '' : localText('Agrippa handles this conversation automatically.', 'Agrippa 会自动接管此对话。'));
  const unavailable = transportReason() || workBusyReason();
  if (unavailable) return unavailable;
  if (!metadata?.logical_session_id) return tr("Refresh sync to load this session identifier.");
  if (metadata.executor !== 'agrippa' || metadata.runtime_version !== 'agrippa-snapshot-2') return tr("Automatic resume unsupported for this executor or runtime version.");
  if (metadata.revision == null || metadata.revision === '' || metadata.revision === 0 || metadata.revision === '0') return tr("No committed snapshot is available to restore.");
  return '';
}
function repairReason(issue) {
  return transportReason() || workBusyReason() || (!issue?.ticket_id ? tr("Refresh sync to load this issue.") : '') ||
    (['resolved', 'closed'].includes(issue.status) ? tr("This issue is already closed.") : '');
}
function syncTargetReason(payload) {
  const session = active();
  if (!session || session.id !== payload.sessionID) return tr("Select a conversation first.");
  if (session.textOnly) return tr("No tools or workspace in this chat.");
  if (session.fork && !session.canonicalBinding) return tr("Legacy display-only hatch cannot be synchronized.");
  if (session.repairTicketID) return tr("Isolated repair sessions cannot be synchronized.");
  if (payload.scope === 'folder' && !session.workspacePath) return tr("Choose project folder");
  return connection.guardian?.policy?.mode === 'selective' ? '' : localText('Choose Selective sync in settings first.', '请先在设置中选择「选择性同步」。');
}
function validModelComparisonVersion(version) {
  return typeof version === 'string' && version === version.trim() && /^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/.test(version) && version.split('.').some(part => Number(part) !== 0);
}
function eligibleCodexProviders() { return state.providers.filter(provider => !provider.paused && provider.adapter === 'openai_codex'); }
function codexVersionPending() { return codexVersionInFlight || connection.codexVersion?.status === 'pending'; }
function actionBlockReason(action, payload) {
  if (action === 'credentialVault.authorize') {
    if (!credentialVaultStatus() || credentialVaultStatus() === 'ready') return tr("Encrypted credential storage does not need authorization.");
    if (credentialVaultInFlight) return tr("Waiting for credential storage authorization.");
  }
  if (['provider.connect', 'provider.reconnect', 'provider.credentials', 'agrippa.login'].includes(action) ||
      (['provider.create', 'provider.add'].includes(action) && (payload.apiKey || payload.kind === 'subscription'))) {
    const reason = credentialVaultReason();
    if (reason) return reason;
  }
  if (action === 'codex.version.refresh') {
    if (!eligibleCodexProviders().length) return tr("Add or resume a Codex provider to update the official version.");
    if (codexVersionPending()) return tr("Wait for the official Codex version update to finish.");
  }
  if (action === 'provider.compareModels') {
    const provider = state.providers.find(item => item.id === payload.id);
    if (!provider || provider.paused || provider.adapter !== 'openai_codex') return tr("Choose an unpaused Codex provider for this diagnostic.");
    if (connection.modelComparison?.[provider.id]?.status === 'pending') return tr("Wait for this diagnostic comparison to finish.");
    if (!validModelComparisonVersion(payload.version)) return tr("Enter a numeric major.minor.patch version, up to 3 digits per part, other than 0.0.0.");
  }
  if (action === 'models.refresh') {
    const eligible = state.providers.filter(provider => !provider.paused);
    if (!eligible.length) return tr("Add or resume a provider to refresh its models.");
    if (eligible.some(provider => connection.modelRefresh?.[provider.id]?.status === 'pending')) return tr("Wait for the current model refresh to finish.");
  }
  if (action === 'provider.refresh') {
    const provider = state.providers.find(item => item.id === payload.id);
    if (!provider || provider.paused) return tr("Add or resume this provider to refresh its models.");
    if (connection.modelRefresh?.[provider.id]?.status === 'pending') return tr("Refreshing models for this provider.");
  }
  if (action === 'companion.setEnabled') return transportReason(false) ||
    (!connection.agrippa?.account?.id ? tr("Sign in to Agrippa") : '');
  if (action === 'connection.setMode') return '';
  if (action.startsWith('agrippa.')) {
    const reason = transportReason(!['agrippa.login', 'agrippa.logout', 'agrippa.restore'].includes(action));
    if (reason) return reason;
    if (['agrippa.login', 'agrippa.logout', 'agrippa.restore'].includes(action)) return workBusyReason();
  }
  if (action.startsWith('guardian.')) {
    const reason = transportReason() || centralUpgradeReason();
    if (reason) return reason;
    if (action === 'guardian.targets') return syncTargetReason(payload);
    if (action === 'guardian.takeover') return takeoverReason(list(connection.guardian?.sessions).find(item => item.logical_session_id === payload.logical_session_id));
    if (action === 'guardian.repair') return repairReason(list(connection.guardian?.issues).find(item => item.ticket_id === payload.ticket_id));
    if (action === 'guardian.extensions.rescan' && !extensionRevision()) return tr("Refresh sync to load a valid extension revision first.");
  }
  if (action.startsWith('conversation.')) {
    if (transitionPending()) return tr("Wait for the mode transition.");
    if (action === 'conversation.hatch') {
      const parent = state.sessions.find(item => item.id === payload.parentSessionID);
      if (!parent || parent.transcriptRevision !== payload.expectedRevision) return tr("Refresh the completed parent reply before hatching.");
    }
  }
  if (['message.send', 'message.queue', 'message.steer', 'queue.resume', 'task.start', 'task.message'].includes(action)) return executionBlockReason();
  if (transitionPending() && action === 'session.new') return tr("Wait for the current mode transition.");
  return '';
}

// An operation is acknowledged only by a relevant state change, never by an
// unrelated periodic receive. Store a nonsecret observation, not its payload.
function operationObservation(action) {
  if (action.startsWith('provider.')) return JSON.stringify(state.providers.map(provider => ({ id: provider.id, title: provider.title, paused: provider.paused, models: provider.models, lastRefresh: provider.lastRefresh, authCode: !!provider.authCode })));
  if (action === 'agrippa.syncModels') return JSON.stringify(connection.modelSync || {});
  if (action === 'guardian.policy') return JSON.stringify(connection.guardian?.policy);
  if (action === 'guardian.targets') return JSON.stringify(state.sessions.map(row => [row.id,row.syncDevices,row.syncOverride,row.syncFolder,row.syncIncoming]));
  if (action === 'guardian.takeover' || action === 'guardian.repair') return JSON.stringify([connection.recoveryPhase, state.selectedSessionID, state.sessions.map(session => [session.id, session.logicalSessionID, session.repairTicketID, session.workspaceID, session.workspacePath])]);
  if (action.startsWith('guardian.')) return JSON.stringify(connection.guardian || {});
  if (action.startsWith('agrippa.')) {
    const account = connection.agrippa || {};
    return JSON.stringify([account.status, account.account?.id, account.devices, account.selected_device_id, account.last_result]);
  }
  return '';
}
function send(action, payload = {}) {
  // These native contracts carry only the named fields. Never retain a secret
  // payload in pending state, DOM attributes, drafts, or authorization state.
  if (action === 'credentialVault.authorize') payload = {};
  if (action === 'provider.credentials') payload = { id: payload.id, apiKey: payload.apiKey };
  if (action === 'agrippa.syncModels') payload = {device_id:payload.device_id,account_id:payload.account_id,
    provider_ids:payload.provider_ids,password:payload.password,operation_id:payload.operation_id};
  const reason = actionBlockReason(action, payload);
  if (reason) { showActionError({ action, message: reason }); return false; }
  const native = window.agrippaDesktop || window.webkit?.messageHandlers?.guardian;
  if (!native) { showActionError({ action, message: tr("The native bridge is unavailable. No action was sent.") }); return false; }
  if (['session.new', 'session.select', 'session.duplicate', 'task.select'].includes(action)) {
    clearVisibleSecrets();
    providerForm = null;
    view = 'chat'; openMenu = null; sidebarOpen = false;
    hierarchyPopoverOpen = false;
  }
  if (action === 'model.select' && payload.single === !!state.preferences.singleModelMode && !payload.model) return false;
  const tracked = /^(agrippa\.|guardian\.|provider\.(create|connect))/.test(action);
  if (tracked && pendingOperation?.action === action) return false;
  if (tracked) {
    pendingOperation = { action, baseline: operationObservation(action) };
    clearTimeout(pendingTimer);
    pendingTimer = setTimeout(() => {
      if (pendingOperation?.action !== action) return;
      pendingOperation = null;
      if (action === 'agrippa.syncModels' && modelSyncDialog) {
        modelSyncDialog.request=null;
        modelSyncDialog.error=modelSyncFailure('model_timeout');
      }
      actionNotice = { tone: 'warning', text: tr("No confirmation received yet. Check the current status before retrying; the native operation may still be running.") };
      render();
    }, 20000);
  }
  actionNotice = null;
  if (action === 'credentialVault.authorize') {
    credentialVaultInFlight = true;
    credentialVaultRequestState = credentialVaultObservation();
  }
  if (action === 'codex.version.refresh') {
    codexVersionInFlight = true;
    codexVersionRequestState = JSON.stringify(connection.codexVersion || {});
  }
  try { native.postMessage({ action, payload }); }
  catch (_) {
    showActionError({ action, message: tr("Could not send the action to Agrippa. Try again.") });
    return false;
  }
  render();
  return true;
}
function requestMode(mode) {
  if (!['localOnly', 'connected'].includes(mode) || mode === connection.mode || modeRequest) return;
  const busy = modeBusyReason();
  if (busy) { showActionError({ action: 'connection.setMode', message: busy }); return; }
  modeRequest = mode;
  modeTransitionSeen = false;
  if (!send('connection.setMode', { mode })) modeRequest = null;
  render();
}
function showActionError(error) {
  const action = String(error?.action || tr("Action"));
  if (action === 'agrippa.syncModels' && modelSyncDialog) {
    modelSyncDialog.request=null;
    modelSyncDialog.error=modelSyncFailure('model_network');
  }
  const refreshControls = pendingMainSend || pendingTaskStart || pendingSideSend || pendingOperation ||
    modeRequest || credentialVaultInFlight || codexVersionInFlight || modelSyncDialog || revisionDialog ||
    pendingSteers.size || answerDrafts.size;
  questionFailure(action);
  revisionFailure(action, String(tr(error?.message) || tr('Action failed. Try again.')));
  if (action === 'credentialVault.authorize' || action === 'credentialVault') credentialVaultInFlight = false;
  if (action === 'codex.version.refresh') codexVersionInFlight = false;
  // message.send errors are native pre-admission rejections. Preserve the DOM
  // draft; never restore an already admitted message after a runtime failure.
  if (['message.send','message.queue','conversation'].includes(action)) pendingMainSend = null;
  if (action === 'task.start' || action === 'store.save') pendingTaskStart = null;
  if (action === 'task.message') pendingSideSend = null;
  actionNotice = { tone: 'error', text: String(tr(error?.message) || tr("Action failed. Try again.")) };
  if (action === 'connection.setMode' || action === 'connection') { modeRequest = null; modeTransitionSeen = false; }
  if (pendingOperation && (action === pendingOperation.action || action === 'guardian' || action === 'agrippa')) {
    pendingOperation = null;
    clearTimeout(pendingTimer);
  }
  if (refreshControls) render();
  else renderNotice();
}
function receive(next, incoming) {
  const previous = connection, priorOwner = connection.runtimeOwner, priorSession = state.selectedSessionID;
  state = { ...next, sessions: list(next?.sessions), sideTasks: list(next?.sideTasks), providers: list(next?.providers), modelHierarchy: list(next?.modelHierarchy), preferences: next?.preferences || {} };
  connection = { ...incoming, mode: incoming?.mode === 'connected' ? 'connected' : 'localOnly', transition: incoming?.transition || { pending: false, busyReason: null } };
  if (modeRequest) {
    if (connection.transition.pending) modeTransitionSeen = true;
    if (connection.mode === modeRequest || (!connection.transition.pending && (modeTransitionSeen || connection.transition.modeBusyReason))) {
      modeRequest = null;
      modeTransitionSeen = false;
    }
  }
  if (priorOwner !== undefined && priorOwner !== connection.runtimeOwner) switchPrivateSurface(previous);
  if (priorSession !== state.selectedSessionID) {
    if (pendingOperation?.action === 'guardian.takeover' && active()?.logicalSessionID) view = 'chat';
    quick=null;
    sideTaskDraftOpen = false;
    hierarchyPopoverOpen = false;
  }
  reconcileModelSync();
  reconcileQuestions();
  reconcileRevisions();
  reconcileSources();
  reconcileBench();
  acknowledgeMainSend();
  acknowledgeSideWork();
  if (credentialVaultInFlight && credentialVaultStatus() && credentialVaultObservation() !== credentialVaultRequestState) credentialVaultInFlight = false;
  if (connection.codexVersion?.status === 'pending') codexVersionRequestState = '';
  if (['success', 'error'].includes(connection.codexVersion?.status) && JSON.stringify(connection.codexVersion) !== codexVersionRequestState) codexVersionInFlight = false;
  if (!isConnectedMode()) clearVisibleSecrets('agrippa');
  if (pendingOperation && operationObservation(pendingOperation.action) !== pendingOperation.baseline) {
    pendingOperation = null;
    clearTimeout(pendingTimer);
  }
  if (awaitingDeletedSessionID && !state.sessions.some(session => session.id === awaitingDeletedSessionID)) {
    awaitingDeletedSessionID = null;
    actionNotice = { tone: 'success', text: tr("Conversation deleted") };
  }
  if (hatchChoice && list(state.hatchReceipts).some(item => item.request?.operationID === hatchChoice.operationID && item.state === 'created')) { hatchChoice = null; }
  if (summaryPreview && list(state.conversationIntents).some(item => item.id === summaryPreview.operationID && item.status === 'complete')) { summaryPreview = null; }
  applyAppearance();
  render();
}

// This object is the production native interface. Test fakes live outside the
// shipped resource directory and use this same receive/actionError interface.
window.guardian = { receive, actionError: showActionError };
