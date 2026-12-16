from __future__ import annotations

from dataclasses import dataclass
import difflib
import os

from .project_files import WorkspaceError, check_public
from .project_history import MAX_RESULTS, Stamp

MAX_DIFF = 128 * 1024
MAX_LINES = 20_000


def unified_diff(old, new, path, old_path=None):
    old_name = '/dev/null' if old is None else 'a/' + (old_path or path)
    new_name = '/dev/null' if new is None else 'b/' + path
    left, right = old or b'', new or b''
    for data in (left, right):
        check_public(data)
    if b'\0' in left or b'\0' in right:
        return '', True
    if len(left) + len(right) > 2 * 1024 * 1024 or left.count(b'\n') + right.count(b'\n') > MAX_LINES:
        return '', True
    try:
        old_lines, new_lines = (side.decode('utf-8').splitlines(keepends=True) for side in (left, right))
    except UnicodeDecodeError:
        return '', True
    parts, remaining = [], MAX_DIFF
    for line in difflib.unified_diff(old_lines, new_lines, fromfile=old_name, tofile=new_name):
        line = line if line.endswith('\n') else line + '\n'
        parts.append(line[:remaining])
        remaining -= len(line)
        if remaining <= 0:
            return ''.join(parts), True
    return ''.join(parts), False


@dataclass
class Change:
    path: str
    original: str
    before: Stamp
    after: Stamp
    vacated: str | None = None
    broken: bool = False

    @property
    def renamed(self):
        return self.original != self.path and self.before.digest is not None

    @property
    def status(self):
        if self.before.digest is None:
            return 'added'
        if self.after.digest is None:
            return 'deleted'
        return 'renamed' if self.renamed else 'modified'

    def inspect(self, project):
        if self.broken:
            return 'gap'
        try:
            if self.renamed:
                src = project.capture(self.original, missing=True)
                if src.data is not None or src.version != self.vacated:
                    return 'changed'
            if project.capture(self.path, missing=True).version != self.after.current_version:
                return 'changed'
            for name in {self.path, self.original}:
                target = project.root / name
                if not os.access(target.parent, os.W_OK) or target.exists() and not os.access(target, os.W_OK):
                    return 'readonly'
        except WorkspaceError:
            return 'changed'
        return None

    def row(self, history, *, project=False, include_diff=False):
        reason = self.inspect(history.project)
        result = {'path': self.path, 'status': self.status, 'source': 'agent',
                  'restorable': not project and reason is None}
        if self.renamed:
            result['old_path'] = self.original
        if reason:
            result['reason'] = reason
        if self.after.digest is not None:
            result['version'] = self.after.current_version
        truncated = False
        if include_diff and not self.broken:
            try:
                old, new = history.load(self.before), history.load(self.after)
                result['diff'], truncated = unified_diff(old.data, new.data, self.path, self.original)
            except WorkspaceError:
                result.update(restorable=False, reason='expired')
                truncated = True
        return result, truncated


def group(edits):
    changes = {}
    for row in edits:
        path = row['path']
        start = row['old_path'] or path
        before, after = Stamp.load(row, 'before'), Stamp.load(row, 'after')
        previous = changes.pop(start, None)
        change = Change(path, start, before, after, row['vacated'])
        if previous:
            change.original, change.before = previous.original, previous.before
            change.vacated = previous.vacated or row['vacated']
            change.broken = previous.broken or previous.after.current_version != before.version
        if path in changes:
            change.broken = True
        changes[path] = change
    for change in changes.values():
        if change.renamed and change.original in changes:
            changes[change.original].broken = change.broken = True
    return {path: change for path, change in changes.items() if change.broken or change.renamed
            or (change.before.digest, change.before.mode) != (change.after.digest, change.after.mode)}


def describe(history, edits, path, *, project):
    changes = group(edits)
    if path is not None and path not in changes:
        raise WorkspaceError('path')
    files, diff, truncated = [], '', len(changes) > MAX_RESULTS
    for name, change in changes.items():
        if len(files) >= MAX_RESULTS and name != path:
            continue
        row, limited = change.row(history, project=project, include_diff=name == path)
        if name == path:
            diff = row.pop('diff', '')
        truncated |= limited
        files.append(row)
    return files, diff, truncated
