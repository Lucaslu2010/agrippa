#!/usr/bin/env python3
"""Build downloadable Agrippa kits and an allowlisted website release directory."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import plistlib
import shutil
import struct
import subprocess
import tarfile
import tempfile
import zipfile

from desktop_bundle import HOST, VERSION, CLI_VERSION, prepare
from agrippa_go import TARGETS as GO_TARGETS, build_client, notices as go_notices

ROOT = Path(__file__).resolve().parent.parent
CLI_NAMES = {'macos': f'Agrippa-{CLI_VERSION}-macos-arm64-cli.zip',
             'windows': f'Agrippa-{CLI_VERSION}-windows-x64-cli.zip',
             'linux': f'Agrippa-{CLI_VERSION}-linux-x64-cli.tar.gz'}
NAMES = {'macos': f'Agrippa-{VERSION}-macos-arm64.zip',
         'windows': f'Agrippa-{VERSION}-windows-x64.zip',
         'linux': f'Agrippa-{VERSION}-linux-x64.tar.gz'}
INSTALLERS = {'windows': f'Agrippa-{VERSION}-windows-x64-setup.exe',
              'linux': f'Agrippa-{VERSION}-linux-x64-setup.sh'}


def digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def instructions(platform):
    launch = r'.\Agrippa.exe' if platform == 'windows' else './agrippa'
    system = 'macOS Apple silicon' if platform == 'macos' else f'{platform.title()} x64'
    return f"""Agrippa {CLI_VERSION}  ·  {system}

本机智能体
安装 Node.js 22 或更高版本和带 pip 的 Python 3.13。在项目目录运行 {launch}。
用 /setup 准备运行环境，用 /add-provider 添加服务商，用 /model 选择模型。
用 /login 登录后会自动恢复会话，用 /logout 退出账号。
输入 / 查看命令。智能体可以修改文件和执行命令，请先检查项目路径。

Local terminal agent
Install Node.js 22 or later and Python 3.13 with pip. Run {launch} in your project.
Open /setup to prepare the runtime, then /add-provider or /model.
Use /login for automatic sign-in, /logout to remove the saved session, and /settings for preferences.
Check the project path before sending. The agent can edit files and run commands.
Type / to browse commands, Ctrl+J for a new line, and /quit to exit.
The CLI keeps its own profile in ~/.agrippa-terminal. Use /workspace to change folders.

远程文字对话

1. 在 https://agrippa.wh1spered.com/#register 注册。已有账户可直接登录。
2. 在电脑上打开 Agrippa，选好模型并在「设置 → 连接」中登录。同账号默认可以访问对话，可在此关闭。
3. 保持电脑在线。打开解压目录里的终端，输入 {launch} chat --zh
4. 用同一账号登录，密码不会回显。如果有多台可用电脑，请选择一台。
5. 选择一条对话。直接回车刷新，输入 /older 看更早的消息，/list 回到列表，/quit 退出。

向桌面工作会话发消息时，会新建一条纯文字对话，带入最近最多 20 轮完整问答。
模型服务会收到这些文字。远程文字对话不能操作本机文件或批准命令。
只能使用本机信任的终端。聊天文字会显示在终端的滚动记录中。
也可直接使用 https://agrippa.wh1spered.com/#chat

Remote text companion

1. Create an account at https://agrippa.wh1spered.com/#register or use an existing account.
2. Choose a model on your computer. Sign in under Settings → Connection. You can turn off same-account chat access there.
3. Keep your computer online. Open a terminal in the extracted folder and run {launch} chat --en
4. Sign in with the same account. Your password is hidden. Choose a computer if several are available.
5. Select a conversation. Press Enter to refresh, /older for earlier messages, /list for the list, or /quit to exit.

Writing to a desktop work session starts a separate text chat with up to 20 recent complete turns.
Long messages may be excerpted. Your model provider receives the text. No tool, file or approval controls.
Use a trusted terminal. Messages remain visible in terminal scrollback.
You can also chat at https://agrippa.wh1spered.com/#chat
"""


def check_executable(data, platform):
    if platform == 'windows':
        pe = int.from_bytes(data[60:64], 'little')
        valid = data[:2] == b'MZ' and data[pe:pe + 6] == b'PE\0\0\x64\x86'
    elif platform == 'linux':
        valid = data[:6] == b'\x7fELF\x02\x01' and data[18:20] == b'\x3e\x00'
    else:
        valid = data[:8] == struct.pack('<II', 0xfeedfacf, 0x0100000c)
    if not valid:
        raise ValueError(f'Unexpected {platform} architecture')
    if os.fsencode(Path.home()) + b'/' in data:
        raise ValueError('Build paths detected. Use path trimming when compiling release binaries.')


def build_cli(workspace, platform, offline):
    goos, goarch = GO_TARGETS[platform]
    binary = workspace / ('chat-' + platform + ('.exe' if platform == 'windows' else ''))
    build_client('agrippa-chat', binary, CLI_VERSION, goos, goarch, offline)
    if platform == 'macos':
        identity = os.environ.get('AGRIPPA_SIGNING_IDENTITY') or os.environ.get('GUARDIAN_SIGNING_IDENTITY')
        required = os.environ.get('AGRIPPA_REQUIRE_SIGNED', os.environ.get('GUARDIAN_REQUIRE_SIGNED'))
        if required == '1' and (not identity or identity == '-'):
            raise ValueError('Signed release requires AGRIPPA_SIGNING_IDENTITY')
        if identity:
            subprocess.run(['codesign', '--force', '--timestamp=none', '--sign', identity, str(binary)], check=True)
            subprocess.run(['codesign', '--verify', '--strict', str(binary)], check=True)
    return binary.read_bytes(), go_notices(binary, 'Agrippa terminal client').encode('utf-8')


def kit(out, platform, data, license_text):
    executable = 'Agrippa.exe' if platform == 'windows' else 'agrippa'
    check_executable(data, platform)
    files = {executable: data, 'README.txt': instructions(platform).encode('utf-8-sig'),
             'ThirdPartyNotices.txt': license_text}
    files['Agrippa.url' if platform == 'windows' else 'Agrippa.html'] = (
        b'[InternetShortcut]\r\nURL=https://agrippa.wh1spered.com/#chat\r\n' if platform == 'windows' else
        b'<!doctype html><meta charset="utf-8"><title>Agrippa</title>'
        b'<a href="https://agrippa.wh1spered.com/#chat">Agrippa &middot; Web chat</a>')
    path = out / CLI_NAMES[platform]
    if platform != 'linux':
        with zipfile.ZipFile(path, 'x', compression=zipfile.ZIP_DEFLATED) as archive:
            for name, body in files.items():
                info = zipfile.ZipInfo('Agrippa-CLI/' + name)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = (0o100755 if name == executable else 0o100644) << 16
                archive.writestr(info, body)
    else:
        with path.open('xb') as raw, gzip.GzipFile(fileobj=raw, mode='wb', filename='', mtime=0) as stream:
            with tarfile.open(fileobj=stream, mode='w') as archive:
                for name, body in files.items():
                    info = tarfile.TarInfo('Agrippa-CLI/' + name)
                    info.size = len(body)
                    info.mode = 0o755 if name == executable else 0o644
                    archive.addfile(info, io.BytesIO(body))
    return path


def check_archive(path, platform, kind):
    if platform == 'linux':
        with tarfile.open(path, 'r:gz') as archive:
            names = {m.name for m in archive}
            expected = {'Agrippa-CLI/' + n for n in ('agrippa', 'README.txt', 'ThirdPartyNotices.txt', 'Agrippa.html')}
            if (names != expected or len(archive.getmembers()) != len(expected)
                    or not all(m.isfile() for m in archive)
                    or not archive.getmember('Agrippa-CLI/agrippa').mode & 0o111):
                raise ValueError('Invalid Linux archive')
            cli = archive.extractfile('Agrippa-CLI/agrippa').read()
            check_executable(cli, platform)
            return
    with zipfile.ZipFile(path) as archive:
        if archive.testzip() is not None:
            raise ValueError('Invalid ZIP checksum')
        names = set(archive.namelist())
        if len(names) != len(archive.infolist()):
            raise ValueError('Duplicate archive member')
        if kind == 'cli':
            program, link = ('Agrippa.exe', 'Agrippa.url') if platform == 'windows' else ('agrippa', 'Agrippa.html')
            expected = {'Agrippa-CLI/' + n for n in (program, 'README.txt', 'ThirdPartyNotices.txt', link)}
            if names != expected:
                raise ValueError(f'Unexpected {platform} CLI archive member')
            if platform == 'macos' and not archive.getinfo('Agrippa-CLI/agrippa').external_attr >> 16 & 0o111:
                raise ValueError('macOS CLI is not executable')
            cli = archive.read('Agrippa-CLI/' + program)
            check_executable(cli, platform)
            return
        root = 'Agrippa.app/Contents/'
        forbidden = {'.env', '.env.local', 'auth.json', 'direct_url.json', '.git', '.npmrc', '.DS_Store', '__pycache__'}
        for name in names:
            parts = Path(name).parts
            if not name.startswith('Agrippa.app/') or '..' in parts or forbidden.intersection(parts):
                raise ValueError(f'Unexpected macOS archive member {name}')
        info = plistlib.loads(archive.read(root + 'Info.plist'))
        if (info.get('CFBundleShortVersionString') != VERSION or info.get('CFBundleExecutable') != 'Agrippa'
                or info.get('CFBundleName') != 'Agrippa'):
            raise ValueError('macOS application name or version differs from this client release')
        helper = archive.read(root + 'MacOS/agrippa-device')
        check_executable(archive.read(root + 'MacOS/Agrippa'), 'macos')
        check_executable(helper, 'macos')
        for name in ('Resources/AgrippaRuntime/source/LICENSE', 'Resources/ThirdPartyNotices.txt',
                     'Resources/AgrippaRuntime/agrippa-harness', 'Resources/GuardianUI/app.js', 'Info.plist'):
            if root + name not in names:
                raise ValueError(f'Missing macOS resource {name}')


def desktop_archive(path, folder, platform):
    entries = sorted(folder.rglob('*'))
    if platform == 'windows':
        with zipfile.ZipFile(path, 'x', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
            for child in entries:
                if child.is_symlink():
                    raise ValueError('Windows archive must not contain symlinks')
                if child.is_file():
                    archive.write(child, 'Agrippa/' + child.relative_to(folder).as_posix())
    else:
        def metadata(info):
            info.uid = info.gid = 0
            info.uname = info.gname = ''
            info.mtime = 0
            return info
        with path.open('xb') as raw, gzip.GzipFile(fileobj=raw,mode='wb',filename='',mtime=0,compresslevel=6) as stream:
            with tarfile.open(fileobj=stream,mode='w') as archive:
                for child in entries:
                    archive.add(child,'Agrippa/' + child.relative_to(folder).as_posix(),recursive=False,filter=metadata)


def check_desktop(path, platform):
    windows = platform == 'windows'
    gui = 'Agrippa.exe' if windows else 'agrippa'
    cli = 'agrippa-cli.exe' if windows else 'agrippa-cli'
    runtime = 'resources/runtime/'
    ui = 'resources/app/'
    interpreter = runtime + ('python/python.exe' if windows else 'python/bin/python3.13')
    binaries = {gui,cli,interpreter}
    required = binaries | {'README.txt','ThirdPartyNotices.txt','LICENSE.electron.txt','LICENSES.chromium.html',
                           'resources/mark.png',ui+'package.json',ui+'GuardianUI.html',ui+'GuardianUI/app.js',
                           ui+'GuardianUI/bridge.js',ui+'node_modules/ws/index.js',runtime+'launch.py',
                           runtime+'source/LICENSE',runtime+'source/guardian_harness/runtime.py',
                           runtime+'packages/uvicorn/__init__.py'}
    required.update(ui+'host/'+name+'.cjs' for name in HOST)
    if windows:
        required.update({runtime+'packages/concurrent_log_handler/__init__.py',
                         runtime+'packages/win32/win32file.pyd'})
    forbidden = {'.env','.env.local','.npmrc','.DS_Store','.git','credentials.bin','direct_url.json',
                 'auth.json','__pycache__','desktop.json','default_app.asar'}
    seen = set()
    def member(name):
        p = PurePosixPath(name)
        if (not name.startswith('Agrippa/') or '..' in p.parts or '\\' in name or forbidden.intersection(p.parts) or
                name.startswith('Agrippa/resources/app/tests/') or name in seen):
            raise ValueError('Invalid desktop member: ' + name)
        seen.add(name)
        return name.removeprefix('Agrippa/')

    if windows:
        with zipfile.ZipFile(path) as archive:
            for item in archive.infolist():
                rel = member(item.filename)
                if (item.external_attr >> 16) & 0o170000 == 0o120000:
                    raise ValueError('Unexpected ZIP symlink')
                if rel in binaries:
                    check_executable(archive.read(item), platform)
            if archive.testzip() is not None:
                raise ValueError('Corrupt Windows archive')
            manifest = json.loads(archive.read('Agrippa/'+ui+'package.json'))
    else:
        manifest = {}
        with tarfile.open(path,'r|gz') as archive:
            for item in archive:
                rel = member(item.name)
                if item.issym():
                    target = PurePosixPath(item.linkname)
                    if target.is_absolute() or '..' in target.parts or not rel.startswith(runtime + 'python/'):
                        raise ValueError('Unexpected Linux symlink: ' + item.name)
                elif not (item.isfile() or item.isdir()):
                    raise ValueError('Unexpected tar member')
                if rel in binaries:
                    if not item.isfile() or not item.mode & 0o111:
                        raise ValueError('Missing executable bit')
                    check_executable(archive.extractfile(item).read(), platform)
                if rel == ui+'package.json':
                    manifest = json.load(archive.extractfile(item))
    missing = {'Agrippa/'+n for n in required} - seen
    if missing or manifest.get('version') != VERSION or manifest.get('main') != 'host/main.cjs':
        raise ValueError(f'Incomplete Agrippa package, missing {sorted(missing)} or incorrect version')


def assemble(args):
    out = args.out.resolve()
    if out.exists() and (not out.is_dir() or any(out.iterdir())):
        raise ValueError('Use an empty output directory')
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent, prefix='.agrippa-release-') as workspace:
        temp = Path(workspace)
        target = temp / 'public'
        target.mkdir(mode=0o755)
        packages = []
        for kind, names in (('desktop', NAMES),('cli',CLI_NAMES)):
            if args.kind and kind != args.kind:
                continue
            for platform, name in names.items():
                if args.platform and platform != args.platform:
                    continue
                path = target / name
                if args.archives or (platform == 'macos' and kind == 'desktop'):
                    src = args.archives / name if args.archives else args.mac
                    if not src:
                        raise ValueError('Supply --mac with the verified .app archive')
                    shutil.copyfile(src,path)
                elif kind == 'cli':
                    kit(target, platform, *build_cli(temp, platform, args.offline))
                else:
                    folder = ((args.bundles or temp) / platform / 'Agrippa').resolve()
                    if not args.bundles:
                        prepare(folder,platform,args.binary,args.triple,args.cache,args.offline)
                    desktop_archive(path,folder,platform)
                if kind == 'desktop' and platform != 'macos':
                    check_desktop(path, platform)
                else:
                    check_archive(path, platform, kind)
                installer = kind == 'desktop' and args.installers and platform in INSTALLERS
                if installer:
                    name = INSTALLERS[platform]
                    source = args.installers / name
                    with source.open('rb') as stream:
                        magic = b'MZ' if platform == 'windows' else b'#!/bin/sh\n'
                        if stream.read(len(magic)) != magic:
                            raise ValueError('Invalid desktop installer: ' + name)
                    path.unlink()
                    path = target / name
                    shutil.copyfile(source, path)
                sha = digest(path)
                packages.append(dict(platform=platform,kind=kind,version=CLI_VERSION if kind == "cli" else VERSION,
                                     format='installer' if installer else 'archive',
                                     file=name,sha256=sha,bytes=path.stat().st_size))
                (target / (name + '.sha256')).write_text(f'{sha}  {name}\n',encoding='ascii',newline='\n')
                print(platform,kind,name,path.stat().st_size,sha,flush=True)
        if not args.platform and not args.kind:
            document = dict(version=VERSION,channel='preview',packages=packages)
            (target / 'releases.json').write_text(json.dumps(document,indent=2)+'\n',newline='\n')
            (target / 'SHA256SUMS').write_text(''.join(f"{p['sha256']}  {p['file']}\n" for p in packages),newline='\n')
            for installer in ('install.sh', 'install.ps1'):
                shutil.copyfile(ROOT / 'scripts/installer-templates' / installer, target / installer)
        if out.exists():
            out.rmdir()
        target.rename(out)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--mac', type=Path, help='Verified Agrippa.app ZIP')
    parser.add_argument('--archives', type=Path, help='Assemble already-built CI archives')
    parser.add_argument('--installers', type=Path, help='Replace Linux and Windows desktop downloads with built installers')
    parser.add_argument('--bundles', type=Path, help='Use staged platform/Agrippa trees')
    parser.add_argument('--platform', choices=list(NAMES), help='Package a single platform')
    parser.add_argument('--kind', choices=['desktop','cli'], help='Build only this client type')
    parser.add_argument('--binary', type=Path, help='Single-platform desktop helper built on a native host')
    parser.add_argument('--triple', help='Native Cargo target for the notices')
    parser.add_argument('--cache',type=Path,default=ROOT/'build/downloads-cache')
    parser.add_argument('--offline',action='store_true')
    args = parser.parse_args()
    if not args.platform and (args.triple or args.binary):
        parser.error('--binary and --triple require --platform')
    if args.kind == 'cli' and (args.triple or args.binary):
        parser.error('--binary and --triple apply to desktop packaging')
    assemble(args)
