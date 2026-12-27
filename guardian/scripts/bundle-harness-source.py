#!/usr/bin/env python3
"""Copy the same runtime sources for every desktop without modifying the checkout.

Keep unknown files, Python helpers (including CLI/old host modules), and runtime
resources by default. This is not an import-graph minimizer or a new packager.
"""
from __future__ import annotations

import argparse
import hashlib
import os
from pathlib import Path
from fnmatch import fnmatchcase
import shutil
import tempfile


# Preserve the existing recursive checkout/dependency exclusions OUTSIDE skills.
# The immutable runtime digest hashes all skill files except __pycache__, so the
# skills subtree is retained after the universal privacy exclusions. Product/dev rules
# are ROOT-ANCHORED: plugins/web and nested skill resources are not frontends.
EXCLUDES = (
    '.git', 'node_modules', '.venv',
    '.DS_Store', '*.pyc', '*.pyo', '/.bytecode-fingerprint', '/.npmrc', '/.envrc',
    '*.log', '*.sqlite', '*.sqlite3', '*.db', 'auth.json',
    '/.agrippa', '/.guardian', '/.codex', '/.claude',
    '/agrippa_runtime.egg-info',
    '/tests', '/tests-js', '/website', '/apps',  # Existing product/dev boundary.
    '/web', '/ui-tui',  # Dashboard SPA and Ink frontend; NOT tui_gateway Python.
    '/evals',  # Offline probes/benchmarks, not execution modules.
    '/.github', '/contributors',  # CI and release-only attribution mappings.
    '/.pytest_cache', '/.pytest-cache', '/test_durations.json',  # Test-run artifacts.
)


def _paths(source: Path, destination: Path) -> tuple[Path, Path]:
    source, destination = source.resolve(), destination.resolve()
    if not source.is_dir():
        raise ValueError('source directory missing: ' + str(source))
    if source.is_relative_to(destination) or destination.is_relative_to(source):
        raise ValueError('source and destination must be disjoint')
    return source, destination


def copy_source(source: Path, destination: Path) -> None:
    # Builds already require fresh output; keep the same rule for the fixtureable
    # copy step. No --delete here, and never mutate an existing destination.
    if destination.exists() or destination.is_symlink():
        raise ValueError('source bundle destination already exists: ' + str(destination))
    source, destination = _paths(source, destination)
    always_exclude = ('__pycache__', '.env', '.env.*.local', '.env.local', '*.pem', '*.key', '*.p12')
    top_level = {item[1:] for item in EXCLUDES if item.startswith('/')}
    recursive = tuple(item for item in EXCLUDES if not item.startswith('/'))

    def ignore(directory, names):
        local = Path(directory).relative_to(source)
        rules = always_exclude if local.parts[:1] == ('skills',) else always_exclude + recursive
        return {name for name in names if (not local.parts and (name in top_level
                or hashlib.sha256(name.casefold().encode()).hexdigest() == 'd7be0814d5468c4097e0f1d0410242e8584328e50e563d3ecf4be0dbb8b98ecf'))
                or any(fnmatchcase(name, rule) for rule in rules)}

    shutil.copytree(source, destination, symlinks=True, ignore=ignore)


def _inventory(root: Path) -> dict:
    entries = {}
    for path in root.rglob('*'):
        relative = path.relative_to(root).as_posix()
        if path.is_symlink():
            entries[relative] = ('symlink', os.readlink(path))
        elif path.is_file():
            digest = hashlib.sha256()
            with path.open('rb') as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                    digest.update(chunk)
            entries[relative] = ('file', digest.hexdigest())
        elif path.is_dir():
            entries[relative] = ('directory',)
        else:
            raise ValueError('unsupported source entry: ' + relative)
    return entries


def check_source(source: Path, destination: Path) -> None:
    source, destination = _paths(source, destination)
    if not destination.is_dir():
        raise ValueError('bundled source directory missing: ' + str(destination))
    # The macOS openrsync dry-run can miss changed symlink targets. Project into
    # a TEMP directory using the actual copy instead, then compare paths, bytes,
    # and link targets. Ignore timestamps/ownership/permissions; never repair or
    # erase anything in the supplied checkout/bundle.
    with tempfile.TemporaryDirectory(prefix='agrippa-source-check-') as temporary:
        expected = Path(temporary) / 'source'
        copy_source(source, expected)
        wanted, actual = _inventory(expected), _inventory(destination)
    differences = sorted(name for name in wanted.keys() | actual.keys()
                         if wanted.get(name) != actual.get(name))
    if differences:
        raise ValueError('bundled source differs from packaging projection:\n' + '\n'.join(differences[:50]))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=('copy', 'check'))
    parser.add_argument('source', type=Path)
    parser.add_argument('destination', type=Path)
    args = parser.parse_args()
    try:
        {'copy': copy_source, 'check': check_source}[args.operation](args.source, args.destination)
    except (ValueError, OSError) as exc:
        parser.exit(1, str(exc) + '\n')


if __name__ == '__main__':
    main()
