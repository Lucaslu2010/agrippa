"""Build and inventory the Go client binaries."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent.parent
MODULE = ROOT / 'go'
TARGETS = {'macos': ('darwin', 'arm64'), 'windows': ('windows', 'amd64'), 'linux': ('linux', 'amd64')}
GO_BUILD_INFO = b'\xff Go buildinf:'


def go(*args, env=None):
    return subprocess.check_output(['go', *args], cwd=MODULE, env=env, text=True)


def build_client(package, binary, version, goos, goarch, offline=False):
    env = dict(os.environ, GOOS=goos, GOARCH=goarch, CGO_ENABLED='0', GOTOOLCHAIN='local')
    if offline:
        env['GOPROXY'] = 'off'
    with tempfile.TemporaryDirectory() as work:
        module = MODULE
        if package in ('agrippa-chat', 'agrippa-device-go'):
            from terminal_bundle import stage
            module = stage(Path(work), goos, package == 'agrippa-chat')
            package = 'agrippa-device-go'  # Connected mode also needs the bridge.
        subprocess.run(['go', 'build', '-mod=readonly', '-trimpath', '-buildvcs=false',
                        f'-ldflags=-s -w -X main.version={version}', '-o', str(binary.resolve()),
                        './cmd/' + package], cwd=module, env=env, check=True)


def has_build_info(binary):
    return GO_BUILD_INFO in binary.read_bytes()


def notices(binary, name):
    toolchain = json.loads(go('env', '-json', 'GOROOT', 'GOVERSION', 'GOMODCACHE'))
    goroot = Path(toolchain['GOROOT'])
    license_path = goroot / 'LICENSE'
    if not license_path.is_file():
        # Homebrew installs the Go license beside libexec.
        license_path = goroot.parent / 'LICENSE'
    summary = [name, '', toolchain['GOVERSION'], license_path.read_text(encoding='utf-8')]
    for line in go('version', '-m', str(binary)).splitlines():
        fields = line.split()
        if fields and fields[0] == 'dep':
            _, module, version, *_ = fields
            if (not re.fullmatch(r'[A-Za-z0-9_.~/-]+', module) or any(p in ('', '.', '..') for p in module.split('/'))
                    or not re.fullmatch(r'v[0-9][A-Za-z0-9.+-]*', version)):
                raise ValueError('Invalid module path in Go binary metadata')
            # Module cache directories are already unpacked by the build. Use
            # the binary's locked version without fetching proxy metadata.
            cache_path = re.sub(r'[A-Z]', lambda match: '!' + match[0].lower(), module + '@' + version)
            module_dir = Path(toolchain['GOMODCACHE']) / cache_path
            files = sorted(path for path in module_dir.iterdir()
                           if path.is_file() and path.name.upper().startswith(('LICENSE', 'LICENCE', 'COPYING', 'NOTICE')))
            files.extend(sorted(path for path in (module_dir / 'LICENSES').glob('*') if path.is_file()))
            if not files:
                raise ValueError(f'Missing license for {module} {version}')
            summary.append(f'{module} {version}')
            summary.extend(path.read_text(encoding='utf-8') for path in files)
    if 'agrippa-device-go' in go('version', '-m', str(binary)):
        summary.extend(['ws', (ROOT / 'native/desktop/node_modules/ws/LICENSE').read_text(encoding='utf-8')])
    return '\n'.join(summary)


if __name__ == '__main__':
    binary, output = map(Path, sys.argv[1:])
    summary = notices(binary, 'Agrippa device client')
    with output.open('x', encoding='utf-8') as stream:
        stream.write(summary)
