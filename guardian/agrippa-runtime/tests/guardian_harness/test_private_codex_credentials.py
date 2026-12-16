"""Guardian vault bridge: real auth/pool imports, synthetic grants, no network."""
from contextlib import contextmanager
import io
import json
import os
from pathlib import Path
import sys

import httpx
import pytest


@contextmanager
def home_scope(home):
    from agrippa_constants import reset_agrippa_home_override, set_agrippa_home_override
    token = set_agrippa_home_override(home)
    try:
        yield
    finally:
        reset_agrippa_home_override(token)


def grant(name):
    return {"access_token": f"synthetic-access-{name}",
            "refresh_token": f"synthetic-refresh-{name}",
            "id_token": f"synthetic-id-{name}", "account_id": f"account-{name}"}


def hydrate(monkeypatch, home, pipe, provider, epoch, tokens=None):
    from guardian_harness.bootstrap import _hydrate_guardian_codex_account
    monkeypatch.setenv("GUARDIAN_HARNESS", "1")
    monkeypatch.setenv("GUARDIAN_HARNESS_CODEX_PROVIDER_ID", provider)
    monkeypatch.setenv("GUARDIAN_HARNESS_CODEX_CREDENTIAL_EPOCH", epoch)
    if tokens is not None:
        monkeypatch.setenv("GUARDIAN_HARNESS_CODEX_TOKENS", json.dumps(tokens))
    else:
        monkeypatch.delenv("GUARDIAN_HARNESS_CODEX_TOKENS", raising=False)
    monkeypatch.setattr(sys, "stdout", pipe)
    with home_scope(home):
        _hydrate_guardian_codex_account()
    assert "GUARDIAN_HARNESS_CODEX_TOKENS" not in os.environ


def frames(pipe):
    prefix = "GUARDIAN_PRIVATE_CREDENTIAL_UPDATE "
    lines = pipe.getvalue().splitlines()
    assert all(line.startswith(prefix) for line in lines)
    return [json.loads(line.removeprefix(prefix)) for line in lines]


def assert_no_plaintext_auth(home):
    for path in home.rglob("*"):
        assert not path.name.startswith("auth.")
        if path.is_file():
            assert b"synthetic-" not in path.read_bytes()


def isolate_home(monkeypatch, tmp_path):
    monkeypatch.setattr(Path, "home", lambda: tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path))
    root = tmp_path / "agrippa-root"
    root.mkdir()
    monkeypatch.setenv("AGRIPPA_HOME", str(root))
    return root


def test_guardian_memory_store_is_home_private_without_changing_agrippa(monkeypatch, tmp_path):
    root = isolate_home(monkeypatch, tmp_path)
    from agrippa_cli import auth
    from agrippa_cli.auth_codex import _import_codex_cli_tokens, _read_codex_tokens, _save_codex_tokens

    ordinary = grant("ordinary")
    _save_codex_tokens(ordinary)
    root_bytes = (root / "auth.json").read_bytes()
    assert _read_codex_tokens()["tokens"] == ordinary
    assert json.loads(root_bytes)["providers"]["openai-codex"]["tokens"] == ordinary
    codex = tmp_path / ".codex"
    codex.mkdir()
    (codex / "auth.json").write_text(json.dumps({"tokens": ordinary}))
    assert _import_codex_cli_tokens() == ordinary

    a, b = root / "profiles" / "a", root / "profiles" / "b"
    a.mkdir(parents=True)
    b.mkdir()
    pipe = io.StringIO()
    tokens_a = grant("a")
    hydrate(monkeypatch, a, pipe, "selected-codex-a", "epoch-a", tokens_a)
    # No grant for B: neither A, root nor the Codex CLI may fill this absence.
    hydrate(monkeypatch, b, pipe, "selected-codex-b", "epoch-b")
    with home_scope(a):
        assert _read_codex_tokens()["tokens"] == tokens_a
        mutated = auth._load_auth_store()
        mutated["providers"]["openai-codex"]["tokens"]["access_token"] = "not-saved"
        assert _read_codex_tokens()["tokens"] == tokens_a
        assert _import_codex_cli_tokens() is None
    with home_scope(b):
        assert auth._global_auth_file_path() is None
        assert _import_codex_cli_tokens() is None
        with pytest.raises(auth.AuthError, match="No Codex credentials"):
            _read_codex_tokens()
        _save_codex_tokens(grant("b"), write_through=True)
    with home_scope(a):
        assert _read_codex_tokens()["tokens"] == tokens_a
        _save_codex_tokens(tokens_a, write_through=True)  # metadata save is not another grant
    assert frames(pipe) == [
        {"provider_id": "selected-codex-a", "credential_epoch": "epoch-a", "tokens": tokens_a},
        {"provider_id": "selected-codex-b", "credential_epoch": "epoch-b", "tokens": grant("b")},
    ]
    assert_no_plaintext_auth(a)
    assert_no_plaintext_auth(b)
    assert (root / "auth.json").read_bytes() == root_bytes
    # Non-Guardian homes retain normal disk persistence even in the same process.
    assert _read_codex_tokens()["tokens"] == ordinary
    _save_codex_tokens(grant("ordinary-next"), write_through=True)
    assert _read_codex_tokens()["tokens"] == grant("ordinary-next")
    assert json.loads((root / "auth.json").read_text())["providers"]["openai-codex"]["tokens"] == grant("ordinary-next")
    # Ordinary profiles still borrow the ordinary root, never A's private grant.
    monkeypatch.setenv("AGRIPPA_HOME", str(a))
    with home_scope(root / "profiles" / "ordinary-child"):
        assert _read_codex_tokens()["tokens"] == grant("ordinary-next")


def test_bootstrap_and_both_refresh_paths_only_return_secrets_to_native_pipe(
        monkeypatch, tmp_path, caplog, capsys):
    root = isolate_home(monkeypatch, tmp_path)
    from agrippa_cli import auth, auth_codex
    from agent.credential_pool import load_pool
    from tui_gateway import event_replay, transport

    class PrivatePipe(io.StringIO):
        fail = False

        def write(self, text):
            if self.fail:
                raise OSError("synthetic-access-must-not-log")
            return super().write(text)

    class OtherPeer:
        def write(self, frame):
            pytest.fail("private credential update entered a public transport")

        def close(self):
            pass

    a, b = root / "profiles" / "a", root / "profiles" / "b"
    a.mkdir(parents=True)
    b.mkdir()
    pipe, decoy = PrivatePipe(), io.StringIO()
    hydrate(monkeypatch, a, pipe, "codex-custom-a", "grant-uuid-a", grant("a0"))
    hydrate(monkeypatch, b, pipe, "codex-custom-b", "grant-uuid-b", grant("b0"))
    monkeypatch.setattr(sys, "stdout", decoy)  # emulate gateway's later stdout redirection
    mode = "success"
    rotated = {grant("a0")["refresh_token"]: grant("a1"),
               grant("b0")["refresh_token"]: grant("b1"),
               grant("a1")["refresh_token"]: grant("a2"),
               grant("a2")["refresh_token"]: grant("a3")}
    posts = []

    def endpoint(request):
        from urllib.parse import parse_qs
        body = parse_qs(request.content.decode())
        refresh = body["refresh_token"][0]
        posts.append(refresh)
        if mode == "transport-error":
            raise httpx.TransportError("synthetic-access-must-not-log")
        if mode == "server-error":
            return httpx.Response(401, json={"error": {
                "code": "synthetic-access-must-not-log", "message": refresh}})
        return httpx.Response(200, json=rotated[refresh])

    monkeypatch.setattr(auth_codex, "_codex_http_client", lambda **kwargs: httpx.Client(
        transport=httpx.MockTransport(endpoint), **kwargs))
    before_replay = event_replay.replay_stats()
    transport_token = transport.bind_transport(OtherPeer())
    caplog.set_level("DEBUG")
    try:
        with home_scope(a):
            assert auth.resolve_codex_runtime_credentials(force_refresh=True)["api_key"] == grant("a1")["access_token"]
        with home_scope(b):
            assert auth.resolve_codex_runtime_credentials(force_refresh=True)["api_key"] == grant("b1")["access_token"]
        with home_scope(a):
            pool = load_pool("openai-codex")
            current = pool.select()
            refreshed = pool.try_refresh_matching(api_key_hint=current.runtime_api_key)
            assert refreshed.runtime_api_key == grant("a2")["access_token"]
            # The pool path does not call _save_codex_tokens: its real singleton
            # save must still notify the native vault and stay memory-only.
            expected_a = {**grant("a0"), "access_token": grant("a2")["access_token"],
                          "refresh_token": grant("a2")["refresh_token"]}
            assert auth._read_codex_tokens()["tokens"] == expected_a
            count = len(frames(pipe))
            for mode in ("server-error", "transport-error"):
                with pytest.raises(auth.AuthError) as error:
                    auth.resolve_codex_runtime_credentials(force_refresh=True)
                assert "synthetic-" not in str(error.value)
                assert "synthetic-" not in str(error.value.code)
                assert auth._read_codex_tokens()["tokens"] == expected_a
            assert len(frames(pipe)) == count
            mode = "success"
            pipe.fail = True
            with pytest.raises(SystemExit, match="^Agrippa credential update pipe unavailable$"):
                auth.resolve_codex_runtime_credentials(force_refresh=True)
            assert auth._read_codex_tokens()["tokens"] == expected_a
        with home_scope(b):
            assert auth._read_codex_tokens()["tokens"]["access_token"] == grant("b1")["access_token"]
    finally:
        transport.reset_transport(transport_token)
    expected = []
    for provider, epoch, original, next_token in (
        ("codex-custom-a", "grant-uuid-a", "a0", "a0"),
        ("codex-custom-b", "grant-uuid-b", "b0", "b0"),
        ("codex-custom-a", "grant-uuid-a", "a0", "a1"),
        ("codex-custom-b", "grant-uuid-b", "b0", "b1"),
        ("codex-custom-a", "grant-uuid-a", "a0", "a2"),
    ):
        tokens = {**grant(original), "access_token": grant(next_token)["access_token"],
                  "refresh_token": grant(next_token)["refresh_token"]}
        expected.append({"provider_id": provider, "credential_epoch": epoch, "tokens": tokens})
    assert frames(pipe) == expected
    assert event_replay.replay_stats() == before_replay
    assert posts[:3] == [grant("a0")["refresh_token"], grant("b0")["refresh_token"], grant("a1")["refresh_token"]]
    assert_no_plaintext_auth(a)
    assert_no_plaintext_auth(b)
    captured = capsys.readouterr()
    assert "synthetic-" not in caplog.text + decoy.getvalue() + captured.out + captured.err
