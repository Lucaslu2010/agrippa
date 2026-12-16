import json
import os
from pathlib import Path
import signal
import sys
import threading
import time


def shell_environment():
    names = {
        "HOME", "USER", "LOGNAME", "SHELL", "PATH", "TMPDIR", "TMP", "TEMP", "LANG", "TZ",
        "SYSTEMROOT", "WINDIR", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
        "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "COMMONPROGRAMFILES", "COMSPEC",
        "PSMODULEPATH", "PATHEXT", "COMPUTERNAME", "USERNAME", "USERDOMAIN", "PROCESSOR_ARCHITECTURE",
        "DISPLAY", "WAYLAND_DISPLAY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "SSH_AUTH_SOCK",
    }
    env = {k: v for k, v in os.environ.items() if k.upper() in names or k.startswith("LC_")}
    env.setdefault("LANG", "en_US.UTF-8")
    env.update(TERM="xterm-256color", COLORTERM="truecolor", TERM_PROGRAM="Agrippa")
    if sys.platform == "darwin":
        env["PATH"] = ":".join(dict.fromkeys([*env.get("PATH", os.defpath).split(":"), "/opt/homebrew/bin", "/usr/local/bin"]))
    return env


def send_output(data):
    view = memoryview(data)
    while view:
        view = view[os.write(1, view):]


class UnixShell:
    def __init__(self):
        import pty
        env = shell_environment()
        shell = env.get("SHELL", "")
        if not os.path.isabs(shell) or not os.access(shell, os.X_OK):
            shell = "/bin/zsh" if sys.platform == "darwin" else "/bin/sh"
        self.pid, self.fd = pty.fork()
        if not self.pid:
            try:
                os.execve(shell, [shell, "-i"], env)
            except OSError:
                os._exit(126)
        self.resize(24, 80)

    def resize(self, rows, cols):
        import fcntl
        import struct
        import termios
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def write(self, data):
        view = memoryview(data.encode("utf-8"))
        while view:
            view = view[os.write(self.fd, view):]

    def close(self):
        try:
            foreground = os.tcgetpgrp(self.fd)
            if foreground > 0 and foreground != self.pid and foreground != os.getpgrp():
                os.killpg(foreground, signal.SIGHUP)
        except OSError:
            pass
        try:
            os.kill(self.pid, signal.SIGHUP)
        except ProcessLookupError:
            pass

    def pump(self):
        import errno
        try:
            while data := os.read(self.fd, 32768):
                send_output(data)
        except OSError as err:
            if err.errno != errno.EIO:
                raise
        finally:
            os.close(self.fd)
        code = os.waitstatus_to_exitcode(os.waitpid(self.pid, 0)[1])
        return 128 - code if code < 0 else code


class WindowsShell:
    def __init__(self):
        from winpty import PtyProcess
        env = shell_environment()
        system = Path(os.environ["SystemRoot"]) / "System32"
        shell = system / "WindowsPowerShell" / "v1.0" / "powershell.exe"
        cmd = [str(shell), "-NoLogo"] if shell.exists() else [str(system / "cmd.exe")]
        self.proc = PtyProcess.spawn(cmd, cwd=os.getcwd(), env=env, dimensions=(24, 80))
        self.pid = self.proc.pid

    def resize(self, rows, cols):
        self.proc.setwinsize(rows, cols)

    def write(self, data):
        self.proc.write(data)

    def close(self):
        self.proc.close()

    def pump(self):
        try:
            while data := self.proc.read(8192):
                send_output(data.encode("utf-8", "replace"))
        except EOFError:
            pass
        return self.proc.exitstatus or 0


def stop(shell):
    try:
        import psutil
    except ImportError:
        shell.close()
        return
    try:
        leader = psutil.Process(shell.pid)
        children = leader.children(recursive=True)
    except (psutil.Error, OSError):
        shell.close()
        return
    if children:
        for child in reversed(children):
            try:
                child.terminate()
            except psutil.Error:
                pass
        _, left = psutil.wait_procs(children, timeout=0.25)
        for child in left:
            try:
                child.kill()
            except psutil.Error:
                pass
    shell.close()
    time.sleep(0.25)
    try:
        leader.kill()
    except psutil.Error:
        pass


def control(shell):
    buf = bytearray()
    try:
        while data := os.read(0, 65536):
            buf.extend(data)
            while b"\n" in buf:
                line, _, buf = buf.partition(b"\n")
                message = json.loads(line)
                op = message["op"]
                if op == "write":
                    shell.write(message["data"])
                elif op == "interrupt":
                    shell.write("\x03")
                elif op == "resize":
                    shell.resize(message["rows"], message["cols"])
                elif op == "close":
                    return
            if len(buf) > 512 * 1024:
                break
    finally:
        stop(shell)


def main():
    root = Path(__file__).resolve().parent
    for name in ("packages", "python-site-packages"):
        library = root / name
        if library.is_dir():
            sys.path.insert(0, str(library))
            break
    else:
        venv = Path(sys.executable).parent.parent
        if (venv / "pyvenv.cfg").is_file():
            version = "python%d.%d" % sys.version_info[:2]
            sys.path.append(str(venv / "lib" / version / "site-packages"))
    shell = WindowsShell() if os.name == "nt" else UnixShell()
    threading.Thread(target=control, args=(shell,), daemon=True).start()
    try:
        return shell.pump()
    except BrokenPipeError:
        stop(shell)
        return 1


if __name__ == "__main__":
    sys.exit(main())
