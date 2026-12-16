from __future__ import annotations

from contextlib import suppress
import os
from pathlib import Path
import subprocess
import tempfile
import uuid

from agrippa_cli._subprocess_compat import harden_git_argv, noninteractive_git_env, windows_hide_flags
from tools.environments.local import served_profile_child_env

from . import native_files as native
from .project_changes import unified_diff
from .project_files import MAX_FILE, Project, WorkspaceError
from .project_history import MAX_RESULTS

_MAX_OUTPUT = 8 * 1024 * 1024
_NAMES = {'A': 'added', 'D': 'deleted', 'R': 'renamed'}


class GitProject:
    def __init__(self, project):
        self.project = project
        self.root = project.root
        self.available = False
        self.branch, self.commit = '', ''
        metadata = self.root / '.git'
        if native.linked(metadata) or not metadata.exists():
            return
        env = served_profile_child_env(target_home=project.home)
        self.env = noninteractive_git_env({k: v for k, v in env.items() if not k.upper().startswith('GIT_')})
        self.env.update(GIT_OPTIONAL_LOCKS='0', GIT_NO_LAZY_FETCH='1', GIT_ALLOW_PROTOCOL='')
        try:
            if Path(self._run('rev-parse', '--show-toplevel').decode().rstrip('\r\n')).resolve() != self.root:
                return
            # A user-selected linked worktree has a reciprocal pointer in the
            # common repository. A freestanding .git file is not that consent.
            if metadata.is_file():
                repo = Path(self._run('rev-parse', '--absolute-git-dir').decode().rstrip('\r\n'))
                if repo.parent.name != 'worktrees' or native.linked(repo / 'gitdir'):
                    return
                pointer = (repo / 'gitdir').read_text(encoding='utf-8').rstrip('\r\n')
                if Path(pointer).resolve() != metadata:
                    return
            if self._run('config', '--name-only', '--get-regexp', r'^filter\..*\.(clean|smudge|process)$',
                         optional=True):
                return
            self.branch = self._run('symbolic-ref', '--short', '-q', 'HEAD', optional=True).decode().strip()
            self.commit = self._run('rev-parse', '-q', '--verify', 'HEAD^{commit}', optional=True).decode().strip()
            self.available = True
        except (WorkspaceError, OSError, UnicodeError):
            self.available = False

    def _run(self, *args, optional=False, timeout=12):
        self.project.check_root()
        cmd = ['git', '--no-pager', '--literal-pathspecs', '-c', 'protocol.allow=never',
               '-c', 'submodule.recurse=false', '-c', 'gc.auto=0', *harden_git_argv(args)]
        try:
            with tempfile.TemporaryFile() as output:
                result = subprocess.run(cmd, cwd=self.root, stdin=subprocess.DEVNULL, stdout=output,
                                        stderr=subprocess.DEVNULL, timeout=timeout, env=self.env,
                                        creationflags=windows_hide_flags(), check=False)
                if result.returncode:
                    if optional and result.returncode == 1:
                        return b''
                    raise WorkspaceError('git')
                output.seek(0)
                raw = output.read(_MAX_OUTPUT + 1)
                if len(raw) > _MAX_OUTPUT:
                    raise WorkspaceError('limit')
                return raw
        except (OSError, subprocess.TimeoutExpired) as error:
            raise WorkspaceError('git') from error

    def info(self):
        if not self.available:
            return {'git': False}
        return {'git': True, 'branch': self.branch or 'HEAD', 'commit': self.commit}

    def _entries(self, baseline=None):
        base = baseline or self.commit
        if base:
            status = self._run('diff', '--name-status', '-z', '--ignore-submodules=all', '--find-renames',
                               base, '--')
            parts = iter(status.split(b'\0')[:-1])
            for change in parts:
                first = next(parts)
                if change.startswith(b'R'):
                    yield 'renamed', next(parts), first
                else:
                    yield _NAMES.get(chr(change[0]), 'modified'), first, None
        options = () if base else ('--cached',)
        raw = self._run('ls-files', '-z', '--others', '--exclude-standard', *options)
        for path in raw.split(b'\0')[:-1]:
            yield 'added', path, None

    def _validate(self, raw, *, missing=False):
        path = raw.decode('utf-8')
        parts = self.project.parts(path)
        try:
            with native.open_owned(self.root, parts) as stream:
                if os.fstat(stream.fileno()).st_nlink != 1:
                    raise WorkspaceError('path')
        except FileNotFoundError:
            if not missing:
                raise WorkspaceError('path')
        return path

    def _diff(self, item, baseline):
        path, status = item['path'], item['status']
        left = right = None
        if status != 'added':
            source = baseline + ':' + item.get('old_path', path)
            if int(self._run('cat-file', '-s', source)) > MAX_FILE:
                return '', True
            left = self._run('cat-file', 'blob', source)
        if status != 'deleted':
            snapshot = self.project.capture(path)
            right = snapshot.data
            item['version'] = snapshot.version
        return unified_diff(left, right, path, item.get('old_path'))

    def changes(self, path, baseline=None):
        files, diff = [], None
        partial = truncated = dirty = False
        for status, raw, previous in self._entries(baseline):
            dirty = True
            if len(files) >= MAX_RESULTS:
                truncated = True
                break
            try:
                name = self._validate(raw, missing=status == 'deleted')
                row = {'path': name, 'status': status, 'source': 'project', 'restorable': False}
                if previous is not None:
                    row['old_path'] = self._validate(previous, missing=True)
            except (OSError, ValueError):
                partial = True
                continue
            if name == path:
                diff, limited = self._diff(row, baseline or self.commit)
                truncated |= limited
            files.append(row)
        result = {'dirty': dirty, 'files': files, 'truncated': truncated, 'partial': partial}
        if path is not None:
            if diff is None:
                raise WorkspaceError('path')
            result['diff'] = diff
        return result

    def _changed_names(self, baseline=None):
        names = set()
        for _, name, previous in self._entries(baseline):
            for item in (name, previous):
                if item:
                    names.add(os.path.normcase(os.fsdecode(item)))
        return names

    def _repository(self):
        path = self._run('rev-parse', '--git-common-dir').decode().rstrip('\r\n')
        return (self.root / path).resolve(strict=True)

    def compare(self, link, path):
        if not link or not self.available or not self.commit:
            raise WorkspaceError('git')
        if self.branch != link['branch']:
            raise WorkspaceError('changed')
        source = GitProject(Project(Path(link['source_path']), link['source_key'], self.project.home))
        if not source.available or not source.commit or (source.branch or 'HEAD') != link['source_branch']:
            raise WorkspaceError('changed')
        if self._repository() != source._repository():
            raise WorkspaceError('changed')
        bases = self._run('merge-base', '--all', self.commit, source.commit).decode().splitlines()
        if len(bases) != 1:
            raise WorkspaceError('git')
        base = bases[0]
        changed = source._changed_names(base)
        local = self._changed_names()
        result = self.changes(path, base)
        for item in result['files']:
            names = {os.path.normcase(item[key]) for key in ('path', 'old_path') if key in item}
            item.update(overlap=bool(names & changed), uncommitted=bool(names & local))
        result.update(base_commit=base, source_commit=source.commit, dirty=bool(local),
                      source_dirty=next(source._entries(), None) is not None)
        return result

    def create_worktree(self):
        if not self.available or not self.commit:
            raise WorkspaceError('git')
        dirty = next(self._entries(), None) is not None
        name = 'agrippa/' + uuid.uuid4().hex[:12]
        self.project.check_root()
        target = Path(tempfile.mkdtemp(prefix=self.root.name[:40] + '-agrippa-', dir=self.root.parent))
        try:
            self._run('worktree', 'add', '--quiet', '-b', name, '--', str(target), self.commit, timeout=60)
            if native.linked(target) or not (target / '.git').is_file():
                raise WorkspaceError('git')
        except Exception:
            with suppress(OSError):
                target.rmdir()
            raise
        return {'path': str(target), 'branch': name, 'commit': self.commit, 'source_path': str(self.root),
                'source_branch': self.branch or 'HEAD', 'dirty': dirty}
