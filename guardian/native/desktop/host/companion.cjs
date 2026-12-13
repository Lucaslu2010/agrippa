'use strict';

const {randomBytes, createCipheriv, createDecipheriv} = require('node:crypto');
const {session, demand} = require('./storage.cjs');
const {complete, visible, newID, revision} = require('./conversations.cjs');

class Pairing {
  #key;
  constructor(device) {
    this.device = device;
    this.#key = randomBytes(32);
    this.expires = Date.now() + 8 * 60 * 60 * 1000;
    this.seen = new Map();
  }
  code() { return this.#key.toString('hex').toUpperCase().match(/.{4}/g).join('-'); }
  close() { this.#key.fill(0); this.expires = 0; this.seen.clear(); }
  binding(id,direction) {
    return Buffer.from(['agrippa-companion-v2',direction,this.device,id].join('\n'));
  }
  receive(id,payload,perform) {
    const now = Date.now();
    if (this.expires <= now || !newID(id) || typeof payload !== 'string' || payload.length > 61440) return '';
    for (const [key,until] of this.seen) if (now >= until) this.seen.delete(key);
    if (this.seen.has(id) || this.seen.size >= 2048) return '';
    let message;
    try {
      const raw = Buffer.from(payload,'base64url');
      if (raw.length < 28) return '';
      const decipher = createDecipheriv('aes-256-gcm',this.#key,raw.subarray(0,12),{authTagLength:16});
      decipher.setAAD(this.binding(id,'request'));
      decipher.setAuthTag(raw.subarray(-16));
      message = JSON.parse(Buffer.concat([decipher.update(raw.subarray(12,-16)),decipher.final()]));
    } catch { return ''; }
    this.seen.set(id,now + 245000);
    let result;
    try {
      result = Number.isSafeInteger(message.issued) && Math.abs(now-message.issued) <= 120000 ?
        perform(message) : {error:'clock'};
    } catch (e) { result = {error:e.code === 'storage' ? 'storage' : 'unavailable'}; }
    const bytes = Buffer.from(JSON.stringify(result));
    if (bytes.length > 46000) return '';
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm',this.#key,nonce,{authTagLength:16});
    cipher.setAAD(this.binding(id,'reply'));
    return Buffer.concat([nonce,cipher.update(bytes),cipher.final(),cipher.getAuthTag()]).toString('base64url');
  }
}

const textLine = item => ['user','assistant'].includes(item.role);
function page(row, request, thread) {
  const rows = visible(row).filter(textLine);
  let index = rows.length - 1, limit;
  if (request.before != null) {
    const parts = /^(\d+):(\d+)$/.exec(request.before);
    if (!parts || request.revision !== thread.revision || !rows[+parts[1]]) return {error:'changed'};
    index = +parts[1];
    limit = +parts[2];
  }
  const messages = [];
  let total = 0, before;
  for (; index >= 0; index--) {
    const item = rows[index];
    const bytes = Buffer.from(item.text);
    const end = limit ?? bytes.length;
    if (end > bytes.length || (end < bytes.length && (bytes[end] & 0xc0) === 0x80)) return {error:'changed'};
    const line = {id:item.id, role:item.role, state:item.completion, text:bytes.subarray(0,end).toString()};
    const size = Buffer.byteLength(JSON.stringify(line));
    if (size + total > 38000 || messages.length >= 60) {
      if (messages.length) before = index + ':' + end;
      else {
        let start = Math.max(0,end - 6000);
        while (start < end && (bytes[start] & 0xc0) === 0x80) start++;
        line.text = bytes.subarray(start,end).toString();
        messages.push(line);
        before = index + ':' + start;
      }
      break;
    }
    total += size + 1;
    messages.push(line);
    limit = null;
  }
  return {thread,messages:messages.reverse(),before};
}

function excerpt(text,limit) {
  const raw = Buffer.from(text);
  if (raw.length <= limit) return text;
  const n = Math.floor(limit / 2) - 48;
  return raw.subarray(0,n).toString() + '\n[… excerpt …]\n' + raw.subarray(-n).toString();
}
function history(row) {
  const all = visible(row);
  const pairs = [];
  let bytes = 0;
  for (let i = all.length-1; i > 0 && pairs.length < 40; i--) {
    const q = all[i-1], a = all[i];
    if (q.role !== 'user' || a.role !== 'assistant' || [q,a].some(m => m.completion !== 'complete' || !m.text.trim())) continue;
    bytes += Buffer.byteLength(q.text) + Buffer.byteLength(a.text);
    if (bytes > 110000) {
      if (pairs.length) break;
      const text = excerpt(q.text,40000);
      return [complete('user',text),complete('assistant',excerpt(a.text,110000-Buffer.byteLength(text)))];
    }
    pairs.unshift(complete('user',q.text),complete('assistant',a.text));
  }
  return pairs;
}

class Companion {
  constructor(desktop) { this.app = desktop; }
  thread(row) {
    return {id:row.id,title:Buffer.from(row.title).subarray(0,256).toString(),chat:!!row.textOnly,
      busy:!!this.app.turns.busy(row.id),revision:row.transcriptRevision};
  }
  request(request) {
    const app = this.app;
    const {sessions} = app.history;
    const rows = sessions.filter(r => !r.archived && !r.repairTicketID && visible(r).some(textLine));
    if (request.action === 'list') {
      const i = request.offset ?? 0;
      if (!Number.isInteger(i) || i < 0 || i > rows.length) return {error:'changed'};
      return {threads:rows.slice(i,i+20).map(r => this.thread(r)),more:i+20 < rows.length};
    }
    const source = rows.find(r => r.id === request.session);
    if (request.action === 'read') return source ? page(source,request,this.thread(source)) : {error:'unavailable'};
    if (!['continue','send'].includes(request.action) || app.ui.transition.pending) return {error:'unavailable'};
    const text = typeof request.text === 'string' && request.text.trim();
    if (!text || Buffer.byteLength(text) > 16384 || !newID(request.messageID)) return {error:'invalid_text'};
    const id = 'paired-' + request.messageID.toLowerCase();
    const previous = sessions.find(r => r.textOnly && r.messages.some(m => m.id === id));
    if (previous) {
      return !previous.archived && previous.messages.some(m => m.id === id && m.text === text)
        ? {thread:this.thread(previous)} : {error:'changed'};
    }
    try { app.providers.ready(); } catch { return {error:'model'}; }
    if (request.session != null && (!source || source.transcriptRevision !== request.revision)) return {error:'changed'};
    if (source && app.turns.busy(source.id)) return {error:'busy'};
    if ((request.action === 'continue' && (!source || source.textOnly)) ||
        (request.action === 'send' && source && !source.textOnly)) return {error:'read_only'};
    const row = source?.textOnly ? source : session([...text].slice(0,40).join(''));
    if (row !== source) {
      row.textOnly = true;
      if (source) row.messages = history(source);
      sessions.unshift(row);
    }
    const turns = history(row);
    row.messages.push({...complete('user',text),id});
    const reply = {...complete('assistant',''),completion:'streaming'};
    row.messages.push(reply);
    revision(row);
    app.progress(row.id,'thinking');
    app.commit();
    void this.answer(row, reply, [...turns, complete('user', text)]);
    return {thread:this.thread(row)};
  }
  async answer(row, reply, lines) {
    const app = this.app;
    const scope = app.history;
    try {
      const runtime = await app.runtime();
      const response = await runtime.call('agrippa.conversation.chat', {
        messages:lines.map(m => ({role:m.role,content:m.text})),
      });
      demand(typeof response.text === 'string' && response.text.trim(), 'operation');
      reply.text = response.text;
      reply.completion = 'complete';
    } catch {
      reply.completion = 'failed';
      reply.text = app.t('Could not complete this message. Check your model and try again.', '本次回复未完成，请检查模型后重试。');
    }
    if (app.history !== scope) return;
    revision(row);
    app.done(row.id,reply.completion === 'complete');
    app.commit();
  }
}

module.exports = {Pairing,Companion,history,page};
