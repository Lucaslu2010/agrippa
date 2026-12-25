'use strict';

// Agrippa's local, intentionally small Markdown renderer. Model HTML is never
// trusted. Local image previews use the scoped file reader.
function guardianSafeHref(raw) {
  try {
    const value = String(raw || '').trim();
    const url = new URL(value, location.href);
    return /^(https?:|mailto:)$/.test(url.protocol) || value.startsWith('#') ? url.href : null;
  } catch (_) { return null; }
}
function guardianMath(source, display = false) {
  return AgrippaMath.render(source, display);
}
function guardianStripOrphanMathCloser(source) {
  let raw = String(source ?? '');
  if (/\\\]\s*$/.test(raw) && !raw.includes('\\[')) raw = raw.replace(/\s*\\\]\s*$/, '');
  if (/\\\)\s*$/.test(raw) && !raw.includes('\\(')) raw = raw.replace(/\s*\\\)\s*$/, '');
  if (raw.indexOf('$$') >= 0 && raw.indexOf('$$') === raw.lastIndexOf('$$') && /\$\$\s*$/.test(raw)) raw = raw.replace(/\s*\$\$\s*$/, '');
  return raw;
}
function markdownLink(label, rawURL) {
  const project = projectLink(rawURL,label,true);
  if (project) return project;
  const href = guardianSafeHref(rawURL);
  if (!href) return esc(label);
  const link=`<a class="md-link" href="${esc(href)}" target="_blank" rel="noreferrer noopener">${esc(label)}</a>`;
  return previewLink(href,label,link);
}
function guardianInline(source) {
  const slots = [];
  // Strip the private placeholder delimiter from input to prevent a model from
  // forging a reference to a generated HTML slot.
  const stash = html => `\u0000GUARDIAN_MD_${slots.push(html) - 1}\u0000`;
  let raw = guardianStripOrphanMathCloser(source).replace(/\u0000/g, '');
  raw = raw.replace(/`([^`\n]+)`/g, (_match, code) => stash(projectLink(code) || localPreviewLink(code) || `<code>${esc(code)}</code>`));
  const decodeTarget = (angle, target) => (angle || target || '').trim();
  raw = raw.replace(/!\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\n]+))\)/g, (_match, label, angle, target) => {
    const url = decodeTarget(angle,target);
    return stash(conversationImage(url,label) || `<span class="md-media">Image: ${markdownLink(label || url,url)}</span>`);
  });
  raw = raw.replace(/\[([^\]]+)\]\((?:<([^>\n]+)>|([^)\n]+))\)/g, (_match, label, angle, target) =>
    stash(markdownLink(label,decodeTarget(angle,target))));
  raw = raw.replace(/\bfile:\/\/[^\s<>]+/g, url => stash(projectLink(url) || esc(url)));
  raw = raw.replace(/<(https?:\/\/[^>\s]+|mailto:[^>\s]+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,})>/g, (_match, url) =>
    stash(markdownLink(url.replace(/^mailto:/, ''), url.includes('@') && !url.includes(':') ? 'mailto:' + url : url)));
  raw = raw.replace(/(?<!\$)\$([^\s$](?:[^$\n]*?[^\s$])?)\$(?!\$)|\\\(([^\n]+?)\\\)/g, (_match, dollar, slash) =>
    stash(`<span class="math-inline">${guardianMath(dollar || slash)}</span>`));
  raw = raw.replace(/\b(https?:\/\/[^\s<]+)/g, (_match, url) => {
    const tail = (url.match(/[),.;:!?]+$/) || [''])[0];
    const clean = tail ? url.slice(0, -tail.length) : url;
    return stash(markdownLink(clean, clean)) + tail;
  });
  raw = plainProjectLinks(raw,stash);
  const text = esc(raw)
    .replace(/\b(function|def)\s+([A-Za-z_]\w*)\(([^()\n]{0,160})\)/g, '<span class="function-call">$1 <strong>$2</strong>($3)</span>')
    .replace(/==([^=\n]+)==/g, '<mark class="md-highlight">$1</mark>')
    .replace(/~~([^~\n]+)~~/g, '<span class="md-strike">$1</span>')
    .replace(/\[\^([^\]]+)\]/g, '<sup class="md-footnote-ref">[$1]</sup>')
    .replace(/\^([^\s^][^^]*?)\^/g, '<sup>$1</sup>')
    .replace(/~([A-Za-z0-9]{1,8})~/g, '<sub>$1</sub>')
    .replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g, (_match, a, b) => `<strong>${a || b}</strong>`)
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)|(^|[^\w_])_([^_\n]+)_(?!\w)/g, (_match, a, b, c, d) => `${a || c}<em>${b || d}</em>`);
  return text.replace(/\u0000GUARDIAN_MD_(\d+)\u0000/g, (_match, index) => slots[Number(index)] || '');
}
function guardianSplitTable(row) {
  return row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(cell => cell.trim());
}
function guardianTableDivider(row) {
  const cells = guardianSplitTable(row);
  return cells.length > 1 && cells.every(cell => /^:?-{3,}:?$/.test(cell));
}
function guardianFence(lines, index) {
  const open = lines[index].match(/^\s*(`{3,}|~{3,})(.*)$/);
  if (!open) return null;
  const marker = open[1], language = open[2].trim().toLowerCase(), body = [];
  let i = index + 1;
  for (; i < lines.length; i++) {
    const close = lines[i].match(/^\s*(`{3,}|~{3,})\s*$/);
    if (close && close[1][0] === marker[0] && close[1].length >= marker.length) { i++; break; }
    body.push(lines[i]);
  }
  return {
    next: i,
    html: `<section class="code-block"><div class="code-block-head">${esc(language || 'text')}${uiButton(tr('Copy code'), 'copyCode', [], 'copy-code')}</div><pre><code>${esc(body.join('\n'))}</code></pre></section>`,
  };
}
function guardianIsBlockStart(lines, index) {
  const line = lines[index] || '', next = lines[index + 1] || '';
  return !line.trim() || /^\s*(`{3,}|~{3,})/.test(line) || /^\s{0,3}#{1,6}\s+/.test(line) ||
    /^(?: {0,3}[-*_])(?:\s*[-*_]){2,}\s*$/.test(line) || /^\s*(?:[-+*]\s+|\d+[.)]\s+|>\s*)/.test(line) ||
    /^\$\$|^\\\[/.test(line.trim()) || (line.includes('|') && guardianTableDivider(next));
}
function markdownTable(rows) {
  const width = Math.max(...rows.map(row => row.length));
  const head = (rows[0] || []).map(cell => `<th>${guardianInline(cell)}</th>`).join('');
  const body = rows.slice(1).map(row => `<tr>${Array.from({ length: width }, (_, index) => `<td>${guardianInline(row[index] || '')}</td>`).join('')}</tr>`).join('');
  return `<div class="md-table-wrap"><table class="md-table"><thead><tr>${head}</tr></thead>${body ? `<tbody>${body}</tbody>` : ''}</table></div>`;
}
function renderModelText(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n'), out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim() || /^\s*\[\[audio_as_voice\]\]\s*$/i.test(line) || /^<\/?details\b/i.test(line)) { i++; continue; }
    const summary = line.match(/^<summary>(.*?)<\/summary>$/i);
    if (summary) { out.push(`<p class="md-paragraph md-media">${guardianInline(summary[1])}</p>`); i++; continue; }
    const fence = guardianFence(lines, i);
    if (fence) { out.push(fence.html); i = fence.next; continue; }
    const math = line.trim().match(/^(\$\$|\\\[)(.*)$/);
    if (math) {
      const closer = math[1] === '$$' ? '$$' : '\\]', tail = math[2], parts = [];
      if (tail.endsWith(closer)) parts.push(tail.slice(0, -closer.length));
      else {
        if (tail) parts.push(tail);
        let j = i + 1;
        for (; j < lines.length && !lines[j].trim().endsWith(closer); j++) parts.push(lines[j]);
        if (j < lines.length) { parts.push(lines[j].trimEnd().slice(0, -closer.length)); i = j; }
        else { out.push(`<p class="md-paragraph">${guardianInline(line)}</p>`); i++; continue; }
      }
      out.push(`<div class="md-math-block">${guardianMath(parts.join('\n'), true)}</div>`); i++; continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+\s*)?$/);
    if (heading) {
      const depth = heading[1].length;
      out.push(`<h${depth} class="md-heading md-h${depth}">${guardianInline(heading[2])}</h${depth}>`); i++; continue;
    }
    if (i + 1 < lines.length && /^\s*(=+|-+)\s*$/.test(lines[i + 1])) {
      const depth = lines[i + 1].includes('=') ? 1 : 2;
      out.push(`<h${depth} class="md-heading md-h${depth}">${guardianInline(line.trim())}</h${depth}>`); i += 2; continue;
    }
    if (/^(?: {0,3}[-*_])(?:\s*[-*_]){2,}\s*$/.test(line)) { out.push('<hr class="md-rule">'); i++; continue; }
    if (line.includes('|') && i + 1 < lines.length && guardianTableDivider(lines[i + 1])) {
      const rows = [guardianSplitTable(line)]; i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        if (!guardianTableDivider(lines[i])) rows.push(guardianSplitTable(lines[i])); i++;
      }
      out.push(markdownTable(rows)); continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) { quote.push(`<div>${guardianInline(lines[i].replace(/^\s*(>\s?)+/, ''))}</div>`); i++; }
      out.push(`<blockquote class="md-quote">${quote.join('')}</blockquote>`); continue;
    }
    const bullet = line.match(/^(\s*)[-+*]\s+(.*)$/), numbered = line.match(/^(\s*)(\d+)[.)]\s+(.*)$/);
    if (bullet || numbered) {
      const ordered = !!numbered, items = [], start = numbered?.[2] || '1';
      while (i < lines.length) {
        const match = ordered ? lines[i].match(/^(\s*)(\d+)[.)]\s+(.*)$/) : lines[i].match(/^(\s*)[-+*]\s+(.*)$/);
        if (!match) break;
        const indent = Math.floor(match[1].replace(/\t/g, '  ').length / 2), content = ordered ? match[3] : match[2];
        const checked = content.match(/^\[([ xX])\]\s+(.*)$/);
        const prefix = checked ? `<input aria-label="Task ${checked[1].toLowerCase() === 'x' ? 'complete' : 'incomplete'}" type="checkbox" disabled ${checked[1].toLowerCase() === 'x' ? 'checked' : ''}>` : '';
        items.push(`<li class="${checked ? 'md-task' : ''}" style="margin-left:${indent * 16}px">${prefix}${guardianInline(checked ? checked[2] : content)}</li>`); i++;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag} class="md-list" ${ordered ? `start="${esc(start)}"` : ''}>${items.join('')}</${tag}>`); continue;
    }
    const footnote = line.match(/^\[\^([^\]]+)\]:\s*(.*)$/);
    if (footnote) { out.push(`<div class="md-footnote">[${esc(footnote[1])}] ${guardianInline(footnote[2])}</div>`); i++; continue; }
    if (i + 1 < lines.length && /^\s*:\s+/.test(lines[i + 1])) {
      const defs = []; i++;
      while (i < lines.length) {
        const def = lines[i].match(/^\s*:\s+(.+)$/);
        if (!def) break;
        defs.push(`<dd>${guardianInline(def[1])}</dd>`); i++;
      }
      out.push(`<dl class="md-definition"><dt>${guardianInline(line.trim())}</dt>${defs.join('')}</dl>`); continue;
    }
    if (line.trim().startsWith('|')) {
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        if (!/^[|\s:-]+$/.test(lines[i].trim())) rows.push(guardianSplitTable(lines[i])); i++;
      }
      if (rows.length) out.push(markdownTable(rows)); continue;
    }
    const media = line.match(/^\s*[\`"']?MEDIA:\s*(\S+?)[\`"']?\s*$/);
    if (media) { out.push(`<p class="md-paragraph md-media">Media: ${markdownLink(media[1], media[1])}</p>`); i++; continue; }
    const paragraph = [line]; i++;
    while (i < lines.length && !guardianIsBlockStart(lines, i)) { paragraph.push(lines[i]); i++; }
    out.push(`<p class="md-paragraph">${paragraph.map(guardianInline).join('<br>')}</p>`);
  }
  return out.join('');
}
