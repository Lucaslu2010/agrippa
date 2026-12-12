"""Collect third-party notices for the Rust device binary from its locked build."""
from pathlib import Path
import os
import re
import subprocess
import sys


def notices(target):
    listing = subprocess.check_output([
        'cargo', 'tree', '--offline', '--locked', '-p', 'agrippa-device',
        '--target', target, '--edges', 'normal', '--prefix', 'none', '--format', '{p}|{l}'
    ], cwd=Path(__file__).resolve().parent.parent, text=True)
    root = Path(os.environ.get('CARGO_HOME') or Path.home() / '.cargo') / 'registry/src'
    components = set()
    for line in listing.splitlines():
        match = re.fullmatch(r'([\w.-]+) v([^\s|]+)\|(.+?)(?: \(\*\))?', line)
        if match:
            components.add(match.groups())
    if not components:
        raise ValueError('No locked Rust dependencies found')
    summary = ['Agrippa device client', 'Third-party components', '']
    texts = {}
    for name, version, license_ in sorted(components):
        base = next(root.glob('index.crates.io-*/' + name + '-' + version), None)
        if base is None:
            raise FileNotFoundError(f'Build {target} first. Missing {name} {version}')
        item = f'{name} {version}'
        summary.append(f'{item}  {license_}  https://crates.io/crates/{name}/{version}')
        for path in sorted(base.iterdir()):
            if (not path.is_file() or path.is_symlink() or
                    not path.name.upper().startswith(('COPYING', 'LICENSE', 'LICENCE', 'NOTICE', 'COPYRIGHT'))):
                continue
            body = path.read_text(encoding='utf-8', errors='replace').strip()
            if body:
                texts.setdefault(body, []).append(item + ' / ' + path.name)
    for body, origins in texts.items():
        summary.extend(['', '─' * 68, *origins, '', body])
    return '\n'.join(summary) + '\n'


if __name__ == '__main__':
    with Path(sys.argv[2]).open('x', encoding='utf-8') as out:
        out.write(notices(sys.argv[1]))
