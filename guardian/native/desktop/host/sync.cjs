'use strict';

const {spawnSync} = require('node:child_process');
const {existsSync} = require('node:fs');
const {randomUUID} = require('node:crypto');
const {environment} = require('./transport.cjs');
const {demand,fault,session} = require('./storage.cjs');
const {chooseWorkspace,select} = require('./library.cjs');
const {message} = require('./errors.cjs');
const {complete,revision,visible} = require('./conversations.cjs');
const {assignAutomaticTitle} = require('./titles.cjs');
const {devicesFor,setPolicy,setTargets} = require('./sync-policy.cjs');
const {receiveHandoff,retireHandoff} = require('./handoff.cjs');

const awaitingOwner = meta => ['recovering','standby','remote'].includes(meta.status);
const samePeers = (devices,peers) => devices.length === peers?.length && devices.every(id=>peers.includes(id));

function recoveredTime(item) {
  if (Number.isSafeInteger(item.timestampMs) && item.timestampMs > 0) return item.timestampMs;
  const ms = Number.isFinite(item.timestamp) && Math.round(item.timestamp * 1000);
  if (Number.isSafeInteger(ms) && ms > 0) return ms;
}

function recoveredTranscript(messages) {
  demand(Array.isArray(messages),'history');
  return messages.filter(item=>item?.display_kind !== 'hidden' && ['user','assistant'].includes(item?.role) &&
    typeof item.text === 'string' && item.text.trim()).map(item=>complete(item.role,item.text,recoveredTime(item)));
}

function fields(item,keys) {
  return Object.fromEntries(keys.filter(k=>item?.[k] != null && ['string','boolean','number'].includes(typeof item[k]))
    .map(k=>[k,item[k]]));
}

function requireGit() {
  const result = spawnSync('git',['--version'],{windowsHide:true,timeout:5000,env:environment(),encoding:'utf8'});
  demand(result.status === 0 && result.stdout?.startsWith('git version '),'git');
}

class WorkspaceSync {
  constructor(app) {
    this.app = app;
    this.reported = new Set();
    this.applying = new WeakMap();
    this.prepared = new WeakMap();
    this.rejoining = new WeakSet();
  }
  stop() {
    clearTimeout(this.timer);
    this.timer = null;
  }
  start(delay = 250) {
    const app = this.app;
    this.stop();
    if (app.closed || !app.account || !app.network.device || app.ui.agrippa.status !== 'online' ||
        app.ui.agrippa.upgrade_required || app.store.locked) return;
    // A signed-in standby must be available before its first local conversation.
    this.timer = setTimeout(async ()=>{
      if (app.ui.transition.pending) return this.start();
      try {
        const engine = await app.runtime();
        const status = await engine.call('guardian.status');
        if (engine !== app.engine) return;
        this.update(status,true);
        this.apply(app.history.sessions);
      } catch {
        this.start(5000);
      }
    },delay);
    this.timer.unref();
  }
  requireOwner(row) {
    const meta = this.app.ui.guardian.sessions?.find(s=>s.logical_session_id === row.logicalSessionID);
    if (meta?.automatic)
      demand(meta.owner_device === this.app.account.device_id && !awaitingOwner(meta),'sync');
  }
  async configure(action,p) {
    const app = this.app;
    const history = app.history;
    const engine = await app.runtime();
    demand(engine === app.engine && history === app.history,'changed');
    if (p.devices?.length) {
      const eligible = app.ui.guardian.eligible_devices;
      demand(Array.isArray(p.devices) && Array.isArray(eligible) && p.devices.every(id=>
        eligible.includes(id) && id !== app.account.device_id && app.ui.agrippa.devices.some(d=>d.id === id)),'changed');
    }
    let rows = history.sessions;
    if (action === 'guardian.policy') setPolicy(history,p);
    else {
      const row = app.turns.row(p.sessionID);
      this.requireOwner(row);
      setTargets(history,row,p);
      if (row.syncIncoming) delete row.syncIncoming;
      rows = p.scope === 'folder' ? rows.filter(r=>r.workspacePath === row.workspacePath) : [row];
    }
    app.commit();
    this.apply(rows);
  }
  apply(rows) {
    const app = this.app;
    if (!app.account || !app.engine || !app.history.syncPolicy) return;
    for (const row of rows) {
      if (row.archived && !row.logicalSessionID && !row.syncPending ||
          row.textOnly || row.repairTicketID || row.syncIncoming || row.fork && !row.canonicalBinding ||
          !row.canonicalBinding && !row.messages.length) continue;
      const meta = app.ui.guardian.sessions?.find(s=>s.logical_session_id === row.logicalSessionID);
      if (meta?.automatic && meta.owner_device !== app.account.device_id) continue;
      const devices = devicesFor(app.history,row);
      if (!row.logicalSessionID && !row.syncPending && !devices.length) continue;
      // Central still names the last owner while an expired lease is being
      // resolved. Let the runtime finish rejoining before changing membership.
      if (meta?.automatic && awaitingOwner(meta)) {
        this.rejoining.add(row);
        continue;
      }
      this.rejoining.delete(row);
      if (meta?.status === 'replicated' && !row.syncPending && devices.length &&
          samePeers(devices,meta.peers) && samePeers(devices,row.syncedDevices)) continue;
      row.syncPending = true;
      const current = app.turns.executing.get(row.id);
      if (!app.turns.busy(row.id) || (current?.purpose === 'normal' && current.status === 'running')) {
        void this.prepare(app.engine,row).catch(error=>{
          if (app.history.sessions.includes(row)) app.report('guardian.targets',error);
        });
      }
    }
    app.commit();
  }
  async prepare(engine,row) {
    const app = this.app;
    if (!app.account || !app.history.syncPolicy || row.syncIncoming) return;
    // Serialize rapid checkbox changes per conversation. Re-read the policy
    // after each receipt so the last selection always wins.
    const previous = this.applying.get(row);
    const pending = previous ? previous.catch(()=>{}).then(()=>this.applySelection(engine,row)) :
      this.applySelection(engine,row);
    this.applying.set(row,pending);
    try { await pending; }
    finally { if (this.applying.get(row) === pending) this.applying.delete(row); }
  }
  async beforeDelete(row) {
    const app = this.app;
    if (!app.account || !row.canonicalBinding || !(row.syncPending || row.syncedDevices || row.syncIncoming)) return;
    await this.applying.get(row)?.catch(()=>{});
    if (!row.logicalSessionID && !row.syncPending) return;
    const meta = app.ui.guardian.sessions?.find(s=>s.logical_session_id === row.id);
    if (meta?.automatic && meta.owner_device !== app.account?.device_id) return;
    // Deleting display history alone would leave the project watcher publishing
    // new files from a conversation no longer listed in this profile.
    const engine = await app.runtime();
    demand(app.history.sessions.includes(row) && !app.turns.busy(row.id),'changed');
    const result = await engine.call('agrippa.conversation.sync',{conversation_id:row.id,devices:[]});
    demand(engine === app.engine && result.logical_session_id === row.id && result.status === 'local_only','sync');
    this.prepared.delete(row);
  }
  async applySelection(engine,row) {
    const app = this.app;
    demand(engine === app.engine && app.history.sessions.includes(row),'changed');
    this.requireOwner(row);
    const devices = devicesFor(app.history,row).sort();
    if (!devices.length && !row.logicalSessionID && !row.syncPending) return;
    if (devices.length && this.prepared.get(row) === engine &&
        JSON.stringify(devices) === JSON.stringify(row.syncedDevices)) {
      if (row.syncPending) { delete row.syncPending; app.commit(); }
      return;
    }
    app.network.online();
    if (devices.length && !row.canonicalBinding) await app.turns.open(engine,row,row.messages);
    row.syncPending = true;
    row.workspaceID ||= randomUUID();
    app.commit();
    const result = await engine.call('agrippa.conversation.sync',{
      conversation_id:row.id,workspace_id:row.workspaceID,devices,
      ...(row.untitled !== true && row.title && Buffer.byteLength(row.title) <= 1000 ? {display_title:row.title} : {}),
    });
    demand(engine === app.engine && result.logical_session_id === row.id && app.history.sessions.includes(row),'sync');
    if (result.session_id) app.turns.bind(row.id,result.session_id);
    if (devices.length) {
      demand(result.status === 'ready','sync');
      row.syncAccountID = app.account.account_id;
      row.logicalSessionID = row.id;
      row.syncedDevices = devices;
      this.prepared.set(row,engine);
    } else {
      demand(result.status === 'local_only','sync');
      delete row.logicalSessionID;
      delete row.syncAccountID;
      delete row.syncedDevices;
      this.prepared.delete(row);
    }
    delete row.syncPending;
    app.commit();
  }
  update(payload,full = false) {
    const app = this.app;
    if (!app.account || !payload) return;
    const safe = (items,keys) => (items || []).slice(0,500).map(item=>fields(item,keys));
    const sessions = safe(payload.sessions,['logical_session_id','workspace_id','title','owner_device','status',
      'epoch','lease_expires_at_ms','revision','executor','runtime_version','automatic','lease_active','active_turn','reason']);
    sessions.forEach((session,i)=>{
      const members = payload.sessions[i].members;
      if (session.automatic && Array.isArray(members))
        session.peers = members.slice(0,32).filter(id=>typeof id === 'string' && id !== app.account.device_id);
    });
    const eligible = Array.isArray(payload.eligible_devices) ? payload.eligible_devices.filter(d=>typeof d === 'string') : null;
    // Older gateways send local deltas. Current events carry the complete visible catalog.
    if (!full && !eligible) for (const known of app.ui.guardian.sessions || [])
      if (!sessions.some(s=>s.logical_session_id === known.logical_session_id)) sessions.push(known);
    const issues = safe(payload.issues,['ticket_id','title','device_id','component','revision','status','summary']);
    app.ui.guardian = {sessions,issues,status:String(payload.status || 'unknown'),eligible_devices:eligible,
      extensions:fields(payload.extensions,['revision','status','pending_revision','detail'])};
    for (const row of payload.sessions || []) {
      if (!row.automatic || !row.owner_device) continue;
      if (row.owner_device === app.account.device_id) {
        if (row.operation_id) receiveHandoff(app,row,recoveredTranscript);
      } else if (row.superseded_operation_id) retireHandoff(app,row);
    }
    const resumed = app.history.sessions.filter(row=>this.rejoining.has(row) && sessions.some(meta=>
      meta.logical_session_id === row.logicalSessionID && meta.owner_device === app.account.device_id &&
      meta.automatic && !awaitingOwner(meta)));
    if (resumed.length) this.apply(resumed);
    void app.heartbeat?.restoreBindings();
    for (const issue of issues) if (issue.ticket_id && !this.reported.has(issue.ticket_id)) {
      this.reported.add(issue.ticket_id);
      if (app.data.preferences.notifications) app.host.notify?.(app.t('An extension needs attention.','有扩展需要处理。'));
    }
    app.publish();
  }
  async action(action,p) {
    const app = this.app;
    if (action === 'guardian.policy' || action === 'guardian.targets') return this.configure(action,p);
    if (action === 'guardian.notifications') {
      app.data.preferences.notifications = true;
      app.host.notify?.(app.t('Sync notifications are on.','同步通知已开启。'));
      return app.commit();
    }
    const changesWorkspace = action !== 'guardian.refresh';
    if (changesWorkspace) app.idle();
    const starting = app.runtime();
    if (changesWorkspace) {
      app.ui.transition.pending = true;
      app.publish();
    }
    try {
      const engine = await starting;
      demand(app.engine === engine,'changed');
      switch (action) {
        case 'guardian.refresh': break;
        case 'guardian.enableSync': await this.enrollWorkspace(engine); break;
        case 'guardian.takeover': await this.recover(engine,p.logical_session_id); break;
        case 'guardian.repair': await this.repair(engine,p.ticket_id); break;
        case 'guardian.enroll': {
          const peer = app.ui.agrippa.devices.find(d=>d.id === p.device_id && d.id !== app.account.device_id);
          demand(peer,'changed');
          if (await app.host.confirmDevice(peer)) await engine.call(action,{device_id:peer.id});
          break;
        }
        case 'guardian.extensions.rescan': {
          const extensions = app.ui.guardian.extensions || {};
          const revision = extensions.pending_revision || extensions.revision;
          demand(/^[0-9a-f]{64}$/.test(revision),'changed');
          await engine.call(action,{revision,retry_incomplete:true});
          break;
        }
        default: throw fault('invalid');
      }
      const status = await engine.call('guardian.status');
      if (app.engine === engine) this.update(status,true);
    } finally {
      if (changesWorkspace) {
        app.ui.transition.pending = false;
        app.ui.recoveryPhase = null;
      }
      app.publish();
    }
  }
  async enrollWorkspace(engine) {
    const app = this.app;
    const row = app.turns.row(app.history.selectedSessionID);
    demand(!row.logicalSessionID && !row.repairTicketID && !row.textOnly && !app.turns.busy(row.id),'changed');
    requireGit();
    if (!row.workspacePath && !await chooseWorkspace(app,row)) return;
    if (!await app.host.confirmWorkspace(row.workspacePath)) return;
    app.network.online();
    await app.turns.open(engine,row,row.messages);
    const result = await engine.call('agrippa.conversation.sync',{
      conversation_id:row.id,workspace_id:row.workspaceID || randomUUID(),
      ...(row.untitled !== true && row.title && Buffer.byteLength(row.title) <= 1000 ? {display_title:row.title} : {}),
    });
    demand(result.logical_session_id === row.id && app.engine === engine,'sync');
    app.turns.bind(row.id,result.session_id);
    row.syncAccountID = app.account.account_id;
    row.logicalSessionID = result.logical_session_id;
    app.commit();
  }
  async recover(engine,id) {
    const app = this.app;
    const meta = app.ui.guardian.sessions?.find(s => s.logical_session_id === id);
    const old = app.history.sessions.find(s => s.id === id);
    demand(meta?.revision && (!old || (old.syncAccountID === app.account.account_id && !old.followUps.items.length)),'changed');
    app.ui.recoveryPhase = 'checking';
    app.publish();
    let cwd;
    if (meta.automatic) {
      demand(meta.lease_active === false && meta.active_turn === false && meta.status === 'standby','changed');
    } else {
      const preview = await engine.call('agrippa.recovery.preview',{logical_session_id:id,expected_revision:meta.revision});
      demand(preview.logical_session_id === id && preview.revision === meta.revision && Array.isArray(preview.blockers),'changed');
      const blockers = preview.blockers.map(reason=>message(app,fault('recovery',reason)));
      try { requireGit(); } catch (error) { blockers.push(message(app,error)); }
      cwd = await app.host.recovery(preview,blockers);
      if (!cwd || blockers.length) return;
      demand(!existsSync(cwd) && app.engine === engine,'changed');
    }
    app.network.online();
    app.ui.recoveryPhase = 'restoring';
    app.publish();
    const result = await engine.call('guardian.takeover',{logical_session_id:id,...(cwd && {cwd}),expected_revision:meta.revision});
    demand(app.engine === engine && result.logical_session_id === id && result.session_id,'recovery');
    const row = old || session(meta.title || app.untitled(),id);
    if (old?.untitled !== false && typeof result.title === 'string' && result.title.trim()) {
      row.title = result.title.trim();
      row.untitled = false;
    }
    Object.assign(row,{workspacePath:cwd || result.cwd,workspaceID:meta.workspace_id,logicalSessionID:id,archived:false,
      ...(meta.automatic && {syncIncoming:true}),noticeRecovery:true,syncAccountID:app.account.account_id,
      canonicalBinding:result.stored_session_id ? {storedSessionID:result.stored_session_id} : {},
      canonicalParentID:result.parent_conversation_id});
    if (old) select(app.history,id);
    else app.add(row);
    app.turns.bind(row.id,result.session_id);
    app.commit();
    // Ownership has changed. A display failure must never repeat the takeover.
    try {
      const history = await engine.call('session.history',{session_id:result.session_id});
      if (engine !== app.engine) return;
      const restored = recoveredTranscript(history.messages);
      const previous = visible(row);
      if (!previous.every((item,i)=>item.role === restored[i]?.role && item.text === restored[i]?.text)) {
        // Never discard a local transcript to reconstruct a different projection.
        throw fault('history');
      }
      previous.forEach((item,i)=>{
        if (item.timestampMs == null && restored[i].timestampMs != null) item.timestampMs = restored[i].timestampMs;
      });
      if (restored.length > previous.length) {
        row.messages.push(...restored.slice(previous.length));
        revision(row);
      }
      assignAutomaticTitle(row);
      app.commit();
    } catch {
      app.report('guardian.takeover',fault('history'));
    }
  }
  async repair(engine,ticket) {
    const app = this.app;
    const issue = app.ui.guardian.issues?.find(i=>i.ticket_id === ticket);
    demand(issue && !['closed','resolved'].includes(issue.status),'changed');
    const result = await engine.call('guardian.repair',{ticket_id:ticket});
    demand(result.logical_session_id && result.session_id && app.engine === engine,'sync');
    const old = app.history.sessions.find(r=>r.repairTicketID === ticket);
    if (old) {
      demand(old.id === result.logical_session_id,'changed');
      old.archived = false;
      select(app.history,old.id);
    } else app.add({...session(result.title,result.logical_session_id),repairTicketID:ticket,syncAccountID:app.account.account_id});
    app.turns.bind(result.logical_session_id,result.session_id);
    app.commit();
  }
}
module.exports = {WorkspaceSync,recoveredTranscript};
