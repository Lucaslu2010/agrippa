'use strict';

const defaultTitles = new Set(['','untitled','new session','new conversation','新建对话','新对话']);
const syncPlaceholders = new Set(['account session','recovered session']);
const graphemes = new Intl.Segmenter(undefined,{granularity:'grapheme'});
const companionID = /^.+-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const markdownPrefix = /^(?:(?:#{1,6}(?:\s+|$)|>\s*|(?:[-+*]|\d+[.)])\s+)(?:\[[ xX]\]\s+)?)+/;
const markdownFormat = /^(\*\*|__|~~|\*|_|`{1,2})(.+)\1$/u;
const localPath = /\bfile:\/\/\S+|(?:^|[\s"'`(\[<=>])(?:(?:~|\.{1,2})[\\/]|[a-z]:[\\/]|\\\\|\/(?=\S))/i;
const relativePath = /(?:^|[\s"'`(\[<=>])[\w.-]+(?:[\\/][\w.-]+)+\.[a-z0-9]{1,12}\b/i;
const credential = /\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_-]{12,}\b|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bBearer\s+\S{8,}|\beyJ[\w-]+\.[\w-]+\.[\w-]+\b|(?:^|\s)(?:[a-z0-9]+[_-])*(?:api[ _-]?key|token|secret|password)\s*[:=]\s*\S|PRIVATE KEY-----/i;
const opaque = /^(?:[a-f\d]{32,}|(?=[\w+\/=\-]*[a-z])(?=[\w+\/=\-]*\d)[\w+\/=\-]{32,})$/i;

function cutTitle(text) {
  let count = 0, lastIndex;
  for (const {index} of graphemes.segment(text)) {
    if (++count > 50) return text.slice(0,lastIndex).trimEnd() + '…';
    lastIndex = index;
  }
  return text;
}

function attachmentPattern(path) {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const references = ['`','"',"'",''].map(mark=>mark + escaped + mark).join('|');
  return new RegExp(`(^|[\\s(\\[<])(?:${references})(?=$|[\\s)\\]>]|[.,;:!?](?=\\s|$))`,'gu');
}

function titleFor({text,attachments}) {
  if (/PRIVATE KEY-----/i.test(text)) return;
  const paths = (Array.isArray(attachments) ? attachments : []).map(file=>file?.path)
    .filter(path=>typeof path === 'string' && path);
  const references = [...paths].sort((a,b)=>b.length-a.length).map(attachmentPattern);
  const removeReferences = line=>references.reduce((value,reference)=>value.replace(reference,'$1'),line);
  let attachmentOnly = true;
  for (const line of text.split(/[\r\n\u2028\u2029]/)) {
    const content = line.trim().replace(markdownPrefix,'');
    if (/^(?:`{3,}|~{3,})/.test(content)) continue;
    let clean = removeReferences(content).replace(/\s+/g,' ').trim();
    for (let depth = 0; depth < 3 && markdownFormat.test(clean); depth++)
      clean = removeReferences(clean.replace(markdownFormat,'$2')).trim();
    if (!/[\p{L}\p{N}\p{Emoji_Presentation}]/u.test(clean)) continue;
    attachmentOnly = false;
    if (!defaultTitles.has(clean.toLowerCase()) && !localPath.test(clean) && !relativePath.test(clean) &&
        !credential.test(clean) && !opaque.test(clean) && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(clean))
      return cutTitle(clean);
  }
  if (!attachmentOnly) return;
  const name = paths.map(path=>path.split(/[\\/]/).at(-1)?.trim()).find(file=>file &&
    !/^[.]|[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]|(?:credential|private[_-]?key|secret|token|password|\.pem$)/i.test(file) &&
    !credential.test(file) && !opaque.test(file));
  if (name) return cutTitle(name);
}

function assignAutomaticTitle(row, excludedMessages) {
  const existing = (row.title ?? '').trim().toLowerCase();
  if (row.untitled === false || row.fork || row.canonicalParentID || row.repairTicketID ||
      !(defaultTitles.has(existing) || (row.syncAccountID && syncPlaceholders.has(existing)))) return;
  for (const message of row.messages) {
    if (message.role !== 'user' || message.completion !== 'complete' || typeof message.text !== 'string' ||
        !message.text.trim() || excludedMessages?.has(message.id) || (row.textOnly && !companionID.test(message.id))) continue;
    const title = titleFor(message);
    if (!title) continue;
    row.title = title;
    row.untitled = false;
    return;
  }
}

module.exports = {assignAutomaticTitle};
