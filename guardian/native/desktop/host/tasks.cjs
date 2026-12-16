'use strict';

const {join} = require('node:path');
const {randomUUID} = require('node:crypto');
const {demand,fault,privateDir} = require('./storage.cjs');
const {complete,setReplyText,userText,revision} = require('./conversations.cjs');
const {routes} = require('./providers.cjs');
const {history} = require('./companion.cjs');
const {select} = require('./library.cjs');

const working = ['running','intervened','ending','summarizing'];

class Tasks {
  constructor(app) {
    this.app = app;
    this.active = new Map();
  }
  action(action,p) {
    const app = this.app;
    const h = app.history;
    if (action === 'task.closePane') {
      h.selectedSideTaskID = null;
      return app.commit();
    }
    if (action === 'task.start') {
      const parent = app.turns.row(p.sessionID);
      demand(parent.id === h.selectedSessionID && !parent.fork && !parent.textOnly && !parent.repairTicketID,'changed');
      if (routes(app.data).execution.length) app.providers.ready();
      const item = {id:randomUUID(),title:userText(p.title,2048),sessionID:parent.id,
        messages:[],seed:history(parent).slice(-16),state:'needs model'};
      h.sideTasks.unshift(item);
      h.selectedSideTaskID = item.id;
      if (!routes(app.data).execution.length) return app.commit();
      return this.run(item,item.title);
    }
    const task = h.sideTasks.find(v=>v.id === p.id);
    demand(task,'changed');
    app.turns.row(task.sessionID);
    if (action === 'task.select') {
      select(h,task.sessionID);
      h.selectedSideTaskID = task.id;
      return app.commit();
    }
    demand(h.selectedSessionID === task.sessionID,'changed');
    switch (action) {
      case 'task.message':
        demand(!working.includes(task.state) && task.state !== 'merged','busy');
        return this.run(task,userText(p.text));
      case 'task.intervene':
        demand(task.state === 'running','changed');
        task.state = 'intervened';
        return app.commit();
      case 'task.end':
        if (['running','intervened'].includes(task.state)) {
          task.state = 'ending';
          return app.commit();
        }
        demand(task.state === 'completed','changed');
        return this.summarize(task);
      default: throw fault('invalid');
    }
  }
  summarize(task) {
    this.run(task,this.app.t('Write a concise handoff to the parent conversation with your conclusions, relevant evidence and any remaining work.',
      '请为原对话写一段简短的交接摘要，包含结论、相关证据和待办事项。'),true);
  }
  repair(row,text) {
    demand(!this.app.ui.agrippa.upgrade_required,'upgrade');
    demand(this.app.account && !this.app.turns.busy(row.id),'busy');
    this.run(row,userText(text));
  }
  run(item,text,summary = false) {
    const app = this.app;
    app.providers.ready();
    demand(!this.active.has(item.id),'busy');
    if (!item.repairTicketID) item.state = summary ? 'summarizing':'running';
    const reply = {...complete('assistant',''),completion:'streaming'};
    item.messages.push(summary ? complete('system',text) : complete('user',text,Date.now()),reply);
    const job = {item,reply,summary};
    this.active.set(item.id,job);
    app.progress(item.id,'thinking');
    app.commit();
    void this.submit(job,text).catch(error=>{
      if (!this.active.has(item.id)) return;
      this.finish(job,false);
      app.report('task.message',error);
    });
  }
  async submit({item},text) {
    const app = this.app;
    const runtime = await app.runtime();
    let sid = [...app.turns.runtimeIDs.entries()].find(([,id])=>id === item.id)?.[0];
    if (!sid) {
      let opened;
      if (item.repairTicketID) {
        opened = await runtime.call('guardian.repair',{ticket_id:item.repairTicketID});
        demand(item.id === opened.logical_session_id,'changed');
      } else if (item.storedID) {
        opened = await runtime.call('session.resume',{session_id:item.storedID,source:'guardian_side_task',eager_build:true});
      } else {
        const cwd = join(app.home,'tasks',item.id);
        privateDir(cwd);
        opened = await runtime.call('session.create',{cwd,title:item.title,source:'guardian_side_task',
          messages:item.seed.map(m=>({role:m.role,content:m.text}))});
        demand(opened.stored_session_id,'runtime');
        item.storedID = opened.stored_session_id;
        item.seed = [];
      }
      sid = opened.session_id;
      app.turns.bind(item.id,sid,opened);
      app.commit();
    }
    await runtime.call('prompt.submit',{session_id:sid,text});
  }
  update({type,session_id,payload = {}}) {
    const app = this.app;
    const id = app.turns.runtimeIDs.get(session_id);
    const job = this.active.get(id);
    if (!job) return false;
    if (type === 'message.delta' && typeof payload.text === 'string') {
      const firstText = setReplyText(job.reply,job.reply.text + payload.text);
      app.progress(id,'writing');
      if (firstText) app.commit();
    } else if (type === 'tool.start') app.toolProgress(id,payload);
    else if (type === 'message.complete' || type === 'error') {
      if (type === 'message.complete' && typeof payload.text === 'string') setReplyText(job.reply,payload.text);
      this.finish(job,type === 'message.complete' && payload.status === 'complete' && !!job.reply.text.trim());
    }
    return true;
  }
  finish({item,reply,summary},ok) {
    const app = this.app;
    this.active.delete(item.id);
    const merge = item.state === 'ending' && ok;
    reply.completion = ok ? 'complete' : 'interrupted';
    app.done(item.id,ok);
    if (item.repairTicketID) revision(item);
    else if (!summary) item.state = ok ? 'completed':'failed';
    else if (ok) {
      const parent = app.turns.row(item.sessionID);
      const note = complete('system',app.t('Side task','子任务') + ' · ' + item.title + '\n\n' + reply.text);
      parent.messages.push({...note,handoff:true});
      revision(parent);
      item.state = 'merged';
    } else item.state = 'completed';
    app.commit();
    if (merge) this.summarize(item);
  }
  disconnected() {
    for (const job of this.active.values()) this.finish(job,false);
  }
}
module.exports = {Tasks};
