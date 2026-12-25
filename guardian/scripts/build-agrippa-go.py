#!/usr/bin/env python3
"""Build Agrippa's Go server or native runtime installer with embedded assets."""

import argparse
import json
import os
from pathlib import Path
import plistlib
import re
import shlex
import shutil
import struct
import subprocess
import tempfile

from agrippa_go import build_client

ROOT = Path(__file__).resolve().parent.parent
SETUP = ROOT / 'agrippa-runtime/apps/bootstrap-installer'
RESOURCES = SETUP / 'src-tauri'
DESKTOP = ROOT / 'native/desktop'
TARGETS = {'central': 'agrippa-central-go', 'device': 'agrippa-device-go', 'setup': 'agrippa-setup-go'}
EMBED = '''package main

import (
    "embed"
    "io/fs"
)

//go:embed embedded
var embedded embed.FS

func init() { assets, _ = fs.Sub(embedded, "embedded") }
'''


def stage_website(out):
    shutil.copytree(ROOT / 'crates/agrippa-central/web', out)
    renderer = ROOT / 'native/desktop/GuardianUI'
    for name in ('math.js', 'vendor/katex.min.js', 'vendor/LICENSE.katex'):
        shutil.copyfile(renderer / name, out / Path(name).name)


def stage_setup(module, command, assets, goos, goarch, env):
    ui = assets / 'GuardianUI'
    shutil.copytree(DESKTOP / 'installer', assets)
    ui.mkdir()
    for name in ('styles.css', 'mark.png'):
        shutil.copyfile(DESKTOP / 'GuardianUI' / name, ui / name)
    if goos == 'windows':
        png = (ui / 'mark.png').read_bytes()
        width, height = struct.unpack_from('>II', png, 16)
        if not (1 <= width <= 256 and 1 <= height <= 256):
            raise ValueError('The Agrippa Windows icon must fit within 256 pixels')
        icon = command / 'agrippa.ico'
        icon.write_bytes(struct.pack('<HHHBBBBHHII', 0, 1, 1, width % 256, height % 256, 0, 0,
                                     1, 32, len(png), 22) + png)
        host_env = dict(env)
        for key in ('GOOS', 'GOARCH'):
            host_env.pop(key, None)
        subprocess.run(['go', 'tool', 'rsrc', '-arch', goarch, '-ico', str(icon),
                        '-manifest', str(RESOURCES / 'agrippa-setup.manifest'), '-o', str(command / 'setup.syso')],
                       cwd=module, env=host_env, check=True)


def resolve_pin():
    commit = os.environ.get('AGRIPPA_BUILD_PIN_COMMIT', '').strip()
    branch = os.environ.get('AGRIPPA_BUILD_PIN_BRANCH', '').strip()
    if commit:
        resolved = subprocess.run(['git', 'rev-parse', '--verify', '--end-of-options', commit + '^{commit}'],
                                  cwd=SETUP, capture_output=True, text=True)
        if resolved.returncode == 0:
            commit = resolved.stdout.strip()
        if not re.fullmatch(r'[a-fA-F0-9]{7,40}', commit):
            raise ValueError('AGRIPPA_BUILD_PIN_COMMIT must resolve to a Git commit')
    if not branch:
        resolved = subprocess.run(['git', 'symbolic-ref', '--quiet', '--short', 'HEAD'],
                                  cwd=SETUP, capture_output=True, text=True)
        if resolved.returncode == 0:
            branch = resolved.stdout.strip()
    if branch and not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9._/-]{0,255}', branch):
        raise ValueError('AGRIPPA_BUILD_PIN_BRANCH must be a branch name')
    return commit, branch


def assemble_macos_app(executable, app):
    contents = app / 'Contents'
    (contents / 'MacOS').mkdir(parents=True)
    (contents / 'Resources').mkdir()
    shutil.move(executable, contents / 'MacOS/Agrippa-Setup')
    shutil.copy2(ROOT / 'native/macos/roman-icon.icns', contents / 'Resources/roman-icon.icns')
    plist = dict(CFBundleExecutable='Agrippa-Setup', CFBundleIdentifier='dev.guardian.setup',
                 CFBundleName='Agrippa Setup', CFBundleDisplayName='Agrippa Setup', CFBundleIconFile='roman-icon.icns',
                 CFBundlePackageType='APPL', CFBundleShortVersionString=json.loads((DESKTOP / 'package.json').read_text())['version'],
                 NSHighResolutionCapable=True, LSMinimumSystemVersion='11.0')
    (contents / 'Info.plist').write_bytes(plistlib.dumps(plist))
    identity = os.environ.get('AGRIPPA_SIGNING_IDENTITY') or os.environ.get('GUARDIAN_SIGNING_IDENTITY')
    required = os.environ.get('AGRIPPA_REQUIRE_SIGNED', os.environ.get('GUARDIAN_REQUIRE_SIGNED'))
    if (not identity or identity == '-') and required == '1':
        raise ValueError('Signed release requires AGRIPPA_SIGNING_IDENTITY')
    command = ['codesign', '--force', '--timestamp=none', '--sign', identity or '-']
    if identity and identity != '-':
        command.extend(['--options', 'runtime', '--entitlements', str(RESOURCES / 'entitlements.plist')])
    subprocess.run([*command, str(app)], check=True)
    subprocess.run(['codesign', '--verify', '--deep', '--strict', str(app)], check=True)


def build(kind, output, target):
    output = output.resolve()
    if output.exists():
        raise FileExistsError(f'Build destination already exists: {output}')
    output.parent.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ, GOTOOLCHAIN='local')
    host = subprocess.check_output(['go', 'env', 'GOHOSTOS', 'GOHOSTARCH'], cwd=ROOT / 'go', env=env, text=True).splitlines()
    goos, goarch = target.split('/') if target else host
    env.update(GOOS=goos, GOARCH=goarch, CGO_ENABLED='0')
    if kind == 'setup' and goos != 'windows':
        if goos != host[0]:
            raise ValueError('Build the macOS or Linux installer on its target operating system')
        env['CGO_ENABLED'] = '1'
        if goos == 'darwin':
            env['CGO_LDFLAGS'] = env.get('CGO_LDFLAGS', '-O2 -g') + ' -framework UniformTypeIdentifiers'
    with tempfile.TemporaryDirectory(prefix='.agrippa-go-', dir=output.parent) as temp:
        workspace = Path(temp)
        if kind == 'device':
            version = json.loads((ROOT / 'native/desktop/package.json').read_text(encoding='utf-8'))['version']
            binary = workspace / 'agrippa-device'
            build_client(TARGETS[kind], binary, version, goos, goarch)
            shutil.move(binary, output)
            return
        module = workspace / 'go'
        module.mkdir()
        for name in ('go.mod', 'go.sum'):
            shutil.copy2(ROOT / 'go' / name, module / name)
        command = module / 'cmd' / TARGETS[kind]
        shutil.copytree(ROOT / 'go/cmd' / TARGETS[kind], command)
        shutil.copytree(ROOT / 'go/internal', module / 'internal')
        assets = command / 'embedded'
        binary = workspace / ('Agrippa-Setup.exe' if goos == 'windows' else TARGETS[kind])
        flags = ['-s', '-w']
        tags = []
        if kind == 'central':
            stage_website(assets)
        else:
            stage_setup(module, command, assets, goos, goarch, env)
            commit, branch = resolve_pin()
            flags.extend(['-X', f'main.buildCommit={commit}', '-X', f'main.buildBranch={branch}'])
            tags.extend(['-tags', 'production,agrippa_setup'])
            if goos == 'windows':
                flags.extend(['-H', 'windowsgui'])
        (command / 'assets.go').write_text(EMBED, encoding='utf-8')
        subprocess.run(['go', 'build', '-mod=readonly', '-trimpath', '-buildvcs=false', *tags,
                        '-ldflags=' + shlex.join(flags), '-o', str(binary), './cmd/' + TARGETS[kind]],
                       cwd=module, env=env, check=True)
        if kind == 'setup' and goos == 'darwin' and output.suffix == '.app':
            app = workspace / 'Agrippa.app'
            assemble_macos_app(binary, app)
            shutil.move(app, output)
        else:
            shutil.move(binary, output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('kind', choices=TARGETS)
    parser.add_argument('--out', required=True, type=Path)
    parser.add_argument('--target', choices=['darwin/arm64', 'darwin/amd64', 'linux/amd64', 'linux/arm64', 'windows/amd64', 'windows/arm64'])
    options = parser.parse_args()
    build(options.kind, options.out, options.target)
