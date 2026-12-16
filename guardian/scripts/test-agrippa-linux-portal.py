#!/usr/bin/env python3
"""Loopback-only Linux acceptance for the released client.

The Linux side owns the disposable account, center, helper and terminal.
The controller passes only a test device id, temporary public key and opaque
request/reply frames between the Linux test and the Swift fixture.
"""
import argparse
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request

from contextlib import contextmanager


@contextmanager
def child(args, **options):
    process = subprocess.Popen(args, **options)
    try:
        yield process
    finally:
        if process.poll() is None:
            process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def send(stream, frame):
    print(json.dumps(frame), file=stream, flush=True)


def get(stream):
    line = stream.readline()
    if not line:
        raise RuntimeError('Test peer closed early')
    return json.loads(line)


def linux_side(central, client, home):
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        endpoint = '127.0.0.1:' + str(probe.getsockname()[1])
    origin = 'http://' + endpoint
    env = {'HOME': home, 'PATH': '/usr/bin:/bin', 'AGRIPPA_BIND': endpoint,
           'AGRIPPA_PUBLIC_ORIGIN': origin, 'AGRIPPA_DATABASE': str(Path(home) / 'temporary.sqlite3'),
           'AGRIPPA_STUN_URLS': ''}
    creds = {'username': 'agrippa_' + secrets.token_hex(4), 'password': secrets.token_hex(15)}
    io = dict(stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env)
    with child([central], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as server:
        local = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and server.poll() is None:
            try:
                with local.open(origin + '/health', timeout=2):
                    break
            except OSError:
                time.sleep(.05)
        else:
            raise RuntimeError('Could not start isolated service')
        register = urllib.request.Request(origin + '/v1/auth/register', data=json.dumps(creds).encode(),
                                          headers={'Origin': origin, 'Content-Type': 'application/json'})
        with local.open(register, timeout=10) as response:
            assert response.status in (200, 201)
        with child([client, 'bridge', '--disable-p2p'], **io) as bridge:
            send(bridge.stdin, dict(id=1, command='login', server=origin, device_name='Studio Linux', **creds))
            device = None
            while True:
                frame = get(bridge.stdout)
                if frame.get('event') != 'state' or frame.get('status') != 'online':
                    continue
                if not device:
                    device = frame['device_id']
                    send(sys.stdout, {'device': device})
                    public_key = get(sys.stdin)['public_key']
                    send(bridge.stdin, dict(id=2, command='companion_mode', public_key=public_key))
                if any(d['id'] == device and d.get('chat_public_key') == public_key for d in frame['devices']):
                    break
            driver = Path(__file__).with_name('test-agrippa-terminal.py')
            with child([sys.executable, str(driver), client], stdin=subprocess.PIPE, stdout=sys.stderr,
                       env=env, text=True) as terminal:
                send(terminal.stdin, dict(origin=origin, **creds))
                terminal.stdin.close()
                import select
                number = 2
                while terminal.poll() is None:
                    if not select.select([bridge.stdout], [], [], .2)[0]:
                        continue
                    frame = get(bridge.stdout)
                    if frame.get('event') != 'companion_request':
                        continue
                    number += 1
                    send(sys.stdout, {k: frame[k] for k in ('request_id', 'payload')})
                    reply = get(sys.stdin)
                    assert reply['request_id'] == frame['request_id']
                    send(bridge.stdin, dict(command='companion_reply', id=number, **reply))
                assert terminal.returncode == 0, 'Terminal test failed'
                assert number > 4


def controller(peer, command):
    io = dict(stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
    with child(command, **io) as linux:
        with child([peer, get(linux.stdout)['device']], **io) as swift:
            send(linux.stdin, get(swift.stdout))
            for raw in linux.stdout:
                send(swift.stdin, json.loads(raw))
                send(linux.stdin, get(swift.stdout))
            assert linux.wait(timeout=10) == 0, 'Linux fixture failed'
    print('PASS packaged Linux terminal and Swift desktop interoperability')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--linux', nargs=2, metavar=('CENTER', 'CLIENT'))
    parser.add_argument('--peer')
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.linux:
        with tempfile.TemporaryDirectory() as directory:
            linux_side(*args.linux, directory)
    elif args.peer and args.command:
        controller(args.peer, args.command)
    else:
        parser.error('Use --linux CENTER CLIENT or --peer SWIFT_EXECUTABLE command ...')
