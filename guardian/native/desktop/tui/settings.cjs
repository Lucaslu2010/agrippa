'use strict';
const {randomUUID}=require('node:crypto');
const {effortLevels}=require('../GuardianUI/effort.js');
const {routes}=require('../host/providers.cjs');
const {heartbeat}=require('./heartbeat.cjs');

function settings(ctx) {
  const {act,ui,pick,menu,storage,app}=ctx;
  const models=()=>ctx.s.providers.filter(p=>!p.paused).flatMap(provider=>provider.models.map(model=>
    ({provider,model,key:provider.id+'/'+model})));
  const label=r=>({label:r.model,detail:r.provider.title});
  const secret=title=>ui.ask(title,'',true);
  async function vault(){
    if(app.vault.status==='ready')return ui.status('Credentials saved · automatic unlock enabled');
    if(storage.needsPassphrase){
      const password=await secret('Unlock once to enable automatic sign-in · Esc to stay locked');
      if(!password)throw Error('Enter your existing passphrase');
      storage.unlock(password);
    }
    await app.open();
    if(app.vault.status!=='ready')throw Error('Vault locked · check your passphrase or system key access · /unlock');
    if(ctx.connection.mode==='localOnly'||app.account)ui.status('Automatic unlock enabled');
  }
  async function credentials(){
    if(app.vault.status!=='ready')await vault();
  }
  async function login(){
    await credentials();
    if(ctx.connection.mode==='localOnly'){
      try {await act('connection.setMode',{mode:'connected'});}
      catch(error){if(ctx.connection.mode==='localOnly')throw error;}
    }
    if(app.account)return ui.status('Signed in · '+ctx.connection.agrippa.account.username);
    if(app.vault.get('account'))await ui.confirm('Saved session unavailable. Sign in again?');
    await act('agrippa.login',{username:await ui.ask('Username'),password:await secret('Account password')});
    ui.status('Signed in · automatic sign-in enabled');
  }
  async function logout(){
    if(ctx.connection.mode==='localOnly')throw Error('Use /connected before signing out');
    await act('agrippa.logout');
    ui.status('Signed out · session removed');
  }
  async function updateKey(p){
    await credentials();
    return p.adapter==='openai_codex'?act('provider.connect',{id:p.id}):
      act('provider.credentials',{id:p.id,apiKey:await secret('API key for '+p.endpoint)});
  }
  async function add() {
    const adapter=['openai_compatible','anthropic','openai_codex'][await ui.choose('Add provider',['OpenAI compatible','Anthropic','ChatGPT subscription'])];
    const subscription=adapter==='openai_codex';
    const title=await ui.ask('Provider name',subscription?'ChatGPT':adapter==='anthropic'?'Anthropic':'Local');
    const endpoint=subscription?'':await ui.ask('API endpoint',adapter==='anthropic'?'https://api.anthropic.com/v1':'http://127.0.0.1:11434/v1');
    const apiKey=subscription?'':await secret('API key · leave empty for a local server');
    if(apiKey||subscription)await credentials();
    ui.status('Checking provider…');
    await act('provider.create',{title,endpoint,apiKey,adapter});
    const p=ctx.s.providers.at(-1);
    if(subscription)return ui.status('Complete sign-in in your browser · then /model');
    if(!p.models.length)throw Error('No models found · check /providers');
    return selectModel(p.id);
  }
  async function selectModel(providerID){
    const list=models().filter(m=>!providerID||m.provider.id===providerID);
    if(!list.length)return providers();
    const r=await pick('Select model',list,label);
    await act('model.select',{single:true,model:r.key});
    if(ctx.row?.composerModel)await act('composer.route',{sessionID:ctx.row.id,model:'',effort:'default'});
    ui.status('Model changed to '+r.model);
  }
  async function provider(p){
    const {id}=p;
    const sub=p.adapter==='openai_codex';
    const action=(name,fields)=>act('provider.'+name,{id,...fields});
    await menu(p.title+' · '+p.endpoint,[
      ['Select model',()=>selectModel(id)],
      ['Refresh catalog',async()=>{await action('refresh');ui.status(ctx.connection.modelRefresh[id]?.message);}],
      [sub?'Sign in':'Update API key',()=>updateKey(p)],
      sub&&['Compare versions',async()=>{
        await action('compareModels',{version:await ui.ask('Client version')});
        await ui.view('Comparison',ctx.connection.modelComparison[id]);
      }],
      ['Rename',async()=>action('rename',{title:await ui.ask('Name',p.title)})],
      [p.paused?'Resume':'Pause',()=>action('pause')],
      ['Delete',async()=>{await ui.confirm('Remove '+p.title+' and credentials?');await action('delete');}],
    ]);
  }
  function providers(){
    if(!ctx.s.providers.length)return add();
    return menu('Providers',[
      ['Add provider',add],...ctx.s.providers.map(p=>[p.title,()=>provider(p),p.paused?'paused':p.models.length+' models']),
      ['Refresh all',()=>act('models.refresh')],
      ['Check Codex version',async()=>{await act('codex.version.refresh');await ui.view('Version',ctx.connection.codexVersion);}],
    ]);
  }
  async function effort(route) {
    const {model,provider}=route;
    return pick('Reasoning effort · '+model,['default',...effortLevels(provider,model)]);
  }
  async function hierarchy(kind) {
    const review=kind==='approvalReviewer';
    const keys=review?ctx.s.preferences.approvalReviewerHierarchy:ctx.s.modelHierarchy;
    return menu(review?'Approval reviewers':'Execution order',[
      !review&&['Use fallback order',()=>act('model.select',{single:false})],
      ['Add model',async()=>act(kind+'.enable',{model:(await pick('Add',models().filter(r=>!keys.includes(r.key)),label)).key})],
      ...keys.map((model,from)=>[model.slice(model.indexOf('/')+1),()=>menu('Route',[
        ['Remove',()=>act(kind+'.disable',{model})],
        ['Move',async()=>act(kind+'.reorder',{from,to:await ui.choose('Position',keys.map((k,i)=>(i+1)+' · '+k.slice(k.indexOf('/')+1)))})],
      ])]),
    ]);
  }
  async function multi(title,items,selected=new Set()) {
    for(;;){
      const i=await ui.choose(title,['Done',...items.map(x=>(selected.has(x.id)?'✓ ':'  ')+x.title)]);
      if(!i)return [...selected];
      const {id}=items[i-1];
      if(selected.has(id))selected.delete(id);else selected.add(id);
    }
  }
  async function devices(direct){
    await act('agrippa.devices');
    const account=ctx.connection.agrippa;
    const peer=await pick('Devices',account.devices.filter(d=>d.id!==account.device_id),d=>({label:d.name,detail:d.online?'online':'offline'}));
    const device_id=peer.id;
    const actions=[
      ['Ping',async()=>{await act('agrippa.ping',{device_id});await ui.view('Device',account.last_result);}],
      ['Sync models',async()=>{
        const provider_ids=await multi('Choose providers',ctx.s.providers);
        if(!provider_ids.length)return;
        await ui.confirm('Send model access to '+peer.name+'?\n'+device_id);
        await act('agrippa.syncModels',{account_id:account.account.id,operation_id:randomUUID(),device_id,provider_ids,password:await secret('Account password')});
        await ui.view('Transfer',ctx.connection.modelSync);
      }],
    ];
    return direct?actions.find(([name])=>name===direct)[1]():menu(peer.name,actions);
  }
  async function sync(kind){
    await act('guardian.refresh');
    const {guardian:g,agrippa:account}=ctx.connection;
    const available=(g.sessions||[]).filter(s=>!s.automatic ||
      (s.lease_active===false&&s.active_turn===false&&s.status==='standby'));
    const name=s=>(s.automatic?'Continue here · ':'Restore snapshot · ')+s.title;
    const open=s=>act('guardian.takeover',{logical_session_id:s.logical_session_id});
    if(kind==='takeover'){
      return open(await pick('Open a conversation',available,name));
    }
    if(kind==='repair'){
      const item=await pick('Repair',g.issues,i=>i.title);
      return act('guardian.repair',{ticket_id:item.ticket_id});
    }
    const policy=g.policy||{mode:'off',devices:[]};
    const peers=(account.devices||[]).filter(d=>d.id!==account.device_id &&
      (!Array.isArray(g.eligible_devices)||g.eligible_devices.includes(d.id)))
      .map(d=>({id:d.id,title:(d.name||d.id)+' · '+(d.online?'online':'offline')}));
    const choose=ids=>multi('Sync devices',peers,new Set(ids.filter(id=>peers.some(peer=>peer.id===id))));
    const row=ctx.row;
    const remote=row?.logicalSessionID&&(g.sessions||[]).find(s=>s.logical_session_id===row.logicalSessionID&&s.automatic);
    const selective=policy.mode==='selective'&&row&&!row.textOnly&&!row.repairTicketID&&(!row.fork||row.canonicalBinding)&&
      (!remote||remote.owner_device===account.device_id);
    const devices=row?.syncDevices||[];
    const targets=(scope,ids)=>act('guardian.targets',{sessionID:row.id,devices:ids,scope});
    const timing=row?.syncPending?' · Sync pending':'';
    return menu('Sync · '+({off:'Off',all:'Full sync',selective:'Selective sync'}[policy.mode]||'Off')+timing,[
      ['Off',()=>act('guardian.policy',{mode:'off',devices:[]}),'Still receive shared chats'],
      ['Full sync',async()=>act('guardian.policy',{mode:'all',devices:await choose(policy.devices)}),'Select devices for every work chat'],
      ['Selective sync',()=>act('guardian.policy',{mode:'selective',devices:[]}),'Choose devices per chat or folder'],
      selective&&['Devices for this chat',async()=>{
        const ids=await choose(devices);
        if(ids.length!==devices.length||ids.some(id=>!devices.includes(id)))return targets('conversation',ids);
      },row.syncFolder&&!row.syncOverride?'Using folder default':'This chat only'],
      selective&&row.workspacePath&&row.syncOverride&&['Save for this folder',()=>targets('folder',devices),row.workspacePath],
      selective&&row.syncOverride&&[row.syncFolder?'Use folder default':'Reset selection',()=>targets('inherit',[])],
      ...available.map(s=>[name(s),()=>open(s)]),
      ['Snapshot and extension status',()=>ui.view('Sync',g)],
      ['Rescan extensions',()=>act('guardian.extensions.rescan')],
      ...(g.issues||[]).map(i=>['Repair · '+i.title,()=>act('guardian.repair',{ticket_id:i.ticket_id})]),
    ]);
  }
  function connection(){
    const c=ctx.connection,local=c.mode==='localOnly';
    return menu('Connection · '+c.agrippa.status,[
      [local?'Switch to connected':'Switch to local only',async()=>{
        await act('connection.setMode',{mode:local?'connected':'localOnly'});
        if(local)return connection();
      }],
      !local&&!app.account&&['Sign in',login],
      !local&&['Reconnect',commands.reconnect[1]],
      !local&&['Sign out',logout],
      !local&&['Devices',devices],
      !local&&['Sync and recovery',()=>sync()],
      !local&&[c.companionEnabled?'Disable companion access':'Enable companion access',commands.companion[1]],
      !local&&c.companionEnabled&&['Remote settings and notices',()=>heartbeat(ctx).access()],
      !local&&c.companionEnabled&&[c.agentSharing?'Disable shared agent':'Enable shared agent',commands.share[1]],
    ]);
  }
  function library(skill,create=false) {
    const items=skill?ctx.s.skills:ctx.s.memories;
    const kind=skill?'skill':'memory';
    const edit=async item=>skill?act('skill.save',{id:item?.id,name:await ui.ask('Skill name',item?.name),content:await ui.ask('Instructions',item?.content)}):
      act(item?'memory.update':'memory.add',{id:item?.id,text:await ui.ask('Memory',item?.text)});
    if(create)return edit();
    return menu(skill?'Skills':'Memory',[
      ['Add '+kind,()=>edit()],
      ...items.map(i=>[skill?i.name:i.text,()=>menu(kind,[
        ['View',()=>ui.view(kind,skill?i.content:i.text)],['Edit',()=>edit(i)],
        skill&&[i.enabled?'Disable':'Enable',()=>act('skill.toggle',{id:i.id})],
        ['Delete',async()=>{await ui.confirm('Delete this '+kind+'?');return act(kind+'.delete',{id:i.id});}],
      ]),skill&&i.enabled?'enabled':'']),
    ]);
  }
  const options={
    language:['Language',['System','English','Chinese']],
    appearance:['Color theme',['system','dark','light']],
    density:['Message spacing',['comfortable','compact']],
    auto:['Automatic command review',null,'autoMode'],
    motion:['Reduced motion',null,'reducedMotion'],
    notifications:['Notifications'],
  };
  async function preference(name,argument){
    const [label,choices,key=name]=options[name];
    const values=choices||['on','off'];
    const selected=argument?values.find(v=>v.toLowerCase()===argument.toLowerCase()):await pick(label,values);
    if(!selected)throw Error('Choose '+values.join(' or '));
    const value=choices?selected:selected==='on';
    if(key==='autoMode'&&value)await ui.confirm('Enable automatic command review?');
    await act('preference.update',{[key]:value});
    ui.status(label+' · '+selected);
  }
  function preferences(){
    return menu('Preferences',Object.entries(options).map(([name,[label,,key=name]])=>
      [label,()=>preference(name),'/'+name+' · '+ctx.s.preferences[key]]));
  }
  const commands={
    ...Object.fromEntries(Object.entries(options).map(([name,[label]])=>[name,[label,arg=>preference(name,arg)]])),
    heartbeat:['Scheduled checks and issues · /heartbeat watch',arg=>{
      const input=(arg||'').trim();
      if(input&&!/^watch(?:\s|$)/.test(input))throw Error('For desktop checks use /heartbeat watch · session heartbeat stays in the agent CLI.');
      return heartbeat(ctx).run(input.slice(5));
    }],
    preferences:['Theme, language and behavior',preferences],
    login:['Sign in to Agrippa',login],
    logout:['Sign out and remove saved session',logout],
    local:['Work locally',()=>act('connection.setMode',{mode:'localOnly'})],
    connected:['Resume the connected profile',()=>act('connection.setMode',{mode:'connected'})],
    reconnect:['Restore the saved session',()=>act('agrippa.restore')],
    unlock:['Retry automatic unlock or migrate a passphrase',vault],
    vault:['Check credential storage',vault],
    'add-provider':['Add a model provider',add],
    'api-key':['Update provider credentials or sign in',async()=>{
      const list=ctx.s.providers;
      if(!list.length)return add();
      await updateKey(list.length===1?list[0]:await pick('Provider',list,p=>({label:p.title,detail:p.endpoint})));
    }],
    refresh:['Refresh all model catalogs',()=>act('models.refresh')],
    routing:['Set fallback model order',()=>hierarchy('model')],
    reviewers:['Set approval reviewers',()=>hierarchy('approvalReviewer')],
    'add-memory':['Save a new memory',()=>library(false,true)],
    'add-skill':['Create a skill',()=>library(true,true)],
    companion:['Toggle companion access',()=>act('companion.setEnabled',{enabled:!ctx.connection.companionEnabled})],
    share:['Toggle shared agent access',async()=>{
      const enabled=!ctx.connection.agentSharing;
      if(enabled)await ui.confirm('Allow same-account companion users to request work on this computer?');
      return act('companion.setAgent',{enabled});
    }],
    'sync-models':['Transfer model access to a device',()=>devices('Sync models')],
    ping:['Check a device',()=>devices('Ping')],
    'enable-sync':['Choose how to sync conversations',()=>sync()],
    takeover:['Continue an idle chat or recover a legacy snapshot',()=>sync('takeover')],
    repair:['Open a sync repair ticket',()=>sync('repair')],
    rescan:['Rescan extensions',()=>act('guardian.extensions.rescan')],
    settings:['Models, permissions and preferences',()=>menu('Settings',[
      ['Model',()=>selectModel(),'/model'],['Providers',providers,'/providers'],['Reasoning effort',commands.effort[1],'/effort'],
      ['Execution order',commands.routing[1],'/routing'],['Approval reviewers',commands.reviewers[1],'/reviewers'],
      ['Tools',commands.tools[1],'/tools'],['Preferences',preferences,'/preferences'],['Connection',connection,'/connection'],
      ['Heartbeat',commands.heartbeat[1],'/heartbeat watch'],
      ['Credential vault',vault,'/vault'],['Memory',()=>library(false),'/memory'],['Skills',()=>library(true),'/skills'],
    ])],
    model:['Select the default model',()=>selectModel()],
    route:['Override the model for this conversation',async()=>{
      const r=await pick('Conversation route',[null,...models()],r=>r?label(r):'Use defaults');
      return act('composer.route',{sessionID:ctx.s.selectedSessionID,model:r?.key||'',effort:r?await effort(r):'default'});
    }],
    effort:['Choose reasoning effort',async()=>{
      const route=routes(app.data).execution[0];
      if(!route)return selectModel();
      if(!ctx.s.preferences.singleModelMode||ctx.row?.composerModel)return commands.route[1]();
      await act('model.effort',{model:route.key,effort:await effort(route)});
    }],
    providers:['Configure model access',providers],
    connection:['Local or connected profile',connection],
    sync:['Sync mode, devices and recovery',()=>sync()],
    devices:['Manage devices and share models',()=>devices()],
    tools:['Toggle a capability · /tools files',name=>{
      if(name){
        if(!Object.hasOwn(ctx.s.capabilities,name))throw Error('Choose '+Object.keys(ctx.s.capabilities).join(', '));
        return act('capability.toggle',{name});
      }
      return menu('Agent tools',Object.entries(ctx.s.capabilities).map(([name,value])=>
        [name,()=>act('capability.toggle',{name}),value?'on':'off']));
    }],
    memory:['Manage saved memories',()=>library(false)],
    skills:['Manage agent skills',()=>library(true)],
    context:['Choose sources for the next turn',async()=>{
      const groups={memory:ctx.s.memories.map(m=>({id:m.id,title:m.text})),
        skills:ctx.s.skills.filter(s=>s.enabled).map(s=>({id:s.id,title:s.name})),
        summaries:ctx.row.messages.filter(m=>!m.summaryTurnID&&(m.handoff||m.pendingSummaryID)).map(m=>({id:m.pendingSummaryID||m.id,title:m.text}))};
      const selected={};
      for(const [kind,items] of Object.entries(groups))selected[kind]=items.length?
        await multi(kind,items,new Set(ctx.draft.context?.[kind]||items.map(i=>i.id))):[];
      ctx.draft.context=selected;ui.status('Context updated for next turn');
    }],
  };
  return commands;
}
module.exports={settings};
