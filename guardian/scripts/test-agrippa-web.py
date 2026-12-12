#!/usr/bin/env python3
"""Verify deployed Agrippa cookie authentication without personal credentials.

Only disposable, generated accounts are used. No passwords, tokens or cookies
are printed or stored. This tests HTTP cookie behavior, not GUI button clicks.
"""
import argparse
import http.cookiejar
import json
import os
from pathlib import Path
import secrets
import subprocess
import urllib.error
import urllib.request
import uuid


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--server', default='https://agrippa.wh1spered.com')
    parser.add_argument('--account-registry', required=True)
    parser.add_argument('--restart-ssh-host', help='Optional authorized central SSH target')
    args = parser.parse_args()
    server = args.server.rstrip('/')
    username = 'agrippa_web_' + uuid.uuid4().hex[:10]
    password = secrets.token_urlsafe(24)
    registry = Path(args.account_registry)
    registry.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(registry, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, 'w') as record:
        json.dump({'created_accounts': []}, record)
    cookies = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cookies))

    def call(path, method='GET', body=None, origin=None):
        headers = {'User-Agent': 'Agrippa-Acceptance/1.0'}
        if origin is not None:
            headers['Origin'] = origin
        if body is not None:
            headers['Content-Type'] = 'application/json'
        request = urllib.request.Request(server + path, method=method, headers=headers,
                                         data=None if body is None else json.dumps(body).encode())
        try:
            with opener.open(request, timeout=15) as response:
                content = response.read()
                return response.status, response.headers, json.loads(content) if content else {}
        except urllib.error.HTTPError as error:
            error.read()
            return error.code, {}, {}

    report = {}
    try:
        code, headers, auth = call('/v1/auth/register', 'POST',
                                  {'username': username, 'password': password}, server)
        assert code == 200 and 'token' not in auth, 'Disposable registration failed'
        registry.write_text(json.dumps({'created_accounts': [
            {'username': username, 'account_id': auth['account']['id']}]}))
        cookie = headers.get('Set-Cookie', '')
        assert 'Secure' in cookie and 'HttpOnly' in cookie and 'SameSite=Strict' in cookie
        assert cookie.startswith('__Host-agrippa_session=') and 'Path=/' in cookie
        del auth, cookie
        assert call('/v1/me')[2]['username'] == username, 'Cookie authentication failed'
        assert call('/v1/devices')[0] == 200
        assert call('/v1/auth/logout', 'POST')[0] == 403, 'Missing Origin was accepted'
        assert call('/v1/auth/logout', 'POST', origin='https://invalid.example')[0] == 403
        assert call('/v1/devices/challenge', 'POST', {}, origin=server)[0] == 200
        assert call('/v1/auth/logout', 'POST', origin=server)[0] == 204
        assert call('/v1/me')[0] == 401, 'Logout did not clear cookie session'
        assert call('/v1/auth/login', 'POST',
                    {'username': username, 'password': secrets.token_urlsafe(24)}, server)[0] == 401
        assert call('/v1/auth/login', 'POST',
                    {'username': username, 'password': password}, server)[0] == 200
        assert call('/v1/me')[2]['username'] == username
        report.update(cookie_security='passed', cookie_account_and_devices='passed',
                      csrf_origin_enforcement='passed', logout_and_relogin='passed')
        if args.restart_ssh_host:
            subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10',
                            args.restart_ssh_host,
                            'systemctl restart agrippa-central.service && '
                            'curl --fail --silent --show-error --retry 5 --retry-connrefused '
                            '--retry-delay 1 http://127.0.0.1:8765/health >/dev/null'],
                           check=True, timeout=40, stdout=subprocess.DEVNULL)
            assert call('/v1/me')[2]['username'] == username, 'Session did not survive central restart'
            report['central_restart_persistence'] = 'passed'
        print(json.dumps(report, indent=2))
    finally:
        call('/v1/auth/logout', 'POST', origin=server)
        cookies.clear()


if __name__ == '__main__':
    main()
