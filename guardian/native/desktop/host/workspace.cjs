'use strict';
const {randomUUID}=require('node:crypto');
const {realpath,lstat,rm}=require('node:fs/promises');
const {resolve,relative,sep,isAbsolute,dirname,basename}=require('node:path');
const {tmpdir}=require('node:os');
const {session,demand}=require('./storage.cjs');

const allowed = new Set(['list','read','search','changes','outputs','locate','history','experience','history.clear',
  'worktree','restore.preview','restore.apply','restore.undo','reveal','edit','subagents','download']);
const exclusive = new Set(['history.clear','worktree','restore.apply','restore.undo']);

function projectRow(app,id,readOnly = false) {
  app.canWork();
  const row=app.turns.row(id);
  demand(row.id===app.history.selectedSessionID && !row.textOnly && !row.repairTicketID,'changed');
  if (!readOnly) demand(row.workspacePath && isAbsolute(row.workspacePath) && !(!row.canonicalBinding && row.fork),'unavailable');
  if (row.logicalSessionID) demand(row.syncAccountID === app.account?.account_id && !app.ui.agrippa.upgrade_required,'unavailable');
  return row;
}

async function checkedFile(root,path) {
  const target=resolve(root,path);
  const child=relative(root,target);
  demand(child && child!=='..' && !child.startsWith('..'+sep) && !isAbsolute(child),'path');
  demand(await realpath(target)===target && (await lstat(target)).isFile(),'path');
  return target;
}

class Workspace {
  constructor(app) {
    this.app=app;
    this.writes=new Set();
  }

  async request(input) {
    const {sessionID:id,method,params={}}=input || {};
    const app=this.app;
    const write=exclusive.has(method) || method==='experience' && params?.action!=='list';
    let locked;
    try {
      demand(allowed.has(method) && params && typeof params==='object' && !Array.isArray(params) &&
        !Object.hasOwn(params,'conversation_id'),'invalid');
      if (method==='experience') demand(app.data.capabilities.memory,'unavailable');
      const row=projectRow(app,id,true);
      const root=row.workspacePath;
      const turns=app.turns;
      const stage=method==='download';
      const artifact=typeof params.path==='string' && params.path.startsWith('artifact:');
      demand(!artifact || stage || method==='read','invalid');
      const readOnly=artifact || method==='subagents' || !root && ['list','search','read','download'].includes(method);
      const valid=()=>demand((method!=='experience' || app.data.capabilities.memory) && app.turns===turns && projectRow(app,id,readOnly)===row && row.workspacePath===root,'changed');
      valid();
      if (readOnly) {
        if (method==='subagents' && !row.canonicalBinding) return {conversation_id:id,subagents:[],messages:[],truncated:false};
        const runtime=await app.runtime();
        valid();
        const reply=await runtime.call('agrippa.workspace.'+(method==='subagents'?method:(artifact?'artifact.':'home.')+(stage?'stage':method)),
          {...params,conversation_id:id});
        if (stage) return await this.download(id,params,reply,valid);
        valid();
        demand(runtime===app.engine && reply?.conversation_id===id,'changed');
        return reply;
      }
      if (write) {
        demand(!this.writes.has(root) && !app.history.sessions.some(s=>s.workspacePath===root && turns.busy(s.id)),'busy');
        this.writes.add(root);
        locked=root;
      }
      const runtime=await app.runtime();
      valid();
      if (![...turns.runtimeIDs.values()].includes(id)) {
        await turns.open(runtime,row,row.messages);
        valid();
      }
      const external=method==='reveal' || method==='edit';
      const reply=await runtime.call('agrippa.workspace.'+(stage?'stage':external?'read':method),
        {...params,conversation_id:id});
      if (stage) return await this.download(id,params,reply,valid);
      valid();
      demand(runtime===app.engine && reply?.conversation_id===id,'changed');
      if (external) {
        demand(reply.path===params.path && (method==='reveal' || reply.kind==='text'),'path');
        const file=await checkedFile(root,reply.path);
        valid();
        await app.host.showFile(file,method);
        return {conversation_id:id};
      }
      if (method==='worktree') {
        demand(reply.source_path===root && typeof reply.branch==='string' && isAbsolute(reply.path) &&
          reply.path!==root && await realpath(reply.path)===reply.path,'changed');
        valid();
        const child={...session(reply.branch),workspacePath:reply.path,workspaceID:randomUUID()};
        app.add(child);
        app.commit();
        return {...reply,sessionID:child.id};
      }
      return reply;
    } catch(error) {
      const reason=error?.code==='project'?error.detail:error?.code;
      return {error:['path','busy','changed','git','invalid','expired','limit','storage'].includes(reason)?reason:'unavailable'};
    } finally {
      if(locked) this.writes.delete(locked);
    }
  }
  async download(id,params,reply,valid) {
    demand(reply?.conversation_id===id && reply.path===params.path && typeof reply.staged_file==='string','changed');
    const file=reply.staged_file, folder=dirname(file);
    const root=await realpath(tmpdir());
    demand(basename(folder).startsWith('agrippa-file-') && await realpath(dirname(folder))===root &&
      await realpath(file)===resolve(root,basename(folder),basename(file)) && (await lstat(file)).isFile(),'path');
    try {
      valid();
      await this.app.host.saveFile(file,basename(file));
      return {conversation_id:id};
    } finally { await rm(folder,{recursive:true,force:true}); }
  }

}
module.exports={Workspace,projectRow};
