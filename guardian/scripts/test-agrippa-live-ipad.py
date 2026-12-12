#!/usr/bin/env python3
"""Provide an ephemeral synthetic fixture to a single unit-test target via stdin."""
import json
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile

data = json.load(sys.stdin)
if not re.fullmatch(r'agrippa_qa_[0-9a-f]{16}', data['username']):
    raise SystemExit('Expected ephemeral Agrippa fixture')
device, product, result = sys.argv[1:]
base = Path(product)
original = max(base.glob('Agrippa_iphoneos*-arm64.xctestrun'), key=lambda p: p.stat().st_mtime)
spec = plistlib.loads(original.read_bytes())
target = spec['AgrippaTests']
target.setdefault('EnvironmentVariables', {})['AGRIPPA_SYNTHETIC_PORTAL'] = json.dumps(data)
# Xcode resolves __TESTROOT__ relative to this file, which must be private.
with tempfile.NamedTemporaryFile('wb', dir=base, suffix='.xctestrun') as file:
    plistlib.dump(spec, file)
    file.flush()
    completed = subprocess.run([
        'xcodebuild', 'test-without-building', '-xctestrun', file.name, '-quiet',
        '-parallel-testing-enabled', 'NO', '-destination', 'platform=iOS,id=' + device,
        '-resultBundlePath', result, '-only-testing:AgrippaTests/PortalTests/testDeployedPortal'
    ], capture_output=True, text=True, timeout=340)
    if completed.returncode:
        # Do not copy test runner configuration or credentials into logs.
        for line in (completed.stderr + completed.stdout).splitlines():
            if ('error:' in line or 'failed' in line) and not any(value in line for value in data.values()):
                print(line[:200], file=sys.stderr)
        raise SystemExit('iPad integration failed')
report = json.loads(subprocess.check_output([
    'xcrun', 'xcresulttool', 'get', 'test-results', 'summary', '--path', result
]))
if report.get('passedTests') != 1 or report.get('failedTests') or report.get('skippedTests'):
    raise RuntimeError('Expected exactly one completed iPad network test')
print('PASS real iPad HTTPS account, device, read, continue, new reply, sign-out')
