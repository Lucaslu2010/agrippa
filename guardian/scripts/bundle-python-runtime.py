#!/usr/bin/env python3
"""Copy only Python's runtime, relocate Mach-O dependencies and verify the copy.

Run with the development venv's Python -I. Never copy its base site-packages,
user startup files or credentials, and never modify the installed framework.
"""
from __future__ import annotations

import argparse
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

MAGIC = {b'\xfe\xed\xfa\xce', b'\xce\xfa\xed\xfe', b'\xfe\xed\xfa\xcf',
         b'\xcf\xfa\xed\xfe', b'\xca\xfe\xba\xbe', b'\xbe\xba\xfe\xca'}


def run(*args):
    try:
        return subprocess.run(args, check=True, capture_output=True, text=True).stdout
    except subprocess.CalledProcessError as exc:
        raise RuntimeError(exc.stderr[-2000:]) from None


def macho(path):
    if path.is_symlink() or not path.is_file():
        return False
    with path.open('rb') as stream:
        return stream.read(4) in MAGIC


def dependencies(path):
    return sorted({line.strip().split(' (', 1)[0] for line in run('otool', '-L', str(path)).splitlines()
                   if line.startswith('\t')})


def bundle(destination):
    base = Path(sys.base_prefix).resolve()
    if sys.platform != 'darwin' or not (base / 'Python').is_file():
        raise RuntimeError('a macOS framework Python is required to build the embedded runtime')
    destination = Path(destination).resolve()
    runtime = destination / 'python-runtime'
    runtime.mkdir()  # A fresh bundle only: never overwrite a previous runtime.
    version = f'{sys.version_info.major}.{sys.version_info.minor}'
    (runtime / 'bin').mkdir()
    executable = runtime / 'bin' / ('python' + version)
    actual = base / 'Resources/Python.app/Contents/MacOS/Python'
    shutil.copy2(actual if actual.is_file() else base / 'bin' / executable.name, executable)
    (runtime / 'bin' / 'python3').symlink_to(executable.name)
    (destination / 'python-site-packages').symlink_to('venv/lib/python' + version + '/site-packages')
    shutil.copy2(base / 'Python', runtime / 'Python')
    (runtime / 'lib').mkdir()
    shutil.copytree(base / 'lib' / ('python' + version), runtime / 'lib' / ('python' + version),
                    symlinks=True, ignore=shutil.ignore_patterns('site-packages', '__pycache__', '*.pyc', '*.o', '*.a', 'test', 'tests'))
    for library in (base / 'lib').glob('*.dylib'):
        shutil.copy2(library, runtime / 'lib' / library.name, follow_symlinks=True)
    if (base / 'Frameworks').exists():
        shutil.copytree(base / 'Frameworks', runtime / 'Frameworks', symlinks=True,
                        ignore=shutil.ignore_patterns('_CodeSignature'))
    # Rewrite internal absolute symlinks, rejecting dependencies outside this runtime.
    for path in runtime.rglob('*'):
        if path.is_symlink():
            # Some Python.org Tk/Tcl frameworks ship dangling private SDK header
            # links. No interpreter loads these, and a sealed bundle may not dangle.
            if (path.name == 'PrivateHeaders' and path.parent.suffix == '.framework'
                    and not path.exists()):
                path.unlink()
                continue
            target = Path(os.readlink(path))
            if target.is_absolute():
                mapped = runtime / target.relative_to(base)
                path.unlink()
                path.symlink_to(os.path.relpath(mapped, path.parent))
            if not path.resolve().is_relative_to(runtime):
                raise RuntimeError('external Python runtime symlink: ' + str(path.relative_to(runtime)))
    binaries = [p for tree in (runtime, destination / 'venv') for p in tree.rglob('*') if macho(p)]
    prefix = str(base) + '/'
    for binary in binaries:
        binary.chmod(binary.stat().st_mode | 0o200)
        is_library = 'DYLIB' in run('otool', '-hv', str(binary)).split()
        own_ids = {line for line in run('otool', '-D', str(binary)).splitlines()
                   if line.startswith(('/', '@')) and not line.endswith(':')} if is_library else set()
        for dependency in dependencies(binary):
            if dependency in own_ids:
                continue
            if dependency.startswith(prefix):
                target = runtime / dependency[len(prefix):]
                if not target.is_file():
                    raise RuntimeError('missing embedded dependency: ' + dependency)
                relocated = '@loader_path/' + os.path.relpath(target, binary.parent)
                run('install_name_tool', '-change', dependency, relocated, str(binary))
            elif dependency.startswith('/') and not dependency.startswith(('/usr/lib/', '/System/Library/')):
                raise RuntimeError('unbundled native dependency: ' + dependency)
        # A dylib's own ID may contain the installed framework path as well.
        if 'DYLIB' in run('otool', '-hv', str(binary)).split():
            run('install_name_tool', '-id', '@loader_path/' + binary.name, str(binary))
        if not any(parent.suffix == '.framework' for parent in binary.parents):
            run('codesign', '--force', '--sign', '-', str(binary))
        if any(d.startswith(prefix) for d in dependencies(binary)):
            raise RuntimeError('unrelocated Python dependency')
    for framework in (runtime / 'Frameworks').glob('*.framework'):
        run('codesign', '--force', '--deep', '--sign', '-', str(framework))
    # Replace the copied venv's machine-specific interpreter pointer too.
    python = destination / 'venv' / 'bin' / 'python'
    python.unlink(missing_ok=True)
    python.symlink_to(os.path.relpath(executable, python.parent))
    for link in destination.rglob('*'):
        if link.is_symlink() and (not link.exists() or not link.resolve().is_relative_to(destination)):
            raise RuntimeError('external bundle dependency: ' + str(link.relative_to(destination)))
    with tempfile.TemporaryDirectory(prefix='agrippa-python-check-') as temporary:
        env = {'HOME': temporary, 'PATH': '/usr/bin:/bin', 'PYTHONHOME': str(runtime),
               'PYTHONNOUSERSITE': '1', 'PYTHONDONTWRITEBYTECODE': '1', 'PYTHONPATH': str(destination / 'venv/lib' / ('python' + version) / 'site-packages'),
               'SSL_CERT_FILE': str(destination / 'python-site-packages/certifi/cacert.pem')}
        check = subprocess.run([str(executable), '-c',
            'import ssl,sqlite3,ctypes,zlib,cryptography,openai,anthropic,websockets; import sys; assert ssl.create_default_context().get_ca_certs(); print(sys.prefix)'],
            cwd=temporary, env=env, text=True, capture_output=True, timeout=60)
        if check.returncode or check.stdout.strip() != str(runtime):
            raise RuntimeError('embedded Python smoke failed: ' + check.stderr[-2000:])
    print(f'Embedded Python {version}: {len(binaries)} Mach-O files relocated, isolated imports passed')


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('bundle', type=Path)
    bundle(parser.parse_args().bundle)
