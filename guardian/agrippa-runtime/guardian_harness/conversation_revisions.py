from __future__ import annotations

import json
from pathlib import Path
import uuid

from .conversation_store import AnchorCapacityReached
from .session_adapter import export_session, fork_origin
from .runtime_identity import can_resume


def before_turn(manager, row, params):
    """Reuse a verified completion or record the initial state of a new branch.

    An ordinary legacy seed and an interrupted turn have no trusted predecessor.
    They remain usable for chat without acquiring a revision boundary.
    """
    if not params.get('message_id') or params.get('purpose', 'normal') != 'normal':
        return None
    cid = row['conversation_id']
    previous = manager.store.rows(
        """SELECT anchor_id, status FROM agrippa_operations
           WHERE conversation_id=? AND kind='submit' ORDER BY rowid DESC LIMIT 1""", (cid,))
    if previous and (previous[0]['status'] != 'complete' or not previous[0]['anchor_id']):
        return None
    try:
        current = export_session(Path(manager.db.db_path), row['stored_id'])
        if current['pending_tool_calls'] or current['blockers']:
            return None
        if previous:
            aid = previous[0]['anchor_id']
            anchor = manager.store.anchor(aid)
            if anchor['conversation_id'] != cid or not can_resume(anchor['fingerprint'], manager.fingerprint):
                return None
            if _replay(current) != _replay(anchor['state']):
                return None
            manager.validate_route(anchor['state'])
            return aid, None
        if row['parent_id']:
            origin = fork_origin(current)
            if not origin or origin['conversation_id'] != cid or origin['parent_conversation_id'] != row['parent_id']:
                return None
            manager.validate_route(current)
        elif any(segment['messages'] for segment in current['segments']):
            return None
        else:
            provider, model, url, _ = manager.server._current_model_runtime(None, '')
            tip = current['segments'][-1]['session']
            config = {'provider': provider, 'model': model}
            if url:
                config['base_url'] = url
            tip['model'], tip['model_config'] = model, json.dumps(config)
            manager.validate_route(current)
        return uuid.uuid4().hex, current
    except (OSError, ValueError, RuntimeError):
        return None


def _replay(snapshot):
    return [(tuple(segment['session'][key] for key in
                   ('id', 'model', 'model_config', 'system_prompt', 'tool_names')), segment['messages'])
            for segment in snapshot['segments']]


def reserve_origin(manager, conn, boundary, row, params, notes):
    if boundary is None:
        return
    aid, state = boundary
    if state is not None:
        try:
            manager.store.save_anchor(conn, aid, row['conversation_id'], manager.fingerprint, state, '')
        except AnchorCapacityReached:
            return
    conn.execute('INSERT INTO agrippa_turn_origins VALUES (?,?,?,?,?)',
                 (params['operation_id'], params['message_id'], aid, row['cwd'], json.dumps(notes)))


def revision_origin(manager, parent, params):
    oid = params['source_operation_id']
    source = manager.store.operation(oid)
    origins = manager.store.rows('SELECT * FROM agrippa_turn_origins WHERE operation_id=?', (oid,))
    if (not source or source['kind'] != 'submit' or source['purpose'] != 'normal'
            or source['conversation_id'] != parent['conversation_id'] or source['status'] not in ('complete', 'failed')
            or not origins or origins[0]['message_id'] != params['source_message_id']
            or origins[0]['cwd'] != parent['cwd'] or str(Path(parent['cwd']).resolve()) != parent['cwd']):
        raise ValueError('the original turn has no matching revision boundary')
    return origins[0]


def consume_notes(conn, cid, oid, summary_ids=None):
    notes = []
    inherited = conn.execute('SELECT notes FROM agrippa_revision_notes WHERE child_id=? AND consumed_by IS NULL',
                             (cid,)).fetchone()
    if inherited:
        notes.extend(json.loads(inherited[0]))
        conn.execute('UPDATE agrippa_revision_notes SET consumed_by=? WHERE child_id=?', (oid, cid))
    allowed = set(summary_ids) if summary_ids is not None else None
    pending = conn.execute('SELECT summary_operation_id,text FROM agrippa_summaries '
                           'WHERE parent_id=? AND consumed_by IS NULL ORDER BY rowid', (cid,)).fetchall()
    for summary_id, text in pending:
        if allowed is None or summary_id in allowed:
            notes.append(text)
            conn.execute('UPDATE agrippa_summaries SET consumed_by=? WHERE summary_operation_id=? AND parent_id=?',
                         (oid, summary_id, cid))
    return notes


def restore_for_revision(manager, parent, params):
    from .project_rpc import project_for, _require_idle
    from .project_history import History
    from .project_restore import Recovery

    if params.get('mode') != 'rewind':
        raise ValueError('only a rewind can restore files')
    cid = parent['conversation_id']
    project = project_for(manager, cid)
    _require_idle(manager, project)
    recovery = Recovery(History(manager.store, project, cid))
    spec = params['restore']
    result = recovery.apply(spec['preview_id'], spec['paths'], expected_operation=params['source_operation_id'])
    if result['status'] != 'complete':
        raise ValueError('check recovery history before retrying')
    return recovery, result['undo_id']
