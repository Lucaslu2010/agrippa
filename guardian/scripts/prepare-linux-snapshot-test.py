#!/usr/bin/env python3
"""Pack only Agrippa runtime code and the synthetic Linux acceptance fixtures."""
from pathlib import Path
import tarfile
import sys

root = Path(__file__).resolve().parent.parent
source = root / 'hermes-agent'


def inputs():
    yield root / 'native/macos/guardian-harness'
    yield from source.glob('*.py')
    yield source / 'pyproject.toml'
    for name in ('agent', 'guardian_harness', 'hermes_cli', 'tui_gateway', 'tools',
                 'plugins', 'providers', 'gateway', 'cron', 'acp_adapter', 'skills'):
        for file in (source / name).rglob('*'):
            if set(file.relative_to(source).parts) & {'.git', '.venv', '__pycache__', 'node_modules'}:
                continue
            if not file.is_file() or file.is_symlink():
                continue
            if name == 'skills' or file.suffix in {'.py', '.yaml', '.json', '.toml', '.md', '.jinja2', '.txt'}:
                yield file
    for name in ('scripts/run_tests.sh', 'scripts/run_tests_parallel.py',
                 'tests/conftest.py', 'tests/__init__.py', 'tests/agent/__init__.py',
                 'tests/agent/test_api_content_sidecar.py'):
        yield source / name
    yield from (source / 'tests/guardian_harness').glob('*.py')


if __name__ == '__main__':
    with tarfile.open(sys.argv[1], 'w:gz') as bundle:
        for file in sorted(set(inputs())):
            if file.name in ('.env', '.netrc', 'auth.json', 'credentials.json') or file.suffix in ('.key', '.pem', '.sqlite', '.db'):
                raise ValueError('Unexpected local state in fixture inputs')
            bundle.add(file, arcname=str(file.relative_to(root)), recursive=False)
