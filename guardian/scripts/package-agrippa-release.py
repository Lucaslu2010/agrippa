#!/usr/bin/env python3
"""Build downloadable Agrippa kits and an allowlisted website release directory."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import plistlib
import shutil
import struct
import tarfile
import tempfile
import tomllib
import zipfile

from agrippa_notices import notices

ROOT = Path(__file__).resolve().parent.parent
VERSION = tomllib.loads((ROOT / 'crates/agrippa-device/Cargo.toml').read_text())['package']['version']
TRIPLES = {'windows': 'x86_64-pc-windows-gnu', 'linux': 'x86_64-unknown-linux-musl'}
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
2. 在 Mac 版 Agrippa 选好模型。在设置的连接页登录，开启配对并复制配对码。
3. 保持 Mac 在线。打开解压目录里的终端，输入 {launch} chat --zh
4. 按提示输入用户名、账户密码，选中 Mac 后粘贴配对码。密码和配对码不会回显。
5. 选择一条对话。直接回车刷新，输入 /older 看更早的消息，/list 回到列表，/quit 退出。

向桌面工作会话发消息时，会新建一条纯文字对话，带入最近最多 20 轮完整问答。
模型服务会收到这些文字。客户端无法执行命令、修改文件或批准操作。
只能使用本机信任的终端。聊天文字会显示在终端的滚动记录中。
也可直接使用 https://agrippa.wh1spered.com/#chat

Terminal chat

1. Create an account at https://agrippa.wh1spered.com/#register or use an existing account.
2. Choose a model on your Mac. Sign in under Settings → Connection, enable pairing and copy the code.
3. Keep your Mac online. Open a terminal in the extracted folder and run {launch} chat --en
4. Enter your username and password, select your Mac, and paste the pairing code.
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
    path = out / NAMES[platform]
    if platform == 'windows':
        with zipfile.ZipFile(path, 'x', compression=zipfile.ZIP_DEFLATED) as archive:
            for name, body in files.items():
                info = zipfile.ZipInfo('Agrippa/' + name)
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = (0o100755 if name == executable else 0o100644) << 16
                archive.writestr(info, body)
    else:
        with path.open('xb') as raw, gzip.GzipFile(fileobj=raw, mode='wb', filename='', mtime=0) as stream:
            with tarfile.open(fileobj=stream, mode='w') as archive:
                for name, body in files.items():
                    info = tarfile.TarInfo('Agrippa/' + name)
                    info.size = len(body)
                    info.mode = 0o755 if name == executable else 0o644
                    archive.addfile(info, io.BytesIO(body))
    return path


def check_archive(path, platform):
    if platform == 'linux':
        with tarfile.open(path, 'r:gz') as archive:
            names = {m.name for m in archive}
            expected = {'Agrippa/' + n for n in ('agrippa', 'README.txt', 'ThirdPartyNotices.txt', 'Agrippa.html')}
            if (names != expected or len(archive.getmembers()) != len(expected)
                    or not all(m.isfile() for m in archive)
                    or not archive.getmember('Agrippa/agrippa').mode & 0o111):
                raise ValueError('Invalid Linux archive')
            check_executable(archive.extractfile('Agrippa/agrippa').read(), platform)
        return
    with zipfile.ZipFile(path) as archive:
        if archive.testzip() is not None:
            raise ValueError('Invalid ZIP checksum')
        names = set(archive.namelist())
        if len(names) != len(archive.infolist()):
            raise ValueError('Duplicate archive member')
        if platform == 'windows':
            expected = {'Agrippa/' + n for n in ('Agrippa.exe', 'README.txt', 'ThirdPartyNotices.txt', 'Agrippa.url')}
            if names != expected:
                raise ValueError('Unexpected Windows archive member')
            check_executable(archive.read('Agrippa/Agrippa.exe'), platform)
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
        for name in ('MacOS/Agrippa', 'MacOS/agrippa-device'):
            check_executable(archive.read(root + name), 'macos')
        for name in ('Resources/AgrippaRuntime/source/LICENSE', 'Resources/ThirdPartyNotices.txt',
                     'Resources/AgrippaRuntime/agrippa-harness', 'Resources/GuardianUI/app.js', 'Info.plist'):
            if root + name not in names:
                raise ValueError(f'Missing macOS resource {name}')


def assemble(args):
    out = args.out.resolve()
    if out.exists() and (not out.is_dir() or any(out.iterdir())):
        raise ValueError('Use an empty output directory')
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent, prefix='.agrippa-release-') as workspace:
        temp = Path(workspace)
        target = temp / 'public'
        target.mkdir(mode=0o755)
        selection = [args.platform] if args.platform else list(NAMES)
        packages = []
        for platform in selection:
            path = target / NAMES[platform]
            if args.archives or platform == 'macos':
                src = args.archives / path.name if args.archives else args.mac
                if not src:
                    raise ValueError('Supply --mac with the verified .app archive')
                shutil.copyfile(src, path)
            else:
                filename = 'agrippa-device.exe' if platform == 'windows' else 'agrippa-device'
                src = args.binary or ROOT / 'target' / TRIPLES[platform] / 'release' / filename
                kit(target, platform, src, args.triple)
            check_archive(path, platform)
            sha = digest(path)
            packages.append(dict(platform=platform, file=path.name, sha256=sha, bytes=path.stat().st_size))
            (target / (path.name + '.sha256')).write_text(f'{sha}  {path.name}\n')
            print(platform, path.name, path.stat().st_size, sha)
        if not args.platform:
            document = dict(version=VERSION, channel='preview', packages=packages)
            (target / 'releases.json').write_text(json.dumps(document, indent=2) + '\n')
            (target / 'SHA256SUMS').write_text(''.join(f"{p['sha256']}  {p['file']}\n" for p in packages))
        if out.exists():
            out.rmdir()
        target.rename(out)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--mac', type=Path, help='Verified Agrippa.app ZIP')
    parser.add_argument('--archives', type=Path, help='Assemble the three already-built CI archives')
    parser.add_argument('--platform', choices=list(NAMES), help='Package a single CI artifact')
    parser.add_argument('--binary', type=Path, help='Single-platform client built on a native host')
    parser.add_argument('--triple', help='Native Cargo target for the notices')
    args = parser.parse_args()
    if not args.platform and (args.triple or args.binary):
        parser.error('--binary and --triple require --platform')
    assemble(args)
