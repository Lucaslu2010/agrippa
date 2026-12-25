"""Stage a private Go module so both terminal entry points ship the desktop host."""
import json
import shutil
import zipfile

from desktop_runtime import DESKTOP, ROOT, source


def stage(folder, target, standalone):
    module = folder / 'go'
    module.mkdir()
    for name in ('go.mod', 'go.sum'):
        shutil.copyfile(ROOT / 'go' / name, module / name)
    shutil.copytree(ROOT / 'go/internal', module / 'internal')
    shutil.copytree(ROOT / 'go/cmd/agrippa-device-go', module / 'cmd/agrippa-device-go')
    package = module / 'internal/terminalchat'
    ws = DESKTOP / 'node_modules/ws'
    if not (ws / 'package.json').exists() or json.loads((ws / 'package.json').read_text())['version'] != json.loads(
            (DESKTOP / 'package.json').read_text())['dependencies']['ws']:
        raise ValueError('Run npm ci --prefix native/desktop --ignore-scripts')
    with zipfile.ZipFile(package / 'agent.zip', 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        def add(path, name):
            if path.is_symlink() or not path.is_file():
                raise ValueError(f'Invalid terminal asset {name}')
            archive.writestr(zipfile.ZipInfo(str(name).replace('\\', '/')), path.read_bytes(),
                             compress_type=zipfile.ZIP_DEFLATED)

        for pattern in ('host/*.cjs', 'tui/*.cjs', 'GuardianUI/effort.js', 'node_modules/ws/lib/*.js',
                        'node_modules/ws/index.js', 'node_modules/ws/package.json', 'node_modules/ws/LICENSE',
                        'launch.py',):
            for path in sorted(DESKTOP.glob(pattern)):
                if path.parent == DESKTOP / 'host' and path.stem in {'main','preload','window','dialogs','browser','terminal'}:
                    continue
                add(path, path.relative_to(DESKTOP))
        if standalone:
            source(folder / 'source')
            for path in sorted((folder / 'source').rglob('*')):
                if path.is_file():
                    add(path, path.relative_to(folder))
            if target == 'darwin':
                for name in ('requirements-0.2.0.lock', 'requirements-0.3.1.lock'):
                    add(ROOT / 'native/macos' / name, name)
            else:
                add(DESKTOP / 'locks' / (target + '-x64.lock'), 'requirements.lock')
    (package / 'bundle.go').write_text('''package terminalchat
import _ "embed"
//go:embed agent.zip
var embedded []byte
func init() { bundle = embedded }
''', encoding='utf-8')
    return module
