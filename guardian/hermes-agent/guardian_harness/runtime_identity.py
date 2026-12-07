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
_TREES = ('agent', 'guardian_harness', 'hermes_cli', 'tui_gateway', 'tools',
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


@lru_cache(maxsize=1)
def runtime_fingerprint() -> str:
    packages = sorted({(str(d.metadata.get('Name', '')).lower(), d.version)
                       for d in importlib.metadata.distributions()
                       if str(d.metadata.get('Name', '')).lower() != 'hermes-agent'})
    return hashlib.sha256(canonical({'source': source_digest(Path(__file__).resolve().parent.parent),
        'python': list(sys.version_info[:3]), 'sqlite': sqlite3.sqlite_version,
        'packages': packages})).hexdigest()
