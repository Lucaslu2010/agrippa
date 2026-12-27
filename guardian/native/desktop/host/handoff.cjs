'use strict';

const {session} = require('./storage.cjs');
const {complete,newID,pending,revision,visible} = require('./conversations.cjs');
const {assignAutomaticTitle} = require('./titles.cjs');

function retireHandoff(app,meta) {
  const {logical_session_id:id,superseded_operation_id:oid} = meta;
  const row = app.history.sessions.find(item=>item.id === id && item.logicalSessionID === id);
  if (!row || row.archived || row.syncAccountID !== app.account.account_id || app.turns.executing.has(id)) return;
  const previous = app.history.conversationIntents.find(item=>item.id === oid && item.conversationID === id);
  if (previous?.kind !== 'submit' || !['unknown','failed'].includes(previous.status)) return;
  const answer = row.messages.find(m=>m.id === previous.messageID && m.role === 'assistant');
  if (!answer || answer.completion === 'complete') return;
  const {text,timestamp} = meta.remote_reply || {};
  const finished = typeof text === 'string' && !!text.trim();
  if (!finished && previous.status === 'failed') return;
  // The peer owns the execution receipt and any subsequent follow-ups.
  // Updating the display must not run the local completion callbacks.
  previous.status = finished ? 'complete' : 'failed';
  previous.canSteer = false;
  row.followUps.after = null;
  answer.completion = finished ? 'complete' : 'interrupted';
  if (finished) {
    answer.text = text;
    if (Number.isFinite(timestamp) && timestamp > 0) answer.timestampMs = Math.floor(timestamp*1000);
  }
  delete row.syncPending;
  revision(row);
  app.commit();
}

// The runtime has already won Central's lease and restored the project. Attach
// its operation to the normal approval, cancellation and receipt paths. This
// host never sends a second prompt in response to an event.
function receiveHandoff(app,meta,transcript) {
  const {logical_session_id:id,operation_id:oid,session_id:sid} = meta;
  const {history,turns,engine} = app;
  if (!engine || !newID(oid) || !id || !sid || !meta.cwd || !meta.stored_session_id) return;
  const previous = history.conversationIntents.find(item=>item.id === oid);
  if (previous) {
    if (previous.conversationID === id && pending(previous) && meta.status === 'replicated')
      void turns.reconcile(oid).catch(error=>app.report('conversation',error));
    return;
  }
  if (!['continuing','replicated'].includes(meta.status)) return;
  let row = history.sessions.find(item=>item.id === id);
  if (row && row.syncAccountID !== app.account.account_id) return;
  if (!row) {
    row = session(meta.title || app.untitled(),id);
    history.sessions.unshift(row);
  }
  Object.assign(row,{logicalSessionID:id,workspacePath:meta.cwd,workspaceID:meta.workspace_id,
    archived:false,syncIncoming:true,syncAccountID:app.account.account_id,
    canonicalBinding:{storedSessionID:meta.stored_session_id},canonicalParentID:meta.parent_conversation_id});
  delete row.syncPending;
  row.followUps.after = null;
  for (const item of history.conversationIntents) {
    if (item.conversationID === id && item.kind === 'submit' && pending(item)) item.status = 'failed';
  }
  turns.bind(id,sid);
  const reply = {...complete('assistant',''),completion:'streaming'};
  const job = turns.saveIntent({id:oid,kind:'submit',purpose:'normal',conversationID:id,messageID:reply.id,status:'running'});
  row.messages.push(reply);
  revision(row);
  turns.executing.set(id,job);
  app.progress(id,'thinking');
  app.commit();
  void engine.call('session.history',{session_id:sid}).then(result=>{
    if (app.engine !== engine || app.history !== history || row.canonicalBinding?.storedSessionID !== meta.stored_session_id) return;
    const restored = transcript(result.messages);
    // The operation receipt owns the final assistant row, even if the model
    // finished before the history RPC returned.
    const lastUser = restored.findLastIndex(item=>item.role === 'user');
    const prefix = visible(row).filter(m=>m !== reply && m.completion === 'complete' && ['assistant','user'].includes(m.role));
    if (prefix.every((m,i)=>m.role === restored[i]?.role && m.text === restored[i]?.text) && lastUser >= prefix.length) {
      row.messages.splice(row.messages.indexOf(reply),0,...restored.slice(prefix.length,lastUser + 1));
      revision(row);
      assignAutomaticTitle(row);
      app.commit();
    }
  }).catch(error=>app.report('guardian.takeover',error));
  if (meta.status === 'replicated') void turns.reconcile(oid).catch(error=>app.report('conversation',error));
}

module.exports = {receiveHandoff,retireHandoff};
