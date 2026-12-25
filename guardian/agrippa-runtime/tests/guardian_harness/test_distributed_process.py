"""Real local central, helper, and bundled-bootstrap takeover acceptance test.

No production service, user profile, credentials, or external model is used.
Run through scripts/run_tests.sh; this deliberately waits for the actual lease.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import sqlite3
import threading
import time
import urllib.request
from http.server import HTTPServer

import yaml
from websockets.asyncio.client import connect

from tests.agent.test_api_content_sidecar import _MockHandler, _tc_resp, _text_resp
from tests.guardian_harness.worker_launch import checkout_launcher, observer_command

SOURCE = Path(__file__).resolve().parents[2]
ROOT = SOURCE.parent


class LocalModel(_MockHandler):
    captured_requests = []
    response_queue = []

    def do_GET(self):
        body = json.dumps({'fixture-registry': {'id': 'fixture-registry', 'name': 'Fixture', 'models': {}}}).encode()
        self.send_response(200 if self.path == '/catalog' else 404)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers(); self.wfile.write(body)

    def do_POST(self):
        if self.path.endswith('/api/show'):
            self.rfile.read(int(self.headers.get('Content-Length', 0)))
            self.send_response(404)
            self.end_headers()
            return
        super().do_POST()


def _port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def _environment(home):
    # Deliberately do not inherit developer provider credentials or homes.
    git_bin = str(Path(shutil.which("git") or "/usr/bin/git").resolve().parent)
    return {"HOME": str(home), "PATH": git_bin + ":/usr/bin:/bin:/usr/sbin:/sbin",
            "LANG": "C.UTF-8", "TZ": "UTC", "GUARDIAN_HARNESS_HOME": str(home),
            "AGRIPPA_HOME": str(home), "PYTHONUNBUFFERED": "1"}


async def _wait_port(port, process, log=None):
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        if process.returncode is not None:
            detail = log.read_text(errors="replace")[-8000:] if log else ""
            raise AssertionError(f"local server exited with {process.returncode}: {detail}")
        try:
            _, writer = await asyncio.open_connection("127.0.0.1", port)
            writer.close()
            await writer.wait_closed()
            return
        except OSError:
            await asyncio.sleep(.1)
    raise AssertionError("local server did not start")


class Helper:
    def __init__(self, process):
        self.process = process
        self.credentials = None
        self.pending = {}
        self.number = 0
        self.reader = asyncio.create_task(self._read())

    @classmethod
    async def start(cls, home, device_binary):
        process = await asyncio.create_subprocess_exec(
            str(device_binary), "bridge", "--disable-p2p",
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, env=_environment(home))
        return cls(process)

    async def _read(self):
        while line := await self.process.stdout.readline():
            event = json.loads(line)
            if event.get("event") == "credentials":
                self.credentials = event.get("credentials")
            elif event.get("event") == "result":
                future = self.pending.pop(event.get("id"), None)
                if future and not future.done():
                    future.set_result(event)

    async def command(self, command, **fields):
        self.number += 1
        ident = self.number
        future = asyncio.get_running_loop().create_future()
        self.pending[ident] = future
        self.process.stdin.write(json.dumps({"id": ident, "command": command, **fields}).encode() + b"\n")
        await self.process.stdin.drain()
        result = await asyncio.wait_for(future, 30)
        assert result["ok"], f"helper {command} failed: {result.get('error')}"
        return result["result"]

    async def stop(self):
        if self.process.returncode is None:
            self.process.kill()
        await self.process.wait()
        await self.reader


class Gateway:
    def __init__(self, websocket, helper):
        self.ws, self.helper = websocket, helper
        self.pending = {}
        self.events = asyncio.Queue()
        self.number = 0
        self.tasks = set()
        self.sync_history = []
        self.reader = asyncio.create_task(self._read())

    async def _answer(self, frame):
        params = frame["params"]
        credentials = self.helper.credentials
        try:
            assert credentials and params["account_id"] == credentials["account_id"]
            assert params["device_id"] == credentials["device_id"]
            result = await self.helper.command("sync", operation=params["operation"], payload=params["payload"])
            answer = {"ok": True, "result": result}
        except Exception as exc:
            answer = {"ok": False, "result": None, "error": str(exc)}
        self.sync_history.append((params["operation"], answer["ok"]))
        await self.ws.send(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "result": answer}))

    async def _read(self):
        async for raw in self.ws:
            for line in raw.splitlines():
                frame = json.loads(line)
                if frame.get("method") == "guardian.sync":
                    task = asyncio.create_task(self._answer(frame))
                    self.tasks.add(task)
                    task.add_done_callback(self.tasks.discard)
                elif "id" in frame and "method" not in frame:
                    future = self.pending.pop(frame["id"], None)
                    if future and not future.done():
                        future.set_result(frame)
                else:
                    await self.events.put(frame)

    async def call(self, method, params, timeout=90):
        self.number += 1
        ident = self.number
        future = asyncio.get_running_loop().create_future()
        self.pending[ident] = future
        await self.ws.send(json.dumps({"jsonrpc": "2.0", "id": ident, "method": method, "params": params}))
        frame = await asyncio.wait_for(future, timeout)
        assert "error" not in frame, f"{method}: {frame.get('error')}; sync history={self.sync_history[-20:]}"
        return frame["result"]

    async def until_event(self, kind, timeout=120):
        async def wait():
            while True:
                frame = await self.events.get()
                if frame.get("params", {}).get("type") == kind:
                    return frame
        return await asyncio.wait_for(wait(), timeout)

    async def close(self):
        await self.ws.close()
        await asyncio.gather(self.reader, return_exceptions=True)
        if self.tasks:
            await asyncio.gather(*self.tasks, return_exceptions=True)


async def _revision(helper, logical, old=None):
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        row = await helper.command("sync", operation="session.get", payload={"session_id": logical})
        if row["revision"] and row["revision"] != old:
            return row
        await asyncio.sleep(.25)
    raise AssertionError("new durable snapshot was not published")


def _legacy_archive(home, database, account, device):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
    from guardian_harness.blocks import atomic_private, b64, canonical

    identity = X25519PrivateKey.generate()
    signer = Ed25519PrivateKey.generate()
    key = secrets.token_bytes(32)
    key_id = hashlib.sha256(key).hexdigest()
    namespace = hashlib.sha256(f"{account}:{device}".encode()).hexdigest()
    path = home / "guardian-sync" / namespace / "replica" / "keys" / "device.json"
    atomic_private(path, canonical({"account": account, "device": device,
        "encryption": b64(identity.private_bytes_raw()), "signing": b64(signer.private_bytes_raw()),
        "keys": {key_id: b64(key)}}))
    with sqlite3.connect(database) as connection:
        connection.execute("INSERT INTO sync_keys(device_id,account_id,public_key,archive_signing_key) "
                           "VALUES(?,?,?,?)", (device, account, b64(identity.public_key().public_bytes_raw()),
                                              b64(signer.public_key().public_bytes_raw())))
    return key_id


def test_real_distributed_takeover(tmp_path, guardian_bundle):
    asyncio.run(_run_distributed_takeover(tmp_path, guardian_bundle))


def test_canonical_child_distributed_takeover(tmp_path, guardian_bundle):
    asyncio.run(_run_distributed_takeover(tmp_path, guardian_bundle, canonical_hatch=True))


async def _run_distributed_takeover(tmp_path, guardian_bundle=None, *, canonical_hatch=False):
    LocalModel.captured_requests = []
    LocalModel.response_queue = []
    provider = HTTPServer(("127.0.0.1", 0), LocalModel)
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    source_workspace = tmp_path / "workspace-a"
    source_workspace.mkdir()
    sample = source_workspace / "sample.txt"
    sample.write_text("synthetic original file\n")
    homes = [tmp_path / "home-a", tmp_path / "home-b"]
    for home in homes:
        home.mkdir(mode=0o700)
        config = {"model": {"default": "synthetic-model", "provider": "custom:synthetic", "context_length": 128000},
                  "models_dev": {"url": f"http://127.0.0.1:{provider.server_address[1]}/catalog"},
                  "approvals": {"mode": "manual"},
                  "auxiliary": {"title_generation": {"enabled": False}},
                  "custom_providers": [{"name": "synthetic", "base_url": f"http://127.0.0.1:{provider.server_address[1]}/v1",
                                        "api_key": "not-a-real-key", "api_mode": "chat_completions"}]}
        (home / "config.yaml").write_text(yaml.safe_dump(config))
    bundle = guardian_bundle
    device = (bundle.parents[1] / 'MacOS/agrippa-device' if bundle is not None
              else ROOT / 'target/debug/agrippa-device')
    if not canonical_hatch:
        launcher = (checkout_launcher(tmp_path / "bundle") if bundle is None
                    else [str(bundle / "agrippa-harness")])
    central_port = _port()
    central_env = _environment(homes[0]) | {"AGRIPPA_BIND": f"127.0.0.1:{central_port}",
        "AGRIPPA_DATABASE": str(tmp_path / "central.sqlite3"), "AGRIPPA_PUBLIC_ORIGIN": "http://127.0.0.1", "AGRIPPA_STUN_URLS": ""}
    processes, helpers, gateways = [], [], []
    try:
        service = os.environ.get("AGRIPPA_TEST_CENTRAL") or str(ROOT / "target/debug/agrippa-central")
        central = await asyncio.create_subprocess_exec(service, env=central_env,
                    stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        processes.append(central)
        await _wait_port(central_port, central)
        a = await Helper.start(homes[0], device)
        helpers.append(a)
        b = await Helper.start(homes[1], device)
        helpers.append(b)
        server = f"http://127.0.0.1:{central_port}"
        password = "synthetic-test-password-91425!"
        signup = urllib.request.Request(
            server + "/v1/auth/register", method="POST",
            headers={"Origin": "http://127.0.0.1", "Content-Type": "application/json"},
            data=json.dumps({"username": "synthetic", "password": password}).encode(),
        )
        with urllib.request.urlopen(signup, timeout=15) as response:
            assert response.status == 200 and 'token' not in json.load(response)
        await a.command("login", server=server, username="synthetic", password=password, device_name="A")
        await b.command("login", server=server, username="synthetic", password=password, device_name="B")
        assert a.credentials and b.credentials and a.credentials["account_id"] == b.credentials["account_id"]
        historical = None
        if not canonical_hatch:
            historical = _legacy_archive(homes[0], tmp_path / "central.sqlite3",
                                         a.credentials["account_id"], a.credentials["device_id"])
        for home, helper in zip(homes, helpers):
            port = _port()
            env = _environment(home) | {"AGRIPPA_RUNTIME_TOKEN": secrets.token_urlsafe(32)}
            log = home / "server.log"
            if canonical_hatch:
                env.update({'GUARDIAN_HARNESS': '1', 'PYTHONPATH': str(SOURCE), 'AGRIPPA_FIXTURE_TRACE': '1'})
                command = observer_command(env, guardian_bundle)
            else:
                env["GUARDIAN_HARNESS"] = "1"
                command = launcher
            with log.open("wb") as output:
                process = await asyncio.create_subprocess_exec(*command, "runtime", "--parent-pid", str(os.getpid()), "--port", str(port),
                          env=env, cwd=str(tmp_path), stdout=output, stderr=output)
            processes.append(process)
            await _wait_port(port, process, log)
            ws = await connect(f"ws://127.0.0.1:{port}/api/ws?token={env['AGRIPPA_RUNTIME_TOKEN']}")
            gateway = Gateway(ws, helper)
            gateways.append(gateway)
            credentials = helper.credentials
            try:
                await gateway.call("guardian.configure", {"account_id": credentials["account_id"], "device_id": credentials["device_id"]})
            except AssertionError as exc:
                raise AssertionError(f"{exc}; gateway log={log.read_text(errors='replace')[-8000:]}") from exc
        ga, gb = gateways
        await ga.call("guardian.enroll", {"device_id": b.credentials["device_id"]})
        keys = await b.command("sync", operation="key.list", payload={})
        assert len(keys["keys"]) == 2
        assert all(len(base64.b64decode(row["public_key"], validate=True)) == 1216 for row in keys["keys"])
        grants = await b.command("sync", operation="key.envelopes", payload={})
        rows = grants["envelopes"]
        current, = [row["key_id"] for row in rows if row["envelope"]["legacy"] is False]
        assert current != historical
        assert [row["key_id"] for row in rows if row["envelope"]["legacy"]] == (
            [historical] if historical else [])
        for grant in rows:
            assert grant["from"] == a.credentials["device_id"] and grant["to"] == b.credentials["device_id"]
            assert grant["envelope"]["suite"] == "XWing-HKDF-SHA256-AES256GCM"
            assert grant["envelope"]["version"] == 2
            assert len(base64.b64decode(grant["envelope"]["ciphertext"], validate=True)) == 1168
        await ga.call("guardian.enroll", {"device_id": b.credentials["device_id"]})
        assert await b.command("sync", operation="key.envelopes", payload={}) == grants
        logical = 'synthetic-child' if canonical_hatch else 'synthetic-session'
        if canonical_hatch:
            created = await ga.call('agrippa.conversation.open', {'conversation_id': 'synthetic-parent', 'cwd': str(source_workspace), 'title': 'Synthetic parent'})
        else:
            created = await ga.call("guardian.session.create", {"logical_session_id": logical, "workspace_id": "synthetic-workspace", "cwd": str(source_workspace), "title": "Synthetic"})
        LocalModel.response_queue = [_tc_resp("read_file", json.dumps({"path": str(sample)})), _text_resp("first complete")]
        await ga.call("prompt.submit", {"session_id": created["session_id"], "text": "Remember synthetic old context.",
                                        "surface": "voice-live", "voice_context": "SYNTHETIC SPOKEN CONTEXT"})
        completion = await ga.until_event("message.complete")
        if canonical_hatch:
            await ga.until_event('session.info')
            LocalModel.response_queue = [_text_resp('portable anchor complete')]
            await ga.call('agrippa.conversation.submit', {'conversation_id': 'synthetic-parent', 'operation_id': 'anchor-turn', 'text': 'Finish this boundary.'})
            anchor_completion = await ga.until_event('message.complete')
            await ga.until_event('session.info')
            anchor = anchor_completion['params']['payload']['agrippa']['anchor_id']
            await ga.call('agrippa.conversation.hatch', {'operation_id': 'fork-child', 'parent_conversation_id': 'synthetic-parent',
                          'anchor_id': anchor, 'child_conversation_id': logical, 'title': 'Portable child'})
            try:
                adopted = await ga.call('agrippa.conversation.sync', {'conversation_id': logical, 'workspace_id': 'synthetic-workspace'})
            except AssertionError as exc:
                diagnostic = homes[0] / 'fixture-errors.log'
                raise AssertionError(f'{exc}; synthetic diagnostics={diagnostic.read_text()[-4000:] if diagnostic.exists() else "none"}') from exc
            assert adopted['logical_session_id'] == logical and adopted['revision']
        baseline = await _revision(a, logical)
        sample.write_text("synthetic changed file\n")
        latest = await _revision(a, logical, baseline["revision"])
        assert latest["revision"] != baseline["revision"]
        snapshot = await b.command("sync", operation="snapshot.get",
                                   payload={"session_id": logical, "revision": latest["revision"]})
        assert snapshot["manifest"]["key_id"] == current
        first_requests = list(LocalModel.captured_requests)
        assert any("synthetic original file" in str(m.get("content")) for req in first_requests for m in req.get("messages", []) if m.get("role") == "tool"), f"completion={completion}; requests={[(list(req), [m.get('role') for m in req.get('messages', [])]) for req in first_requests]}; log={(homes[0] / 'server.log').read_text(errors='replace')[-4000:]}"
        with sqlite3.connect(homes[0] / "state.db") as database:
            runtime_rows = database.execute("SELECT model, model_config FROM sessions").fetchall()
            sidecar_rows = database.execute("SELECT content, api_content FROM messages WHERE role = 'user'").fetchall()
        assert any(row[1] and json.loads(row[1]).get("provider") for row in runtime_rows), f"runtime rows={runtime_rows}"
        assert any(content != api and api and "SYNTHETIC SPOKEN CONTEXT" in api for content, api in sidecar_rows), f"sidecars={sidecar_rows}"
        processes[1].kill()
        await processes[1].wait()
        await ga.close()
        gateways.remove(ga)
        await a.stop()
        helpers.remove(a)
        # The watcher may have renewed after the last publication.
        latest = await b.command("sync", operation="session.get", payload={"session_id": logical})
        if canonical_hatch:
            assert not (homes[0] / 'fixture-violations.log').exists()
        shutil.rmtree(source_workspace)
        shutil.rmtree(homes[0])
        # Wait for central's actual lease expiry, not a mocked clock or release.
        while int(time.time() * 1000) <= latest["lease_expires_at_ms"] + 100:
            await asyncio.sleep(.25)
        target = tmp_path / "workspace-b"
        try:
            preview = await gb.call("agrippa.recovery.preview", {"logical_session_id": logical,
                                    "expected_revision": latest["revision"]}, timeout=120)
            assert "sample.txt" in preview["file_names"] and preview["message_count"] > 0
            assert not preview["blockers"] and preview["is_branch"] == canonical_hatch
            assert not target.exists() and "SYNTHETIC SPOKEN CONTEXT" not in str(preview)
            after = await b.command("sync", operation="session.get", payload={"session_id": logical})
            assert after["epoch"] == latest["epoch"] and after["owner_device"] == latest["owner_device"]
            recovered = await gb.call("guardian.takeover", {"logical_session_id": logical, "cwd": str(target),
                                      "expected_revision": preview["revision"]}, timeout=120)
        except AssertionError as exc:
            raise AssertionError(f"{exc}; log={(homes[1] / 'server.log').read_text(errors='replace')[-8000:]}") from exc
        assert (target / "sample.txt").read_text() == "synthetic changed file\n"
        with sqlite3.connect(homes[1] / "state.db") as database:
            restored_sidecars = database.execute("SELECT content, api_content FROM messages WHERE role = 'user'").fetchall()
        assert any(row in restored_sidecars for row in sidecar_rows if row[1] and "SYNTHETIC SPOKEN CONTEXT" in row[1])
        LocalModel.captured_requests = []
        LocalModel.response_queue = [_text_resp("second complete")]
        if canonical_hatch:
            assert recovered['parent_conversation_id'] == 'synthetic-parent'
            reopened = await gb.call('agrippa.conversation.open', {'conversation_id': logical, 'require_existing': True})
            assert reopened['parent_conversation_id'] == 'synthetic-parent'
            await gb.call('agrippa.conversation.submit', {'conversation_id': logical, 'operation_id': 'child-on-b', 'text': 'Continue the prior work.'})
        else:
            await gb.call("prompt.submit", {"session_id": recovered["session_id"], "text": "Continue the prior work."})
        second_completion = await gb.until_event("message.complete")
        requests = [req for req in LocalModel.captured_requests if req.get("messages")]
        assert len(requests) == 1, f"completed tool must not run again; completion={second_completion}; log={(homes[1] / 'server.log').read_text(errors='replace')[-4000:]}"
        assert second_completion["params"]["payload"]["status"] == "complete", second_completion
        assert second_completion["params"]["payload"]["text"] == "second complete"
        messages = requests[0]["messages"]
        assert any(m.get("role") == "user" and "Remember synthetic old context" in str(m.get("content")) for m in messages)
        assert any(m.get("role") == "tool" and "synthetic original file" in str(m.get("content")) for m in messages)
        assert any(m.get("role") == "user" and str(target) in str(m.get("content")) for m in messages)
        first_user = next(m for req in first_requests for m in req.get("messages", []) if m.get("role") == "user")
        first_system = next(m for req in first_requests for m in req.get("messages", []) if m.get("role") == "system")
        assert next(m for m in messages if m.get("role") == "user") == first_user
        assert next(m for m in messages if m.get("role") == "system") == first_system
        if canonical_hatch:
            assert not (homes[1] / 'fixture-violations.log').exists()
        first_model_request = next(req for req in first_requests if req.get("messages"))
        assert [tool["function"]["name"] for tool in requests[0].get("tools", [])] == [
            tool["function"]["name"] for tool in first_model_request.get("tools", [])
        ]
    finally:
        for gateway in gateways:
            await gateway.close()
        for helper in helpers:
            await helper.stop()
        for process in reversed(processes):
            if process.returncode is None:
                process.kill()
            await process.wait()
        provider.shutdown()
        provider.server_close()
