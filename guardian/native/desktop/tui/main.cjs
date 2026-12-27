'use strict';

const fs=require('node:fs');
const {join,resolve,dirname}=require('node:path');
const {homedir}=require('node:os');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {Desktop}=require('../host/desktop.cjs');
const {message}=require('../host/errors.cjs');
const {visible,pending}=require('../host/conversations.cjs');
const {routes,executionEffort}=require('../host/providers.cjs');
const {Screen,cancelled}=require('./screen.cjs');
const {claim,runtime,Keyring}=require('./runtime.cjs');
const {settings}=require('./settings.cjs');
const {pendingIssues}=require('./heartbeat.cjs');
const {work}=require('./work.cjs');
const {project}=require('./project.cjs');

async function open(target,mode) {
  const mac=process.platform==='darwin',win=process.platform==='win32';
  if(!mode) {
    const url=new URL(target);
    if(!['http:','https:'].includes(url.protocol)||url.username||url.password)throw Error('Use an HTTP or HTTPS address');
    target=url.href;
  }
  const editor=mode==='edit';
  const tool=win?(editor?'notepad.exe':'explorer.exe'):mac?'/usr/bin/open':editor?'code':'xdg-open';
  const args=mac&&editor?['-t',target]:[mode==='reveal'?dirname(target):target];
  const child=spawn(tool,args,{detached:true,stdio:'ignore'});
  await once(child,'spawn');
  child.unref();
}
async function main() {
  if(Number(process.versions.node.split('.')[0])<22)throw Error('Install Node.js 22 or newer');
  const [device,version,...args]=process.argv.slice(2);
  const root=resolve(process.env.AGRIPPA_TUI_HOME||join(homedir(),'.agrippa-terminal'));
  claim(root);
  const paths=runtime(root,device);
  const storage=new Keyring(root), ui=new Screen();
  const locale=args.includes('--zh')?'zh':args.includes('--en')?'en':Intl.DateTimeFormat().resolvedOptions().locale;
  let s,connection,app,owner,closing=false;
  const host={
    publish(state,u) {
      if(owner!==u.runtimeOwner){
        owner=u.runtimeOwner;
        ui.history=[];
        ui.historyIndex=undefined;
        ui.stash='';
        if(!ui.modal)ui.set('');
      }
      s=state;connection=u;
      ui.draw();
      if(ui.active)queueMicrotask(()=>ui.idle?.());
    },
    error:({message})=>ui.status(message),
    notify:()=>process.stdout.write('\x07'),
    external:open,showFile:open,
    workspace:async()=>resolve(await ui.ask('Project directory',process.cwd())),
    confirmWorkspace:path=>ui.confirm('Allow enrolled devices to recover this conversation and project?\n'+path),
    confirmDevice:d=>ui.confirm('Allow snapshot recovery on '+d.name+'?\n'+d.id),
    async recovery(preview,blockers) {
      await ui.view('Snapshot preview', [blockers.join('\n'),preview.message_count+' messages · '+preview.file_count+' files',
        ...preview.file_names].join('\n'));
      if(blockers.length)return;
      await ui.confirm('Take over the session on this computer?');
      const path=await ui.ask('New destination directory');
      return path&&resolve(path);
    },
    async export(title,body){
      const path=resolve(await ui.ask('Export to a new Markdown file',title.replace(/[^\p{L}\p{N} ._-]/gu,'_')+'.md'));
      fs.writeFileSync(path,body,{flag:'wx',mode:0o600});ui.status('Saved '+path);
    },
    async saveFile(file,name){
      const path=resolve(await ui.ask('Save a new copy',name));
      fs.copyFileSync(file,path,fs.constants.COPYFILE_EXCL);ui.status('Saved '+path);
    },
    quit:()=>ui.quit(),
  };
  app=new Desktop({root,host,storage,paths,locale});
  app.publish();
  const act=(name,p)=>app.action(name,p);
  const pick=async(title,items,label=x=>x)=>items[await ui.choose(title,items.map(label))];
  const menu=async(title,entries)=>{
    const entry=await pick(title,entries.filter(Boolean),([label,,detail])=>({label,detail}));
    return entry[1]();
  };
  const ctx={app,ui,storage,paths,host,act,menu,pick,open,
    get s(){return s;},get connection(){return connection;},
    get row(){return s.sessions.find(r=>r.id===s.selectedSessionID);},
    get task(){return s.sideTasks.find(t=>t.id===s.selectedSideTaskID);},
    get job(){return s.conversationIntents.find(i=>i.conversationID===s.selectedSessionID&&i.kind==='submit'&&pending(i));},
    drafts:new Map(),
    get draft(){
      const key=owner+':'+(s.selectedSideTaskID||s.selectedSessionID);
      if(!this.drafts.has(key))this.drafts.set(key,{files:[]});
      return this.drafts.get(key);
    },
  };
  async function send(text){
    if(!paths.packages){await commands.setup[1]();if(!paths.packages)throw cancelled;}
    if(!routes(app.data).execution.length){
      await commands.model[1]();
      if(!routes(app.data).execution.length)throw cancelled;
    }
    await ctx.send(text);
  }
  const commands={...work(ctx),...settings(ctx),...project(ctx),
    goal:['Plan and carry out a task',async goal=>{
      const text=goal||await ui.ask('What should Agrippa achieve?');
      if(text.trim())await send('Make a plan, carry it out and verify the result. Goal: '+text);
    }],
    setup:['Check the local runtime',async()=>{
      if(paths.packages)return ui.status('Ready · '+paths.python);
      if(!paths.install)return ui.status('Install Python 3.13 with pip, or set AGRIPPA_TUI_RUNTIME to the desktop runtime.');
      await ui.confirm('Install the pinned Python dependencies for this profile?');
      ui.status('Installing Python dependencies…');
      await paths.install();ui.status('Agent runtime ready');
    }],
    help:['Commands and keyboard shortcuts',()=>ui.view('Agrippa · shortcuts',
      'Enter send or queue   Ctrl+J new line   ↑ ↓ history   PgUp PgDn scroll\nCtrl+O settings   Ctrl+P project search   Ctrl+F attach a file\nCtrl+G open latest Heartbeat notice   Esc dismiss or interrupt\nCtrl+C clear or quit   // send a literal slash\n\n'+
      ui.commands.map(c=>c.label.padEnd(16)+c.detail).join('\n'))],
    quit:['Close Agrippa',()=>ui.quit()],
  };
  const first=['new','sessions','model','settings','login','files','activity','help'];
  const ordered=[...first,...Object.keys(commands).filter(n=>!first.includes(n)).sort()];
  ui.commands=ordered.map(name=>({label:'/'+name,detail:commands[name][0]}));
  ui.error=e=>e.code==='EEXIST'?'That file already exists':e.code?message(app,e):e.message||'Action failed';
  ui.submit=async line=>{
    if(!line.startsWith('/')||line.startsWith('//')) {
      return send(line.startsWith('//')?line.slice(1):line);
    }
    const [,name,argument]=line.match(/^\/(\S+)([\s\S]*)$/)||[];
    if(!Object.hasOwn(commands,name))throw Error('Unknown command · /help');
    return commands[name][1](argument.trim());
  };
  ui.cancel=()=>ctx.job?commands.stop[1]():ui.status('Use /quit to exit');
  const shutdown=async()=>{
    if(closing)return;
    closing=true;
    ui.stop();
    await app.close();
    process.exit(0);
  };
  ui.quit=async()=>{
    if(app.working)await ui.confirm('Quit and interrupt running work? Queued messages will pause.');
    await shutdown();
  };
  ui.snapshot=()=>{
    const {row,task,job}=ctx,id=task?.id||row?.id;
    const status=s.runtimeStatuses[id],plan=s.plans[id],usage=s.contextUsage[id];
    const route=routes(app.data).execution[0];
    const model=row?.composerModel?.split('/').slice(1).join('/')||route?.model;
    const effort=row?.composerModel?row.composerEffort:executionEffort(app.data,route);
    const count=s.pendingApprovals.length+s.pendingQuestions.length;
    const alerts=pendingIssues(connection.heartbeat||{});
    const alert=alerts.length&&app.t('Ctrl+G open Heartbeat ('+alerts.length+') · ','Ctrl+G 打开巡检提醒（'+alerts.length+'） · ')+alerts[0].name;
    const progress=[alert,s.providers.find(p=>p.authCode)?.authCode,status?.active&&[status.phase,status.detail,status.subject].filter(Boolean).join(' · '),
      !task&&job&&!status?.active&&(['unknown','not_found'].includes(job.status)?'Check saved turn · /recover':'Saving turn…'),
      plan?.todos.find(t=>t.status==='in_progress')?.content,count&&count+' pending · /requests',
      row?.followUps.items.length&&row.followUps.items.length+' queued',ctx.draft.files.map(f=>f.name).join(', ')].filter(Boolean).join('  ·  ');
    const history=task?.transcript||(row?visible(row):[]);
    const messages=[];
    const tools=Map.groupBy(s.activities.filter(a=>a.sessionID===id&&a.messageID).reverse(),a=>a.messageID);
    for(const m of history){
      for(const a of tools.get(m.id)||[]){
        const state=a.state==='running'&&!status?.active?'interrupted':a.state;
        messages.push(['tool',[a.tool,a.subject].filter(Boolean).join('  ·  '),state]);
      }
      if(m.text)messages.push([m.role,m.text]);
      if(m.completion==='interrupted')messages.push(['system','Turn interrupted · /activity']);
    }
    if(job?.steers)for(const note of job.steers)messages.push(['system','Steer · '+note.status+' · '+note.text]);
    if(task)messages.unshift(['system','Side task · '+task.title+' · /back']);
    if(!paths.packages)messages.push(['system','Run /setup to prepare the local agent.']);
    if(!model)messages.push(['system',app.t('Choose a provider with /add-provider or select a model with /model.','输入 /add-provider 添加服务商，或用 /model 选择模型。')]);
    if(app.vault.status==='authorization_required')messages.push(['system','Credentials locked · /unlock to retry']);
    else if(connection.missingCredential)messages.push(['system','Enter your provider key with /api-key.']);
    if(!row)messages.push(['system','Use /login to sign in or /local to work offline.']);
    return {messages,version:'v'+version,progress,
      profile:row?.textOnly?'Text only':connection.mode==='connected'?connection.agrippa.status.replaceAll('_',' '):'Local',
      title:row?.title,
      state:count?'Needs input':status?.active||(!task&&job)?'Working':connection.mode==='connected'&&!app.account?'Signed out':'Ready',
      compact:s.preferences.density==='compact',light:s.preferences.appearance==='light',
      folder:(row?.workspacePath||'No project · /workspace').replace(homedir(),'~'),
      model:[model||'/model',effort&&effort!=='default'&&effort].filter(Boolean).join(' '),
      placeholder:app.t('Ask Agrippa to do something…','让 Agrippa 完成任务…'),
      hints:status?.active||!task&&job?(task?'/intervene guide  ·  /back return':app.t('Esc stop  ·  Enter queue','Esc 停止  ·  回车排队')):
        '/ commands  ·  Ctrl+J newline  ·  Ctrl+P search  ·  Ctrl+O settings',
      context:usage&&Math.round(100*usage.used/usage.limit)+'% context'};
  };
  process.on('exit',()=>ui.stop());
  for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.once(signal,shutdown);
  process.stdin.on('end',shutdown);
  ui.start();
  await ui.run(async()=>{
    await app.open();
    if(app.vault.status!=='ready'&&storage.needsPassphrase){
      try {await commands.unlock[1]();}
      catch(e){if(e!==cancelled)ui.status(ui.error(e));}
    }
    const cwd=fs.realpathSync.native(process.cwd());
    if(connection.mode==='localOnly'&&cwd!==homedir()&&cwd!==dirname(cwd)&&
        (ctx.row?.workspacePath!==cwd||ctx.row?.textOnly||ctx.row?.repairTicketID)){
      const match=s.sessions.find(r=>!r.archived&&!r.textOnly&&!r.repairTicketID&&r.workspacePath===cwd);
      if(match)await act('session.select',{id:match.id});
      else {
        if(!ctx.row||ctx.row.repairTicketID)await act('session.new');
        await ctx.bind(cwd);
      }
    }
    if(ctx.row?.workspacePath&&ctx.row.workspacePath!==cwd)ui.status('Resumed saved project · /new to work here');
  });
}
main().catch(e=>{console.error('Agrippa:',e.message);process.exitCode=1;});
