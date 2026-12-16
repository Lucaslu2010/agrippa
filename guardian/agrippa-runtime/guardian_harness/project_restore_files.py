from __future__ import annotations

from contextlib import contextmanager
from hashlib import sha256
import os
import re
import stat
import uuid

from . import native_files as native
from .project_files import MAX_FILE, WorkspaceError, directory_key, file_identity


class Directory:
    def __init__(self, parent):
        self.parent = parent
        self.key = directory_key(parent)
        self.at = {} if os.name == 'nt' else {'dir_fd': parent}
        self.pair = {} if os.name == 'nt' else {'src_dir_fd': parent, 'dst_dir_fd': parent}

    def leaf(self, name):
        return self.parent / name if os.name == 'nt' else name

    def exists(self, name):
        try:
            os.stat(self.leaf(name), follow_symlinks=False, **self.at)
            return True
        except FileNotFoundError:
            return False

    def sync(self):
        if os.name != 'nt':
            os.fsync(self.parent)

    def verify(self, name, identity, digest, *, twin=None):
        if os.name == 'nt':
            fd = native.open_regular(self.leaf(name))
        else:
            fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, **self.at)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or file_identity(info) != identity
                    or sha256(stream.read(MAX_FILE + 1)).hexdigest() != digest):
                raise WorkspaceError('changed')
            if info.st_nlink == 1:
                return False
            # The sole valid two-name state is the brief interval inside put_if_absent.
            if info.st_nlink != 2 or not twin or not os.path.samestat(
                    info, os.stat(self.leaf(twin), follow_symlinks=False, **self.at)):
                raise WorkspaceError('changed')
            return True

    def create(self, name, image):
        if os.name == 'nt':
            fd = native.create_private(self.leaf(name))
        else:
            fd = os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, **self.at)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(image.data)
            native.apply_mode(stream, image.mode)
            stream.flush()
            os.fsync(fd)
        return file_identity(os.stat(self.leaf(name), follow_symlinks=False, **self.at))

    def unlink(self, name):
        os.unlink(self.leaf(name), **self.at)

    def put_if_absent(self, source, target):
        if os.name == 'nt':
            os.rename(self.leaf(source), self.leaf(target))
        else:
            os.link(source, target, follow_symlinks=False, **self.pair)
            self.unlink(source)


@contextmanager
def _directory(project, path):
    parts = project.parts(path)
    with project.directory(parts[:-1]) as parent:
        yield Directory(parent), parts[-1]


def _same(current, desired, identity):
    return current.identity == identity and current.digest == desired.digest and current.mode == desired.mode


def write(project, path, version, desired, persist):
    """Move the old entry aside before publishing. A concurrent new name always wins."""
    current = project.capture(path, missing=True)
    if current.version != version:
        raise WorkspaceError('changed')
    prefix = '.agrippa-restore-' + uuid.uuid4().hex
    staging, backup = prefix + '-new', prefix + '-old'
    with _directory(project, path) as (directory, name):
        created = moved = False
        try:
            identity = None
            if desired.data is not None:
                identity = directory.create(staging, desired)
                created = True
            persist({'prefix': prefix, 'directory': directory.key, 'new': identity,
                     'old': current.identity, 'digest': current.digest})
            if project.capture(path, missing=True).version != version:
                raise WorkspaceError('changed')
            if current.data is not None:
                os.rename(directory.leaf(name), directory.leaf(backup), **directory.pair)
                moved = True
                directory.verify(backup, current.identity, current.digest)
            if created:
                directory.put_if_absent(staging, name)
                created = False
            directory.sync()
            installed = project.capture(path, missing=True)
            if not _same(installed, desired, identity):
                raise WorkspaceError('changed')
            if moved:
                directory.verify(backup, current.identity, current.digest)
                directory.unlink(backup)
                moved = False
                directory.sync()
            return installed.version
        except Exception:
            if moved and not directory.exists(name):
                directory.put_if_absent(backup, name)
                directory.sync()
            raise
        finally:
            if created and directory.exists(staging):
                directory.verify(staging, identity, desired.digest, twin=name)
                directory.unlink(staging)


def reconcile(project, path, version, desired, receipt):
    """After an interrupted write, trust only the exact staged file or an unchanged source."""
    with _directory(project, path) as (directory, name):
        prefix = receipt['prefix']
        if directory.key != receipt.get('directory') or not re.fullmatch(r'\.agrippa-restore-[0-9a-f]{32}', prefix):
            raise WorkspaceError('changed')
        staging, backup = prefix + '-new', prefix + '-old'
        if directory.exists(staging):
            directory.verify(staging, receipt['new'], desired.digest, twin=name)
            directory.unlink(staging)
            directory.sync()
        if directory.exists(backup) and directory.verify(backup, receipt['old'], receipt['digest'], twin=name):
            directory.unlink(backup)
            directory.sync()
        current = project.capture(path, missing=True)
        if directory.exists(backup):
            directory.verify(backup, receipt['old'], receipt['digest'])
            if current.data is None and desired.data is not None:
                directory.put_if_absent(backup, name)
                directory.sync()
                current = project.capture(path, missing=True)
            elif _same(current, desired, receipt['new']):
                directory.unlink(backup)
                directory.sync()
            else:
                raise WorkspaceError('changed')
        if _same(current, desired, receipt['new']):
            return current.version
        if current.version == version or (receipt['old'] and current.identity == receipt['old']
                                          and current.digest == receipt['digest']):
            return None
        raise WorkspaceError('changed')
