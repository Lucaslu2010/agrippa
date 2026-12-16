#!/usr/bin/env python3
"""Drive a private pseudo terminal using only the disposable portal fixture."""
import json
import os
import pty
import re
import select
import signal
import sys
import time

def visible_text(raw):
    # Console hosts can advance the cursor instead of printing a trailing space.
    return re.sub(rb'\x1b\[[0-9;?]*[ -/]*[@-~]', b'', raw.replace(b'\x1b[1C', b' '))


def exercise(binary, data, zh):
    pid, fd = pty.fork()
    if pid == 0:
        os.execv(binary, [binary, 'chat', '--zh' if zh else '--en', '--server', data['origin']])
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
            if b'\x1b' in buffer:
                buffer[:] = visible_text(buffer)
        del buffer[:buffer.index(marker) + len(marker)]
        print("Received", marker.decode(), flush=True)
    def enter(value):
        time.sleep(0.12)
        os.write(fd, (value + '\r').encode())
    try:
        menu = '编号 · 回车刷新 · q 退出 > ' if zh else 'q to quit > '
        wait('用户名 > ' if zh else 'Username > ')
        enter(data['username'])
        wait('账户密码（隐藏输入）> ' if zh else 'password (hidden) > ')
        enter(data['password'])
        wait('周五的产品演示')
        wait(menu)
        enter('1')
        wait('周五只有 15 分钟，演示怎么安排？')
        wait('原会话不变。' if zh else 'original stays unchanged.')
        wait('\n> ')
        enter('/older')
        wait('已是最早内容' if zh else 'Start of history')
        wait('\n> ')
        enter('')
        wait('周五只有 15 分钟，演示怎么安排？')
        wait('\n> ')
        for message in (['先写开场', '再加一个话题'] if zh else ['Demo opening', 'Add a topic']):
            enter(message)
            wait('Agrippa received · ' + message)
            wait('\n> ')
        enter('/list')
        wait(menu)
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
        screen = visible_text(transcript)
        assert data['password'].encode() not in screen
        assert b'NOT_FOR_COMPANION' not in screen
        output = screen.decode('utf-8', errors='replace').replace('\r', '')
        for author in ('你' if zh else 'You', 'Agrippa'):
            assert re.search(rf'\n{author}\s*· [^\n]*\d[^\n]*\n', output), f'Missing local time for {author}'
        print('PASS terminal sign-in, automatic desktop selection, read, older, refresh, continue, reply, list and exit',
              'zh' if zh else 'en')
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
    exercise(sys.argv[1], json.load(sys.stdin), '--zh' in sys.argv[2:])
