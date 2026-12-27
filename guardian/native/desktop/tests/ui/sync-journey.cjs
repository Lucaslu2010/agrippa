'use strict';

const assert = require('node:assert/strict');
const {journey,idle,parent,extra} = require('./desktop-journeys.cjs');

async function sync({page,publish,capture,events,resize}) {
  const devices = [
    {id:'here',name:'MacBook',platform:'macOS',online:true},
    {id:'server',name:'构建服务器',platform:'Linux',online:true},
    {id:'desk',name:'工作室电脑',platform:'Windows',online:false},
    {id:'mobile',name:'Phone',online:true},
  ];
  const show = (mode,selected=[],row={},sessions=[]) => publish({
    ...idle,sessions:[{...parent,syncDevices:selected,...row},extra],
  },{
    mode:'connected',runtimeOwner:'sample',transition:{pending:false},
    agrippa:{account:{id:'sample',username:'sample'},device_id:'here',status:'online',devices},
    guardian:{policy:{mode,devices:mode==='all'?selected:[]},eligible_devices:['server','desk'],sessions},
  });
  const choice = page.locator('[data-change="workspace-device"]');
  const modes = page.locator('[data-action="guardian.policy"]');
  const check = async (action,payload) => assert.deepEqual((await events()).at(-1),{action,payload});
  const fit = async selector => assert.equal(await page.locator(selector).evaluate(
    node=>node.scrollWidth <= node.clientWidth+1 && node.getBoundingClientRect().right <= innerWidth+1),true,selector);
  await show('off');
  await page.locator('.connection-summary').click();
  assert.equal(await modes.count(),3);
  assert.equal(await page.locator('[data-action="guardian.enroll"]').count(),0);
  await modes.nth(1).click();
  await check('guardian.policy',{mode:'all',devices:[]});
  await show('all');
  assert.equal(await choice.count(),2);
  await choice.first().click();
  await check('guardian.policy',{mode:'all',devices:['server']});
  await show('all',['server']);
  assert(await choice.first().isChecked());
  await choice.last().click();
  await check('guardian.policy',{mode:'all',devices:['server','desk']});
  await show('all',['server','desk']);
  assert(await choice.last().isChecked());
  await fit('.sync-modes');
  await capture('sync-all');
  await modes.last().click();
  await check('guardian.policy',{mode:'selective',devices:[]});
  await show('selective');
  await page.locator('[data-call="openView"][data-args*=chat]').first().click();
  await page.locator('.session-sync summary').click();
  await choice.first().click();
  await check('guardian.targets',{sessionID:parent.id,scope:'conversation',devices:['server']});
  await show('selective',['server'],{syncOverride:true});
  await fit('.sync-panel');
  await capture('sync-selective');
  await page.locator('[data-action="guardian.targets"][data-payload*=folder]').click();
  await check('guardian.targets',{sessionID:parent.id,scope:'folder',devices:['server']});
  await show('selective',['server'],{syncFolder:true});
  await resize(760,660);
  await fit('.sync-panel');
  await capture('sync-folder');
  const remote = {logical_session_id:parent.id,owner_device:'server',automatic:true,status:'standby',
    lease_active:true,active_turn:true};
  await show('selective',[],{logicalSessionID:parent.id},[remote]);
  assert.equal(await page.locator('.send').isDisabled(),true);
  assert.equal(await choice.count(),0);
  assert.equal(await page.locator('[data-action="guardian.takeover"]').count(),0);
  await capture('sync-standby');
  await show('selective',[],{logicalSessionID:parent.id},[{...remote,lease_active:false,active_turn:false}]);
  await page.locator('[data-action="guardian.takeover"]').click();
  await check('guardian.takeover',{logical_session_id:parent.id});
}

journey(sync).catch(error=>{console.error(error);process.exitCode=1;});
