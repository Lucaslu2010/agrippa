from __future__ import annotations

import base64
from contextlib import contextmanager
from dataclasses import dataclass
from hashlib import sha256
from io import BytesIO, StringIO
import os
from pathlib import Path
import stat
import tempfile
import shutil
import unicodedata

from pathspec import GitIgnoreSpec

from . import native_files as native
from .blocks import canonical
from .workspace import SECRET_MARKERS, excluded, safe_relative

MAX_FILE = 4 * 1024 * 1024
MAX_PREVIEW = 16 * 1024 * 1024
MAX_TEXT = 192 * 1024
MAX_ENTRIES = 512
MAX_SCAN = 50_000
_HIDDEN = {'.git-credentials', '.pgpass', '.kube', '.docker', '.azure', '.config', '.gcloud',
           '.hg', '.svn', '.tox', '.venvs', '.cache', '.pytest_cache', '.mypy_cache', '.ruff_cache',
           'credentials', 'secrets', 'tokens.json', 'token.json', 'state.db', '.envrc'}
_IMAGE_TYPES = ((b'\x89PNG\r\n\x1a\n', 'png'), (b'\xff\xd8\xff', 'jpeg'),
                (b'GIF87a', 'gif'), (b'GIF89a', 'gif'), (b'BM', 'bmp'))
_DOCUMENT_TYPES = {'.pdf', '.doc', '.docx', '.docm', '.ppt', '.pptx', '.pptm', '.ppsx',
                   '.xlsx', '.xlsm', '.odt', '.ods', '.odp', '.rtf', '.epub'}


class WorkspaceError(ValueError):
    def __init__(self, reason):
        super().__init__(reason)
        self.reason = reason


def check_public(data):
    from agent.redact import redact_sensitive_text

    if any(marker in data for marker in SECRET_MARKERS):
        raise WorkspaceError('path')
    if b'\0' not in data:
        text = data.decode('utf-8', errors='replace')
        if redact_sensitive_text(text, force=True, redact_url_credentials=True) != text:
            raise WorkspaceError('path')


def document_preview(data, suffix):
    if len(data) > MAX_FILE or suffix not in _DOCUMENT_TYPES:
        return None
    try:
        from anydoc import ConvertError, format_from_extension, to_markdown_bytes
    except ImportError:
        return None
    try:
        text = to_markdown_bytes(data, format_from_extension(suffix)).strip()
    except ConvertError:
        return None
    if not text:
        return None
    encoded = text[:MAX_TEXT].encode('utf-8')
    preview = encoded[:MAX_TEXT].decode('utf-8', errors='ignore')
    check_public(preview.encode('utf-8'))
    return {'kind': 'document', 'text': preview, 'truncated': len(preview) < len(text)}


def _hidden(name):
    from agent.redact import _is_secret_file_arg

    lower = name.casefold()
    return (excluded(lower) or lower in _HIDDEN or _is_secret_file_arg(lower)
            or lower.startswith(('secrets.', 'credentials.',
                                 'service-account.', 'service_account.', 'id_ecdsa', 'id_dsa'))
            or lower.endswith(('.jks', '.keystore', '.kdbx', '.env', '.der', '.gpg', '.ppk')))


def _identity(info):
    return [info.st_dev, info.st_ino, getattr(info, 'st_birthtime_ns', 0)]


def _stamp(info):
    return [*_identity(info), info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_nlink]


def _digest(value):
    return sha256(canonical(value)).hexdigest()


def directory_key(parent):
    info = os.fstat(parent) if isinstance(parent, int) else parent.stat()
    return _digest(_identity(info))


def file_identity(info):
    """Stable across a same-directory rename, but not a same-content replacement."""
    return _digest([*_identity(info), info.st_mode, info.st_size, info.st_mtime_ns])


def root_key(root):
    info = root.lstat()
    if native.linked(root) or not stat.S_ISDIR(info.st_mode) or root.resolve() != root:
        raise WorkspaceError('changed')
    return _digest([str(root), *_identity(info)])


@dataclass(frozen=True)
class Snapshot:
    data: bytes | None
    mode: int
    version: str
    identity: str | None = None

    @property
    def digest(self):
        return sha256(self.data).hexdigest() if self.data is not None else None


def _valid_leaf(info):
    return stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and not info.st_mode & 0o7000


def _name_key(name):
    return unicodedata.normalize('NFC', name).casefold()


class Project:
    def __init__(self, root: Path, key: str, home: Path, *, personal=False):
        self.root = root
        self.key = key
        self.home = home
        self.personal = personal
        self._ignores = {}
        self.check_root()

    def refresh(self):
        return Project(self.root, self.key, self.home, personal=self.personal)

    def check_root(self):
        try:
            if root_key(self.root) != self.key:
                raise WorkspaceError('changed')
        except OSError as error:
            raise WorkspaceError('changed') from error

    def _ignore(self, parent):
        if parent not in self._ignores:
            try:
                with native.open_owned(self.root, (*parent, '.gitignore')) as stream:
                    info = os.fstat(stream.fileno())
                    if not _valid_leaf(info) or info.st_size > 128 * 1024:
                        raise WorkspaceError('path')
                    patterns = stream.read(128 * 1024 + 1).decode('utf-8-sig', errors='replace')
                self._ignores[parent] = GitIgnoreSpec.from_lines(patterns.splitlines())
            except FileNotFoundError:
                self._ignores[parent] = None
            except (OSError, ValueError) as error:
                raise WorkspaceError('path') from error
        return self._ignores[parent]

    def _allowed(self, parent, name, directory):
        if _hidden(name) or (self.personal and (name.startswith('.') or not parent and name.casefold() in {'library', 'appdata'})):
            return False
        parts = (*parent, name)
        if self.root.joinpath(*parts) == self.home:
            return False
        for index in reversed(range(len(parts))):
            rules = self._ignore(parts[:index])
            if rules is not None:
                rel = '/'.join(parts[index:]) + ('/' if directory else '')
                match = rules.check_file(rel)
                if match.include is not None:
                    return not match.include
        return True

    def parts(self, path, *, directory=False):
        try:
            safe_relative(path)
            path.encode('utf-8')
        except ValueError as error:
            raise WorkspaceError('path') from error
        parts = tuple(path.split('/'))
        for index, name in enumerate(parts):
            if not self._allowed(parts[:index], name, directory or index < len(parts) - 1):
                raise WorkspaceError('path')
        return parts

    @contextmanager
    def directory(self, parts):
        self.check_root()
        with native.pinned_directory(self.root, parts) as directory:
            self.check_root()
            yield directory

    def _parent_id(self, parts):
        with self.directory(parts) as parent:
            return directory_key(parent)

    def capture(self, path, *, limit=MAX_FILE, missing=False):
        parts = self.parts(path)
        parent = None
        try:
            parent = self._parent_id(parts[:-1])
            with native.open_owned(self.root, parts) as stream:
                info = os.fstat(stream.fileno())
                if not _valid_leaf(info):
                    raise WorkspaceError('path')
                if info.st_size > limit:
                    raise WorkspaceError('limit')
                data = stream.read(limit + 1)
                if len(data) != info.st_size or _stamp(info) != _stamp(os.fstat(stream.fileno())):
                    raise WorkspaceError('changed')
        except FileNotFoundError as error:
            if missing:
                return Snapshot(None, 0, _digest([parent, None]))
            raise WorkspaceError('path') from error
        except OSError as error:
            raise WorkspaceError('path') from error
        check_public(data)
        version = _digest([parent, _stamp(info), sha256(data).hexdigest()])
        return Snapshot(data, stat.S_IMODE(info.st_mode), version, file_identity(info))

    def stage(self, path, version=None):
        """Create a private, verified copy for a native save or preview."""
        parts = self.parts(path)
        directory = Path(tempfile.mkdtemp(prefix='agrippa-file-'))
        target = directory / parts[-1]
        try:
            parent = self._parent_id(parts[:-1])
            digest = sha256()
            with native.open_owned(self.root, parts) as source, target.open('xb') as output:
                info = os.fstat(source.fileno())
                if not _valid_leaf(info):
                    raise WorkspaceError('path')
                read = 0
                overlap = b''
                while chunk := source.read(1024 * 1024):
                    read += len(chunk)
                    if read > info.st_size:
                        raise WorkspaceError('changed')
                    check_public(overlap + chunk)
                    overlap = chunk[-4096:]
                    digest.update(chunk)
                    output.write(chunk)
                if read != info.st_size or _stamp(info) != _stamp(os.fstat(source.fileno())):
                    raise WorkspaceError('changed')
            actual = _digest([parent, _stamp(info), digest.hexdigest()])
            if version and version != actual:
                raise WorkspaceError('changed')
            return {'path': path, 'staged_file': str(target), 'size': read}
        except BaseException:
            shutil.rmtree(directory, ignore_errors=True)
            raise

    def read(self, path, start_line=1, limit=300, version=None):
        try:
            snap = self.capture(path, limit=MAX_PREVIEW)
        except WorkspaceError as error:
            if version and error.reason == 'path':
                raise WorkspaceError('changed') from error
            if error.reason != 'limit':
                raise
            parts = self.parts(path)
            with native.open_owned(self.root, parts) as source:
                info = os.fstat(source.fileno())
                if not _valid_leaf(info):
                    raise WorkspaceError('path')
            return {'path': path, 'size': info.st_size, 'kind': 'binary'}
        if version and version != snap.version:
            raise WorkspaceError('changed')
        data = snap.data
        result = {'path': path, 'size': len(data), 'version': snap.version}
        image = next((mime for prefix, mime in _IMAGE_TYPES if data.startswith(prefix)), None)
        if data.startswith(b'RIFF') and data[8:12] == b'WEBP':
            image = 'webp'
        if path.lower().endswith(('.tif', '.tiff', '.heif', '.heic', '.avif', '.ico')) and len(data) <= MAX_FILE:
            try:
                from PIL import Image
                if path.lower().endswith(('.heif', '.heic')):
                    from pillow_heif import register_heif_opener
                    register_heif_opener()
                with Image.open(BytesIO(data), formats=['TIFF', 'HEIF', 'AVIF', 'ICO']) as source:
                    if source.width * source.height <= 32_000_000:
                        source.thumbnail((1400, 1400))
                        preview = BytesIO()
                        source.convert('RGBA').save(preview, format='PNG')
                        if preview.tell() <= MAX_FILE:
                            encoded = base64.b64encode(preview.getvalue()).decode('ascii')
                            return {**result, 'kind': 'image', 'data_url': f'data:image/png;base64,{encoded}'}
            except (ImportError, OSError, ValueError):
                pass
            return {**result, 'kind': 'binary'}
        suffix = Path(path).suffix.lower()
        if data.startswith(b'%PDF-'):
            suffix = '.pdf'
        document = document_preview(data, suffix)
        if document:
            return {**result, **document}
        if suffix == '.pdf':
            return {**result, 'kind': 'binary'}
        if path.lower().endswith('.svg') and b'<svg' in data[:4096]:
            image = 'svg+xml'
        if image and len(data) <= MAX_FILE:
            encoded = base64.b64encode(data).decode('ascii')
            return {**result, 'kind': 'image', 'data_url': f'data:image/{image};base64,{encoded}'}
        try:
            text = None if b'\0' in data else data.decode('utf-8-sig')
        except UnicodeDecodeError:
            text = None
        if text is None:
            return {**result, 'kind': 'binary'}
        lines, room = [], MAX_TEXT
        for n, line in enumerate(StringIO(text, newline=None), 1):
            if n < start_line:
                continue
            if len(lines) == limit or (lines and len(line) > room):
                result['next_line'] = n
                break
            if len(line) > room:
                result['truncated'] = True
            lines.append(line[:room])
            room = max(0, room - len(line))
        return {**result, 'kind': 'text', 'text': ''.join(lines), 'start_line': start_line}

    def entries(self, path='', query=None, *, byte_count=None):
        start = self.parts(path, directory=True) if path else ()
        search = _name_key(query) if query is not None else None
        stack, entries, remaining = [start], [], MAX_SCAN
        while stack:
            parent = stack.pop()
            try:
                with self.directory(parent) as directory, os.scandir(directory) as children:
                    for entry in children:
                        remaining -= 1
                        if remaining < 0:
                            break
                        name = entry.name
                        parts = (*parent, name)
                        rel = '/'.join(parts)
                        try:
                            if search and search not in _name_key(rel) and not entry.is_dir(follow_symlinks=False):
                                continue
                            info = entry.stat(follow_symlinks=False)
                            is_dir = stat.S_ISDIR(info.st_mode)
                            if os.name == 'nt' and info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                                continue
                            if not self._allowed(parent, name, is_dir):
                                continue
                            # Windows directory entries omit the hard-link count.
                            if os.name == 'nt' and not is_dir:
                                info = os.lstat(entry.path)
                                if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                                    continue
                            if not is_dir and not _valid_leaf(info):
                                continue
                            safe_relative(rel)
                            rel.encode('utf-8')
                        except (OSError, ValueError):
                            continue
                        if search is not None:
                            if is_dir:
                                stack.append(parts)
                                continue
                        if byte_count is not None and info.st_size != byte_count:
                            continue
                        entries.append({'path': rel, 'name': name, 'kind': 'directory' if is_dir else 'file',
                                        'size': 0 if is_dir else info.st_size})
                        if len(entries) > MAX_ENTRIES:
                            break
            except OSError as error:
                if parent == start:
                    raise WorkspaceError('path') from error
            if remaining < 0 or len(entries) > MAX_ENTRIES:
                break
        entries.sort(key=lambda item: (item['kind'] != 'directory', _name_key(item['path'])))
        return {'entries': entries[:MAX_ENTRIES], 'truncated': remaining < 0 or len(entries) > MAX_ENTRIES}
