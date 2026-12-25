"""Exercise the packaged agent in a disposable PTY with a loopback tool-calling model."""
import argparse
import json
import os
from pathlib import Path
import queue
import re
import subprocess
import sys
import tempfile
import threading
import time

DESKTOP = Path(__file__).resolve().parents[1] / 'native/desktop'


def terminal(command, project, env, runtime):
    if os.name == 'nt':
        sys.path.insert(0, str(runtime / 'packages'))
        from winpty import PtyProcess
        proc = PtyProcess.spawn(command, cwd=str(project), env=env, dimensions=(28, 96))

        def finish():
            deadline = time.monotonic() + 20
            while proc.isalive() and time.monotonic() < deadline:
                time.sleep(0.1)
            if proc.isalive():
                proc.close()
                raise AssertionError('Terminal did not exit')
            assert proc.exitstatus == 0

        return lambda: proc.read(16384), proc.write, finish

    import pty
    import termios
    master, slave = pty.openpty()
    termios.tcsetwinsize(slave, (28, 96))
    proc = subprocess.Popen(command, cwd=project, env=env, stdin=slave, stdout=slave, stderr=slave)
    os.close(slave)

    def finish():
        try:
            assert proc.wait(timeout=20) == 0
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)
            os.close(master)

    return lambda: os.read(master, 65536).decode(errors='replace'), lambda s: os.write(master, s.encode()), finish


def test(cli, runtime, setup):
    with tempfile.TemporaryDirectory() as temp:
        base = Path(temp).resolve()
        profile, project = base / 'profile', base / 'project'
        project.mkdir()
        fixture = DESKTOP / 'tests/terminal-model.cjs'
        env = dict(os.environ, AGRIPPA_TUI_HOME=str(profile))
        seed = ['node', fixture, profile / 'profiles/local']
        if runtime:
            env['AGRIPPA_TUI_RUNTIME'] = str(runtime)
            if os.name == 'nt':
                seed.extend([runtime / 'python/python.exe', runtime / 'launch.py'])
        command = [str(cli.resolve())] if cli else ['node', str(DESKTOP / 'tui/main.cjs'), '/tmp/device', 'dev']
        model = subprocess.Popen(seed, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        events = queue.Queue()

        def pump():
            try:
                while data := read():
                    events.put(data)
            except (OSError, EOFError):
                pass
            finally:
                events.put(None)

        def step(keys, expected, timeout=15):
            if keys:
                write(keys)
            end = time.monotonic() + timeout
            output = ''
            while time.monotonic() < end:
                try:
                    chunk = events.get(timeout=0.25)
                except queue.Empty:
                    continue
                if chunk is None:
                    break
                output += chunk
                screen = re.sub(r'\x1b\[[?;0-9]*[ -/]*[@-~]', '', output)
                if expected in screen:
                    print('PASS', expected, flush=True)
                    return
            raise AssertionError((expected, output[-1400:]))

        try:
            endpoint = model.stdout.readline().strip()
            assert endpoint.startswith('http://127.0.0.1:')
            read, write, finish = terminal(command, project, env, runtime)
            threading.Thread(target=pump, daemon=True).start()
            try:
                step('', 'Choose a provider')
                if setup:
                    step('/setup\r', 'Install the pinned')
                    step('\x1b[B\r', 'Agent runtime ready', 300)
                step('/settings\r', 'Reasoning effort')
                step('\r', 'OpenAI compatible')
                step('\r', 'Provider name')
                step('\r', 'API endpoint')
                step('\x15' + endpoint + '\r', 'API key')
                step('\r', 'fixture-small')
                step('\r', 'Model changed')
                step('Use tools to create a file\r', 'Choose file contents', 240)
                step('\x1b[B\r', 'Verified file 5', 180)
                assert (project / 'proof.txt').read_text() == 'Second\n'
                # Deltas can arrive before the host confirms the completed turn.
                deadline = time.monotonic() + 15
                while time.monotonic() < deadline:
                    saved = json.loads((profile / 'desktop.json').read_text(encoding='utf-8'))
                    if saved['profiles']['local']['conversationIntents'][-1]['status'] == 'complete':
                        break
                    time.sleep(0.05)
                else:
                    raise AssertionError('Missing completion receipt')
                tools = [a for a in saved['profiles']['local']['activities'] if a['tool'] == 'write_file']
                assert len(tools) == 1 and tools[0]['subject'] == 'proof.txt' and tools[0]['messageID']
                step('/files\r', 'Files  1/')
                step('\r', 'Quote lines')
                step('\r', 'Second')
                step('\r', 'Ask Agrippa')
                step('/appearance light\r', 'Color theme · light')
                step('/read proof.txt\r', 'Second')
                step('\r', 'Ask Agrippa')
                write('/quit\r')
            except BaseException:
                write('\x03')
                raise
            finally:
                finish()
        finally:
            model.stdin.close()
            model.wait(timeout=10)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('cli', type=Path, nargs='?')
    parser.add_argument('--runtime', type=Path)
    parser.add_argument('--setup', action='store_true')
    options = parser.parse_args()
    test(options.cli, options.runtime, options.setup)
