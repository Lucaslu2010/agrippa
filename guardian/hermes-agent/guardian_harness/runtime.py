"""Agrippa's private native host, not the Hermes CLI/dashboard assembly.

Only the process-owned loopback API is mounted. The execution/approval/session
protocol remains the existing core's JSON-RPC dispatcher and WebSocket transport.
"""
from __future__ import annotations

import argparse
import asyncio
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
import hmac
import ipaddress
import os
from pathlib import Path
import socket
import sys
from urllib.parse import urlsplit

API_VERSION = 1
READY_PREFIX = "AGRIPPA_RUNTIME_READY"
WS_PATH = "/api/ws"
# Preserve the existing gateway's base64 attachment envelope capacity.
MAX_WS_BYTES = 384 * 1024 * 1024


@dataclass(frozen=True)
class Launch:
    port: int
    parent_pid: int
    token: str = field(repr=False)


def parse_launch(argv=None) -> Launch:
    parser = argparse.ArgumentParser(prog="agrippa-harness", description="Agrippa private native runtime")
    parser.add_argument("command", choices=["runtime"])
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--parent-pid", type=int, required=True)
    args = parser.parse_args(argv)
    if not 0 <= args.port <= 65535 or args.parent_pid <= 1 or args.parent_pid != os.getppid():
        parser.error("invalid private runtime port or parent identity")
    home = os.environ.get("GUARDIAN_HARNESS_HOME", "")
    if (os.environ.get("GUARDIAN_HARNESS") != "1" or not home or not Path(home).is_absolute()
            or os.environ.get("HERMES_HOME") != home):
        parser.error("the native app must supply an explicit private runtime home")
    token = os.environ.pop("AGRIPPA_RUNTIME_TOKEN", "")
    if not 32 <= len(token) <= 256 or not all(c.isascii() and (c.isalnum() or c in "-_") for c in token):
        parser.error("the native app must supply a process credential")
    return Launch(args.port, args.parent_pid, token)


def _allowed_peer(connection, port: int) -> bool:
    """No forwarded-header trust, DNS rebinding, or cross-origin native API use."""
    try:
        if not ipaddress.ip_address(connection.client.host).is_loopback:
            return False
    except (ValueError, AttributeError):
        return False
    authorities = {f"127.0.0.1:{port}", f"localhost:{port}"}
    if connection.headers.get("host", "") not in authorities:
        return False
    origin = connection.headers.get("origin")
    if origin is not None:
        try:
            parsed = urlsplit(origin)
            if (parsed.scheme != "http" or parsed.netloc not in authorities or parsed.path
                    or parsed.query or parsed.fragment or parsed.username or parsed.password):
                return False
        except ValueError:
            return False
    return True


def create_app(token: str, engine):
    # Existing bundled dependencies only: no lazy installer or dashboard import.
    from starlette.applications import Starlette
    from starlette.responses import JSONResponse
    from starlette.routing import Route, WebSocketRoute

    def authenticated(connection, *, websocket=False):
        if not _allowed_peer(connection, app.state.bound_port):
            return False
        supplied = connection.headers.get("authorization", "")
        expected = "Bearer " + token
        if websocket and not supplied:
            supplied = "Bearer " + connection.query_params.get("token", "")
        # compare_digest(str, str) requires ASCII; hostile headers must not 500.
        return supplied.isascii() and hmac.compare_digest(supplied, expected)

    async def info(request):
        if not authenticated(request):
            return JSONResponse({"error": "Unauthorized native runtime client"}, status_code=403,
                                headers={"Cache-Control": "no-store"})
        return JSONResponse({
            "product": "agrippa", "api_version": API_VERSION,
            "rpc_protocol": "tui-jsonrpc", "websocket_path": WS_PATH,
            "features": {"execution_context_fork": all(
                'agrippa.conversation.' + name in engine.methods
                for name in ('open', 'hatch', 'operation', 'submit', 'cancel', 'summary.attach', 'sync'))},
            "methods": sorted(engine.methods),
        }, headers={"Cache-Control": "no-store"})

    async def websocket(ws):
        if not authenticated(ws, websocket=True):
            await ws.close(code=4403)
            return
        # Do not mint an account identity from client params. Agrippa account
        # configuration remains transport-scoped inside the existing dispatcher.
        await engine.handle_ws(ws)

    @asynccontextmanager
    async def lifespan(app):
        try:
            yield
        finally:
            await asyncio.to_thread(engine.close)

    app = Starlette(routes=[Route("/api/runtime", info), WebSocketRoute(WS_PATH, websocket)], lifespan=lifespan)
    app.state.bound_port = 0
    return app


async def _watch_parent(server, parent_pid: int):
    if os.name == 'nt':
        # Windows retains the creator's PID even after exit. Wait on the actual
        # process handle so PID recycling cannot keep the runtime alive.
        import _winapi
        try:
            handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, parent_pid)
            try:
                while not server.should_exit:
                    if _winapi.WaitForSingleObject(handle, 0) != _winapi.WAIT_TIMEOUT:
                        server.should_exit = True
                        break
                    await asyncio.sleep(0.5)
            finally:
                _winapi.CloseHandle(handle)
        except OSError:
            server.should_exit = True
        return
    # Reparenting is the signal, not PID existence or an argv/process scan. PID
    # reuse cannot turn an orphan into an owned runtime again.
    while not server.should_exit:
        if os.getppid() != parent_pid:
            server.should_exit = True
            return
        await asyncio.sleep(0.5)


def run(launch: Launch) -> None:
    import uvicorn
    from guardian_harness.runtime_engine import prepare_engine

    # Capture the private stdout before importing the core redirects sys.stdout.
    native_stdout = sys.stdout
    engine = prepare_engine()
    app = create_app(launch.token, engine)
    config = uvicorn.Config(app, host="127.0.0.1", port=launch.port, log_level="warning",
                            access_log=False, proxy_headers=False, server_header=False,
                            ws_ping_interval=None, ws_ping_timeout=None, ws_max_size=MAX_WS_BYTES,
                            timeout_graceful_shutdown=5, lifespan="on")
    server = uvicorn.Server(config)

    async def serve():
        watchdog = None
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            # Hold the bound descriptor through startup: ephemeral port selection
            # has no close/rebind race and never binds to a public interface.
            listener.bind(("127.0.0.1", launch.port))
            listener.listen(128)
            listener.setblocking(False)
            port = listener.getsockname()[1]
            app.state.bound_port = port
            if not config.loaded:
                config.load()
            server.lifespan = config.lifespan_class(config)
            with server.capture_signals():
                try:
                    await server.startup(sockets=[listener])
                    if not server.started or server.should_exit:
                        return
                    # Announce no URL/token, after successful app startup and bind.
                    native_stdout.write(f"{READY_PREFIX} version={API_VERSION} port={port}\n")
                    native_stdout.flush()
                    watchdog = asyncio.create_task(_watch_parent(server, launch.parent_pid))
                    engine.start_discovery()
                    await server.main_loop()
                finally:
                    server.should_exit = True
                    if watchdog is not None:
                        await watchdog
                    if server.started:
                        await server.shutdown(sockets=[listener])

    try:
        asyncio.run(serve())
    finally:
        # Also cover bind/config/startup failure before ASGI lifespan took over.
        engine.close()
