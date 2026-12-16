from __future__ import annotations

from contextlib import ExitStack, contextmanager
from dataclasses import asdict
import json
import time
import uuid

from tools import file_state
from . import project_restore_files
from .project_changes import group
from .project_files import Snapshot, WorkspaceError
from .project_history import MAX_RESULTS, Stamp

PREVIEW_SECONDS = 900
PREVIEW_DIFF_BUDGET = 512 * 1024


def _conflict(paths):
    return {'status': 'conflict', 'paths': [], 'conflicts': paths}


def _step(path, expect, restore, undo):
    return {'path': path, 'expect': expect, 'restore': asdict(restore) if restore else None,
            'undo': asdict(undo) if undo else None, 'state': 'pending'}


def _steps(change):
    if not change.renamed:
        return [_step(change.path, change.after.current_version, change.before, change.after)]
    steps = [_step(change.original, change.vacated, change.before, None)]
    if change.after.digest is not None:
        steps.append(_step(change.path, change.after.current_version, None, change.after))
    return steps


class Recovery:
    def __init__(self, history):
        self.history = history
        self.project, self.store = history.project, history.store
        self.scope = (self.project.key, history.cid)

    def _plan(self, oid):
        turns = self.history.turns(oid, since=True)
        edits, partial = self.history.edits(turns)
        changes = group(edits)
        if len(changes) > MAX_RESULTS:
            partial = True
        return turns[-1]['operation_id'], changes, partial

    def preview(self, operation_id):
        latest, changes, partial = self._plan(operation_id)
        files, available, room = [], {}, PREVIEW_DIFF_BUDGET
        for change in list(changes.values())[:MAX_RESULTS]:
            row, truncated = change.row(self.history, include_diff=True)
            if row['restorable']:
                available[change.path] = [change.before.seq, change.after.seq, change.after.current_version]
            else:
                partial = True
            if truncated or len(row.get('diff', '')) > room:
                row['truncated'] = True
            if 'diff' in row:
                row['diff'] = row['diff'][:room]
                room -= len(row['diff'])
            files.append(row)
        token = uuid.uuid4().hex

        def save(db):
            db.execute('''DELETE FROM agrippa_file_previews WHERE created<? OR rowid NOT IN (
                SELECT rowid FROM agrippa_file_previews ORDER BY rowid DESC LIMIT 63)''',
                (int(time.time()) - PREVIEW_SECONDS,))
            db.execute('INSERT INTO agrippa_file_previews VALUES (?,?,?,?,?,?,?)',
                       (token, *self.scope, operation_id, latest, json.dumps(available), int(time.time())))

        self.store.write(save)
        return {'preview_id': token, 'operation_id': operation_id, 'files': files, 'partial': partial,
                **self.history.undo_id()}

    def _receipt(self, *, job=None, token=None):
        column = 'id' if job is not None else 'preview_id'
        rows = self.store.rows(f'''SELECT * FROM agrippa_file_restores WHERE project=? AND conversation_id=?
            AND {column}=?''', (*self.scope, job or token))
        if not rows:
            return None
        row = rows[0]
        row['items'] = json.loads(row['items'])
        return row

    @contextmanager
    def _locked(self, items):
        targets = {str(self.project.root / step['path']) for steps in items.values() for step in steps}
        with ExitStack() as stack:
            for target in sorted(targets):
                stack.enter_context(file_state.lock_path(target))
            yield

    def _load(self, ref):
        return self.history.load(Stamp(**ref)) if ref else Snapshot(None, 0, '')

    def _save(self, job, items, status):
        def save(db):
            db.execute('UPDATE agrippa_file_restores SET items=?,status=? WHERE id=?', (json.dumps(items), status, job))
            if status == 'undone':
                for steps in items.values():
                    for step in steps:
                        if step['state'] == 'undone' and step['undo']:
                            db.execute('UPDATE agrippa_file_edits SET verified_version=? WHERE seq=? AND path=?',
                                       (step['actual'], step['undo']['seq'], step['path']))
        self.store.write(save)

    def _check(self, items, *, undo):
        conflicts = []
        for name, steps in items.items():
            for step in steps:
                if step['state'] != ('done' if undo else 'pending'):
                    continue
                try:
                    self._load(step['restore'])
                    self._load(step['undo'])
                    expected = step['actual'] if undo else step['expect']
                    if self.project.capture(step['path'], missing=True).version != expected:
                        raise WorkspaceError('changed')
                except (OSError, WorkspaceError):
                    conflicts.append(name)
                    break
        return conflicts

    def _reconcile(self, job, items):
        conflicts = []
        for name, steps in items.items():
            for step in steps:
                if step['state'] not in ('writing', 'undoing'):
                    continue
                undo = step['state'] == 'undoing'
                image = self._load(step['undo' if undo else 'restore'])
                expected = step['actual' if undo else 'expect']
                try:
                    version = project_restore_files.reconcile(self.project, step['path'], expected,
                                                              image, step['receipt'])
                except (OSError, WorkspaceError):
                    conflicts.append(name)
                    break
                if undo:
                    step['state'] = 'undone' if version else 'done'
                    if version:
                        step['actual'] = version
                else:
                    step.update(state='done' if version else 'pending', actual=version)
                self._save(job, items, 'partial')
        return conflicts

    def _execute(self, job, items, *, undo=False):
        operation = 'undoing' if undo else 'applying'
        for name, steps in (reversed(items.items()) if undo else items.items()):
            for step in (reversed(steps) if undo else steps):
                if step['state'] != ('done' if undo else 'pending'):
                    continue

                def prepared(receipt):
                    step.update(state='undoing' if undo else 'writing', receipt=receipt)
                    self._save(job, items, operation)

                try:
                    current = self.project.refresh()
                    image = self._load(step['undo' if undo else 'restore'])
                    expected = step['actual' if undo else 'expect']
                    version = project_restore_files.write(current, step['path'], expected, image, prepared)
                    step.update(state='undone' if undo else 'done', actual=version)
                except (OSError, WorkspaceError):
                    self._reconcile(job, items)
                    self._save(job, items, 'partial')
                    return self._result(job, items, undo=undo, failed=name)
                self._save(job, items, operation)
        status = 'undone' if undo else 'complete'
        self._save(job, items, status)
        return self._result(job, items, undo=undo)

    @staticmethod
    def _result(job, items, *, undo=False, failed=None):
        paths, conflicts = [], []
        for name, steps in items.items():
            states = {step['state'] for step in steps}
            if undo and states == {'pending'} and not failed:
                continue
            ready = states <= {'undone', 'pending'} if undo else states == {'done'}
            (paths if ready and name != failed else conflicts).append(name)
        result = {'status': 'partial' if conflicts else 'complete', 'paths': paths, 'conflicts': conflicts}
        if not undo or conflicts:
            result['undo_id'] = job
        return result

    def apply(self, preview_id, paths, *, expected_operation=None):
        if not paths or len(paths) != len(set(paths)):
            raise WorkspaceError('invalid')
        receipt = self._receipt(token=preview_id)
        if receipt:
            if expected_operation:
                raise WorkspaceError('expired')
            if set(receipt['items']) != set(paths) or receipt['status'] in ('undone', 'undoing'):
                raise WorkspaceError('expired')
            return self._result(receipt['id'], receipt['items'])
        saved = self.store.rows('''SELECT * FROM agrippa_file_previews WHERE project=? AND conversation_id=?
            AND id=? AND created>=?''', (*self.scope, preview_id, int(time.time()) - PREVIEW_SECONDS))
        if not saved:
            raise WorkspaceError('expired')
        preview = saved[0]
        if expected_operation and preview['operation_id'] != expected_operation:
            raise WorkspaceError('invalid')
        eligible = json.loads(preview['items'])
        if not set(paths) <= eligible.keys():
            return _conflict([path for path in paths if path not in eligible])
        latest, changes, _ = self._plan(preview['operation_id'])
        if latest != preview['latest']:
            return _conflict(paths)
        conflicts, items = [], {}
        for path in paths:
            change = changes.get(path)
            if (not change or change.inspect(self.project)
                    or eligible[path] != [change.before.seq, change.after.seq, change.after.current_version]):
                conflicts.append(path)
            else:
                items[path] = _steps(change)
        if conflicts:
            return _conflict(conflicts)
        with self._locked(items):
            if conflicts := self._check(items, undo=False):
                return _conflict(conflicts)
            job = uuid.uuid4().hex

            def reserve(db):
                if db.execute("""SELECT 1 FROM agrippa_file_restores WHERE project=?
                        AND status IN ('applying','partial','undoing')""", (self.project.key,)).fetchone():
                    raise WorkspaceError('busy')
                db.execute("INSERT INTO agrippa_file_restores VALUES (?,?,?,?,?,'applying')",
                           (job, *self.scope, preview_id, json.dumps(items)))

            self.store.write(reserve)
            return self._execute(job, items)

    def undo(self, undo_id):
        receipt = self._receipt(job=undo_id)
        if not receipt:
            raise WorkspaceError('expired')
        items = receipt['items']
        if receipt['status'] == 'undone':
            return self._result(undo_id, items, undo=True)
        if self.history.undo_id().get('undo_id') != undo_id:
            raise WorkspaceError('expired')
        with self._locked(items):
            conflicts = self._reconcile(undo_id, items) or self._check(items, undo=True)
            if conflicts:
                return _conflict(conflicts)
            return self._execute(undo_id, items, undo=True)
