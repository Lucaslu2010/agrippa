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
import tarfile
import tempfile
import zipfile

from agrippa_notices import notices
from desktop_bundle import HOST, TRIPLES, VERSION, prepare

ROOT = Path(__file__).resolve().parent.parent
CLI_NAMES = {'windows': f'Agrippa-{VERSION}-windows-x64-cli.zip',
             'linux': f'Agrippa-{VERSION}-linux-x64-cli.tar.gz'}
NAMES = {'macos': f'Agrippa-{VERSION}-macos-arm64.zip',
         'windows': f'Agrippa-{VERSION}-windows-x64.zip',
         'linux': f'Agrippa-{VERSION}-linux-x64.tar.gz'}


def digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def instructions(platform):
    launch = r'.\Agrippa.exe' if platform == 'windows' else './agrippa'
    return f"""Agrippa {VERSION}  ·  {platform.title()} x64

终端对话

1. 在 https://agrippa.wh1spered.com/#register 注册。已有账户可直接登录。
2. 在任一台电脑的 Agrippa 桌面端选好模型。在设置的连接页登录，开启配对并复制配对码。
3. 保持电脑在线。打开解压目录里的终端，输入 {launch} chat --zh
4. 按提示输入用户名、账户密码，选中电脑后粘贴配对码。密码和配对码不会回显。
5. 选择一条对话。直接回车刷新，输入 /older 看更早的消息，/list 回到列表，/quit 退出。

向桌面工作会话发消息时，会新建一条纯文字对话，带入最近最多 20 轮完整问答。
模型服务会收到这些文字。客户端无法执行命令、修改文件或批准操作。
只能使用本机信任的终端。聊天文字会显示在终端的滚动记录中。
也可直接使用 https://agrippa.wh1spered.com/#chat

Terminal chat

1. Create an account at https://agrippa.wh1spered.com/#register or use an existing account.
2. Choose a model on your computer. Sign in under Settings → Connection, enable pairing and copy the code.
3. Keep your computer online. Open a terminal in the extracted folder and run {launch} chat --en
4. Enter your username and password, select your computer, and paste the pairing code.
   Password and pairing inputs are hidden.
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
        raise ValueError('Build paths detected. Build with --remap-path-prefix.')


def kit(out, platform, source, triple=None):
    executable = 'Agrippa.exe' if platform == 'windows' else 'agrippa'
    data = source.read_bytes()
    check_executable(data, platform)
    files = {executable: data, 'README.txt': instructions(platform).encode('utf-8-sig'),
             'ThirdPartyNotices.txt': notices(triple or TRIPLES[platform]).encode('utf-8')}
    files['Agrippa.url' if platform == 'windows' else 'Agrippa.html'] = (
        b'[InternetShortcut]\r\nURL=https://agrippa.wh1spered.com/#chat\r\n' if platform == 'windows' else
        b'<!doctype html><meta charset="utf-8"><title>Agrippa</title>'
        b'<a href="https://agrippa.wh1spered.com/#chat">Agrippa &middot; Web chat</a>')
    path = out / CLI_NAMES[platform]
    if platform == 'windows':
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


def check_archive(path, platform):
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
            return hashlib.sha256(cli).digest()
    with zipfile.ZipFile(path) as archive:
        if archive.testzip() is not None:
            raise ValueError('Invalid ZIP checksum')
        names = set(archive.namelist())
        if len(names) != len(archive.infolist()):
            raise ValueError('Duplicate archive member')
        if platform == 'windows':
            expected = {'Agrippa-CLI/' + n for n in ('Agrippa.exe', 'README.txt', 'ThirdPartyNotices.txt', 'Agrippa.url')}
            if names != expected:
                raise ValueError('Unexpected Windows archive member')
            cli = archive.read('Agrippa-CLI/Agrippa.exe')
            check_executable(cli, platform)
            return hashlib.sha256(cli).digest()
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
        for name in ('MacOS/Agrippa', 'MacOS/agrippa-device'):
            check_executable(archive.read(root + name), 'macos')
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
    cli_hash = None

    def inspect_binary(rel, data):
        nonlocal cli_hash
        check_executable(data, platform)
        if rel == cli:
            cli_hash = hashlib.sha256(data).digest()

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
                    inspect_binary(rel, archive.read(item))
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
                    inspect_binary(rel, archive.extractfile(item).read())
                if rel == ui+'package.json':
                    manifest = json.load(archive.extractfile(item))
    missing = {'Agrippa/'+n for n in required} - seen
    if missing or manifest.get('version') != VERSION or manifest.get('main') != 'host/main.cjs':
        raise ValueError(f'Incomplete Agrippa package, missing {sorted(missing)} or incorrect version')
    return cli_hash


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
        bundled_helpers = {}
        for kind, names in (('desktop', NAMES),('cli',CLI_NAMES)):
            if args.kind and kind != args.kind:
                continue
            for platform, name in names.items():
                if args.platform and platform != args.platform:
                    continue
                path = target / name
                if args.archives or platform == 'macos':
                    src = args.archives / name if args.archives else args.mac
                    if not src:
                        raise ValueError('Supply --mac with the verified .app archive')
                    shutil.copyfile(src,path)
                elif kind == 'cli':
                    filename = 'agrippa-device.exe' if platform == 'windows' else 'agrippa-device'
                    src = args.binary or ROOT / 'target' / TRIPLES[platform] / 'release' / filename
                    kit(target,platform,src,args.triple)
                else:
                    folder = ((args.bundles or temp) / platform / 'Agrippa').resolve()
                    if not args.bundles:
                        prepare(folder,platform,args.binary,args.triple,args.cache,args.offline)
                    desktop_archive(path,folder,platform)
                if kind == 'desktop' and platform != 'macos':
                    bundled_helpers[platform] = check_desktop(path, platform)
                else:
                    helper = check_archive(path, platform)
                    if platform in bundled_helpers and helper != bundled_helpers[platform]:
                        raise ValueError(f'{platform} desktop and standalone CLI contain different executables')
                sha = digest(path)
                packages.append(dict(platform=platform,kind=kind,file=name,sha256=sha,bytes=path.stat().st_size))
                (target / (name + '.sha256')).write_text(f'{sha}  {name}\n',encoding='ascii',newline='\n')
                print(platform,kind,name,path.stat().st_size,sha,flush=True)
        if not args.platform and not args.kind:
            document = dict(version=VERSION,channel='preview',packages=packages)
            (target / 'releases.json').write_text(json.dumps(document,indent=2)+'\n',newline='\n')
            (target / 'SHA256SUMS').write_text(''.join(f"{p['sha256']}  {p['file']}\n" for p in packages),newline='\n')
        if out.exists():
            out.rmdir()
        target.rename(out)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--mac', type=Path, help='Verified Agrippa.app ZIP')
    parser.add_argument('--archives', type=Path, help='Assemble already-built CI archives')
    parser.add_argument('--bundles', type=Path, help='Use staged platform/Agrippa trees')
    parser.add_argument('--platform', choices=list(NAMES), help='Package a single platform')
    parser.add_argument('--kind', choices=['desktop','cli'], help='Build only this client type')
    parser.add_argument('--binary', type=Path, help='Single-platform client built on a native host')
    parser.add_argument('--triple', help='Native Cargo target for the notices')
    parser.add_argument('--cache',type=Path,default=ROOT/'build/downloads-cache')
    parser.add_argument('--offline',action='store_true')
    args = parser.parse_args()
    if not args.platform and (args.triple or args.binary):
        parser.error('--binary and --triple require --platform')
    if args.platform == 'macos' and args.kind == 'cli':
        parser.error('Use the CLI included with Agrippa.app')
    assemble(args)
