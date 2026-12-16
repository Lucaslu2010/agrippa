"""Exercise a real gateway eager resume after restoring into a separate profile."""
import json
import shutil
import threading
from http.server import HTTPServer
from unittest.mock import patch

import pytest
import yaml

from guardian_harness.session_adapter import export_session, import_session
from agrippa_state import SessionDB


def test_real_gateway_eager_resume_on_second_home(tmp_path, monkeypatch):
    home_a = tmp_path / "home-a"
    home_b = tmp_path / "home-b"
    home_a.mkdir()
    home_b.mkdir()
    monkeypatch.setenv("AGRIPPA_HOME", str(home_a))
    monkeypatch.setenv("TERMINAL_CWD", str(tmp_path))
    from agrippa_constants import set_agrippa_home_override, reset_agrippa_home_override
    token_a = set_agrippa_home_override(str(home_a))
    from tests.agent.test_api_content_sidecar import _MockHandler, _tc_resp, _text_resp
    from run_agent import AIAgent
    _MockHandler.captured_requests = []
    _MockHandler.response_queue = []
    provider = HTTPServer(("127.0.0.1", 0), _MockHandler)
    threading.Thread(target=provider.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{provider.server_address[1]}/v1"
    (tmp_path / "sample.txt").write_text("harmless file contents")
    config = {"model": {"default": "synthetic-model", "provider": "custom:synthetic"},
              "custom_providers": [{"name": "synthetic", "base_url": url, "api_key": "dummy", "api_mode": "chat_completions"}]}
    (home_b / "config.yaml").write_text(yaml.safe_dump(config))
    source = SessionDB(db_path=home_a / "state.db")
    source.create_session("a-session", source="tui", model="synthetic-model", model_config={"model": "synthetic-model", "provider": "custom:synthetic", "base_url": url, "api_mode": "chat_completions"})
    source.set_session_title("a-session", "Synthetic test")
    original = AIAgent(api_key="dummy", base_url=url, provider="custom", model="synthetic-model", max_iterations=10, enabled_toolsets=["file"], quiet_mode=True, skip_context_files=True, skip_memory=True, save_trajectories=False, platform="tui", session_db=source, session_id="a-session")
    original.valid_tool_names = {"read_file"}
    _MockHandler.response_queue = [_tc_resp("read_file", json.dumps({"path": str(tmp_path / "sample.txt")})), _text_resp("first done")]
    with patch("agrippa_cli.plugins.invoke_hook", side_effect=lambda hook, **kw: [{"context": "SYNTHETIC-CTX"}] if hook == "pre_llm_call" else []):
        original.run_conversation("old context", conversation_history=[], task_id="first")
    requests = [req for req in _MockHandler.captured_requests if "messages" in req]
    assert len(requests) == 2
    assert any("harmless file contents" in str(m.get("content")) for m in requests[1]["messages"] if m.get("role") == "tool")
    first_user = next(m for m in requests[0]["messages"] if m["role"] == "user")
    assert "SYNTHETIC-CTX" in first_user["content"]
    source.close()
    reset_agrippa_home_override(token_a)
    payload = export_session(home_a / "state.db", "a-session")
    shutil.rmtree(home_a)
    target = SessionDB(db_path=home_b / "state.db")
    tip = import_session(target, payload, tmp_path)
    target.close()
    monkeypatch.setenv("AGRIPPA_HOME", str(home_b))
    for var in list(__import__("os").environ):
        if var.endswith("_API_KEY") or var in ("OPENROUTER_KEY", "NOUS_KEY"):
            monkeypatch.delenv(var, raising=False)
    from agrippa_constants import set_agrippa_home_override, reset_agrippa_home_override
    token = set_agrippa_home_override(str(home_b))
    import agrippa_state
    import tui_gateway.server as server
    monkeypatch.setattr(agrippa_state, "DEFAULT_DB_PATH", home_b / "state.db")
    monkeypatch.setattr(server, "_db", None, raising=False)
    monkeypatch.setattr(server, "_db_error", None, raising=False)
    monkeypatch.setattr(server, "_agrippa_home", str(home_b), raising=False)
    try:
        response = server.handle_request({"id": "resume", "method": "session.resume", "params": {"session_id": tip, "eager_build": True}})
        assert "error" not in response, response
        assert response["result"]["resumed"] == tip
        assert server._db.get_messages_as_conversation(tip)[0]["api_content"] == first_user["content"]
        live = response["result"]["session_id"]
        record = server._sessions[live]
        assert isinstance(record["agent"], AIAgent)
        _MockHandler.captured_requests = []
        _MockHandler.response_queue = [_text_resp("second done")]
        # Bind this actual resumed AIAgent to the Guardian turn guard; the
        # distributed lifecycle normally installs this binding during takeover.
        import guardian_harness.lifecycle as lifecycle
        monkeypatch.setenv("GUARDIAN_HARNESS", "1")
        monkeypatch.setattr(lifecycle, "_lookup", lambda agent: (None, "test"))
        monkeypatch.setattr(lifecycle, "durable_boundary", lambda agent: None)
        record["agent"].run_conversation("next turn", conversation_history=record["history"], task_id="second")
        next_request = next(req for req in _MockHandler.captured_requests if "messages" in req)
        replayed = next(m for m in next_request["messages"] if m["role"] == "user")
        assert replayed == first_user
        assert next(m for m in next_request["messages"] if m["role"] == "system") == next(m for m in requests[0]["messages"] if m["role"] == "system")
        assert [tool["function"]["name"] for tool in next_request.get("tools", [])] == [tool["function"]["name"] for tool in requests[0].get("tools", [])]
        assert any(m.get("role") == "tool" and "harmless file contents" in str(m.get("content")) for m in next_request["messages"])
        assert len([req for req in _MockHandler.captured_requests if "messages" in req]) == 1
        _MockHandler.captured_requests = []
        record["agent"].model = "different-model"
        with pytest.raises((RuntimeError, ValueError), match="mismatch|incompatible"):
            record["agent"].run_conversation("must not send", conversation_history=record["history"], task_id="mismatch")
        assert not [req for req in _MockHandler.captured_requests if "messages" in req]
        server.handle_request({"id": "close", "method": "session.close", "params": {"session_id": live}})
    finally:
        if server._db is not None:
            server._db.close()
        server._db = None
        reset_agrippa_home_override(token)
        provider.shutdown()
        provider.server_close()
