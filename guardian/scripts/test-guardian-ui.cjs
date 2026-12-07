'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createDOM, decode } = require('../native/macos/tests/ui/dom.cjs');

const uiDirectory = path.resolve(__dirname, '../native/macos');
const html = fs.readFileSync(path.join(uiDirectory, 'GuardianUI.html'), 'utf8');
const { document, root, Element } = createDOM();
const actions = [], timers = new Map(), mediaListeners = new Map();
let timerID = 0, systemDark = false, systemReducedMotion = false;
const window = {
  webkit: { messageHandlers: { guardian: { postMessage: value => actions.push(JSON.parse(JSON.stringify(value))) } } },
  matchMedia(query) { return { matches: query.includes('color-scheme') ? systemDark : systemReducedMotion, addEventListener(_type, callback) { mediaListeners.set(query, callback); } }; },
};
const context = vm.createContext({
  document, window, Element, navigator: { clipboard: { writeText: async () => {} } }, URL,
  location: { href: 'file:///synthetic/GuardianUI.html' }, innerWidth: 1280, innerHeight: 820,
  requestAnimationFrame: callback => callback(),
  setInterval() {}, setTimeout(callback) { timers.set(++timerID, callback); return timerID; },
  clearTimeout(id) { timers.delete(id); },
  confirm() { throw new Error('WebKit confirm is not a supported UI flow'); },
  prompt() { throw new Error('WebKit prompt is not a supported UI flow'); },
});
// Execute the same ordered resources as the shipped main page; no copied UI logic.
const scriptTags = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
assert.ok(scriptTags.length, 'the shell must reference its local UI scripts');
for (const [, attributes, inline] of scriptTags) {
  const src = attributes.match(/\bsrc="([^"]+)"/)?.[1];
  assert.ok(src && !inline.trim(), 'production scripts are external local resources');
  const file = path.resolve(uiDirectory, src);
  assert.ok(file.startsWith(path.join(uiDirectory, 'GuardianUI') + path.sep));
  vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
}
const run = source => vm.runInContext(source, context);
const $ = selector => document.querySelector(selector);
const byID = id => document.getElementById(id);
const clickCall = (name, predicate = () => true) => {
  const control = document.querySelectorAll('[data-call]').find(node => node.dataset.call === name && predicate(JSON.parse(node.dataset.args || '[]')));
  assert.ok(control, `missing UI control ${name}`); control.click(); return control;
};
const clickAction = (name, predicate = () => true) => {
  const control = document.querySelectorAll('[data-action]').find(node => node.dataset.action === name && predicate(JSON.parse(node.dataset.payload || '{}')));
  assert.ok(control, `missing native action ${name}`); control.click(); return control;
};
const lastAction = (action, payload) => assert.deepEqual(actions.at(-1), { action, payload });
const noAction = callback => { const count = actions.length; callback(); assert.equal(actions.length, count, 'blocked control must not send an action'); };
const text = () => root.textContent;
const first = { id: 'first', title: 'Keep me', pinned: false, archived: false, messages: [] };
const other = { id: 'other', title: 'Other', pinned: false, archived: false, messages: [] };
const base = {
  sessions: [first, other], selectedSessionID: 'first', openSessionIDs: ['first', 'other'], sideTasks: [],
  providers: [], modelHierarchy: [], preferences: {}, runtimeStatuses: {}, pendingApprovals: [],
};
const local = { mode: 'localOnly', runtimeOwner: 'local', transition: { pending: false, busyReason: null } };
const online = {
  mode: 'connected', runtimeOwner: 'fixture-account', transition: { pending: false, busyReason: null },
  agrippa: { status: 'online', account: { id: 'account-1', username: 'synthetic-user' }, device_id: 'own', devices: [] },
  guardian: { status: 'online', sessions: [], issues: [], extensions: { status: 'unknown' } },
};
const receive = (next = base, conn = local) => window.guardian.receive(structuredClone(next), structuredClone(conn));
const settings = section => run(`openView('settings',${JSON.stringify(section)})`);
const chat = () => run("openView('chat')");
function settlePendingError(action = 'guardian') { window.guardian.actionError({ action, message: 'Synthetic failure' }); }

// Local-only blocks account transport, not separately configured remote providers.
receive(); settings('connection');
assert.match(text(), /Local only is not a network ban/);
assert.match(text(), /remote model APIs remain available/);
assert.match(text(), /History stays in its local or account profile/);
assert.equal(document.querySelectorAll('.settings-link').length, 5);
assert.equal($('.mode-choice.selected').dataset.mode, 'localOnly');
noAction(() => run("send('agrippa.login',{username:'synthetic',password:'not-a-real-password'})"));
noAction(() => run("send('guardian.enableSync')"));
settlePendingError('agrippa');
settings('providers');
clickCall('showProviderForm', args => args[0] === 'endpoint');
byID('provider-name').value = 'Synthetic remote API';
byID('provider-endpoint').value = 'https://api.example.test/v1';
byID('provider-key').value = 'synthetic-only-key';
const keyNode = byID('provider-key');
run('submitEndpoint()');
lastAction('provider.create', { kind: 'api', adapter: 'openai_compatible', title: 'Synthetic remote API', endpoint: 'https://api.example.test/v1', apiKey: 'synthetic-only-key' });
assert.equal(keyNode.value, '');
assert.equal(byID('provider-key'), null);
console.log('PASS local-only transport boundary and independent remote model payload');

// Mode change is a request, not optimistic success. Repeated clicks deduplicate.
receive(); settings('connection');
clickCall('requestMode', args => args[0] === 'connected');
lastAction('connection.setMode', { mode: 'connected' });
assert.equal(run('connection.mode'), 'localOnly');
assert.equal($('.mode-choice.selected').dataset.mode, 'localOnly');
assert.match(text(), /Waiting for native confirmation/);
noAction(() => run("requestMode('connected')"));
receive(base, { ...local, transition: { pending: true, busyReason: null } });
assert.equal($('.mode-choice.selected').dataset.mode, 'localOnly');
receive(base, { ...online, agrippa: { status: 'signed_out', devices: [] } });
assert.equal($('.mode-choice.selected').dataset.mode, 'connected');
assert.match(text(), /Signed out/);
chat();
byID('prompt').value = 'Keep this draft while signing in';
noAction(() => clickCall('sendMain'));
assert.equal(byID('prompt').value, 'Keep this draft while signing in');
assert.match(text(), /Sign in to Agrippa, or switch to Local only/);
settings('connection');
for (const [status, label] of [['connecting', 'Connecting'], ['online', 'Online'], ['offline', 'Offline']]) {
  receive(base, { ...online, agrippa: { ...online.agrippa, status } });
  assert.equal(run('connectionStatus().label'), label);
}
receive(base, { ...online, agrippa: { status: 'online' } });
assert.equal(run('connectionStatus().label'), 'Connection unknown');
receive(base, { ...online, agrippa: {} });
assert.equal(run('connectionStatus().label'), 'Connection unknown');
receive(base, { ...online, agrippa: { ...online.agrippa, status: 'offline' } });
clickAction('agrippa.restore'); lastAction('agrippa.restore', {});
assert.equal(run('connection.mode'), 'connected');
assert.equal(run('connection.runtimeOwner'), 'fixture-account');
settlePendingError('agrippa.restore');
receive(base, { ...online, transition: { pending: false, busyReason: 'A side task is still summarizing.' } });
noAction(() => clickCall('requestMode', args => args[0] === 'localOnly'));
assert.match(text(), /side task is still summarizing/);
receive(base, online);
clickCall('requestMode', args => args[0] === 'localOnly');
lastAction('connection.setMode', { mode: 'localOnly' });
settlePendingError('connection.setMode');
assert.equal(run('connection.mode'), 'connected');
assert.equal(run('modeRequest'), null);
assert.match(text(), /Synthetic failure/);
console.log('PASS authoritative mode transitions, pending deduplication, busy/error, distinct connection states');

// Real draft DOM survives state pushes, including passwords (no value copying).
receive(base, { ...online, agrippa: { status: 'signed_out' } }); settings('connection');
const username = byID('agrippa-username'), password = byID('agrippa-password');
username.value = 'synthetic-user'; password.value = 'synthetic-password-only';
password.focus(); password.setSelectionRange(3, 8, 'backward');
const settingsScroll = $('.settings-page'); settingsScroll.scrollTop = 213;
receive(base, { ...online, agrippa: { status: 'signed_out' } });
assert.equal(byID('agrippa-password'), password);
assert.equal(byID('agrippa-username'), username);
assert.equal(document.activeElement, password);
assert.equal(password.value, 'synthetic-password-only');
assert.deepEqual([password.selectionStart, password.selectionEnd, password.selectionDirection], [3, 8, 'backward']);
assert.equal($('.settings-page').scrollTop, 213);
assert.equal(run("Array.from(draftNodes.values()).some(node => node.type === 'password')"), false);
assert.doesNotMatch(run('JSON.stringify(state)'), /synthetic-password-only/);
assert.doesNotMatch(root.innerHTML, /synthetic-password-only/);
run('submitAgrippa(false)');
lastAction('agrippa.login', { username: 'synthetic-user', password: 'synthetic-password-only' });
assert.equal(password.value, '');
password.value = 'another-synthetic-secret';
settings('providers');
assert.equal(password.value, '');
clickCall('showProviderForm', args => args[0] === 'endpoint');
const providerName = byID('provider-name'), providerKey = byID('provider-key');
providerName.value = 'Unsent provider'; providerKey.value = 'fixture-key';
providerName.focus(); providerName.setSelectionRange(2, 9);
receive(base, { ...online, agrippa: { status: 'signed_out' } });
assert.equal(byID('provider-name'), providerName);
assert.equal(byID('provider-name').value, 'Unsent provider');
assert.equal(byID('provider-key'), providerKey);
assert.equal(document.activeElement, providerName);
assert.deepEqual([providerName.selectionStart, providerName.selectionEnd], [2, 9]);
clickCall('showProviderForm', args => args[0] === null);
assert.equal(providerKey.value, '');
console.log('PASS secret DOM identity, focus/selection/scroll, clear on submit/exit, nonsecret provider drafts');

receive(); chat();
const prompt = byID('prompt'); prompt.value = 'Draft with selected text'; prompt.focus(); prompt.setSelectionRange(6, 19);
$('.thread').scrollTop = 120; $('.thread').scrollHeight = 1800; $('.thread').clientHeight = 400;
receive({ ...base, sessions: [{ ...first, messages: [{ role: 'assistant', text: 'New native update' }] }, other] });
assert.equal(byID('prompt'), prompt); assert.equal(prompt.value, 'Draft with selected text');
assert.equal(document.activeElement, prompt); assert.deepEqual([prompt.selectionStart, prompt.selectionEnd], [6, 19]);
assert.equal($('.thread').scrollTop, 120);
const search = byID('session-search'); search.value = 'Keep'; search.focus(); search.setSelectionRange(2, 4);
document.emit('input', { target: search });
receive(); assert.equal(byID('session-search'), search); assert.equal(search.value, 'Keep');
assert.equal(document.querySelectorAll('[data-session-id]').length, 1);
assert.equal(document.activeElement, search);
search.value = ''; document.emit('input', { target: search });
clickCall('startTask');
const title = byID('side-task-title'); title.value = 'Keep this side task draft'; title.focus(); title.setSelectionRange(5, 9);
receive(); assert.equal(byID('side-task-title'), title); assert.equal(title.value, 'Keep this side task draft');
assert.equal(document.activeElement, title);
// No send on IME Enter; no DOM replacement during composition. Final text remains.
const beforeIME = actions.length;
prompt.value = '編集中'; prompt.focus();
document.emit('compositionstart', { target: prompt });
document.emit('keydown', { target: prompt, key: 'Enter', isComposing: true });
receive({ ...base, sessions: [{ ...first, title: 'Changed while composing' }, other] });
assert.equal(actions.length, beforeIME); assert.equal(byID('prompt'), prompt);
prompt.value = '完成した文'; document.emit('compositionend', { target: prompt });
assert.equal(byID('prompt'), prompt); assert.equal(prompt.value, '完成した文');
document.emit('keydown', { target: prompt, key: 'Enter', shiftKey: true });
assert.equal(actions.length, beforeIME);
document.emit('keydown', { target: prompt, key: 'Enter' });
lastAction('message.send', { text: '完成した文' }); assert.equal(prompt.value, '');
console.log('PASS message/task/search draft preservation, reading position and IME keyboard behavior');

// Delete requires an in-app dialog, Escape restores focus, success waits for receive.
receive(); chat();
const menuTrigger = document.querySelectorAll('[data-call]').find(node => node.dataset.call === 'openSessionMenu' && JSON.parse(node.dataset.args)[0] === 'first');
menuTrigger.focus(); menuTrigger.click();
clickCall('deleteSession');
assert.ok($('[role="alertdialog"]')); assert.match(text(), /Keep me/);
const beforeCancel = actions.length;
document.emit('keydown', { target: document.activeElement, key: 'Escape' });
assert.equal($('[role="alertdialog"]'), null); assert.equal(actions.length, beforeCancel);
assert.equal(document.activeElement.dataset.call, 'openSessionMenu');
assert.equal(JSON.parse(document.activeElement.dataset.args)[0], 'first');
run("deleteSession('first')"); clickCall('confirmSessionDelete');
lastAction('session.delete', { id: 'first' });
assert.doesNotMatch(text(), /Conversation deleted/);
receive({ ...base, sessions: [other], selectedSessionID: 'other', openSessionIDs: ['other'] });
assert.match(text(), /Conversation deleted/);
receive(); chat();
run("duplicateSession('first')"); lastAction('session.duplicate', { id: 'first' });
clickAction('session.closeTab', payload => payload.id === 'first'); lastAction('session.closeTab', { id: 'first' });
run("renameSession('first')"); byID('editor-title').value = 'Renamed conversation'; run('saveEditor()');
lastAction('session.rename', { id: 'first', title: 'Renamed conversation' });
run("renameSession('other')");
assert.equal(byID('editor-title').value, 'Other', 'a new editor must not inherit discarded prior form controls');
document.emit('keydown', { target: byID('editor-title'), key: 'Escape' });
assert.equal($('[role="dialog"]'), null);
console.log('PASS delete confirmation, native completion, Escape/focus, duplicate/rename/tab actions');

// Hostile identifiers remain opaque data in real delegated button handlers.
const hostile = `id'"\\\n<&');throw new Error('injected');//`;
const hostileSession = { ...first, id: hostile, title: '<img src=x onerror=alert(1)>' };
const hostileModel = `model'"\\\n<&`;
receive({ ...base, sessions: [hostileSession], selectedSessionID: hostile, openSessionIDs: [hostile] }); chat();
clickAction('session.select'); lastAction('session.select', { id: hostile });
assert.equal($('img'), null); assert.equal($('script'), null);
assert.doesNotMatch(root.innerHTML, /\sonclick=/);
for (const value of [hostile, 'line\r\nbreak', '&quot;', '</script><script>alert(1)</script>', '  ']) {
  context.roundtrip = value;
  assert.equal(JSON.parse(decode(run('jsAttr(roundtrip)'))), value);
}
const provider = { id: 'p1', kind: 'api', adapter: 'openai_compatible', title: 'Remote', endpoint: 'https://api.example.test/v1', paused: false, models: [hostileModel, 'second'], lastRefresh: 'now' };
const routed = { ...base, providers: [provider], modelHierarchy: ['p1/' + hostileModel, 'p1/second'], preferences: { autoMode: true, approvalReviewerHierarchy: ['p1/' + hostileModel] } };
receive(routed); settings('models');
clickAction('models.refresh'); lastAction('models.refresh', {});
const refreshingModels = { ...local, modelRefresh: { p1: { status: 'pending', message: 'Refreshing models…' } } };
receive(routed, refreshingModels);
assert.match(text(), /Remote: Refreshing models/);
noAction(() => clickAction('models.refresh'));
receive(routed, { ...refreshingModels, transition: { pending: false, busyReason: 'Unrelated update' } });
noAction(() => clickAction('models.refresh'));
receive(routed, { ...local, modelRefresh: { p1: { status: 'error', message: 'Reconnect this provider.' } } });
assert.match(text(), /Remote: Reconnect this provider/);
assert.deepEqual(JSON.parse(run('JSON.stringify(state.modelHierarchy)')), routed.modelHierarchy);
clickAction('models.refresh'); lastAction('models.refresh', {});
receive({ ...routed, providers: [{ ...provider, models: [...provider.models, 'latest-model'] }] }, { ...local, modelRefresh: { p1: { status: 'success', message: 'Models refreshed.' } } });
assert.match(text(), /latest-model/);
settings('providers');
clickAction('provider.refresh'); lastAction('provider.refresh', { id: 'p1' });
receive(routed); settings('models');
clickAction('model.disable', payload => payload.model === 'p1/' + hostileModel); lastAction('model.disable', { model: 'p1/' + hostileModel });
clickAction('approvalReviewer.disable'); lastAction('approvalReviewer.disable', { model: 'p1/' + hostileModel });
clickAction('model.reorder', payload => payload.from === 1 && payload.to === 0); lastAction('model.reorder', { from: 1, to: 0 });
byID('reviewer-model').value = 'p1/second'; document.emit('change', { target: byID('reviewer-model') });
lastAction('approvalReviewer.enable', { model: 'p1/second' });
const transfer = { values: {}, setData(key, value) { this.values[key] = value; }, getData(key) { return this.values[key] || ''; } };
context.dragEvent = { dataTransfer: transfer, preventDefault() {}, currentTarget: { getBoundingClientRect: () => ({ top: 0, height: 40 }) }, clientY: 35 };
run('hierarchyDragStart(dragEvent,0); hierarchyDragOver(dragEvent,1); dropHierarchy(dragEvent,1)');
lastAction('model.reorder', { from: 0, to: 1 });
context.hostileCatalogKey = 'p1/' + hostileModel;
transfer.values = {}; run('catalogDragStart(dragEvent,hostileCatalogKey); hierarchyTailDragOver(dragEvent); dropHierarchy(dragEvent,2)');
lastAction('model.enable', { model: 'p1/' + hostileModel, index: 2 });
console.log('PASS hostile ID/model roundtrip, native routing actions and precise drag destinations');

// Sync, repair and extension state: absence never implies success.
const revision = 'a'.repeat(64);
const sync = { ...online, agrippa: { ...online.agrippa, token: 'never-render-token', seed: 'never-render-seed', devices: [{ id: hostile, name: '<img src=x onerror=alert(1)>', platform: 'linux', online: true }] }, guardian: {
  status: 'pending', extensions: { status: 'incomplete', pending_revision: revision },
  sessions: [{ logical_session_id: hostile, title: '<script>session</script>', owner_device: 'device', revision: 4, status: 'recoverable', executor: 'hermes', runtime_version: 'guardian-hermes-snapshot-1' }, { logical_session_id: 'unknown', title: 'Unknown runtime', status: 'pending' }],
  issues: [{ ticket_id: hostile, title: '<img src=x>', summary: '<script>issue</script>', status: 'blocked' }],
} };
receive(base, sync); settings('connection');
assert.match(text(), /last committed revision 4/);
assert.match(text(), /Automatic resume unsupported/);
assert.match(text(), /Pending activation: this candidate is not active/);
assert.doesNotMatch(text(), /failed or incomplete apply/);
assert.match(text(), /No active revision confirmed/);
assert.equal($('img'), null); assert.equal($('script'), null);
assert.doesNotMatch(root.innerHTML, /never-render-token|never-render-seed/);
clickAction('agrippa.select'); lastAction('agrippa.select', { device_id: hostile });
clickAction('guardian.takeover', payload => payload.logical_session_id === hostile); lastAction('guardian.takeover', { logical_session_id: hostile });
noAction(() => clickAction('guardian.takeover', payload => payload.logical_session_id === 'unknown'));
clickAction('guardian.repair'); lastAction('guardian.repair', { ticket_id: hostile });
clickAction('guardian.extensions.rescan'); lastAction('guardian.extensions.rescan', {});
assert.match(text(), /Waiting for native confirmation/);
receive(base, sync); assert.match(text(), /Request sent/); // same periodic data is not acknowledgement
settlePendingError('guardian.extensions.rescan'); assert.match(text(), /Synthetic failure/);
receive(base, { ...sync, guardian: { ...sync.guardian, extensions: {} } });
noAction(() => clickAction('guardian.extensions.rescan'));
assert.match(text(), /Status unknown/);
for (const status of ['passed', 'blocked', 'incomplete', 'conflict', 'pending_apply']) {
  receive(base, { ...sync, guardian: { ...sync.guardian, extensions: { status, pending_revision: revision } } });
  assert.match(text(), /this candidate is not active/);
  assert.doesNotMatch(text(), /Native reports this revision as applied and active/);
}
receive(base, { ...sync, guardian: { ...sync.guardian, extensions: { status: 'active', revision } } });
assert.match(text(), /Native reports this revision as applied and active/);
receive(base, { ...sync, agrippa: { ...sync.agrippa, status: 'offline' } });
noAction(() => clickAction('guardian.takeover', payload => payload.logical_session_id === hostile));
noAction(() => clickAction('guardian.repair'));
receive(base, sync); chat();
clickAction('guardian.enableSync'); lastAction('guardian.enableSync', {});
receive({ ...base, sessions: [{ ...first, logicalSessionID: hostile, syncAccountID: 'account-1' }, other] }, sync);
assert.match(text(), /Sync enabled/); assert.match(text(), /Last committed revision: 4/);
assert.equal(document.querySelectorAll('[data-action]').some(node => node.dataset.action === 'guardian.enableSync'), false);
receive({ ...base, sessions: [{ ...first, repairTicketID: hostile }, other] }, sync); assert.match(text(), /Isolated repair/);
console.log('PASS safe sync metadata, last-committed restore, scan/pending/active distinctions and guarded payloads');

// Approvals and side-task merge behavior are preserved without a legacy shell UI.
const command = `printf '<img src=x onerror="alert(1)"> & quoted'`;
receive({ ...base, pendingApprovals: [{ id: hostile, command, reason: '<unsafe reason>', context: '<unsafe context>', reviewerFailure: '<unavailable>' }] }); chat();
assert.ok(text().includes(command)); assert.ok(text().includes('<unsafe reason>'));
assert.equal($('img'), null);
for (const action of ['command.reject', 'command.approve']) { clickAction(action); lastAction(action, { id: hostile }); }
settings('agent');
for (const enabled of [false, true]) {
  receive({ ...base, preferences: { autoMode: enabled } });
  clickAction('preference.update', payload => Object.hasOwn(payload, 'autoMode')); lastAction('preference.update', { autoMode: !enabled });
}
receive(); chat(); clickCall('startTask'); byID('side-task-title').value = 'Inspect independently'; clickCall('createSideTask');
lastAction('task.start', { title: 'Inspect independently', sessionID: 'first' });
const side = { id: hostile, sessionID: 'first', title: 'Side task', state: 'running', transcript: [{ role: 'assistant', text: 'Working' }] };
receive({ ...base, sideTasks: [side], selectedSideTaskID: hostile });
assert.equal(byID('taskprompt').disabled, true);
clickAction('task.intervene'); lastAction('task.intervene', { id: hostile });
clickAction('task.end'); lastAction('task.end', { id: hostile });
receive({ ...base, sideTasks: [{ ...side, state: 'summarizing' }], selectedSideTaskID: hostile });
noAction(() => clickAction('task.end')); assert.match(text(), /Summarizing/);
receive({ ...base, sideTasks: [{ ...side, state: 'completed' }], selectedSideTaskID: hostile });
const taskPrompt = byID('taskprompt'); taskPrompt.value = 'Follow up'; taskPrompt.focus();
receive({ ...base, sideTasks: [{ ...side, state: 'completed' }], selectedSideTaskID: hostile });
assert.equal(byID('taskprompt'), taskPrompt); assert.equal(taskPrompt.value, 'Follow up');
clickCall('sendTask'); lastAction('task.message', { id: hostile, text: 'Follow up' });
console.log('PASS escaped approvals, Smart Approval toggles, side-task parent payload, locked states and merge');

// Editors use fresh defaults after close, retain drafts across receives, and
// retain the established native payloads for memories, skills and preferences.
const agentState = { ...base, capabilities: { files: true }, memories: [{ id: hostile, text: 'Saved memory' }], skills: [{ id: hostile, name: 'Saved skill', content: 'Original instructions', enabled: true, usageCount: 2 }] };
receive(agentState); settings('agent');
clickAction('capability.toggle', payload => payload.name === 'files'); lastAction('capability.toggle', { name: 'files' });
clickCall('editMemory'); assert.equal(byID('editor-title').value, 'Saved memory');
byID('editor-title').value = 'Edited durable fact';
receive(agentState); assert.equal(byID('editor-title').value, 'Edited durable fact');
run('saveEditor()'); lastAction('memory.update', { id: hostile, text: 'Edited durable fact' });
clickCall('addMemory'); assert.equal(byID('editor-title').value, ''); byID('editor-title').value = 'New durable fact';
run('saveEditor()'); lastAction('memory.add', { text: 'New durable fact' });
clickCall('editSkill'); assert.equal(byID('editor-title').value, 'Saved skill'); assert.equal(byID('editor-content').value, 'Original instructions');
byID('editor-title').value = 'Edited skill'; byID('editor-content').value = 'Revised instructions';
const dialogControls = $('.confirm-card').querySelectorAll('button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled])');
dialogControls[0].focus(); document.emit('keydown', { target: dialogControls[0], key: 'Tab', shiftKey: true });
assert.equal(document.activeElement, dialogControls.at(-1));
document.emit('keydown', { target: document.activeElement, key: 'Tab' }); assert.equal(document.activeElement, dialogControls[0]);
run('saveEditor()'); lastAction('skill.save', { id: hostile, name: 'Edited skill', content: 'Revised instructions' });
clickCall('addSkill'); assert.equal(byID('editor-title').value, ''); assert.equal(byID('editor-content').value, '');
byID('editor-title').value = 'New skill'; byID('editor-content').value = 'New instructions';
run('saveEditor()'); lastAction('skill.save', { name: 'New skill', content: 'New instructions' });
clickAction('skill.toggle'); lastAction('skill.toggle', { id: hostile });
clickAction('memory.delete'); lastAction('memory.delete', { id: hostile });
clickAction('skill.delete'); lastAction('skill.delete', { id: hostile });
receive(routed); settings('providers');
clickCall('renameProvider'); assert.equal(byID('editor-title').value, 'Remote'); byID('editor-title').value = 'Updated provider';
run('saveEditor()'); lastAction('provider.rename', { id: 'p1', title: 'Updated provider' });
const beforeProviderDelete = actions.length; clickCall('confirmDeleteProvider'); assert.equal(actions.length, beforeProviderDelete);
clickCall('closeDialog'); assert.equal(actions.length, beforeProviderDelete);
clickCall('confirmDeleteProvider'); clickCall('deleteProviderConfirmed'); lastAction('provider.delete', { id: 'p1' });
settings('appearance');
byID('appearance').value = 'dark'; document.emit('change', { target: byID('appearance') }); lastAction('preference.update', { appearance: 'dark' });
byID('reduced-motion').checked = true; document.emit('change', { target: byID('reduced-motion') }); lastAction('preference.update', { reducedMotion: true });
receive(); chat(); byID('prompt').value = 'Private draft in one runtime';
receive(base, online); assert.equal(byID('prompt').value, '', 'draft controls must not cross runtime owners');
console.log('PASS memory/skill/provider editor payloads, fresh defaults, modal focus trap and runtime-private drafts');

// Markdown contract and CSP are exercised against the actual loaded renderer.
context.markdown = '# Heading\n\n**bold** *italic* ~~strike~~ ==mark==\n\n- [x] task\n- item\n\n| A | B |\n| --- | --- |\n| one | two |\n\n```js\n<img src=x onerror=alert(1)>\n```\n\n\\[\\frac{1}{2}\\]\n\n<unsafe>\n\n[bad](javascript:alert) ![no fetch](https://example.test/image.png)';
const rendered = run('renderModelText(markdown)');
const container = document.createElement('div'); container.innerHTML = rendered;
assert.ok(container.querySelector('h1')); assert.ok(container.querySelector('strong')); assert.ok(container.querySelector('em'));
assert.ok(container.querySelector('.md-table')); assert.ok(container.querySelector('.fraction')); assert.ok(container.querySelector('input').disabled);
assert.equal(container.querySelector('img'), null); assert.equal(container.querySelector('script'), null);
assert.ok(container.querySelectorAll('a').every(anchor => !anchor.getAttribute('href').startsWith('javascript:')));
assert.ok(container.textContent.includes('<img src=x onerror=alert(1)>'));
assert.match(html, /connect-src 'none'/); assert.match(html, /script-src 'self'/); assert.match(html, /form-action 'none'/);
assert.doesNotMatch(html, /script-src[^;]*unsafe-inline/);
receive({ ...base, preferences: { appearance: 'system' } });
assert.equal(document.documentElement.dataset.theme, 'light');
systemDark = true; mediaListeners.get('(prefers-color-scheme: dark)')();
assert.equal(document.documentElement.dataset.theme, 'dark');
receive({ ...base, preferences: { appearance: 'light' } }); assert.equal(document.documentElement.dataset.theme, 'light');
systemReducedMotion = true; mediaListeners.get('(prefers-reduced-motion: reduce)')();
assert.equal(document.documentElement.dataset.reducedMotion, 'true');
console.log('PASS Markdown escaping/structure, network-blocked CSP, system appearance and reduced motion');
console.log(`Guardian UI behavioral tests passed (${actions.length} production UI payloads exercised against a synthetic bridge).`);
