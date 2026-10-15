const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../native/macos/GuardianUI.html'), 'utf8');
const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map(match => match[1]);
const root = { innerHTML: '' };
const actions = [];
const document = {
  getElementById: id => id === 'root' ? root : null,
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener() {},
  documentElement: { dataset: {}, style: {} },
};
const window = {
  addEventListener() {},
  webkit: { messageHandlers: { guardian: { postMessage: action => actions.push(action) } } },
};
function Element() {}
Element.prototype.scrollTo = function () {};
const context = vm.createContext({
  document, window, Element, navigator: {}, innerWidth: 720, innerHeight: 520,
  requestAnimationFrame() {}, setInterval() {}, setTimeout() {}, clearTimeout() {},
  confirm() { throw new Error('Conversation deletion must not depend on WebKit confirm()'); },
});
for (const script of scripts) vm.runInContext(script, context);

const first = { id: 'first', title: 'Keep me', pinned: false, archived: false, messages: [] };
const other = { id: 'other', title: 'Other', pinned: false, archived: false, messages: [] };
const state = {
  sessions: [first, other], selectedSessionID: first.id, openSessionIDs: [first.id, other.id],
  sideTasks: [], providers: [], modelHierarchy: [], preferences: {}, runtimeStatuses: {},
};
window.guardian.receive(state, {});
vm.runInContext("deleteSession('first')", context);
assert.match(root.innerHTML, /role="alertdialog"/);
assert.match(root.innerHTML, /Keep me/);
assert.equal(actions.length, 0);

vm.runInContext('cancelSessionDelete()', context);
assert.doesNotMatch(root.innerHTML, /role="alertdialog"/);
assert.equal(actions.length, 0);

vm.runInContext("deleteSession('first');confirmSessionDelete()", context);
assert.equal(actions.length, 1);
assert.equal(actions[0].action, 'session.delete');
assert.equal(actions[0].payload.id, first.id);
window.guardian.receive({ ...state, sessions: [other], selectedSessionID: other.id, openSessionIDs: [other.id] }, {});
assert.match(root.innerHTML, /Conversation deleted/);
console.log('Guardian UI conversation deletion passed');
