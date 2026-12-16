"""Agrippa native-host contracts, with temporary homes and no external services."""
from __future__ import annotations

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import asyncio
import json
import os
from pathlib import Path
import queue
import secrets
import shutil
import subprocess
import sys
import threading

import httpx
import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from guardian_harness import runtime
from tests.guardian_harness.worker_launch import checkout_launcher, observer_command

SOURCE = Path(__file__).resolve().parents[2]
ROOT = SOURCE.parent
TOKEN = "synthetic-native-process-credential-00000000"


class Engine:
    methods = ("session.create", "prompt.submit", "guardian.configure")

    def __init__(self):
        self.closed = 0
        self.connections = 0

    async def handle_ws(self, ws):
        self.connections += 1
        await ws.accept()
        await ws.send_json({"jsonrpc": "2.0", "method": "event", "params": {"type": "gateway.ready"}})
        await ws.close()

    def close(self):
        self.closed += 1


def client(engine=None, host="127.0.0.1"):
    app = runtime.create_app(TOKEN, engine or Engine())
    app.state.bound_port = 8123
    return TestClient(app, base_url="http://127.0.0.1:8123", client=(host, 12345))


@pytest.mark.parametrize("headers,peer,allowed", [
    ({"Authorization": "Bearer " + TOKEN}, "127.0.0.1", True),
    ({}, "127.0.0.1", False),
    ({"Authorization": "Bearer wrong"}, "127.0.0.1", False),
    ({"Authorization": "Bearer " + TOKEN, "Host": "untrusted.invalid:8123"}, "127.0.0.1", False),
    ({"Authorization": "Bearer " + TOKEN, "Origin": "http://untrusted.invalid"}, "127.0.0.1", False),
    ({"Authorization": "Bearer " + TOKEN, "Origin": "http://127.0.0.1:8123"}, "127.0.0.1", True),
    ({"Authorization": "Bearer " + TOKEN, "Origin": "null"}, "127.0.0.1", False),
    ({"Authorization": "Bearer " + TOKEN, "Host": "127.0.0.1:8124"}, "127.0.0.1", False),
    ({"Authorization": "Bearer " + TOKEN, "X-Forwarded-For": "127.0.0.1"}, "192.0.2.1", False),
])
def test_native_api_authority_is_process_local(headers, peer, allowed):
    with client(host=peer) as http:
        response = http.get("/api/runtime", headers=headers)
        assert response.status_code == (200 if allowed else 403)
        assert response.headers["cache-control"] == "no-store"
        assert TOKEN not in response.text


def test_only_native_api_is_mounted_and_rejected_ws_never_reaches_core():
    engine = Engine()
    with client(engine) as http:
        info = http.get("/api/runtime", headers={"Authorization": "Bearer " + TOKEN}).json()
        assert info["product"] == "agrippa" and info["api_version"] == runtime.API_VERSION
        assert info["rpc_protocol"] == "tui-jsonrpc" and info["websocket_path"] == runtime.WS_PATH
        assert info["features"]["execution_context_fork"] is False
        assert info["methods"] == sorted(engine.methods)
        assert http.get("/api/runtime?token=" + TOKEN).status_code == 403
        for path in ["/", "/docs", "/openapi.json", "/api/pty", "/api/config", "/api/actions"]:
            assert http.get(path).status_code == 404
        for suffix, headers in [("", {}), ("?token=wrong", {}), ("?token=" + TOKEN, {"Origin": "http://untrusted.invalid"})]:
            with pytest.raises(WebSocketDisconnect):
                with http.websocket_connect("ws://127.0.0.1:8123/api/ws" + suffix, headers=headers):
                    pytest.fail("unauthorized socket accepted")
        assert engine.connections == 0
        with http.websocket_connect("ws://127.0.0.1:8123/api/ws?token=" + TOKEN) as ws:
            assert ws.receive_json()["params"]["type"] == "gateway.ready"
        assert engine.connections == 1
    assert engine.closed == 1


def launch_env(monkeypatch, tmp_path):
    monkeypatch.setenv("GUARDIAN_HARNESS", "1")
    monkeypatch.setenv("GUARDIAN_HARNESS_HOME", str(tmp_path))
    monkeypatch.setenv("AGRIPPA_HOME", str(tmp_path))
    monkeypatch.setenv("AGRIPPA_RUNTIME_TOKEN", TOKEN)
    return ["runtime", "--parent-pid", str(os.getppid())]


def test_entry_requires_native_ownership_and_consumes_private_credential(monkeypatch, tmp_path):
    args = launch_env(monkeypatch, tmp_path)
    launch = runtime.parse_launch(args)
    assert launch.port == 0 and launch.token == TOKEN and TOKEN not in repr(launch)
    assert "AGRIPPA_RUNTIME_TOKEN" not in os.environ
    for extra in [["--host", "0.0.0.0"], ["--port", "65536"], ["--port", "-1"], ["--parent-pid", "1"]]:
        launch_env(monkeypatch, tmp_path)
        with pytest.raises(SystemExit):
            runtime.parse_launch(args + extra)
    for variable, value in [("AGRIPPA_HOME", str(tmp_path / "other")), ("GUARDIAN_HARNESS", "0"),
                            ("GUARDIAN_HARNESS_HOME", "relative"), ("AGRIPPA_RUNTIME_TOKEN", "")]:
        launch_env(monkeypatch, tmp_path)
        monkeypatch.setenv(variable, value)
        with pytest.raises(SystemExit):
            runtime.parse_launch(args)
    launch_env(monkeypatch, tmp_path)
    with pytest.raises(SystemExit):
        runtime.parse_launch(["serve", "--parent-pid", str(os.getppid())])


def test_native_core_env_reload_never_uses_checkout_secret_fallback(monkeypatch, tmp_path):
    from agrippa_cli.env_loader import load_agrippa_dotenv
    home = tmp_path / "home"; home.mkdir()
    unrelated = tmp_path / "checkout.env"
    unrelated.write_text("AGRIPPA_FIXTURE_CHECKOUT_SECRET=synthetic-only\n")
    monkeypatch.delenv("AGRIPPA_FIXTURE_CHECKOUT_SECRET", raising=False)
    monkeypatch.setenv("GUARDIAN_HARNESS", "1")
    monkeypatch.setenv("AGRIPPA_HOME", str(home))
    assert unrelated not in load_agrippa_dotenv(agrippa_home=home, project_env=unrelated, load_external_secrets=False)
    assert "AGRIPPA_FIXTURE_CHECKOUT_SECRET" not in os.environ
    monkeypatch.delenv("GUARDIAN_HARNESS")
    load_agrippa_dotenv(agrippa_home=home, project_env=unrelated, load_external_secrets=False)
    assert os.environ["AGRIPPA_FIXTURE_CHECKOUT_SECRET"] == "synthetic-only"


def _environment(home, token):
    return {"HOME": str(home), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "C.UTF-8", "TZ": "UTC",
            "GUARDIAN_HARNESS_HOME": str(home), "AGRIPPA_HOME": str(home), "GUARDIAN_HARNESS": "1",
            "AGRIPPA_RUNTIME_TOKEN": token, "PYTHONUNBUFFERED": "1", "PYTHONNOUSERSITE": "1",
            "PYTHONPATH": str(SOURCE)}


@contextmanager
def running_runtime(tmp_path, *, config=None, process_observer=None, provider_fixture=False, bundle=None):
    home = tmp_path / "private-home"; home.mkdir(mode=0o700, exist_ok=True)
    (home / "config.yaml").write_text(json.dumps(config or {"model": {"provider": "custom", "default": "synthetic-model", "base_url": "http://127.0.0.1:9/v1"}, "approvals": {"mode": "manual"}}))
    token = secrets.token_urlsafe(32)
    log = home / "stderr.log"
    env = _environment(home, token)
    if provider_fixture:
        env["GUARDIAN_HARNESS_TEST_API_KEY"] = "synthetic-not-secret"
    with log.open("w") as stderr:
        proc = subprocess.Popen([*observer_command(env, bundle), "runtime", "--port", "0", "--parent-pid", str(os.getpid())],
                                cwd=tmp_path, env=env, stdout=subprocess.PIPE,
                                stderr=stderr, text=True)
        lines = queue.Queue()
        def read_output():
            for line in proc.stdout:
                lines.put(line)
            lines.put("")  # An early crash must fail immediately, not time out as silence.
        reader = threading.Thread(target=read_output, daemon=True)
        reader.start()
        try:
            # No boot logs, credentials or dashboard banners on the private wire.
            line = lines.get(timeout=60).strip()
            assert line.startswith("AGRIPPA_RUNTIME_READY version=1 port="), line
            port = int(line.rsplit("=", 1)[1])
            if process_observer is not None:
                process_observer(proc)
            yield home, token, port
        except Exception:
            pytest.fail(f"Agrippa runtime failed: exit={proc.poll()}, diagnostics={log.read_text()[-4000:]}")
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=20)
            except subprocess.TimeoutExpired:
                proc.kill(); proc.wait(timeout=5)
                pytest.fail("Agrippa did not shut down within the graceful exit budget")
            finally:
                reader.join(timeout=2)
                proc.stdout.close()
    assert token not in log.read_text()
    violations = home / "fixture-violations.log"
    assert not violations.exists(), violations.read_text() if violations.exists() else ""
    # Skill sync legitimately copies GitHub's references/auth.md. Credential
    # persistence is the runtime auth store, not every documentation basename.
    assert not list(home.glob("auth.*"))
    assert not list(home.rglob("auth.json*"))


def test_real_entry_without_cli_dashboard_or_external_connections(tmp_path):
    with running_runtime(tmp_path) as (_, token, port):
        with httpx.Client(base_url=f"http://127.0.0.1:{port}", trust_env=False, timeout=10) as http:
            assert http.get("/api/runtime").status_code == 403
            response = http.get("/api/runtime", headers={"Authorization": "Bearer " + token})
            assert response.status_code == 200
            info = response.json()
            assert {"session.create", "prompt.submit", "guardian.configure", "guardian.takeover"} <= set(info["methods"])
            assert http.get("/api/pty").status_code == 404
        from websockets.sync.client import connect
        with connect(f"ws://127.0.0.1:{port}/api/ws?token={token}", proxy=None, open_timeout=10) as ws:
            ready = json.loads(ws.recv(timeout=20))
            assert ready["params"]["type"] == "gateway.ready"
            for number, method, expected in [(71, "gateway.ping", {"ok": True}),
                                             (72, "guardian.disconnect", {"status": "disconnected"})]:
                ws.send(json.dumps({"jsonrpc": "2.0", "id": number, "method": method, "params": {}}))
                while True:
                    frame = json.loads(ws.recv(timeout=10))
                    if frame.get("id") == number:
                        assert expected.items() <= frame["result"].items()
                        break


@pytest.mark.macos_only
def test_native_manifest_websocket_rpc_and_rejection_paths(tmp_path):
    native = ROOT / "native/macos"
    binary = tmp_path / "native-runtime-client"
    compiler = shutil.which("swiftc")
    assert compiler, "Native runtime regression requires swiftc"
    result = subprocess.run([
        compiler, "-parse-as-library", "-D", "GUARDIAN_MODE_TESTS",
        "-framework", "AppKit", "-framework", "Security", "-framework", "WebKit", "-framework", "UserNotifications",
        *[str(native / name) for name in (
            "PastedFiles.swift", "ProjectTerminal.swift", "ProjectBrowser.swift", "GuardianApp.swift", "AgrippaHarness.swift", "AgrippaGateway.swift", "GuardianMode.swift",
            "ConversationStore.swift", "ManagedConversation.swift", "DesktopStore.swift", "CredentialVault.swift", "AgrippaConnection.swift", "CompanionProtocol.swift", "CompanionHost.swift",
            "tests/AgrippaRuntimeClientTests.swift")], "-o", str(binary),
    ], capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr

    def invoke(port, token, fail=False):
        result = subprocess.run([str(binary)], input=json.dumps({"port": port, "token": token, "expectFailure": fail}),
                                capture_output=True, text=True, timeout=60)
        assert result.returncode == 0, result.stdout + result.stderr
        assert "Agrippa native runtime client: passed" in result.stdout

    with running_runtime(tmp_path) as (_, token, port):
        invoke(port, token)
        invoke(port, "synthetic-wrong-credential", fail=True)

    # The HTTP fixture is only for rejection: it must never get a WebSocket
    # upgrade or a redirected credential-bearing follow-up request.
    requests = []
    class Incompatible(BaseHTTPRequestHandler):
        mode = "incompatible"
        def do_GET(self):
            requests.append(self.path)
            if self.mode == "redirect":
                self.send_response(302)
                self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/credential-sink")
                self.end_headers()
            else:
                body = json.dumps({"product": "agrippa", "api_version": 2, "rpc_protocol": "tui-jsonrpc", "websocket_path": "/api/ws"}).encode()
                self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers(); self.wfile.write(body)
        def log_message(self, *args):
            pass
    server = ThreadingHTTPServer(("127.0.0.1", 0), Incompatible)
    thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
    try:
        invoke(server.server_port, TOKEN, fail=True)
        Incompatible.mode = "redirect"
        invoke(server.server_port, TOKEN, fail=True)
        assert requests == ["/api/runtime", "/api/runtime"]
    finally:
        server.shutdown(); server.server_close(); thread.join(timeout=5)


def test_parent_reparenting_requests_graceful_exit(monkeypatch):
    parent = os.getppid()
    observed = iter([parent, parent + 1])
    monkeypatch.setattr(runtime.os, "getppid", lambda: next(observed))
    class Server:
        should_exit = False
    server = Server()
    asyncio.run(asyncio.wait_for(runtime._watch_parent(server, parent), timeout=5))
    assert server.should_exit


def test_desktop_launcher_help_does_not_hydrate_or_start(tmp_path):
    command = checkout_launcher(tmp_path / "desktop")
    home = tmp_path / "empty-home"
    home.mkdir(mode=0o700)
    result = subprocess.run([*command, "--help"], cwd=tmp_path, env=_environment(home, TOKEN),
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    assert "Agrippa private native runtime" in result.stdout and "runtime" in result.stdout
    assert not list(home.iterdir())


@pytest.mark.macos_only
def test_production_launcher_help_does_not_hydrate_or_start(tmp_path):
    bundle = tmp_path / "bundle"; bundle.mkdir()
    (bundle / "source").symlink_to(SOURCE, target_is_directory=True)
    (bundle / "venv").symlink_to(Path(sys.executable).absolute().parent.parent, target_is_directory=True)
    launcher = bundle / "guardian-harness"
    shutil.copy(ROOT / "native/macos/guardian-harness", launcher)
    launcher.chmod(0o700)
    home = tmp_path / "empty-home"; home.mkdir(mode=0o700)
    result = subprocess.run([str(launcher), "--help"], cwd=tmp_path, env=_environment(home, TOKEN),
                            capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stderr
    assert "Agrippa private native runtime" in result.stdout and "runtime" in result.stdout
    assert not list(home.iterdir())
