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


def args(route):
    return ['curl', '--silent', '--show-error', '--fail', '--proto', '=https', '--connect-timeout', '15',
            '--max-time', '420', '--retry', '2', '--retry-delay', '1', SITE + route]


def read(route):
    return subprocess.check_output(args(route))


def main():
    directory = Path(sys.argv[1])
    if json.loads(read('/health')) != {'status': 'ok'}:
        raise RuntimeError('Site unavailable')
    for file in ('index.html', 'app.js', 'style.css', 'chat.js', 'companion.js', 'mark.png', 'portrait.png'):
        route = '/' if file == 'index.html' else '/' + file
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
    for item in json.loads((directory / 'releases.json').read_text())['packages']:
        name = item['file']
        if not re.fullmatch(r'Agrippa-[a-zA-Z0-9._-]+\.(zip|tar\.gz)', name):
            raise ValueError('Invalid filename')
        if read('/downloads/' + name + '.sha256') != (directory / (name + '.sha256')).read_bytes():
            raise ValueError('Checksum document changed')
        # Recreate the hash on retry so a partial first response cannot leak into the second.
        for attempt in range(2):
            cmd = args('/downloads/' + name)
            cmd[cmd.index('--retry')+1] = '0'
            with subprocess.Popen(cmd, stdout=subprocess.PIPE) as response:
                h, total = hashlib.sha256(), 0
                while chunk := response.stdout.read(512*1024):
                    total += len(chunk)
                    h.update(chunk)
                if response.wait() == 0 and total == item['bytes'] and h.hexdigest() == item['sha256']:
                    print('Verified', name, total, h.hexdigest(), flush=True)
                    break
        else:
            raise RuntimeError('Download did not verify: ' + name)


if __name__ == '__main__':
    main()
