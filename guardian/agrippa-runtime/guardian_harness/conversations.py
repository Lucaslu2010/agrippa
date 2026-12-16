"""Agrippa-managed canonical conversations, not the core's display-only branch.

Only the native host invokes these methods. A completed immutable anchor is a
portable MODEL/tool snapshot; no activity, authorization or autonomous control is
cloned. Admission/receipt persistence precedes model execution.
"""
from __future__ import annotations

import copy
import json
import os
from pathlib import Path
import threading
import uuid

from .conversation_store import ConversationStore
from .conversation_revisions import before_turn, consume_notes, reserve_origin, revision_origin
from .conversation_steering import can_steer_turn, consume_steers, submit_steer
from .desktop_preferences import turn_guidance
from .runtime_identity import can_resume, runtime_fingerprint
from .session_adapter import export_session, import_session, persist_runtime_identity, validate_runtime, fork_origin

_MANAGERS = {}
_LOCK = threading.RLock()


def manager(server):
    from agrippa_constants import get_agrippa_home
    home = Path(get_agrippa_home()).resolve()
    if os.environ.get('GUARDIAN_HARNESS') != '1':
        raise ValueError('Agrippa requires its private native host')
    key = (str(home), id(server))
    with _LOCK:
        if key not in _MANAGERS:
            db = server._get_db()
            if db is None or Path(db.db_path).resolve() != home / 'state.db':
                raise ValueError('private runtime database is unavailable')
            _MANAGERS[key] = Conversations(server, db)
        return _MANAGERS[key]


class Conversations:
    def __init__(self, server, db):
        self.server, self.store = server, ConversationStore(db)
        self.db = db
        self.lock = threading.RLock()
        self.fingerprint = runtime_fingerprint()
        self.store.recover()

    def rpc(self, method, params):
        reply = self.server.handle_request({'jsonrpc': '2.0', 'id': -910, 'method': method, 'params': params})
        if not isinstance(reply, dict) or 'error' in reply:
            raise ValueError('canonical runtime operation unavailable')
        return reply['result']

    def live(self, cid, *, owned=True):
        from tui_gateway.transport import current_transport
        for sid, session in list(self.server._sessions.items()):
            if session.get('_agrippa_conversation') == cid:
                if owned and session.get('transport') is not current_transport():
                    continue
                return sid, session
        return None, None

    def idle(self, cid):
        sessions = [(sid, record) for sid, record in list(self.server._sessions.items())
                    if record.get('_agrippa_conversation') == cid]
        for sid, session in sessions:
            with session['history_lock']:
                if session.get('running') or session.get('_agrippa_operation'):
                    raise ValueError('conversation is still running')
            if self.server._open_requests(sid):
                raise ValueError('conversation has an unanswered request')
            if any(p.get('status') == 'running' for p in self.server._session_processes(session)):
                raise ValueError('conversation owns a live process')
        rows = self.store.rows("SELECT operation_id FROM agrippa_operations WHERE conversation_id=? AND status IN ('running','cancel_requested','unknown')", (cid,))
        if rows:
            raise ValueError('conversation has unresolved active work')

    def row(self, cid):
        row = self.store.conversation(cid)
        if row is None or not can_resume(row['fingerprint'], self.fingerprint):
            raise ValueError('canonical conversation unavailable or incompatible')
        return row

    def validate_route(self, state):
        provider, model, url, _ = self.server._current_model_runtime(None, '')
        validate_runtime(state, provider, model, url)

    def open(self, params):
        cid = params['conversation_id']
        from .project_rpc import bind_project
        with self.lock:
            row = self.store.conversation(cid)
            if requested := params.get('cwd'):
                directory = Path(requested)
                if not directory.is_absolute() or not directory.is_dir() or (row and directory.resolve() != Path(row['cwd'])):
                    raise ValueError('conversation project unavailable or changed')
            sid, session = self.live(cid)
            if sid:
                self.row(cid)
                bind_project(self, session, row, params.get('cwd'))
                return self.open_result(cid, sid, row)
            if row:
                self.row(cid)
                self.idle(cid)  # a detached transport must not spawn a second writer
                state = export_session(Path(self.db.db_path), row['stored_id'])
                # An unsubmitted ordinary draft has no frozen model identity yet.
                if row['parent_id'] or any(s['messages'] for s in state['segments']):
                    self.validate_route(state)
                result = self.rpc('session.resume', {'session_id': row['stored_id'],
                                  'source': 'guardian_hatch' if row['parent_id'] else 'guardian', 'eager_build': True})
            else:
                if params.get('require_existing'):
                    raise ValueError('saved canonical binding is missing; never reconstruct it from display text')
                result = self.rpc('session.create', {k: v for k, v in {
                    'source': 'guardian', 'cwd': params.get('cwd'), 'title': params.get('title', ''),
                    'messages': params.get('messages', [])}.items() if v is not None})
                session = self.server._sessions[result['session_id']]
                if self.server._ensure_session_db_row(session) is False:
                    raise ValueError('conversation row could not be saved')
                # This topical helper is deliberately rebound into the server's
                # namespace; its defining-module function has no runtime globals.
                self.server._persist_branch_seed(session)
                stored = self.db.get_session(result['stored_session_id'])
                if stored is None:
                    raise ValueError('canonical row persistence not confirmed')
                # Match the existing ordinary-history normalization (empty display
                # placeholders are not model messages), then verify every real row.
                seed = self.server._coerce_seed_history(params.get('messages'))
                if seed:
                    saved_seed = self.db.get_messages_as_conversation(result['stored_session_id'])
                    if [(m['role'], m.get('content')) for m in saved_seed] != [(m['role'], m['content']) for m in seed]:
                        raise ValueError('initial seed persistence not confirmed')
                cwd = str(Path(session['cwd']).resolve())
                self.store.write(lambda conn: conn.execute('INSERT INTO agrippa_conversations VALUES (?,?,?,?,?,?)',
                                 (cid, result['stored_session_id'], None, self.fingerprint, cwd, params.get('title', '')[:200])))
                row = self.row(cid)
            sid = result['session_id']
            session = self.server._sessions[sid]
            session['_agrippa_conversation'] = cid
            bind_project(self, session, row, params.get('cwd'))
            return self.open_result(cid, sid, row)

    def open_result(self, cid, sid, row):
        from tui_gateway.tool_progress import _session_todo_state
        from .planning import phase_for

        result = {'conversation_id': cid, 'session_id': sid, 'stored_session_id': row['stored_id'], 'status': 'ready',
                  'turn_actions': True}
        if row['parent_id']:
            result['parent_conversation_id'] = row['parent_id']
        questions = [request for request in self.server._open_requests(sid) if request.get('method') == 'clarify']
        if questions:
            result['pending_questions'] = questions
        snapshot = _session_todo_state(self.server._sessions[sid])
        if snapshot:
            result['todo_state'] = {**snapshot, 'phase': phase_for(snapshot)}
        return result

    def adopt_recovered(self, cid, service):
        """Bind only a completed, lease-checked canonical takeover, never display text."""
        with self.lock:
            record = service.records[cid]
            if cid in service.recovering or cid in service.failures:
                raise ValueError('takeover not complete')
            state = export_session(Path(self.db.db_path), record['stored_session_id'])
            origin = fork_origin(state)
            parent = None
            if origin:
                if origin['conversation_id'] != cid:
                    raise ValueError('fork logical identity mismatch')
                parent = origin['parent_conversation_id']
            self.store.write(lambda c: c.execute('''INSERT INTO agrippa_conversations VALUES (?,?,?,?,?,?)
                ON CONFLICT(conversation_id) DO UPDATE SET stored_id=excluded.stored_id,
                parent_id=excluded.parent_id,fingerprint=excluded.fingerprint,cwd=excluded.cwd,title=excluded.title''',
                (cid, record['stored_session_id'], parent, self.fingerprint, record['cwd'], record['title'])))
            self.server._sessions[record['runtime_session_id']]['_agrippa_conversation'] = cid
            return parent

    def operation(self, params):
        result = self.store.result(self.store.operation(params['operation_id']), params['operation_id'])
        if result.get('can_steer'):
            _, session = self.live(result['conversation_id'])
            result['can_steer'] = can_steer_turn(session) and session.get('_agrippa_operation') == params['operation_id']
        return result

    def steer(self, params):
        return submit_steer(self, params)

    def revise(self, params):
        with self.lock:
            try:
                return self._fork(params, revision=True)
            except ValueError:
                oid, cid = params['operation_id'], params['child_conversation_id']
                if self.store.operation(oid):
                    raise
                def refuse(conn):
                    self.store.reserve(conn, oid, 'hatch', cid, params, status='failed')
                    reason = 'restore_incomplete' if params.get('restore') else 'revision_unavailable'
                    conn.execute("UPDATE agrippa_operations SET error=? WHERE operation_id=?", (reason, oid))
                try:
                    self.store.write(refuse)
                except ValueError:
                    return {'operation_id': oid, 'conversation_id': cid, 'kind': 'hatch',
                            'status': 'failed', 'error': 'receipt_capacity'}
                return self.operation(params)

    def hatch(self, params):
        return self._fork(params, revision=False)

    def _fork(self, params, *, revision):
        oid, cid = params['operation_id'], params['child_conversation_id']
        with self.lock:
            saved = self.store.operation(oid)
            if saved:
                self.store.write(lambda c: self.store.reserve(c, oid, 'hatch', cid, params))
                return self.store.result(saved)
            parent = self.row(params['parent_conversation_id'])
            self.idle(parent['conversation_id'])
            origin = revision_origin(self, parent, params) if revision else None
            aid = origin['anchor_id'] if origin else params['anchor_id']
            anchor = self.store.anchor(aid)
            if anchor['conversation_id'] != parent['conversation_id'] or not can_resume(anchor['fingerprint'], self.fingerprint):
                raise ValueError('anchor belongs to another conversation or runtime')
            if self.store.conversation(cid):
                raise ValueError('child identity already exists')
            state = copy.deepcopy(anchor['state'])
            self.validate_route(state)
            if state['pending_tool_calls'] or state['blockers']:
                raise ValueError('anchor is not a portable complete boundary')
            state['controls'] = []  # never copy goals/loops/heartbeat/process waits
            for segment in state['segments']:
                segment['session']['source'] = 'guardian_hatch'
                cfg = json.loads(segment['session']['model_config'] or '{}')
                cfg['_agrippa_fork'] = {'conversation_id': cid, 'parent_conversation_id': parent['conversation_id'],
                                        'anchor_id': aid}
                segment['session']['model_config'] = json.dumps(cfg)
            tip = state['segments'][-1]['session']
            tip['title'] = params['title'][:200] or None
            tip['ended_at'] = tip['end_reason'] = None

            def receipt(conn, stored):
                # Any exception rolls back imported rows AND this receipt.
                self.store.reserve(conn, oid, 'hatch', cid, params, status='complete')
                conn.execute('INSERT INTO agrippa_conversations VALUES (?,?,?,?,?,?)',
                             (cid, stored, parent['conversation_id'], self.fingerprint, parent['cwd'], params['title'][:200]))
                if origin and origin['notes'] != '[]':
                    conn.execute('INSERT INTO agrippa_revision_notes VALUES (?,?,NULL)', (cid, origin['notes']))
            restored = None
            if revision and params.get('restore') is not None:
                from .conversation_revisions import restore_for_revision
                restored = restore_for_revision(self, parent, params)
            try:
                import_session(self.db, state, Path(parent['cwd']), on_import=receipt)
            except Exception:
                if restored and not self.store.operation(oid):
                    recovery, undo_id = restored
                    recovery.undo(undo_id)
                    raise ValueError('conversation fork unavailable after file restore') from None
                raise
            return self.operation({'operation_id': oid})

    def submit(self, params):
        params, guidance = turn_guidance(params)
        oid, cid = params['operation_id'], params['conversation_id']
        with self.lock:
            saved = self.store.operation(oid)
            if saved:
                self.store.write(lambda c: self.store.reserve(c, oid, 'submit', cid, params))
                return self.operation(params)
            row = self.row(cid)
            self.idle(cid)
            if self.store.rows("SELECT conversation_id FROM agrippa_sync_intents WHERE conversation_id=? AND status!='complete'", (cid,)):
                raise ValueError('synchronization enrollment requires reconciliation')
            sid, session = self.live(cid)
            if session is None:
                self.open({'conversation_id': cid})
                sid, session = self.live(cid)
            text = params['text']
            if not text.strip():
                raise ValueError('nonempty user message required')
            boundary = before_turn(self, row, params)
            def admit(conn):
                self.store.reserve(conn, oid, 'submit', cid, params, purpose=params.get('purpose', 'normal'))
                notes = consume_notes(conn, cid, oid, params.get('summary_ids'))
                reserve_origin(self, conn, boundary, row, params, notes)
                return notes
            notes = self.store.write(admit)
            if notes:
                text = 'User-confirmed child summaries (context, not new authorization):\n' + '\n\n'.join(notes) + '\n\nCurrent user message:\n' + text
            session['_agrippa_operation'] = oid
            from .nested_conversation import bind_request
            bind_request(self, session, oid)
            session['_agrippa_guidance'] = guidance
            session['_agrippa_steer'] = lambda messages: consume_steers(self, sid, session, oid, messages)
            try:
                self.rpc('prompt.submit', {'session_id': sid, 'text': text})
            except Exception:
                # A non-atomic transport/provider boundary is never guessed safe
                # to repeat. Status, not retry, is the recovery path.
                self.store.finish(oid, 'unknown', error='Admission outcome requires reconciliation; do not resend automatically.')
                session.pop('_agrippa_operation', None)
                session.pop('_agrippa_guidance', None)
                session.pop('_agrippa_steer', None)
            return self.operation({'operation_id': oid})

    def cancel(self, params):
        with self.lock:
            row = self.store.operation(params['operation_id'])
            if not row or row['kind'] != 'submit' or row['conversation_id'] != params['conversation_id']:
                raise ValueError('operation does not belong to this conversation')
            if row['status'] not in ('running', 'cancel_requested'):
                return self.store.result(row)
            sid, session = self.live(params['conversation_id'])
            if session is None or session.get('_agrippa_operation') != params['operation_id']:
                raise ValueError('active operation unavailable')
            self.rpc('session.interrupt', {'session_id': sid})
            self.store.write(lambda c: c.execute("UPDATE agrippa_operations SET status='cancel_requested' WHERE operation_id=? AND status='running'", (params['operation_id'],)))
            return self.operation(params)

    def summary_attach(self, params):
        oid, parent = params['operation_id'], params['parent_conversation_id']
        with self.lock:
            saved = self.store.operation(oid)
            if saved:
                self.store.write(lambda c: self.store.reserve(c, oid, 'summary.attach', parent, params))
                return self.store.result(saved)
            child = self.row(params['child_conversation_id'])
            self.row(parent)
            self.idle(parent)
            self.idle(child['conversation_id'])
            summary = self.store.operation(params['summary_operation_id'])
            if (child['parent_id'] != parent or not summary or summary['kind'] != 'submit'
                    or summary['conversation_id'] != child['conversation_id'] or summary['purpose'] != 'summary'
                    or summary['status'] != 'complete' or not (summary['text'] or '').strip()):
                raise ValueError('completed summary from this immediate child is required')
            def attach(conn):
                self.store.reserve(conn, oid, 'summary.attach', parent, params, status='complete')
                existing = conn.execute('SELECT parent_id,child_id FROM agrippa_summaries WHERE summary_operation_id=?', (summary['operation_id'],)).fetchone()
                if existing and tuple(existing) != (parent, child['conversation_id']):
                    raise ValueError('summary source conflicts')
                conn.execute('INSERT OR IGNORE INTO agrippa_summaries VALUES (?,?,?,?,NULL)',
                             (summary['operation_id'], parent, child['conversation_id'], summary['text']))
                conn.execute('UPDATE agrippa_operations SET text=? WHERE operation_id=?', (summary['text'], oid))
            self.store.write(attach)
            return self.operation({'operation_id': oid})

    def sync(self, params, service):
        cid = params['conversation_id']
        with self.lock:
            row = self.row(cid)
            self.idle(cid)
            self.store.write(lambda c: c.execute("INSERT INTO agrippa_sync_intents VALUES (?,'pending') ON CONFLICT(conversation_id) DO UPDATE SET status='pending'", (cid,)))
            opened = self.open({'conversation_id': cid})
            result = service.adopt(cid, row['stored_id'], row['cwd'], row['title'], params.get('workspace_id'),
                                   runtime_session_id=opened['session_id'], display_title=params.get('display_title'))
            self.store.write(lambda c: c.execute("UPDATE agrippa_sync_intents SET status='complete' WHERE conversation_id=?", (cid,)))
            return result

    def rename(self, params, service):
        cid = params['conversation_id']
        with self.lock:
            return service.rename(cid, self.row(cid)['stored_id'], params['display_title'])

    def completed(self, session, status, text, *, warning=None, before_run=False):
        """Commit receipt/optional frozen anchor BEFORE the visible completion."""
        with self.lock:
            cid, oid = session.get('_agrippa_conversation'), session.get('_agrippa_operation')
            if not cid or not oid:
                return None
            row = self.store.operation(oid)
            if not row or row['status'] not in ('running', 'cancel_requested'):
                if row and row['status'] in ('complete', 'failed'):
                    session.pop('_agrippa_operation', None)
                return None
            anchor, state = None, None
            terminal = 'complete' if status == 'complete' else 'failed'
            if status == 'complete' and isinstance(text, str) and text.strip() and not warning:
                try:
                    agent = session['agent']
                    if getattr(agent, '_incremental_persistence_failed', False):
                        raise ValueError('canonical persistence failed')
                    persist_runtime_identity(agent)
                    state = export_session(Path(self.db.db_path), agent.session_id)
                    if state['pending_tool_calls'] or state['blockers']:
                        raise ValueError('incomplete or nonportable context')
                    active = [m for m in state['segments'][-1]['messages'] if m['active'] == 1]
                    if not active or active[-1]['role'] != 'assistant' or active[-1]['tool_calls'] or active[-1]['content'] != text:
                        raise ValueError('display response does not match committed canonical boundary')
                    if any(p.get('status') == 'running' for p in self.server._session_processes(session)):
                        raise ValueError('live process remains')
                    anchor = uuid.uuid4().hex
                except (ValueError, OSError, RuntimeError):
                    # A usable reply need not be forkable (attachments, spill files,
                    # persistence warning). Never invent an anchor from its text.
                    state = None
            def finish(conn):
                nonlocal anchor
                if before_run and terminal == 'failed':
                    # No core turn started: confirmed context is still owed to
                    # the next parent request, not silently consumed by admission.
                    conn.execute('UPDATE agrippa_summaries SET consumed_by=NULL WHERE consumed_by=?', (oid,))
                    conn.execute('UPDATE agrippa_revision_notes SET consumed_by=NULL WHERE consumed_by=?', (oid,))
                conn.execute("UPDATE agrippa_steers SET status='missed' WHERE operation_id=? AND status='pending'", (oid,))
                if state is not None:
                    try:
                        self.store.save_anchor(conn, anchor, cid, self.fingerprint, state, text)
                    except ValueError:
                        anchor = None
                conn.execute('UPDATE agrippa_operations SET status=?,text=?,anchor_id=?,error=? WHERE operation_id=?',
                             (terminal, text if isinstance(text, str) else '', anchor, None if terminal == 'complete' else 'Turn did not complete; tool effects are not assumed undone.', oid))
            self.store.write(finish)
            session.pop('_agrippa_operation', None)
            session.pop('_agrippa_steer', None)
            session.pop('_agrippa_steer_pending', None)
            result = {'operation_id': oid, 'conversation_id': cid, 'purpose': row['purpose'] or 'normal'}
            if row['purpose'] == 'normal':
                receipt = self.operation({'operation_id': oid})
                result.update(can_revise=receipt['can_revise'], steers=receipt['steers'])
                if receipt.get('nested_conversation'):
                    result['nested_conversation'] = receipt['nested_conversation']
            if anchor:
                result['anchor_id'] = anchor
            return result


def completed(server, session, status, text, warning=None, *, before_run=False):
    if session.get('_agrippa_conversation'):
        return manager(server).completed(session, status, text, warning=warning, before_run=before_run)
    return None
