#!/usr/bin/env python3
"""Exercise real macOS/Linux devices through a deployed Agrippa central.

Passwords and bearer tokens exist only in the pipe/process memory. The optional
account-ID registry contains disposable usernames only, for explicit cleanup.
"""
import argparse
import collections
import json
import os
from pathlib import Path
import secrets
import shlex
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid


class Bridge:
    def __init__(self, command):
        self.process = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                        stderr=subprocess.DEVNULL, text=True, bufsize=1)
        self.condition = threading.Condition()
        self.results = {}
        self.state = {}
        self.credentials = None
        self.statuses = collections.deque(maxlen=100)
        self.thread = threading.Thread(target=self.read, daemon=True)
        self.thread.start()

    def read(self):
        for line in self.process.stdout:
            try:
                event = json.loads(line)
            except ValueError:
                continue
            with self.condition:
                kind = event.get('event')
                if kind == 'credentials':
                    self.credentials = event.get('credentials')
                elif kind == 'state':
                    self.state = event
                elif kind == 'result':
                    self.results[event['id']] = event
                elif kind == 'status':
                    self.statuses.append(event)
                self.condition.notify_all()
        with self.condition:
            self.condition.notify_all()

    def call(self, command, timeout=50, **values):
        identity = str(uuid.uuid4())
        self.process.stdin.write(json.dumps({'id': identity, 'command': command, **values}) + '\n')
        self.process.stdin.flush()
        deadline = time.monotonic() + timeout
        with self.condition:
            while identity not in self.results:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or self.process.poll() is not None:
                    raise RuntimeError(f'{command} did not complete; helper status={self.process.poll()}')
                self.condition.wait(min(remaining, 1))
            return self.results.pop(identity)

    def wait_online(self, timeout=25):
        deadline = time.monotonic() + timeout
        with self.condition:
            while self.state.get('status') != 'online':
                remaining = deadline - time.monotonic()
                if remaining <= 0 or self.process.poll() is not None:
                    raise RuntimeError('Device did not become online')
                self.condition.wait(min(remaining, 1))

    def close(self):
        try:
            self.call('logout', timeout=20)
        except (OSError, RuntimeError):
            pass
        try:
            self.call('shutdown', timeout=3)
        except (OSError, RuntimeError):
            pass
        if self.process.poll() is None:
            self.process.terminate()
        try:
            self.process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()


def require_ok(response):
    if not response.get('ok'):
        # Errors are protocol errors, never dump the complete credential event.
        raise RuntimeError(response.get('error') or 'Agrippa command failed')
    return response.get('result')


def http(server, token, path, method='GET'):
    request = urllib.request.Request(server + path, method=method,
                                     headers={'Authorization': 'Bearer ' + token,
                                              'User-Agent': 'Agrippa-Acceptance/1.0'})
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return response.status, json.load(response)
    except urllib.error.HTTPError as error:
        return error.code, {}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--local-binary', required=True)
    parser.add_argument('--remote-binary', required=True)
    parser.add_argument('--ssh-host', required=True)
    parser.add_argument('--ssh-port', type=int, default=22)
    parser.add_argument('--server', default='https://agrippa.wh1spered.com')
    parser.add_argument('--account-registry', required=True)
    args = parser.parse_args()
    suffix = uuid.uuid4().hex[:10]
    username, other_username = 'agrippa_test_' + suffix, 'agrippa_other_' + suffix
    password = secrets.token_urlsafe(24)
    registry = Path(args.account_registry)
    registry.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(registry, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    registry_data = {'usernames': [username, other_username], 'created_accounts': []}
    with os.fdopen(fd, 'w') as record:
        json.dump(registry_data, record)

    def record_created(endpoint):
        credential = endpoint.credentials
        if not credential:
            raise RuntimeError('Registered account did not emit credentials')
        registry_data['created_accounts'].append({
            'username': credential['username'], 'account_id': credential['account_id']})
        # Registry contains identifiers only, never login credentials.
        registry.write_text(json.dumps(registry_data))

    remote_directory = '/tmp/agrippa-test-' + suffix
    ssh = ['ssh', '-p', str(args.ssh_port), '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', args.ssh_host]
    remote_command = ('umask 077; mkdir -p ' + shlex.quote(remote_directory) + '; exec ' +
                      shlex.quote(args.remote_binary) + ' bridge')
    endpoints = []
    report = {}
    with tempfile.TemporaryDirectory(prefix='agrippa-net-test-') as directory:
        try:
            local = Bridge([args.local_binary, 'bridge'])
            remote = Bridge(ssh + [remote_command])
            forced = Bridge([args.local_binary, 'bridge', '--disable-p2p'])
            outsider = Bridge([args.local_binary, 'bridge'])
            endpoints = [local, remote, forced, outsider]
            for name in (username, other_username):
                with urllib.request.urlopen(urllib.request.Request(
                        args.server + '/v1/auth/register', method='POST',
                        data=json.dumps({'username': name, 'password': password}).encode(),
                        headers={'Origin': args.server, 'Content-Type': 'application/json'}), timeout=20) as result:
                    assert result.status == 200 and 'token' not in json.load(result)
            require_ok(local.call('login', server=args.server, username=username,
                                  password=password, device_name='Agrippa macOS network test'))
            record_created(local)
            require_ok(remote.call('login', server=args.server, username=username,
                                   password=password, device_name='Agrippa Linux network test'))
            require_ok(forced.call('login', server=args.server, username=username,
                                   password=password, device_name='Agrippa forced relay test'))
            require_ok(outsider.call('login', server=args.server, username=other_username,
                                     password=password, device_name='Agrippa isolated account test'))
            record_created(outsider)
            # Successful login must emit the private credential record before its result.
            assert all(endpoint.credentials for endpoint in endpoints), 'Missing credential event'
            for endpoint in endpoints:
                endpoint.wait_online()
            local_id = local.credentials['device_id']
            remote_id = remote.credentials['device_id']
            forced_id = forced.credentials['device_id']
            other_id = outsider.credentials['device_id']
            local_token = local.credentials['token']
            other_token = outsider.credentials['token']
            code, devices = http(args.server, local_token, '/v1/devices')
            assert code == 200, f'Own account device list returned HTTP {code}'
            own_ids = {device['id'] for device in devices['devices']}
            assert {local_id, remote_id, forced_id} <= own_ids
            assert other_id not in own_ids
            code, other_devices = http(args.server, other_token, '/v1/devices')
            assert code == 200, f'Own account device list returned HTTP {code}'
            assert {device['id'] for device in other_devices['devices']} == {other_id}
            code, _ = http(args.server, other_token, '/v1/devices/' + local_id, 'DELETE')
            assert code in (403, 404), 'Cross-account device revocation was not denied'
            require_ok(local.call('devices'))
            require_ok(remote.call('devices'))
            report['mac_to_linux'] = require_ok(local.call('ping', to=remote_id, payload={'probe': 'mac-to-linux'}))
            report['linux_to_mac'] = require_ok(remote.call('ping', to=local_id, payload={'probe': 'linux-to-mac'}))
            assert report['mac_to_linux']['payload'] == {'probe': 'mac-to-linux'}
            assert report['linux_to_mac']['payload'] == {'probe': 'linux-to-mac'}
            report['initial_cross_network_path'] = report['mac_to_linux']['path']
            require_ok(local.call('disconnect_p2p', to=remote_id))
            report['after_disconnect'] = require_ok(local.call('ping', to=remote_id, payload={'probe': 'after-disconnect'}))
            assert report['after_disconnect']['path'] == 'relay', 'Interrupted peer did not fall back to relay'
            assert report['after_disconnect']['payload'] == {'probe': 'after-disconnect'}
            report['forced_fallback'] = require_ok(local.call('ping', to=forced_id, payload={'probe': 'forced-relay'}))
            assert report['forced_fallback']['path'] == 'relay', 'Forced fallback did not use relay'
            denied = local.call('ping', to=other_id, payload={'probe': 'must-not-arrive'})
            assert not denied.get('ok'), 'Cross-account ping was not denied'
            require_ok(outsider.call('logout'))
            code, _ = http(args.server, other_token, '/v1/devices')
            assert code == 401, 'Logged-out token still valid'
            report['account_isolation'] = 'passed'
            report['token_revocation'] = 'passed'
            # Deliberately print only non-secret transport results.
            print(json.dumps(report, ensure_ascii=False, indent=2))
        finally:
            for endpoint in endpoints:
                endpoint.close()
            # Only remove our own unique, now-unused empty remote test directory.
            subprocess.run(ssh + ['rmdir ' + shlex.quote(remote_directory)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)


if __name__ == '__main__':
    main()
