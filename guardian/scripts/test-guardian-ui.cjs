'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createDOM, decode } = require('../native/desktop/tests/ui/dom.cjs');

const uiDirectory = path.resolve(__dirname, '../native/desktop');
const html = fs.readFileSync(path.join(uiDirectory, 'GuardianUI.html'), 'utf8');
const { document, root, Element } = createDOM();
const actions = [], timers = new Map(), mediaListeners = new Map();
let timerID = 0, systemDark = false, systemReducedMotion = false;
const window = {
  webkit: { messageHandlers: { guardian: { postMessage: value => actions.push(JSON.parse(JSON.stringify(value))) } } },
  matchMedia(query) { return { matches: query.includes('color-scheme') ? systemDark : systemReducedMotion, addEventListener(_type, callback) { mediaListeners.set(query, callback); } }; },
};
const context = vm.createContext({
  TextEncoder,
  crypto: require('node:crypto').webcrypto,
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
assert.match(text(), /Switching keeps your chats, running tasks and pending requests in their original profile/);
assert.equal(document.querySelectorAll('.settings-link').length, 6);
assert.match(text(), /Heartbeat/);
assert.equal($('.mode-choice.selected').dataset.mode, 'localOnly');
noAction(() => run("send('agrippa.login',{username:'synthetic',password:'not-a-real-password'})"));
noAction(() => run("send('guardian.policy', {mode:'all',devices:[]})"));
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
receive(base, { ...online, transition: { pending: false, modeBusyReason: 'Finish workspace selection before changing profiles.' } });
noAction(() => clickCall('requestMode', args => args[0] === 'localOnly'));
assert.match(text(), /Finish workspace selection/);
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
assert.match(root.innerHTML, /https:\/\/agrippa[.]wh1spered[.]com\/#register/);
run('submitAgrippa()');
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
receive({ ...base, modelHierarchy: ['synthetic/local-model'], sessions: [{ ...first, title: 'Changed while composing' }, other] });
assert.equal(actions.length, beforeIME); assert.equal(byID('prompt'), prompt);
prompt.value = '完成した文'; document.emit('compositionend', { target: prompt });
assert.equal(byID('prompt'), prompt); assert.equal(prompt.value, '完成した文');
document.emit('keydown', { target: prompt, key: 'Enter', shiftKey: true });
assert.equal(actions.length, beforeIME);
document.emit('keydown', { target: prompt, key: 'Enter' });
lastAction('message.send', { text: '完成した文', sessionID: 'first' });
assert.equal(prompt.value, '完成した文', 'WebKit handoff alone does not clear a draft');
receive({ ...base, modelHierarchy: ['synthetic/local-model'], sessions: [{ ...first, messages: [{ id: 'ime-user', role: 'user', text: '完成した文' }] }, other] });
assert.equal(prompt.value, '', 'native user-row acceptance clears the unchanged submitted draft');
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
run("renameSession('first')");
for (const invalid of ['    ', '过长'.repeat(167)]) {
  byID('editor-title').value = invalid;
  run('saveEditor()');
  assert.equal(byID('editor-title').value, invalid, 'Invalid titles must stay editable in the dialog');
}
byID('editor-title').value = '  Renamed conversation  '; run('saveEditor()');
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
assert.match(text(), /Auto approves or denies each request/);
assert.doesNotMatch(text(), /Agrippa asks you/);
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
receive({ ...routed, providers: [{ ...provider, paused: true }] }); settings('models');
noAction(() => clickAction('models.refresh'));
receive(routed, { ...local, modelRefresh: { p1: { status: 'error', message: '<img src=x onerror=alert(1)>' } } });
assert.equal($('img'), null);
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

// Diagnostic comparisons are separate from catalog discovery and both routes.
const codex = { id: 'codex-diagnostic', kind: 'subscription', adapter: 'openai_codex', title: 'Saved Codex account', paused: false, models: ['saved-model'], lastRefresh: 'Before diagnostic' };
const diagnosticState = { ...routed, providers: [provider, codex] };
const comparisonField = id => byID(`model-comparison-version:${id}`);
const comparisonButton = id => document.querySelectorAll('[data-call]').find(node => node.dataset.call === 'compareProviderModels' && JSON.parse(node.dataset.args)[0] === id);
const unchangedDiagnosticRoutes = () => {
  assert.deepEqual(JSON.parse(run('JSON.stringify(state.providers)')), diagnosticState.providers);
  assert.deepEqual(JSON.parse(run('JSON.stringify(state.modelHierarchy)')), diagnosticState.modelHierarchy);
  assert.deepEqual(JSON.parse(run('JSON.stringify(state.preferences.approvalReviewerHierarchy)')), diagnosticState.preferences.approvalReviewerHierarchy);
};
const diagnosticReceive = comparison => { receive(diagnosticState, { ...local, modelComparison: { [codex.id]: comparison } }); unchangedDiagnosticRoutes(); };
const editComparisonVersion = (id, value) => {
  const field = comparisonField(id); field.value = value;
  document.emit('input', { target: field });
  return field;
};
const versionButton = () => $('[data-action="codex.version.refresh"]');
const versionSuccess = version => ({ status: 'success', message: 'Latest official stable Codex version received.', version });
const versionPending = { status: 'pending', message: 'Resolving the latest official stable Codex version…' };
const versionError = { status: 'error', message: 'Could not resolve the latest official stable Codex version.' };
const receiveVersion = result => noAction(() => receive(diagnosticState, { ...local, codexVersion: result }));
// Entry triggers exactly one global lookup, not render/receive, and no guessed default.
chat(); noAction(() => receive(diagnosticState, { ...local, codexVersion: {} }));
settings('models'); lastAction('codex.version.refresh', {});
assert.equal(run('connection.codexVersion.status'), undefined, 'native version state is not invented');
const autoVersionField = comparisonField(codex.id);
assert.equal(autoVersionField.value, ''); assert.equal(autoVersionField.disabled, false);
assert.equal(versionButton().disabled, true);
assert.match(text(), /Normal Codex model refresh always resolves the latest official stable version/);
assert.match(text(), /Diagnostic overrides never affect normal refresh/);
assert.match(text(), /saved catalog and both routing hierarchies stay unchanged/);
noAction(() => { run('render()'); receive(diagnosticState); settings('providers'); settings('models'); });
noAction(() => clickAction('codex.version.refresh'));
noAction(() => run("send('codex.version.refresh',{})"));
receiveVersion(versionPending); receiveVersion(versionSuccess('4.5.6'));
assert.equal(comparisonField(codex.id), autoVersionField);
assert.equal(autoVersionField.value, '4.5.6'); assert.equal(versionButton().disabled, false);
assert.match(text(), /Latest stable: 4.5.6/); unchangedDiagnosticRoutes();
receiveVersion(versionSuccess('4.5.7'));
assert.equal(autoVersionField.value, '4.5.7', 'auto-managed retained DOM follows later native updates');
// Hidden retained drafts reconcile when remounted, without automatic refreshes.
settings('providers'); receiveVersion(versionSuccess('4.5.8'));
noAction(() => settings('models')); assert.equal(comparisonField(codex.id), autoVersionField);
assert.equal(autoVersionField.value, '4.5.8');
// Intentional clearing is manual, including while the release lookup is pending.
clickAction('codex.version.refresh'); lastAction('codex.version.refresh', {});
receiveVersion(versionPending);
editComparisonVersion(codex.id, '');
receiveVersion(versionSuccess('4.5.9')); assert.equal(autoVersionField.value, '');
assert.equal(autoVersionField.dataset.versionManaged, 'manual');
noAction(() => comparisonButton(codex.id).click());
editComparisonVersion(codex.id, '7.8.9').focus(); autoVersionField.setSelectionRange(1, 4, 'backward');
receiveVersion(versionSuccess('4.6.0')); assert.equal(autoVersionField.value, '7.8.9');
assert.equal(document.activeElement, autoVersionField);
assert.deepEqual([autoVersionField.selectionStart, autoVersionField.selectionEnd, autoVersionField.selectionDirection], [1, 4, 'backward']);
settings('providers'); settings('models'); assert.equal(comparisonField(codex.id), autoVersionField);
comparisonButton(codex.id).click(); lastAction('provider.compareModels', { id: codex.id, version: '7.8.9' });
clickAction('models.refresh'); lastAction('models.refresh', {});
settings('providers'); clickAction('provider.refresh', payload => payload.id === codex.id);
lastAction('provider.refresh', { id: codex.id });
settings('models'); unchangedDiagnosticRoutes();
// An edit before the first success must win; a separate provider stays automatic.
const secondCodex = { ...codex, id: 'second-codex' }, thirdCodex = { ...codex, id: 'third-codex' };
const multipleCodex = { ...diagnosticState, providers: [provider, codex, secondCodex, thirdCodex] };
noAction(() => receive(multipleCodex, { ...local, codexVersion: versionPending }));
const earlyEditField = editComparisonVersion(secondCodex.id, '8.9.10');
noAction(() => receive(multipleCodex, { ...local, codexVersion: versionSuccess('5.6.7') }));
assert.equal(comparisonField(secondCodex.id), earlyEditField); assert.equal(earlyEditField.value, '8.9.10');
assert.equal(autoVersionField.value, '7.8.9'); assert.equal(comparisonField(thirdCodex.id).value, '5.6.7');
// Errors preserve drafts and routes, never retry from receive or render, and can be retried.
receiveVersion(versionError); assert.match(text(), /Could not resolve the latest official stable Codex version/);
assert.equal(autoVersionField.value, '7.8.9'); assert.equal(versionButton().disabled, false);
noAction(() => { settings('providers'); settings('models'); run('render()'); receiveVersion(versionError); });
clickAction('codex.version.refresh'); lastAction('codex.version.refresh', {});
noAction(() => receiveVersion(versionError)); // unrelated repeat of the previous error is not completion
assert.equal(versionButton().disabled, true);
receiveVersion(versionPending); receiveVersion(versionError);
assert.equal(versionButton().disabled, false);
clickAction('codex.version.refresh'); settlePendingError('codex.version.refresh');
assert.equal(versionButton().disabled, false, 'bridge failure permits retry');
clickAction('codex.version.refresh'); receiveVersion(versionPending); receiveVersion(versionSuccess('5.6.8'));
assert.equal(autoVersionField.value, '7.8.9'); unchangedDiagnosticRoutes();
// Only a validated success can fill a fresh field, never arbitrary release fields.
run("discardDrafts('model-comparison-version:')");
const hostileRelease = '<img src=x onerror=alert(1)><script>release</script> & "quoted"';
for (const result of [
  { status: 'error', message: hostileRelease, version: '9.9.9' },
  { status: 'pending', message: hostileRelease, version: '9.9.9' },
  { status: 'success', message: hostileRelease, version: hostileRelease, rawResponse: 'never-render-release-raw', token: 'never-render-release-token' },
  versionSuccess('0.0.0'), versionSuccess('1.2.3-beta'), versionSuccess(123),
]) {
  receiveVersion(result); assert.equal(comparisonField(codex.id).value, '');
  assert.equal($('img'), null); assert.equal($('script'), null);
  assert.doesNotMatch(root.innerHTML, /never-render-release-raw|never-render-release-token|\sonclick=/);
}
receiveVersion({ status: 'error', message: hostileRelease }); assert.ok(text().includes(hostileRelease));
// Absent/paused/non-Codex providers cannot launch a version lookup.
chat(); noAction(() => { receive(routed); settings('models'); }); assert.equal(versionButton(), null);
noAction(() => run("send('codex.version.refresh',{})"));
chat(); noAction(() => { receive({ ...diagnosticState, providers: [provider, { ...codex, paused: true }] }); settings('models'); });
assert.equal(versionButton(), null); noAction(() => run("send('codex.version.refresh',{})"));
// Late provider arrival is not a receive-time retry. The next explicit entry resolves it.
chat(); receive(routed); settings('models'); noAction(() => receive(diagnosticState));
noAction(() => run('render()')); settings('providers'); settings('models'); lastAction('codex.version.refresh', {});
receiveVersion(versionPending); receiveVersion(versionError);
console.log('PASS official version entry lookup, pending dedup/retry, late updates, auto/manual clear and override, unchanged refresh payloads, guarded eligibility and escaping');

receive(diagnosticState); settings('models');
assert.equal(document.querySelectorAll('[data-call="compareProviderModels"]').length, 1);
assert.equal(comparisonField(codex.id).value, '', 'no guessed client version');
assert.equal(comparisonField(codex.id).placeholder, 'major.minor.patch');
assert.match(text(), /same saved Agrippa provider account only/);
assert.match(text(), /latest official stable version fills this field automatically until you edit or clear it/);
assert.match(text(), /not execution proof/);
assert.match(text(), /does not change the provider catalog, execution hierarchy or approval reviewer hierarchy/);
for (const version of ['', '0.0.0', '000.000.000', '1', '1.2', '1.2.3.4', '1000.2.3', '1.1000.3', '1.2.1000', '-1.2.3', '1.2.3-beta', '1e2.2.3', '1.2.3 ', ' 1.2.3', '1.2.3\n', '1.2.3\r', '1.2.3 ', '１.２.３', '<img src=x>']) {
  editComparisonVersion(codex.id, version);
  noAction(() => comparisonButton(codex.id).click());
  context.invalidVersion = version;
  noAction(() => run(`send('provider.compareModels',{id:'codex-diagnostic',version:invalidVersion})`));
}
for (const version of [undefined, null, 123, {}, ['1.2.3']]) {
  context.invalidVersion = version;
  noAction(() => run(`send('provider.compareModels',{id:'codex-diagnostic',version:invalidVersion})`));
}
for (const version of ['0.0.1', '1.2.3', '999.999.999']) {
  editComparisonVersion(codex.id, version);
  comparisonButton(codex.id).click(); lastAction('provider.compareModels', { id: codex.id, version });
}
assert.equal(run('connection.modelComparison'), undefined, 'UI never invents pending or result state');
unchangedDiagnosticRoutes();
const versionField = comparisonField(codex.id);
editComparisonVersion(codex.id, '123.4.5'); versionField.focus(); versionField.setSelectionRange(1, 5);
receive(diagnosticState); assert.equal(comparisonField(codex.id), versionField);
assert.equal(versionField.value, '123.4.5'); assert.equal(document.activeElement, versionField);
assert.deepEqual([versionField.selectionStart, versionField.selectionEnd], [1, 5]);
settings('providers'); settings('models'); assert.equal(comparisonField(codex.id), versionField);
comparisonButton(codex.id).click(); lastAction('provider.compareModels', { id: codex.id, version: '123.4.5' });
const baselineResponse = { version: '0.0.0', status: 'success', message: 'Diagnostic model IDs received.', models: ['shared-id', 'baseline-only-id', 'shared-id'] };
const candidateResponse = { version: '123.4.5', status: 'success', message: 'Diagnostic model IDs received.', models: ['shared-id', 'candidate-only-id'] };
const pendingComparison = { status: 'pending', baseline: { ...baselineResponse, status: 'pending', models: undefined }, candidate: { ...candidateResponse, status: 'pending', models: undefined } };
diagnosticReceive(pendingComparison);
assert.equal(comparisonField(codex.id).disabled, true); assert.equal(comparisonButton(codex.id).disabled, true);
assert.equal(comparisonField(codex.id).value, '123.4.5');
noAction(() => comparisonButton(codex.id).click());
noAction(() => run(`send('provider.compareModels',{id:'codex-diagnostic',version:'1.2.3'})`));
diagnosticReceive({ ...pendingComparison, baseline: baselineResponse });
assert.match(text(), /baseline-only-id/); assert.doesNotMatch(text(), /Response set differences/);
assert.equal(comparisonButton(codex.id).disabled, true);
// Unrelated pushes do not clear native pending.
receive(diagnosticState, { ...local, transition: { busyReason: 'Unrelated update' }, modelComparison: { [codex.id]: pendingComparison } });
noAction(() => comparisonButton(codex.id).click()); unchangedDiagnosticRoutes();
diagnosticReceive({ status: 'success', baseline: baselineResponse, candidate: candidateResponse });
assert.equal(comparisonButton(codex.id).disabled, false); assert.equal(comparisonField(codex.id).disabled, false);
assert.match(text(), /Baseline response · 0.0.0 · Success/); assert.match(text(), /Candidate response · 123.4.5 · Success/);
assert.match(text(), /Only in baseline response/); assert.match(text(), /Only in candidate response/);
const differenceText = $('.scope-note h3')?.parentNode.textContent;
assert.ok(differenceText.includes('baseline-only-id')); assert.ok(differenceText.includes('candidate-only-id'));
assert.ok(!differenceText.includes('shared-id'), 'shared IDs must not appear in either difference');
assert.equal(comparisonField(codex.id), versionField); assert.equal(versionField.value, '123.4.5');
for (const failedSide of ['baseline', 'candidate']) {
  diagnosticReceive({ status: 'error', baseline: baselineResponse, candidate: candidateResponse, [failedSide]: { version: failedSide === 'baseline' ? '0.0.0' : '123.4.5', status: 'error', message: 'Diagnostic request failed.' } });
  assert.match(text(), /Model availability is unknown for this response, not absent/);
  assert.doesNotMatch(text(), /Response set differences|Only in baseline response|Only in candidate response/);
  assert.ok(text().includes(failedSide === 'baseline' ? 'candidate-only-id' : 'baseline-only-id'));
  assert.ok(!text().includes(failedSide === 'baseline' ? 'baseline-only-id' : 'candidate-only-id'));
  assert.equal(comparisonButton(codex.id).disabled, false);
}
diagnosticReceive({ status: 'error', message: 'Enter a valid client version.' });
assert.match(text(), /Enter a valid client version/); assert.doesNotMatch(text(), /Response set differences|Baseline response ·|Candidate response ·/);
for (const id of ['missing-provider', provider.id]) noAction(() => run(`send('provider.compareModels',{id:${JSON.stringify(id)},version:'1.2.3'})`));
receive({ ...diagnosticState, providers: [provider, { ...codex, paused: true }] });
assert.equal(comparisonField(codex.id), null);
noAction(() => run(`send('provider.compareModels',{id:'codex-diagnostic',version:'1.2.3'})`));
// Hostile native result labels/messages/IDs and provider labels are all text.
const unsafeText = '<img src=x onerror=alert(1)><script>unsafe</script> & "quoted"';
const unsafeCodex = { ...codex, id: hostile, title: unsafeText };
receive({ ...diagnosticState, providers: [provider, unsafeCodex] }, { ...local, modelComparison: { [hostile]: { status: 'success', message: unsafeText, baseline: { ...baselineResponse, version: unsafeText, message: unsafeText, models: [unsafeText] }, candidate: { ...candidateResponse, version: unsafeText, message: unsafeText, models: ['other-id'] }, rawResponse: 'never-render-diagnostic-raw', token: 'never-render-diagnostic-token' } } });
assert.equal($('img'), null); assert.equal($('script'), null);
assert.equal(comparisonButton(hostile).textContent, `Compare model responses · ${unsafeText}`);
assert.ok(text().includes(unsafeText)); assert.doesNotMatch(root.innerHTML, /never-render-diagnostic-raw|never-render-diagnostic-token|\sonclick=/);
assert.equal(comparisonField(hostile).value, '', 'native candidate version must not become an input default');
comparisonField(hostile).value = '1.2.3'; comparisonButton(hostile).click(); lastAction('provider.compareModels', { id: hostile, version: '1.2.3' });
console.log('PASS diagnostic comparison payload/version validation, native pending, draft preservation, independent failures, set differences, escaping and unchanged catalog/hierarchies');

receive(base, online); settings('connection');
assert.match(text(), /Turn off chat sharing/);
receive(base, { ...online, companionEnabled: true, companionActive: true });
assert.match(text(), /Your other devices can read conversations/);
clickAction('companion.setEnabled'); lastAction('companion.setEnabled', { enabled: false });
receive(base, { ...online, companionEnabled: false, companionActive: false });
assert.match(text(), /Chat sharing is off for this desktop/);
clickAction('companion.setEnabled'); lastAction('companion.setEnabled', { enabled: true });
receive(base, { ...online, companionEnabled: true, companionActive: false, agrippa: { ...online.agrippa, status: 'offline' } });
assert.match(text(), /available when this desktop is connected/);
clickAction('companion.setEnabled'); lastAction('companion.setEnabled', { enabled: false });
receive({ ...base, preferences: { language: 'Chinese' } }, { ...online, companionEnabled: false });
assert.match(text(), /这台电脑的对话共享已关闭/);
clickAction('companion.setEnabled'); lastAction('companion.setEnabled', { enabled: true });
receive(base, { ...online, transition: { pending: true } });
noAction(() => clickAction('companion.setEnabled'));
receive(base, local);
assert.equal($('[data-action="companion.setEnabled"]'), null);
noAction(() => run("send('companion.setEnabled', { enabled: true })"));
console.log('PASS encrypted chat Settings reflect availability and the account preference');

// Sync, repair and extension state: absence never implies success.
const revision = 'a'.repeat(64);
const sync = { ...online, agrippa: { ...online.agrippa, token: 'never-render-token', seed: 'never-render-seed', devices: [{ id: hostile, name: '<img src=x onerror=alert(1)>', platform: 'linux', online: true }] }, guardian: {
  status: 'pending', extensions: { status: 'incomplete', pending_revision: revision },
  sessions: [{ logical_session_id: hostile, title: '<script>session</script>', owner_device: 'device', revision: 4, status: 'recoverable', executor: 'agrippa', runtime_version: 'agrippa-snapshot-2' }, { logical_session_id: 'unknown', title: 'Unknown runtime', status: 'pending' }],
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
assert.equal($('[data-action="agrippa.select"]'), null);
assert.equal($('[data-action="guardian.enroll"]'), null);
clickAction('agrippa.ping'); lastAction('agrippa.ping', { device_id: hostile });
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
receive(base, sync);
clickAction('guardian.policy', p => p.mode === 'selective');
lastAction('guardian.policy', {mode:'selective',devices:[]});
receive(base, {...sync, guardian:{...sync.guardian,policy:{mode:'selective',devices:[]},eligible_devices:[hostile]}});
chat();
const peerChoice = $('[data-change="workspace-device"]');
assert.equal(peerChoice.value, hostile);
peerChoice.checked = true;
document.emit('change',{target:peerChoice});
lastAction('guardian.targets', {sessionID:'first',scope:'conversation',devices:[hostile]});
receive({ ...base, sessions: [{ ...first, logicalSessionID: hostile, syncAccountID: 'account-1' }, other] }, sync);
assert.match(text(), /Sync enabled/); assert.match(text(), /Last committed revision: 4/);
assert.equal(document.querySelectorAll('[data-action]').some(node => node.dataset.action === 'guardian.enableSync'), false);
receive({ ...base, sessions: [{ ...first, repairTicketID: hostile }, other] }, sync); assert.match(text(), /Isolated repair/);
console.log('PASS safe sync metadata, last-committed restore, scan/pending/active distinctions and guarded payloads');

// Approvals and side-task merge behavior are preserved without a legacy shell UI.
const command = `printf '<img src=x onerror="alert(1)"> & quoted'`;
receive({ ...base, pendingApprovals: [{ id: hostile, gatewaySessionID: 'first', command, reason: '<unsafe reason>', context: '<unsafe context>', reviewerFailure: '<unavailable>' }] }); chat();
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
receive(base, online);
assert.equal(byID('prompt').value, 'Keep this draft while signing in', 'the account must recover its own draft');
receive(base, {...online, runtimeOwner:'other-fixture'});
assert.equal(byID('prompt').value, '', 'draft controls must not cross runtime owners');
receive(); assert.equal(byID('prompt').value, 'Private draft in one runtime');
console.log('PASS memory/skill/provider editor payloads, fresh defaults, modal focus trap and runtime-private drafts');

// Markdown contract and CSP are exercised against the actual loaded renderer.
context.markdown = '# Heading\n\n**bold** *italic* ~~strike~~ ==mark==\n\n- [x] task\n- item\n\n| A | B |\n| --- | --- |\n| one | two |\n\n```js\n<img src=x onerror=alert(1)>\n```\n\n\\[\\frac{1}{2}\\]\n\n<unsafe>\n\n[bad](javascript:alert) ![no fetch](https://example.test/image.png)';
const rendered = run('renderModelText(markdown)');
const container = document.createElement('div'); container.innerHTML = rendered;
assert.ok(container.querySelector('h1')); assert.ok(container.querySelector('strong')); assert.ok(container.querySelector('em'));
assert.ok(container.querySelector('.md-table')); assert.ok(container.querySelector('mfrac')); assert.ok(container.querySelector('input').disabled);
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
// Vault authorization never runs at launch/render/send, never blocks the whole
// app, and never replaces the existing local/public-work behavior.
const vaultState = {
  ...base,
  providers: [
    { id: 'vault-api', kind: 'api', title: 'Saved API', endpoint: 'https://api.example.test/v1', models: ['saved'] },
    { id: 'vault-local', kind: 'api', title: 'Local runtime', endpoint: 'http://127.0.0.1:1234/v1', models: ['local'] },
    { id: 'vault-codex', kind: 'subscription', adapter: 'openai_codex', title: 'Saved subscription', models: ['saved-codex'] },
  ],
  modelHierarchy: ['vault-api/saved', 'vault-local/local'],
  preferences: { approvalReviewerHierarchy: ['vault-codex/saved-codex', 'vault-api/saved'] },
};
const vaultConnection = (status, mode = local, message = 'Synthetic vault status') => ({ ...mode, credentialVault: { status, message } });
const vaultButton = () => $('[data-call="authorizeCredentialVault"]');
const vaultSavedState = JSON.stringify(vaultState);
const vaultStart = actions.length;
for (const mode of [local, online]) {
  receive(vaultState, vaultConnection('uninitialized', mode)); chat(); run('render()');
  assert.ok(byID('prompt')); assert.equal($('[aria-modal="true"]'), null);
  for (const tab of ['connection', 'providers', 'models', 'appearance']) {
    settings(tab);
    assert.ok(vaultButton()); assert.equal(vaultButton().disabled, false);
    assert.match(text(), /encrypted credential storage/);
    assert.match(text(), /macOS may ask once/);
    assert.match(text(), /typical future credential reads are silent/);
    assert.match(text(), /one-time re-sign-in/);
  }
}
assert.equal(actions.slice(vaultStart).some(item => item.action === 'credentialVault.authorize'), false);
receive(vaultState, vaultConnection('uninitialized')); settings('connection');
clickCall('authorizeCredentialVault'); lastAction('credentialVault.authorize', {});
assert.equal(vaultButton().disabled, true);
noAction(() => clickCall('authorizeCredentialVault'));
receive({ ...vaultState, activities: [{ summary: 'Unrelated push' }] }, vaultConnection('uninitialized'));
assert.equal(vaultButton().disabled, true, 'unrelated native pushes must not permit duplicate authorization');
noAction(() => run('authorizeCredentialVault()'));
receive(vaultState, vaultConnection('error', local, 'Synthetic denial <retry>'));
assert.equal(vaultButton().disabled, false); assert.match(text(), /Synthetic denial <retry>/);
assert.equal(vaultButton().textContent, 'Retry authorization');
clickCall('authorizeCredentialVault'); lastAction('credentialVault.authorize', {});
window.guardian.actionError({ action: 'credentialVault.authorize', message: 'Synthetic denial <retry>' });
receive(vaultState, vaultConnection('error', local, 'Synthetic denial <retry>'));
assert.equal(vaultButton().disabled, false, 'repeated same denial must allow explicit retry');
clickCall('authorizeCredentialVault');
receive(vaultState, vaultConnection('ready'));
assert.equal(vaultButton(), null); assert.equal($('[aria-label="Encrypted credential storage"]'), null);
assert.equal(run('credentialVaultInFlight'), false);
noAction(() => run('authorizeCredentialVault()'));
assert.equal(run('JSON.stringify(state)'), vaultSavedState, 'authorization leaves catalog and both hierarchies intact');
console.log('PASS explicit first-use vault authorization, both modes, nonmodal settings, duplicate protection, denied retry and ready silence');

window.guardian.actionError({ action: 'codex.version.refresh', message: 'Synthetic lookup complete' });
for (const status of ['uninitialized', 'authorization_required', 'error']) {
  receive(vaultState, vaultConnection(status)); settings('providers');
  for (const [action, payload] of [
    ['provider.create', { kind: 'api', apiKey: 'synthetic-blocked-key' }],
    ['provider.add', { kind: 'api', apiKey: 'synthetic-blocked-key' }],
    ['provider.create', { kind: 'subscription', adapter: 'openai_codex' }],
    ['provider.connect', { id: 'vault-codex' }],
    ['provider.reconnect', { id: 'vault-codex' }],
    ['provider.credentials', { id: 'vault-api', apiKey: 'synthetic-blocked-key' }],
  ]) noAction(() => run(`send(${JSON.stringify(action)},${JSON.stringify(payload)})`));
  assert.match(text(), /Authorize encrypted credential storage in Settings/);
  clickCall('showProviderForm', args => args[0] === 'endpoint');
  byID('provider-name').value = 'Blocked API'; byID('provider-endpoint').value = 'https://api.example.test';
  const blockedKey = byID('provider-key'); blockedKey.value = 'synthetic-blocked-key';
  noAction(() => run('submitEndpoint()')); assert.equal(blockedKey.value, '');
  receive(vaultState, vaultConnection(status, { ...online, agrippa: { status: 'signed_out' } })); settings('connection');
  {
    byID('agrippa-username').value = 'synthetic-user';
    const field = byID('agrippa-password'); field.value = 'synthetic-password-only';
    noAction(() => run('submitAgrippa()')); assert.equal(field.value, '');
  }
  receive(vaultState, vaultConnection(status)); chat();
  byID('prompt').value = 'Local work needs no saved key'; clickCall('sendMain');
  lastAction('message.send', { text: 'Local work needs no saved key', sessionID: 'first' });
  receive({ ...vaultState, sessions: [{ ...first, messages: [{ id: `vault-user-${status}`, role: 'user', text: 'Local work needs no saved key' }] }, other] }, vaultConnection(status));
  assert.equal(byID('prompt').value, '');
  receive(vaultState, vaultConnection(status));
  run("send('task.start',{title:'Local task',sessionID:'first'})");
  lastAction('task.start', { title: 'Local task', sessionID: 'first' });
  run("send('provider.refresh',{id:'vault-local'})"); lastAction('provider.refresh', { id: 'vault-local' });
  run("send('codex.version.refresh',{})"); lastAction('codex.version.refresh', {});
  window.guardian.actionError({ action: 'codex.version.refresh', message: 'Synthetic lookup complete' });
  run("send('provider.create',{kind:'api',title:'Keyless local',endpoint:'http://127.0.0.1:1234/v1',apiKey:''})");
  lastAction('provider.create', { kind: 'api', title: 'Keyless local', endpoint: 'http://127.0.0.1:1234/v1', apiKey: '' });
  settlePendingError('provider.create');
}
assert.equal(run('JSON.stringify(state)'), vaultSavedState);
console.log('PASS known-vault credential gating without blanket blocking keyless local work, local refresh or public version lookup');

receive(vaultState, vaultConnection('ready')); settings('providers');
clickCall('showProviderCredentials', args => args[0] === 'vault-api');
const updateKey = byID('provider-credential-key'); updateKey.value = 'synthetic-new-api-key';
receive(vaultState, vaultConnection('ready'));
assert.equal(byID('provider-credential-key'), updateKey);
assert.equal(run("Array.from(draftNodes.values()).some(node => node.type === 'password')"), false);
assert.doesNotMatch(root.innerHTML + run('JSON.stringify(state)') + run('JSON.stringify(providerForm)'), /synthetic-new-api-key/);
document.emit('submit', { target: byID('provider-credentials-form') });
lastAction('provider.credentials', { id: 'vault-api', apiKey: 'synthetic-new-api-key' });
assert.equal(updateKey.value, ''); assert.equal(byID('provider-credential-key'), null);
assert.equal(run('JSON.stringify(state)'), vaultSavedState);
clickCall('showProviderCredentials', args => args[0] === 'vault-api');
const cancelledKey = byID('provider-credential-key'); cancelledKey.value = 'synthetic-cancelled-key';
clickCall('showProviderForm', args => args[0] === null); assert.equal(cancelledKey.value, '');
clickCall('showProviderCredentials', args => args[0] === 'vault-api');
const exitKey = byID('provider-credential-key'); exitKey.value = 'synthetic-exit-key'; chat(); assert.equal(exitKey.value, '');
settings('providers'); clickAction('provider.connect', payload => payload.id === 'vault-codex');
lastAction('provider.connect', { id: 'vault-codex' }); settlePendingError('provider.connect');
run("send('provider.credentials',{id:'vault-api',apiKey:'synthetic-only',password:'drop-this',extra:'drop-this'})");
lastAction('provider.credentials', { id: 'vault-api', apiKey: 'synthetic-only' });
receive(vaultState, local); settings('connection');
assert.equal(vaultButton(), null); assert.equal(run('credentialVaultReason()'), '', 'missing native status retains prior fixture behavior');
assert.equal(run('JSON.stringify(state)'), vaultSavedState);
console.log('PASS same-provider API key update payload, secret DOM-only lifetime/clear, subscription connect and preserved catalog/both hierarchies');

// The optional Browser fixture keeps its base scene intact and simulates two
// independent diagnostic completions without altering saved routing or catalogs.
vm.runInContext(fs.readFileSync(path.join(uiDirectory, 'tests/ui/fixture.js'), 'utf8'), context, { filename: 'tests/ui/fixture.js' });
const fixture = window.GuardianFixture;
const flushFixtureTimers = () => {
  const callbacks = [...timers.values()]; timers.clear(); callbacks.forEach(callback => callback());
  return callbacks.length;
};
assert.equal(fixture.seed('online').state.providers.length, 2, 'existing fixture baseState remains unchanged');
for (const scene of ['modelComparison', 'modelComparisonPartialFailure']) {
  chat();
  const seeded = fixture.seed(scene, { view: 'settings', tab: 'models' });
  const before = structuredClone(seeded.state);
  assert.equal(flushFixtureTimers(), 2, 'opt-in Codex scene resolves the automatic official version lookup');
  fixture.clearActions(); timers.clear();
  editComparisonVersion('fixture-codex', '1.2.3');
  comparisonButton('fixture-codex').click();
  assert.deepEqual(JSON.parse(JSON.stringify(fixture.actions())), [{ action: 'provider.compareModels', payload: { id: 'fixture-codex', version: '1.2.3' } }]);
  assert.equal(fixture.snapshot().connection.modelComparison['fixture-codex'].status, 'pending');
  const completions = [...timers.values()]; timers.clear();
  assert.equal(completions.length, 3);
  completions[0](); // native pending publication
  assert.equal(comparisonButton('fixture-codex').disabled, true);
  const count = fixture.actions().length; comparisonButton('fixture-codex').click(); assert.equal(fixture.actions().length, count);
  completions[1](); // baseline arrives independently
  const partial = fixture.snapshot().connection.modelComparison['fixture-codex'];
  assert.equal(partial.baseline.status, 'success'); assert.equal(partial.candidate.status, 'pending');
  assert.equal(partial.status, 'pending'); assert.doesNotMatch(text(), /Response set differences/);
  completions[2]();
  const completed = fixture.snapshot();
  const result = completed.connection.modelComparison['fixture-codex'];
  assert.equal(result.baseline.version, '0.0.0'); assert.equal(result.candidate.version, '1.2.3');
  assert.equal(result.candidate.status, scene === 'modelComparison' ? 'success' : 'error');
  assert.equal(result.status, scene === 'modelComparison' ? 'success' : 'error');
  assert.equal(comparisonField('fixture-codex').value, '1.2.3');
  if (scene === 'modelComparison') assert.match(text(), /Response set differences/);
  else { assert.doesNotMatch(text(), /Response set differences/); assert.match(text(), /availability is unknown/); }
  assert.deepEqual(JSON.parse(JSON.stringify(completed.state)), before, 'synthetic diagnostic must not modify any saved state');
}
console.log('PASS seeded Codex-only fixture scenes, independent completions, partial failure and unchanged base state/catalog/both hierarchies');

// The opt-in release fixture models default refresh, release failure and global
// in-flight coalescing without touching general providers or using the network.
chat(); run("discardDrafts('model-comparison-version:')"); fixture.clearActions(); timers.clear();
const versionSeed = fixture.seed('codexVersion', { view: 'settings', tab: 'models' });
assert.equal(versionSeed.state.providers.length, 3);
assert.deepEqual(JSON.parse(JSON.stringify(fixture.actions())), [{ action: 'codex.version.refresh', payload: {} }]);
assert.equal(versionSeed.connection.codexVersion.status, 'pending');
const fixtureAutoField = comparisonField('fixture-codex');
assert.equal(fixtureAutoField.value, ''); assert.equal(versionButton().disabled, true);
const secondFixtureCodex = { ...versionSeed.state.providers.at(-1), id: 'fixture-codex-2' };
fixture.push({ state: { providers: [...versionSeed.state.providers, secondFixtureCodex] } });
editComparisonVersion(secondFixtureCodex.id, '6.7.8');
assert.equal(flushFixtureTimers(), 2); assert.equal(comparisonField('fixture-codex'), fixtureAutoField);
assert.equal(fixtureAutoField.value, '2.3.4'); assert.equal(comparisonField(secondFixtureCodex.id).value, '6.7.8');
assert.equal(fixture.snapshot().connection.codexVersion.status, 'success');
fixture.push({ state: {
  modelHierarchy: ['fixture-codex/synthetic-saved-model'],
  preferences: { ...versionSeed.state.preferences, approvalReviewerHierarchy: ['fixture-codex-2/synthetic-saved-model'] },
} });
const fixtureRoutes = fixture.snapshot().state;
const sameFixtureRoutes = () => {
  const current = fixture.snapshot().state;
  assert.deepEqual(current.modelHierarchy, fixtureRoutes.modelHierarchy);
  assert.deepEqual(current.preferences.approvalReviewerHierarchy, fixtureRoutes.preferences.approvalReviewerHierarchy);
};
// Even a cached success must be freshly resolved for ordinary model refresh.
fixture.setCodexVersionResponse({ status: 'success', version: '2.3.5' }); fixture.clearActions();
clickAction('models.refresh');
assert.deepEqual(JSON.parse(JSON.stringify(fixture.actions())), [{ action: 'models.refresh', payload: {} }]);
assert.equal(fixture.snapshot().connection.codexVersion.status, 'pending');
assert.equal(timers.size, 3, 'one shared release lookup for all Codex providers');
const [defaultPendingTimerID, publishDefaultPending] = timers.entries().next().value;
timers.delete(defaultPendingTimerID); publishDefaultPending();
assert.equal(fixtureAutoField.value, '2.3.4', 'previous diagnostic value may be retained, not relabelled latest');
assert.doesNotMatch(text(), /Latest stable: 2.3.4/);
assert.match(text(), /retained diagnostic value is not a newly verified latest version/);
assert.equal(versionButton().disabled, true);
const beforeDefaultCompletion = fixture.snapshot().state.providers;
assert.ok(beforeDefaultCompletion.every(item => !item.models.includes('synthetic-refreshed-model')));
const countBeforeBlockedVersion = fixture.actions().length; versionButton().click();
assert.equal(fixture.actions().length, countBeforeBlockedVersion);
assert.equal(flushFixtureTimers(), 2, 'complete the shared lookup after native pending publication');
assert.equal(fixtureAutoField.value, '2.3.5'); assert.equal(comparisonField(secondFixtureCodex.id).value, '6.7.8');
assert.ok(fixture.snapshot().state.providers.every(item => item.models.includes('synthetic-refreshed-model')));
sameFixtureRoutes();
// Lookup failure preserves each Codex catalog and both routes. Other adapters
// still refresh normally, and no fallback version or automatic retry is sent.
fixture.setCodexVersionResponse({ status: 'error' }); fixture.clearActions();
const beforeFailedRefresh = fixture.snapshot().state;
clickAction('models.refresh'); assert.equal(flushFixtureTimers(), 3);
const failedRefresh = fixture.snapshot();
assert.equal(failedRefresh.connection.codexVersion.status, 'error');
assert.equal(Object.hasOwn(failedRefresh.connection.codexVersion, 'version'), false);
for (const item of beforeFailedRefresh.providers.filter(item => item.adapter === 'openai_codex')) {
  assert.deepEqual(failedRefresh.state.providers.find(provider => provider.id === item.id), item);
  assert.equal(failedRefresh.connection.modelRefresh[item.id].status, 'error');
}
assert.ok(failedRefresh.state.providers.filter(item => item.adapter !== 'openai_codex').every(item => failedRefresh.connection.modelRefresh[item.id].status === 'success'));
sameFixtureRoutes(); assert.equal(fixtureAutoField.value, '2.3.5');
assert.doesNotMatch(text(), /Latest stable: 2.3.5/);
assert.match(text(), /Saved models were kept/);
assert.equal(fixture.actions().length, 1); assert.equal(timers.size, 0);
const countBeforeErrorPush = fixture.actions().length; fixture.push({}); run('render()');
assert.equal(fixture.actions().length, countBeforeErrorPush);
settings('providers');
const beforeProviderFailure = fixture.snapshot().state;
fixture.clearActions(); clickAction('provider.refresh', payload => payload.id === 'fixture-codex');
assert.equal(flushFixtureTimers(), 3);
assert.deepEqual(fixture.snapshot().state, beforeProviderFailure, 'failed provider refresh preserves the entire saved state');
assert.equal(fixture.snapshot().connection.modelRefresh['fixture-codex'].status, 'error');
assert.deepEqual(JSON.parse(JSON.stringify(fixture.actions())), [{ action: 'provider.refresh', payload: { id: 'fixture-codex' } }]);
settings('models'); sameFixtureRoutes(); assert.equal(fixtureAutoField.value, '2.3.5');
// Retry affects the version only; provider.refresh then obtains a new version
// regardless of the manual diagnostic override or prior release success.
fixture.setCodexVersionResponse({ status: 'success', version: '2.3.6' });
const beforeVersionOnly = fixture.snapshot().state;
clickAction('codex.version.refresh'); assert.equal(flushFixtureTimers(), 2);
assert.deepEqual(fixture.snapshot().state, beforeVersionOnly);
assert.equal(fixtureAutoField.value, '2.3.6');
editComparisonVersion('fixture-codex', '');
fixture.setCodexVersionResponse({ status: 'success', version: '2.3.7' }); fixture.clearActions();
settings('providers'); clickAction('provider.refresh', payload => payload.id === 'fixture-codex');
assert.deepEqual(JSON.parse(JSON.stringify(fixture.actions())), [{ action: 'provider.refresh', payload: { id: 'fixture-codex' } }]);
assert.equal(fixture.snapshot().connection.codexVersion.status, 'pending'); assert.equal(flushFixtureTimers(), 3);
settings('models'); assert.equal(comparisonField('fixture-codex'), fixtureAutoField); assert.equal(fixtureAutoField.value, '');
assert.equal(fixture.snapshot().connection.codexVersion.version, '2.3.7'); sameFixtureRoutes();
// A panel update and a catalog refresh issued before native pending publication
// share the same fixture lookup instead of completing duplicate release work.
fixture.clearActions(); clickAction('codex.version.refresh'); clickAction('models.refresh');
assert.equal(flushFixtureTimers(), 3, 'panel and catalog requests coalesce globally');
assert.deepEqual(JSON.parse(JSON.stringify(fixture.actions())), [{ action: 'codex.version.refresh', payload: {} }, { action: 'models.refresh', payload: {} }]);
sameFixtureRoutes();
chat(); fixture.seed('codexVersionError', { view: 'settings', tab: 'models' });
assert.equal(flushFixtureTimers(), 2); assert.equal(fixture.snapshot().connection.codexVersion.status, 'error');
assert.equal(versionButton().disabled, false);
assert.equal(fixture.seed('online').state.providers.length, 2, 'version scenes must not mutate the base providers');
console.log('PASS opt-in release fixture, fresh default resolution, global coalescing, error preservation, retry and version-independent normal refresh routes');
fixture.clearActions(); timers.clear();
const vaultSeed = fixture.seed('credentialVaultFirstUse', { view: 'settings', tab: 'connection' });
assert.equal(fixture.actions().length, 0); assert.equal(vaultSeed.connection.credentialVault.status, 'uninitialized');
clickCall('authorizeCredentialVault');
assert.deepEqual(JSON.parse(JSON.stringify(fixture.actions())), [{ action: 'credentialVault.authorize', payload: {} }]);
fixture.push({}); assert.equal(vaultButton().disabled, true);
assert.equal(flushFixtureTimers(), 1);
assert.equal(fixture.snapshot().connection.credentialVault.status, 'ready'); assert.equal(vaultButton(), null);
assert.deepEqual(fixture.snapshot().state, vaultSeed.state);
fixture.clearActions(); settings('providers');
clickCall('showProviderCredentials', args => args[0] === 'fixture-api');
const fixtureSecret = byID('provider-credential-key'); fixtureSecret.value = 'synthetic-fixture-api-key';
document.emit('submit', { target: byID('provider-credentials-form') });
assert.equal(fixtureSecret.value, ''); assert.equal(flushFixtureTimers(), 1);
assert.deepEqual(JSON.parse(JSON.stringify(fixture.actions())), [{ action: 'provider.credentials', payload: { id: 'fixture-api', apiKey: '[redacted]' } }]);
assert.deepEqual(fixture.snapshot().state, vaultSeed.state, 'credential replacement preserves entire provider catalog and both hierarchies');
assert.doesNotMatch(JSON.stringify(fixture.snapshot()) + JSON.stringify(fixture.actions()), /synthetic-fixture-api-key/);
fixture.clearActions(); fixture.seed('credentialVaultDenied', { view: 'settings', tab: 'providers' });
for (let retry = 0; retry < 2; retry++) {
  clickCall('authorizeCredentialVault'); assert.equal(vaultButton().disabled, true);
  assert.equal(flushFixtureTimers(), 1); assert.equal(vaultButton().disabled, false);
  assert.equal(fixture.snapshot().connection.credentialVault.status, 'error');
}
fixture.setVaultAuthorizationResponse({ status: 'ready', message: 'Synthetic authorized retry' });
clickCall('authorizeCredentialVault'); assert.equal(flushFixtureTimers(), 1); assert.equal(vaultButton(), null);
fixture.clearActions(); fixture.seed('credentialVaultReady', { view: 'settings', tab: 'connection' });
assert.equal(vaultButton(), null); assert.equal(fixture.actions().length, 0);
assert.equal(Object.hasOwn(fixture.seed('online').connection, 'credentialVault'), false, 'base fixture status remains unchanged');
console.log('PASS opt-in synthetic vault scenes, explicit/no automatic auth, repeated denied retry, redacted key update and unchanged catalogs/routes');
// Production Hatch: immutable explicit target, no auto-send, independent draft,
// conversation-specific approval placement and explicit saved-summary confirmation.
window.webkit = { messageHandlers: { guardian: { postMessage: value => actions.push(JSON.parse(JSON.stringify(value))) } } };
timers.clear();
receive(); chat();
clickAction('conversation.workspace'); lastAction('conversation.workspace', { sessionID: 'first' });
const canonicalReply = { id: 'canonical-reply', role: 'assistant', text: 'A committed reply', completion: 'complete', canonicalAnchor: { conversationID: 'first', operationID: 'original-op', anchorID: 'opaque-anchor' } };
const canonicalParent = { ...first, transcriptRevision: 'opaque-revision', canonicalBinding: { storedSessionID: 'stored-first' }, messages: [canonicalReply] };
const canonicalState = { ...base, sessions: [canonicalParent, other], conversationIntents: [], hatchReceipts: [] };
receive(canonicalState); chat();
byID('prompt').value = 'Keep parent draft';
clickCall('chooseContinuation');
assert.ok($('[role="dialog"]')); assert.match(text(), /Where do you want to continue/);
noAction(() => clickCall('continueHere'));
assert.equal(byID('prompt').value, 'Keep parent draft');
clickCall('chooseContinuation'); clickCall('continueHatched');
const hatchPayload = actions.at(-1).payload;
assert.equal(actions.at(-1).action, 'conversation.hatch');
assert.equal(hatchPayload.parentSessionID, 'first'); assert.equal(hatchPayload.parentMessageID, canonicalReply.id);
assert.equal(hatchPayload.expectedRevision, 'opaque-revision'); assert.ok(hatchPayload.operationID);
assert.equal(run('state.selectedSessionID'), 'first'); assert.equal(byID('prompt').value, 'Keep parent draft');
const child = { ...other, id: 'canonical-child', title: 'Hatched child', canonicalBinding: {}, messages: [], fork: { parentSessionID: 'first', parentMessageID: canonicalReply.id, parentRevision: 'opaque-revision', inheritedMessages: [canonicalReply] } };
const childState = { ...canonicalState, sessions: [canonicalParent, child], selectedSessionID: child.id, openSessionIDs: ['first', child.id], hatchReceipts: [{ request: hatchPayload, childSessionID: child.id, state: 'created' }] };
const beforeChild = actions.length;
receive(childState);
assert.equal(actions.length, beforeChild, 'confirmed Hatch must not auto-submit');
assert.equal($('[role="dialog"]'), null); assert.equal(byID('prompt').value, '');
assert.match(text(), /Inherited context/); assert.match(text(), /Workspace files are shared/);
assert.equal(document.querySelectorAll('[data-call="chooseContinuation"]').length, 0, 'inherited display prefix must not gain child runtime anchors');
byID('prompt').value = 'Independent child draft';
clickAction('session.select', payload => payload.id === 'first');
receive({ ...childState, selectedSessionID: 'first' });
assert.equal(byID('prompt').value, 'Keep parent draft');
receive(childState); assert.equal(byID('prompt').value, 'Independent child draft');
const summary = { id: 'summary-op', kind: 'submit', conversationID: child.id, purpose: 'summary', status: 'complete', text: 'Saved <summary> content' };
const summaryState = { ...childState, conversationIntents: [summary] };
receive(summaryState); clickCall('previewSummary');
assert.match(text(), /Saved <summary> content/); assert.equal($('summary-script'), null);
assert.match(text(), /No automatic merge/);
assert.match($('[role="dialog"]').textContent,/Hatched child/);
assert.match($('[role="dialog"]').textContent,/Keep me/);
assert.match($('[role="dialog"]').textContent,/Saved summary only/);
clickCall('confirmSummaryReturn');
assert.equal(actions.at(-1).action, 'conversation.summary.attach');
assert.equal(actions.at(-1).payload.summaryOperationID, summary.id); assert.equal(actions.at(-1).payload.sessionID, child.id);
assert.equal(Object.hasOwn(actions.at(-1).payload, 'text'), false);
run('closeDialog()');
const ownApproval = { id: 'child-approval', gatewaySessionID: child.id, command: 'child-only command', reason: 'test' };
const foreignApproval = { id: 'parent-approval', gatewaySessionID: 'first', command: 'parent-only command', reason: 'test' };
receive({ ...childState, pendingApprovals: [ownApproval, foreignApproval] });
assert.ok(text().includes('child-only command')); assert.ok(!text().includes('parent-only command'));
const unknown = { id: 'uncertain-op', kind: 'submit', conversationID: child.id, status: 'unknown' };
receive({ ...childState, conversationIntents: [unknown] });
clickAction('conversation.reconcile'); lastAction('conversation.reconcile', { operationID: unknown.id });
clickAction('conversation.cancel'); lastAction('conversation.cancel', { sessionID: child.id, operationID: unknown.id });
noAction(() => clickCall('sendMain'));
assert.equal(byID('prompt').value, 'Independent child draft');
receive({ ...childState, conversationIntents: [{ ...unknown, status: 'failed' }] });
assert.match(text(), /This step didn’t finish/); assert.match(text(), /Check any changes/);
receive(summaryState);
clickCall('previewSummary');
receive({ ...summaryState, sessions:[{...canonicalParent,transcriptRevision:'newer'},child] });
assert.match($('[role="dialog"]').textContent, /parent changed/);
noAction(() => clickCall('confirmSummaryReturn'));
run('closeDialog()');
const activeTurn = { ...unknown, id:'active', purpose:'normal', status:'running' };
const busyQueue = {...childState, conversationIntents:[activeTurn],modelHierarchy:['synthetic/local-model']};
receive(busyQueue);
assert.match(text(), /Working on your reply/);
assert.match(text(), /Check status/);
assert.doesNotMatch(text(), /before sending again/);
assert.match(text(), /Cancel this turn/);
const queuedField=byID('prompt');
queuedField.value='Unsent <draft> first';
document.emit('keydown',{target:queuedField,key:'Enter'});
assert.equal(actions.at(-1).action,'message.queue');
const queuedPayload=actions.at(-1).payload;
assert.equal(queuedPayload.after,'active');
assert.equal(queuedPayload.sessionID,child.id);
assert.ok(queuedPayload.itemID);
receive(busyQueue);
assert.equal(queuedField.value,'Unsent <draft> first');
noAction(() => clickCall('sendMain'));
const scheduled={...child,followUps:{after:'active',items:[{id:queuedPayload.itemID,text:queuedPayload.text}]}};
receive({...busyQueue,sessions:[canonicalParent,scheduled]});
assert.equal(byID('prompt').value,'');
assert.match($('.prompt-queue').textContent,/Unsent <draft> first/);
assert.equal($('.prompt-queue draft'),null);
clickCall('editQueued');
lastAction('queue.pause',{sessionID:child.id,itemID:queuedPayload.itemID});
byID('editor-title').value='Changed question';
run('saveEditor()');
lastAction('queue.edit',{sessionID:child.id,itemID:queuedPayload.itemID,text:'Changed question'});
const heldQueue={...busyQueue,sessions:[canonicalParent,{...scheduled,followUps:{items:scheduled.followUps.items}}]};
receive(heldQueue);
noAction(() => clickAction('queue.resume'));
receive({...heldQueue,conversationIntents:[]});
clickAction('queue.resume');
lastAction('queue.resume',{sessionID:child.id,itemID:queuedPayload.itemID});
clickAction('queue.remove');
lastAction('queue.remove',{sessionID:child.id,itemID:queuedPayload.itemID});
console.log('PASS queued drafts, matching acknowledgement, pause before edit, manual resume and stale summary target');
console.log('PASS production Hatch choice, frozen target, independent drafts, no auto-send, summary confirmation, approvals and unresolved cancel/reconcile');
receive({ ...base, sessions: [{ ...first, messages: [{ role: 'assistant', text: 'Meaningful content: ✅ <3' }] }, other] });
chat();
assert.equal($('.message.assistant .message-role').textContent, 'Agrippa');
assert.equal(byID('prompt').getAttribute('placeholder'), 'Message Agrippa');
assert.ok(text().includes('Meaningful content: ✅ <3'), 'product styling must not strip semantic response content');
assert.ok(run('connectionStatus().detail').includes('assistant remains available locally'));
settings('connection');
assert.match(text(), /Agrippa device networking and cross-device sync stay off/);
console.log('PASS Agrippa assistant identity, distinct device transport and semantic symbols preserved');
console.log(`Agrippa UI behavioral tests passed (${actions.length} production UI payloads exercised against a synthetic bridge).`);
