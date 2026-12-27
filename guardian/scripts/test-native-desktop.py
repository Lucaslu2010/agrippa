#!/usr/bin/env python3
"""Exercise both trusted local client archives on their target OS with a loopback model."""
from __future__ import annotations

import argparse
import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import zipfile

from desktop_bundle import VERSION, CLI_VERSION

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / 'native/desktop'


def unpack(file: Path, work: Path):
    with file.open('rb') as stream:
        actual = hashlib.file_digest(stream, 'sha256').hexdigest()
    checksum = file.with_name(file.name + '.sha256').read_text(encoding='ascii').split()
    if checksum != [actual, file.name]:
        raise ValueError('Checksum mismatch for ' + file.name)
    if file.suffix == '.zip':
        with zipfile.ZipFile(file) as archive:
            archive.extractall(work)
    else:
        with tarfile.open(file, 'r:gz') as archive:
            archive.extractall(work, filter='data')
    print('PASS', file.name, actual, flush=True)


def electron_sdk(work: Path, cache: Path, windows: bool):
    # The SDK loads test code. The archive contains no test entry points.
    from desktop_runtime import artifact
    target = 'win32-x64' if windows else 'linux-x64'
    sdk = work / 'sdk'
    with zipfile.ZipFile(artifact(cache, 'electron-', target, offline=True)) as archive:
        for info in archive.infolist():
            path = Path(archive.extract(info, sdk))
            if not windows and not info.is_dir() and info.external_attr >> 16 & 0o111:
                path.chmod(0o755)
    return sdk / ('electron.exe' if windows else 'electron')


def check(args, work):
    windows = sys.platform == 'win32'
    macos = sys.platform == 'darwin'
    system = 'windows' if windows else 'macos' if macos else 'linux'
    suffix = '.zip' if windows or macos else '.tar.gz'
    arch = 'arm64' if macos else 'x64'
    if macos and not args.cli_only:
        raise ValueError('Use check-agrippa-recovery.py for the macOS desktop archive')
    for kind in (('-cli',) if args.cli_only else ('', '-cli')):
        unpack(args.archives / f'Agrippa-{CLI_VERSION if kind else VERSION}-{system}-{arch}{kind}{suffix}', work)
    app = work / 'Agrippa'
    resources = app / 'resources'
    runtime = resources / 'runtime'
    desktop = app / ('Agrippa.exe' if windows else 'agrippa')
    helper = app / ('agrippa-cli.exe' if windows else 'agrippa-cli')
    python = runtime / 'python' / ('python.exe' if windows else 'bin/python3.13')
    env = os.environ.copy()
    env.pop('ELECTRON_RUN_AS_NODE', None)
    env.pop('NODE_OPTIONS', None)
    # Keep temporary app profiles, synthetic desktop state and test images separate.
    tmp = work / 'tmp'
    tmp.mkdir()
    env.update(TMP=str(tmp), TEMP=str(tmp), TMPDIR=str(tmp))
    standalone = work / 'Agrippa-CLI' / desktop.name
    if macos:
        with zipfile.ZipFile(args.archives / f'Agrippa-{CLI_VERSION}-{system}-{arch}-cli{suffix}') as archive:
            mode = archive.getinfo('Agrippa-CLI/agrippa').external_attr >> 16 & 0o777
        if not mode & 0o111:
            raise ValueError('macOS CLI is not executable')
        standalone.chmod(mode)
    for cli in ((standalone,) if args.cli_only else (helper, standalone)):
        for flags, expected in [(['agent','--help'], '/settings'), (['--version'], 'Agrippa ' + (CLI_VERSION if cli == standalone else VERSION)), (['chat', '--help'], 'Agrippa chat')]:
            reply = subprocess.run([cli, *flags], env=env, timeout=20, check=True, capture_output=True)
            if expected.encode() not in reply.stdout + reply.stderr:
                raise ValueError(f'Unexpected {flags} from {cli.name}')
        print('PASS version and chat help for', cli.name, flush=True)
    if args.cli_only:
        print('PASS standalone CLI archive on', system, flush=True)
        return
    subprocess.run([python, '-I', '-S', '-B', '-u', '-X', 'utf8', ROOT / 'scripts/test-desktop-runtime.py',
                    runtime], check=True, timeout=240, env=env)
    subprocess.run([sys.executable, '-B', ROOT / 'scripts/test-terminal-agent.py', standalone,
                    '--runtime', runtime], check=True, timeout=540, env=env)
    paths = [resources / 'app', python, runtime / 'launch.py', helper]
    tests = DESKTOP / 'tests'
    node = dict(env, ELECTRON_RUN_AS_NODE='1')
    subprocess.run([desktop, tests / 'runtime-integration.cjs', *paths], env=node, check=True, timeout=1080)
    if args.central:
        transfer = dict(node, AGRIPPA_TEST_MODEL_PYTHON=str(python), AGRIPPA_TEST_MODEL_LAUNCH=str(runtime / 'launch.py'),
                        AGRIPPA_TEST_MODEL_DEVICE=str(helper), AGRIPPA_TEST_MODEL_HOST=str(resources / 'app/host'),
                        AGRIPPA_TEST_MODEL_CENTRAL=str(args.central.resolve()))
        subprocess.run([desktop, ROOT / 'scripts/test-agrippa-model-sync.cjs'], env=transfer, check=True, timeout=420)
        for options in ([], ['--automatic']):
            subprocess.run([desktop, tests / 'snapshot-integration.cjs', *paths, args.central.resolve(), *options],
                           env=node, check=True, timeout=1080)
        if not windows:
            # Exercise the actual standalone binary with a controlling terminal.
            for language in ('--en', '--zh'):
                subprocess.run([desktop, ROOT / 'scripts/test-agrippa-mobile.cjs', '--terminal',
                                standalone, args.central.resolve(), '--desktop', helper, language],
                               cwd=ROOT, env=node, check=True, timeout=180)
    sdk = args.electron or electron_sdk(work, args.cache, windows)
    subprocess.run([sdk, tests / 'window-integration.cjs', *paths, args.results.resolve(), resources / 'mark.png'],
                   env=env, check=True, timeout=480)
    print('PASS native desktop and terminal integration on', system, flush=True)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--archives', type=Path, required=True)
    scope = parser.add_mutually_exclusive_group()
    scope.add_argument('--cli-only', action='store_true', help='Check just the terminal archive without a GUI or SDK')
    scope.add_argument('--central', type=Path, help='Also test two machines against this local account server')
    parser.add_argument('--electron', type=Path, help='An already extracted SDK matching the packaged Electron')
    parser.add_argument('--cache', type=Path, default=ROOT / 'build/downloads-cache')
    parser.add_argument('--results', type=Path, default=ROOT / 'build/desktop-qa')
    options = parser.parse_args()
    if sys.platform not in ('win32', 'linux') and not (sys.platform == 'darwin' and options.cli_only):
        parser.error('Run the desktop check on Windows or Linux x64, or the CLI-only check on Apple silicon')
    with tempfile.TemporaryDirectory(prefix='Agrippa QA ') as temp:
        check(options, Path(temp).resolve())
