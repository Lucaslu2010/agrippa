"""Conservative, raw Agrippa MCP configuration projection.

No environment expansion or candidate execution occurs here. Call export before
capture and apply only after the registry has activated a scanned revision.
The caller must serialize this operation with config and managed-root writers.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

import yaml
from yaml.nodes import MappingNode, ScalarNode, SequenceNode
from yaml.tokens import AliasToken, AnchorToken

from . import native_files as native
from .extensions import ExtensionError, _atomic, _check_config, _secret_file


class MCPProjectionError(ExtensionError):
    """Projection is unsafe, malformed, or conflicts with local edits."""


def _canonical(value):
    try:
        return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode()
    except (TypeError, ValueError) as exc:
        raise MCPProjectionError("MCP section must contain JSON-compatible data") from exc


def _hash(value):
    return hashlib.sha256(_canonical(value)).hexdigest()


def _regular(path, *, optional=False):
    try:
        s = path.lstat()
    except FileNotFoundError:
        if optional:
            return False
        raise MCPProjectionError("required projection file is missing")
    if not stat.S_ISREG(s.st_mode) or s.st_nlink != 1:
        raise MCPProjectionError("projection file must be a regular non-linked file")
    return True


def _validate_nodes(node):
    if isinstance(node, MappingNode):
        keys = set()
        for key, value in node.value:
            if not isinstance(key, ScalarNode) or key.tag != "tag:yaml.org,2002:str" or key.value in keys:
                raise MCPProjectionError("ambiguous YAML mapping")
            keys.add(key.value)
            _validate_nodes(value)
    elif isinstance(node, SequenceNode):
        for value in node.value:
            _validate_nodes(value)


def _read_config(path):
    if not _regular(path, optional=True):
        return "", {}, None
    try:
        text = path.read_text(encoding="utf-8")
        if any(isinstance(t, (AnchorToken, AliasToken)) for t in yaml.scan(text)):
            raise MCPProjectionError("YAML anchors and aliases are not supported")
        node = yaml.compose(text, Loader=yaml.SafeLoader)
        if node is None:
            return text, {}, None
        if not isinstance(node, MappingNode) or node.flow_style:
            raise MCPProjectionError("config root must be a block mapping")
        _validate_nodes(node)
        obj = yaml.safe_load(text)
        if not isinstance(obj, dict):
            raise MCPProjectionError("config must be a mapping")
        section = next(((k, v) for k, v in node.value if k.value == "mcp_servers"), None)
        return text, obj, section
    except (yaml.YAMLError, UnicodeError) as exc:
        raise MCPProjectionError("invalid YAML configuration") from exc


def _validate(servers):
    if not isinstance(servers, dict) or any(not isinstance(k, str) or not isinstance(v, dict) for k, v in servers.items()):
        raise MCPProjectionError("mcp_servers must be a mapping of server configurations")
    payload = _canonical({"mcpServers": servers})
    try:
        _check_config(Path("guardian-servers.json"), payload)
    except (ExtensionError, AttributeError) as exc:
        raise MCPProjectionError("unsafe MCP configuration") from exc
    for server in servers.values():
        for field in ("env", "headers"):
            if field in server and not isinstance(server[field], dict):
                raise MCPProjectionError("MCP environment and headers must be mappings")
        for item in [server.get("url", ""), *server.get("args", [])] if isinstance(server.get("args", []), list) else []:
            if not isinstance(item, str):
                raise MCPProjectionError("invalid MCP value")
            if re.match(r"^https?://", item):
                parsed = urlsplit(item)
                if parsed.username or parsed.password or parsed.query or parsed.fragment:
                    raise MCPProjectionError("MCP URL credentials, query and fragment are not transferable")
            elif re.search(r"(?i)(?:token|secret|password|api[-_]?key|credential)[=:\s]", item):
                raise MCPProjectionError("possible MCP credential in argument")
        command = server.get("command")
        if command is not None and not isinstance(command, str):
            raise MCPProjectionError("invalid MCP command")
        args = server.get("args", [])
        if not isinstance(args, list) or any(not isinstance(a, str) for a in args):
            raise MCPProjectionError("MCP arguments must be strings")
    return payload


def _managed_path(root, path, *, directory=False, executable=False):
    """Validate lexically and component-by-component without following symlinks."""
    try:
        relative = path.relative_to(root)
    except ValueError as exc:
        raise MCPProjectionError("MCP reference is outside the managed root") from exc
    if any(part in ("..", ".") or "\\" in part or ":" in part for part in relative.parts):
        raise MCPProjectionError("invalid MCP reference")
    if relative.parts and _secret_file(relative, b""):
        raise MCPProjectionError("secret MCP reference")
    current = root
    for part in ("", *relative.parts):
        if part:
            current = current / part
        try:
            info = current.lstat()
        except FileNotFoundError as exc:
            raise MCPProjectionError("missing MCP reference") from exc
        if native.linked(current):
            raise MCPProjectionError("symlink MCP reference")
    if directory:
        if not stat.S_ISDIR(info.st_mode):
            raise MCPProjectionError("MCP cwd must be a directory")
    else:
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > 32 * 1024 * 1024:
            raise MCPProjectionError("MCP reference must be a regular file")
        if executable and not info.st_mode & 0o111:
            raise MCPProjectionError("MCP command is not executable")
        if _secret_file(relative, current.read_bytes()):
            raise MCPProjectionError("secret MCP reference")
    return path


def _translate(servers, root, *, incoming):
    """Map absolute local paths to portable paths, or portable paths to local."""
    _validate(servers)
    result = json.loads(_canonical(servers))
    for server in result.values():
        raw_cwd = server.get("cwd")
        if raw_cwd is None:
            cwd = root
        elif not isinstance(raw_cwd, str):
            raise MCPProjectionError("invalid MCP cwd")
        elif incoming:
            if raw_cwd != "./" and not raw_cwd.startswith("./"):
                raise MCPProjectionError("MCP projection cwd must be portable")
            cwd = root / raw_cwd[2:]
        else:
            cwd = Path(raw_cwd)
            if not cwd.is_absolute():
                raise MCPProjectionError("local MCP cwd must be absolute")
        if raw_cwd is not None:
            _managed_path(root, cwd, directory=True)
            relative_cwd = cwd.relative_to(root).as_posix()
            server["cwd"] = str(cwd) if incoming else ("./" if relative_cwd == "." else "./" + relative_cwd)
        def reference(value, *, command=False):
            if not isinstance(value, str):
                raise MCPProjectionError("invalid MCP reference")
            if command and re.fullmatch(r"[A-Za-z0-9_.+-]+", value) and value not in (".", ".."):
                return value
            if not command and re.match(r"^https?://", value):
                return value
            explicit = value.startswith("./") or value.startswith("/")
            if not explicit:
                if command or "/" in value or "\\" in value or value.startswith("~") or value in (".", ".."):
                    raise MCPProjectionError("MCP reference must be an explicit managed path")
                return value
            if incoming and not value.startswith("./"):
                raise MCPProjectionError("MCP projection contains absolute reference")
            if value.startswith("./") and raw_cwd is None:
                raise MCPProjectionError("relative MCP reference requires explicit cwd")
            path = cwd / value[2:] if value.startswith("./") else Path(value)
            _managed_path(root, path, executable=command)
            try:
                relative = path.relative_to(cwd)
            except ValueError as exc:
                raise MCPProjectionError("MCP reference must be inside its cwd") from exc
            if raw_cwd is None:
                _managed_path(root, root, directory=True)
                server["cwd"] = str(root) if incoming else "./"
            return str(path) if incoming else "./" + relative.as_posix()
        if "command" in server:
            server["command"] = reference(server["command"], command=True)
        if "args" in server:
            server["args"] = [reference(arg) for arg in server["args"]]
    return result


class MCPProjection:
    def __init__(self, home: str | Path, state_dir: str | Path):
        self.home = Path(home).absolute()
        self.root = self.home / "mcp"
        self.config = self.home / "config.yaml"
        self.projection = self.root / "guardian-servers.json"
        self.state_dir = Path(state_dir).absolute()
        self.state_dir.mkdir(parents=True, mode=0o700, exist_ok=True)
        s = self.state_dir.lstat()
        if not stat.S_ISDIR(s.st_mode) or not native.private_entry(self.state_dir, s):
            raise MCPProjectionError("projection state directory must be private and owned")
        if native.linked(self.home) or not self.home.is_dir() or native.linked(self.root):
            raise MCPProjectionError("invalid MCP home")
        self.state_path = self.state_dir / "mcp-projection.json"
        self.lock_path = self.state_dir / "mcp-projection.lock"

    @contextmanager
    def _lock(self):
        fd = os.open(self.lock_path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            native.exclusive(fd)
            yield
        finally:
            os.close(fd)

    def _state(self):
        if not _regular(self.state_path, optional=True):
            return None
        try:
            state = json.loads(self.state_path.read_text())
            if not isinstance(state, dict) or not re.fullmatch(r"[0-9a-f]{64}", state.get("source_hash", "")):
                raise ValueError()
            return state
        except (ValueError, TypeError) as exc:
            raise MCPProjectionError("invalid projection state") from exc

    def _save_state(self, servers, exported):
        _atomic(self.state_path, _canonical({"source_hash": _hash(servers), "exported": exported}))

    def export(self) -> Path | None:
        """Mirror raw local MCP configuration, recording its CAS baseline."""
        with self._lock():
            _, config, _ = _read_config(self.config)
            servers = config.get("mcp_servers", {})
            _validate(servers)
            state = self._state()
            if state is not None and state["source_hash"] == _hash(servers) and self.projection.exists():
                _regular(self.projection)
                return self.projection
            payload = _canonical({"mcpServers": _translate(servers, self.root, incoming=False)})
            if not servers and (state is None or not state.get("exported")) and not self.projection.exists():
                self._save_state(servers, False)
                return None
            self.root.mkdir(mode=0o700, exist_ok=True)
            if native.linked(self.root) or not self.root.is_dir():
                raise MCPProjectionError("invalid MCP root")
            _regular(self.projection, optional=True)
            _atomic(self.projection, payload + b"\n")
            self._save_state(servers, True)
            return self.projection

    def apply(self) -> bool:
        """Apply the activated projection iff local MCP still matches its baseline."""
        with self._lock():
            text, config, section = _read_config(self.config)
            local = config.get("mcp_servers", {})
            _validate(local)
            state = self._state()
            if native.linked(self.root):
                raise MCPProjectionError("invalid MCP root")
            if not _regular(self.projection, optional=True):
                incoming = {}
            else:
                try:
                    value = json.loads(self.projection.read_text(encoding="utf-8"))
                except (ValueError, UnicodeError) as exc:
                    raise MCPProjectionError("invalid MCP projection") from exc
                if not isinstance(value, dict) or set(value) != {"mcpServers"}:
                    raise MCPProjectionError("invalid MCP projection envelope")
                incoming = value["mcpServers"]
            incoming = _translate(incoming, self.root, incoming=True)
            if incoming == local:
                # A config replacement can succeed before its baseline save.
                # Validate/translate the incoming data first, then acknowledge an
                # already-applied value without weakening CAS for different edits.
                self._save_state(local, self.projection.exists() or bool(state and state.get("exported")))
                return False
            if state is None:
                if local:
                    raise MCPProjectionError("local MCP configuration has not been observed")
            elif _hash(local) != state["source_hash"]:
                raise MCPProjectionError("local MCP configuration changed")
            replacement = yaml.safe_dump({"mcp_servers": incoming}, allow_unicode=True, sort_keys=False).rstrip("\n")
            if section:
                key, value = section
                if key.start_mark.column != 0:
                    raise MCPProjectionError("unsupported MCP YAML layout")
                suffix = text[value.end_mark.index:]
                updated = text[:key.start_mark.index] + replacement + ("\n" if value.end_mark.column == 0 and suffix else "") + suffix
            else:
                updated = text + ("\n" if text and not text.endswith("\n") else "") + replacement + "\n"
            # Verify the textual splice before replacing the user's config.
            try:
                checked = yaml.safe_load(updated)
            except yaml.YAMLError as exc:
                raise MCPProjectionError("could not safely update configuration") from exc
            expected = dict(config)
            expected["mcp_servers"] = incoming
            if checked != expected:
                raise MCPProjectionError("configuration splice changed unrelated data")
            mode = stat.S_IMODE(self.config.stat().st_mode) if self.config.exists() else 0o600
            _atomic(self.config, updated.encode())
            os.chmod(self.config, mode)
            self._save_state(incoming, self.projection.exists() or bool(state and state.get("exported")))
            return True
