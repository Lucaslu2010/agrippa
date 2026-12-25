'use strict';

// Cache per system clock, not per UI language. Streaming updates redraw the
// transcript often and must never replace an existing message's time with now.
let messageClock;
function messageTime(timestampMs) {
  if (!Number.isSafeInteger(timestampMs) || timestampMs <= 0 || timestampMs > 8640000000000000) return '';
  const {locale, timeZone, hour12} = connection.systemClock || {};
  if (!messageClock || messageClock.locale !== locale || messageClock.timeZone !== timeZone || messageClock.hour12 !== hour12) {
    const cycle = typeof hour12 === 'boolean' ? {hourCycle:hour12 ? 'h12' : 'h23'} : {};
    const options = {timeZone, ...cycle};
    const format = (fields) => {
      try { return new Intl.DateTimeFormat(locale, {...options,...fields}); }
      catch { return new Intl.DateTimeFormat(undefined, {...cycle,...fields}); }
    };
    messageClock = {locale, timeZone, hour12,
      short: format({hour:hour12 === false ? '2-digit' : 'numeric', minute:'2-digit'}),
      full: format({dateStyle:'medium',timeStyle:'medium'})};
  }
  const instant = new Date(timestampMs), full = messageClock.full.format(instant);
  return `<time datetime="${instant.toISOString()}" ${tip(full)}>${esc(messageClock.short.format(instant))}</time>`;
}

const renderedMessages = new WeakMap();

function transcriptFrame() {
  const prior = new Map();
  const rows = [];
  const keep = [];
  const row = active();
  const scope = JSON.stringify([connection.runtimeOwner,row?.id,benchEligible(row),row?.workspacePath,connection.homeFolder,useChinese()]);
  const thread = document.querySelector('.thread');
  if (thread && document.createDocumentFragment) {
    for (const node of thread.children) {
      const entry = renderedMessages.get(node);
      if (entry?.scope === scope) prior.set(entry.index,{node,entry});
    }
  }
  const selection = window.getSelection?.();
  const selected = selection && !selection.isCollapsed && thread?.contains(selection.anchorNode) &&
    thread.contains(selection.focusNode) ?
    [selection.anchorNode,selection.anchorOffset,selection.focusNode,selection.focusOffset] : null;
  return {
    markdown(index,text) {
      const cached = prior.get(index)?.entry;
      const html = cached && cached.text === text && cached.markdown !== undefined ? cached.markdown : renderModelText(text);
      rows[index] = {text,markdown:html};
      return html;
    },
    message(index,html) {
      rows[index] = {...rows[index],index,scope,html};
      const old = prior.get(index);
      if (!old || old.entry.html !== html) return html;
      if (!keep.length || keep.at(-1).last !== index-1) keep.push({nodes:[],last:index});
      const group = keep.at(-1);
      group.last = index;
      old.node.classList.remove('match');
      group.nodes.push(old.node);
      const actions = old.node.nextElementSibling;
      if (actions?.classList.contains('past-actions')) group.nodes.push(actions);
      return group.nodes[0] === old.node ? '<template data-thread-rows></template>' : '';
    },
    restore() {
      if (!rows.length || !document.createDocumentFragment) return;
      const target = document.querySelector('.thread');
      target.querySelectorAll('template[data-thread-rows]').forEach((slot,i)=>{
        const fragment=document.createDocumentFragment();
        for (const node of keep[i].nodes) fragment.appendChild(node);
        slot.replaceWith(fragment);
      });
      for (const node of target.children) {
        if (!node.classList.contains('message')) continue;
        const entry=rows[Number(node.dataset.index)];
        if (entry) renderedMessages.set(node,entry);
      }
    },
    restoreReading() {
      if (selected && selected[0].isConnected && selected[2].isConnected && !document.querySelector('.confirm-card'))
        selection.setBaseAndExtent?.(...selected);
    },
  };
}
