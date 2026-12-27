'use strict';

const {randomUUID} = require('node:crypto');
const {realpathSync,statSync} = require('node:fs');
const {parse,resolve} = require('node:path');
const {homedir} = require('node:os');
const {fault,demand,session} = require('./storage.cjs');
const {complete,userText,visible,formatMarkdown} = require('./conversations.cjs');

function select(history,id) {
  history.selectedSessionID = id;
  history.selectedSideTaskID = null;
  if (!history.openSessionIDs.includes(id)) history.openSessionIDs.push(id);
}

function closeTab(h,id) {
  const i = h.openSessionIDs.indexOf(id);
  if (i >= 0) h.openSessionIDs.splice(i,1);
  if (h.selectedSessionID === id) {
    h.selectedSessionID = h.openSessionIDs[Math.max(i,0)] ?? h.openSessionIDs.at(-1) ?? null;
    h.selectedSideTaskID = null;
  }
}

async function sessionAction(app,action,p) {
  const h = app.history;
  if (action === 'session.new') {
    app.add({...session(app.untitled()),untitled:true});
    return app.commit();
  }
  const item = h.sessions.find(s => s.id === p.id);
  demand(item,'changed');
  switch (action) {
    case 'session.select':
      demand(!item.archived,'changed');
      select(h,item.id);
      break;
    case 'session.closeTab': closeTab(h,item.id); break;
    case 'session.rename':
      item.title = userText(p.title,1000);
      item.untitled = false;
      app.commit();
      if (item.logicalSessionID === item.id && item.syncAccountID === app.account?.account_id &&
          app.ui.agrippa.status === 'online' && !app.ui.agrippa.upgrade_required) {
        try {
          const runtime = await app.runtime();
          if (app.history === h && app.engine === runtime && h.sessions.includes(item)) {
            await runtime.call('agrippa.conversation.rename',{conversation_id:item.id,display_title:item.title});
          }
        } catch {
          if (app.history === h && h.sessions.includes(item)) throw fault('title_sync');
        }
      }
      return;
    case 'session.pin': item.pinned = !item.pinned; break;
    case 'session.archive':
      demand(!app.turns.busy(item.id),'busy');
      item.archived = !item.archived;
      if (item.archived) closeTab(h,item.id);
      else select(h,item.id);
      break;
    case 'session.delete': {
      demand(!app.turns.busy(item.id),'busy');
      demand(!h.sessions.some(row=>row.fork?.parentSessionID === item.id || row.canonicalParentID === item.id),'children');
      await app.network.workspaces.beforeDelete(item);
      demand(h === app.history && h.sessions.includes(item) && !app.turns.busy(item.id),'changed');
      demand(!h.sessions.some(row=>row.fork?.parentSessionID === item.id || row.canonicalParentID === item.id),'children');
      const ids = new Set([item.id,...h.sideTasks.filter(s => s.sessionID === item.id).map(s=>s.id)]);
      closeTab(h,item.id);
      h.sideTasks = h.sideTasks.filter(t => !ids.has(t.id));
      h.sessions = h.sessions.filter(s => !ids.has(s.id));
      h.conversationIntents = h.conversationIntents.filter(i => !ids.has(i.conversationID));
      h.hatchReceipts = h.hatchReceipts.filter(i => !ids.has(i.childSessionID));
      for (const id of ids) delete app.statuses[id];
      if (!h.sessions.some(s=>!s.archived)) app.add({...session(app.untitled()),untitled:true});
      break;
    }
    case 'session.duplicate': {
      demand(!item.repairTicketID,'changed');
      const copy = {...session(item.title + app.t(' (copy)','（副本）')),untitled:false};
      copy.messages = visible(item).filter(m => m.completion === 'complete' && ['user','assistant'].includes(m.role))
        .map(m => complete(m.role,m.text,m.timestampMs));
      if (item.textOnly) copy.textOnly = true;
      app.add(copy);
      break;
    }
    case 'session.export':
      return app.host.export(item.title, formatMarkdown(item));
    default: throw fault('invalid');
  }
  app.commit();
}

async function chooseWorkspace(app,row,create=false) {
  const previous = row;
  demand(app.history.selectedSessionID === row.id && !row.textOnly && !row.repairTicketID,'changed');
  if (create) row={...session(app.untitled()),untitled:true};
  demand(!row.canonicalBinding && !row.fork && !row.logicalSessionID && !row.textOnly &&
    !row.repairTicketID && !row.messages.length && !app.turns.busy(row.id),'changed');
  const chosen = await app.host.workspace();
  if (!chosen) return false;
  const path = realpathSync.native(chosen);
  demand(statSync(path).isDirectory() && path !== parse(path).root && path !== resolve(homedir()),'workspace');
  demand(app.history.selectedSessionID===previous.id && previous===app.turns.row(previous.id) &&
    !row.canonicalBinding && !row.messages.length && !app.turns.busy(row.id),'changed');
  if (create) app.add(row);
  row.workspacePath = path;
  row.workspaceID = randomUUID();
  app.commit();
  return true;
}

function libraryAction(app,action,p) {
  const h = app.history;
  const {capabilities} = app.data;
  if (action === 'capability.toggle') {
    app.desktop.idle();
    demand(Object.hasOwn(capabilities,p.name));
    capabilities[p.name] = !capabilities[p.name];
    app.desktop.restartAll();
  } else if (action.startsWith('memory.')) {
    const item = h.memories.find(m => m.id === p.id);
    if (action === 'memory.add') h.memories.unshift({id:randomUUID(),text:userText(p.text,8000)});
    else if (action === 'memory.update' && item) item.text = userText(p.text,8000);
    else if (action === 'memory.delete' && item) h.memories.splice(h.memories.indexOf(item),1);
    else throw fault('changed');
  } else {
    const skill = h.skills.find(s => s.id === p.id);
    if (action === 'skill.save') {
      const fields = {name:userText(p.name,512),content:userText(p.content,30000)};
      if (p.id) { demand(skill,'changed'); Object.assign(skill,fields); }
      else h.skills.unshift({id:randomUUID(),...fields,enabled:true});
    } else if (action === 'skill.toggle' && skill) skill.enabled = !skill.enabled;
    else if (action === 'skill.delete' && skill) h.skills.splice(h.skills.indexOf(skill),1);
    else throw fault('invalid');
  }
  app.commit();
}

function preference(app,p) {
  const entries = Object.entries(p);
  demand(entries.length === 1);
  const [[key,value]] = entries;
  const options = {language:['System','English','Chinese'],appearance:['system','light','dark'],density:['comfortable','compact']};
  if (Object.hasOwn(options,key)) demand(options[key].includes(value));
  else demand(['autoMode','reducedMotion','notifications'].includes(key) && typeof value === 'boolean');
  if (key === 'autoMode') {
    app.desktop.idle();
    app.desktop.restartAll();
  }
  app.data.preferences[key] = value;
  app.commit();
}

module.exports = {select,sessionAction,chooseWorkspace,libraryAction,preference};
