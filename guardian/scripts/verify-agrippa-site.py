#!/usr/bin/env python3
"""Read back the public site and stream each download into a hash, without authentication."""
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path

SITE = 'https://agrippa.wh1spered.com'
ROOT = Path(__file__).resolve().parent.parent


def args(route, retries=2):
    return ['curl', '--silent', '--show-error', '--fail', '--proto', '=https', '--connect-timeout', '15',
            '--max-time', '420', '--retry', str(retries), '--retry-delay', '1', SITE + route]


def read(route):
    return subprocess.check_output(args(route))


def verify_archive(item):
    name, size = item['file'], item['bytes']
    digest, total = hashlib.sha256(), 0
    for _ in range(4):
        # Only this loop can retry. curl cannot rewind stdout after a partial response.
        cmd = args('/downloads/' + name, retries=0)
        if total:
            print('Resuming', name, 'at byte', total, flush=True)
            cmd.extend(['--continue-at', str(total)])
        with subprocess.Popen(cmd, stdout=subprocess.PIPE) as response:
            while chunk := response.stdout.read(512 * 1024):
                total += len(chunk)
                digest.update(chunk)
            status = response.wait()
        if status == 0 and total == size and digest.hexdigest() == item['sha256']:
            print('Verified', name, total, digest.hexdigest(), flush=True)
            return
        # Preserve a prefix only for interrupted transfers, never after a checksum mismatch.
        if status not in (18, 28, 56, 92) or total >= size:
            digest, total = hashlib.sha256(), 0
    raise RuntimeError('Download did not verify: ' + name)


def main():
    directory = Path(sys.argv[1])
    if json.loads(read('/health')) != {'status': 'ok'}:
        raise RuntimeError('Site unavailable')
    routes = {'index.html': '/', 'client-metadata.json': '/oauth/client-metadata.json'}
    for file in (*routes, 'app.js', 'style.css', 'chat.js', 'companion.js', 'mark.png', 'portrait.png'):
        route = routes.get(file, '/' + file)
        response = read(route)
        expected = (ROOT / 'crates/agrippa-central/web' / file).read_bytes()
        if route == '/' and response != expected:
            prefix, suffix = expected.split(b'</body>')
            # Cloudflare adds a per-response script at the closing body tag.
            # Compare every byte of our own document and report that addition.
            addition = response[len(prefix):-len(suffix)-7]
            if (response.startswith(prefix) and response.endswith(b'</body>' + suffix)
                    and addition.startswith(b'<script>') and addition.endswith(b'</script>')
                    and addition.count(b'<script>') == 1 and b'__CF$cv$params' in addition
                    and b'/cdn-cgi/challenge-platform/' in addition):
                print('HTML contains an additional Cloudflare script', flush=True)
                continue
        if response != expected:
            raise ValueError(f'Unexpected public content at {route}')
        print('Verified', route, flush=True)
    for name in ('releases.json', 'SHA256SUMS'):
        if read('/downloads/' + name) != (directory / name).read_bytes():
            raise ValueError('Manifest changed')
    for name in ('install.sh', 'install.ps1'):
        if read('/' + name) != (directory / name).read_bytes():
            raise ValueError('Installer changed: ' + name)
    for item in json.loads((directory / 'releases.json').read_text())['packages']:
        name = item['file']
        if not re.fullmatch(r'Agrippa-[a-zA-Z0-9._-]+(?:\.(?:zip|tar\.gz)|-setup\.(?:exe|sh))', name):
            raise ValueError('Invalid filename')
        if read('/downloads/' + name + '.sha256') != (directory / (name + '.sha256')).read_bytes():
            raise ValueError('Checksum document changed')
        verify_archive(item)


if __name__ == '__main__':
    main()
