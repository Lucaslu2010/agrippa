"""Test-only process boundary: fail on legacy assembly or external sockets.

Runs the actual production bootstrap/core, not a replacement server. No runtime
flag or production escape hatch is added for this instrumentation.
"""
import importlib.abc
import ipaddress
import os
from pathlib import Path
import socket
import sys
import traceback


def violation(message):
    # Record even if a third-party optional import swallows the exception.
    with (Path(os.environ["AGRIPPA_HOME"]) / "fixture-violations.log").open("a") as log:
        log.write(message + "\n" + "".join(traceback.format_stack(limit=35)))
    raise AssertionError(message)


class NoLegacyAssembly(importlib.abc.MetaPathFinder):
    def find_spec(self, fullname, path=None, target=None):
        if fullname in {"agrippa_cli.main", "agrippa_cli.web_server"}:
            violation("Agrippa imported legacy host assembly")


sys.meta_path.insert(0, NoLegacyAssembly())
real_connect = socket.socket.connect
real_resolve = socket.getaddrinfo


def local_host(host):
    if host in {"localhost", "127.0.0.1", "::1", None}:
        return
    try:
        if ipaddress.ip_address(host).is_loopback:
            return
    except ValueError:
        pass
    violation("External connection attempted in the runtime fixture")


def connect(sock, address):
    if isinstance(address, tuple):
        local_host(address[0])
    return real_connect(sock, address)


def resolve(host, *args, **kwargs):
    local_host(host)
    return real_resolve(host, *args, **kwargs)


socket.socket.connect = connect
socket.getaddrinfo = resolve

# Optional diagnostics for the synthetic distributed fixture only. The public
# RPC must still sanitize errors; never add a production exception-echo switch.
if os.environ.get('AGRIPPA_FIXTURE_TRACE') == '1':
    import threading
    def trace(frame, event, arg):
        if frame.f_globals.get('__name__') not in {'guardian_harness.lifecycle', 'guardian_harness.conversations'}:
            return None
        if event == 'exception':
            with (Path(os.environ['AGRIPPA_HOME']) / 'fixture-errors.log').open('a') as log:
                log.write(f'{frame.f_code.co_name}:{frame.f_lineno}: {arg[0].__name__}: {arg[1]}\n')
        return trace
    threading.settrace(trace)

from guardian_harness.bootstrap import main
main()
