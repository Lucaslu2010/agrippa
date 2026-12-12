#!/usr/bin/env python3
"""Explicit, local-only signing; never discover identities or alter Keychain trust."""
import argparse
from pathlib import Path
import subprocess
import sys
import tempfile

MACHO = {b'\xfe\xed\xfa\xce', b'\xce\xfa\xed\xfe', b'\xfe\xed\xfa\xcf',
         b'\xcf\xfa\xed\xfe', b'\xca\xfe\xba\xbe', b'\xbe\xba\xfe\xca',
         b'\xca\xfe\xba\xbf', b'\xbf\xba\xfe\xca'}
IDENTIFIER = 'dev.guardian.desktop'


def command(*args):
    result = subprocess.run(args, capture_output=True, text=True, check=False)
    if result.returncode:
        raise RuntimeError('Code-signing command failed: ' + result.stderr.strip())
    return result.stdout + result.stderr


def verify(app):
    command('codesign', '--verify', '--deep', '--strict', '--all-architectures',
            '--test-requirement', f'identifier "{IDENTIFIER}"', str(app))
    details = command('codesign', '--display', '--verbose=4', str(app))
    if 'Signature=adhoc' in details or 'Authority=' not in details:
        raise RuntimeError('A persistent certificate signature is required; ad-hoc is not sufficient.')
    requirement = command('codesign', '--display', '--requirements', '-', str(app))
    if 'designated =>' not in requirement or IDENTIFIER not in requirement:
        raise RuntimeError('The application has no matching designated requirement.')
    print('Certificate signature and designated requirement verified (not notarization or grant persistence).')
    return tuple(line for line in (details + requirement).splitlines()
                 if line.startswith(('CDHash=', 'designated =>', 'Authority=')))


def verify_archive(app, archive):
    expected = verify(app)
    with tempfile.TemporaryDirectory(prefix='guardian-signature-check-') as directory:
        command('ditto', '-x', '-k', str(archive), directory)
        applications = list(Path(directory).glob('*.app'))
        if len(applications) != 1 or verify(applications[0]) != expected:
            raise RuntimeError('Archive application signature differs from the assembled application.')


def sign(app, identity):
    if not identity or identity == '-':
        raise RuntimeError('Specify a persistent signing identity; ad-hoc signing cannot preserve update trust.')
    # All executable relocations and resource assembly must precede this stage.
    binaries, bundles = [], []
    for path in app.rglob('*'):
        if path.is_symlink():
            if not path.resolve().is_relative_to(app):
                raise RuntimeError('Application contains an external symbolic link.')
            continue
        if path.is_dir():
            if path.suffix in {'.framework', '.app', '.xpc', '.appex', '.bundle'}:
                # Resource-only Python bundles without Info.plist are not code bundles.
                if any((path / name).is_file() for name in (
                        'Contents/Info.plist', 'Resources/Info.plist', 'Info.plist')):
                    bundles.append(path)
        elif path.is_file():
            with path.open('rb') as stream:
                if stream.read(4) in MACHO:
                    binaries.append(path)
    for path in sorted(binaries, key=lambda p: (-len(p.parts), str(p))):
        command('codesign', '--force', '--sign', identity, '--timestamp=none', str(path))
    for path in sorted(bundles, key=lambda p: (-len(p.parts), str(p))):
        command('codesign', '--force', '--sign', identity, '--timestamp=none', str(path))
    command('codesign', '--force', '--sign', identity, '--timestamp=none',
            '--identifier', IDENTIFIER, str(app))
    verify(app)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('app', type=Path)
    parser.add_argument('--identity')
    parser.add_argument('--verify', action='store_true')
    parser.add_argument('--archive', type=Path)
    args = parser.parse_args()
    app = args.app.resolve(strict=True)
    if not app.is_dir() or app.suffix != '.app':
        parser.error('Expected an assembled .app directory.')
    try:
        if args.verify:
            if args.archive:
                verify_archive(app, args.archive.resolve(strict=True))
            else:
                verify(app)
        else:
            sign(app, args.identity)
    except (RuntimeError, OSError) as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
