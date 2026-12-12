'use strict';
// Expected user-facing behavior at the real production-script/native boundary.
// No accounts, network, installed application or copied UI implementation.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createDOM } = require('./dom.cjs');

function application() {
  const { document, Element } = createDOM();
  const actions = [], clipboard = [];
  const window = {
    webkit: { messageHandlers: { guardian: { postMessage: value => actions.push(structuredClone(value)) } } },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  };
  const context = vm.createContext({
    crypto: require('node:crypto').webcrypto,
    document, window, Element, URL, navigator: { clipboard: { writeText: async value => { clipboard.push(value); } } },
    location: { href: 'file:///synthetic/GuardianUI.html' }, innerWidth: 1280, innerHeight: 850,
    requestAnimationFrame: callback => callback(), setInterval() {}, setTimeout() { return 1; }, clearTimeout() {},
  });
  const directory = path.resolve(__dirname, '../..');
  const shell = fs.readFileSync(path.join(directory, 'GuardianUI.html'), 'utf8');
  // Load, don't inspect/assert the source: same ordered scripts as production.
  for (const [, attributes] of shell.matchAll(/<script\b([^>]*)>[\s\S]*?<\/script>/g)) {
    const file = path.resolve(directory, attributes.match(/\bsrc="([^"]+)"/)[1]);
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
  }
  const click = name => {
    const control = document.querySelectorAll('[data-call]').find(node => node.dataset.call === name);
    assert.ok(control, 'UI control must exist: ' + name);
    control.click();
  };
  const receive = (sessions, modelHierarchy = [], extra = {}, connection = {}) => window.guardian.receive({
    sessions, selectedSessionID: sessions[0].id, openSessionIDs: [sessions[0].id],
    sideTasks: [], providers: [], modelHierarchy, preferences: {}, pendingApprovals: [],
    runtimeStatuses: {}, conversationIntents: [], hatchReceipts: [], ...extra,
  }, { mode: 'localOnly', runtimeOwner: 'local', transition: { pending: false, busyReason: null }, ...connection });
  return { document, window, actions, click, receive, clipboard };
}

test('only native admission clears its matching draft; rejection, edits and unknown outcomes are safe', () => {
  const app = application(), route = ['synthetic/local-model'];
  const session = { id: 'first-use', title: 'New conversation', messages: [], archived: false };
  const field = () => app.document.getElementById('prompt');
  const draft = '请先列项目风险，不修改文件；发送失败也应保留这段草稿。';
  app.receive([session]); field().value = draft;
  app.click('sendMain');
  assert.equal(app.actions.length, 0, 'first use must guide model selection, not drop text');
  assert.equal(field().value, draft);
  assert.equal(app.document.querySelector('.send').disabled, true);

  app.receive([session], route); app.click('sendMain');
  assert.equal(app.actions.length, 1); assert.equal(field().value, draft, 'postMessage is not acceptance');
  app.receive([session], route, { activities: [{ summary: 'Unrelated update' }] });
  app.click('sendMain');
  assert.equal(app.actions.length, 1, 'no duplicate handoff while admission is unknown');
  app.window.guardian.actionError({ action: 'message.send', message: 'Synthetic pre-admission rejection' });
  assert.equal(field().value, draft);
  app.click('sendMain'); assert.equal(app.actions.length, 2, 'known rejection permits an explicit retry');
  const saved = { ...session, messages: [{ id: 'saved-1', role: 'user', text: draft }] };
  const unknown = { id: 'original-operation', conversationID: session.id, kind: 'submit', status: 'unknown' };
  app.receive([saved], route, { conversationIntents: [unknown] });
  assert.equal(field().value, '', 'the new saved user row acknowledges this draft');
  field().value = 'Keep my next draft';
  app.window.guardian.actionError({ action: 'message.send', message: 'Late error must not restore accepted text' });
  app.click('sendMain'); assert.equal(app.actions.length, 2, 'a known UI error must not release the runtime unknown fence');
  assert.equal(field().value, 'Keep my next draft');

  app.receive([saved], route); field().value = draft; app.click('sendMain');
  app.receive([saved], route); app.click('sendMain');
  assert.equal(app.actions.length, 3, 'old identical history is not an acknowledgement');
  const other = { id: 'other', title: 'Other conversation', messages: [], archived: false };
  app.receive([saved, other], route, { selectedSessionID: other.id }); field().value = 'Other private draft';
  const savedTwice = { ...saved, messages: [...saved.messages, { id: 'saved-2', role: 'user', text: draft }] };
  app.receive([savedTwice, other], route, { selectedSessionID: other.id });
  assert.equal(field().value, 'Other private draft', 'an ACK must not clear the selected conversation by accident');
  app.receive([savedTwice, other], route); assert.equal(field().value, '', 'the hidden original composer was cleared instead');

  field().value = 'Third request'; app.click('sendMain'); field().value = 'New unsent edit';
  const savedThree = { ...savedTwice, messages: [...savedTwice.messages, { id: 'saved-3', role: 'user', text: 'Third request' }] };
  app.receive([savedThree], route); assert.equal(field().value, 'New unsent edit', 'late ACK must not erase newer typing');
  const post = app.window.webkit.messageHandlers.guardian.postMessage;
  app.window.webkit.messageHandlers.guardian.postMessage = () => { throw new Error('Synthetic bridge failure'); };
  app.click('sendMain'); assert.equal(field().value, 'New unsent edit');
  assert.equal(app.document.querySelector('.send').disabled, false, 'a failed handoff has not been dispatched');
  app.window.webkit.messageHandlers.guardian.postMessage = post;
  app.click('sendMain');
  app.receive([savedThree], route, {}, { runtimeOwner: 'another-profile' });
  assert.equal(field().value, '', 'pending draft text must not cross profile owners');
  assert.equal(app.document.querySelector('.send').disabled, false, 'old owner handoff must not block new profile');
});

test('Continue here focuses the confirmed parent composer, preserving drafts without sending or forking', () => {
  const app = application(), route = ['synthetic/local-model'];
  const parent = {
    id: 'parent', title: 'Existing conversation', archived: false, transcriptRevision: 'revision-1',
    canonicalBinding: { storedSessionID: 'synthetic-stored' },
    messages: [{ id: 'completed', role: 'assistant', text: 'Completed reply', completion: 'complete',
      canonicalAnchor: { conversationID: 'parent', anchorID: 'synthetic-anchor', operationID: 'synthetic-operation' } }],
  };
  app.receive([parent], route);
  const draft = '继续原方案，但暂不发送。';
  app.document.getElementById('prompt').value = draft;
  const anchor = app.document.querySelectorAll('[data-call]').find(node => node.dataset.call === 'chooseContinuation');
  anchor.focus(); anchor.click(); app.click('continueHere');
  assert.equal(app.document.getElementById('prompt').value, draft);
  assert.equal(app.actions.length, 0);
  assert.equal(app.document.activeElement.id, 'prompt');

  // Selection can change while the choice is open; don't focus a foreign composer
  // merely because a session.select request was posted, before native confirms it.
  app.click('chooseContinuation');
  const other = { id: 'other', title: 'Other conversation', archived: false, messages: [] };
  app.receive([parent, other], route, { selectedSessionID: other.id });
  app.click('continueHere');
  assert.equal(app.document.activeElement.id === 'prompt', false);
  assert.deepEqual(app.actions, [{ action: 'session.select', payload: { id: parent.id } }]);
  app.receive([parent, other], route);
  assert.equal(app.document.activeElement.id, 'prompt');
  assert.equal(app.document.getElementById('prompt').value, draft);
});

test('message search reveals the correct transcript after selection and never searches hidden context', () => {
  const app = application(), { document, actions, receive } = app;
  const sessions = [{ id: 'one', title: 'One', messages: [] },
    { id: 'two', title: 'Two', messages: [{ id: 'target', role: 'assistant', text: 'Find <needle> here.' }] }];
  const extra = { sideTasks: [{ id: 'branch', title: 'Branch', sessionID: 'one', state: 'completed',
    transcript: [{ role: 'system', text: 'secret needle' }, { id: 'answer', role: 'assistant', text: 'needle' }] }] };
  receive(sessions, [], extra);
  const search = document.getElementById('session-search');
  search.value = 'NEEDLE';
  document.emit('input', { target: search });
  assert.equal(document.querySelectorAll('.hit').length, 2);
  assert.equal(document.querySelector('needle'), null);
  document.querySelector('.hit').click();
  assert.deepEqual(actions.at(-1), { action: 'session.select', payload: { id: 'two' } });
  assert.equal(document.querySelector('.match'), null);
  receive(sessions, [], { ...extra, selectedSessionID: 'two' });
  assert.equal(document.querySelector('.match').dataset.messageId, 'target');
  assert.equal(document.querySelector('.match').wasScrolledIntoView, true);
  document.querySelectorAll('.hit')[1].click();
  receive(sessions, [], { ...extra, selectedSideTaskID: 'branch' });
  assert.equal(document.querySelector('.match').dataset.messageId, 'answer');
  receive(sessions, [], {}, { runtimeOwner: 'another' });
  assert.equal(document.getElementById('session-search').value, '');
  assert.equal(document.querySelector('.hit'), null);
});

test('localized UI preserves raw Markdown and code and exports only by session ID', async () => {
  const { document, actions, receive, click, clipboard } = application();
  const text = '**Settings**\n\n```js\nif (a < b) a++;\n```';
  const session = { id: 'chat', title: 'My title', messages: [{ id: 'reply', role: 'assistant', text }] };
  const prefs = { preferences: { language: 'Chinese' } };
  receive([session], [], prefs);
  assert.equal(document.documentElement.lang, 'zh-CN');
  assert.equal(document.getElementById('prompt').placeholder, '给 Agrippa 发消息');
  assert.equal(document.querySelector('.message strong').textContent, 'Settings');
  click('copyCode'); await Promise.resolve();
  click('copyReply'); await Promise.resolve();
  assert.deepEqual(clipboard, ['if (a < b) a++;', text]);
  click('openSessionMenu');
  document.querySelector('[data-action="session.export"]').click();
  assert.deepEqual(actions, [{ action: 'session.export', payload: { id: 'chat' } }]);
  receive([session], [], { preferences: { language: 'English' } });
  assert.equal(document.getElementById('prompt').placeholder, 'Message Agrippa');
});

test('model picker searches providers and models and waits for native mode confirmation', () => {
  const { document, actions, receive, click } = application();
  const sessions = [{ id: 'one', title: 'One', messages: [] }];
  const providers = [{ id: 'p', title: 'Alpha', models: ['one', 'two/x'] }, { id: 'q', title: 'Beta', models: ['three'], paused: true }];
  const hierarchy = ['p/one', 'p/two/x'];
  receive(sessions, hierarchy, { providers });
  click('toggleHierarchyPreview');
  document.querySelector('[data-action="model.select"]').click();
  assert.deepEqual(actions.at(-1), { action: 'model.select', payload: { single: true } });
  assert.ok(document.querySelector('[data-action="model.reorder"]'));
  const preferences = { singleModelMode: true, singleModel: 'p/one' };
  receive(sessions, hierarchy, { providers, preferences });
  const search = document.getElementById('model-search');
  search.value = 'beta'; document.emit('input', { target: search });
  assert.equal(document.querySelector('.catalog-results button').disabled, true);
  search.value = 'TWO/X'; document.emit('input', { target: search });
  document.querySelector('.catalog-results button').click();
  assert.deepEqual(actions.at(-1), { action: 'model.select', payload: { single: true, model: 'p/two/x' } });
  assert.equal(document.querySelector('.model-toggle span').textContent, 'one');
  receive(sessions, hierarchy, { providers, preferences: { ...preferences, singleModel: 'p/two/x' } });
  assert.equal(document.querySelector('.model-toggle span').textContent, 'two/x');
  receive(sessions, hierarchy, { providers, preferences: { ...preferences, singleModel: 'q/three' } });
  assert.ok(document.querySelector('.send').disabled, 'single model must not fall through to the saved hierarchy');
});

test('side task drafts survive refusal and only matching native updates acknowledge them', () => {
  const { document, receive, actions, click, window } = application();
  const sessions = [{ id: 'parent', title: 'Parent', messages: [] }], models = ['p/m'];
  receive(sessions, models);
  click('startTask');
  const title = document.getElementById('side-task-title');
  title.value = 'Investigate'; click('createSideTask'); click('createSideTask');
  assert.equal(actions.length, 1);
  window.guardian.actionError({ action: 'task.start', message: 'retry' });
  assert.equal(title.value, 'Investigate'); click('createSideTask');
  const task = { id: 't', sessionID: 'parent', state: 'completed', title: title.value, transcript: [] };
  const extra = { sideTasks: [task], selectedSideTaskID: 't' };
  receive(sessions, models, extra);
  assert.equal(title.value, '');
  const field = document.getElementById('taskprompt');
  field.value = 'Next'; click('sendTask'); receive(sessions, models, extra); click('sendTask');
  assert.equal(actions.length, 3); assert.equal(field.value, 'Next');
  window.guardian.actionError({ action: 'task.message', message: 'retry' });
  assert.equal(field.value, 'Next'); click('sendTask');
  task.transcript.push({ role: 'user', text: 'Next' });
  receive(sessions, models, extra); assert.equal(field.value, '');
});
