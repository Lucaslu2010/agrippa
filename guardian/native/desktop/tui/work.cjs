'use strict';

const {randomUUID}=require('node:crypto');
const {resolve}=require('node:path');
const {visible,pending}=require('../host/conversations.cjs');
const {PastedFiles,localPath}=require('../host/pasted-files.cjs');

function work(ctx) {
  const {ui,act,menu,pick,host}=ctx;
  const session=()=>{
    if(!ctx.row)throw Error('Select a conversation in /sessions first');
    return ctx.row;
  };
  const requests=()=>[...ctx.s.pendingApprovals,...ctx.s.pendingQuestions];
  const seen=new Set();
  async function answer(req) {
    const {id,gatewaySessionID:sessionID}=req;
    seen.add(id);
    const title=[...ctx.s.sessions,...ctx.s.sideTasks].find(item=>item.id===sessionID)?.title;
    if(req.command!==undefined) {
      const approvals=ctx.s.pendingApprovals.filter(a=>a.gatewaySessionID===sessionID);
      const details=a=>[a.reason,a.context,a.reviewerFailure,
        a.command.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,
          c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'))].filter(Boolean)
        .map(v=>typeof v==='string'?v:JSON.stringify(v)).join('\n');
      const prompt='Command approval · '+title+'\n'+details(req);
      const long=prompt.length>(process.stdout.columns||80)*3||prompt.split('\n').length>4;
      if(long)await ui.view('Review the command',prompt);
      const options=['Deny','Allow once'];
      if(approvals.length>1)options.push('Review all '+approvals.length);
      const choice=await ui.choose(long?'Run the reviewed command?':prompt,options);
      if(choice===2) {
        await ui.view(title,approvals.map(details).join('\n\n'));
        await ui.confirm('Allow all '+approvals.length+' reviewed commands once?');
        return act('command.approveShown',{sessionID,ids:approvals.map(a=>a.id)});
      }
      return act(choice?'command.approve':'command.reject',{id});
    }
    const answers={...req.answers};
    for(const q of req.questions) {
      if(Object.hasOwn(answers,q.qid))continue;
      const values=[];
      for(;;) {
        const choices=q.choices.map(v=>values.includes(v)?'✓ '+v:v);
        const index=await ui.choose(title+' · '+q.question,[...choices,'Write an answer',values.length?'Done':'Skip']);
        if(index===choices.length+1)break;
        const value=index===choices.length?await ui.ask(q.question):q.choices[index];
        if(value.trim()){
          if(values.includes(value))values.splice(values.indexOf(value),1);
          else values.push(value);
        }
        if(!q.multi_select)break;
      }
      const answer=q.multi_select&&values.length?JSON.stringify(values):values[0]||'';
      answers[q.qid]=answer;
      if(req.questions.length>1)await act('clarify.lock',{id,sessionID,qid:q.qid,answer});
    }
    if(req.questions.length===1)await act('clarify.answer',{id,sessionID,answers});
  }
  ui.idle=()=>{
    if(ui.busy||!ui.active)return;
    const req=requests().find(r=>!seen.has(r.id));
    if(req)void ui.run(()=>answer(req));
  };
  ctx.bind=async path=>{
    const row=session();
    const create=!!(row.messages.length||row.canonicalBinding||row.fork||row.textOnly);
    const previous=host.workspace;
    host.workspace=()=>resolve(path);
    try {await act('conversation.workspace',{sessionID:row.id,create});}
    finally {host.workspace=previous;}
  };
  ctx.send=async text=>{
    const {task,job,draft}=ctx;
    if(task){
      await act('task.message',{id:task.id,text:[text,...draft.files.map(f=>f.path)].join('\n')});
      draft.files=[];
      return;
    }
    const sessionID=session().id;
    const attachments=draft.files;
    const prompt=[text,...attachments.map(f=>f.path)].join('\n');
    await act(job?'message.queue':'message.send',{sessionID,text:prompt,attachments,
      contextSelection:draft.context,after:job?.id,itemID:randomUUID()});
    draft.files=[];delete draft.context;
  };
  async function sessions() {
    const r=await pick('Conversations',ctx.s.sessions.slice().sort((a,b)=>Number(b.pinned)-Number(a.pinned)),
      r=>({label:(r.pinned?'★ ':'')+r.title,detail:r.archived?'archived':r.workspacePath||''}));
    if(r.archived)await ui.confirm('Restore '+r.title+'?');
    await act(r.archived?'session.archive':'session.select',{id:r.id});
  }
  async function queue() {
    const {id:sessionID,followUps:q}=session();
    const item=await pick('Queued messages',q.items,i=>i.text);
    const edit=(name,p)=>act('queue.'+name,{sessionID,itemID:item.id,...p});
    return menu('Follow-up',[
      q.after?['Pause',()=>edit('pause')]:q.items[0]===item&&['Resume',()=>edit('resume')],
      ['Edit',async()=>edit('edit',{text:await ui.ask('Edit message',item.text)})],
      q.items[0]!==item&&['Move up',()=>edit('move',{direction:-1})],
      q.items.at(-1)!==item&&['Move down',()=>edit('move',{direction:1})],
      ['Remove',()=>edit('remove')],
    ]);
  }
  async function revise(mode){
    const row=session(),expectedRevision=row.transcriptRevision;
    const source=await pick('Choose a turn',row.messages.filter(m=>m.canRevise).reverse(),m=>m.text);
    if(!mode)mode=await pick('Revision',['edit','regenerate','resend','rewind']);
    const text=mode==='edit'?await ui.ask('Revised message',source.text):source.text;
    const options={mode,text,sessionID:row.id,messageID:source.id,expectedRevision,operationID:randomUUID()};
    if(mode==='rewind'&&row.workspacePath){
      const choice=await ui.choose('Rewind',['Conversation only','Preview and restore files only','Conversation and files']);
      if(choice){
        const restore=await ctx.restore(source.operationID);
        if(choice===1)return ui.view('Restore result',await ctx.workspace('restore.apply',restore));
        options.restore=restore;
      }
    } else if(['edit','regenerate'].includes(mode))options.draftOnly=!!await ui.choose('New branch',['Send now','Save as draft']);
    await act('conversation.revise',options);
    if(ctx.row.fork?.rewindDraft)ui.set(ctx.row.fork.rewindDraft);
  }
  async function tasks(title){
    if(!title) {
      const t=ctx.task;
      return menu('Side tasks',[
        ['New side task',async()=>tasks(await ui.ask('Side task goal'))],
        t&&['Back to conversation',()=>act('task.closePane')],
        t&&['Intervene',()=>act('task.intervene',{id:t.id})],
        t&&['End and summarize',()=>act('task.end',{id:t.id})],
        ...ctx.s.sideTasks.map(t=>[t.title,()=>act('task.select',{id:t.id}),t.state]),
      ]);
    }
    return act('task.start',{sessionID:session().id,title});
  }
  function currentTask(action){
    if(!ctx.task)throw Error('Select a side task with /tasks');
    return act('task.'+action,{id:ctx.task.id});
  }
  async function review(requests,title){
    if(!requests.length)return ui.status('No pending '+title.toLowerCase());
    return answer(requests.length===1?requests[0]:await pick(title,requests,r=>r.command||r.questions[0].question));
  }
  const commands={
    ...Object.fromEntries(['edit','regenerate','rewind','resend'].map(mode=>
      [mode,[mode[0].toUpperCase()+mode.slice(1)+' a conversation turn',()=>revise(mode)]])),
    approvals:['Review waiting commands',()=>review(ctx.s.pendingApprovals,'Approvals')],
    questions:['Answer waiting questions',()=>review(ctx.s.pendingQuestions,'Questions')],
    task:['Start a side task',async title=>tasks(title||await ui.ask('Side task goal'))],
    intervene:['Guide the selected side task',()=>currentTask('intervene')],
    'end-task':['End and summarize the selected task',()=>currentTask('end')],

    new:['Start work in this directory',async path=>{
      await act('session.new');await ctx.bind(path||process.cwd());
    }],
    sessions:['Resume or restore a conversation',sessions],
    find:['Search conversation text',async query=>{
      const term=(query||await ui.ask('Search conversations')).toLowerCase();
      const matches=ctx.s.sessions.filter(r=>!r.archived).flatMap(r=>visible(r)
        .filter(m=>m.text?.toLowerCase().includes(term)).map(m=>({m,r})));
      const {m,r}=await pick('Matches',matches,({m,r})=>({label:r.title,detail:m.text}));
      await ui.view(r.title,m.text);
      await act('session.select',{id:r.id});
    }],
    messages:['Read or reuse a message',async()=>{
      const messages=ctx.task?.transcript||visible(session());
      const m=await pick('Transcript',messages.slice().reverse(),m=>({label:m.role,detail:m.text}));
      await menu(m.role+(m.timestampMs?' · '+new Date(m.timestampMs).toLocaleString():''),[
        ['Read',()=>ui.view(m.role,m.text)],['Copy to draft',()=>ui.set(m.text)],
      ]);
    }],
    workspace:['Choose a project directory',async path=>ctx.bind(path||await host.workspace())],
    attach:['Add a file path to the next message',async path=>{
      if(session().textOnly)throw Error('Open a work conversation to attach files');
      const files=ctx.draft.files;
      if(!path&&files.length){
        const i=await ui.choose('Attachments',['Add file',...files.map(f=>'Remove '+f.name)]);
        if(i){files.splice(i-1,1);return;}
      }
      const input=path||await ui.ask('File path · shared with the model on send');
      const target=localPath(input)||resolve(input);
      const result=await new PastedFiles().read({paths:[target]});
      if(!Array.isArray(result)||files.length>=8)throw Error('Choose up to eight local files');
      files.push(result[0]);
    }],
    requests:['Approvals and questions',async()=>answer(await pick('Waiting for you',requests(),r=>r.command||r.questions[0].question))],
    stop:['Interrupt this turn',async()=>{
      if(ctx.task&&ctx.s.pendingQuestions.some(q=>q.gatewaySessionID===ctx.task.id)){
        const id=ctx.s.pendingQuestions.find(q=>q.gatewaySessionID===ctx.task.id).id;
        return act('clarify.cancel',{id,sessionID:ctx.task.id});
      }
      if(!ctx.job)throw Error('No active turn');
      return act('conversation.cancel',{sessionID:session().id,operationID:ctx.job.id});
    }],
    steer:['Guide a running turn',async text=>{
      if(!ctx.job?.canSteer)throw Error('This turn cannot accept steering yet');
      await act('message.steer',{sessionID:session().id,operationID:ctx.job.id,itemID:randomUUID(),text:text||await ui.ask('Steering instruction')});
    }],
    queue:['Pause, edit or reorder follow-ups',queue],
    tasks:['Start or manage a side task',tasks],
    back:['Return to the main conversation',()=>act('task.closePane')],
    plan:['Current plan',()=>ui.view('Plan',ctx.s.plans[ctx.task?.id||session().id]?.todos.map(t=>t.status+'  '+t.content).join('\n')||'No plan yet')],
    activity:['Tool use, progress and context',()=>{
      const id=ctx.task?.id||session().id;
      const status=ctx.s.runtimeStatuses[id],usage=ctx.s.contextUsage[id];
      const tools=ctx.s.activities.filter(a=>a.sessionID===id);
      const lines=[status?.active&&[status.phase,status.detail,status.subject].filter(Boolean).join(' · '),
        usage&&usage.used+' / '+usage.limit+' context tokens',
        ...((ctx.job?.steers||[]).map(s=>'Steer · '+s.status+' · '+s.text)),
        ...tools.map(a=>[a.state==='running'&&!status?.active?'interrupted':a.state,a.tool,a.subject].filter(Boolean).join('   '))];
      return ui.view('Activity · newest first',lines.filter(Boolean).join('\n')||'No activity yet');
    }],
    revise:['Edit, regenerate, resend or rewind',()=>revise()],
    branch:['Branch at an assistant reply',async()=>{
      const row=session(),expectedRevision=row.transcriptRevision;
      const m=await pick('Branch at',visible(row).filter(m=>m.canonicalAnchor?.conversationID===row.id).reverse(),m=>m.text);
      return act('conversation.hatch',{operationID:randomUUID(),parentSessionID:row.id,parentMessageID:m.id,expectedRevision,title:await ui.ask('Branch title')});
    }],
    summary:['Generate or attach a branch summary',async()=>{
      const row=session(),sessionID=row.id;
      const parent=ctx.s.sessions.find(r=>r.id===(row.fork?.parentSessionID||row.canonicalParentID));
      if(!parent)throw Error('Open a branch to summarize it');
      return menu('Branch summary',[
        ['Generate',()=>act('conversation.summary.generate',{sessionID})],
        ...ctx.s.conversationIntents.filter(i=>i.conversationID===sessionID&&i.purpose==='summary'&&i.status==='complete').map(i=>
          ['Attach to '+parent.title,async()=>{
            await ui.confirm(i.text);
            return act('conversation.summary.attach',{sessionID,parentID:parent.id,targetRevision:parent.transcriptRevision,operationID:randomUUID(),summaryOperationID:i.id});
          },i.text]),
      ]);
    }],
    recover:['Check interrupted operations',async()=>{
      const job=await pick('Unresolved operations',ctx.s.conversationIntents.filter(pending),i=>i.kind+' · '+i.status+' · '+i.id);
      const payload={sessionID:job.conversationID,operationID:job.id};
      return menu('Recovery',[
        ['Check status',()=>act('conversation.reconcile',payload)],
        job.kind==='submit'&&['Cancel',()=>act('conversation.cancel',payload)],
        job.kind==='submit'&&['Restart runtime',async()=>{await ui.confirm('Interrupt all work and restart the runtime?');await act('runtime.restart',payload);}],
      ]);
    }],
    rename:['Rename this conversation',async title=>act('session.rename',{id:session().id,title:title||await ui.ask('Title',session().title)})],
  };
  for(const [key,name,label] of [['pin','pin','Toggle pin'],['duplicate','duplicate','Copy conversation'],['export','export','Save Markdown'],
    ['archive','archive','Archive conversation'],['close','closeTab','Close tab'],['delete','delete','Delete conversation']]){
    commands[key]=[label,async()=>{
      const {id,title}=session();
      if(key==='delete')await ui.confirm('Delete '+title+' and its side tasks?');
      return act('session.'+name,{id});
    }];
  }
  return commands;
}
module.exports={work};
