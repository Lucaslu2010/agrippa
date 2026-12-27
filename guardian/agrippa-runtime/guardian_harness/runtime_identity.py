"""Conservative executable-content compatibility, independent of the wire schema."""
from __future__ import annotations

from functools import lru_cache
import hashlib
import importlib.metadata
from pathlib import Path
import sqlite3
import sys

from .blocks import canonical

# Only executable runtime trees. Tests/docs/desktop source are not shipped by
# the macOS bundle and must not make that same runtime appear incompatible.
_TREES = ('agent', 'guardian_harness', 'agrippa_cli', 'tui_gateway', 'tools',
          'plugins', 'gateway', 'cron', 'acp_adapter')


def source_digest(root: Path) -> str:
    root = Path(root)
    files = list(root.glob('*.py'))
    for name in _TREES:
        files.extend((root / name).rglob('*.py'))
    digest = hashlib.sha256()
    for path in sorted(files, key=lambda p: p.relative_to(root).as_posix()):
        relative = path.relative_to(root)
        if any(part in {'__pycache__', 'tests', 'node_modules', '.venv', '.git'} for part in relative.parts):
            continue
        if path.is_symlink():
            raise ValueError('runtime source must not be symlinked')
        digest.update(canonical([relative.as_posix(), hashlib.sha256(path.read_bytes()).hexdigest()]))
    # Bundled skills contribute to the frozen prompt even when they are not
    # transmitted as custom account extensions.
    skills = root / 'skills'
    for path in sorted(skills.rglob('*')):
        if path.is_file() and not path.is_symlink() and '__pycache__' not in path.parts:
            digest.update(canonical([path.relative_to(root).as_posix(), hashlib.sha256(path.read_bytes()).hexdigest()]))
    return digest.hexdigest()


_COMPATIBLE_DESKTOP_SOURCES = (
    '10d9bc29cae0d599d0cd5130285c27917d811889b2c8dd978e258816791562bc',
    '9e87edbb4080ef0df052aeb8d35a6cfffdf5db4b254289261db198526e961352',
    'feff3a9c659c48284ae826726bbfdfd03fb61098ae634a56c247e1fe1582d8a9',
    '54cf0025178d956206fb070b7be7e61009275252035ba9af1c6dc4af4892a28a',
    'ed8f1c71ee54966641e30cf86910637037d0a4fd78ebc54454684c2a502dadb1',
)


def fingerprint_for_source(source: str) -> str:
    packages = sorted({(str(d.metadata.get('Name', '')).lower(), d.version)
                       for d in importlib.metadata.distributions()
                       if str(d.metadata.get('Name', '')).lower() != 'agrippa-runtime'})
    return hashlib.sha256(canonical({'source': source,
        'python': list(sys.version_info[:3]), 'sqlite': sqlite3.sqlite_version,
        'packages': packages})).hexdigest()


@lru_cache(maxsize=1)
def executable_source() -> str:
    return source_digest(Path(__file__).resolve().parent.parent)


@lru_cache(maxsize=1)
def runtime_fingerprint() -> str:
    return fingerprint_for_source(executable_source())


@lru_cache(maxsize=1)
def _previous_desktop_fingerprints() -> frozenset[str]:
    return frozenset(fingerprint_for_source(source) for source in _COMPATIBLE_DESKTOP_SOURCES)


def can_resume(saved: str | None, current: str) -> bool:
    """One-way compatibility with known desktop releases on an identical dependency stack."""
    return isinstance(saved, str) and bool(saved) and (saved == current or (
        current == runtime_fingerprint() and saved in _previous_desktop_fingerprints()))


def compatible_snapshot(body: dict, current: str, *, scoped: bool) -> bool:
    # The portable schema imports validated data into a new local session. The
    # same shipped code can run with different platform wheels on Mac and Linux.
    return can_resume(body.get('runtime_fingerprint'), current) or (
        scoped and body.get('runtime_source') == executable_source())
