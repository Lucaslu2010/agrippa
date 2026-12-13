'use strict';

const {randomUUID} = require('node:crypto');
const {join} = require('node:path');
const {demand, fault, session, privateDir} = require('./storage.cjs');

const complete = (role,text) => ({id:randomUUID(), role, text, completion:'complete'});
const pending = item => !['complete','failed'].includes(item.status);
const unresolved = (history,id) => history.conversationIntents.some(item =>
  pending(item) && (item.conversationID === id || item.parentID === id));
const visible = row => [...(row.fork?.inheritedMessages || []),...row.messages];
const revision = row => { row.transcriptRevision = randomUUID(); };
const newID = id => typeof id === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
const userText = (text,limit = 65536) => {
  demand(typeof text === 'string' && text.trim() && Buffer.byteLength(text.trim()) <= limit,'text');
  return text.trim();
};
function formatMarkdown(row) {
  const title = row.title.replace(/[\r\n]+/g,' ');
  return '# ' + title + '\n\n' + visible(row).filter(m => m.text).map(m =>
    '## ' + ({assistant:'Agrippa',user:'User',system:'Note'}[m.role] || 'Note') + '\n\n' + m.text).join('\n\n') + '\n';
}

function editQueue(row,action,payload,history) {
  const queue = row.followUps;
  const index = queue.items.findIndex(x => x.id === payload.itemID);
  if (action === 'message.queue') {
    const current = history.conversationIntents.find(i => i.conversationID === row.id && i.id === payload.after);
    demand(!row.textOnly && current?.kind === 'submit' && current.purpose === 'normal' &&
      ['pending','running'].includes(current.status), 'changed');
    demand(newID(payload.itemID) && !history.conversationIntents.some(i => i.id === payload.itemID) &&
      !history.sessions.some(s => s.followUps.items.some(i => i.id === payload.itemID)), 'changed');
    demand(queue.items.length < 8,'queue');
    const text = userText(payload.text);
    queue.after = !queue.items.length || queue.after === current.id ? current.id : null;
    queue.items.push({id:payload.itemID,text});
    return;
  }
  demand(index >= 0,'changed');
  switch (action) {
    case 'queue.pause': queue.after = null; break;
    case 'queue.edit':
      queue.items[index].text = userText(payload.text);
      queue.after = null;
      break;
    case 'queue.remove':
      queue.items.splice(index,1);
      if (!queue.items.length) queue.after = null;
      break;
    default: throw fault('invalid');
  }
}

class Conversations {
  constructor(desktop) {
    this.app = desktop;
    this.runtimeIDs = new Map();
    this.executing = new Map();
    this.checks = new Map();
  }
  get history() { return this.app.history; }
  row(id) {
    const row = this.history.sessions.find(s => s.id === id);
    demand(row && !row.archived,'changed');
    return row;
  }
  busy(id) {
    return unresolved(this.history,id) || this.app.statuses[id]?.active ||
      this.history.sideTasks.some(t => t.sessionID === id && ['running','intervened','ending','summarizing'].includes(t.state));
  }
  ready(row) {
    this.app.canWork();
    demand(!row.archived && !this.busy(row.id),'busy');
    this.app.providers.ready();
    if (row.logicalSessionID) demand(row.syncAccountID === this.app.account?.account_id,'offline');
    demand(!row.repairTicketID && (!row.fork || row.canonicalBinding),'invalid');
  }
  bind(id,sid) {
    demand(typeof sid === 'string' && sid,'runtime');
    for (const [key,value] of this.runtimeIDs) if (value === id) this.runtimeIDs.delete(key);
    this.runtimeIDs.set(sid,id);
  }
  async open(runtime,row,seed = []) {
    const directory = row.workspacePath || join(this.app.home,'scratch',row.id);
    if (!row.workspacePath) privateDir(directory);
    const params = {conversation_id:row.id,title:[...row.title].slice(0,200).join(''),cwd:directory,require_existing:!!row.canonicalBinding};
    if (!row.canonicalBinding) params.messages = seed.filter(m => m.completion === 'complete' &&
      ['user','assistant'].includes(m.role) && m.text?.trim()).map(m => ({role:m.role,content:m.text}));
    const result = await runtime.call('agrippa.conversation.open',params);
    demand(result.conversation_id === row.id && result.stored_session_id,'runtime');
    this.bind(row.id,result.session_id);
    row.canonicalBinding = {storedSessionID:result.stored_session_id};
    this.app.commit();
  }
  saveIntent(values) {
    const all = this.history.conversationIntents;
    demand(all.length < 4096 && newID(values.id) && !all.some(i => i.id === values.id),'changed');
    const job = {status:'pending',...values};
    all.push(job);
    return job;
  }
  queue(row,action,payload) {
    demand(row.id === this.history.selectedSessionID, 'changed');
    if (action === 'queue.resume') {
      const first = row.followUps.items[0];
      demand(first && !row.followUps.after && payload.itemID === first.id, 'changed');
      this.submit(row,first.text,'normal',first.id);
    } else {
      editQueue(row,action,payload,this.history);
      this.app.commit();
    }
  }

  submit(row,value,purpose = 'normal',queued) {
    this.ready(row);
    demand(!row.textOnly,'invalid');
    const text = userText(value);
    const queue = row.followUps;
    demand(queued ? queue.items[0]?.id === queued && queue.items[0].text === text : !queue.items.length,'paused');
    const seed = row.messages.slice();
    const reply = {...complete('assistant',''),completion:'streaming'};
    const id = queued || randomUUID();
    const handoffs = row.messages.filter(m => m.handoff);
    const job = this.saveIntent({id,kind:'submit',purpose,conversationID:row.id,messageID:reply.id});
    const prompt = handoffs.length ? 'Side-task summaries for context only:\n' + handoffs.map(m=>m.text).join('\n') +
      '\n\nCurrent user message:\n' + text : text;
    for (const note of handoffs) delete note.handoff;
    if (queued) {
      queue.items.shift();
      queue.after = queue.items.length ? id : null;
    }
    if (!row.messages.length && !row.fork && row.untitled) {
      row.title = [...text.replace(/\s+/g,' ')].slice(0,50).join('');
      row.untitled = false;
    }
    row.messages.push(complete('user',text),reply);
    revision(row);
    this.app.progress(row.id,this.app.engine ? 'thinking' : 'starting');
    this.app.commit(); // Never send a prompt before its local intent is durable.
    const {memory,skills} = this.app.data.capabilities;
    const context = row.fork || row.canonicalParentID || purpose !== 'normal' ? undefined : {
      memory:memory ? this.history.memories.slice(0,200).map(item=>item.text) : [],
      skills:skills ? this.history.skills.filter(item=>item.enabled).slice(0,200).map(item=>item.name + '\n' + item.content) : [],
    };
    void this.execute(job,row,seed,prompt,context);
  }

  async execute(job,row,seed,text,context) {
    let sent = false;
    try {
      const runtime = await this.app.runtime();
      if (job.status === 'cancel_requested') return this.finish(job,'failed');
      await this.open(runtime,row,seed);
      if (job.status === 'cancel_requested') return this.finish(job,'failed');
      this.app.progress(row.id,'thinking');
      this.executing.set(row.id,job);
      sent = true;
      const receipt = await runtime.call('agrippa.conversation.submit',{
        conversation_id:row.id, operation_id:job.id, purpose:job.purpose, text,desktop_context:context,
      });
      if (pending(job)) this.accept(job,receipt);
    } catch (e) {
      if (!this.app.store.locked && pending(job)) {
        this.finish(job,sent ? 'unknown':'failed');
        this.app.report('conversation',e);
      }
    }
  }

  async hatch(request) {
    const parent = this.row(request.parentSessionID);
    this.ready(parent);
    demand(!parent.textOnly && parent.transcriptRevision === request.expectedRevision, 'changed');
    const list = visible(parent);
    const index = list.findIndex(m => m.id === request.parentMessageID);
    const message = list[index];
    demand(message?.role === 'assistant' && message.canonicalAnchor?.conversationID === parent.id &&
      list.slice(0,index+1).every(m => m.completion === 'complete'), 'changed');
    const title = [...userText(request.title,1000)].slice(0,200).join('');
    const child = randomUUID();
    const job = this.saveIntent({id:request.operationID, kind:'hatch',conversationID:child,parentID:parent.id,
      hatchRequest:{operationID:request.operationID,parentSessionID:parent.id,parentMessageID:message.id,
        expectedRevision:parent.transcriptRevision,title}});
    this.app.commit();
    await this.perform(job,'hatch',{parent_conversation_id:parent.id,child_conversation_id:child,
      anchor_id:message.canonicalAnchor.anchorID,title});
  }

  async attach(request) {
    const child = this.row(request.sessionID);
    const parent = this.row(request.parentID);
    demand(!this.busy(child.id) && !this.busy(parent.id) && parent.transcriptRevision === request.targetRevision &&
      (child.fork?.parentSessionID || child.canonicalParentID) === parent.id,'changed');
    const summary = this.history.conversationIntents.find(i => i.id === request.summaryOperationID);
    demand(summary && summary.conversationID === child.id && summary.purpose === 'summary' &&
      summary.status === 'complete' && !this.history.conversationIntents.some(i =>
        i.summaryOperationID === summary.id && i.status !== 'failed'), 'changed');
    const job = this.saveIntent({id:request.operationID,kind:'summaryAttach',parentID:parent.id,
      conversationID:child.id,summaryOperationID:summary.id});
    this.app.commit();
    await this.perform(job,'summary.attach',{parent_conversation_id:parent.id,child_conversation_id:child.id,
      summary_operation_id:summary.id});
  }
  async perform(job,method,fields) {
    let sent = false;
    try {
      const runtime = await this.app.runtime();
      sent = true;
      this.accept(job,await runtime.call('agrippa.conversation.' + method,{...fields, operation_id:job.id}));
    } catch (e) {
      if (pending(job)) this.finish(job,sent ? 'unknown':'failed');
      throw e;
    }
  }
  async cancel(payload) {
    const job = this.history.conversationIntents.find(i => i.id === payload.operationID);
    demand(job?.kind === 'submit' && pending(job) && job.conversationID === payload.sessionID,'changed');
    this.row(job.conversationID).followUps.after = null;
    const beforeSubmit = job.status === 'pending' && !this.executing.has(job.conversationID);
    job.status = 'cancel_requested';
    this.app.commit();
    if (!beforeSubmit) await this.perform(job,'cancel',{conversation_id:job.conversationID});
  }
  async reconcile(id) {
    const job = this.history.conversationIntents.find(i => i.id === id);
    if (!job || !pending(job) || this.checks.has(id)) return;
    this.checks.set(id,true);
    try { await this.perform(job,'operation',{}); }
    finally { this.checks.delete(id); }
  }

  accept(job,result) {
    if (!pending(job) || !this.history.conversationIntents.includes(job)) return;
    const target = job.kind === 'summaryAttach' ? job.parentID : job.conversationID;
    const kind = job.kind === 'summaryAttach' ? 'summary.attach' : job.kind;
    demand(result.operation_id === job.id,'operation');
    if (result.status === 'not_found') return this.finish(job,'failed');
    demand(result.kind === kind && result.conversation_id === target,'operation');
    if (['running','cancel_requested'].includes(result.status)) {
      if (job.status !== 'cancel_requested') job.status = result.status;
      this.app.commit();
      return;
    }
    if (result.status !== 'complete') return this.finish(job,result.status === 'failed' ? 'failed':'unknown');
    if (kind === 'hatch') {
      const parent = this.row(job.parentID);
      const request = job.hatchRequest;
      const list = visible(parent);
      const index = list.findIndex(m => m.id === request.parentMessageID);
      demand(parent.transcriptRevision === request.expectedRevision && index >= 0,'changed');
      const child = session(request.title,job.conversationID);
      child.workspacePath = parent.workspacePath;
      child.workspaceID = parent.workspaceID;
      child.canonicalBinding = {};
      child.fork = {parentSessionID:parent.id,parentMessageID:request.parentMessageID,
        inheritedMessages:structuredClone(list.slice(0,index+1))};
      this.history.hatchReceipts.push({request, childSessionID:child.id,state:'created'});
      this.app.add(child);
    } else if (kind === 'summary.attach') {
      const parent = this.row(job.parentID);
      demand(typeof result.text === 'string','operation');
      parent.messages.push(complete('system',this.app.t('Confirmed branch summary for your next turn','下一轮会带入已确认的分支摘要') + '\n\n' + result.text));
      revision(parent);
    }
    this.finish(job,'complete',result);
  }

  finish(job,status,result = {}) {
    if (!pending(job) || !this.history.conversationIntents.includes(job)) return;
    const row = job.kind === 'submit' && this.row(job.conversationID);
    const cancelled = job.status === 'cancel_requested';
    if (row && status === 'complete') demand(typeof result.text === 'string','operation');
    job.status = status;
    let next;
    if (row) {
      const reply = row.messages.find(m => m.id === job.messageID);
      const accepted = status === 'complete';
      if (accepted) {
        reply.text = result.text;
        reply.completion = 'complete';
        if (job.purpose === 'summary') job.text = result.text;
        if (result.anchor_id) reply.canonicalAnchor = {anchorID:result.anchor_id,conversationID:row.id,operationID:job.id};
      } else reply.completion = 'interrupted';
      revision(row);
      if (accepted && !cancelled && reply.canonicalAnchor && row.followUps.after === job.id)
        next = row.followUps.items[0];
      row.followUps.after = null;
      this.executing.delete(row.id);
      this.app.done(row.id,accepted);
    }
    this.app.commit(); // Crash between receipts always leaves follow-ups paused.
    if (next) this.submit(row,next.text,'normal',next.id);
  }
  update({session_id:sid,type,payload = {}}) {
    const id = this.runtimeIDs.get(sid);
    if (!id) return false;
    if (type === 'request.cancel') this.app.removeApproval(payload.id);
    const job = this.executing.get(id);
    if (!job) return false;
    if (type === 'message.delta' && typeof payload.text === 'string') {
      const row = this.row(id);
      const message = row.messages.find(m => m.id === job.messageID);
      message.text += payload.text;
      this.app.progress(id,'writing');
    } else if (['tool.start','tool.generating'].includes(type)) {
      this.app.progress(id,'tool',String(payload.name || payload.tool || '').slice(0,160));
    } else if (['message.complete','error'].includes(type)) {
      // A matching durable receipt, never the last stream delta, releases a queue.
      void this.reconcile(job.id).catch(e => this.app.report('conversation',e));
    }
    return true;
  }
  disconnected() {
    this.runtimeIDs.clear();
    for (const job of this.executing.values()) this.finish(job,'unknown');
    this.executing.clear();
  }
}

module.exports = {Conversations,complete,visible,userText,revision,pending,newID,formatMarkdown,editQueue};
