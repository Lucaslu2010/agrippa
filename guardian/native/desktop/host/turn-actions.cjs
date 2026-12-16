'use strict';

const {demand} = require('./storage.cjs');
const {references} = require('./pasted-files.cjs');

function revisionRequest(source,payload,readText) {
  const {sessionID,messageID,operationID,expectedRevision,mode} = payload;
  demand(['edit','regenerate','resend','rewind'].includes(mode),'invalid');
  let text = mode === 'edit' ? readText(payload.text) : source.text;
  let attachments = source.attachments || [];
  if (mode === 'rewind') {
    const paths = new Set(attachments.map(file=>file.path));
    text = text.split('\n').filter(line=>!paths.has(line)).join('\n').trim();
    attachments = [];
  } else if (mode === 'edit') {
    const kept = attachments.filter(file=>text.includes(file.path));
    attachments = references(text,payload.attachments ?? kept);
    demand(kept.every(old=>attachments.some(file=>file.path === old.path)),'attachment');
  }
  const {restore} = payload;
  if (restore!==undefined) {
    demand(mode==='rewind' && typeof restore?.preview_id==='string' && restore.preview_id &&
      Array.isArray(restore.paths) && restore.paths.length>0 && restore.paths.length<=256 &&
      restore.paths.every(path=>typeof path==='string' && path && path.length<=1024),'invalid');
  }
  return {sessionID,messageID,operationID,expectedRevision,mode,text,attachments,
    ...(restore && {restore:{preview_id:restore.preview_id,paths:restore.paths}})};
}

function updateSteers(job,receipt,terminal = false) {
  if (receipt?.operation_id !== job.id || receipt.conversation_id !== job.conversationID) return;
  for (const note of job.steers || []) {
    if (['accepted','missed'].includes(note.status)) continue;
    const status = receipt.steers?.find(row=>row.item_id === note.id)?.status;
    if (['accepted','missed','unknown'].includes(status)) note.status = status;
    else if (terminal) note.status = 'unknown';
    else if (status === 'pending') note.status = 'pending';
  }
}

function itemAvailable(history,id) {
  return !history.conversationIntents.some(i=>i.id === id || i.steers?.some(note=>note.id === id)) &&
    !history.sessions.some(s=>s.followUps.items.some(item=>item.id === id));
}

function turnSelection(value) {
  if (value === undefined) return undefined;
  const result = {};
  demand(value && typeof value === 'object' && Object.keys(value).length === 3,'invalid');
  for (const name of ['memory','skills','summaries']) {
    const ids = value[name];
    demand(Array.isArray(ids) && ids.length <= 200 && new Set(ids).size === ids.length &&
      ids.every(id=>typeof id === 'string' && id.trim() && Buffer.byteLength(id) <= 128),'invalid');
    result[name] = ids.slice();
  }
  return result;
}

function turnSources(history,capabilities,row,purpose,choice) {
  const submission = {};
  const notes = row.messages.filter(m=>m.role === 'system' && !m.summaryTurnID && (m.pendingSummaryID || m.handoff) &&
    (!choice || choice.summaries.includes(m.pendingSummaryID || m.id)));
  if (choice) submission.summary_ids = notes.filter(m=>m.pendingSummaryID).map(m=>m.pendingSummaryID);
  if (!row.fork && !row.canonicalParentID && purpose === 'normal') {
    const included = (kind,items) => capabilities[kind] ?
      items.slice(0,200).filter(item=>!choice || choice[kind].includes(item.id)) : [];
    submission.desktop_context = {
      memory:included('memory',history.memories).map(m=>m.text),
      skills:included('skills',history.skills.filter(s=>s.enabled)).map(s=>s.name + '\n' + s.content),
    };
  }
  return {submission,notes};
}

module.exports = {revisionRequest,updateSteers,itemAvailable,turnSelection,turnSources};
