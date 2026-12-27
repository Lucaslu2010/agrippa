"""Assemble the Windows and Linux Agrippa apps using pinned components."""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

from agrippa_go import TARGETS as GO_TARGETS, build_client, has_build_info, notices as go_notices
from agrippa_notices import notices as rust_notices
from desktop_runtime import artifact, build, ROOT, DESKTOP, PLATFORMS

VERSIONS = json.loads((DESKTOP / 'package.json').read_text(encoding='utf-8'))
VERSION = VERSIONS['version']
CLI_VERSION = VERSIONS['cliVersion']
TRIPLES = {'windows': 'x86_64-pc-windows-gnu', 'linux': 'x86_64-unknown-linux-musl'}
HOST = ('main', 'preload', 'window', 'system-clock', 'titles', 'pasted-files', 'desktop', 'dialogs', 'errors', 'network', 'model-sync', 'transport', 'storage',
        'companion', 'conversations', 'turn-actions', 'workspace', 'terminal', 'browser', 'tasks', 'providers', 'library',
        'sync', 'sync-policy', 'handoff', 'heartbeat')
MARK = ROOT / 'crates/agrippa-central/web/mark.png'


def install_ui(folder):
    manifest = json.loads((DESKTOP / 'package.json').read_text())
    if manifest['version'] != VERSION:
        raise ValueError('Mismatch between desktop and CLI releases')
    ws = DESKTOP / 'node_modules/ws'
    if not (ws / 'package.json').exists():
        raise ValueError('Run npm ci --ignore-scripts in native/desktop before packaging')
    if json.loads((ws / 'package.json').read_text())['version'] != manifest['dependencies']['ws']:
        raise ValueError('Install the locked desktop dependencies')
    app = folder / 'app'
    (app / 'host').mkdir(parents=True)
    production = {key: manifest[key] for key in ('name','productName','version','main','dependencies')}
    (app / 'package.json').write_text(json.dumps(production,indent=2), encoding='utf-8')
    shutil.copyfile(MARK, folder / 'mark.png')
    shutil.copyfile(DESKTOP / 'GuardianUI.html', app / 'GuardianUI.html')
    shutil.copytree(DESKTOP / 'GuardianUI', app / 'GuardianUI')
    for name in HOST:
        file = name + '.cjs'
        source = DESKTOP / 'host' / file
        subprocess.run(['node','--check',source], check=True)
        shutil.copyfile(source, app / 'host' / file)
    shutil.copytree(ws, app / 'node_modules/ws')
    # Load the staged host so a missing dependency fails packaging, not first launch.
    subprocess.run(['node', '-e', "require('./host/desktop.cjs')"], cwd=app, check=True)
    subprocess.run([sys.executable, '-I', ROOT / 'scripts/check-ui-resources.py',
                    app, '--source', DESKTOP], check=True)


def shell(folder, platform, cache, offline):
    windows = platform == 'windows'
    target = 'win32-x64' if windows else 'linux-x64'
    sdk = artifact(cache, 'electron-', target, offline)
    with zipfile.ZipFile(sdk) as archive:
        for info in archive.infolist():
            if info.filename == 'resources/default_app.asar':
                continue
            path = Path(archive.extract(info,folder))
            if not info.is_dir():
                path.chmod(0o755 if info.external_attr >> 16 & 0o111 else 0o644)
    if windows:
        engine = folder / 'electron.exe'
        subprocess.run(['node', DESKTOP / 'build-windows.cjs',engine,folder / 'Agrippa.exe',MARK], check=True)
        engine.unlink()
    else:
        (folder / 'electron').rename(folder / 'agrippa')
    (folder / 'LICENSE').rename(folder / 'LICENSE.electron.txt')
    (folder / 'version').rename(folder / 'electron-version.txt')


def instructions(platform):
    windows = platform == 'windows'
    program = 'Agrippa.exe' if windows else './agrippa'
    cli = r'.\agrippa-cli.exe' if windows else './agrippa-cli'
    requirement_zh = ('Windows 10/11 x64。此预览版没有发布者数字签名。' if windows else
                      '64 位 Linux 桌面，需 GTK 3、NSS、X11 或 Wayland、中文字体和 Chromium 沙箱支持。请用普通用户运行。')
    requirement = ('Windows 10 or 11 x64. This preview does not have a publisher signature.' if windows else
                   'Linux x64 desktop with GTK 3, NSS, X11 or Wayland, and Chromium sandbox support. Run as a regular user.')
    return f"""Agrippa {VERSION} · {platform.title()} x64

{requirement_zh}
1. 完整解压到本地文件夹，打开 {program}。保留 resources 文件夹和旁边的程序。
2. 默认仅本机。添加服务商，连接订阅或填写模型接口。例如本机的 http://127.0.0.1:1234/v1。
3. 在模型路由中选一个模型，或切换到优先级列表。返回对话发送消息。
4. 操作项目文件时，先选择项目文件夹，再发第一条消息。同步项目快照还需系统 Git。
5. 如需跨设备功能，在 https://agrippa.wh1spered.com/#register 注册，进入设置 → 连接。
   选择联网模式并登录。网页、手机和终端登录同一账号即可访问对话，可在此关闭。
6. 把文件拖到聊天记录或输入框，或复制文件后在输入框粘贴。也可以粘贴绝对路径，每行一个。
   每条消息最多添加 8 个文件。核对附件卡片，点 × 可移除。发送或排队时，消息会带上本机路径。
   直接粘贴的截图保存在临时目录，退出应用时清理。

本机终端智能体  {cli} agent  输入 /settings 选择模型
终端文字对话  {cli} chat --zh
终端对话需要一台已登录同一账号并保持在线的 Agrippa 桌面端。使用本机桌面对话无需 Agrippa 账号。
程序内含运行环境。模型由你选择的本地服务或远程服务提供，下载包不含模型权重。

{requirement}
1. Extract the entire folder and open {program}. Keep the resources directory and helper beside it.
2. Start in Local only. Connect a subscription or add an API endpoint such as http://127.0.0.1:1234/v1.
3. In Model routing, choose one model or set a fallback order. Go back to the conversation to send your message.
4. Choose a project folder before the first message to work on files. Install Git to synchronize project snapshots.
5. For optional cross-device use, register at https://agrippa.wh1spered.com/#register.
   Sign in under Settings → Connection. Your other signed-in devices can access chats by default. Turn this off here.
6. Drop files on the conversation or paste them into the input box. You can also paste one absolute path per line.
   Review up to 8 file cards per message. Click × to remove a file. Sending or queuing includes the local paths.
   Pasted screenshots are temporary files that Agrippa removes on exit.

Local terminal agent  {cli} agent  Use /settings to select a model.
Terminal text chat  {cli} chat --en
Terminal chat requires an online desktop signed in to the same account. Local desktop chat needs no Agrippa account.
The runtime is bundled. Connect a local or remote model provider. Model weights are not included.
"""


def assemble(folder, platform, binary, triple, cache, offline):
    if folder.exists():
        raise FileExistsError('Use a new desktop output directory')
    folder.mkdir(parents=True)
    shell(folder,platform,cache,offline)
    install_ui(folder / 'resources')
    filename = 'agrippa-cli.exe' if platform == 'windows' else 'agrippa-cli'
    shutil.copyfile(binary,folder / filename)
    (folder / filename).chmod(0o755)
    build(folder / 'resources/runtime',platform,cache,offline)
    (folder / 'README.txt').write_text(instructions(platform),encoding='utf-8-sig')
    text = ('Agrippa Desktop\n'
            'Electron and Chromium notices are in LICENSE.electron.txt and LICENSES.chromium.html.\n'
            'WebSocket client license: resources/app/node_modules/ws/LICENSE\n'
            'Python and package licenses: resources/runtime/python and resources/runtime/packages\n'
            'Agent runtime license: resources/runtime/source/LICENSE\n\n')
    device_notices = go_notices(binary, 'Agrippa device client') if has_build_info(binary) else rust_notices(triple)
    (folder / 'ThirdPartyNotices.txt').write_text(text + device_notices,encoding='utf-8')


def prepare(path, platform, binary, triple, cache, offline):
    triple = triple or TRIPLES[platform]
    if binary is not None and not binary.is_file():
        raise FileNotFoundError(f'Desktop helper does not exist: {binary}')
    if path.exists() or path.is_symlink():
        raise ValueError('Do not overwrite an existing build')
    path.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent,prefix='.desktop-') as stage:
        if binary is None:
            binary = Path(stage) / ('agrippa-device.exe' if platform == 'windows' else 'agrippa-device')
            build_client('agrippa-device-go', binary, VERSION, *GO_TARGETS[platform], offline)
        app = Path(stage) / 'Agrippa'
        assemble(app,platform,binary,triple,cache,offline)
        app.rename(path)
    print('Prepared Agrippa desktop and CLI',path)


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('platform',choices=PLATFORMS)
    cli.add_argument('--out',type=Path,required=True)
    cli.add_argument('--binary',type=Path)
    cli.add_argument('--triple')
    cli.add_argument('--cache',type=Path,default=ROOT/'build/downloads-cache')
    cli.add_argument('--offline',action='store_true')
    args = cli.parse_args()
    prepare(args.out.resolve(),args.platform,args.binary,args.triple,args.cache.resolve(),args.offline)
