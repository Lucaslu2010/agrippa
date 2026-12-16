"""Merge the native app's nonsecret routing proposal without erasing extensions."""
from __future__ import annotations

import hashlib
from pathlib import Path
import re
from typing import NamedTuple

import yaml

from .blocks import atomic_private, read_private
from .mcp_projection import _read_config
from .desktop_preferences import anonymous_endpoint, disabled_toolsets, execution_reasoning

_OWNED = {'agrippa_capabilities', 'model', 'fallback_providers', 'toolsets', 'approvals', 'auxiliary'}
_FORBIDDEN = {'api_key', 'token', 'password', 'authorization', 'client_secret'}


class DesktopEndpoint(NamedTuple):
    home: Path
    base_url: str
    key_env: str
    api_mode: str
    anonymous: bool


# A desktop runtime is launched for one private home. Pin the nonsecret
# binding from the host before plugins, sessions or config overrides run.
_primary: DesktopEndpoint | None = None


def _endpoint(home: Path, model) -> DesktopEndpoint | None:
    if not isinstance(model, dict) or model.get('provider') != 'custom':
        return None
    key = str(model.get('key_env') or '')
    base = str(model.get('base_url') or '').strip().rstrip('/')
    if not base or not re.fullmatch(r'GUARDIAN_HARNESS_[A-Z0-9_]+_API_KEY', key):
        return None
    return DesktopEndpoint(home, base, key, str(model.get('api_mode') or ''), anonymous_endpoint(model))


def primary_endpoint(model) -> DesktopEndpoint | None:
    """Only the original desktop route can use the selected vault entry."""
    from agrippa_constants import get_agrippa_home

    if _primary is not None and _endpoint(get_agrippa_home(), model) == _primary:
        return _primary
    return None


def _nonsecret(value):
    if isinstance(value, dict):
        if any(str(key).lower() in _FORBIDDEN for key in value):
            raise ValueError('routing proposals must reference local credentials, not contain them')
        for item in value.values():
            _nonsecret(item)
    elif isinstance(value, list):
        for item in value:
            _nonsecret(item)


def install_routing(home: Path) -> bool:
    global _primary
    _primary = None
    home = Path(home)
    proposal = home / 'guardian-routing.yaml'
    if not proposal.exists():
        return False  # CLI/test homes retain their explicit configuration.
    raw = read_private(proposal, 128 * 1024)
    _, desired, _ = _read_config(proposal)
    if set(desired) - _OWNED or not isinstance(desired.get('auxiliary', {}), dict):
        raise ValueError('unsupported native routing proposal')
    auxiliary = desired.get('auxiliary', {})
    if set(auxiliary) - {'approval', 'title_generation'} or (
            'title_generation' in auxiliary and auxiliary['title_generation'] != {'enabled': False}):
        raise ValueError('native proposal can only configure approval or disable duplicate title generation')
    disabled_toolsets(desired.get('agrippa_capabilities', {}))
    execution_reasoning(desired.get('model'))
    _nonsecret(desired)
    digest = hashlib.sha256(raw).hexdigest().encode()
    applied = home / 'guardian-routing.applied'
    if applied.exists() and read_private(applied, 128) == digest:
        _primary = _endpoint(home, desired.get('model'))
        return False
    config = home / 'config.yaml'
    original, current, _ = _read_config(config)
    merged = dict(current)
    for key, value in desired.items():
        if key == 'auxiliary':
            existing = current.get('auxiliary', {})
            if not isinstance(existing, dict):
                raise ValueError('existing auxiliary configuration is invalid')
            merged[key] = {**existing, **value}
        else:
            merged[key] = value
    # This is a startup merge, before any agent or candidate MCP can be loaded.
    # The serialized values outside the native-owned projection remain identical.
    output = yaml.safe_dump(merged, allow_unicode=True, sort_keys=False).encode()
    if config.exists() and config.read_text(encoding='utf-8') != original:
        raise ValueError('configuration changed during startup merge')
    atomic_private(config, output)
    atomic_private(applied, digest)
    _primary = _endpoint(home, desired.get('model'))
    return True
