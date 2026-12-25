#!/usr/bin/env python3
"""Run isolated conversation and takeover flows using a trusted local Agrippa release archive."""
import argparse
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent


def run(*args, cwd=ROOT, **options):
    subprocess.run(args, cwd=cwd, check=True, **options)


def verify(archive):
    archive = archive.resolve(strict=True)
    expected, name = archive.with_name(archive.name + '.sha256').read_text().strip().split('  ', 1)
    with archive.open('rb') as stream:
        if name != archive.name or hashlib.file_digest(stream, 'sha256').hexdigest() != expected:
            raise ValueError('The local release checksum or filename does not match')
    venv = Path(os.environ.get('AGRIPPA_BUILD_VENV', ROOT / '.venvs/agrippa-harness')).absolute()
    python = venv / 'bin/python'
    with tempfile.TemporaryDirectory(prefix='Agrippa recovery ') as sandbox:
        root = Path(sandbox)
        central = root / 'agrippa-central'
        run(sys.executable, '-B', ROOT / 'scripts/build-agrippa-go.py', 'central', '--out', central)
        app = root / 'Agrippa.app'
        home = root / 'test-home'
        home.mkdir(mode=0o700)
        run('ditto', '-x', '-k', archive, root)
        run('codesign', '--verify', '--deep', '--strict', app)
        run(sys.executable, '-I', ROOT / 'scripts/check-bundled-runtime.py', app, ROOT / 'agrippa-runtime', python)
        env = {'HOME':str(home), 'AGRIPPA_PYTHON':str(python), 'AGRIPPA_TEST_CENTRAL':str(central),
               'PATH':os.environ['PATH'], 'LANG':'C.UTF-8', 'TZ':'UTC'}
        run('scripts/run_tests.sh', '-j', '2', 'tests/guardian_harness/test_distributed_process.py',
            'tests/guardian_harness/test_conversation_process.py',
            '--', '--guardian-app=' + str(app), cwd=ROOT / 'agrippa-runtime', env=env)
        run('codesign', '--verify', '--deep', '--strict', app)
    print('PASS conversation, model routing, recovery and branch continuation with archived Mac runtime and helper')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=Path, help='Trusted local Mac ZIP next to its .sha256 file')
    verify(parser.parse_args().archive)
