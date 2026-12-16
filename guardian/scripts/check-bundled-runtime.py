#!/usr/bin/env python3
"""Verify a built Agrippa runtime with isolated state and no inherited credentials."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def check(app: Path, source: Path, development_python: Path):
    app = app.resolve()
    harness = app / 'Contents/Resources/AgrippaRuntime'
    # Fingerprints cover executable trees/skills, not every support resource.
    # Check the actual rsync projection too: missing docs/catalogs/scripts and
    # accidentally reintroduced frontends must not pass fingerprint parity.
    subprocess.run([sys.executable, '-I', str(Path(__file__).with_name('bundle-harness-source.py')),
                    'check', str(source), str(harness / 'source')], check=True, timeout=120)
    runtime = harness / 'python-runtime'
    executable = runtime / 'bin/python3'
    assert executable.is_file(), 'embedded interpreter missing'
    assert (harness / 'venv/bin/python').resolve().is_relative_to(runtime), 'external venv interpreter'
    assert (harness / 'python-site-packages/certifi/cacert.pem').is_file(), 'bundled CA store missing'
    with tempfile.TemporaryDirectory(prefix='guardian-bundle-check-') as temporary:
        profile = Path(temporary) / 'profile'
        profile.mkdir(mode=0o700)
        (profile / 'config.yaml').write_text(json.dumps({'model': {'default': 'synthetic-model',
            'provider': 'custom', 'base_url': 'http://127.0.0.1:9/v1'}, 'approvals': {'mode': 'manual'}}))
        env = {'HOME': temporary, 'PYTHONDONTWRITEBYTECODE': '1', 'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8',
               'GUARDIAN_HARNESS_HOME': str(profile)}
        help_result = subprocess.run([str(harness / 'agrippa-harness'), '--help'],
                                     cwd=temporary, env=env, capture_output=True, text=True, timeout=90)
        assert help_result.returncode == 0, help_result.stderr[-2000:]
        assert 'Agrippa' in help_result.stdout or 'usage:' in help_result.stdout.lower(), 'launcher help missing'
        script = ('import json,sys,ssl,sqlite3,ctypes,zlib,cryptography,openai,anthropic,websockets; '
                  'from guardian_harness.runtime_identity import runtime_fingerprint; '
                  'print(json.dumps({"prefix":sys.prefix,"python":sys.executable,'
                  '"ca_count":len(ssl.create_default_context().get_ca_certs()),'
                  '"fingerprint":runtime_fingerprint(),"sqlite":sqlite3.sqlite_version}))')
        embedded_env = env | {'PYTHONHOME': str(runtime), 'PYTHONNOUSERSITE': '1',
                              'PYTHONPATH': str(harness / 'source') + os.pathsep + str(harness / 'python-site-packages'),
                              'SSL_CERT_FILE': str(harness / 'python-site-packages/certifi/cacert.pem')}
        result = subprocess.run([str(executable), '-c', script], cwd=temporary, env=embedded_env,
                                capture_output=True, text=True, timeout=90)
        assert result.returncode == 0, result.stderr[-2000:]
        details = json.loads(result.stdout)
        assert Path(details['prefix']).resolve() == runtime.resolve(), 'host Python prefix used'
        assert Path(details['python']).resolve().is_relative_to(runtime), 'host Python executable used'
        assert details['ca_count'] > 0, 'empty TLS trust store'
        expected = subprocess.run([str(development_python.absolute()), '-c',
                                   'import sys;sys.path.insert(0,sys.argv[1]);'
                                   'from guardian_harness.runtime_identity import runtime_fingerprint;print(runtime_fingerprint())',
                                   str(source.resolve())], cwd=temporary, env=env,
                                  capture_output=True, text=True, timeout=90)
        assert expected.returncode == 0, expected.stderr[-2000:]
        assert details['fingerprint'] == expected.stdout.strip(), 'bundled executable runtime differs from source'
        print('Isolated launcher, embedded imports, TLS CA and executable fingerprint parity passed')
        print('SQLite version:', details['sqlite'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('app', type=Path)
    parser.add_argument('source', type=Path)
    parser.add_argument('development_python', type=Path)
    args = parser.parse_args()
    check(args.app, args.source, args.development_python)
