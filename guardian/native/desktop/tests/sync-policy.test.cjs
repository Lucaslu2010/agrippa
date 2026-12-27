'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {policyFor,devicesFor,selectionFor,setPolicy,setTargets} = require('../host/sync-policy.cjs');

test('folder defaults follow the selected project across conversations and preserve individual exceptions', () => {
  const history = {};
  const first = {id:'one',workspacePath:'/work/app',workspaceID:'a'};
  const other = {id:'two',workspacePath:'/work/app',workspaceID:'b'};
  assert.deepEqual(policyFor(history),{mode:'off',devices:[]});
  setPolicy(history,{mode:'selective',devices:[]});
  setTargets(history,first,{scope:'conversation',devices:['server']});
  assert.deepEqual(devicesFor(history,other),[]);
  setTargets(history,first,{scope:'folder',devices:['server']});
  assert.deepEqual(selectionFor(history,first),{syncDevices:['server'],syncFolder:true,syncOverride:false});
  assert.deepEqual(devicesFor(history,other),['server']);
  setTargets(history,other,{scope:'conversation',devices:[]});
  setTargets(history,first,{scope:'folder',devices:['desktop']});
  const reloaded = JSON.parse(JSON.stringify(history));
  assert.deepEqual(devicesFor(reloaded,{id:'later',workspacePath:'/work/app'}),['desktop']);
  assert.deepEqual(devicesFor(reloaded,{id:'nested',workspacePath:'/work/app/lib'}),[]);
  assert.deepEqual(devicesFor(reloaded,other),[]);
  assert.equal(selectionFor(reloaded,other).syncOverride,true);
  setTargets(reloaded,other,{scope:'inherit',devices:[]});
  assert.deepEqual(devicesFor(reloaded,other),['desktop']);
});

test('outbound mode takes precedence over saved selections and never enrolls non-work chats', () => {
  const history = {}, row = {id:'chat'};
  setPolicy(history,{mode:'selective',devices:[]});
  setTargets(history,row,{scope:'conversation',devices:['server']});
  assert.deepEqual(devicesFor(history,row),['server']);
  assert.throws(()=>setTargets(history,row,{scope:'folder',devices:['desktop']}));
  assert.throws(()=>setTargets(history,row,{scope:'conversation',devices:[null]}));
  assert.throws(()=>setPolicy(history,{mode:'everything',devices:['desktop']}));
  const devices = ['desktop'];
  setPolicy(history,{mode:'all',devices});
  devices.push('phone');
  assert.deepEqual(devicesFor(history,row),['desktop']);
  assert.deepEqual(devicesFor(history,{textOnly:true}),[]);
  assert.deepEqual(devicesFor(history,{repairTicketID:'ticket'}),[]);
  assert.deepEqual(devicesFor(history,{fork:{parentSessionID:'old'}}),[]);
  setPolicy(history,{mode:'off',devices:[]});
  assert.deepEqual(devicesFor(history,row),[]);
  setPolicy(history,{mode:'selective',devices:[]});
  assert.deepEqual(devicesFor(history,row),['server']);
});

test('malformed device lists default to off and cannot replace a saved selection', () => {
  const history = {};
  setPolicy(history,{mode:'all',devices:['server']});
  for (const devices of ['server',new Array(1),[null],[''],[' server'],['a\nb'],['server','server']]) {
    assert.deepEqual(policyFor({syncPolicy:{mode:'all',devices}}),{mode:'off',devices:[]});
    assert.throws(()=>setPolicy(history,{mode:'all',devices}));
  }
  const policy = policyFor(history);
  policy.devices.push('new');
  assert.deepEqual(devicesFor(history,{}),['server']);
});

test('reconnecting waits for Central to confirm ownership before applying a saved device change', async () => {
  const {WorkspaceSync} = require('../host/sync.cjs');
  const errors = [], calls = [];
  const row = {id:'chat',logicalSessionID:'chat',canonicalBinding:{},syncedDevices:['server']};
  const app = {history:{sessions:[row]},ui:{guardian:{}},account:{device_id:'here'},
    network:{online(){}},commit(){},publish(){},turns:{executing:new Map(),busy:()=>false},
    report:(action,e)=>errors.push([action,e]),engine:{async call(action,params) {
      calls.push([action,params.devices]);
      return {logical_session_id:row.id,status:'ready'};
    }}};
  const sync = new WorkspaceSync(app);
  const status = (owner_device,status) => sync.update({eligible_devices:['server','second'],sessions:[{
    logical_session_id:row.id,automatic:true,owner_device,status,members:['here','server'],
    lease_active:status !== 'remote',
  }]});
  setPolicy(app.history,{mode:'all',devices:['server']});
  status('here','remote');
  sync.apply([row]);
  await new Promise(setImmediate);
  assert.deepEqual(errors,[]);
  assert.deepEqual(calls,[]);
  assert(!row.syncPending);
  setPolicy(app.history,{mode:'all',devices:['second']});
  sync.apply([row]);
  await new Promise(setImmediate);
  assert.deepEqual(errors,[]);
  assert.deepEqual(calls,[]);
  status('here','replicated');
  await new Promise(setImmediate);
  assert.deepEqual(calls,[['agrippa.conversation.sync',['second']]]);
  assert.deepEqual(row.syncedDevices,['second']);
  assert(!row.syncPending);
  status('server','standby');
  sync.apply([row]);
  await new Promise(setImmediate);
  assert.equal(calls.length,1);
  assert.deepEqual(errors,[]);
});
