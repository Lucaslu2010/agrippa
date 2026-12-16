'use strict';

const {randomUUID}=require('node:crypto');
const {spawn}=require('node:child_process');
const {hostname}=require('node:os');
const {dirname,join}=require('node:path');
const {realpathSync,statSync}=require('node:fs');
const {projectRow}=require('./workspace.cjs');
const {demand}=require('./storage.cjs');

const capacity=256*1024;
const chunkLimit=64*1024;

class Terminal {
  constructor(paths,env,owner,row) {
    this.id=randomUUID();
    this.sessionID=row.id;
    this.owner=owner;
    this.root=row.workspacePath;
    this.directory=realpathSync(this.root);
    demand(statSync(this.directory).isDirectory(),'path');
    this.chunks=[];
    this.length=0;
    this.dropped=false;
    const helper=join(dirname(paths.launch),'project-terminal.py');
    this.child=spawn(paths.python,['-ISBu',helper],{cwd:this.directory,env,
      windowsHide:true,stdio:['pipe','pipe','ignore']});
    this.child.stdin.on('error',()=>{});
    this.child.stdout.on('data',chunk=>this.append(chunk));
    this.child.on('error',()=>{this.code=126;});
    this.done=new Promise(resolve=>{
      this.child.once('close',code=>{this.code??=code ?? 1;resolve();});
    });
  }

  append(chunk) {
    this.length+=chunk.length;
    this.chunks.push(chunk);
    while(this.length>capacity) {
      this.dropped=true;
      const cut=Math.min(this.chunks[0].length,this.length-capacity);
      this.length-=cut;
      if(this.chunks[0].length===cut) this.chunks.shift();
      else this.chunks[0]=this.chunks[0].subarray(cut);
    }
  }

  poll() {
    const count=Math.min(chunkLimit,this.length);
    const output=Buffer.allocUnsafe(count);
    for(let offset=0;offset<count;) {
      const head=this.chunks[0], n=head.copy(output,offset);
      if (n===head.length) this.chunks.shift();
      else this.chunks[0]=head.subarray(n);
      offset+=n;
    }
    this.length-=count;
    const dropped=this.dropped;
    this.dropped=false;
    return {id:this.id,data:output.toString('base64'),dropped,more:this.length>0,
      exited:this.code!==undefined && !this.length,exitCode:this.code ?? null};
  }

  input(msg) {
    demand(this.code===undefined && this.child.stdin.writable,'closed');
    demand(this.child.stdin.writableLength<capacity,'busy');
    this.child.stdin.write(JSON.stringify(msg)+'\n');
    return {id:this.id};
  }

  async close() {
    if (this.child.stdin.writable) this.child.stdin.end();
    const timeout=setTimeout(()=>this.child.kill('SIGKILL'),2500);
    await this.done;
    clearTimeout(timeout);
  }
}

class ProjectTerminals {
  constructor(app,paths,env=process.env) {
    this.app=app;
    this.paths=paths;
    this.env=env;
    this.entries=new Map();
  }

  async request(input) {
    const {sessionID,op,id,rows,cols,data}=input || {};
    try {
      const row=projectRow(this.app,sessionID);
      const owner=this.app.ui.runtimeOwner;
      if (op==='open') {
        demand(this.entries.size<12,'limit');
        const term=new Terminal(this.paths,this.env,owner,row);
        this.entries.set(term.id,term);
        return {id:term.id,directory:term.directory,host:hostname()};
      }
      const term=this.entries.get(id);
      demand(term && term.sessionID===sessionID && term.owner===owner && term.root===row.workspacePath,'changed');
      if (op==='poll') return term.poll();
      if (op==='close') {
        this.entries.delete(id);
        await term.close();
        return {id};
      }
      if (op==='resize') {
        demand([rows,cols].every(x=>Number.isInteger(x) && x>0 && x<=1024));
        return term.input({op,rows,cols});
      }
      if(op==='write') {
        demand(typeof data==='string' && Buffer.byteLength(data)<=chunkLimit);
        return term.input({op,data});
      }
      if(op==='interrupt') return term.input({op});
      return {error:'invalid'};
    } catch(error) {
      return {error:['changed','closed','busy','limit','invalid','path'].includes(error.code)?error.code:'unavailable'};
    }
  }

  prune() {
    for(const [id,term] of this.entries) {
      if(term.owner===this.app.ui.runtimeOwner && this.app.history.sessions.some(row=>row.id===term.sessionID &&
        !row.archived && !row.textOnly && !row.repairTicketID && row.workspacePath===term.root)) continue;
      this.entries.delete(id);
      void term.close();
    }
  }

  async close() {
    const closing=[...this.entries.values()].map(entry=>entry.close());
    this.entries.clear();
    await Promise.all(closing);
  }
}
module.exports={ProjectTerminals};
