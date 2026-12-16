"""Content-addressed extension snapshots. Transport encryption and CAS belong to the caller."""
from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import stat
import tempfile
import unicodedata
from pathlib import Path, PurePosixPath

from . import native_files as native


class ExtensionError(ValueError):
    pass


def _json(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()


def _hash(data):
    return hashlib.sha256(data).hexdigest()


def _safe_path(value):
    if not isinstance(value, str) or not value or "\\" in value or "\x00" in value:
        raise ExtensionError("invalid path")
    path = PurePosixPath(value)
    if path.is_absolute() or any(x in ("", ".", "..") for x in value.split("/")):
        raise ExtensionError("invalid path")
    if any(unicodedata.normalize("NFC", x) != x or not native.portable_name(x) for x in path.parts):
        raise ExtensionError("nonportable path")
    return path


def _secret_file(path, data):
    parts = [p.casefold() for p in path.parts]
    name = parts[-1]
    if any(p in {".git", ".ssh", ".aws", ".gnupg", "credentials", "secrets", "node_modules", "__pycache__"} for p in parts):
        return True
    if any(native.private_storage_name(part) for part in parts):
        return True
    if name.startswith(".env") or name in {"id_rsa", "id_ed25519", "credentials.json", "auth.json"} or name.endswith((".pem", ".key", ".p12", ".pfx")):
        return True
    return bool(re.search(rb'-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----|(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})', data))


def _check_config(path, data):
    # Literal MCP env/header values are never copied. References remain exact.
    if path.suffix.lower() != ".json":
        return
    try:
        obj = json.loads(data)
    except (ValueError, UnicodeError):
        return
    def walk(value):
        if isinstance(value, dict):
            for key, item in value.items():
                if key.lower() in {"env", "headers"} and isinstance(item, dict):
                    for v in item.values():
                        if not isinstance(v, str) or not re.fullmatch(r"\$\{[A-Za-z_][A-Za-z0-9_]*\}", v):
                            raise ExtensionError("literal MCP environment/header value is not transferable")
                elif re.search(r"(?i)(secret|password|api.?key|token|credential)", key) and isinstance(item, str) and not re.fullmatch(r"\$\{[A-Za-z_][A-Za-z0-9_]*\}", item):
                    raise ExtensionError("literal credential is not transferable")
                walk(item)
        elif isinstance(value, list):
            for item in value:
                walk(item)
    walk(obj)


def _atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd, name = native.private_temp(path.parent)
    try:
        with os.fdopen(fd, "wb") as f:
            native.apply_mode(f, 0o600)
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        native.replace_private(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


class ExtensionRegistry:
    """Managed roots must be explicitly chosen; state_dir must be private to the account/device."""
    def __init__(self, managed_roots, blockstore, state_dir, device_id, account_id, *, max_bytes=32*1024*1024, max_files=4096, block_size=8192, baseline_roots=None):
        if not managed_roots or not device_id or not account_id or block_size < 1:
            raise ExtensionError("missing registry scope")
        self.roots = {str(k): Path(v).absolute() for k, v in managed_roots.items()}
        for name, root in self.roots.items():
            if len(_safe_path(name).parts) != 1 or native.linked(root) or not root.is_dir():
                raise ExtensionError("invalid managed root")
        resolved_roots = [root.resolve() for root in self.roots.values()]
        if any(a == b or a in b.parents or b in a.parents for i, a in enumerate(resolved_roots) for b in resolved_roots[i+1:]):
            raise ExtensionError("overlapping managed roots")
        self.baseline_roots = {name: Path(root) for name, root in (baseline_roots or {}).items()}
        self.store, self.dir = blockstore, Path(state_dir)
        self.device_id, self.account_id = device_id, account_id
        self.max_bytes, self.max_files, self.block_size = max_bytes, max_files, block_size
        self.dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        if native.linked(self.dir):
            raise ExtensionError("invalid state directory")
        self.dir = self.dir.resolve()
        if any(self.dir == r.resolve() or r.resolve() in self.dir.parents for r in self.roots.values()):
            raise ExtensionError("state directory inside managed root")
        self._assert_no_deployment()

    def _assert_no_deployment(self):
        if (self.dir / "deployment.json").exists():
            raise ExtensionError("interrupted extension deployment requires recovery")

    def active_revision(self):
        """Read the last completed activation for this account and device."""
        self._assert_no_deployment()
        path = self.dir / "active.json"
        if not path.exists():
            return None
        value = json.loads(path.read_bytes())
        if value.get("account_id") != self.account_id or value.get("device_id") != self.device_id:
            raise ExtensionError("active revision scope mismatch")
        self._state_path(value.get("revision"))
        return value["revision"]

    def _preserved(self, name, relative, data):
        baseline = self.baseline_roots.get(name)
        if baseline is None:
            return False
        if name == 'skills' and relative.as_posix() == '.bundled_manifest':
            return True  # local installer provenance, never a transferable extension
        source = baseline / relative
        if (native.linked(source) or not source.is_file()
                or any(native.linked(parent) for parent in source.parents if parent == baseline or baseline in parent.parents)
                or source.stat().st_size > self.max_bytes):
            return False
        return source.read_bytes() == data

    def capture(self, *, store=None):
        self._assert_no_deployment()
        return self._capture(store)

    def _capture(self, store=None):
        store = self.store if store is None else store
        reference = store.block_id if getattr(store, 'read_only', False) else store.put
        files, blocks, seen, total = [], set(), set(), 0
        for name, root in sorted(self.roots.items()):
            for base, dirs, names in os.walk(root, followlinks=False):
                for d in dirs:
                    if native.linked(Path(base) / d):
                        raise ExtensionError("symlinks are not transferable")
                for n in sorted(names):
                    p = Path(base) / n
                    rel = _safe_path(name + "/" + p.relative_to(root).as_posix())
                    key = str(rel).casefold()
                    if key in seen:
                        raise ExtensionError("path collision")
                    seen.add(key)
                    before = p.lstat()
                    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
                        raise ExtensionError("unsupported file")
                    if len(files) >= self.max_files or total + before.st_size > self.max_bytes:
                        raise ExtensionError("snapshot quota exceeded")
                    fd = native.open_regular(p)
                    with os.fdopen(fd, "rb") as f:
                        data = f.read(self.max_bytes + 1)
                        after = os.fstat(f.fileno())
                    if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) or len(data) != before.st_size:
                        raise ExtensionError("file changed during capture")
                    if self._preserved(name, p.relative_to(root), data):
                        continue
                    if _secret_file(rel, data):
                        raise ExtensionError("secret or private file in managed roots")
                    _check_config(rel, data)
                    ids = [reference(data[i:i+self.block_size]) for i in range(0, len(data), self.block_size)]
                    if not all(isinstance(i, str) and i for i in ids):
                        raise ExtensionError("invalid block id")
                    blocks.update(ids)
                    files.append({"path": str(rel), "size": len(data), "sha256": _hash(data), "mode": stat.S_IMODE(before.st_mode) & 0o777, "blocks": ids})
                    total += len(data)
        body = {"version": 1, "files": sorted(files, key=lambda x: x["path"]), "blocks": sorted(blocks)}
        return {**body, "revision": _hash(_json(body))}

    def _validate(self, descriptor):
        if not isinstance(descriptor, dict) or set(descriptor) != {"version", "files", "blocks", "revision"}:
            raise ExtensionError("invalid descriptor")
        body = {k: descriptor[k] for k in ("version", "files", "blocks")}
        rev = descriptor["revision"]
        if descriptor["version"] != 1 or not isinstance(rev, str) or rev != _hash(_json(body)):
            raise ExtensionError("revision mismatch")
        if not isinstance(body["files"], list) or len(body["files"]) > self.max_files or not isinstance(body["blocks"], list):
            raise ExtensionError("invalid descriptor files")
        seen, refs, total = set(), set(), 0
        for f in body["files"]:
            if not isinstance(f, dict) or set(f) != {"path", "size", "sha256", "mode", "blocks"}:
                raise ExtensionError("invalid file descriptor")
            p = _safe_path(f["path"])
            if p.parts[0] == 'skills' and len(p.parts) == 2 and p.parts[1] == '.bundled_manifest':
                raise ExtensionError('installer provenance cannot be imported')
            if len(p.parts) < 2 or p.parts[0] not in self.roots or str(p).casefold() in seen:
                raise ExtensionError("invalid or duplicate file path")
            seen.add(str(p).casefold())
            if type(f["size"]) is not int or f["size"] < 0 or type(f["mode"]) is not int or not 0 <= f["mode"] <= 0o777 or not isinstance(f["blocks"], list) or not all(isinstance(x, str) and x for x in f["blocks"]) or not isinstance(f["sha256"], str) or not re.fullmatch('[0-9a-f]{64}', f["sha256"]):
                raise ExtensionError("invalid file metadata")
            total += f["size"]
            refs.update(f["blocks"])
        if total > self.max_bytes or not all(isinstance(x, str) for x in body["blocks"]) or sorted(refs) != body["blocks"]:
            raise ExtensionError("invalid block set or quota")
        return rev

    def _state_path(self, revision):
        if not isinstance(revision, str) or not re.fullmatch('[0-9a-f]{64}', revision):
            raise ExtensionError("invalid revision")
        return self.dir / "states" / (revision + ".json")

    def _set(self, revision, status, **extra):
        previous = self.state(revision)
        _atomic(self._state_path(revision), _json({**previous, **extra, "revision": revision, "device_id": self.device_id, "account_id": self.account_id, "status": status}))

    def state(self, revision):
        path = self._state_path(revision)
        if not path.exists():
            return {}
        value = json.loads(path.read_bytes())
        if value.get("device_id") != self.device_id or value.get("account_id") != self.account_id:
            raise ExtensionError("state scope mismatch")
        return value

    def stage(self, descriptor, *, store=None):
        self._assert_no_deployment()
        store = self.store if store is None else store
        rev = self._validate(descriptor)
        target = self.dir / "revisions" / rev
        existing = self.state(rev)
        if existing.get("status") in {"staged", "scanning", "passed", "active", "blocked", "incomplete"} and target.is_dir():
            self._verify(target, descriptor)
            return target
        self._set(rev, "received")
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        temp = Path(tempfile.mkdtemp(dir=target.parent, prefix=".stage-"))
        try:
            for item in descriptor["files"]:
                chunks = []
                length = 0
                for block_id in item["blocks"]:
                    chunk = store.get(block_id)
                    if not isinstance(chunk, bytes) or len(chunk) > self.block_size:
                        raise ExtensionError("invalid block content")
                    length += len(chunk)
                    if length > item["size"]:
                        raise ExtensionError("file exceeds declared size")
                    chunks.append(chunk)
                data = b"".join(chunks)
                if len(data) != item["size"] or _hash(data) != item["sha256"] or _secret_file(PurePosixPath(item["path"]), data):
                    raise ExtensionError("corrupt or private content")
                _check_config(PurePosixPath(item["path"]), data)
                p = temp.joinpath(*PurePosixPath(item["path"]).parts)
                p.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                p.write_bytes(data)
                p.chmod(item["mode"] & 0o555)
            _atomic(temp / ".descriptor.json", _json(descriptor))
            for base, dirs, _ in os.walk(temp, topdown=False):
                for d in dirs:
                    (Path(base) / d).chmod(0o500)
            temp.chmod(0o500)
            os.rename(temp, target)
            self._set(rev, "staged")
            return target
        except Exception:
            self._set(rev, "incomplete")
            if temp.exists():
                for base, dirs, _ in os.walk(temp):
                    os.chmod(base, 0o700)
                shutil.rmtree(temp)
            raise

    def _verify(self, root, descriptor):
        self._validate(descriptor)
        expected = {x["path"] for x in descriptor["files"]} | {".descriptor.json"}
        actual = set()
        for base, dirs, files in os.walk(root, followlinks=False):
            for name in dirs + files:
                p = Path(base) / name
                if native.linked(p):
                    raise ExtensionError("staged symlink")
            actual.update((Path(base) / n).relative_to(root).as_posix() for n in files)
        if actual != expected:
            raise ExtensionError("staged file set changed")
        for f in descriptor["files"]:
            p = root.joinpath(*PurePosixPath(f["path"]).parts)
            data = p.read_bytes()
            if len(data) != f["size"] or _hash(data) != f["sha256"] or not native.staged_mode_matches(p.stat(), f["mode"]):
                raise ExtensionError("staged content changed")

    def scan(self, revision, scanner, *, scan_key=None, retry_incomplete=False):
        """Deduplicate per device and relevant evidence, not just immutable code revision."""
        self._assert_no_deployment()
        self._state_path(revision)
        if scan_key is not None and (not isinstance(scan_key, str) or not re.fullmatch('[0-9a-f]{64}', scan_key)):
            raise ExtensionError('invalid scan evidence key')
        lockdir = self.dir / "locks"
        lockdir.mkdir(mode=0o700, exist_ok=True)
        with (lockdir / revision).open("a+b") as lock:
            native.exclusive(lock.fileno())
            return self._scan_locked(revision, scanner, scan_key, retry_incomplete)

    def _scan_locked(self, revision, scanner, scan_key, retry_incomplete):
        state = self.state(revision)
        if state.get('status') not in {'staged', 'scanning', 'passed', 'active', 'blocked', 'incomplete'}:
            raise ExtensionError('revision is not staged')
        root = self.dir / "revisions" / revision
        descriptor = json.loads((root / ".descriptor.json").read_bytes())
        if descriptor.get("revision") != revision:
            raise ExtensionError("revision mismatch")
        self._verify(root, descriptor)
        if (state.get('status') in {'passed', 'active', 'blocked', 'incomplete'}
                and state.get('scan_key') == scan_key
                and not (retry_incomplete and state['status'] == 'incomplete')):
            return state
        # A dead prior owner left no trustworthy report. Retry under this lock;
        # never preserve an old passed report after an interrupted/failed rescan.
        self._set(revision, 'scanning', report=None, scan_key=scan_key)
        try:
            report = scanner(root, descriptor)
            if not isinstance(report, dict) or report.get("status") not in {"passed", "blocked", "incomplete"}:
                raise ExtensionError("invalid scan result")
            self._verify(root, descriptor)
            status = 'active' if state.get('status') == 'active' and report['status'] == 'passed' else report['status']
            self._set(revision, status, report=report, scan_key=scan_key)
        except Exception:
            self._set(revision, 'incomplete', report={'status': 'incomplete', 'revision': revision,
                                                    'findings': [{'code': 'agent_incomplete', 'blocker': False}]},
                      scan_key=scan_key)
        return self.state(revision)

    def activate(self, revision, *, expected_local_revision=None):
        """Install a passed snapshot without overwriting a known divergent local tree.

        Backups remain as private sibling directories. The journal intentionally
        fails closed after interruption; it is not an automatic recovery engine.
        External writers cannot be locked by this registry, so callers must also
        quiesce their managed-root writers across the deployment.
        """
        self._state_path(revision)
        self._state_path(expected_local_revision)
        lockdir = self.dir / "locks"
        lockdir.mkdir(mode=0o700, exist_ok=True)
        with (lockdir / "deployment").open("a+b") as lock:
            native.exclusive(lock.fileno())
            return self._activate_locked(revision, expected_local_revision)

    def _activate_locked(self, revision, expected_local_revision):
        self._assert_no_deployment()
        if self.state(revision).get("status") not in {"passed", "active"}:
            raise ExtensionError("revision has not passed scanning")
        root = self.dir / "revisions" / revision
        descriptor = json.loads((root / ".descriptor.json").read_bytes())
        if descriptor.get("revision") != revision:
            raise ExtensionError("revision mismatch")
        self._verify(root, descriptor)
        before = self.capture()
        if before["revision"] != expected_local_revision:
            raise ExtensionError("managed roots changed since expected local revision")
        if before["revision"] == revision:
            if self.active_revision() != revision:
                _atomic(self.dir / "active.json", _json({"revision": revision, "device_id": self.device_id, "account_id": self.account_id}))
                self._set(revision, "active")
            return root

        prepared, backups = {}, {}
        incoming_paths = {item['path'] for item in descriptor['files']}
        journal = self.dir / "deployment.json"
        try:
            for name, live in sorted(self.roots.items()):
                if native.linked(live) or not live.is_dir():
                    raise ExtensionError("managed root changed")
                mode = stat.S_IMODE(live.stat().st_mode)
                new = Path(tempfile.mkdtemp(prefix=".guardian-new-", dir=live.parent))
                prepared[name] = new
                backup = Path(tempfile.mkdtemp(prefix=".guardian-backup-", dir=live.parent))
                backups[name] = backup
                # Bundled byte-identical skills and local installer provenance
                # stay local. They are neither uploaded nor deleted by deployment.
                if name in self.baseline_roots:
                    for directory, _, names in os.walk(live, followlinks=False):
                        for filename in names:
                            source = Path(directory) / filename
                            info = source.lstat()
                            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                                raise ExtensionError('managed baseline changed')
                            with os.fdopen(native.open_regular(source), 'rb') as inp:
                                data = inp.read(self.max_bytes + 1)
                            relative = source.relative_to(live)
                            # Exact incoming overrides are installed below with
                            # exclusive creation, not pre-filled from the bundle.
                            if (name + '/' + relative.as_posix() not in incoming_paths
                                    and self._preserved(name, relative, data)):
                                destination = new / relative
                                destination.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
                                with destination.open('xb') as out:
                                    out.write(data)
                                    native.apply_mode(out, stat.S_IMODE(info.st_mode))
                for item in descriptor["files"]:
                    parts = PurePosixPath(item["path"]).parts
                    if parts[0] != name:
                        continue
                    destination = new.joinpath(*parts[1:])
                    destination.parent.mkdir(parents=True, exist_ok=True, mode=0o755)
                    data = root.joinpath(*parts).read_bytes()
                    if len(data) != item["size"] or _hash(data) != item["sha256"]:
                        raise ExtensionError("staged content changed during deployment")
                    with destination.open("xb") as out:
                        out.write(data)
                        out.flush()
                        native.apply_mode(out, item["mode"])
                        os.fsync(out.fileno())
                new.chmod(mode)
                for directory, _, _ in os.walk(new, topdown=False):
                    native.sync_dir(directory)
            self._verify(root, descriptor)
            if self.capture()["revision"] != expected_local_revision:
                raise ExtensionError("managed roots changed during preparation")
            _atomic(journal, _json({"revision": revision, "expected_local_revision": expected_local_revision,
                                    "account_id": self.account_id, "device_id": self.device_id,
                                    "roots": {name: {"live": str(self.roots[name]), "prepared": str(prepared[name]),
                                                     "backup": str(backups[name] / "root")} for name in self.roots}}))
            installed = set()
            for name, live in sorted(self.roots.items()):
                current = self._capture()
                expected_files = [f for f in before["files"] if PurePosixPath(f["path"]).parts[0] not in installed]
                expected_files += [f for f in descriptor["files"] if PurePosixPath(f["path"]).parts[0] in installed]
                if current["files"] != sorted(expected_files, key=lambda f: f["path"]):
                    raise ExtensionError("managed roots changed during deployment")
                os.rename(live, backups[name] / "root")
                native.sync_dir(live.parent)
                native.sync_dir(backups[name])
                os.rename(prepared[name], live)
                native.sync_dir(live.parent)
                installed.add(name)
            if self._capture()["revision"] != revision:
                raise ExtensionError("deployed contents do not match revision")
            _atomic(self.dir / "active.json", _json({"revision": revision, "device_id": self.device_id, "account_id": self.account_id}))
            self._set(revision, "active")
            journal.unlink()
            native.sync_dir(self.dir)
            return root
        finally:
            # Once the journal exists every prepared tree/backup is recovery evidence.
            if not journal.exists():
                for directory in prepared.values():
                    if directory.exists():
                        shutil.rmtree(directory)
                for directory in backups.values():
                    if directory.exists() and not any(directory.iterdir()):
                        directory.rmdir()
