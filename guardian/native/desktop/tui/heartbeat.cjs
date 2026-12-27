'use strict';

const {randomUUID}=require('node:crypto');
const {relative,isAbsolute,sep}=require('node:path');
const {effortLevels}=require('../GuardianUI/effort.js');

const stamp=ms=>ms?new Date(ms).toLocaleString():'—';
const commands='list, add, edit, pause, enable, run, delete, issues, open, latest, authorize, revoke, access';
const usage='/heartbeat watch [action] [ID or name]\n'+commands;
const sortedIssues=h=>Object.values(h.issues||{}).sort((a,b)=>b.created-a.created);
const pendingIssues=h=>sortedIssues(h).filter(issue=>!issue.conversationID && ['open','blocked'].includes(issue.status));
const fingerprint=(h,id)=>JSON.stringify([h.watches.find(w=>w.id===id),h.repairs?.[id]]);

function heartbeat(ctx) {
  const {ui,act,menu,pick}=ctx;
  const owner=ctx.connection.runtimeOwner;
  const data=()=>{
    if(!owner||ctx.connection.runtimeOwner!==owner)throw Error('Profile changed. Reopen /heartbeat watch.');
    return ctx.connection.heartbeat||{watches:[]};
  };
  const label=w=>({label:w.name,detail:(w.enabled==='true'?w.interval:'paused')+' · '+w.id.slice(0,8)});
  const check=(id,version)=>{
    const h=data();
    if(version!==fingerprint(h,id))throw Error('Settings changed. Reopen this check before saving.');
    return h;
  };
  async function replace(id,version,row,status="Saved") {
    const h=check(id,version);
    const watches=h.watches.filter(w=>w.id!==id);
    if(row) {
      const index=h.watches.findIndex(w=>w.id===id);
      watches.splice(index<0?watches.length:index,0,row);
    }
    await act('heartbeat.replace',{watches});
    ui.status(row?status+' · '+row.name:'Removed check');
  }
  async function route(item,optional){
    const choices=ctx.s.providers.filter(p=>!p.paused).flatMap(provider=>provider.models.map(model=>({model,provider})));
    const selected=await pick(optional?'Monitor model · sends sample to provider':'Repair model',
      optional?[null,...choices]:choices,r=>r?{label:r.model,detail:r.provider.title}:'Rules only · no model');
    item.model=selected?selected.provider.id+'/'+selected.model:'';
    item.effort=selected?await pick('Reasoning effort',['default',...effortLevels(selected.provider,selected.model)]):'default';
    if(selected)item.prompt=await ui.ask('Instructions · do not include credentials',item.prompt);
  }
  async function editor(existing) {
    const row=existing?{...existing}:{id:randomUUID(),name:'',interval:'15m',model:'',effort:'default',prompt:'',
      enabled:'true',budget:'24',timezone:Intl.DateTimeFormat().resolvedOptions().timeZone};
    const version=fingerprint(data(),row.id);
    const field=async(key,title)=>{row[key]=(await ui.ask(title,row[key]||'')).trim();};
    const basic=[['name','Name'],['source','Public HTTPS URL or absolute file path'],['interval','Interval or daily time · 15m / 09:00']];
    if(!existing)for(const [key,title] of basic)await field(key,title);
    const options=[...basic,['timezone','Time zone'],['workspace','Project directory · optional absolute path'],
      ['contains','Problem text · blank detects changes'],['field','JSON field · e.g. service.state'],
      ['deadline','Deadline · ISO 8601 with zone'],['budget','Model calls per day'],['prompt','Instructions']];
    for(;;) {
      const save=await menu(row.name||'Check',[
        ['Save',()=>true,row.enabled==='true'?'active':'paused'],
        ['Monitor model and effort',async()=>{await route(row,true);},row.model?row.model+' · '+row.effort:'rules only'],
        ...options.map(([key,title])=>[title,()=>field(key,title),row[key]||'—']),
      ]);
      if(!save)continue;
      if(!row.budget)row.budget='24';
      if(!row.name||!row.source||!row.interval||(row.model&&!row.prompt)){
        ui.status('Set a name, source, schedule and model instructions if using a model.');
        continue;
      }
      if(row.model)await ui.confirm('Send samples from '+row.source+' to '+row.model+' for monitoring?');
      if(data().repairs?.[row.id])await ui.confirm('Changing this monitor revokes its repair grant. Save?');
      return replace(row.id,version,row);
    }
  }
  async function authorize(w,version) {
    const target=w.workspace&&relative(w.workspace,w.source);
    if(!w.contains||w.model||w.field||w.deadline||w.enabled!=='true'||!isAbsolute(w.source)||!target||
      isAbsolute(target)||target.split(sep).some(part=>part.startsWith('.')))
      throw Error('Use an active rules-only check with problem text and one file inside the selected project. Clear JSON field and deadline.');
    const old=data().repairs?.[w.id];
    const rule={id:randomUUID(),target,before:w.contains,prompt:old?.prompt||''};
    await route(rule,false);
    rule.after=await ui.ask('Replace the unique match “'+rule.before+'” with',old?.after||'');
    rule.notes=await ui.ask('Prior findings and stop conditions · optional',old?.notes||'');
    const expiry=await ui.ask('Expires · ISO 8601 with time zone',new Date(Date.now()+7*86400000).toISOString());
    if(!/(?:Z|[+-]\d\d:\d\d)$/.test(expiry)||!(Date.parse(expiry)>Date.now()))throw Error('Choose a future date with a time zone.');
    rule.expires=new Date(expiry).toISOString();
    if(!rule.prompt.trim()||!rule.after||rule.after.includes(rule.before))throw Error('Enter instructions and a replacement that removes the exact match.');
    await ui.confirm(['Authorize future exact replacements on this computer?',w.source,
      JSON.stringify(rule.before)+' → '+JSON.stringify(rule.after),rule.model+' · '+rule.effort,
      'Expires '+rule.expires,'Requires Auto and a separate model decision.'].join('\n'));
    check(w.id,version);
    await act('heartbeat.authorize',{id:w.id,rule});
    ui.status(ctx.s.preferences.autoMode?'Repair grant saved':'Saved · requires /auto on to run');
  }
  async function resolve(items,arg,title,display,id) {
    if(!arg)return pick(title,items,display);
    const exact=items.find(x=>x[id]===arg);
    if(exact)return exact;
    const found=items.filter(x=>x[id].startsWith(arg)||x.name===arg);
    if(found.length!==1)throw Error('Choose a unique name or ID · /heartbeat watch');
    return found[0];
  }
  function access(){
    data();
    if(ctx.connection.mode!=='connected'||!ctx.connection.companionEnabled)throw Error('Enable companion access in /connection first.');
    const entries=[
      ['Management','remoteManagement','Remote settings','Allow same-account clients to change model, notification and monitoring settings?'],
      ['Approval','remoteApproval','Remote approval settings','Allow same-account clients to change Auto and reviewer settings?'],
      ['WatchSharing','watchSharing','Share issue notices','Share issue identifiers and status for same-account notices?'],
    ];
    return menu('Companion access',entries.filter(([action])=>action!=='Approval'||ctx.connection.remoteManagement)
      .map(([action,key,title,question])=>{
        const enabled=!ctx.connection[key];
        return [title,async()=>{
          if(enabled)await ui.confirm(question);
          data();
          return act('companion.set'+action,{enabled});
        },enabled?'off':'on'];
      }));
  }
  async function run(args=''){
    const [command,...parts]=args.trim().split(/\s+/);
    const arg=parts.join(' '), h=data(), issues=sortedIssues(h);
    if(command==='help')return ui.view('Heartbeat',usage);
    if(command==='latest'){
      const issue=pendingIssues(h)[0];
      if(!issue)return ui.status(ctx.app.t('No new Heartbeat notices.','没有新的巡检提醒。'));
      return act('heartbeat.open',{issueID:issue.issueID});
    }
    if(command==='access')return access();
    if(command==='add')return editor();
    if(command==='list')return ui.view('Checks',h.watches.map(w=>{
      const state=h.states?.[w.id]||{};
      return [w.name+' · '+w.id,label(w).detail+' · '+(w.model||'rules only'),
        'Last '+stamp(state.checked)+' · next '+stamp(state.next),state.error||state.summary].filter(Boolean).join('\n');
    }).join('\n\n')||'No checks · /heartbeat watch add');
    if(command==='open'||command==='issues'){
      const issue=await resolve(issues,arg,'Issues · open conversation',i=>({label:i.name+' · '+i.status,
        detail:stamp(i.created)+' · '+i.issueID.slice(0,8)}),'issueID');
      data();
      return act('heartbeat.open',{issueID:issue.issueID});
    }
    if(!command)return menu('Heartbeat · '+h.watches.length+' checks',[
      ['New check',()=>editor()],['Issues',()=>run('issues'),String(issues.length)],['Schedule and results',()=>run('list')],
      ...h.watches.map(w=>[w.name,()=>run('manage '+w.id),label(w).detail]),
      ctx.connection.companionEnabled&&ctx.connection.mode==='connected'&&['Companion access',access],
      ['Command help',()=>run('help')],
    ]);
    if(!['manage','edit','enable','pause','run','delete','authorize','revoke'].includes(command))throw Error(usage);
    const w=await resolve(h.watches,arg,'Check',label,'id'), id=w.id, version=fingerprint(h,id);
    check(id,version);
    if(command==='manage')return menu(w.name,[
      ['Details',()=>ui.view(w.name,{watch:w,state:h.states?.[id],repair:h.repairs?.[id]})],
      ...['run','edit',w.enabled==='true'?'pause':'enable','authorize',...(h.repairs?.[id]?['revoke']:[]),'delete']
        .map(name=>[name,()=>{check(id,version);return run(name+' '+id);}]),
    ]);
    if(command==='edit')return editor(w);
    if(command==='authorize')return authorize(w,version);
    if(command==='run'){
      await act('heartbeat.run',{id});
      const state=data().states?.[id];
      return ui.status(state?.error||state?.summary||'Check already in progress');
    }
    if(command==='revoke'){
      check(id,version);
      await act('heartbeat.revoke',{id});
      return ui.status('Revoked · '+w.name);
    }
    if(command==='delete')await ui.confirm('Delete '+w.name+' and revoke its repair grant?');
    else if(h.repairs?.[id])await ui.confirm('This change revokes the repair grant. Continue?');
    return replace(id,version,command==='delete'?null:{...w,enabled:String(command==='enable')},
      command==='enable'?'Enabled':'Paused');
  }
  return {run,access};
}
module.exports={heartbeat,pendingIssues};
