'use strict';

/* Synthetic Browser driver, deliberately outside GuardianUI/ and the shipping
 * shell. Public interface is window.GuardianFixture; no fetch or native access.
 * Recorded actions redact credentials even when a tester accidentally types one.
 */
(() => {
  const clone = value => JSON.parse(JSON.stringify(value));
  const revision = 'a'.repeat(64);
  const baseState = {
    sessions: [
      { id: 'fixture-local', title: 'Plan the field recorder', workspacePath:'/projects/recorder', transcriptRevision: 'fixture-revision', canonicalBinding: { storedSessionID: 'synthetic-stored' }, pinned: true, archived: false, messages: [
        { role: 'user', text: 'Help me plan a small field recorder. Keep the current work on this device.' },
        { id: 'fixture-anchor', completion: 'complete', canonicalAnchor: { conversationID: 'fixture-local', operationID: 'synthetic-op', anchorID: 'synthetic-anchor' }, role: 'assistant', text: '## A practical first pass\n\nStart with the capture path, then add controls.\n\n- [x] Choose a local workspace\n- [ ] Test recording on the device\n- [ ] Review the enclosure\n\n| Part | Next check |\n| --- | --- |\n| Microphone | Background noise |\n| Storage | Sustained write speed |\n\n```python\ndef capture(seconds):\n    return recorder.record(seconds)\n```\n\nA conversation stays **local** until you explicitly enable sync.' },
      ] },
      { id: 'fixture-synced', title: 'Review device handoff', pinned: false, archived: false, logicalSessionID: 'logical-fixture', syncAccountID: 'fixture-account', messages: [] },
      { id: 'fixture-repair', title: 'Repair extension candidate', pinned: false, archived: false, repairTicketID: 'ticket-fixture', messages: [] },
      { id: 'fixture-archive', title: 'Earlier notes', pinned: false, archived: true, messages: [] },
    ],
    selectedSessionID: 'fixture-local', openSessionIDs: ['fixture-local', 'fixture-synced'],
    sideTasks: [{ id: 'fixture-task', sessionID: 'fixture-local', title: 'Compare storage options', state: 'completed', transcript: [{ role: 'assistant', text: 'Use a removable card for the prototype. Test sustained writes before choosing capacity.' }] }],
    selectedSideTaskID: null,
    providers: [
      { id: 'fixture-api', kind: 'api', adapter: 'openai_compatible', title: 'Prototype model API', endpoint: 'https://models.example.test/v1', paused: false, models: ['model-primary', 'model-reviewer'], lastRefresh: 'Synthetic catalog' },
      { id: 'fixture-local-model', kind: 'api', adapter: 'openai_compatible', title: 'Local runtime', endpoint: 'http://127.0.0.1:1234/v1', paused: false, models: ['local-model'], lastRefresh: 'Synthetic catalog' },
    ],
    modelHierarchy: ['fixture-api/model-primary', 'fixture-local-model/local-model'],
    preferences: { appearance: 'system', density: 'comfortable', notifications: true, autoMode: false, approvalReviewerHierarchy: ['fixture-api/model-reviewer'] },
    capabilities: { files: true, terminal: true, memory: true, skills: true },
    memories: [{ id: 'fixture-memory', text: 'Prefer small, inspectable changes and clear verification steps.' }],
    skills: [{ id: 'fixture-skill', name: 'Review a prototype', enabled: true, usageCount: 2, content: 'Inspect the smallest testable path. Record failures before making changes.' }],
    activities: [{ tool: 'read_file', summary: 'Read the prototype checklist', state: 'completed' }],
    conversationIntents: [], hatchReceipts: [],
    pendingApprovals: [], runtimeStatuses: {},
  };
  const baseConnection = {
    companionEnabled: true, companionActive: true,
    mode: 'connected', runtimeOwner: 'fixture-account', transition: { pending: false, busyReason: null },
    agrippa: { status: 'online', account: { id: 'fixture-account', username: 'demo-account' }, device_id: 'fixture-mac', selected_device_id: 'fixture-laptop', devices: [
      { id: 'fixture-mac', name: 'This Mac', platform: 'macOS', online: true },
      { id: 'fixture-laptop', name: 'Workshop laptop', platform: 'Linux', online: true },
      { id: 'fixture-offline', name: 'Travel laptop', platform: 'macOS', online: false },
    ] },
    guardian: { status: 'online', policy:{mode:'off',devices:[]}, sessions: [
      { logical_session_id:'logical-server', title:'Run the test suite', owner_device:'fixture-laptop', automatic:true, status:'standby', lease_active:true, active_turn:true },
      { logical_session_id: 'logical-fixture', title: 'Review device handoff', owner_device: 'fixture-laptop', revision: 4, status: 'recoverable', executor: 'agrippa', runtime_version: 'agrippa-snapshot-2' },
      { logical_session_id: 'logical-unknown', title: 'Unknown executor snapshot', owner_device: 'fixture-offline', revision: 2, status: 'pending', executor: 'unknown', runtime_version: 'unknown' },
    ], issues: [{ ticket_id: 'ticket-fixture', title: 'Extension scan needs attention', component: 'Skills', revision, status: 'blocked', summary: 'A synthetic candidate was blocked. Inspect it in an isolated repair session.' }], extensions: { status: 'incomplete', pending_revision: revision } },
  };
  let currentState = clone(baseState), currentConnection = clone(baseConnection);
  let autoRespond = true, counter = 0, generation = 0, comparisonCandidateFails = false;
  let versionResponse = null, versionWaiters = [];
  let vaultAuthorizationResponse = { status: 'ready', message: 'Synthetic encrypted credential storage is ready.' };
  const recorded = [];
  const sceneNames = ['localOnly', 'signedOut', 'connecting', 'online', 'offline', 'pending', 'busy', 'unknown', 'pendingApply', 'blocked', 'active', 'error', 'modelComparison', 'modelComparisonPartialFailure', 'codexVersion', 'codexVersionError', 'credentialVaultFirstUse', 'credentialVaultReady', 'credentialVaultDenied'];
  function publish() { window.guardian.receive(clone(currentState), clone(currentConnection)); }
  function seed(name = 'localOnly', options = {}) {
    if (!sceneNames.includes(name)) throw new Error(`Unknown synthetic scene: ${name}`);
    generation++;
    currentState = clone(baseState); currentConnection = clone(baseConnection);
    comparisonCandidateFails = name === 'modelComparisonPartialFailure';
    const codexScene = ['modelComparison', 'modelComparisonPartialFailure', 'codexVersion', 'codexVersionError'].includes(name);
    versionResponse = options.codexVersionResponse ? clone(options.codexVersionResponse) : codexScene ? { status: name === 'codexVersionError' ? 'error' : 'success', version: '2.3.4' } : null;
    versionWaiters = [];
    if (codexScene) {
      currentConnection.codexVersion = {};
      currentState.providers.push({ id: 'fixture-codex', kind: 'subscription', adapter: 'openai_codex', title: 'Synthetic Codex account', endpoint: 'https://example.test/synthetic-codex', paused: false, models: ['synthetic-saved-model'], lastRefresh: 'Synthetic catalog' });
    }
    if (name === 'localOnly' || name === 'pending') {
      currentConnection = { mode: 'localOnly', runtimeOwner: 'local', transition: { pending: name === 'pending', busyReason: null } };
      currentState.sessions = currentState.sessions.filter(session => !session.syncAccountID && !session.repairTicketID);
      currentState.openSessionIDs = ['fixture-local'];
    }
    vaultAuthorizationResponse = clone(options.vaultAuthorizationResponse || (name === 'credentialVaultDenied'
      ? { status: 'error', message: 'Synthetic authorization denied. You can retry in Settings.' }
      : { status: 'ready', message: 'Synthetic encrypted credential storage is ready.' }));
    if (name.startsWith('credentialVault')) currentConnection.credentialVault = name === 'credentialVaultFirstUse'
      ? { status: 'uninitialized', message: 'Synthetic first-use authorization is required.' }
      : name === 'credentialVaultReady' ? { status: 'ready', message: 'Synthetic encrypted credential storage is ready.' }
      : clone(vaultAuthorizationResponse);
    if (name === 'signedOut') currentConnection.agrippa = { status: 'signed_out', devices: [] };
    if (name === 'connecting') currentConnection.agrippa = { status: 'connecting', devices: [] };
    if (name === 'offline') {
      currentConnection.companionActive = false;
      currentConnection.agrippa.status = 'offline';
    }
    if (name === 'unknown') { currentConnection.agrippa = {}; currentConnection.guardian = {}; }
    if (name === 'busy') {
      currentConnection.transition.busyReason = 'A side task is summarizing. Wait for its handoff before changing mode.';
      currentState.sideTasks[0].state = 'summarizing'; currentState.selectedSideTaskID = 'fixture-task';
      currentState.runtimeStatuses['fixture-task'] = { phase: 'thinking', active: true, detail: 'Preparing a synthetic handoff', startedAt: new Date().toISOString() };
    }
    if (name === 'pendingApply') currentConnection.guardian.extensions = { status: 'incomplete', pending_revision: revision, detail: 'Scan passed; native application has not completed.' };
    if (name === 'blocked') currentConnection.guardian.extensions = { status: 'blocked', pending_revision: revision, detail: 'Synthetic scan blocker. No candidate activation reported.' };
    if (name === 'active') currentConnection.guardian.extensions = { status: 'active', revision };
    if (options.state) currentState = { ...currentState, ...clone(options.state) };
    if (options.connection) currentConnection = { ...currentConnection, ...clone(options.connection) };
    publish();
    if (options.view) openView(options.view, options.tab);
    if (name === 'error') window.guardian.actionError({ action: 'guardian.extensions.rescan', message: 'Synthetic rescan failure. The current extension was not changed.' });
    const select = document.getElementById('fixture-scene'); if (select) select.value = name;
    return snapshot();
  }
  function snapshot() { return { state: clone(currentState), connection: clone(currentConnection), autoRespond }; }
  function receive(next, connection) { generation++; currentState = clone(next); currentConnection = clone(connection); publish(); }
  function push(patch = {}) {
    if (patch.state) currentState = { ...currentState, ...clone(patch.state) };
    if (patch.connection) currentConnection = { ...currentConnection, ...clone(patch.connection) };
    publish();
  }
  function redact(payload) {
    return Object.fromEntries(Object.entries(payload || {}).map(([key, value]) => [key, /password|api.?key|token|secret/i.test(key) ? '[redacted]' : value]));
  }
  // Opt-in Codex scenes only. Coalesce the version panel and normal catalog
  // refreshes into one synthetic lookup; no release service is contacted.
  function resolveCodexVersion(completion) {
    if (completion) versionWaiters.push(completion);
    if (currentConnection.codexVersion?.status === 'pending') return;
    const ownedGeneration = generation, response = clone(versionResponse);
    currentConnection.codexVersion = { status: 'pending', message: 'Resolving the latest official stable Codex version…' };
    setTimeout(() => { if (generation === ownedGeneration) publish(); }, 0);
    setTimeout(() => {
      if (generation !== ownedGeneration) return;
      currentConnection.codexVersion = response.status === 'success' && validModelComparisonVersion(response.version)
        ? { status: 'success', message: 'Latest official stable Codex version received.', version: response.version }
        : { status: 'error', message: 'Could not resolve the latest official stable Codex version.' };
      const completions = versionWaiters; versionWaiters = [];
      publish();
      completions.forEach(callback => callback());
    }, 250);
  }
  function respond(action, payload) {
    const vault = currentConnection.credentialVault;
    const session = currentState.sessions.find(item => item.id === currentState.selectedSessionID);
    const provider = currentState.providers.find(item => item.id === payload.id);
    const side = currentState.sideTasks.find(item => item.id === payload.id);
    switch (action) {
      case 'credentialVault.authorize':
        currentConnection.credentialVault = clone(vaultAuthorizationResponse);
        if (currentConnection.credentialVault.status !== 'ready') window.guardian.actionError({ action, message: currentConnection.credentialVault.message });
        break;
      case 'provider.credentials': break; // Native-only secret update; saved provider/catalog/routes stay intact.
      case 'connection.setMode':
        currentConnection = payload.mode === 'localOnly'
          ? { mode: 'localOnly', runtimeOwner: 'local', transition: { pending: false, busyReason: null } }
          : { mode: 'connected', runtimeOwner: 'fixture-account', transition: { pending: false, busyReason: null }, agrippa: { status: 'signed_out', devices: [] }, guardian: {} };
        break;
      case 'agrippa.login': case 'agrippa.restore':
        currentConnection = clone(baseConnection); break;
      case 'agrippa.logout': currentConnection.agrippa = { status: 'signed_out', devices: [] }; currentConnection.guardian = {}; break;
      case 'companion.setEnabled':
        currentConnection.companionEnabled = payload.enabled;
        currentConnection.companionActive = payload.enabled && currentConnection.agrippa.status === 'online';
        break;
      case 'agrippa.select': currentConnection.agrippa.selected_device_id = payload.device_id; break;
      case 'agrippa.ping': currentConnection.agrippa.last_result = { transport: 'synthetic', pending: false }; break;
      case 'agrippa.devices': currentConnection.agrippa.devices = clone(baseConnection.agrippa.devices); break;
      case 'session.select': currentState.selectedSessionID = payload.id; currentState.selectedSideTaskID = null; if (!currentState.openSessionIDs.includes(payload.id)) currentState.openSessionIDs.push(payload.id); break;
      case 'session.new': case 'session.duplicate': {
        const original = action === 'session.duplicate' ? currentState.sessions.find(item => item.id === payload.id) : null;
        const created = { id: `fixture-new-${++counter}`, title: original ? original.title + ' copy' : 'New conversation', archived: false, pinned: false, messages: original ? clone(original.messages) : [] };
        currentState.sessions.push(created); currentState.selectedSessionID = created.id; currentState.openSessionIDs.push(created.id); break;
      }
      case 'session.rename': { const target = currentState.sessions.find(item => item.id === payload.id); if (target) Object.assign(target,{title:payload.title,untitled:false}); break; }
      case 'session.pin': { const target = currentState.sessions.find(item => item.id === payload.id); if (target) target.pinned = !target.pinned; break; }
      case 'session.archive': { const target = currentState.sessions.find(item => item.id === payload.id); if (target) target.archived = !target.archived; break; }
      case 'session.delete': currentState.sessions = currentState.sessions.filter(item => item.id !== payload.id); currentState.sideTasks = currentState.sideTasks.filter(item => item.sessionID !== payload.id); currentState.openSessionIDs = currentState.openSessionIDs.filter(id => id !== payload.id); if (currentState.selectedSessionID === payload.id) currentState.selectedSessionID = currentState.sessions.find(item => !item.archived)?.id; break;
      case 'session.closeTab': currentState.openSessionIDs = currentState.openSessionIDs.filter(id => id !== payload.id); if (currentState.selectedSessionID === payload.id) currentState.selectedSessionID = currentState.openSessionIDs[0]; break;
      case 'conversation.hatch': {
        const parent = currentState.sessions.find(item => item.id === payload.parentSessionID);
        const anchor = parent?.messages.findIndex(item => item.id === payload.parentMessageID);
        if (!parent || anchor < 0 || parent.transcriptRevision !== payload.expectedRevision) break;
        const childID = 'synthetic-child-' + ++counter;
        currentState.sessions.push({ id: childID, title: payload.title, pinned: false, archived: false, messages: [], transcriptRevision: 'synthetic-child-revision', canonicalBinding: { storedSessionID: 'synthetic-stored-child' }, fork: { parentSessionID: parent.id, parentMessageID: payload.parentMessageID, parentRevision: payload.expectedRevision, inheritedMessages: clone(parent.messages.slice(0, anchor + 1)) } });
        currentState.hatchReceipts.push({ owner: currentConnection.runtimeOwner, request: clone(payload), childSessionID: childID, state: 'created' });
        currentState.conversationIntents.push({ id: payload.operationID, kind: 'hatch', conversationID: childID, parentID: parent.id, status: 'complete' });
        currentState.selectedSessionID = childID; currentState.openSessionIDs.push(childID); break;
      }
      case 'conversation.summary.generate': {
        currentState.conversationIntents.push({ id: 'synthetic-summary-' + ++counter, kind: 'submit', purpose: 'summary', conversationID: payload.sessionID, status: 'complete', text: 'Synthetic handoff: capture path selected; recording tests remain. No model or tool was called.' }); break;
      }
      case 'conversation.summary.attach': {
        const child = currentState.sessions.find(item => item.id === payload.sessionID);
        const parent = currentState.sessions.find(item => item.id === child?.fork?.parentSessionID);
        const summary = currentState.conversationIntents.find(item => item.id === payload.summaryOperationID);
        if (parent && summary) parent.messages.push({ role: 'system', text: 'Confirmed child summary — queued for the next parent turn (not yet consumed):\\n' + summary.text });
        currentState.conversationIntents.push({ id: payload.operationID, kind: 'summaryAttach', conversationID: payload.sessionID, parentID: parent?.id, summaryOperationID: payload.summaryOperationID, status: 'complete' }); break;
      }
      case 'message.send': if (session) session.messages.push({ role: 'user', text: payload.text }, { role: 'assistant', text: 'Synthetic response. No model or network was called.' }); break;
      case 'task.select': if (side) { currentState.selectedSideTaskID = side.id; currentState.selectedSessionID = side.sessionID; } break;
      case 'task.closePane': currentState.selectedSideTaskID = null; break;
      case 'task.start': { const task = { id: `fixture-task-${++counter}`, sessionID: payload.sessionID, title: payload.title, state: 'completed', transcript: [{ role: 'assistant', text: 'Synthetic task complete.' }] }; currentState.sideTasks.push(task); currentState.selectedSideTaskID = task.id; break; }
      case 'task.message': if (side) side.transcript.push({ role: 'user', text: payload.text }, { role: 'assistant', text: 'Synthetic follow-up complete.' }); break;
      case 'task.intervene': if (side) side.state = 'intervened'; break;
      case 'task.end': if (side) side.state = 'merged'; break;
      case 'preference.update': Object.assign(currentState.preferences, payload); break;
      case 'provider.create': currentState.providers.push({ id: `fixture-provider-${++counter}`, kind: payload.kind, adapter: payload.adapter, title: payload.title, endpoint: payload.endpoint, models: [], lastRefresh: 'Synthetic only', paused: false }); break;
      case 'provider.rename': if (provider) provider.title = payload.title; break;
      case 'provider.pause': if (provider) provider.paused = !provider.paused; break;
      case 'provider.delete': currentState.providers = currentState.providers.filter(item => item.id !== payload.id); break;
      case 'provider.refresh': case 'models.refresh': {
        const targets = currentState.providers.filter(item => !item.paused && (action === 'models.refresh' || item.id === payload.id));
        for (const target of targets) {
          if (versionResponse && target.adapter === 'openai_codex' && currentConnection.codexVersion?.status !== 'success') {
            currentConnection.modelRefresh[target.id] = { status: 'error', message: 'Could not resolve the latest official stable Codex version. Saved models were kept.' };
            continue;
          }
          target.models = [...new Set([...target.models, 'synthetic-refreshed-model'])];
          target.lastRefresh = `Synthetic refresh ${++counter}`;
          currentConnection.modelRefresh[target.id] = { status: 'success', message: 'Models refreshed.' };
        }
        break;
      }
      case 'provider.connect': if (provider) { provider.authCode = 'DEMO-ONLY'; provider.authURL = 'https://example.test/synthetic-sign-in'; } break;
      case 'composer.route':
        if (session?.id === payload.sessionID) Object.assign(session,{composerModel:payload.model,composerEffort:payload.effort});
        break;
      case 'model.select':
        currentState.preferences.singleModelMode = payload.single;
        if (payload.single) currentState.preferences.singleModel = payload.model || currentState.preferences.singleModel || currentState.modelHierarchy[0];
        break;
      case 'model.effort': {
        const efforts = currentState.preferences.modelEfforts ||= {};
        if (payload.effort === 'default') delete efforts[payload.model];
        else efforts[payload.model] = payload.effort;
        break;
      }
      case 'model.enable': if (!currentState.modelHierarchy.includes(payload.model)) currentState.modelHierarchy.splice(payload.index ?? currentState.modelHierarchy.length, 0, payload.model); break;
      case 'model.disable': currentState.modelHierarchy = currentState.modelHierarchy.filter(model => model !== payload.model); break;
      case 'model.reorder': { const [item] = currentState.modelHierarchy.splice(payload.from, 1); currentState.modelHierarchy.splice(payload.to, 0, item); break; }
      case 'approvalReviewer.enable': currentState.preferences.approvalReviewerHierarchy.push(payload.model); break;
      case 'approvalReviewer.disable': currentState.preferences.approvalReviewerHierarchy = currentState.preferences.approvalReviewerHierarchy.filter(model => model !== payload.model); break;
      case 'approvalReviewer.reorder': { const [item] = currentState.preferences.approvalReviewerHierarchy.splice(payload.from, 1); currentState.preferences.approvalReviewerHierarchy.splice(payload.to, 0, item); break; }
      case 'command.approve': case 'command.reject': currentState.pendingApprovals = currentState.pendingApprovals.filter(item => item.id !== payload.id); break;
      case 'guardian.policy': {
        currentConnection.guardian.policy = payload;
        for (const row of currentState.sessions) {
          if (row.repairTicketID || row.textOnly) continue;
          row.syncDevices = payload.mode === 'all' ? payload.devices : payload.mode === 'selective' ? row.fixtureSelection || row.fixtureDefault || [] : [];
        }
        break;
      }
      case 'guardian.targets': {
        const row = currentState.sessions.find(item => item.id === payload.sessionID);
        if (payload.scope === 'conversation') row.fixtureSelection = payload.devices;
        else delete row.fixtureSelection;
        row.syncOverride = !!row.fixtureSelection;
        for (const item of currentState.sessions) {
          if (payload.scope === 'folder' && item.workspacePath === row.workspacePath) {
            item.fixtureDefault = payload.devices;
            item.syncFolder = true;
          }
          item.syncDevices = item.fixtureSelection || item.fixtureDefault || [];
        }
        break;
      }
      case 'guardian.takeover': { const target = currentState.sessions.find(item => item.logicalSessionID === payload.logical_session_id); if (target) { target.workspaceID = 'synthetic-restored'; currentState.selectedSessionID = target.id; } break; }
      case 'guardian.repair': currentState.selectedSessionID = 'fixture-repair'; break;
      case 'guardian.extensions.rescan': currentConnection.guardian.extensions = { status: 'passed', pending_revision: revision, detail: 'Synthetic scan passed. Application is still pending; this is not active.' }; break;
      case 'guardian.refresh': currentConnection.guardian = {...clone(baseConnection.guardian),policy:currentConnection.guardian.policy}; break;
      case 'capability.toggle': currentState.capabilities[payload.name] = !currentState.capabilities[payload.name]; break;
      case 'memory.add': currentState.memories.push({ id: `fixture-memory-${++counter}`, text: payload.text }); break;
      case 'memory.update': { const memory = currentState.memories.find(item => item.id === payload.id); if (memory) memory.text = payload.text; break; }
      case 'memory.delete': currentState.memories = currentState.memories.filter(item => item.id !== payload.id); break;
      case 'skill.save': { const skill = currentState.skills.find(item => item.id === payload.id); if (skill) Object.assign(skill, payload); else currentState.skills.push({ id: `fixture-skill-${++counter}`, name: payload.name, content: payload.content, enabled: true, usageCount: 0 }); break; }
      case 'skill.toggle': { const skill = currentState.skills.find(item => item.id === payload.id); if (skill) skill.enabled = !skill.enabled; break; }
      case 'skill.delete': currentState.skills = currentState.skills.filter(item => item.id !== payload.id); break;
      default: window.guardian.actionError({ action, message: 'Synthetic fixture recorded this action but does not simulate its native effect.' }); return;
    }
    if (vault && action !== 'credentialVault.authorize') currentConnection.credentialVault = vault;
    publish();
  }
  window.webkit = { messageHandlers: { guardian: { postMessage({ action, payload = {} }) {
    recorded.push({ action, payload: redact(payload) });
    if (!autoRespond) return;
    const ownedGeneration = generation;
    // Credentials are never retained in timer closures or fixture snapshots.
    const safePayload = redact(payload);
    if (action === 'codex.version.refresh' && versionResponse) {
      resolveCodexVersion();
      return;
    }
    if (action === 'provider.compareModels') {
      const provider = currentState.providers.find(item => item.id === payload.id);
      currentConnection.modelComparison ||= {};
      if (!provider || provider.paused || provider.adapter !== 'openai_codex' || !validModelComparisonVersion(payload.version)) {
        currentConnection.modelComparison[payload.id] = { status: 'error', message: 'Invalid diagnostic provider or client version.' };
        setTimeout(() => { if (generation === ownedGeneration) publish(); }, 0);
        return;
      }
      if (currentConnection.modelComparison[payload.id]?.status === 'pending') return;
      const comparison = {
        status: 'pending',
        baseline: { version: '0.0.0', status: 'pending', message: 'Diagnostic request pending.' },
        candidate: { version: payload.version, status: 'pending', message: 'Diagnostic request pending.' },
      };
      currentConnection.modelComparison[payload.id] = comparison;
      const candidateFails = comparisonCandidateFails;
      setTimeout(() => { if (generation === ownedGeneration) publish(); }, 0);
      // Independently complete each synthetic response, without touching catalogs
      // or either hierarchy. No network, credentials or execution are involved.
      for (const [side, delay] of [['baseline', 125], ['candidate', 250]]) {
        setTimeout(() => {
          if (generation !== ownedGeneration) return;
          const failed = side === 'candidate' && candidateFails;
          comparison[side] = { version: comparison[side].version, status: failed ? 'error' : 'success', message: failed ? 'Synthetic diagnostic request failed.' : 'Diagnostic model IDs received.', ...(failed ? {} : { models: ['synthetic-common', `synthetic-${side}-only`] }) };
          comparison.status = ['baseline', 'candidate'].some(key => comparison[key].status === 'pending') ? 'pending' : failed ? 'error' : 'success';
          publish();
        }, delay);
      }
      return;
    }
    if (action === 'models.refresh' || action === 'provider.refresh') {
      currentConnection.modelRefresh ||= {};
      const targets = currentState.providers.filter(item => !item.paused && (action === 'models.refresh' || item.id === payload.id));
      for (const provider of targets) {
        currentConnection.modelRefresh[provider.id] = { status: 'pending', message: 'Refreshing models…' };
      }
      setTimeout(() => { if (generation === ownedGeneration) publish(); }, 0);
      if (versionResponse && targets.some(provider => provider.adapter === 'openai_codex')) {
        resolveCodexVersion(() => respond(action, safePayload));
        return;
      }
    }
    if (action === 'connection.setMode') {
      currentConnection.transition = { pending: true, busyReason: null };
      setTimeout(() => { if (generation === ownedGeneration) publish(); }, 0);
    }
    setTimeout(() => { if (generation === ownedGeneration) respond(action, safePayload); }, 250);
  } } } };
  window.GuardianFixture = Object.freeze({
    scenes: sceneNames,
    seed, receive, push, snapshot,
    actions: () => clone(recorded),
    clearActions: () => { recorded.length = 0; },
    setAutoRespond: enabled => { autoRespond = !!enabled; },
    setVaultAuthorizationResponse: response => { vaultAuthorizationResponse = clone(response); },
    setCodexVersionResponse: response => { versionResponse = response ? clone(response) : null; },
    error: (action, message = 'Synthetic native action failure') => window.guardian.actionError({ action, message }),
  });
  document.addEventListener('DOMContentLoaded', () => {
    seed('localOnly');
    document.getElementById('fixture-scene').addEventListener('change', event => seed(event.target.value));
  });
})();
