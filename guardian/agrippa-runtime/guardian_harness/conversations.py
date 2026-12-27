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

    def open(self, params, service=None):
        cid = params['conversation_id']
        sync = params.get('sync')
        from .project_rpc import artifact_directory, bind_project
        with self.lock:
            row = self.store.conversation(cid)
            if requested := params.get('cwd'):
                directory = Path(requested)
                if not directory.is_absolute() or not directory.is_dir() or (row and directory.resolve() != Path(row['cwd'])):
                    raise ValueError('conversation project unavailable or changed')
            if sync and row:
                record = service.records.get(sync['logical_session_id'])
                if (not record or self.db.get_compression_tip(record['stored_session_id']) !=
                        self.db.get_compression_tip(row['stored_id'])):
                    raise ValueError('canonical and synchronized sessions differ; explicit recovery required')
            sid, session = self.live(cid)
            if sid:
                self.row(cid)
                bind_project(self, session, row, params.get('cwd'),params.get('watch_id'))
                return self.open_result(cid, sid, row)
            if row:
                self.row(cid)
                self.idle(cid)  # a detached transport must not spawn a second writer
                result = self.rpc('session.resume', {'session_id': row['stored_id'],
                                  'source': 'guardian_hatch' if row['parent_id'] else 'guardian',
                                  'eager_build': True, 'desktop_use_config': True})
            else:
                if params.get('require_existing'):
                    raise ValueError('saved canonical binding is missing; never reconstruct it from display text')
                title, messages = params.get('title', ''), params.get('messages', [])
                if sync:
                    logical = sync['logical_session_id']
                    if not params.get('cwd'):
                        raise ValueError('synchronized conversation requires a workspace')
                    opened = service.create(logical, params['cwd'], title, messages, sync.get('workspace_id'))
                    if opened['status'] != 'ready':
                        raise ValueError('synchronized conversation is paused')
                    stored_id = service.records[logical]['stored_session_id']
                    if self.store.rows('SELECT 1 FROM agrippa_conversations WHERE stored_id=?', (stored_id,)):
                        raise ValueError('synchronized session already belongs to another conversation')
                    result = {'session_id': opened['session_id'], 'stored_session_id': stored_id}
                else:
                    result = self.rpc('session.create', {
                        'source': 'guardian', 'cwd': params.get('cwd') or str(artifact_directory(self, cid, create=True)),
                        'title': title, 'messages': messages})
                session = self.server._sessions[result['session_id']]
                if session.get('_agrippa_conversation') not in (None, cid):
                    raise ValueError('live session already belongs to another conversation')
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
                seed = self.server._coerce_seed_history(messages) if not sync else []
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
            bind_project(self, session, row, params.get('cwd'),params.get('watch_id'))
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

    def check_recovery(self, cid, service):
        with self.lock:
            row = self.store.conversation(cid)
            previous = service.records.get(cid)
            if row and (not previous or previous['stored_session_id'] != row['stored_id']):
                raise ValueError('existing unrelated conversation')
            for session in list(self.server._sessions.values()):
                if session.get('_agrippa_conversation') == cid and session.get('running'):
                    raise ValueError('previous local runtime is still draining')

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
            session = self.server._sessions[record['runtime_session_id']]
            if record.get('members'):
                from .project_rpc import bind_project
                for old in list(self.server._sessions.values()):
                    if old is not session and old.get('_agrippa_conversation') == cid:
                        old.pop('_agrippa_conversation', None)
                def supersede(conn):
                    conn.execute("""UPDATE agrippa_operations SET status='failed',
                        error='Superseded by a verified device handoff. Check the saved tool results.'
                        WHERE conversation_id=? AND status IN ('unknown','running','cancel_requested')""", (cid,))
                    conn.execute("UPDATE agrippa_sync_intents SET status='complete' WHERE conversation_id=?", (cid,))
                    if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agrippa_project_bindings'").fetchone():
                        conn.execute('DELETE FROM agrippa_project_bindings WHERE conversation_id=?', (cid,))
                self.store.write(supersede)
                bind_project(self, session, self.row(cid), record['cwd'])
            session['_agrippa_conversation'] = cid
            return parent

    def continue_recovered(self, cid, service):
        from .handoff import CONTINUE
        with self.lock:
            parent = self.adopt_recovered(cid, service)
            record = service.records[cid]
            source = record['published_turn']['operation_id']
            oid = str(uuid.uuid5(uuid.NAMESPACE_URL, json.dumps([service.account, cid, source, record['epoch']])))
            service.renew(cid, force=True)
            handoff = {'operation_id': oid, 'stored_session_id': record['stored_session_id'],
                       'cwd': record['cwd'], 'parent_conversation_id': parent}
            with service.lock:
                service.handoffs[cid] = handoff
            # Bind the native stream before the first token or approval arrives.
            service.notify(service.status())
            receipt = self.submit({'conversation_id': cid, 'operation_id': oid, 'text': CONTINUE,
                                   'summary_ids': []}, continuation=True)
            if receipt['status'] not in ('running', 'complete'):
                raise ValueError('automatic admission could not be verified')

    def operation(self, params):
        oid = params['operation_id']
        branch = params.get('close_missing_branch')
        if branch:
            # Serialize with _fork. A late create must encounter the failed
            # receipt before it can import history or publish a child.
            def resolve(conn):
                saved = self.store.operation_on(conn, oid)
                if saved:
                    return saved
                parent, child = branch['parent_id'], branch['child_id']
                lookup = 'SELECT 1 FROM agrippa_conversations WHERE conversation_id=?'
                if not conn.execute(lookup, (parent,)).fetchone() or conn.execute(lookup, (child,)).fetchone():
                    raise ValueError('cannot verify missing branch')
                self.store.reserve(conn, oid, 'hatch', child, params, status='failed')
                return self.store.operation_on(conn, oid)
            with self.lock:
                row = self.store.write(resolve)
        else:
            row = self.store.operation(oid)
        result = self.store.result(row, oid)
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
            # Import an immutable saved boundary into its own conversation.
            # Only a file restore needs the parent and shared project idle.
            if params.get('restore') is not None:
                self.idle(parent['conversation_id'])
            origin = revision_origin(self, parent, params) if revision else None
            aid = origin['anchor_id'] if origin else params['anchor_id']
            anchor = self.store.anchor(aid)
            if anchor['conversation_id'] != parent['conversation_id'] or not can_resume(anchor['fingerprint'], self.fingerprint):
                raise ValueError('anchor belongs to another conversation or runtime')
            if self.store.conversation(cid):
                raise ValueError('child identity already exists')
            state = copy.deepcopy(anchor['state'])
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

    def route(self, params):
        from tui_gateway.transport import current_transport
        from .conversation_routes import queue_selection
        cid = params['conversation_id']
        with self.lock:
            _, session = self.live(cid)
            if current_transport() is None or session is None or not session.get('_agrippa_operation'):
                return {'conversation_id': cid, 'accepted': False}
            queue_selection(self.server, session, params['route'])
            return {'conversation_id': cid, 'accepted': True}

    def _close_interrupted_turn(self, row, session):
        """Keep a failed request historical when the provider merges adjacent users."""
        previous = self.store.rows(
            """SELECT status FROM agrippa_operations WHERE conversation_id=? AND kind='submit'
               ORDER BY rowid DESC LIMIT 1""", (row['conversation_id'],))
        if not previous or previous[0]['status'] != 'failed':
            return
        stored = row['stored_id']
        with session['history_lock']:
            tail = self.store.rows(
                'SELECT role FROM messages WHERE session_id=? AND active=1 ORDER BY id DESC LIMIT 1',
                (stored,))
            if not tail or tail[0]['role'] not in ('user', 'tool'):
                return
            # Append rather than rewrite the cached prefix or discard tool results.
            # The durable assistant boundary also survives a crash before admission.
            notice = ('[Agrippa: Previous turn interrupted. Do not resume it unless explicitly '
                      'requested. Changes may already have occurred; verify before retrying.]')
            message_id = self.db.append_message(stored, 'assistant', notice)
            session['history'].append({'role': 'assistant', 'content': notice, '_row_id': message_id})
            session['history_version'] = session.get('history_version', 0) + 1

    def submit(self, params, *, continuation=False):
        route = params.get('desktop_route')
        # A credential is transient; never include it in a durable operation.
        params = {k: v for k, v in params.items() if k != 'desktop_route'}
        params, guidance = turn_guidance(params)
        if continuation:
            from .handoff import GUIDANCE
            guidance = GUIDANCE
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
            if route is not None:
                from .conversation_routes import queue_selection
                queue_selection(self.server, session, route)
            from .project_rpc import artifact_directory
            inline = artifact_directory(self, cid, create=True)
            if not continuation:
                self._close_interrupted_turn(row, session)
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
            if params.get('purpose', 'normal') == 'normal':
                session['_agrippa_continuable'] = oid
            from .nested_conversation import bind_request
            bind_request(self, session, oid)
            session['_agrippa_guidance'] = guidance
            session['_agrippa_artifact_note'] = (
                f'Agrippa stores generated inline examples in this private directory: {inline}. '
                'For temporary diagrams, sample documents, and other files made for the reply, '
                'write the file there with a unique name. Use ![description](artifact:filename.svg) '
                'for an image and [label](artifact:filename.ext) for any other file. '
                'Use the project location for edits or deliverables the user explicitly requests there.\n\n')
            session['_agrippa_steer'] = lambda messages: consume_steers(self, sid, session, oid, messages)
            try:
                self.rpc('prompt.submit', {'session_id': sid, 'text': text,
                                           **({'display_kind': 'hidden'} if continuation else {})})
            except Exception:
                # A non-atomic transport/provider boundary is never guessed safe
                # to repeat. Status, not retry, is the recovery path.
                self.store.finish(oid, 'unknown', error='Admission outcome requires reconciliation; do not resend automatically.')
                session.pop('_agrippa_operation', None)
                session.pop('_agrippa_continuable', None)
                session.pop('_agrippa_guidance', None)
                session.pop('_agrippa_artifact_note', None)
                session.pop('_agrippa_steer', None)
            return self.operation({'operation_id': oid})

    def cancel(self, params):
        with self.lock:
            row = self.store.operation(params['operation_id'])
            cid, oid = params['conversation_id'], params['operation_id']
            if row and (row['kind'] != 'submit' or row['conversation_id'] != cid):
                raise ValueError('operation does not belong to this conversation')
            if not row or row['status'] == 'unknown':
                self.row(cid)
                _, live = self.live(cid, owned=False)
                if live and (live.get('running') or live.get('_agrippa_operation')):
                    raise ValueError('conversation still has live work')
                if not row:
                    # Fence a delayed submission against this cancelled ID.
                    self.store.write(lambda c: self.store.reserve(c, oid, 'submit', cid, params, status='failed'))
                else:
                    self.store.finish(oid, 'failed', error='Stopped waiting for an unconfirmed operation.')
                return self.operation(params)
            if row['status'] not in ('running', 'cancel_requested'):
                return self.store.result(row)
            sid, session = self.live(params['conversation_id'])
            if session is None or session.get('_agrippa_operation') != params['operation_id']:
                raise ValueError('active operation unavailable')
            self.rpc('session.interrupt', {'session_id': sid})
            self.store.write(lambda c: c.execute("UPDATE agrippa_operations SET status='cancel_requested' WHERE operation_id=? AND status='running'", (params['operation_id'],)))
            from .lifecycle import end_turn
            end_turn(session)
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
            sid, running = self.live(cid)
            operation = running.get('_agrippa_continuable') if running and 'devices' in params else None
            if not operation or running.get('_agrippa_operation') != operation:
                operation = None
                self.idle(cid)
            self.store.write(lambda c: c.execute("INSERT INTO agrippa_sync_intents VALUES (?,'pending') ON CONFLICT(conversation_id) DO UPDATE SET status='pending'", (cid,)))
            if params.get('devices') == []:
                # Stopping a share does not require the project's files, model,
                # or a freshly resumed agent. A closed conversation has no live ID.
                result = service.detach(cid, row['stored_id'], sid or '', operation=operation)
            else:
                # Bulk sync reads the canonical DB. Creating an agent for every
                # old chat would retain live runtimes for the entire folder.
                if not operation and params.get('devices') is None:
                    sid = self.open({'conversation_id': cid})['session_id']
                result = service.adopt(cid, row['stored_id'], row['cwd'], row['title'], params.get('workspace_id'),
                                       runtime_session_id=sid or '', display_title=params.get('display_title'),
                                       devices=params.get('devices'), operation=operation)
            self.store.write(lambda c: c.execute("UPDATE agrippa_sync_intents SET status='complete' WHERE conversation_id=?", (cid,)))
            return result

    def rename(self, params, service):
        cid = params['conversation_id']
        logical = (params.get('sync') or {}).get('logical_session_id', cid)
        with self.lock:
            return service.rename(logical, self.row(cid)['stored_id'], params['display_title'])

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
            from .lifecycle import end_turn
            end_turn(session)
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
