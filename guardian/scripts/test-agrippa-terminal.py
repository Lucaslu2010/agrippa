#!/usr/bin/env python3
"""Drive a private pseudo terminal using only the disposable portal fixture."""
import json
import os
import pty
import select
import signal
import sys
import time

def exercise(binary, data):
    pid, fd = pty.fork()
    if pid == 0:
        os.execv(binary, [binary, 'chat', '--en', '--server', data['origin']])
    transcript, buffer = bytearray(), bytearray()
    def wait(marker):
        marker = marker.encode()
        deadline = time.monotonic() + 20
        while marker not in buffer:
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
                raise AssertionError('Terminal timeout while waiting for ' + marker.decode())
            block = os.read(fd, 16384)
            if not block:
                raise AssertionError('Terminal closed before ' + marker.decode())
            transcript.extend(block)
            buffer.extend(block)
        del buffer[:buffer.index(marker) + len(marker)]
        print("Received", marker.decode(), flush=True)
    def enter(value):
        time.sleep(0.12)
        os.write(fd, (value + '\n').encode())
    try:
        wait('Username > ')
        enter(data['username'])
        wait('password (hidden) > ')
        enter(data['password'])
        wait('Studio Mac')
        wait('q quit > ')
        enter('1')
        wait('code (hidden) > ')
        enter(data['code'])
        wait('周五的产品演示')
        wait('q to quit > ')
        enter('1')
        wait('周五只有 15 分钟，演示怎么安排？')
        wait('original stays unchanged.')
        wait('\n> ')
        enter('Demo opening')
        wait('Agrippa received · Demo opening')
        wait('\n> ')
        enter('Add a topic')
        wait('Agrippa received · Add a topic')
        wait('\n> ')
        enter('/list')
        wait('q to quit > ')
        enter('q')
        # Some macOS PTYs hold the child in exit until the master drains.
        deadline = time.monotonic() + 9
        while time.monotonic() < deadline:
            ended, status = os.waitpid(pid, os.WNOHANG)
            if ended:
                pid = None
                assert os.waitstatus_to_exitcode(status) == 0
                break
            if select.select([fd], [], [], .1)[0]:
                try:
                    block = os.read(fd, 16384)
                except OSError:
                    block = b''
                if block:
                    transcript.extend(block)
                else:
                    os.close(fd)
                    fd = None
                    break
        if pid and fd is None:
            ended, status = os.waitpid(pid, 0)
            pid = None
            assert os.waitstatus_to_exitcode(status) == 0
        assert pid is None
        assert data['password'].encode() not in transcript
        assert data['code'].encode() not in transcript
        assert b'NOT_FOR_COMPANION' not in transcript
        print('PASS terminal prompts, pairing, read, continue, reply, list and exit')
    finally:
        if fd is not None:
            os.close(fd)
        if pid:
            try:
                os.kill(pid, signal.SIGTERM)
                os.waitpid(pid, 0)
            except ProcessLookupError:
                pass

if __name__ == '__main__':
    exercise(sys.argv[1], json.load(sys.stdin))
