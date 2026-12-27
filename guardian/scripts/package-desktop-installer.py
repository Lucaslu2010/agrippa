#!/usr/bin/env python3
"""Wrap a validated Agrippa desktop archive in its platform installer."""
import argparse
import hashlib
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import tempfile
import zipfile

INSTALLER_TEMPLATES = Path(__file__).resolve().parent / 'installer-templates'


def linux_installer(archive, output, version):
    with archive.open('rb') as stream:
        digest = hashlib.file_digest(stream, 'sha256').hexdigest()
    template = (INSTALLER_TEMPLATES / 'install-desktop-linux.sh').read_text()
    header = template.replace('@VERSION@', version).replace('@PAYLOAD_SHA256@', digest)
    with output.open('xb') as installer, archive.open('rb') as payload:
        installer.write(header.rstrip('\n').encode() + b'\n')
        shutil.copyfileobj(payload, installer)
    output.chmod(0o755)


def windows_installer(archive, output, version, makensis):
    with tempfile.TemporaryDirectory(prefix='agrippa-nsis-', dir=output.parent) as tmp:
        folder = Path(tmp)
        payload = folder / 'Agrippa'
        removal = folder / 'uninstall.nsh'
        paths = []
        with zipfile.ZipFile(archive) as bundle:
            for item in bundle.infolist():
                path = PurePosixPath(item.filename)
                if (len(path.parts) < 2 or path.parts[0] != 'Agrippa' or '..' in path.parts
                        or any(c in item.filename for c in '\\$":\r\n')
                        or item.is_dir() or item.external_attr >> 16 & 0o170000 == 0o120000):
                    raise ValueError('Unexpected Windows payload path')
                target = folder.joinpath(*path.parts)
                target.parent.mkdir(parents=True, exist_ok=True)
                with bundle.open(item) as src, target.open('xb') as dst:
                    shutil.copyfileobj(src, dst)
                paths.append(target.relative_to(payload))
        if not (payload / 'Agrippa.exe').is_file() or not (payload / 'resources/app/host/heartbeat.cjs').is_file():
            raise ValueError('Missing Agrippa program or Heartbeat')
        with removal.open('w', encoding='utf-8') as out:
            for path in paths:
                out.write('Delete "$INSTDIR\\' + '\\'.join(path.parts) + '"\n')
            directories = {parent for path in paths for parent in path.parents if parent.parts}
            for path in sorted(directories, key=lambda p: (-len(p.parts), p.as_posix())):
                out.write('RMDir "$INSTDIR\\' + '\\'.join(path.parts) + '"\n')
        installer = folder / output.name
        subprocess.run([makensis, '-V3', '-DOUTPUT='+str(installer), '-DPAYLOAD='+str(payload),
                        '-DUNINSTALL_FILES='+str(removal), '-DVERSION='+version,
                        str(INSTALLER_TEMPLATES / 'desktop-windows.nsi')], check=True)
        installer.rename(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('platform', choices=['linux', 'windows'])
    parser.add_argument('archive', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--makensis', default='makensis')
    args = parser.parse_args()
    suffix = 'tar.gz' if args.platform == 'linux' else 'zip'
    match = re.fullmatch(fr'Agrippa-(\d+\.\d+\.\d+)-{args.platform}-x64\.{suffix}', args.archive.name)
    if not match or args.output.exists():
        parser.error('Provide a versioned desktop archive and a new output path')
    output = args.output.resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    if args.platform == 'linux':
        linux_installer(args.archive, output, match[1])
    else:
        windows_installer(args.archive, output, match[1], args.makensis)
    print(output.name, output.stat().st_size)


if __name__ == '__main__':
    main()
