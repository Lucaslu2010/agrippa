"""Authenticated local project operations. The host selects a conversation, never a filesystem root."""
from __future__ import annotations

import logging
import os
from pathlib import Path

from pydantic import ValidationError

from .project_files import Project, WorkspaceError, root_key

_log = logging.getLogger(__name__)
_PREFIX = 'agrippa.workspace.'


def bind_project(coordinator, session, row, requested):
    session.pop('_agrippa_project', None)
    if not session.get('explicit_cwd') or not session.get('cwd'):
        return
    root = Path(row['cwd'])
    home = Path(coordinator.db.db_path).resolve().parent
    runtime = Path(__file__).resolve().parents[1]
    if (not root.is_absolute() or root == Path(root.anchor) or root == Path.home().resolve()
            or root.is_relative_to(home) or root.is_relative_to(runtime)
            or Path(session['cwd']).resolve() != root):
        return
    key = root_key(root)

    def pin(db):
        db.execute('''CREATE TABLE IF NOT EXISTS agrippa_project_bindings (
            conversation_id TEXT PRIMARY KEY, project TEXT NOT NULL)''')
        cid = row['conversation_id']
        if requested or row['parent_id'] and db.execute(
                'SELECT 1 FROM agrippa_project_bindings WHERE conversation_id=? AND project=?',
                (row['parent_id'], key)).fetchone():
            db.execute('INSERT OR IGNORE INTO agrippa_project_bindings VALUES (?,?)', (cid, key))
        return db.execute('SELECT 1 FROM agrippa_project_bindings WHERE conversation_id=? AND project=?',
                          (cid, key)).fetchone()

    if coordinator.store.write(pin):
        session['_agrippa_project'] = key


def project_for(coordinator, cid):
    from tui_gateway.transport import current_transport

    _, session = coordinator.live(cid)
    if (current_transport() is None or not session or not session.get('_agrippa_project')
            or not session.get('explicit_cwd') or session.get('_finalized') or session.get('_closing')):
        raise WorkspaceError('unavailable')
    row = coordinator.row(cid)
    root = Path(row['cwd'])
    if not session.get('cwd') or Path(session['cwd']).resolve() != root:
        raise WorkspaceError('changed')
    return Project(root, session['_agrippa_project'], Path(coordinator.db.db_path).resolve().parent)


def _require_idle(coordinator, project):
    rows = coordinator.store.rows('SELECT conversation_id FROM agrippa_project_bindings WHERE project=?',
                                  (project.key,))
    try:
        for row in rows:
            coordinator.idle(row['conversation_id'])
    except ValueError as error:
        raise WorkspaceError('busy') from error


def _request(coordinator, action, cid, params):
    with coordinator.lock:
        project = project_for(coordinator, cid)
    if action in ('list', 'search'):
        return project.entries(**params)
    if action == 'read':
        return project.read(**params)
    from .project_history import History
    history = History(coordinator.store, project, cid)
    if action == 'worktree':
        with coordinator.lock:
            _require_idle(coordinator, project)
            return history.create_worktree()
    if action == 'locate':
        return history.locate(**params)
    if action in ('outputs', 'changes', 'history'):
        return {'outputs': history.outputs, 'changes': history.changes, 'history': history.info}[action](**params)
    from .project_restore import Recovery
    with coordinator.lock:
        _require_idle(coordinator, project)
        project_for(coordinator, cid)
        recovery = Recovery(history)
        return {'restore.preview': recovery.preview, 'restore.apply': recovery.apply,
                'restore.undo': recovery.undo, 'history.clear': history.clear}[action](**params)


def install(server):
    from tui_gateway.contracts import METHODS
    from .conversations import manager

    def handler(name, contract):
        def invoke(rid, params):
            try:
                if os.environ.get('GUARDIAN_HARNESS') != '1':
                    raise WorkspaceError('unavailable')
                values = contract.params.model_validate(params, strict=True).model_dump(exclude_none=True)
                cid = values.pop('conversation_id')
                result = _request(manager(server), name[len(_PREFIX):], cid, values)
                return server._ok(rid, {'conversation_id': cid, **result})
            except WorkspaceError as exc:
                reason = exc.reason
            except ValidationError:
                reason = 'invalid'
            except Exception as exc:
                _log.warning('Workspace operation %s failed (%s)', name, type(exc).__name__)
                reason = 'unavailable'
            return server._err(rid, 4704, 'Agrippa workspace action unavailable.', {'reason': reason})
        return server._profile_scoped(invoke)

    names = [name for name in METHODS if name.startswith(_PREFIX)]
    server._LONG_HANDLERS = server._LONG_HANDLERS | frozenset(names)
    for name in names:
        server.register_method(name, handler(name, METHODS[name]))
