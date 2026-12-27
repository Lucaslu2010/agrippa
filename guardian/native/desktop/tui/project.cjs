'use strict';

const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {environment}=require('../host/transport.cjs');
const {projectRow}=require('../host/workspace.cjs');

function project(ctx){
  const {app,ui,menu,pick}=ctx;
  const workspace=ctx.workspace=async(method,params={})=>{
    ui.status('Opening '+method+'…');
    const result=await app.workspace({method,params,sessionID:ctx.s.selectedSessionID});
    ui.status('');
    if(result.error)throw Error(method+' · '+result.error);
    return result;
  };
  ctx.restore=async operation_id=>{
    const preview=await workspace('restore.preview',{operation_id});
    const paths=new Set(preview.files.filter(f=>f.restorable).map(f=>f.path));
    for(;;){
      const options=preview.files.filter(f=>f.restorable);
      if(!options.length)throw Error('No restorable files');
      const index=await ui.choose('Restore files',['Review selection',...options.map(f=>(paths.has(f.path)?'✓ ':'  ')+f.path)]);
      if(!index&&paths.size)break;
      if(!index)continue;
      const path=options[index-1].path;
      if(paths.has(path))paths.delete(path);else paths.add(path);
    }
    await ui.view('Selected files',[...paths].join('\n'));
    await ui.confirm('Restore '+paths.size+' selected files?');
    return {preview_id:preview.preview_id,paths:[...paths]};
  };
  async function file(path,version,direct){
    const params={path,...(version&&{version})};
    const actions=[
      ['Read',async()=>{
        let start_line=1;
        for(;;){
          const data=await workspace('read',{...params,start_line});
          await ui.view(path+' · '+start_line,data.text??data.kind);
          if(!data.text||!data.truncated||!await ui.choose('Read more?',['Close','Next page']))return;
          start_line+=data.text.split('\n').length;
        }
      }],
      ['Quote lines',async()=>{
        const start_line=Number(await ui.ask('First line','1'));
        const n=Number(await ui.ask('Line count','1'));
        const data=await workspace('read',{...params,start_line});
        if(!data.text||!Number.isInteger(n)||n<1)throw Error('Select text lines');
        ui.set(path+':'+start_line+'\n'+data.text.split('\n').slice(0,n).join('\n')+'\n');
      }],
      ['Add path to draft',()=>ui.set(path+' ')],
      ['Save a copy',()=>workspace('download',params)],
      ['Reveal in folder',()=>workspace('reveal',params)],
      ['Open in editor',()=>workspace('edit',params)],
    ];
    if(direct)return actions.find(([label])=>label===direct)[1]();
    return menu(path,actions);
  }
  async function files(path='',query){
    for(;;){
      const result=await workspace(query?'search':'list',query?{query}:{path});
      const items=result.entries.slice();
      if(path&&!query)items.unshift({path:path.split('/').slice(0,-1).join('/'),kind:'directory',name:'..'});
      const entry=await pick(query||path||'Files',items,e=>({label:(e.kind==='directory'?'▸ ':'  ')+(query?e.path:e.name),detail:e.kind}));
      if(entry.kind!=='directory')return file(entry.path);
      path=entry.path;query=null;
    }
  }
  async function changes(scope){
    if(!scope)scope=await pick('Changes',['turn','project','compare']);
    const params={scope};
    if(scope==='turn'){
      const turns=ctx.row.messages.filter(m=>m.role==='user'&&m.operationID).reverse();
      params.operation_id=(await pick('Choose turn',turns,m=>m.text)).operationID;
    }
    const data=await workspace('changes',params);
    const item=await pick('Changes · '+scope,data.files,f=>({label:f.path,detail:f.status}));
    const {diff}=await workspace('changes',{...params,path:item.path});
    await ui.view(item.path,diff||item.reason||'No text diff');
    await menu(item.path,[
      ['Close',()=>{}],['Open file',()=>file(item.path)],
      ['Comment on a line',async()=>{
        const line=await pick('Choose line',diff.split('\n').filter(Boolean));
        ui.set(item.path+'\n'+line+'\n'+await ui.ask('Comment'));
      }],
    ]);
  }
  async function terminal(){
    const row=projectRow(app.active,ctx.s.selectedSessionID);
    const win=process.platform==='win32';
    ui.suspended=true;ui.stop();
    try{
      const child=spawn(win?process.env.ComSpec||'cmd.exe':process.env.SHELL||'/bin/sh',[],
        {stdio:'inherit',cwd:row.workspacePath,env:environment()});
      await once(child,'exit');
    }finally{
      ui.suspended=false;
      ui.start();
    }
  }
  async function undo(info){
    if(!info.undo_id)throw Error('No restore to undo');
    await ui.confirm('Undo the last restore?');
    return ui.view('Undo',await workspace('restore.undo',{undo_id:info.undo_id}));
  }
  const shortcuts={read:'Read',quote:'Quote lines',copy:'Save a copy',reveal:'Reveal in folder',open:'Open in editor'};
  return {
    ...Object.fromEntries(Object.entries(shortcuts).map(([name,label])=>
      [name,[label+' · project path',async path=>file(path||await ui.ask('Project file path'),undefined,label)]])),
    diff:['Review project changes',()=>changes('project')],
    undo:['Undo the last file restore',async()=>undo(await workspace('history'))],
    files:['Browse project files',files],
    search:['Find a file',async query=>files('',query||await ui.ask('Find file'))],
    changes:['Review diffs and comment',changes],
    outputs:['Open or locate generated files',async()=>{
      const item=await pick('Outputs',(await workspace('outputs')).files,f=>f.path);
      if(item.available)return file(item.path,item.version);
      const copies=await workspace('locate',{operation_id:item.operation_id,path:item.path});
      const copy=await pick('Matching copies',copies.files,f=>f.path);
      return file(copy.path,copy.version);
    }],
    experience:['Review project notes and evidence',async()=>{
      const owner=ctx.connection.runtimeOwner,id=ctx.s.selectedSessionID;
      if(!ctx.s.capabilities.memory||!ctx.row?.workspacePath)throw Error('Open a project with memory enabled.');
      const {items}=await workspace('experience',{action:'list'});
      if(!items.length)return ui.status('No saved experience for this project.');
      const item=await pick('Project experience',items,i=>({label:i.title||i.session_id,
        detail:!i.enabled?'disabled':i.verified?'verified':'needs verification'}));
      const action=await pick(item.title||'Project experience',['View','Edit','Disable','Delete']);
      if(action==='View')return ui.view('Experience and source references',item);
      const params={session_id:item.session_id,version:item.version,action:action.toLowerCase()};
      if(action==='Edit'){
        params.text=await ui.ask('Edit note · requires fresh verification',item.text);
        if(!params.text.trim()||[...params.text].length>1600)throw Error('Enter 1 to 1600 characters.');
      }else await ui.confirm(action+' this experience?');
      if(ctx.connection.runtimeOwner!==owner||ctx.s.selectedSessionID!==id||!ctx.s.capabilities.memory)
        throw Error('Project or permission changed. Reopen /experience.');
      await workspace('experience',params);
      ui.status('Project experience updated');
    }],
    history:['File recovery and undo',async()=>{
      const info=await workspace('history');
      return menu('Recovery history',[
        ['View',()=>ui.view('History',info)],
        info.undo_id&&['Undo last restore',()=>undo(info)],
        ['Clear history',async()=>{
          await ui.confirm('Delete file recovery history?');return workspace('history.clear',{confirm:true});
        }],
      ]);
    }],
    worktree:['Create an independent Git worktree',async()=>{
      await ui.confirm('Create a worktree and open a conversation there?');await workspace('worktree');
    }],
    agents:['See delegated work',async()=>ui.view('Subagents',await workspace('subagents'))],
    terminal:['Project shell · exit to return',terminal],
    browser:['Open a URL in your browser',async url=>ctx.open(url||await ui.ask('Page URL'))],
  };
}
module.exports={project};
