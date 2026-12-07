"""Profile-local, nonsecret scan inputs. No network, candidate imports or helper commands.

config.yaml::guardian.extension_scan.advisory_snapshot names a profile-relative JSON
file outside managed extension roots. Its envelope is exactly {version: 1,
profile_id, revision, inventory_digest, advisory: {timestamp, findings}}. Obtain the
three binding fields from guardian.extensions.rescan; produce findings from an
actual local advisory source, never a synthesized empty result. Findings are
objects with an advisory `id` and optional severity. This is limited static
screening, not a full vulnerability audit or an attestation of safety.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import stat
from types import SimpleNamespace

import yaml

from .extensions import ExtensionError, _hash, _json, _safe_path

MAX_AGE_DAYS = 7
LIMITATIONS = 'Static screening only; not a full vulnerability audit. No candidate code, hooks or MCP servers are executed. Environment checks cover the profile .env and process PATH, not external secret sources or future server environments.'


def profile_id(home):
    return _hash(str(Path(home).resolve()).encode())


def _read_local(home, relative, limit=256 * 1024):
    """Open each component relative to a pinned directory, refusing symlink traversal."""
    parts = _safe_path(relative).parts
    # A home may have OS-level aliases (e.g. /var on macOS); the profile itself may not be a link.
    home = Path(home)
    if home.is_symlink():
        raise ExtensionError('profile home is a symlink')
    fd = os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in parts[:-1]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        file_fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        with os.fdopen(file_fd, 'rb') as inp:
            before = os.fstat(inp.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_uid != os.getuid() or before.st_nlink != 1 or before.st_size > limit:
                raise ExtensionError('local scan input must be a bounded owned regular file')
            data = inp.read(limit + 1)
            after = os.fstat(inp.fileno())
            identity = lambda s: (s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns, s.st_ctime_ns)
            if len(data) > limit or identity(before) != identity(after):
                raise ExtensionError('local scan input changed while reading')
            return data
    finally:
        os.close(fd)


def profile_environment(home):
    """Presence checks never expose secret values or borrow a sibling profile's env."""
    from agent.secret_scope import load_env_file
    try:
        raw = _read_local(home, '.env')
    except FileNotFoundError:
        raw = b''
    # Reuse Hermes' canonical tokenizer against the already pinned read-only bytes.
    values = load_env_file(SimpleNamespace(read_bytes=lambda: raw))
    values['PATH'] = os.environ.get('PATH', os.defpath)
    return values


def validate_advisory(advisory, *, now=None):
    """Validate the existing timestamp/findings payload; never infer an empty finding list."""
    if not isinstance(advisory, dict) or set(advisory) != {'timestamp', 'findings'}:
        raise ExtensionError('invalid advisory schema')
    if not isinstance(advisory['timestamp'], str) or len(advisory['timestamp']) > 64:
        raise ExtensionError('invalid advisory timestamp')
    try:
        stamp = datetime.fromisoformat(advisory['timestamp'].replace('Z', '+00:00'))
    except ValueError:
        raise ExtensionError('invalid advisory timestamp') from None
    now = now or datetime.now(timezone.utc)
    if stamp.tzinfo is None or stamp > now:
        raise ExtensionError('invalid advisory timestamp')
    findings = advisory['findings']
    if not isinstance(findings, list) or len(findings) > 4096:
        raise ExtensionError('invalid advisory findings')
    for item in findings:
        if (not isinstance(item, dict) or set(item) - {'id', 'severity'}
                or not isinstance(item.get('id'), str)
                or not re.fullmatch(r'[A-Za-z0-9_.:/-]{1,128}', item['id'])
                or ('severity' in item and item['severity'] not in {'unknown', 'low', 'moderate', 'high', 'critical'})):
            raise ExtensionError('invalid advisory finding')
    if now - stamp > timedelta(days=MAX_AGE_DAYS):
        return 'stale'
    return 'valid'


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ExtensionError('duplicate advisory field')
        result[key] = value
    return result


def local_advisory(home, revision, inventory_digest, *, now=None):
    """Return sanitized availability plus a cache digest; errors contain no paths or content."""
    fingerprint = {'source': 'unconfigured'}
    try:
        try:
            raw_config = _read_local(home, 'config.yaml', 1024 * 1024)
        except FileNotFoundError:
            return None, 'unavailable', _hash(_json(fingerprint))
        from .mcp_projection import _validate_nodes
        if any(isinstance(token, (yaml.tokens.AnchorToken, yaml.tokens.AliasToken)) for token in yaml.scan(raw_config)):
            raise ExtensionError('ambiguous scan config')
        _validate_nodes(yaml.compose(raw_config, Loader=yaml.SafeLoader))
        config = yaml.safe_load(raw_config)
        if not isinstance(config, dict):
            raise ExtensionError('invalid config')
        guardian = config.get('guardian', {})
        settings = guardian.get('extension_scan', {}) if isinstance(guardian, dict) else None
        if not isinstance(settings, dict) or set(settings) - {'advisory_snapshot'}:
            raise ExtensionError('invalid scan config')
        relative = settings.get('advisory_snapshot')
        if relative is None:
            return None, 'unavailable', _hash(_json(fingerprint))
        path = _safe_path(relative)
        if path.parts[0] in {'skills', 'plugins', 'mcp', 'guardian-sync'} or path.name in {'config.yaml', '.env'}:
            raise ExtensionError('advisory must be separate from managed code and secrets')
        fingerprint = {'source': str(path)}
        raw = _read_local(home, str(path))
        fingerprint['content'] = _hash(raw)
        value = json.loads(raw, object_pairs_hook=_unique_object)
        if (not isinstance(value, dict) or set(value) != {'version', 'profile_id', 'revision', 'inventory_digest', 'advisory'}
                or type(value['version']) is not int or value['version'] != 1
                or value['profile_id'] != profile_id(home) or value['revision'] != revision
                or value['inventory_digest'] != inventory_digest):
            raise ExtensionError('advisory binding mismatch')
        status = validate_advisory(value['advisory'], now=now)
        fingerprint['status'] = status
        return value['advisory'] if status == 'valid' else None, status, _hash(_json(fingerprint))
    except (OSError, ValueError, TypeError, RecursionError, yaml.YAMLError):
        fingerprint['status'] = 'unavailable'
        return None, 'unavailable', _hash(_json(fingerprint))
