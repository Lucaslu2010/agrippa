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
    document, window, Element, URL, TextEncoder, navigator: { clipboard: { writeText: async value => { clipboard.push(value); } } },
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

test('repeated notices preserve controls and interrupted composition cannot freeze the next dialog', () => {
  const {document,window,receive,click} = application();
  const sessions = [{id:'notice',title:'Sample',messages:[]}];
  receive(sessions);
  const prompt = document.querySelector('#prompt');
  prompt.value = '保留草稿';
  prompt.focus();
  const original = document.querySelector('.new');
  const warn = () => window.guardian.actionError({action:'provider.test',message:'重复提醒'});
  warn();
  const dismiss = document.querySelector('[data-call="dismissNotice"]');
  warn();
  assert.ok(original === document.querySelector('.new'));
  receive(sessions);
  assert.ok(dismiss === document.querySelector('[data-call="dismissNotice"]'));
  document.emit('compositionstart',{target:prompt});
  receive(sessions);
  document.emit('focusout',{target:prompt});
  dismiss.click();
  assert.equal(document.querySelector('.noticebar'),null);
  assert.equal(document.querySelector('#prompt').value,'保留草稿');
  click('renameSession');
  assert.ok(document.querySelector('#editor-title'));
  click('closeDialog');
  assert.equal(document.querySelector('.app-shell').hasAttribute('inert'),false);
});

test('both hosts allow mode switching and retain profile recovery controls', () => {
  for (const nativeReason of [null, 'Reconcile saved conversation operations before changing profiles.']) {
    const {document,receive,click,actions} = application();
    const row = {id:'blocked',title:'Economics <draft>',messages:[]};
    const job = {id:'stalled',conversationID:row.id,kind:'submit',status:'unknown'};
    const show = status => receive([row],[],{conversationIntents:[{...job,status}]},
      {transition:{pending:false,busyReason:status === 'unknown' ? nativeReason : null}});
    show('unknown');
    const settings = document.querySelector('[data-call="openView"][data-args="[&quot;settings&quot;,&quot;connection&quot;]"]') ||
      document.querySelectorAll('[data-call="openView"]').find(node=>JSON.parse(node.dataset.args)[0]==='settings');
    assert.ok(settings); settings.click();
    const connectionTab = document.querySelectorAll('[data-call="openView"]').find(node=>JSON.parse(node.dataset.args)[1]==='connection');
    assert.ok(connectionTab); connectionTab.click();
    const recovery = document.querySelector('.connection-recovery');
    assert.ok(recovery);
    assert.match(recovery.textContent,/Economics <draft>.*Confirmation needed/s);
    assert.match(recovery.textContent,/does not mean work is still running/);
    assert.equal(document.querySelector('.mode-choice').disabled,false);
    recovery.querySelector('[data-action="conversation.reconcile"]').click();
    assert.deepEqual(actions.at(-1),{action:'conversation.reconcile',payload:{operationID:'stalled'}});
    recovery.querySelector('[data-action="conversation.cancel"]').click();
    assert.deepEqual(actions.at(-1),{action:'conversation.cancel',payload:{sessionID:'blocked',operationID:'stalled'}});
    click('confirmRuntimeRestart');
    assert.match(document.querySelector('[role="dialog"]').textContent,/interrupts all running conversations/);
    click('closeDialog');
    Object.assign(job,{kind:'hatch',parentID:row.id,conversationID:'missing',
      revisionRequest:{mode:'edit',text:'saved <draft>'}});
    show('unknown');
    const branch = document.querySelector('.connection-recovery');
    assert.match(branch.textContent,/No message will be sent/);
    assert.equal(branch.querySelector('pre').textContent,'saved <draft>');
    assert.equal(branch.querySelector('[data-action="conversation.cancel"]'),null);
    show('failed');
    assert.equal(document.querySelector('.connection-recovery'),null);
    assert.equal(document.querySelector('.mode-choice').disabled,false);
    show('unknown');
    document.querySelectorAll('.mode-choice')[1].click();
    assert.deepEqual(actions.at(-1),{action:'connection.setMode',payload:{mode:'connected'}});
  }
});

test('assistant display and inline math render while copy preserves original LaTeX', async () => {
  const {document,receive,click,clipboard} = application();
  const text = String.raw`\[\text{MSB} = \text{MPB} + \text{marginal external benefit}\]` + '\n\n' + String.raw`Inline $x_i^2 + \frac{1}{2}$`;
  receive([{id:'math',title:'Benefits',messages:[{id:'answer',role:'assistant',text}]}]);
  assert.equal(document.querySelectorAll('.message math').length,2);
  assert.equal(document.querySelector('.md-math-block mtext').textContent,'MSB');
  assert.ok(document.querySelector('.math-inline mfrac'));
  assert.equal(document.querySelector('.math-source'),null);
  click('copyReply'); await Promise.resolve();
  assert.deepEqual(clipboard,[text]);
});

test('hatched chats stay in collapsible parent groups and reveal the selected descendant', () => {
  const {document,receive,actions}=application();
  const root={id:'root',title:'Parent conversation',messages:[]};
  const child={id:'child',title:'Nested topic',messages:[],fork:{parentSessionID:'root',inheritedMessages:[]},canonicalBinding:{}};
  const grandchild={id:'grandchild',title:'Deeper topic',messages:[],canonicalParentID:'child',canonicalBinding:{}};
  const sessions=[grandchild,child,root];
  const show=(selectedSessionID='root')=>receive(sessions,[],{selectedSessionID,openSessionIDs:[selectedSessionID]});
  show();
  const row=id=>document.querySelector(`.sidebar [data-session-id="${id}"]`);
  assert.ok(row('root'));
  assert.ok(row('child')===null,'children should start collapsed, not appear as flat roots');
  document.querySelector('[data-call="toggleConversationChildren"]').click();
  assert.ok(row('child').closest('.session-children'));
  assert.equal(row('grandchild'),null);
  assert.equal(actions.length,0,'expanding must not select a chat or send native work');
  show('grandchild');
  assert.ok(row('grandchild').closest('.session-children').closest('[data-conversation-node="child"]'));
  document.querySelector('[data-conversation-node="root"] .session-branch-toggle').click();
  show('grandchild');
  assert.equal(row('child'),null,'stream updates must respect an explicit collapse');
  const search=document.getElementById('session-search');
  search.value='Deeper'; document.emit('input',{target:search});
  assert.ok(row('root') && row('child') && row('grandchild'),'search must reveal matching descendants with their ancestors');
  search.value=''; document.emit('input',{target:search});
  assert.equal(row('child'),null,'clearing search must restore the collapsed state');
});

test('nested ordering survives pinning, missing parents, archives and malformed parent cycles', () => {
  const {document,receive}=application();
  const sessions=[
    {id:'child',title:'Pinned child',pinned:true,messages:[],canonicalParentID:'root'},
    {id:'root',title:'Root',messages:[]},
    {id:'orphan',title:'Recovered child',messages:[],canonicalParentID:'not-on-device'},
    {id:'archived',title:'Archived parent',archived:true,messages:[]},
    {id:'survivor',title:'Visible child',messages:[],canonicalParentID:'archived'},
    {id:'a',title:'Cycle A',messages:[],canonicalParentID:'b'},
    {id:'b',title:'Cycle B',messages:[],canonicalParentID:'a'},
  ];
  receive(sessions,[],{selectedSessionID:'child'});
  const row=id=>document.querySelector(`.sidebar [data-session-id="${id}"]`);
  assert.ok(row('child').closest('[data-conversation-node="root"]'),'a pinned child belongs under its parent');
  for(const id of ['root','orphan','survivor','a','b']) assert.ok(row(id),'every accessible conversation remains reachable');
  assert.equal(document.querySelectorAll('.sidebar [data-session-id="child"]').length,1,'a child cannot appear in two sections');
});

const photo = { path: '/tmp/周末 照片.png', name: '周末 照片.png', size: 1536, thumbnail: 'data:image/png;base64,QUJD' };
const report = { path: '/tmp/<report>.pdf', name: '<report>.pdf', size: 6180 };
function paste(field, text, files = []) {
  const clipboardData = { getData: type => type === 'text/plain' ? text : '', files };
  return field.ownerDocument.emit('paste', { target: field, clipboardData }).defaultPrevented;
}
const resolved = () => new Promise(resolve => setImmediate(resolve));

function fileGesture(target, type = 'drop', files = [photo]) {
  const dataTransfer = { types: ['Files'], files, getData: () => '', dropEffect: 'none' };
  return target.ownerDocument.emit(type, { target, dataTransfer });
}

test('dropping on chat or input keeps existing text and sends exactly the reviewed files', async () => {
  const { document, receive, window, click, actions } = application();
  receive([savedTurn()], ['p/m'], { preferences: { language: 'Chinese' } });
  const field = document.getElementById('prompt');
  field.value = '请看这份'; field.setSelectionRange(1, 3);
  const requests = [];
  window.agrippaDesktop = {
    postMessage: window.webkit.messageHandlers.guardian.postMessage,
    pastedFiles: () => assert.fail('a drop must not read the clipboard'),
    droppedFiles: () => new Promise(resolve => requests.push(resolve)),
  };
  const message = document.querySelector('.thread .message');
  const over = fileGesture(message, 'dragover', []);
  assert.equal(over.defaultPrevented, true);
  assert.equal(over.dataTransfer.dropEffect, 'copy');
  assert.ok(document.querySelector('.chat[data-file-drop]'));
  assert.equal(fileGesture(message).defaultPrevented, true);
  assert.equal(document.querySelector('[data-file-drop]'), null);
  assert.equal(fileGesture(field, 'drop', [report]).defaultPrevented, true);
  assert.equal(requests.length, 2);
  requests[1]([report]); await resolved();
  click('sendMain');
  assert.equal(actions.length, 0);
  requests[0]([photo]); await resolved();
  assert.equal(field.value, '请看这份');
  assert.deepEqual([field.selectionStart,field.selectionEnd], [1,3]);
  assert.equal(document.activeElement, field);
  assert.equal(document.querySelectorAll('.composer-file').length, 2);
  click('sendMain');
  assert.equal(actions[0].payload.text, ['请看这份',photo.path,report.path].join('\n'));
  assert.deepEqual(actions[0].payload.attachments, [photo,report].map(({path,size})=>({path,size})));
});

test('file drags are scoped to the visible draft, including a side task or a message being edited', async () => {
  const { document, window, receive, click } = application();
  const row = savedTurn(), side = { id:'child', sessionID:row.id, state:'completed', title:'Review', transcript:[] };
  receive([row], ['p/m'], {sideTasks:[side],selectedSideTaskID:side.id});
  let drops = 0;
  window.webkit.messageHandlers.droppedFiles = { postMessage: async () => { drops++; return [report]; } };
  const area = document.querySelector('.sidebody');
  fileGesture(area,'dragenter');
  assert.ok(document.querySelector('.side[data-file-drop]'));
  document.emit('dragleave',{target:area,relatedTarget:null});
  assert.equal(document.querySelector('[data-file-drop]'),null);
  fileGesture(area);
  await resolved();
  assert.equal(document.querySelectorAll('.side .composer-file').length,1);
  assert.equal(document.querySelector('.chat .composer-file'),null);
  receive([row],['p/m']);
  click('editPast');
  fileGesture(document.querySelector('.chat'));
  fileGesture(document.getElementById('revision-prompt'));
  await resolved();
  assert.equal(document.querySelectorAll('.revision-dialog .composer-file').length,2);
  assert.equal(document.querySelector('.chat .composer-file'),null);
  click('closeDialog');
  const text = { types:['text/plain'], files:[], getData:()=>photo.path };
  assert.equal(document.emit('drop',{target:document.querySelector('.chat'),dataTransfer:text}).defaultPrevented,false);
  assert.equal(fileGesture(document.getElementById('session-search')).defaultPrevented,true);
  receive([{...row,textOnly:true}],['p/m']);
  assert.equal(fileGesture(document.querySelector('.thread'),'dragover').dataTransfer.dropEffect,'none');
  fileGesture(document.querySelector('.thread'));
  await resolved();
  assert.equal(drops,2);
});

test('failed file gestures explain the problem beside the draft and a successful retry clears it', async () => {
  const { document, receive, window } = application();
  receive([{id:'a',title:'A',messages:[]}], ['p/m'], {preferences:{language:'Chinese'}});
  const field = document.getElementById('prompt');
  let reads=0;
  window.agrippaDesktop = {pastedFiles: async () => ++reads === 1 ? {error:'folder'} : [photo]};
  paste(field,photo.name,[photo]); await resolved();
  assert.equal(field.value,'');
  assert.match(document.querySelector('.composer').textContent,/文件夹/);
  window.guardian.actionError({action:'message.send',message:'Unrelated error'});
  const clipboardData = {files:[],items:[{kind:'file'}],types:[],getData:type=>type==='text/plain'?photo.name:''};
  assert.equal(document.emit('paste',{target:field,clipboardData}).defaultPrevented,true);
  await resolved();
  assert.doesNotMatch(document.querySelector('.composer').textContent,/文件夹/);
  assert.match(document.getElementById('root').textContent,/Unrelated error/);
  assert.equal(document.querySelectorAll('.composer-file').length,1);
  paste(field,'',Array(8).fill(photo)); await resolved();
  assert.match(document.querySelector('.composer').textContent,/8 个文件/);
  assert.equal(reads,2);
  assert.equal(field.value,'');
  assert.equal(document.emit('paste',{target:field,clipboardData:{files:[],types:['text/html'],getData:()=>''}}).defaultPrevented,false);
});

test('unknown files and broken thumbnails always have icons and attachment paths stay out of the transcript', async () => {
  const {document,window,receive,click,actions} = application();
  const session = {id:'new',title:'Attachments',messages:[]};
  receive([session],['p/m']);
  const files = [
    {name:'work.xunknown',path:'/tmp/private dir/work.xunknown',size:2},
    {name:'README',path:'/tmp/private dir/README',size:0},
    {...photo,thumbnail:'data:image/png;base64,AAAA'},
  ];
  window.webkit.messageHandlers.droppedFiles = {postMessage:async()=>files};
  const field = document.getElementById('prompt');
  field.value = 'Keep this /tmp/example';
  fileGesture(field,'drop',files); await resolved();
  assert.equal(field.value, 'Keep this /tmp/example');
  assert.equal(document.querySelectorAll('.composer-file .file-preview svg').length,3);
  const picture = document.querySelector('.file-preview img');
  document.emit('error',{target:picture});
  assert.equal(document.querySelector('.file-preview img'),null);
  assert.equal(document.querySelectorAll('.composer-file .file-preview svg').length,3);
  click('sendMain');
  const {text,attachments} = actions[0].payload;
  receive([{...session,messages:[{id:'sent',role:'user',text,attachments}]}],['p/m']);
  const message = document.querySelector('.message.user');
  assert.equal(message.querySelectorAll('.message-file .icon').length,3);
  assert.match(message.textContent,/Keep this \/tmp\/example/);
  assert.match(message.textContent,/work\.xunknown.*README.*周末 照片\.png/s);
  assert.doesNotMatch(message.textContent,/\/tmp\/private dir|\/tmp\/周末/);
  assert.equal(message.querySelector('.file-remove'), null);
});

test('a Finder paste identifies its selection by name without trusting a renderer file path', async () => {
  const { document, window, receive } = application();
  receive([{id:'a',title:'One',messages:[]}],['p/m']);
  const inputs = [];
  window.webkit.messageHandlers.pastedFiles = {
    postMessage: async value => { inputs.push(structuredClone(value)); return {error:'changed'}; },
  };
  const field = document.getElementById('prompt');
  field.value='Draft';
  assert.equal(paste(field,'', [photo,report]),true);
  await resolved();
  assert.deepEqual(inputs,[[photo.name,report.name]]);
  assert.match(document.querySelector('.file-warning').textContent,/clipboard changed/);
  assert.equal(document.querySelector('.composer-file'), null);
  assert.equal(field.value,'Draft');
});

function syncApplication() {
  const app = application();
  const devices = [{id:'me',name:'Laptop',online:true},{id:'server',name:'Build <box>',online:false},{id:'phone',name:'Phone',online:true}];
  const sessions = [
    {automatic:true,title:'Running',logical_session_id:'work',status:'remote',owner_device:'server'},
    {title:'Legacy',logical_session_id:'old',executor:'agrippa',runtime_version:'agrippa-snapshot-2',revision:7}
  ];
  const update = (policy,fields={},extra={}) => app.receive([{id:'chat',title:'Test',messages:[],...fields}],['p/m'],extra,{
    mode:'connected',runtimeOwner:'a',agrippa:{account:{id:'a',username:'test'},status:'online',device_id:'me',devices},
    guardian:{policy,eligible_devices:['server','me'],sessions}
  });
  const options = () => app.document.querySelectorAll('[data-change="workspace-device"]');
  const toggle = checked => {
    const target = options()[0];
    assert.equal(target.disabled,false);
    target.checked = checked;
    app.document.emit('change',{target});
  };
  return {...app,update,options,toggle};
}

test('full sync checks eligible peers directly, including offline peers, and only legacy snapshots offer restore', () => {
  const {document,actions,update,options,toggle} = syncApplication();
  update({mode:'off',devices:[]});
  document.querySelector('.connection-summary').click();
  const modes = () => document.querySelectorAll('[data-action="guardian.policy"]');
  assert.deepEqual(modes().map(node=>JSON.parse(node.dataset.payload).mode),['off','all','selective']);
  assert.equal(document.querySelector('[data-action="guardian.enroll"]'),null);
  assert.equal(document.querySelectorAll('[data-action="guardian.takeover"]').length,1);
  assert.deepEqual(JSON.parse(document.querySelector('[data-action="guardian.takeover"]').dataset.payload),{logical_session_id:'old'});
  assert.match(document.querySelector('.automatic-sync').textContent,/Build <box>/);
  modes()[1].click();
  assert.deepEqual(actions.pop(),{action:'guardian.policy',payload:{mode:'all',devices:[]}});
  update({mode:'all',devices:[]});
  assert.deepEqual(options().map(node=>node.value),['server']);
  toggle(true);
  assert.deepEqual(actions.pop(),{action:'guardian.policy',payload:{mode:'all',devices:['server']}});
  update({mode:'all',devices:['server']});
  assert.equal(options()[0].hasAttribute('checked'),true);
  toggle(false);
  assert.deepEqual(actions.pop(),{action:'guardian.policy',payload:{mode:'all',devices:[]}});
  assert.deepEqual(actions,[]);
});

test('selective sync changes during work, with folder inheritance and explicit chat exclusions', () => {
  const {document,actions,update,toggle} = syncApplication();
  const show = fields => update({mode:'selective',devices:[]},fields,{preferences:{language:'Chinese'},runtimeStatuses:{chat:{active:true}}});
  const control = scope => document.querySelectorAll('[data-action="guardian.targets"]').find(node=>JSON.parse(node.dataset.payload).scope===scope);
  const sent = (scope,devices) => assert.deepEqual(actions.pop(),{action:'guardian.targets',payload:{sessionID:'chat',devices,scope}});
  show({syncDevices:[]});
  assert.match(document.querySelector('.sync-panel').textContent,/本轮/);
  assert.equal(control('folder'),undefined);
  toggle(true);
  sent('conversation',['server']);
  const workspacePath = '/work/one';
  show({workspacePath,syncDevices:['server'],syncOverride:true});
  control('folder').click();
  sent('folder',['server']);
  show({workspacePath,syncDevices:['server'],syncFolder:true});
  toggle(false);
  sent('conversation',[]);
  show({workspacePath,syncDevices:[],syncFolder:true,syncOverride:true});
  control('inherit').click();
  sent('inherit',[]);
  assert.deepEqual(actions,[]);
});

test('only an idle synced conversation allows a local continuation without preview', () => {
  const {document,receive,actions} = application();
  const update = fields => receive([{id:'chat',logicalSessionID:'sid',messages:[],title:'Work'}],['p/m'],{},{
    mode:'connected',runtimeOwner:'a',agrippa:{account:{id:'a'},status:'online',device_id:'me'},
    guardian:{policy:{mode:'off',devices:[]},sessions:[{automatic:true,logical_session_id:'sid',title:'Work',owner_device:'server',...fields}]}
  });
  const go = () => document.querySelector('[data-action="guardian.takeover"]');
  for (const fields of [
    {status:'standby',lease_active:true},
    {status:'remote',lease_active:true,active_turn:true},
    {status:'standby',lease_active:false,active_turn:true},
    {status:'recovering',lease_active:false},
    {status:'blocked',lease_active:false,reason:'model_route'},
    {status:'remote',lease_active:false},
  ]) {
    update(fields);
    assert.equal(document.querySelector('.send').disabled,true);
    assert.equal(go(),null);
  }
  update({status:'standby',lease_active:false,active_turn:false});
  assert.equal(document.querySelector('.send').disabled,true);
  assert.equal(go().textContent,'Continue here');
  go().click();
  assert.deepEqual(actions,[{action:'guardian.takeover',payload:{logical_session_id:'sid'}}]);
});

test('a signed-in desktop explains an older Central and restores sync after reconnecting', () => {
  const { document, receive, actions } = application();
  const session = { id: 'local-work', title: 'Draft', messages: [] };
  const account = { id: 'account-a', username: 'example' };
  function update(upgrade, row = session) {
    receive([row], ['p/m'], { preferences: { language: 'Chinese' } }, {
      mode: 'connected', runtimeOwner: 'account-a',
      agrippa: { account, status: 'online', upgrade_required: upgrade, devices: [] },
    });
  }
  update(true);
  const prompt = document.getElementById('prompt');
  prompt.value = '本机草稿';
  assert.equal(document.querySelector('.send').disabled, false);
  assert.equal(document.querySelector('[data-change="workspace-device"]'),null);
  assert.match(document.querySelector('.sync-panel').textContent,/请升级 Central/);
  update(true, { ...session, id: 'synced', syncAccountID: account.id, logicalSessionID: 'synced' });
  assert.equal(document.querySelector('.send').disabled, true);
  update(true);
  assert.equal(document.getElementById('prompt').value, '本机草稿');
  document.querySelector('.connection-summary').click();
  const panel = () => document.querySelector('.connection-status').textContent;
  assert.match(panel(), /已登录。请升级 Central/);
  assert.match(panel(), /example/);
  assert.doesNotMatch(panel(), /HTTP 400/);
  assert.equal(document.getElementById('agrippa-form'), null);
  assert.equal(document.querySelector('[data-action="guardian.refresh"]'), null);
  update(false);
  assert.doesNotMatch(panel(), /请升级 Central/);
  assert.equal(document.querySelector('[data-action="guardian.refresh"]').disabled, false);
  assert.deepEqual(actions, []);
});

test('pasting shows previews, sends path and metadata without image data and waits for admission', async () => {
  const { document, receive, actions, click, window } = application();
  const session = { id: 'one', title: 'Photos', messages: [] }, models = ['p/m'];
  const settings = { preferences: { language: 'Chinese' } };
  receive([session], models, settings);
  const field = document.getElementById('prompt');
  field.value = '描述照片'; field.focus(); field.setSelectionRange(2, 2);
  const raw = `"${photo.path}"\nfile:///tmp/%3Creport%3E.pdf`;
  const reads = [];
  window.webkit.messageHandlers.pastedFiles = { postMessage: async text => { reads.push(text); return [photo, report]; } };
  assert.equal(paste(field, raw), true);
  await resolved();
  assert.deepEqual(reads, [raw]);
  assert.equal(field.value, '描述照片');
  assert.equal(field.selectionStart, 2);
  assert.equal(document.activeElement, field);
  assert.equal(document.querySelectorAll('.composer-file').length, 2);
  assert.equal(document.querySelector('.composer-file img').getAttribute('src'), photo.thumbnail);
  assert.match(document.querySelector('.composer-files').textContent, /周末 照片\.png.*PNG.*1\.5 KB/s);
  assert.match(document.querySelector('.composer-files').textContent, /<report>\.pdf.*PDF/s);
  assert.equal(document.querySelector('report'), null);
  const remove = document.querySelectorAll('[data-call="removePastedFile"]')[1];
  assert.match(remove.getAttribute('aria-label'), /移除.*<report>\.pdf/);
  remove.click();
  assert.equal(document.activeElement, field);
  assert.equal(actions.length, 0);
  click('sendMain');
  const text = '描述照片\n' + photo.path;
  assert.deepEqual(actions, [{ action: 'message.send', payload: { text, sessionID: session.id, attachments:[{path:photo.path,size:photo.size}] } }]);
  window.guardian.actionError({ action: 'message.send', message: 'Rejected' });
  assert.equal(document.querySelectorAll('.composer-file').length, 1);
  click('sendMain');
  field.value = 'Next caption';
  window.webkit.messageHandlers.pastedFiles.postMessage = async () => [report];
  paste(field, report.path); await resolved();
  receive([{ ...session, messages: [{ id: 'saved', role: 'user', text }] }], models);
  assert.equal(field.value, 'Next caption');
  assert.equal(document.querySelectorAll('.composer-file').length, 1);
  assert.match(document.querySelector('.composer-file').textContent, /<report>/);
});

test('preview requests stay with their composing field until completion, even while editing or switching profiles', async () => {
  const { document, receive, actions, click, window } = application();
  const sessions = [{ id: 'a', title: 'A', messages: [] }, { id: 'b', title: 'B', messages: [] }];
  const route = ['p/m'];
  receive(sessions, route);
  const field = document.getElementById('prompt');
  const answer = [];
  window.agrippaDesktop = { pastedFiles: () => new Promise(done => answer.push(done)) };
  field.focus(); field.value = 'Note'; field.setSelectionRange(4, 4);
  paste(field, photo.path);
  document.emit('keydown', { target: field, key: 'Enter' });
  click('sendMain');
  assert.equal(actions.length, 0);
  assert.equal(document.querySelector('.send').disabled, true);
  field.value += '!';
  field.setSelectionRange(field.value.length, field.value.length);
  receive(sessions, route, { selectedSessionID: 'b' });
  answer.shift()([photo]); await resolved();
  assert.equal(document.querySelector('.composer-files'), null);
  receive(sessions, route);
  assert.equal(field.value, 'Note!'); assert.equal(field.selectionStart, 5);
  assert.equal(document.querySelectorAll('.composer-file').length, 1);
  paste(field, report.path);
  receive(sessions, route, {}, { runtimeOwner: 'another' });
  answer.shift()([report]); await resolved();
  assert.equal(document.getElementById('prompt').value, '');
  assert.equal(document.querySelector('.composer-files'), null);
  assert.equal(actions.length, 0);
});

test('plain text is native, invalid or failed path lookups preserve pasted text and selection', async () => {
  const { document, receive, window } = application();
  const session = { id: 'a', title: 'A', messages: [] };
  receive([session], ['p/m']);
  const field = document.getElementById('prompt');
  const seen = [];
  window.agrippaDesktop = { pastedFiles: async text => { seen.push(text); if (text.startsWith('~')) throw Error(); return []; } };
  for (const text of ['Regular text', 'See /tmp/x.png', 'https://example.org/pic.jpg', '/tmp/x\ndescription']) {
    assert.equal(paste(field, text), false);
  }
  assert.equal(paste(document.getElementById('session-search'), '/tmp/file'), false);
  assert.deepEqual(seen, []);
  field.value = '1abc2'; field.focus(); field.setSelectionRange(1, 4);
  const paths = ['"C:\\My folder\\file.txt"', '~/some\\ path/file.txt', 'file:///tmp/file%20name'];
  for (const path of paths) { assert.equal(paste(field, path), true); await resolved(); }
  assert.equal(field.value, '1' + paths.join('') + '2');
  assert.equal(field.selectionStart, field.value.length - 1);
  assert.deepEqual(seen, paths);
  assert.equal(document.querySelector('.composer-files'), null);
  receive([{ ...session, textOnly: true }], ['p/m']);
  assert.equal(paste(field, photo.path), false);
  assert.equal(seen.length, paths.length);
});

test('file-only paste works for the queue and the separate side-task draft', async () => {
  const { document, receive, window, click, actions } = application();
  const session = { id: 'a', title: 'A', messages: [] }, route = ['p/m'];
  const running = { id: 'turn', conversationID: 'a', kind: 'submit', purpose: 'normal', status: 'running' };
  const extra = { conversationIntents: [running] };
  receive([session], route, extra);
  window.agrippaDesktop = { postMessage: window.webkit.messageHandlers.guardian.postMessage,
    pastedFiles: async text => text ? [report] : [photo] };
  paste(document.getElementById('prompt'), '', [{}]); await resolved();
  click('sendMain');
  const queued = actions.at(-1);
  assert.equal(queued.action, 'message.queue');
  assert.equal(queued.payload.text, photo.path);
  receive([session], route, extra);
  assert.ok(document.querySelector('.composer-file'));
  receive([{ ...session, followUps: { after: 'turn', items: [{ id: queued.payload.itemID, text: photo.path }] } }], route, extra);
  assert.equal(document.querySelector('.composer-file'), null);
  const side = { id: 'child', sessionID: 'a', state: 'completed', title: 'Review', transcript: [] };
  const tasks = { sideTasks: [side], selectedSideTaskID: side.id };
  receive([session], route, tasks);
  paste(document.getElementById('taskprompt'), report.name, [{}]); await resolved();
  assert.equal(document.querySelector('.composer .composer-file'), null);
  click('sendTask');
  assert.deepEqual(actions.at(-1), { action: 'task.message', payload: { text: report.path, id: side.id } });
  receive([session], route, tasks);
  assert.ok(document.querySelector('.side-composer-wrap .composer-file'));
  side.transcript.push({ role: 'user', text: report.path });
  receive([session], route, tasks);
  assert.equal(document.querySelector('.composer-file'), null);
});

test('concurrent pastes keep their order, excess previews fall back to readable text', async () => {
  const { document, receive, window, click, actions } = application();
  receive([{ id: 'x', title: 'X', messages: [] }], ['p/m']);
  const field = document.getElementById('prompt'), replies = [];
  field.focus();
  window.webkit.messageHandlers.pastedFiles = { postMessage: () => new Promise(done => replies.push(done)) };
  paste(field, '/missing-a');
  paste(field, '/missing-b');
  replies[0]([]); replies[1]([]); await resolved();
  assert.equal(field.value, '/missing-a/missing-b');
  field.value = ''; field.setSelectionRange(0, 0);
  paste(field, '');
  paste(field, report.path);
  replies[3]([report]); await resolved();
  assert.equal(document.querySelector('.send').disabled, true);
  replies[2]([photo]); await resolved();
  const text = '/too/many.txt';
  paste(field, text);
  replies[4](Array(7).fill(report)); await resolved();
  assert.equal(field.value, text);
  assert.equal(document.querySelectorAll('.composer-file').length, 2);
  click('sendMain');
  assert.equal(actions[0].payload.text, [text, photo.path, report.path].join('\n'));
});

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

test('one local timestamp per author message follows the system clock, independent of translation and streaming', () => {
  const {document, receive, click, clipboard} = application();
  const timestampMs = Date.UTC(2026,11,13,16,4,5);
  const row = {id:'chat',title:'Schedule',messages:[
    {id:'note',role:'system',text:'Note',timestampMs},
    {id:'old',role:'user',text:'Missing clock'},
    {id:'invalid',role:'assistant',text:'Invalid',timestampMs:1e20},
    {id:'question',role:'user',text:'Question',timestampMs},
    {id:'response',role:'assistant',text:'First\n\nSecond',timestampMs:timestampMs+3600000,completion:'streaming'},
  ]};
  const show = (language, hour12, timeZone = 'Asia/Singapore') => receive([row], ['p/m'],
    {preferences:{language}}, {systemClock:{locale:'en-US',hour12,timeZone}});
  const times = () => document.querySelectorAll('.thread .message time');
  const digits = () => times().map(node=>node.textContent.replace(/\s/g,' '));
  show('Chinese',false);
  assert.deepEqual(digits(),['00:04','01:04']);
  assert.equal(times()[0].getAttribute('datetime'),new Date(timestampMs).toISOString());
  assert.match(times()[0].getAttribute('title'),/2026/);
  assert.match(document.querySelector('[data-message-id="question"]').textContent,/你/);
  row.messages.at(-1).text += '\n\nMore';
  show('English',false);
  assert.deepEqual(digits(),['00:04','01:04']);
  show('English',true);
  assert.deepEqual(digits(),['12:04 AM','1:04 AM']);
  show('Chinese',true,'UTC');
  assert.deepEqual(digits(),['4:04 PM','5:04 PM']);
  document.querySelector('[data-message-id="response"] .copy-reply').click();
  assert.deepEqual(clipboard,['First\n\nSecond\n\nMore']);
});

test('side tasks and inherited messages retain their own clock times and old rows stay undated', () => {
  const {document,receive} = application();
  const row = savedTurn(), timestampMs = Date.UTC(2026,10,18,17,33);
  const source = {id:'base',role:'user',text:'Before',timestampMs};
  row.fork = {parentSessionID:'parent',inheritedMessages:[source]};
  const task = {id:'side',sessionID:row.id,title:'Task',state:'completed',
    transcript:[{role:'user',text:'Old'},{role:'assistant',text:'Ready',timestampMs:timestampMs+120000}]};
  receive([row], ['p/m'], {sideTasks:[task],selectedSideTaskID:'side'},
    {systemClock:{locale:'en-US',hour12:false,timeZone:'UTC'}});
  assert.deepEqual(document.querySelectorAll('time').map(t=>t.textContent),['17:33','17:35']);
});

test('composer effort is scoped to the chat and can change while a turn is running', () => {
  const {document, actions, receive} = application();
  const row = savedTurn(), key = 'p/vendor/model';
  const providers = [{id:'p',title:'Alpha',models:['vendor/model'],reasoningLevels:{'vendor/model':['low','high','unknown','max']}}];
  const preferences = {language:'Chinese',singleModelMode:true,singleModel:key};
  const show = extra => receive([row], [key], {providers,preferences,...extra});
  const field = () => document.getElementById('composer-effort');
  const choose = value => { const target = field(); target.value = value; document.emit('change',{target}); };
  show();
  document.getElementById('prompt').value = '未发送的草稿';
  assert.equal(field().value,'default');
  assert.match(field().getAttribute('aria-label'),/推理强度/);
  assert.deepEqual(field().querySelectorAll('option').map(o=>o.value),['default','low','high','max']);
  choose('high');
  assert.deepEqual(actions.at(-1),{action:'composer.route',payload:{sessionID:'one',model:key,effort:'high'}});
  assert.equal(field().value,'default','control should show the confirmed selection');
  row.composerModel = key;
  row.composerEffort = 'high';
  show({runtimeStatuses:{one:{active:true,phase:'thinking'}}});
  assert.equal(field().value,'high');
  assert.equal(field().disabled,false);
  assert.equal(document.getElementById('prompt').value,'未发送的草稿');
  choose('default');
  assert.deepEqual(actions.at(-1),{action:'composer.route',payload:{sessionID:'one',model:key,effort:'default'}});
});

test('effort options in model settings respect model capabilities and stale catalog preferences', () => {
  const {document, receive, click} = application();
  const show = (adapter, model, levels) => receive([savedTurn()], [], {
    providers:[{id:'p',title:'Demo',adapter,models:[model],reasoningLevels:levels && {[model]:levels}}],
    preferences:{singleModelMode:true,singleModel:'p/'+model,modelEfforts:{['p/'+model]:'max'}},
  });
  show('openai_codex','gpt-5.4');
  click('toggleHierarchyPreview');
  document.querySelector('.hierarchy-popover [data-call="openView"]').click();
  const field = () => document.getElementById('model-effort');
  const levels = () => field().querySelectorAll('option').map(o=>o.value);
  assert.ok(!document.getElementById('prompt'));
  assert.equal(field().value,'default');
  assert.deepEqual(levels(),['default','low','medium','high','xhigh']);
  show('openai_codex','gpt-6-astra');
  assert.equal(field().value,'max');
  show('anthropic','claude-opus-4-6');
  assert.ok(levels().includes('max') && !levels().includes('xhigh'));
  show('anthropic','claude-haiku-4-5');
  assert.equal(field(),null);
  show('openai_compatible','demo',[]);
  assert.equal(field(),null);
  show('openai_compatible','demo',['minimal','medium','xhigh']);
  assert.deepEqual(levels(),['default','minimal','medium','xhigh']);
  assert.equal(field().value,'default');
});

test('active tab allows naming a blank chat and editing an existing title without replacing a draft', () => {
  const {document, actions, receive, click} = application();
  const row = {id:'a',title:'Untitled',messages:[]};
  const show = () => receive([row], ['p/m'], {preferences:{language:'Chinese'}});
  show();
  assert.equal(document.querySelector('.tab-label').textContent,'新建对话');
  document.getElementById('prompt').value='正文草稿';
  document.querySelector('.tab.active [data-call="renameSession"]').click();
  const input = document.getElementById('editor-title');
  assert.equal(input.value,'');
  assert.equal(document.activeElement,input);
  input.value='  迁移 <Q4>  ';
  document.emit('submit',{target:document.getElementById('editor-form')});
  assert.deepEqual(actions.at(-1),{action:'session.rename',payload:{id:'a',title:'迁移 <Q4>'}});
  Object.assign(row,{title:'迁移 <Q4>',untitled:false});
  show();
  assert.equal(document.querySelector('.tab-label').textContent,row.title);
  assert.equal(document.querySelector('.session .name').textContent,row.title);
  click('openSessionMenu');
  document.querySelector('.menu [data-call="renameSession"]').click();
  const again = document.getElementById('editor-title');
  assert.equal(again.value,row.title);
  assert.deepEqual([again.selectionStart,again.selectionEnd],[0,row.title.length]);
  click('closeDialog');
  row.title='Untitled';
  show();
  assert.equal(document.querySelector('.tab-label').textContent,'Untitled','intentional placeholder rename');
  assert.equal(document.getElementById('prompt').value,'正文草稿');
});

test('composer model picker searches available models and keeps the confirmed selection during a switch', () => {
  const {document,actions,receive,click} = application();
  const row = {id:'one',title:'One',messages:[]};
  const providers = [{id:'p',title:'Alpha',models:['one','two/x']},{id:'q',title:'Beta',models:['three'],paused:true}];
  const extra = {providers,runtimeStatuses:{one:{active:true,phase:'thinking'}}};
  receive([row],['p/one','p/two/x'],extra);
  click('toggleHierarchyPreview');
  const search = document.getElementById('model-search');
  search.value = 'beta'; document.emit('input',{target:search});
  assert.equal(document.querySelectorAll('[data-call="selectComposerModel"]').length,1);
  search.value = 'TWO/X'; document.emit('input',{target:search});
  document.querySelectorAll('[data-call="selectComposerModel"]')[1].click();
  assert.deepEqual(actions.at(-1),{action:'composer.route',payload:{sessionID:'one',model:'p/two/x',effort:'default'}});
  assert.equal(document.querySelector('.model-toggle span').textContent,'one');
  receive([{...row,composerModel:'p/two/x'}],['p/one','p/two/x'],extra);
  assert.equal(document.querySelector('.model-toggle span').textContent,'two/x');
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

function inFlight(ui) {
  const row = {id:'primary', title:'Photography', messages:[{role:'user', id:'p1', text:'Make a website'}]};
  const other = {id:'second', title:'Economics', messages:[]};
  const question = {id:'request-1', gatewaySessionID:row.id, answers:{}, questions:[
    {qid:'q0', question:'报名按钮放在哪里？', choices:['首屏 (Recommended)','底部'], multi_select:false}
  ]};
  const active = {id:'job1',conversationID:row.id,kind:'submit',status:'running',purpose:'normal'};
  const current = {active:true, phase:'tool', detail:'Using clarify', steps:[
    {phase:'thinking'}, {phase:'writing',detail:'Writing response'}, {phase:'thinking'}, {phase:'tool',detail:'Using clarify'},
  ]};
  function update(extra = {}, selected = row.id, owner = 'local') {
    ui.receive([row,other],['test/local'],{preferences:{language:'Chinese'},selectedSessionID:selected,
      runtimeStatuses:{primary:current},conversationIntents:[active],pendingQuestions:[question],...extra},{runtimeOwner:owner});
  }
  return {update,question,active,row,other,current};
}

test('questions stay with the running turn, with one deliberate answer and a separate draft', () => {
  const ui = application(), {document, actions, click} = ui;
  const {update, question} = inFlight(ui);
  update();
  const chat = () => document.querySelector('.chat').textContent;
  assert.match(chat(), /报名按钮放在哪里？/);
  assert.doesNotMatch(chat(), /Using clarify|正在回复|正在使用工具/);
  const draft = document.getElementById('prompt');
  draft.value = '下个任务';
  document.emit('keydown',{target:draft,key:'Enter'});
  click('submitQuestion');
  assert.deepEqual(actions,[]);
  click('chooseAnswer');
  update();
  update({}, 'second');
  assert.doesNotMatch(chat(), /报名按钮/);
  assert.match(document.querySelector('.sidebar').textContent,/等你回答/);
  update();
  click('submitQuestion');
  update();
  click('submitQuestion');
  assert.deepEqual(actions,[{action:'clarify.answer',payload:{id:question.id,sessionID:'primary',answers:{q0:'首屏'}}}]);
  update({pendingQuestions:[],questionReceipts:{primary:{id:question.id,status:'answered'}}});
  assert.equal(document.getElementById('prompt').value,'下个任务');
  assert.doesNotMatch(chat(), /Using clarify/);
  assert.match(chat(), /已回答 · 首屏/);
  assert.doesNotMatch(chat(), /Recommended/);
});

test('multi-answer requests preserve composition and advance on the exact native lock', () => {
  const ui = application(), {document, actions, click} = ui;
  const {update, question} = inFlight(ui);
  question.questions[0].multi_select = true;
  question.questions.push({qid:'q1',question:'颜色？',choices:[]});
  update();
  const choices = document.querySelectorAll('[data-call="chooseAnswer"]');
  assert.equal(choices.length,2);
  choices[1].click();
  click('chooseAnswer');
  const note = document.querySelector('.answer-text');
  note.value = '备注，手写';
  document.emit('input',{target:note});
  document.emit('keydown',{target:note,key:'Enter',isComposing:true});
  assert.deepEqual(actions,[]);
  click('submitQuestion');
  assert.deepEqual(actions[0],{action:'clarify.lock',payload:{id:question.id,sessionID:'primary',qid:'q0',answer:'["首屏","底部","备注，手写"]'}});
  update();
  assert.match(document.querySelector('.question-card').textContent,/报名按钮/);
  question.answers.q0 = actions[0].payload.answer;
  update();
  assert.match(document.querySelector('.question-card').textContent,/颜色？/);
  click('skipQuestion');
  assert.deepEqual(actions[1],{action:'clarify.lock',payload:{id:question.id,sessionID:'primary',qid:'q1',answer:''}});
  update({pendingQuestions:[]});
  assert.equal(actions.length,2);
  update({}, 'primary', 'another');
  assert.equal(document.querySelector('.answer-text').value,'');
});

test('an automatic plan shows the current step in one collapsed line and never asks for approval', () => {
  const ui = application(), {document, actions} = ui;
  const {update} = inFlight(ui);
  const plan = {phase:'planning', revision:1, todos:[
    {id:'one',content:'核对照片',status:'pending'}, {id:'two',content:'编辑网页',status:'pending'},
  ]};
  const refresh = () => update({pendingQuestions:[],plans:{primary:plan}});
  refresh();
  assert.match(document.querySelector('.turn-progress summary')?.textContent || '', /规划中/);
  assert.equal(document.querySelector('.turn-progress details').open, false);
  plan.phase = 'executing';
  plan.todos[0].status = 'completed';
  plan.todos[1].status = 'in_progress';
  refresh();
  assert.match(document.querySelector('.turn-progress summary').textContent, /编辑网页/);
  assert.equal(document.querySelectorAll('[data-action="conversation.cancel"]').length,1);
  assert.equal(document.querySelectorAll('.command-approval').length,0);
  assert.deepEqual(actions,[]);
});

test('bulk approval lists and submits only the commands shown in the current conversation', () => {
  const ui = application(), {document,actions} = ui;
  const {update,row,other} = inFlight(ui);
  const first = {id:'first',gatewaySessionID:row.id,command:'pwd'};
  const second = {id:'second',gatewaySessionID:row.id,command:'git status'};
  const elsewhere = {id:'other',gatewaySessionID:other.id,command:'git diff'};
  const selector = '[data-action="command.approveShown"]';
  update({pendingQuestions:[],pendingApprovals:[first,elsewhere]});
  assert.equal(document.querySelector(selector),null);
  update({pendingQuestions:[],pendingApprovals:[first,second,elsewhere]});
  assert.deepEqual(document.querySelectorAll('.command-approval pre').map(node => node.textContent),['pwd','git status']);
  const approve = document.querySelector(selector);
  assert.match(approve.textContent,/2/);
  approve.click();
  assert.deepEqual(actions,[{action:'command.approveShown',payload:{sessionID:row.id,ids:['first','second']}}]);
});

function savedTurn() {
  const source = {id:'quote',role:'user',text:'改成两处\n'+photo.path,operationID:'op1',canRevise:true,
    attachments:[{path:photo.path,size:photo.size,sha256:'a'.repeat(64)}]};
  const reply = {id:'reply',role:'assistant',text:'改好了',completion:'complete'};
  return {id:'one',title:'摄影社',workspacePath:'/tmp/社团',canonicalBinding:{storedSessionID:'s1'},transcriptRevision:'r1',messages:[source,reply]};
}

test('edit and regenerate branch from the original message and leave the ordinary draft intact', () => {
  const {receive,document,actions,click} = application();
  const row = savedTurn(), models=['p/m'];
  receive([row],models);
  document.getElementById('prompt').value = '第二个任务';
  click('editPast');
  const field=document.getElementById('revision-prompt');
  assert.equal(field.value,'改成两处');
  assert.equal(document.querySelectorAll('.composer-file').length,1);
  click('removePastedFile');
  field.value='这次只放页脚';
  receive([row],models);
  click('commitRevision');
  click('commitRevision');
  assert.equal(actions.length,1);
  const id=actions[0].payload.operationID;
  assert.ok(id);
  assert.deepEqual(actions[0],{action:'conversation.revise',payload:{
    sessionID:row.id,operationID:id,expectedRevision:'r1',mode:'edit',messageID:'quote',text:'这次只放页脚'
  }});
  assert.equal(document.getElementById('prompt').value,'第二个任务');
  const child = {...row,id:'two',messages:[],fork:{revisionMode:'edit',parentSessionID:'one',parentMessageID:'quote',
    revisionOperationID:id,inheritedMessages:[]}};
  receive([child,row],models);
  assert.equal(document.querySelector('.confirm-card'),null);
  assert.match(document.querySelector('.versions').textContent,/摄影社|Version/);
  receive([row,child],models);
  assert.equal(document.getElementById('prompt').value,'第二个任务');
  click('regeneratePast');
  click('commitRevision');
  assert.equal(actions.at(-1).payload.mode,'regenerate');
  assert.equal(actions.at(-1).payload.messageID,'quote');
  assert.notEqual(actions.at(-1).payload.operationID,id);
});

test('resend shows the project and attachments, and refuses to use a changed transcript', () => {
  const {receive,document,actions,click}=application();
  const row=savedTurn();
  receive([row],['p/m']);
  click('resendPast');
  const label = document.querySelector('.confirm-card').textContent;
  assert.ok(label.includes(row.workspacePath) && label.includes(photo.path));
  assert.match(label,/repeat|again/i);
  receive([{...row,transcriptRevision:'r2'}],['p/m']);
  click('commitRevision');
  assert.deepEqual(actions,[]);
  click('closeDialog');
  click('resendPast');
  click('commitRevision');
  assert.equal(actions[0].payload.mode,'resend');
  assert.equal(actions[0].payload.expectedRevision,'r2');
  assert.equal(actions[0].payload.text,row.messages[0].text);
});

test('chat rewind restores a draft once and legacy rows can be copied without execution', () => {
  const {receive,document,actions,click}=application();
  const row=savedTurn();
  const child={...row,id:'child',messages:[],fork:{revisionMode:'rewind',revisionOperationID:'back',rewindDraft:'改成两处',
    parentSessionID:row.id,parentMessageID:'quote',inheritedMessages:[]}};
  receive([child,row],['p/m']);
  const field=document.getElementById('prompt');
  assert.equal(field.value,'改成两处');
  field.value='';
  receive([row,child],['p/m']);
  receive([child,row],['p/m']);
  assert.equal(document.getElementById('prompt').value,'');
  const legacy={...row,id:'older',messages:[{role:'user',text:'旧版对话'}]};
  receive([legacy],['p/m']);
  assert.equal(document.querySelector('[data-call="editPast"]'),null);
  click('copyToDraft');
  assert.equal(document.getElementById('prompt').value,'旧版对话');
  assert.deepEqual(actions,[]);
});

test('steering requires receipt, preserves missed notes and cannot become a second turn', () => {
  const ui = application(), {document,click,actions}=ui;
  const {update,active}=inFlight(ui);
  const turn={...active,canSteer:true};
  const push=()=>update({pendingQuestions:[],conversationIntents:[turn]});
  push();
  const field=document.getElementById('prompt');
  field.value='保留原色';
  click('steerNow');
  assert.equal(actions.length,1);
  assert.equal(actions[0].action,'message.steer');
  const {itemID}=actions[0].payload;
  assert.deepEqual(actions[0].payload,{sessionID:'primary',operationID:turn.id,itemID,text:'保留原色'});
  turn.steers=[{id:itemID,text:field.value,status:'pending'}];
  push();
  document.emit('keydown',{target:field,key:'Enter'});
  assert.equal(field.value,'保留原色');
  assert.equal(actions.length,1);
  turn.steers[0].status='accepted';
  push();
  assert.equal(field.value,'');
  field.value='先保存';
  click('steerNow');
  turn.steers.push({id:actions[1].payload.itemID,text:field.value,status:'missed'});
  turn.status='complete';
  update({pendingQuestions:[],conversationIntents:[turn],runtimeStatuses:{}});
  assert.equal(field.value,'先保存');
  assert.match(document.querySelector('.chat').textContent,/错过/);
  assert.equal(actions.length,2);
});

test('workspace opens inline file paths and verifies the revision and line before quoting into a draft', async()=>{
  const ui=application(), {receive,document,actions,click,window}=ui;
  const row=savedTurn();
  row.messages[1].text='打开 `src/index.html:3`，再看 [说明](docs/start.md#L6)。';
  const requests=[];
  let drift=false;
  window.webkit.messageHandlers.workspace={postMessage:async request=>{
    requests.push(structuredClone(request));
    if(request.method==='read') return drift ? {error:'changed'} :
      {conversation_id:'one',path:request.params.path,kind:'text',start_line:1,text:'title\n<script>text</script>\nfooter\n',size:30,version:'v1'};
    if(request.method==='list') return {conversation_id:'one',entries:[],truncated:false};
    return {error:'invalid'};
  }};
  receive([row],['p/m']);
  const draft=document.getElementById('prompt'); draft.value='调整';
  assert.equal(requests.length,0);
  click('openProjectFile');
  await resolved();
  assert.equal(requests[0].sessionID,row.id);
  assert.equal(requests[0].method,'read');
  assert.equal(requests[0].params.path,'src/index.html');
  assert.equal(document.querySelector('.file-view script'),null);
  assert.match(document.querySelector('.file-view').textContent,/footer/);
  click('quoteFile');
  await resolved();
  assert.equal(requests.at(-1).params.version,'v1');
  assert.match(draft.value,/调整[\s\S]*src\/index\.html:3[\s\S]*footer/);
  draft.value='again';
  drift=true;
  click('quoteFile');
  await resolved();
  assert.equal(draft.value,'again');
  assert.match(document.querySelector('.workbench').textContent,/changed|refresh/i);
  click('closeBench');
  assert.equal(document.querySelector('.workbench'),null);
  assert.equal(document.getElementById('prompt').value,'again');
  assert.deepEqual(actions,[]);
});

test('workspace results cannot jump projects, clear a draft, or become a posted message',async()=>{
  const {receive,document,actions,window,click}=application();
  const row=savedTurn();
  let resolve;
  const wait=new Promise(done=>{resolve=done;});
  window.webkit.messageHandlers.workspace={postMessage:async()=>wait};
  receive([row],['p/m']);
  click('toggleBench');
  const other={...row,id:'second',workspacePath:'/tmp/another',messages:[]};
  receive([other,row],['p/m']);
  resolve({conversation_id:row.id,entries:[{path:'private.txt',name:'private.txt',kind:'file',size:1}]});
  await resolved();
  assert.doesNotMatch(document.querySelector('.workspace').textContent,/private\.txt/);
  assert.deepEqual(actions,[]);
});

test('project changes and a reviewed line return as an editable note, without model execution',async()=>{
  const {receive,document,window,actions,click}=application();
  const row=savedTurn();
  const files=[{path:'site.css',status:'modified',source:'agent',version:'v',restorable:true}];
  const diff='--- site.css\n+++ site.css\n@@ -1 +1 @@\n-old\n+blue\n';
  const issued=[];
  window.webkit.messageHandlers.workspace={postMessage:async({method,params})=>{
    issued.push(method);
    if(method==='changes')return {conversation_id:'one',root:row.workspacePath,git:true,
      scope:params.scope,files,diff:params.path ? diff : undefined,operation_id:'op1'};
    if(method==='list')return {conversation_id:'one',entries:[]};
    return {error:'invalid'};
  }};
  receive([row],['p/m']);
  click('toggleBench'); await resolved();
  document.querySelectorAll('[data-call="switchBench"]').find(n=>n.dataset.args.includes('changes')).click();
  await resolved(); click('openChange'); await resolved();
  const lines=document.querySelectorAll('[data-call="selectChangeLine"]');
  lines.at(-1).click();
  document.getElementById('diff-note').value='Use green';
  click('addChangeNote');
  await resolved();
  assert.match(document.getElementById('prompt').value,/site\.css[\s\S]*blue[\s\S]*Use green/);
  assert.equal(issued.filter(m=>m==='changes').length,3);
  assert.deepEqual(actions,[]);
});

test('rewind defaults to chat, refuses unsafe files and binds both to one verified preview', async()=>{
  const {receive,document,window,actions,click}=application();
  const requests=[], row=savedTurn();
  window.webkit.messageHandlers.workspace={postMessage:async request=>{
    requests.push(structuredClone(request));
    return {conversation_id:'one',preview_id:'ticket-1',operation_id:'op1',partial:true,files:[
      {path:'page.html',status:'modified',restorable:true,diff:'-a\n+b'},
      {path:'report.md',status:'modified',restorable:false,reason:'changed'},
    ]};
  }};
  receive([row],['p/m']);
  click('rewindPast');
  assert.equal(requests.length,0);
  assert.match(document.querySelector('.confirm-card').textContent,/Rewind chat only/);
  click('rewindBoth');await resolved();
  assert.deepEqual(requests,[{sessionID:'one',method:'restore.preview',params:{operation_id:'op1'}}]);
  assert.equal(document.querySelectorAll('[data-call="selectRestorePath"]').length,1);
  assert.match(document.querySelector('.confirm-card').textContent,/report\.md/);
  click('selectRestorePath');
  click('commitRevision');
  assert.deepEqual(actions,[]);
  click('selectRestorePath');click('commitRevision');
  assert.equal(actions[0].action,'conversation.revise');
  assert.deepEqual(actions[0].payload.restore,{preview_id:'ticket-1',paths:['page.html']});
  assert.equal(actions[0].payload.mode,'rewind');
  assert.equal(requests.length,1);
});

test('file-only restoration has an explicit undo and does not select or edit a chat', async()=>{
  const {receive,document,window,actions,click}=application();
  const requests=[],row=savedTurn();
  window.webkit.messageHandlers.workspace={postMessage:async request=>{
    requests.push(structuredClone(request));
    const response={
      'restore.preview':{preview_id:'preview',operation_id:'op1',files:[{path:'page.html',status:'added',restorable:true}]},
      'restore.apply':{undo_id:'undo',status:'complete',paths:['page.html'],conflicts:[]},
      'restore.undo':{status:'complete',paths:['page.html'],conflicts:[]},
    };
    return {conversation_id:row.id,...response[request.method]};
  }};
  receive([row],['p/m']);
  click('rewindPast');click('rewindFiles');await resolved();
  click('commitRevision');await resolved();
  assert.deepEqual(requests[1].params,{preview_id:'preview',paths:['page.html']});
  assert.match(document.querySelector('.confirm-card').textContent,/page\.html/);
  click('undoFileRestore');await resolved();
  assert.equal(requests.at(-1).method,'restore.undo');
  assert.deepEqual(requests.at(-1).params,{undo_id:'undo'});
  assert.deepEqual(actions,[]);
});

test('pending cancellation locks the question and leaves only one cancellation status',()=>{
  const ui=application(), {document,actions}=ui;
  const {update,active}=inFlight(ui);
  update({conversationIntents:[{...active,status:'cancel_requested'}]});
  for(const control of document.querySelectorAll('.question-card button')) assert.ok(control.disabled);
  assert.ok(document.querySelector('.answer-text')?.disabled);
  assert.equal(document.querySelectorAll('[data-action="conversation.cancel"]').length,1);
  assert.deepEqual(actions,[]);
});

test('chat-only rewind works with no model and earlier changes are bound to their source operation',async()=>{
  const ui=application(), {document,window,receive,actions,click}=ui;
  const row=savedTurn();
  row.messages.push({id:'second',role:'user',text:'Another',operationID:'op2',canRevise:true});
  const issued=[];
  window.webkit.messageHandlers.workspace={postMessage:async request=>{
    issued.push(request);
    return {conversation_id:'one',scope:'turn',files:[],operation_id:request.params.operation_id};
  }};
  receive([row],[]);
  assert.ok(!document.querySelector('[data-call="editPast"]').disabled);
  assert.ok(!document.querySelector('[data-call="rewindPast"]').disabled);
  click('turnChanges');
  await resolved();
  assert.equal(issued.length,1);
  assert.deepEqual({...issued[0].params},{scope:'turn',operation_id:'op1'});
  click('rewindPast');
  assert.ok(document.querySelector('.recovery-panel'));
  assert.deepEqual(actions,[]);
});

test('compact plan shows work status only once, including pending planning, errors and cancellation',()=>{
  const ui=application(), {document}=ui;
  const {update,active,current}=inFlight(ui);
  update({pendingQuestions:[],runtimeStatuses:{primary:{...current,phase:'tool',detail:'Using read_file'}},
    plans:{primary:{phase:'planning',todos:[{id:'A',content:'检查网页',status:'pending'}]}}});
  const progress=document.querySelector('.turn-progress');
  assert.match(progress.textContent,/自动/);
  assert.match(progress.textContent,/文件/);
  update({pendingQuestions:[],conversationIntents:[{...active,status:'cancel_requested'}]});
  assert.equal(document.querySelector('.turn-progress'),null);
  assert.doesNotMatch(document.querySelector('.thread').textContent,/undefined/);
});

test('quick actions are keyboard accessible, defer execution, and keep a normal draft intact',()=>{
  const {receive,document,actions}=application();
  const row=savedTurn();
  receive([row],['p/m'],{preferences:{language:'Chinese'}});
  const prompt=document.getElementById('prompt');
  prompt.value='保留';
  prompt.focus();
  const press=(key,extra={})=>document.emit('keydown',{target:document.activeElement,key,...extra});
  press('k',{metaKey:true,isComposing:true});
  assert.equal(document.getElementById('quick-search'),null);
  press('k',{metaKey:true});
  const search=document.getElementById('quick-search');
  assert.ok(search && document.activeElement===search);
  search.value='browser';
  document.emit('input',{target:search});
  assert.equal(document.querySelectorAll('.quick-item').length,1);
  press('Enter');
  assert.ok(document.getElementById('web-address'));
  press('k',{ctrlKey:true});
  assert.ok(document.getElementById('quick-search'));
  press('Escape');
  assert.equal(document.getElementById('quick-search'),null);
  assert.equal(document.getElementById('prompt').value,'保留');
  assert.deepEqual(actions,[]);
});

test('locating a missing result lets the reader choose a verified copy and focuses the original turn',async()=>{
  const {receive,document,window,actions,click}=application();
  const row=savedTurn();
  const files=[{conversation_id:row.id,operation_id:'op1',path:'old.txt',available:false,updated_at:1}];
  const requests=[];
  window.webkit.messageHandlers.workspace={postMessage:async({method,params})=>{
    requests.push([method,structuredClone(params)]);
    const reply = method==='outputs' ? {files} : method==='locate' ?
      {files:[{path:'a.txt',version:'v1'},{path:'b.txt',version:'v2'}]} : {path:'b.txt',kind:'text',text:'Hello',start_line:1};
    return {conversation_id:row.id,...reply};
  }};
  receive([row],['p/m'],{preferences:{language:'Chinese'}});
  document.getElementById('prompt').value='留在草稿里';
  click('toggleBench');
  document.querySelectorAll('.bench-tab').find(el=>el.textContent.includes('成果')).click();
  await resolved();
  click('locateOutput');
  await resolved();
  assert.deepEqual(requests.at(-1),['locate',{operation_id:'op1',path:'old.txt'}]);
  assert.match(document.querySelector('.workbench').textContent,/a.txt[\s\S]*b.txt/);
  document.querySelectorAll('.result-copies .project-row').at(-1).click();
  await resolved();
  assert.deepEqual(requests.at(-1),['read',{path:'b.txt',start_line:1,version:'v2'}]);
  assert.deepEqual(actions,[]);
  assert.equal(document.getElementById('prompt').value,'留在草稿里');
  document.querySelectorAll('.bench-tab').find(el=>el.textContent.includes('成果')).click();
  await resolved();
  click('outputSource');
  receive([row],['p/m']);
  assert.equal(document.querySelector('.message.match')?.dataset.messageId,'quote');
});

test('worktree comparisons separate source overlaps from uncommitted changes and never merge',async()=>{
  const {receive,document,window,actions,click}=application();
  const row=savedTurn();
  const requests=[];
  window.webkit.messageHandlers.workspace={postMessage:async({method,params})=>{
    requests.push([method,params.scope]);
    return {conversation_id:row.id,scope:params.scope,git:true,branch:'experiment',source_branch:'main',
      root:row.workspacePath,source_path:'/tmp/original',base_commit:'aaa031',
      files:params.scope==='compare'?[{path:'index.md',status:'modified',overlap:true,uncommitted:true}]:[]};
  }};
  receive([row],['p/m'],{preferences:{language:'Chinese'}});
  click('toggleBench');
  document.querySelectorAll('.bench-tab').find(el=>el.textContent.includes('改动')).click();
  await resolved();
  assert.equal(requests.at(-1)[1],'turn');
  document.querySelectorAll('[data-call="changeScope"]').find(el=>el.textContent.includes('合并预览')).click();
  await resolved();
  assert.equal(requests.at(-1)[1],'compare');
  const panel=document.querySelector('.workbench').textContent;
  for(const text of ['main','index.md','两边','未提交','aaa031'])assert.ok(panel.includes(text),text);
  assert.deepEqual(actions,[]);
});

test('review sources per draft, retain on rejection and forget only after admission',()=>{
  const {document,window,actions,click,receive}=application();
  const row={id:'draft',title:'Draft',messages:[{id:'task',role:'system',text:'Side report',handoff:true},
    {id:'note',role:'system',text:'Parent report',pendingSummaryID:'branch'}]};
  const other={id:'other',title:'Second',messages:[]};
  const extra={capabilities:{memory:true,skills:true},memories:[{id:'a',owner:'local',text:'<secret>Blue'},{id:'b',owner:'local',text:'Keep'}],
    skills:[{id:'s',owner:'local',enabled:true,name:'Style',content:'Brief'},{id:'disabled',enabled:false,name:'Other'}]};
  const push=(r=row)=>receive([r],['p/m'],extra);
  const choose=(id)=>document.querySelectorAll('[data-call="toggleSource"]').find(n=>JSON.parse(n.dataset.args)[1]===id).click();
  push();
  document.getElementById('prompt').value='Ready';
  click('showSources');
  assert.equal(document.querySelectorAll('[data-call="toggleSource"]').length,5);
  assert.equal(document.querySelector('secret'),null);
  choose('a');choose('task');choose('branch');
  click('closeDialog');
  receive([other,row],['p/m'],extra);
  click('showSources');
  assert.equal(document.querySelectorAll('[data-call="toggleSource"]').filter(n=>n.getAttribute('aria-pressed')==='true').length,3);
  click('closeDialog');
  receive([row,other],['p/m'],extra);
  click('sendMain');
  const expected={memory:['b'],skills:['s'],summaries:[]};
  assert.deepEqual(actions[0].payload.contextSelection,expected);
  assert.doesNotMatch(JSON.stringify(actions),/secret|report|Brief/);
  window.guardian.actionError({action:'message.send',message:'Rejected'});
  click('sendMain');
  assert.deepEqual(actions[1].payload.contextSelection,expected);
  push({...row,messages:[...row.messages,{id:'accepted',role:'user',text:'Ready'}]});
  document.getElementById('prompt').value='Next';
  click('sendMain');
  assert.equal(actions[2].payload.contextSelection,undefined);
});

test('a direct link from the plan keeps the draft and steering still requires a click',()=>{
  const ui=application(), {document,actions,click}=ui;
  const {update,active}=inFlight(ui);
  active.canSteer=true;
  update({pendingQuestions:[],plans:{primary:{phase:'executing',todos:[{content:'核对',status:'in_progress'}]}}});
  const prompt=document.getElementById('prompt');
  prompt.value='先核对会员表';
  click('focusPlanNote');
  assert.equal(document.activeElement,prompt);
  assert.equal(prompt.value,'先核对会员表');
  assert.deepEqual(actions,[]);
  click('steerNow');
  assert.equal(actions[0].action,'message.steer');
  assert.ok(document.querySelector('[data-call="steerNow"]').disabled);
  assert.equal(prompt.value,'先核对会员表');
});

test('version numbers follow creation receipts across siblings and nested edits on both clients',()=>{
  const {document,receive}=application();
  const root={id:'one',title:'original',messages:[]};
  const version=(id,parent)=>({id,title:id,messages:[{id:'u-'+id,role:'user',text:id}],canonicalBinding:{},
    fork:{parentSessionID:parent.id,inheritedMessages:[],revisionMode:'edit'}});
  const a=version('two',root), b=version('three',a), c=version('four',root);
  const hatchReceipts=[a,b,c].map(row=>({childSessionID:row.id,state:'created'}));
  for (const list of [[c,b,a,root],[root,a,b,c]]) {
    receive(list,['p/m'],{selectedSessionID:b.id,hatchReceipts});
    const options=document.querySelectorAll('.version-link').map(n=>n.textContent);
    assert.deepEqual(options.map(o=>o.split(' · ').at(-1)),['original','two','three','four']);
    assert.match(document.querySelector('.versions summary').textContent,/3 \/ 4/);
  }
});
test('a free answer is not echoed in a public progress label',()=>{
  const ui=application(), {document,click}=ui;
  const {update,question}=inFlight(ui);
  update();
  const answer=document.querySelector('.answer-text');
  answer.value='only for the model';
  document.emit('input',{target:answer});
  click('submitQuestion');
  update({pendingQuestions:[],questionReceipts:{primary:{id:question.id,status:'answered'}}});
  assert.doesNotMatch(document.querySelector('.thread').textContent,/only for the model/);
});

test('a restore with only later changes explains how to leave the files intact',async()=>{
  const {receive,document,window,actions,click}=application();
  window.webkit.messageHandlers.workspace={postMessage:async()=>({conversation_id:'one',preview_id:'ticket',operation_id:'op1',partial:true,
    files:[{path:'draft.md',status:'modified',restorable:false,reason:'changed'}]})};
  receive([savedTurn()],['p/m'],{preferences:{language:'Chinese'}});
  click('rewindPast');click('rewindBoth');await resolved();
  const card=document.querySelector('.confirm-card').textContent;
  assert.match(card,/没有可安全恢复的文件/);
  assert.doesNotMatch(card,/只能恢复已选文件/);
  assert.equal(document.querySelector('[data-call="commitRevision"]').disabled,true);
  click('rewindChat');
  assert.equal(document.querySelector('[data-call="commitRevision"]').disabled,false);
  assert.deepEqual(actions,[]);
});

test('file status shows a concrete name and estimates stay labelled away from the prompt',()=>{
  const ui=application(), {document,click}=ui;
  const {update}=inFlight(ui);
  const status={active:true,phase:'tool',detail:'write_file',subject:'首页.html'};
  update({pendingQuestions:[],runtimeStatuses:{primary:status}});
  assert.match(document.querySelector('.step-title').textContent,/首页\.html/);
  update({pendingQuestions:[],conversationIntents:[],runtimeStatuses:{},contextUsage:{primary:{used:123,limit:500,estimated:true}}});
  assert.match(document.querySelector('.source-count').textContent,/约 ?25%/);
  click('showSources');
  assert.match(document.querySelector('.source-list').textContent,/估算/);
  click('closeDialog');
  update({pendingQuestions:[],conversationIntents:[],runtimeStatuses:{},contextUsage:{primary:{used:0,limit:500,estimated:true}}});
  assert.equal(document.querySelector('.source-count'),null);
});

test('tabs, sidebar and version picker keep one number before long or manually edited titles',()=>{
  const {document,receive}=application();
  const title='摄影社招新';
  const root={id:'p',title,messages:[]};
  const version=(id,parent)=>({id,title,messages:[],canonicalBinding:{},
    fork:{parentSessionID:parent.id,inheritedMessages:[],revisionMode:'rewind'}});
  const a=version('a',root), b=version('b',a), c=version('c',root);
  const aside={id:'z',title:'A (version)',messages:[]};
  b.title='我的 B 版';
  const hatchReceipts=[a,b,c].map(row=>({childSessionID:row.id,state:'created'}));
  for (const language of ['Chinese','English']) {
    const order=[root,a,b,c,aside];
    receive([...order].reverse(),['p/m'],{selectedSessionID:b.id,hatchReceipts,openSessionIDs:order.map(item=>item.id),preferences:{language}});
    const expected=['V1 · 摄影社招新','V2 · 摄影社招新','V3 · 我的 B 版','V4 · 摄影社招新','A (version)'];
    assert.deepEqual(document.querySelectorAll('.tab-label').map(n=>n.textContent),expected);
    assert.deepEqual(document.querySelectorAll('.session .name').map(n=>n.textContent).sort(),[...expected].sort());
    assert.ok(document.querySelectorAll('.version-link').every(n=>n.textContent.split(' · ').length===3));
  }
  receive([root],['p/m']);
  assert.equal(document.querySelector('.tab-label').textContent,title);
});

test('home files and subagent transcripts open in the same workspace', async()=>{
  const {document,receive,click,window} = application();
  const row = {id:'one',title:'One',messages:[],canonicalBinding:{storedSessionID:'stored'}};
  const calls = [];
  window.webkit.messageHandlers.workspace = {postMessage:async request=>{
    calls.push(request);
    const {method,params} = request;
    if (method==='subagents') return {conversation_id:'one',
      subagents:[{id:'child',title:'Draft outline',status:'finished'}],
      messages:params.subagent_id ? [{role:'user',text:'Make an outline'},{role:'assistant',text:'Outline ready'}] : []};
    return {conversation_id:'one',entries:[{kind:'directory',path:'Documents',name:'Documents'}]};
  }};
  receive([row],['p/one']);
  click('toggleBench');
  await resolved();
  assert.match(document.querySelector('.bench-body').textContent,/Home folder.*Documents/s);
  document.querySelectorAll('[data-call="switchBench"]').find(node=>node.dataset.args.includes('subagents')).click();
  await resolved();
  click('showSubagent');
  await resolved();
  assert.match(document.querySelector('.bench-body').textContent,/Make an outline.*Outline ready/s);
  assert.equal(calls.at(-1).params.subagent_id,'child');
});

test('interrupted replies keep one warning and partial text across later turns',()=>{
  const {document,receive} = application();
  const failed = {id:'old',kind:'submit',conversationID:'one',messageID:'lost',status:'failed'};
  const row = {id:'one',title:'Recovery',messages:[{id:'a',role:'user',text:'First'},
    {id:'lost',role:'assistant',text:'',completion:'interrupted'}]};
  const show = (status) => receive([row],['p/m'],{
    conversationIntents:status ? [failed,{...failed,id:'new',messageID:'reply',status}] : [failed],
    runtimeStatuses:{one:{active:status==='running'}},
  });
  const check = () => {
    assert.equal((document.body.textContent.match(/This step didn’t finish/g)||[]).length,1);
    assert.match(document.querySelector('[data-message-id="lost"]').textContent,/This step didn’t finish/);
  };
  show();check();
  row.messages.push({id:'b',role:'user',text:'Second'},{id:'reply',role:'assistant',text:'',completion:'streaming'});
  show('running');check();
  row.messages[1].text='Partial answer';
  Object.assign(row.messages.at(-1),{text:'Done',completion:'complete'});
  show('complete');check();
  assert.match(document.querySelector('[data-message-id="lost"]').textContent,/Partial answer/);
});

test('active work keeps saved boundaries, composer routing, and cancellation recovery available',()=>{
  const {document,receive,click,actions} = application();
  const row = savedTurn();
  row.messages.push({id:'later',role:'assistant',text:'Streaming',completion:'streaming'});
  const current = {id:'active',kind:'submit',purpose:'normal',conversationID:'one',status:'running'};
  const show = (data,turn=current) => receive([data],['p/m'],{
    conversationIntents:[turn],runtimeStatuses:{one:{active:true,phase:'writing'}},
  });
  show(row);
  click('editPast');
  document.getElementById('revision-prompt').value = 'Updated request';
  const updated = {...row,transcriptRevision:'r2',messages:[...row.messages.slice(0,-1),{...row.messages.at(-1),text:'Still writing'}]};
  show(updated);
  click('commitRevision');
  assert.equal(actions.at(-1).action,'conversation.revise');
  assert.equal(actions.at(-1).payload.expectedRevision,'r2');
  assert.equal(actions.at(-1).payload.draftOnly,true);
  click('closeDialog');
  click('rewindPast');
  click('commitRevision');
  assert.equal(actions.at(-1).payload.mode,'rewind');
  click('closeDialog');
  click('resendPast');
  click('commitRevision');
  assert.equal(actions.at(-1).action,'message.queue');
  assert.equal(actions.at(-1).payload.after,'active');
  assert.ok(document.querySelector('[data-action="conversation.reconcile"]'));
  show(updated,{...current,status:'cancel_requested'});
  document.getElementById('prompt').value = 'Hold this for later';
  click('sendMain');
  assert.equal(actions.at(-1).action,'message.queue');
  assert.equal(actions.at(-1).payload.after,'active');
  click('confirmRuntimeRestart');
  click('restartRuntime');
  assert.deepEqual(actions.at(-1),{action:'runtime.restart',payload:{operationID:'active'}});
});

test('inline images open the file pane and downloads use scoped paths on macOS, Linux and Windows', async()=>{
  for (const [home,path] of [
    ['/Users/test','file:///Users/test/diagram.svg'],
    ['/home/test','file:///home/test/diagram.svg'],
    ['C:\\Users\\Test','file:///c:/Users/test/diagram.svg'],
  ]) {
    const {document,receive,window} = application();
    const row={id:'one',title:'Attachments',messages:[{id:'a',role:'assistant',text:
      '![Diagram](artifact:sample.svg)\n\n[Download old diagram]('+path+')\n\n[Data](artifact:sample.unknown)'}]};
    const calls=[];
    window.webkit.messageHandlers.workspace={postMessage:async request=>{
      calls.push(request);
      return {conversation_id:'one',path:request.params.path,version:'v1',kind:'image',size:32,
        data_url:'data:image/svg+xml;base64,PHN2Zy8+'};
    }};
    receive([row],['p/m'],{},{homeFolder:home});
    document.querySelector('.chat-file-image').click();
    await resolved();
    assert.ok(document.querySelector('.file-view .project-image'));
    document.querySelector('[data-call="downloadProjectFile"]').click();
    await resolved();
    assert.equal(calls.at(-1).method,'download');
    assert.equal(calls.at(-1).params.path,'diagram.svg');
    assert.ok(document.querySelectorAll('[data-call="openProjectFile"]').some(control=>control.dataset.args.includes("sample.unknown")));
  }
});

test('profile drafts remain private across mode switches and are dropped on logout',()=>{
  const {receive,document}=application();
  const show=(mode,runtimeOwner)=>receive([{id:'same',title:'test',messages:[]}],[],{},{mode,runtimeOwner});
  const field=()=>document.getElementById('prompt');
  show('localOnly','local');
  field().value='本地草稿';
  show('connected','account-a');
  assert.equal(field().value,'');
  field().value='account draft';
  show('localOnly','local');
  assert.equal(field().value,'本地草稿');
  show('connected','account-a');
  assert.equal(field().value,'account draft');
  show('connected',null);
  show('connected','account-a');
  assert.equal(field().value,'');
});
