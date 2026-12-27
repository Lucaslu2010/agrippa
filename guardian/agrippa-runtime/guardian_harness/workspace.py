"""Harness-owned workspace capture. Git plumbing never touches the user's index."""
from __future__ import annotations

import hashlib
from dataclasses import dataclass
from typing import Callable
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import subprocess
import tempfile
import threading
import time
import unicodedata

from guardian_harness import native_files as native
from guardian_harness.blocks import CHUNK_SIZE, BlockStore, canonical, private_dir

MAX_FILES = 10000
MAX_BYTES = 64 * 1024 * 1024
EXCLUDED_DIRS = {'.git', '.agrippa', '.guardian', '.ssh', '.aws', '.gnupg', '.venv', '.venvs', 'venv',
                 'node_modules', '__pycache__', 'target', '.ds_store'}
EXCLUDED_NAMES = {'credentials.json', 'auth.json', 'auths.json', 'id_rsa', 'id_ed25519',
                  'cookies.sqlite', 'cookies.txt', '.npmrc', '.pypirc', '.netrc', '.gitconfig'}
SECRET_MARKERS = (b'-----BEGIN PRIVATE KEY-----', b'-----BEGIN RSA PRIVATE KEY-----',
                  b'-----BEGIN OPENSSH PRIVATE KEY-----', b'-----BEGIN EC PRIVATE KEY-----')


class WorkspaceCaptureLimitError(ValueError):
    pass


def safe_relative(name: str) -> str:
    if not isinstance(name, str) or not name or len(name) > 1024 or '\\' in name or ':' in name:
        raise ValueError('unsafe workspace path')
    p = PurePosixPath(name)
    if p.is_absolute() or any(part in {'', '.', '..'} for part in name.split('/')):
        raise ValueError('unsafe workspace path')
    if any(ord(c) < 32 for c in name) or any(not native.portable_name(part) for part in p.parts):
        raise ValueError('nonportable workspace path')
    return name


def excluded(name: str) -> bool:
    name = name.casefold()
    if name.startswith('.') and hashlib.sha256(name.encode()).hexdigest() == 'd7be0814d5468c4097e0f1d0410242e8584328e50e563d3ecf4be0dbb8b98ecf':
        return True
    return (name in EXCLUDED_DIRS or name in EXCLUDED_NAMES or name == '.env'
            or name.startswith('.env.') or native.private_storage_name(name)
            or name.endswith(('.pem', '.key', '.p12', '.pfx', '.keychain-db')))


class Workspace:
    def __init__(self, root: Path, git_dir: Path, blocks: BlockStore):
        self.root = Path(root).absolute()
        if native.linked(self.root) or not self.root.is_dir():
            raise ValueError('workspace must be an approved real directory')
        self.git_dir = private_dir(git_dir)
        self.blocks = blocks
        self._lock = threading.RLock()
        # Do not inherit Git's index/config/SSH/proxy/alternate object environment.
        self.env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_')}
        self.env.update({'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull,
                         'GIT_TERMINAL_PROMPT': '0', 'GIT_OPTIONAL_LOCKS': '0',
                         'GIT_AUTHOR_NAME': 'Agrippa Checkpoint', 'GIT_AUTHOR_EMAIL': 'checkpoint@localhost',
                         'GIT_COMMITTER_NAME': 'Agrippa Checkpoint', 'GIT_COMMITTER_EMAIL': 'checkpoint@localhost',
                         'GIT_AUTHOR_DATE': '2000-01-01T00:00:00Z', 'GIT_COMMITTER_DATE': '2000-01-01T00:00:00Z'})
        if not (self.git_dir / 'HEAD').exists():
            self._git('init', '--bare', '--quiet', str(self.git_dir), plain=True)

    def _git(self, *args, data=None, plain=False):
        command = ['git', '-c', 'core.hooksPath=' + os.devnull]
        if not plain:
            command += ['--git-dir=' + str(self.git_dir)]
        process = subprocess.run(command + list(args), input=data, stdout=subprocess.PIPE,
                                 stderr=subprocess.PIPE, env=self.env, cwd=self.git_dir,
                                 timeout=30, check=False)
        if process.returncode:
            raise ValueError('private Git checkpoint failed')
        return process.stdout

    def inventory(self):
        files, directories, omitted, identities = {}, [], [], {}
        total = 0
        for parent, dirs, names in os.walk(self.root, followlinks=False):
            relative_parent = Path(parent).relative_to(self.root)
            selected_dirs = []
            for name in sorted(dirs):
                relative = (relative_parent / name).as_posix()
                if excluded(name):
                    omitted.append(relative + '/')
                    continue
                if native.linked(Path(parent) / name):
                    raise ValueError('workspace symlink requires explicit portable mapping')
                safe_relative(relative)
                selected_dirs.append(name)
                directories.append(relative)
            dirs[:] = selected_dirs
            for name in sorted(names):
                relative = (relative_parent / name).as_posix()
                if excluded(name):
                    omitted.append(relative)
                    continue
                safe_relative(relative)
                folded = unicodedata.normalize('NFC', relative).casefold()
                if folded in identities and identities[folded] != relative:
                    raise ValueError('workspace has platform-dependent path collision')
                identities[folded] = relative
                path = Path(parent) / name
                fd = native.open_regular(path)
                try:
                    before = os.fstat(fd)
                    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
                        raise ValueError('workspace special/hardlinked file cannot be captured')
                    if before.st_size > MAX_BYTES or total + before.st_size > MAX_BYTES or len(files) >= MAX_FILES:
                        raise WorkspaceCaptureLimitError('workspace capture exceeds configured bounds')
                    with os.fdopen(fd, 'rb', closefd=False) as source:
                        data = source.read(MAX_BYTES + 1)
                    after = os.fstat(fd)
                finally:
                    os.close(fd)
                if (before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
                        after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns):
                    raise ValueError('workspace changed during capture; retry required')
                if any(marker in data for marker in SECRET_MARKERS):
                    omitted.append(relative)
                    continue
                total += len(data)
                files[relative] = {'data': data, 'mode': 0o755 if before.st_mode & 0o111 else 0o644,
                                   'hash': hashlib.sha256(data).hexdigest(), 'size': len(data)}
        return files, sorted(directories), sorted(omitted)

    def fingerprint(self):
        files, directories, omitted = self.inventory()
        return hashlib.sha256(canonical({'files': {p: {k: v for k, v in row.items() if k != 'data'}
                                                            for p, row in files.items()},
                                         'directories': directories, 'excluded': omitted})).hexdigest()

    def _tree(self, entries, *, missing_blobs=False):
        index_path = self.git_dir / 'capture-index'
        if index_path.exists():
            index_path.unlink()
        self.env['GIT_INDEX_FILE'] = str(index_path)
        self._git('read-tree', '--empty')
        if entries:
            self._git('update-index', '-z', '--index-info', data=b''.join(entries))
        options = ['--missing-ok'] if missing_blobs else []
        return self._git('write-tree', *options).strip().decode()

    def _legacy_tree(self):
        """Verify v1 in a disposable index. Hash plaintext without writing blob objects."""
        entries = []
        files, _, _ = self.inventory()
        for name, item in sorted(files.items()):
            blob = self._git('hash-object', '--stdin', data=item['data']).strip().decode()
            mode = '100755' if item['mode'] == 0o755 else '100644'
            entries.append(f'{mode} {blob}\t{name}'.encode() + b'\0')
        return self._tree(entries, missing_blobs=True)

    def _pointer_tree(self, files):
        # Send only generated paths to Git. Hash all encrypted references in one
        # process so a first checkpoint on a large project fits the lease.
        items = sorted(files.items())
        with tempfile.TemporaryDirectory(dir=self.git_dir) as scratch:
            paths = []
            for i, (_, item) in enumerate(items):
                path = Path(scratch) / str(i)
                path.write_bytes(canonical({'version': 2, 'chunks': item['chunks']}))
                paths.append(path.relative_to(self.git_dir).as_posix() + '\n')
            blobs = self._git('hash-object', '-w', '--stdin-paths', '--no-filters',
                              data=''.join(paths).encode()).decode().splitlines()
        entries = []
        for (name, item), blob in zip(items, blobs, strict=True):
            mode = '100755' if item['mode'] == 0o755 else '100644'
            entries.append(f'{mode} {blob}\t{self.blocks.git_path(name)}'.encode() + b'\0')
        return self._tree(entries)

    @classmethod
    def mirror(cls, descriptor, git_dir, blocks):
        """Keep a verified private Git tree without checking out executable files."""
        cls.validate_manifest(descriptor)
        mirror = cls(private_dir(git_dir.parent), git_dir, blocks)
        tree = mirror._pointer_tree(descriptor['files'])
        if descriptor['version'] != 2 or tree != descriptor['tree']:
            raise ValueError('standby Git tree does not match snapshot')
        ref = 'refs/guardian/standby'
        previous = mirror._git('for-each-ref', '--format=%(objectname) %(tree)', ref).decode().split()
        if previous and previous[-1] == tree:
            return
        parents = ['-p', previous[0]] if len(previous) == 2 else []
        commit = mirror._git('commit-tree', tree, *parents, data=b'Agrippa private checkpoint\n').strip().decode()
        mirror._git('update-ref', ref, commit)

    def capture(self, previous: dict | None = None) -> dict:
        with self._lock:
            files, directories, omitted = self.inventory()
            rows, ids = {}, set()
            for name, item in sorted(files.items()):
                chunks = self.blocks.pack(item['data'], MAX_BYTES)
                ids.update(chunks)
                rows[name] = {k: v for k, v in item.items() if k != 'data'} | {'chunks': chunks}
            # Cross-file capture races require another complete inventory; no false clean revisions.
            expected = hashlib.sha256(canonical({'files': {p: {k: v for k, v in row.items() if k != 'data'}
                                                                         for p, row in files.items()},
                                                'directories': directories, 'excluded': omitted})).hexdigest()
            if self.fingerprint() != expected:
                raise ValueError('workspace changed across checkpoint barrier')
            previous_v2 = previous and previous.get('version') == 2
            if previous_v2 and (previous.get('files'), previous.get('directories'),
                                previous.get('excluded')) == (rows, directories, omitted):
                return previous
            tree = self._pointer_tree(rows)
            parents = []
            if previous_v2 and previous.get('commit'):
                exists = subprocess.run(['git', '--git-dir=' + str(self.git_dir), 'cat-file', '-e',
                                         previous['commit'] + '^{commit}'], env=self.env,
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
                if exists.returncode == 0:
                    parents = ['-p', previous['commit']]
            commit = self._git('commit-tree', tree, *parents, data=b'Agrippa private checkpoint\n').strip().decode()
            self._git('update-ref', 'refs/guardian/checkpoint', commit)
            return {'version': 2, 'tree': tree, 'commit': commit, 'files': rows,
                    'directories': directories, 'excluded': omitted, 'blocks': sorted(ids),
                    'deleted': sorted(set((previous or {}).get('files', {})) - set(rows))}

    @staticmethod
    def validate_manifest(descriptor: dict) -> int:
        """Shared by preview and restore. Never create paths or run Git here."""
        if (type(descriptor.get('version')) is not int or descriptor['version'] not in (1, 2)
                or not isinstance(descriptor.get('files'), dict)):
            raise ValueError('unsupported workspace snapshot')
        paths = list(descriptor['files']) + list(descriptor.get('directories', []))
        folded = set()
        for name in paths:
            safe_relative(name)
            if any(excluded(part) for part in PurePosixPath(name).parts):
                raise ValueError('snapshot contains excluded path')
            normalized = unicodedata.normalize('NFC', name).casefold()
            if normalized in folded:
                raise ValueError('snapshot path collision')
            folded.add(normalized)
        total = 0
        for row in descriptor['files'].values():
            if type(row['size']) is not int or row['size'] < 0 or row['mode'] not in (0o644, 0o755):
                raise ValueError('invalid workspace file metadata')
            total += row['size']
        if total > MAX_BYTES or len(descriptor['files']) > MAX_FILES:
            raise ValueError('workspace snapshot exceeds limits')
        return total

    @staticmethod
    def read_verified(row: dict, blocks: BlockStore) -> bytes:
        data = blocks.unpack(row['chunks'], MAX_BYTES)
        if len(data) != row['size'] or hashlib.sha256(data).hexdigest() != row['hash']:
            raise ValueError('workspace file integrity failure')
        return data

    @staticmethod
    def restore(descriptor: dict, destination: Path, git_dir: Path, blocks: BlockStore) -> None:
        Workspace.validate_manifest(descriptor)
        destination = Path(destination).absolute()
        if destination.exists() or native.linked(destination):
            raise FileExistsError('restore destination already exists; choose a new directory')
        if not destination.parent.is_dir() or native.linked(destination.parent):
            raise ValueError('restore parent must be a local approved directory')
        staging = Path(tempfile.mkdtemp(prefix='.guardian-restore-', dir=destination.parent))
        try:
            for name in descriptor.get('directories', []):
                (staging / name).mkdir(parents=True, exist_ok=True)
            for name, row in descriptor['files'].items():
                data = Workspace.read_verified(row, blocks)
                target = staging / name
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open('xb') as output:
                    output.write(data)
                target.chmod(row['mode'])
            if descriptor['version'] == 1:
                with tempfile.TemporaryDirectory(dir=private_dir(git_dir)) as temporary:
                    tree = Workspace(staging, Path(temporary), blocks)._legacy_tree()
            else:
                tree = Workspace(staging, git_dir, blocks).capture()['tree']
            if tree != descriptor['tree']:
                raise ValueError('restored private Git tree differs')
            os.rename(staging, destination)
        finally:
            if staging.exists():
                shutil.rmtree(staging)


@dataclass
class _Subscription:
    changed: Callable[[], None]
    failed: Callable[[str], None]
    acknowledged: str | None = None


class WorkspaceWatcher:
    """Native events where available; reconciliation also catches overflow and missed writes."""
    def __init__(self, workspace: Workspace, changed, failed, interval: float = 0.25, *, subscriber=None):
        self.workspace, self.changed, self.failed = workspace, changed, failed
        self._subscriptions = {subscriber: _Subscription(changed, failed)}
        self.interval = interval
        self.stop_event, self.wake = threading.Event(), threading.Event()
        self.thread = None
        self.observer = None

    def subscribe(self, logical, changed, failed):
        self._subscriptions[logical] = _Subscription(changed, failed)
        self.wake.set()

    def unsubscribe(self, logical):
        self._subscriptions.pop(logical, None)
        return bool(self._subscriptions)

    def start(self):
        # Watch before baseline enumeration. Optional native observer improves latency;
        # bounded periodic hashing remains the correctness backstop on all platforms.
        try:
            from watchdog.events import FileSystemEventHandler
            from watchdog.observers import Observer
        except ImportError:
            pass
        else:
            wake = self.wake
            class Events(FileSystemEventHandler):
                def on_any_event(self, event):
                    if event.event_type not in {'opened', 'closed_no_write'}:
                        wake.set()
            self.observer = Observer()
            self.observer.schedule(Events(), str(self.workspace.root), recursive=True)
            self.observer.start()
        from contextvars import copy_context
        context = copy_context()
        self.thread = threading.Thread(target=lambda: context.run(self._run), daemon=True,
                                       name='guardian-workspace-watch')
        self.thread.start()

    def _run(self):
        failure = 'Workspace capture pending: files changed or cannot be safely read.'
        while not self.stop_event.is_set():
            listeners = list(self._subscriptions.values())
            retry = False
            try:
                current = self.workspace.fingerprint()
            except Exception:
                for listener in listeners:
                    listener.failed(failure)
                    listener.acknowledged = None
                retry = True
            else:
                for listener in listeners:
                    if self.stop_event.is_set():
                        return
                    if listener.acknowledged == current:
                        continue
                    try:
                        listener.changed()
                        listener.acknowledged = current
                    except Exception:
                        listener.failed(failure)
                        listener.acknowledged = None
                        retry = True
            if retry:
                # Native event bursts must not turn a failed publication into a
                # busy retry loop. Unacknowledged content is retried unchanged.
                self.stop_event.wait(self.interval)
                continue
            self.wake.wait(self.interval)
            self.wake.clear()

    def stop(self, *, wait=True):
        self.stop_event.set(); self.wake.set()
        if self.observer:
            self.observer.stop()
            if wait:
                self.observer.join(timeout=5)
        if wait and self.thread and self.thread is not threading.current_thread():
            self.thread.join(timeout=5)
