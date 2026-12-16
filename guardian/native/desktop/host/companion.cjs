'use strict';

const {randomBytes, createECDH, hkdfSync, createCipheriv, createDecipheriv} = require('node:crypto');
const {session, demand} = require('./storage.cjs');
const {complete, setReplyText, visible, newID, revision} = require('./conversations.cjs');
const {assignAutomaticTitle} = require('./titles.cjs');

const domain = 'agrippa-companion-v3';

class CompanionHost {
  #deviceID;
  #agreement = createECDH('prime256v1');
  #public = this.#agreement.generateKeys();
  #seen = new Map();

  constructor(deviceID) { this.#deviceID = deviceID; }
  get publicKey() { return this.#public.toString('base64url'); }
  close() {
    this.#agreement = null;
    this.#seen.clear();
  }
  #binding(id,direction) {
    return Buffer.from([domain,direction,this.#deviceID,id].join('\n'));
  }
  receive(id,payload,perform) {
    const now = Date.now();
    if (!this.#agreement || !newID(id) || typeof payload !== 'string' || payload.length > 61440) return '';
    for (const [key,until] of this.#seen) if (now >= until) this.#seen.delete(key);
    if (this.#seen.has(id) || this.#seen.size >= 2048) return '';

    let secret, key;
    try {
      const raw = Buffer.from(payload,'base64url');
      const overhead = 65 + 12 + 16;
      if (raw.length < overhead || raw.length - overhead > 45980 || raw[0] !== 4 ||
          raw.toString('base64url') !== payload) return '';
      const clientPublic = raw.subarray(0,65);
      secret = this.#agreement.computeSecret(clientPublic);
      key = Buffer.from(hkdfSync('sha256',secret,domain,Buffer.concat([this.#public,clientPublic]),32));
      const decipher = createDecipheriv('aes-256-gcm',key,raw.subarray(65,77),{authTagLength:16});
      decipher.setAAD(this.#binding(id,'request'));
      decipher.setAuthTag(raw.subarray(-16));
      const bytes = Buffer.concat([decipher.update(raw.subarray(77,-16)),decipher.final()]);
      const message = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
      this.#seen.set(id,now + 245000);
      let result;
      try {
        result = Number.isSafeInteger(message?.issued) && Math.abs(now-message.issued) <= 120000 ?
          perform(message) : {error:'clock'};
      } catch (e) { result = {error:e?.code === 'storage' ? 'storage' : 'unavailable'}; }
      const reply = Buffer.from(JSON.stringify(result));
      if (reply.length > 46000 || !this.#agreement) return '';
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm',key,nonce,{authTagLength:16});
      cipher.setAAD(this.#binding(id,'reply'));
      return Buffer.concat([nonce,cipher.update(reply),cipher.final(),cipher.getAuthTag()]).toString('base64url');
    } catch { return ''; }
    finally { secret?.fill(0); key?.fill(0); }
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
    const line = {id:item.id, role:item.role, state:item.completion, text:bytes.subarray(0,end).toString(),
      ...(item.timestampMs != null && {timestampMs:item.timestampMs})};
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
      return [complete('user',text,q.timestampMs),
        complete('assistant',excerpt(a.text,110000-Buffer.byteLength(text)),a.timestampMs)];
    }
    pairs.unshift(complete('user',q.text,q.timestampMs),complete('assistant',a.text,a.timestampMs));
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
    const messageID = request.messageID.toLowerCase();
    const suffix = '-' + messageID;
    const id = 'companion' + suffix;
    const sameID = item => item.role === 'user' && item.id?.endsWith(suffix);
    const previous = sessions.find(r => r.textOnly && r.messages.some(sameID));
    if (previous) {
      return !previous.archived && previous.messages.some(m => sameID(m) && m.text === text)
        ? {thread:this.thread(previous)} : {error:'changed'};
    }
    try { app.providers.ready(); } catch { return {error:'model'}; }
    if (request.session != null && (!source || source.transcriptRevision !== request.revision)) return {error:'changed'};
    if (source && app.turns.busy(source.id)) return {error:'busy'};
    if ((request.action === 'continue' && (!source || source.textOnly)) ||
        (request.action === 'send' && source && !source.textOnly)) return {error:'read_only'};
    const row = source?.textOnly ? source : {...session(app.untitled()),untitled:true};
    if (row !== source) {
      row.textOnly = true;
      if (source) row.messages = history(source);
      sessions.unshift(row);
    }
    const turns = history(row);
    const user = {...complete('user',text,Date.now()),id};
    const reply = {...complete('assistant',''),completion:'streaming'};
    row.messages.push(user,reply);
    assignAutomaticTitle(row);
    revision(row);
    app.progress(row.id,'thinking');
    app.commit();
    void this.answer(row, reply, [...turns,user]);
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
      setReplyText(reply,response.text);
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

module.exports = {CompanionHost,Companion,history,page};
