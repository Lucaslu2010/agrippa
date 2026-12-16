"""Agrippa lifecycle ordering; real boot/transport lives in test_agrippa_runtime."""
from types import SimpleNamespace

import pytest

from guardian_harness.runtime_engine import Engine


@pytest.mark.parametrize("failure", [None, "sessions", "sync"])
def test_cleanup_is_durable_first_complete_and_idempotent(monkeypatch, failure):
    from guardian_harness import gateway
    from tools import mcp_tool_lifecycle

    calls = []
    def step(name):
        def cleanup():
            calls.append(name)
            if failure == name:
                raise RuntimeError("synthetic cleanup failure")
        return cleanup

    monkeypatch.setattr(gateway, "shutdown", step("sync"))
    monkeypatch.setattr(mcp_tool_lifecycle, "shutdown_mcp_servers", step("mcp"))
    server = SimpleNamespace(_methods={"gateway.ping": object()}, _shutdown_sessions=step("sessions"))
    engine = Engine(server, None)
    if failure:
        with pytest.raises(RuntimeError, match="synthetic cleanup failure"):
            engine.close()
    else:
        engine.close()
    assert calls == ["sessions", "sync", "mcp"]
    engine.close()
    assert calls == ["sessions", "sync", "mcp"]
