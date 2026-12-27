from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
from hashlib import sha256
import json
import logging
import os
import sqlite3
from pathlib import Path
import time

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .blocks import atomic_private, canonical, private_dir, read_private
from .project_files import MAX_FILE, Project, Snapshot, WorkspaceError, check_public, root_key

MAX_BYTES = 128 * 1024 * 1024
MAX_EDITS = 4096
MAX_RESULTS = 256
_log = logging.getLogger(__name__)


def _tables(db):
    from .work_journal import install
    db.execute("""CREATE TABLE IF NOT EXISTS agrippa_worktree_sources (
        project TEXT PRIMARY KEY, branch TEXT NOT NULL, source_key TEXT NOT NULL,
        source_path TEXT NOT NULL, source_branch TEXT NOT NULL)""")
    db.execute('''CREATE TABLE IF NOT EXISTS agrippa_file_turns (
        operation_id TEXT PRIMARY KEY, project TEXT NOT NULL, partial INTEGER NOT NULL)''')
    db.execute('''CREATE TABLE IF NOT EXISTS agrippa_file_edits (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, operation_id TEXT NOT NULL, path TEXT NOT NULL,
        old_path TEXT, before_state TEXT NOT NULL, before_data BLOB, after_state TEXT, after_data BLOB,
        vacated TEXT, verified_version TEXT, bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL)''')
    db.execute('''CREATE TABLE IF NOT EXISTS agrippa_file_previews (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, conversation_id TEXT NOT NULL,
        operation_id TEXT NOT NULL, latest TEXT NOT NULL, items TEXT NOT NULL, created INTEGER NOT NULL)''')
    db.execute('''CREATE TABLE IF NOT EXISTS agrippa_file_restores (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, conversation_id TEXT NOT NULL,
        preview_id TEXT UNIQUE NOT NULL, items TEXT NOT NULL, status TEXT NOT NULL)''')

    install(db)

def _state(snap):
    return canonical([snap.version, snap.digest, snap.mode]).decode()


@dataclass(frozen=True)
class Stamp:
    seq: int
    side: str
    version: str
    digest: str | None
    mode: int
    version_after_undo: str | None = None

    @property
    def current_version(self):
        return self.version_after_undo or self.version

    @classmethod
    def load(cls, row, side):
        after_undo = row['verified_version'] if side == 'after' else None
        return cls(row['seq'], side, *json.loads(row[side + '_state']), after_undo)


class History:
    def __init__(self, store, project: Project, cid):
        self.store, self.project, self.cid = store, project, cid
        self._key = None
        store.write(_tables)

    def _cipher(self, *, create=False):
        if self._key is None:
            path = private_dir(self.project.home / 'workspace-history') / 'key'
            if create and not path.exists():
                atomic_private(path, os.urandom(32))
            self._key = AESGCM(read_private(path, 32))
        return self._key

    def _aad(self, seq, side, state):
        return canonical(['agrippa-edit-v1', self.project.key, seq, side, state])

    def _seal(self, seq, side, snap):
        if snap.data is None:
            return None
        nonce = os.urandom(12)
        return nonce + self._cipher(create=True).encrypt(nonce, snap.data, self._aad(seq, side, _state(snap)))

    def load(self, ref: Stamp):
        if ref.side not in ('before', 'after'):
            raise WorkspaceError('expired')
        rows = self.store.rows(f'''SELECT e.{ref.side}_state AS state,e.{ref.side}_data AS data
            FROM agrippa_file_edits e JOIN agrippa_file_turns t USING(operation_id)
            WHERE seq=? AND t.project=? AND e.after_state IS NOT NULL''', (ref.seq, self.project.key))
        if not rows or json.loads(rows[0]['state']) != [ref.version, ref.digest, ref.mode]:
            raise WorkspaceError('expired')
        data = rows[0]['data']
        if ref.digest is not None:
            try:
                if data is None:
                    raise WorkspaceError('expired')
                data = self._cipher().decrypt(data[:12], data[12:], self._aad(ref.seq, ref.side, rows[0]['state']))
            except (InvalidTag, OSError, ValueError) as error:
                raise WorkspaceError('expired') from error
            if len(data) > MAX_FILE or sha256(data).hexdigest() != ref.digest:
                raise WorkspaceError('expired')
            check_public(data)
        elif data is not None:
            raise WorkspaceError('expired')
        return Snapshot(data, ref.mode, ref.version)

    def stage(self, oid, path, old_path, before, expected):
        size = len(before.data or b'') + len(expected or b'')

        def reserve(db):
            count, used = db.execute('SELECT count(*),coalesce(sum(bytes),0) FROM agrippa_file_edits').fetchone()
            if count >= MAX_EDITS or used + size > MAX_BYTES:
                raise WorkspaceError('limit')
            operation = self.store.operation_on(db, oid)
            if (not operation or operation['conversation_id'] != self.cid or operation['kind'] != 'submit'
                    or operation['status'] not in ('running', 'cancel_requested')):
                raise WorkspaceError('expired')
            seq = db.execute('''INSERT INTO agrippa_file_edits
                (operation_id,path,old_path,before_state,bytes,updated_at) VALUES (?,?,?,?,?,?)''',
                (oid, path, old_path, _state(before), size, time.time_ns() // 1_000_000)).lastrowid
            db.execute('UPDATE agrippa_file_edits SET before_data=? WHERE seq=?',
                       (self._seal(seq, 'before', before), seq))
            from tools.approval_context import _approval_tool_call_id
            if call := _approval_tool_call_id.get():
                db.execute('INSERT INTO agrippa_work_files VALUES (?,?,?)', (seq, oid, call))
            return seq

        return self.store.write(reserve)

    def finish(self, seq, after, vacated):
        def verified(db):
            db.execute('''UPDATE agrippa_file_edits SET after_state=?,after_data=?,vacated=?,updated_at=?
                WHERE seq=? AND after_state IS NULL''',
                (_state(after), self._seal(seq, 'after', after), vacated, time.time_ns() // 1_000_000, seq))
        self.store.write(verified)

    def turns(self, operation_id=None, *, since=False):
        turns = self.store.rows('''SELECT o.operation_id,o.status,t.project,t.partial FROM agrippa_operations o
            LEFT JOIN agrippa_file_turns t USING(operation_id) WHERE o.conversation_id=? AND o.kind='submit'
            ORDER BY o.rowid''', (self.cid,))
        if operation_id is None:
            return turns[-1:]
        for index, row in enumerate(turns):
            if row['operation_id'] == operation_id:
                return turns[index:] if since else [row]
        raise WorkspaceError('invalid')

    def edits(self, turns=None):
        """Never load blobs to build a list. Only the two endpoints of a selected change need bytes."""
        ids = None if turns is None else {row['operation_id'] for row in turns}
        partial = any(t['project'] != self.project.key or t['partial'] or t['status'] != 'complete'
                      for t in turns or ())
        rows = self.store.rows('''SELECT e.seq,e.operation_id,e.path,e.old_path,e.before_state,e.after_state,
            e.vacated,e.verified_version,e.updated_at,o.conversation_id,t.partial FROM agrippa_file_edits e
            JOIN agrippa_file_turns t USING(operation_id) JOIN agrippa_operations o USING(operation_id)
            WHERE t.project=? ORDER BY e.seq''', (self.project.key,))
        if turns is None:
            partial = bool(self.store.rows(
                'SELECT 1 FROM agrippa_file_turns WHERE project=? AND partial=1 LIMIT 1', (self.project.key,)))
        edits = []
        for row in rows:
            if ids is not None and row['operation_id'] not in ids:
                continue
            if row['after_state'] is None:
                partial = True
                continue
            partial = partial or bool(row['partial'])
            try:
                self.project.parts(row['path'])
                if row['old_path']:
                    self.project.parts(row['old_path'])
            except WorkspaceError:
                partial = True
                continue
            edits.append(row)
        return edits, partial

    def outputs(self, operation_id=None):
        turns = self.turns(operation_id) if operation_id else None
        rows, partial = self.edits(turns)
        files, seen = [], set()
        for row in reversed(rows):
            if row['old_path']:
                seen.add(row['old_path'])
            path = row['path']
            if path in seen:
                continue
            seen.add(path)
            after = Stamp.load(row, 'after')
            if after.digest is None:
                continue
            if len(files) >= MAX_RESULTS:
                return {'files': files, 'truncated': True, 'partial': partial}
            try:
                available = self.project.capture(path).version == after.current_version
            except WorkspaceError:
                available = False
            files.append({key: row[key] for key in ('path', 'operation_id', 'conversation_id', 'updated_at')}
                         | {'available': available, 'version': after.current_version})
        return {'files': files, 'truncated': False, 'partial': partial}

    def locate(self, operation_id, path):
        rows, _ = self.edits()
        row = next((r for r in reversed(rows) if r['operation_id'] == operation_id and r['path'] == path), None)
        if row is None:
            raise WorkspaceError('expired')
        snapshot = self.load(Stamp.load(row, 'after'))
        if snapshot.data is None:
            raise WorkspaceError('expired')
        candidates = self.project.entries(query='', byte_count=len(snapshot.data))
        budget = 16 * 1024 * 1024
        matches = []
        for entry in candidates['entries']:
            budget -= entry['size']
            if budget < 0 or len(matches) >= MAX_RESULTS:
                return {'files': matches, 'truncated': True}
            try:
                current = self.project.capture(entry['path'], limit=entry['size'])
            except WorkspaceError:
                continue
            if current.data == snapshot.data:
                matches.append({'path': entry['path'], 'version': current.version})
        return {'files': matches, 'truncated': candidates['truncated']}

    def undo_id(self):
        rows = self.store.rows('''SELECT id FROM agrippa_file_restores WHERE project=? AND conversation_id=?
            AND status IN ('applying','complete','partial','undoing') ORDER BY rowid DESC LIMIT 1''',
            (self.project.key, self.cid))
        return {'undo_id': rows[0]['id']} if rows else {}

    def create_worktree(self):
        from .project_git import GitProject

        result = GitProject(self.project).create_worktree()
        try:
            key = root_key(Path(result['path']))
            self.store.write(lambda db: db.execute(
                'INSERT OR REPLACE INTO agrippa_worktree_sources VALUES (?,?,?,?,?)',
                (key, result['branch'], self.project.key, result['source_path'], result['source_branch'])))
        except (OSError, WorkspaceError, sqlite3.Error):
            result['comparison_unavailable'] = True
        return result

    def changes(self, scope, operation_id=None, path=None):
        from .project_changes import describe
        from .project_git import GitProject

        git = GitProject(self.project)
        summary = {'scope': scope, 'root': str(self.project.root), **git.info(), **self.undo_id()}
        links = self.store.rows('SELECT * FROM agrippa_worktree_sources WHERE project=?', (self.project.key,))
        if links:
            summary.update(source_path=links[0]['source_path'], source_branch=links[0]['source_branch'])
        if scope == 'compare':
            return {**summary, **git.compare(links[0] if links else None, path)}
        if scope == 'project' and git.available:
            return {**summary, **git.changes(path)}
        turns = self.turns(operation_id) if scope == 'turn' else None
        if turns:
            summary['operation_id'] = turns[0]['operation_id']
        edits, partial = self.edits(turns)
        files, diff, truncated = describe(self, edits, path, project=scope == 'project')
        partial |= any(f.get('reason') in ('gap', 'expired') for f in files)
        result = {**summary, 'files': files, 'partial': partial or scope == 'project', 'truncated': truncated}
        if path is not None:
            result['diff'] = diff
        return result

    def info(self):
        used = self.store.rows('SELECT coalesce(sum(bytes),0) AS used FROM agrippa_file_edits')[0]['used']
        result = {'used_bytes': used, 'max_bytes': MAX_BYTES, 'max_file_bytes': MAX_FILE,
                  'retention': 'until_cleared', **self.undo_id()}
        rows = self.store.rows('''SELECT status,items FROM agrippa_file_restores WHERE project=?
            AND conversation_id=? AND status IN ('applying','partial','undoing') ORDER BY rowid DESC LIMIT 1''',
            (self.project.key, self.cid))
        if rows:
            recovery = {'status': rows[0]['status'], 'paths': [], 'pending': [], 'uncertain': []}
            for path, steps in json.loads(rows[0]['items']).items():
                states = {step['state'] for step in steps}
                group = 'paths' if states == {'done'} else 'pending' if states <= {'pending', 'undone'} else 'uncertain'
                recovery[group].append(path)
            result['recovery'] = recovery
        return result

    def clear(self, confirm):
        if confirm is not True:
            raise WorkspaceError('invalid')

        def purge(db):
            scope = (self.project.key, self.cid)
            if db.execute("""SELECT 1 FROM agrippa_file_restores WHERE project=? AND conversation_id=?
                    AND status IN ('applying','partial','undoing')""", scope).fetchone():
                raise WorkspaceError('busy')
            db.execute('DELETE FROM agrippa_file_previews WHERE project=? AND conversation_id=?', scope)
            db.execute('DELETE FROM agrippa_file_restores WHERE project=? AND conversation_id=?', scope)
            db.execute('''DELETE FROM agrippa_work_approvals WHERE operation_id IN
                (SELECT operation_id FROM agrippa_operations WHERE conversation_id=?)''', (self.cid,))
            db.execute('''DELETE FROM agrippa_work_calls WHERE operation_id IN
                (SELECT operation_id FROM agrippa_operations WHERE conversation_id=?)''', (self.cid,))
            db.execute("DELETE FROM agrippa_experience WHERE project=? AND session_id IN "
                       "(SELECT stored_id FROM agrippa_conversations WHERE conversation_id=?)", scope)
            db.execute("DELETE FROM state_meta WHERE key IN (SELECT 'work_note:' || stored_id "
                       "FROM agrippa_conversations WHERE conversation_id=?)", (self.cid,))
            db.execute('''DELETE FROM agrippa_file_edits WHERE operation_id IN (
                SELECT t.operation_id FROM agrippa_file_turns t JOIN agrippa_operations o USING(operation_id)
                WHERE project=? AND conversation_id=?)''', scope)
            db.execute('''DELETE FROM agrippa_file_turns WHERE project=? AND operation_id IN (
                SELECT operation_id FROM agrippa_operations WHERE conversation_id=?)''', scope)

        self.store.write(purge)
        return self.info()


@dataclass(frozen=True)
class WatchScope:
    """Journal grouping only. A folderless monitor has no file authority."""
    key: str

    def refresh(self):
        return self


class TurnRecorder:
    def __init__(self, history, oid, owner):
        self.history, self.oid, self.owner = history, oid, owner
        self.note_id = history.store.conversation(history.cid)['stored_id']
        self.partial = False
        self.active = True
        history.store.write(lambda db: db.execute('INSERT INTO agrippa_file_turns VALUES (?,?,1)',
                                                  (oid, history.project.key)))

    def tool(self, name):
        if name not in {'write_file', 'patch', 'read_file', 'search_files', 'todo', 'todo_list', 'clarify',
                        'web_search', 'web_extract', 'vision_analyze', 'session_inspect', 'work_note'}:
            self.partial = True

    def before(self, env, path, content, moved_to):
        from tools.environments.local import LocalEnvironment
        if not self.active or isinstance(self.history.project,WatchScope) or not isinstance(env, LocalEnvironment):
            self.partial = True
            return None
        try:
            project = self.history.project.refresh()
            original = Path(path).relative_to(project.root).as_posix()
            before = project.capture(original, missing=True)
            target, old_path = original, None
            if moved_to is not None:
                target = Path(moved_to).relative_to(project.root).as_posix()
                if before.data is None or project.capture(target, missing=True).data is not None:
                    raise WorkspaceError('changed')
                old_path, content = original, before.data
            if content is not None:
                if len(content) > MAX_FILE:
                    raise WorkspaceError('limit')
                check_public(content)
            if content is None and before.data is None:
                return None
            seq = self.history.stage(self.oid, target, old_path, before, content)
        except Exception as exc:
            self.partial = True
            _log.debug('No safe preimage for this file operation (%s)', type(exc).__name__)
            return None

        def written():
            try:
                after = project.capture(target, missing=True)
                vacant = project.capture(old_path, missing=True) if old_path else None
                if not self.active or after.data != content or vacant and vacant.data is not None:
                    raise WorkspaceError('changed')
                self.history.finish(seq, after, vacant.version if vacant else None)
            except Exception as exc:
                self.partial = True
                _log.debug('No verified postimage for this file operation (%s)', type(exc).__name__)

        return written

    def close(self):
        self.active = False
        if not self.partial:
            self.history.store.write(lambda db: db.execute(
                'UPDATE agrippa_file_turns SET partial=0 WHERE operation_id=?', (self.oid,)))


@contextmanager
def record_turn(session):
    from tools.file_state import edit_recorder
    from tui_gateway import server
    from .conversations import manager
    from .project_rpc import project_for

    try:
        coordinator = manager(server)
        cid = session['_agrippa_conversation']
        project = (WatchScope(session['_agrippa_watch']) if session.get('_agrippa_watch')
                   else project_for(coordinator, cid))
        recorder = TurnRecorder(History(coordinator.store, project, cid), session['_agrippa_operation'],
                                session['session_key'])
    except Exception as exc:
        _log.warning('Workspace history unavailable (%s)', type(exc).__name__)
        yield
        return
    token = edit_recorder.set(recorder)
    try:
        yield
    finally:
        edit_recorder.reset(token)
        try:
            recorder.close()
        except Exception as exc:
            _log.warning('Incomplete workspace recording (%s)', type(exc).__name__)
