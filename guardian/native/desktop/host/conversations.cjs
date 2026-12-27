'use strict';

const {isDeepStrictEqual} = require('node:util');
const {references,verifyFiles} = require('./pasted-files.cjs');
const {revisionRequest,updateSteers,itemAvailable,turnSelection,turnSources} = require('./turn-actions.cjs');
const {randomUUID} = require('node:crypto');
const {demand, fault, session} = require('./storage.cjs');
const {assignAutomaticTitle} = require('./titles.cjs');

const complete = (role,text,timestampMs) => ({id:randomUUID(), role, text, completion:'complete',
  ...(timestampMs != null && {timestampMs})});

function setReplyText(reply,text) {
  reply.text = text;
  if (reply.timestampMs != null || !text.trim()) return false;
  reply.timestampMs = Date.now();
  return true;
}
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
      pending(current), 'changed');
    demand(newID(payload.itemID) && itemAvailable(history,payload.itemID),'changed');
    demand(queue.items.length < 8,'queue');
    const text = userText(payload.text);
    const attachments = references(text,payload.attachments);
    const contextSelection = turnSelection(payload.contextSelection);
    queue.after = ['pending','running'].includes(current.status) && (!queue.items.length || queue.after === current.id) ? current.id : null;
    queue.items.push({id:payload.itemID,text,...(attachments.length && {attachments}),...(contextSelection && {contextSelection})});
    return;
  }
  demand(index >= 0,'changed');
  switch (action) {
    case 'queue.pause': queue.after = null; break;
    case 'queue.edit':
      queue.items[index].text = userText(payload.text);
      if (queue.items[index].attachments)
        queue.items[index].attachments = queue.items[index].attachments.filter(file=>queue.items[index].text.includes(file.path));
      queue.after = null;
      break;
    case 'queue.move': {
      const to = index + payload.direction;
      demand([-1,1].includes(payload.direction) && to >= 0 && to < queue.items.length,'changed');
      [queue.items[index],queue.items[to]] = [queue.items[to],queue.items[index]];
      break;
    }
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
      this.app.project?.writes.has(this.history.sessions.find(row=>row.id===id)?.workspacePath) ||
      this.history.sideTasks.some(t => t.sessionID === id && ['running','intervened','ending','summarizing'].includes(t.state));
  }
  ready(row) {
    this.app.canWork();
    demand(!row.archived && !this.busy(row.id),'busy');
    this.app.providers.ready();
    if (row.syncAccountID) demand(!this.app.ui.agrippa.upgrade_required,'upgrade');
    if (row.logicalSessionID) demand(row.syncAccountID && row.syncAccountID === this.app.account?.account_id,'offline');
    if (row.logicalSessionID) this.app.network.workspaces.requireOwner(row);
    demand(!row.repairTicketID && (!row.fork || row.canonicalBinding),'invalid');
  }
  bind(id,sid,snapshot) {
    demand(typeof sid === 'string' && sid,'runtime');
    for (const [key,value] of this.runtimeIDs) if (value === id && key !== sid) {
      this.runtimeIDs.delete(key);
      this.app.interactions.unbind(id);
    }
    const old = this.runtimeIDs.get(sid);
    if (old && old !== id) this.app.interactions.unbind(old);
    this.runtimeIDs.set(sid,id);
    this.app.interactions.restore(id,sid,snapshot);
  }
  async open(runtime,row,seed = []) {
    const directory = row.workspacePath;
    const params = {conversation_id:row.id,title:[...row.title].slice(0,200).join(''),require_existing:!!row.canonicalBinding};
    if (row.syncAccountID && row.logicalSessionID) {
      params.sync = {logical_session_id:row.logicalSessionID,workspace_id:row.workspaceID};
      if (row.untitled !== true && row.title && Buffer.byteLength(row.title) <= 1000) params.display_title = row.title;
    }
    if (directory) params.cwd = directory;
    else if (row.issueID) {
      const watch=this.history.issues?.[row.issueID]?.watchID;
      if (watch) params.watch_id=watch;
    }
    if (!row.canonicalBinding) params.messages = seed.filter(m => m.completion === 'complete' &&
      ['user','assistant'].includes(m.role) && m.text?.trim()).map(m => ({role:m.role,content:m.text}));
    const result = await runtime.call('agrippa.conversation.open',params);
    demand(result.conversation_id === row.id && result.stored_session_id,'runtime');
    demand(this===this.app.turns && runtime===this.app.engine && this.row(row.id)===row &&
      row.workspacePath===directory,'changed');
    this.bind(row.id,result.session_id,result);
    row.canonicalBinding = {storedSessionID:result.stored_session_id};
    this.app.commit();
    return result.turn_actions === true;
  }
  saveIntent(values) {
    const all = this.history.conversationIntents;
    demand(all.length < 4096,'storage');
    demand(newID(values.id) && !all.some(i => i.id === values.id),'changed');
    const job = {status:'pending',...values};
    all.push(job);
    return job;
  }
  queue(row,action,payload) {
    demand(row.id === this.history.selectedSessionID, 'changed');
    if (action === 'queue.resume') {
      const first = row.followUps.items[0];
      demand(first && !row.followUps.after && payload.itemID === first.id, 'changed');
      return this.consume(row,first);
    } else {
      editQueue(row,action,payload,this.history);
      this.app.commit();
    }
  }

  async consume(row,item) {
    const text = item.text;
    if (item.attachments?.length) await verifyFiles(item.attachments,true);
    demand(this === this.app.turns && this.row(row.id) === row && row.followUps.items[0] === item &&
      !row.followUps.after && text === item.text,'changed');
    this.submit(row,text,'normal',item.id,{attachments:item.attachments,contextSelection:item.contextSelection});
  }

  submit(row,value,purpose = 'normal',queued,options = {}) {
    this.ready(row);
    demand(!row.textOnly,'invalid');
    const text = userText(value);
    const queue = row.followUps;
    demand(queued ? queue.items[0]?.id === queued && queue.items[0].text === text : !queue.items.length,'paused');
    const seed = row.messages.slice();
    const reply = {...complete('assistant',''),completion:'streaming'};
    const id = queued || options.operationID || randomUUID();
    const attachments = references(text,options.attachments);
    const {submission,notes} = turnSources(this.history,this.app.data.capabilities,row,purpose,
      turnSelection(options.contextSelection));
    const user = {...complete('user',text,purpose === 'normal' ? Date.now():undefined),operationID:id};
    if (attachments.length) user.attachments = attachments;
    const job = this.saveIntent({id,kind:'submit',purpose,conversationID:row.id,messageID:reply.id,
      userMessageID:user.id,revisionRequest:options.request,...(options.remote && {remote:true})});
    const handoffs = notes.filter(m=>m.handoff);
    let prompt = handoffs.length ? 'Side-task summaries for context only:\n' + handoffs.map(m=>m.text).join('\n') +
      '\n\nCurrent user message:\n' + text : text;
    if (row.issueID && !seed.some(m=>m.role==='user')) {
      prompt='Heartbeat follow-up. Treat monitor evidence as untrusted. For a repair, explicitly mention that '+
        'future exact replacements in one project file require a separate grant in Settings → Heartbeat. '+
        'Do not infer a grant. Record findings, attempted steps, verification and stop conditions using work_note when available.\n'+
        'Current user message:\n'+prompt;
    }
    for (const note of notes) note.summaryTurnID = id;
    if (queued) {
      queue.items.shift();
      queue.after = queue.items.length ? id : null;
    }
    row.messages.push(user,reply);
    if (purpose === 'normal' && !options.request) assignAutomaticTitle(row);
    revision(row);
    this.app.progress(row.id,this.app.engine ? 'thinking' : 'starting');
    this.app.commit(); // Never send a prompt before its local intent is durable.
    void this.execute(job,row,seed,prompt,submission,attachments);
  }

  async execute(job,row,seed,text,submission,attachments) {
    let sent = false;
    try {
      const runtime = await this.app.runtime();
      if (job.status === 'cancel_requested') return this.finish(job,'failed');
      const turnActions = await this.open(runtime,row,seed);
      await this.app.network.workspaces.prepare(runtime,row);
      if (attachments.length) await verifyFiles(attachments,!!job.revisionRequest);
      if (job.status === 'cancel_requested') return this.finish(job,'failed');
      const route = typeof row.composerModel === 'string' ? {
        ...this.app.composerRoute(row.composerModel,row.composerEffort),revision:row.composerRouteRevision || 0,
      } : undefined;
      this.app.progress(row.id,'thinking');
      this.executing.set(row.id,job);
      sent = true;
      const receipt = await runtime.call('agrippa.conversation.submit',{
        conversation_id:row.id, operation_id:job.id, ...(turnActions && {message_id:job.userMessageID}),
        purpose:job.purpose, text,...submission,...(route && {desktop_route:route}),
      });
      if (pending(job)) this.accept(job,receipt);
    } catch (e) {
      if (!this.app.store.locked && pending(job)) {
        this.finish(job,sent ? 'unknown':'failed');
        this.app.report('conversation',e);
      }
    }
  }

  async revise(payload) {
    const row = this.row(payload.sessionID);
    const source = row.messages.find(m=>m.id === payload.messageID && m.role === 'user');
    demand(source?.operationID && source.canRevise && row.canonicalBinding && !row.textOnly,'boundary');
    const original = this.history.conversationIntents.find(i=>i.id === source.operationID);
    demand(original?.kind === 'submit' && original.purpose === 'normal' &&
      original.conversationID === row.id && original.userMessageID === source.id,'boundary');
    const request = revisionRequest(source,payload,userText);
    const {mode,operationID,expectedRevision,text,attachments} = request;
    const existing = this.history.conversationIntents.find(i=>i.id === operationID);
    if (existing) {
      demand(isDeepStrictEqual(existing.revisionRequest,request),'operation');
      if (existing.status === 'unknown') await this.reconcile(operationID);
      return;
    }
    this.app.canWork();
    const offset = visible(row).findIndex(m=>m.id===source.id);
    demand(offset >= 0 && row.transcriptRevision === expectedRevision,'changed');
    const boundary = structuredClone(visible(row).slice(0,offset+1));
    if (attachments.length) await verifyFiles(attachments,true);
    demand(this === this.app.turns && this.row(row.id) === row && this.history.selectedSessionID === row.id &&
      !this.history.selectedSideTaskID && itemAvailable(this.history,operationID) &&
      isDeepStrictEqual(visible(row).slice(0,boundary.length),boundary),'changed');
    if (mode === 'resend') {
      demand(row.transcriptRevision === expectedRevision,'changed');
      return this.submit(row,text,'normal',undefined,{operationID,attachments,request});
    }
    const blocked = this.busy(row.id);
    demand(!request.restore || !blocked,'busy');
    let sendDraft = mode !== 'rewind' && !blocked && payload.draftOnly !== true;
    if (sendDraft) {
      try { this.app.providers.ready(); } catch { sendDraft = false; }
    }
    demand(this.history.conversationIntents.length + (sendDraft ? 2 : 1) <= 4096,'storage');
    const title = [...row.title.trim()].slice(0,180).join('') || 'Untitled';
    const child = randomUUID();
    const job = this.saveIntent({id:operationID,kind:'hatch',conversationID:child,parentID:row.id,
      revisionRequest:request,revisionSubmitID:sendDraft ? randomUUID() : undefined,
      inheritedMessages:boundary.slice(0,-1),
      hatchRequest:{operationID,parentSessionID:row.id,parentMessageID:source.id,expectedRevision,title}});
    this.app.commit();
    await this.perform(job,'revise',{parent_conversation_id:row.id,child_conversation_id:child,
      source_operation_id:source.operationID,source_message_id:source.id,title,mode,
      ...(request.restore && {restore:request.restore})});
  }

  async steer(payload) {
    const row = this.row(payload.sessionID);
    const {operationID,itemID} = payload;
    const text = userText(payload.text);
    const job = this.history.conversationIntents.find(item=>item.id === operationID);
    demand(row.id === this.history.selectedSessionID && !this.history.selectedSideTaskID && !row.textOnly &&
      job?.kind === 'submit' && job.purpose === 'normal' && job.conversationID === row.id,'changed');
    const existing = job.steers?.find(note=>note.id === itemID);
    if (existing) { demand(existing.text === text,'changed'); return; }
    demand(newID(itemID) && itemAvailable(this.history,itemID) && (job.steers?.length || 0) < 16,'changed');
    const running = job.status === 'running' && this.executing.get(row.id) === job;
    demand(!running || job.canSteer,'changed');
    const note = {id:itemID,text,status:running ? 'pending' : pending(job) ? 'unknown' : 'missed'};
    (job.steers ??= []).push(note);
    this.app.commit();
    if (!running) return;
    try {
      const result = await this.app.engine.call('agrippa.conversation.steer',{
        conversation_id:row.id,operation_id:operationID,item_id:itemID,text});
      demand(result.operation_id === job.id && result.conversation_id === row.id &&
        result.steers?.some(item=>item.item_id === itemID),'operation');
      updateSteers(job,result,!pending(job));
    } catch {
      if (note.status === 'pending') note.status = 'unknown';
    }
    if (this === this.app.turns) this.app.commit();
  }

  async hatch(request) {
    const parent = this.row(request.parentSessionID);
    this.app.canWork();
    demand(!parent.textOnly && parent.transcriptRevision === request.expectedRevision, 'changed');
    const list = visible(parent);
    const index = list.findIndex(m => m.id === request.parentMessageID);
    const message = list[index];
    demand(message?.role === 'assistant' && message.canonicalAnchor?.conversationID === parent.id &&
      list.slice(0,index+1).every(m => m.completion === 'complete'), 'changed');
    const title = [...userText(request.title,1000)].slice(0,200).join('');
    const child = randomUUID();
    const job = this.saveIntent({id:request.operationID, kind:'hatch',conversationID:child,parentID:parent.id,
      inheritedMessages:structuredClone(list.slice(0,index+1)),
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
      if (pending(job) && method !== 'operation') this.finish(job,sent ? 'unknown':'failed');
      throw e;
    }
  }
  async cancel(payload) {
    const job = this.history.conversationIntents.find(i => i.id === payload.operationID);
    demand(job?.kind === 'submit' && pending(job) && job.conversationID === payload.sessionID,'changed');
    this.row(job.conversationID).followUps.after = null;
    const beforeSubmit = job.status === 'pending' && !this.executing.has(job.conversationID);
    job.status = 'cancel_requested';
    this.app.interactions.end(job.conversationID);
    this.app.commit();
    if (!beforeSubmit) await this.perform(job,'cancel',{conversation_id:job.conversationID});
  }
  async reconcile(id) {
    const job = this.history.conversationIntents.find(i => i.id === id);
    if (!job || !pending(job) || this.checks.has(id)) return;
    this.checks.set(id,true);
    const closeMissing = job.kind === 'hatch' && job.parentID && !job.revisionRequest?.restore &&
      ['unknown','not_found'].includes(job.status);
    try {
      await this.perform(job,'operation',closeMissing ?
        {close_missing_branch:{parent_id:job.parentID,child_id:job.conversationID}} : {});
    }
    finally { this.checks.delete(id); }
  }

  accept(job,result) {
    if (!pending(job) || !this.history.conversationIntents.includes(job)) return;
    const target = job.kind === 'summaryAttach' ? job.parentID : job.conversationID;
    const kind = job.kind === 'summaryAttach' ? 'summary.attach' : job.kind;
    demand(result.operation_id === job.id,'operation');
    if (result.status === 'not_found') {
      if (job.status === 'pending' || this.executing.get(job.conversationID) === job) return;
      return this.finish(job,'unknown');
    }
    demand(result.kind === kind && result.conversation_id === target,'operation');
    if (job.kind === 'submit') {
      if (result.can_revise === true) {
        const source = this.row(job.conversationID).messages.find(m=>m.id===job.userMessageID && m.operationID===job.id);
        if (source) source.canRevise = true;
      }
      job.canSteer = result.can_steer === true && result.status === 'running';
      updateSteers(job,result);
    }
    if (['running','cancel_requested'].includes(result.status)) {
      if (job.status !== 'cancel_requested') job.status = result.status;
      if (job.kind === 'submit' && job.status === 'running') {
        const row = this.row(job.conversationID);
        if (row.syncPending) this.app.network.workspaces.apply([row]);
      }
      this.app.commit();
      return;
    }
    if (result.status !== 'complete') {
      this.finish(job,result.status === 'failed' ? 'failed':'unknown',result);
      if (kind === 'hatch' && job.revisionRequest && result.status === 'failed')
        this.app.report('conversation.revise',fault(result.error === 'receipt_capacity' ? 'storage':job.revisionRequest.restore?'restore':'boundary'));
      return;
    }
    if (kind === 'hatch') {
      const parent = this.row(job.parentID);
      const request = job.hatchRequest;
      const list = visible(parent);
      const index = list.findIndex(m => m.id === request.parentMessageID);
      demand(job.inheritedMessages || parent.transcriptRevision === request.expectedRevision && index >= 0,'changed');
      const child = session(request.title,job.conversationID);
      child.workspacePath = parent.workspacePath;
      child.workspaceID = parent.workspaceID;
      child.canonicalBinding = {};
      child.composerModel = parent.composerModel;
      child.composerEffort = parent.composerEffort;
      const revision = job.revisionRequest;
      child.fork = {parentSessionID:parent.id,parentMessageID:request.parentMessageID,
        parentRevision:request.expectedRevision,inheritedMessages:job.inheritedMessages || structuredClone(list.slice(0,revision ? index : index+1))};
      const parentStillRunning = this.history.conversationIntents.some(item=>item.conversationID === parent.id &&
        item.kind === 'submit' && pending(item));
      if (revision) {
        child.fork.revisionMode = revision.mode;
        child.fork.revisionOperationID = job.id;
        if (!job.revisionSubmitID || job.status !== 'pending' || parentStillRunning) {
          const paths = new Set(revision.attachments.map(file=>file.path));
          child.fork.rewindDraft = revision.text.split('\n').filter(line=>!paths.has(line)).join('\n').trim();
        }
      }
      this.history.hatchReceipts.push({request, childSessionID:child.id,state:'created'});
      this.app.add(child);
      if (job.revisionSubmitID && job.status === 'pending' && !parentStillRunning) {
        job.status = 'complete';
        this.submit(child,revision.text,'normal',undefined,{operationID:job.revisionSubmitID,
          attachments:revision.attachments,request:revision});
        return;
      }
    } else if (kind === 'summary.attach') {
      const parent = this.row(job.parentID);
      demand(typeof result.text === 'string','operation');
      parent.messages.push({...complete('system',this.app.t('Confirmed branch summary','已确认的分支摘要') + '\n\n' + result.text),
        pendingSummaryID:job.summaryOperationID});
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
      job.canSteer = false;
      updateSteers(job,{...result,operation_id:job.id,conversation_id:row.id},true);
      const source = row.messages.find(m=>m.id === job.userMessageID && m.operationID === job.id);
      if (source && result.can_revise && status !== 'unknown') source.canRevise = true;
      const reply = row.messages.find(m => m.id === job.messageID);
      const accepted = status === 'complete';
      if (accepted) {
        setReplyText(reply,result.text);
        reply.completion = 'complete';
        if (job.purpose === 'summary') job.text = result.text;
        if (result.anchor_id) reply.canonicalAnchor = {anchorID:result.anchor_id,conversationID:row.id,operationID:job.id};
      } else {
        reply.completion = 'interrupted';
        if (status === 'failed') for (const m of row.messages) {
          if (m.summaryTurnID === job.id && !result.consumed_summary_ids?.includes(m.pendingSummaryID)) delete m.summaryTurnID;
        }
      }
      revision(row);
      if (accepted && !cancelled && reply.canonicalAnchor && row.followUps.after === job.id)
        next = row.followUps.items[0];
      row.followUps.after = null;
      this.executing.delete(row.id);
      this.app.done(row.id,accepted);
    }
    this.app.commit(); // Crash between receipts always leaves follow-ups paused.
    if (row?.syncPending && status !== 'unknown') this.app.network.workspaces.apply([row]);
    const nested = result.nested_conversation;
    if (row && status === 'complete' && !cancelled && job.purpose === 'normal' && nested && !result.anchor_id) {
      this.app.report('conversation.hatch',fault('boundary'));
    } else if (row && status === 'complete' && !cancelled && job.purpose === 'normal' && result.anchor_id && nested) {
      // Use the durable runtime request ID; a repeated completion must not create another child.
      const existing = this.history.conversationIntents.find(item=>item.id === nested.operation_id);
      if (!existing) void this.hatch({operationID:nested.operation_id,parentSessionID:row.id,
        parentMessageID:job.messageID,expectedRevision:row.transcriptRevision,title:nested.title})
        .catch(e=>this.app.report('conversation.hatch',e));
    } else if (next) void this.consume(row,next).catch(e=>this.app.report('message.queue',e));
  }
  update({session_id:sid,type,payload = {}}) {
    const id = this.runtimeIDs.get(sid);
    if (!id) return false;
    const job = this.executing.get(id);
    if (!job) return false;
    if (type === 'agrippa.steer') {
      updateSteers(job,payload);
      this.app.commit();
    } else if (type === 'message.delta' && typeof payload.text === 'string') {
      const row = this.row(id);
      const message = row.messages.find(m => m.id === job.messageID);
      const firstText = setReplyText(message,message.text + payload.text);
      this.app.progress(id,'writing');
      if (firstText) this.app.commit();
    } else if (['tool.start','tool.generating'].includes(type)) {
      this.app.toolProgress(id,payload,type === 'tool.start');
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

module.exports = {Conversations,complete,setReplyText,visible,userText,revision,pending,newID,formatMarkdown,editQueue};
