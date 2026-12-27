"""Session-scoped adapter validation against real SQLite state databases."""
import json

import pytest

from agrippa_state import SessionDB
from guardian_harness.session_adapter import export_session, import_session, validate_runtime


def test_round_trip_fresh_ids_and_raw_sidecar(tmp_path):
    source = SessionDB(db_path=tmp_path / "source.db")
    source.create_session("source", source="cli", model="synthetic")
    source.append_message("source", "user", content="old context", api_content="old context + sidecar")
    source.append_message("source", "assistant", content="old answer", reasoning="private reasoning")
    source.close()
    payload = export_session(tmp_path / "source.db", "source")
    target = SessionDB(db_path=tmp_path / "target.db")
    try:
        target.create_session("source", source="cli")
        tip = import_session(target, payload, tmp_path)
        assert tip != "source"
        rows = target.get_messages_as_conversation(tip)
        assert rows[0]["api_content"] == "old context + sidecar"
        assert rows[1]["reasoning"] == "private reasoning"
        assert target.get_messages_as_conversation("source") == []
    finally:
        target.close()


def test_reject_unknown_payload_before_write(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session("a", source="cli")
        payload = export_session(tmp_path / "state.db", "a")
        payload["segments"][0]["session"]["injected_sql"] = "DROP TABLE sessions"
        with pytest.raises(ValueError):
            import_session(db, payload, tmp_path)
        assert db.get_session("a") is not None
    finally:
        db.close()


def test_external_spill_is_blocked(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session("a", source="cli")
        db.append_message("a", "tool", content="<persisted-output>cache/spillover/foo</persisted-output>")
        payload = export_session(tmp_path / "state.db", "a")
        assert payload["blockers"]
        with pytest.raises(ValueError, match="blocked"):
            import_session(db, payload, tmp_path)
    finally:
        db.close()




def test_lineage_controls_and_tool_order_round_trip(tmp_path):
    source = SessionDB(db_path=tmp_path / "a.db")
    source.create_session("root", source="cli", system_prompt="frozen prompt")
    source.append_message("root", "user", content="before compression")
    source.end_session("root", "compression")
    source.create_session("tip", source="cli", parent_session_id="root", system_prompt="frozen prompt")
    source.update_session_tool_names("tip", ["write_file", "read_file"])
    source.append_message("tip", "assistant", content="summary", _compressed_summary=True)
    source.set_meta("goal:tip", json.dumps({"goal": "finish", "status": "paused"}))
    source.set_meta("loop:tip", json.dumps({"prompt": "repeat", "status": "paused"}))
    source.set_meta("heartbeat:tip", json.dumps({"prompt": "check", "interval_seconds": 60, "status": "paused"}))
    source.close()
    snapshot = export_session(tmp_path / "a.db", "root")
    assert snapshot["tip_id"] == "tip"
    target = SessionDB(db_path=tmp_path / "b.db")
    try:
        tip = import_session(target, snapshot, tmp_path)
        restored = export_session(tmp_path / "b.db", tip)
        assert len(restored["segments"]) == 2
        assert restored["segments"][1]["session"]["parent_session_id"] == restored["segments"][0]["session"]["id"]
        assert json.loads(restored["segments"][1]["session"]["tool_names"]) == ["write_file", "read_file"]
        assert restored["segments"][1]["session"]["system_prompt"] == "frozen prompt"
        assert {entry["kind"] for entry in restored["controls"]} == {"goal", "loop", "heartbeat"}
        assert all(entry["session_id"] == tip for entry in restored["controls"])
    finally:
        target.close()


def test_revoked_lease_fences_hooks_and_dispatch(monkeypatch):
    from types import SimpleNamespace
    import guardian_harness.lifecycle as lifecycle
    import agent.tool_executor as executor
    from agent import relay_tools

    monkeypatch.setenv("GUARDIAN_HARNESS", "1")
    marker = []
    def denied(agent):
        raise RuntimeError("lease revoked")
    monkeypatch.setattr(lifecycle, "guard_execution", denied)
    monkeypatch.setattr(executor, "_pre_tool_block", lambda *args: marker.append("prehook"))
    monkeypatch.setattr(relay_tools, "execute", lambda *args, **kwargs: marker.append("relay"))
    agent = SimpleNamespace()
    advance = []
    with pytest.raises(RuntimeError, match="lease revoked"):
        executor._run_agent_tool_execution_middleware(agent, function_name="read_file", function_args={}, effective_task_id="task", tool_call_id="call", execute=lambda args: marker.append("tool"), begin_execution=lambda cb: advance.append(cb))
    assert marker == []
    assert advance == [None]
    assert agent._incremental_persistence_failed is True

    # Sticky failure alone also fences a later attempt, before its plugin hook.
    state = executor._ManagedToolResult(None, {}, [], False, False)
    ref = executor._ToolCallRef("read_file", {}, "task", "call", [])
    with pytest.raises(RuntimeError, match="fenced"):
        executor._dispatch_authorized_once(agent, state, ref, execute=lambda args: marker.append("tool"), scope_block=None, display_index=None, begin_execution=None, authorization_gate=None)
    assert marker == []


def test_lease_rechecked_after_plugin_before_tool(monkeypatch):
    from types import SimpleNamespace
    import agent.tool_executor as executor
    import agent.terminal_approval_batch as terminal_batch
    import guardian_harness.lifecycle as lifecycle

    monkeypatch.setenv("GUARDIAN_HARNESS", "1")
    marker = []
    checks = iter([None, RuntimeError("lease revoked")])

    def guard(agent):
        result = next(checks)
        if result is not None:
            raise result

    monkeypatch.setattr(lifecycle, "guard_execution", guard)
    monkeypatch.setattr(executor, "_pre_tool_block", lambda agent, ref: (marker.append("prehook"), ref.args))
    monkeypatch.setattr(executor, "_begin_tool_execution", lambda *args: None)
    monkeypatch.setattr(terminal_batch, "prepare_current_terminal", lambda ref: None)
    agent = SimpleNamespace(_tool_guardrails=SimpleNamespace(before_call=lambda *args: SimpleNamespace(allows_execution=True)))
    state = executor._ManagedToolResult(None, {}, [], False, False)
    ref = executor._ToolCallRef("read_file", {}, "task", "call", [])
    gate = executor._StartOrderGate(1)
    worker = executor._WorkerStartOnce(gate, 0, "read_file")
    with pytest.raises(RuntimeError, match="lease revoked"):
        executor._dispatch_authorized_once(agent, state, ref, execute=lambda args: marker.append("tool"), scope_block=None, display_index=None, begin_execution=worker.advance, authorization_gate=None)
    assert marker == ["prehook"]
    assert agent._incremental_persistence_failed is True
    assert gate.begin_in_order(1)


def test_guardian_frozen_tools_reject_missing_and_ignore_refresh():
    from types import SimpleNamespace
    from tools.mcp_tool_agent import freeze_guardian_tools, _publish_tool_snapshot
    def tool(name):
        return {"type": "function", "function": {"name": name}}
    agent = SimpleNamespace(tools=[tool("a"), tool("b")], valid_tool_names={"a", "b"})
    with pytest.raises(RuntimeError, match="unavailable"):
        freeze_guardian_tools(agent, ["missing"])
    freeze_guardian_tools(agent, ["b", "a"])
    _publish_tool_snapshot(agent, [tool("a"), tool("c")], {"a", "c"}, snapshot_generation=1, staged_engine_names=set(), content_aware=True, prefix_registered=None)
    assert [item["function"]["name"] for item in agent.tools] == ["b", "a"]
    assert agent.valid_tool_names == {"a", "b"}


def test_first_tracked_flush_publishes_runtime_without_credentials(tmp_path, monkeypatch):
    from types import SimpleNamespace
    import guardian_harness.lifecycle as lifecycle
    from agent.session_persistence import _db_flush_write

    monkeypatch.setenv("GUARDIAN_HARNESS", "1")
    monkeypatch.setattr(lifecycle, "_lookup", lambda agent: (object(), "tracked"))
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session("a", source="guardian", model="synthetic")
        agent = SimpleNamespace(_session_db=db, session_id="a", model="synthetic",
                                provider="custom", base_url="http://localhost:1234/v1",
                                api_mode="chat_completions", api_key="never-export-this")
        captured = []
        monkeypatch.setattr(lifecycle, "durable_boundary", lambda agent: captured.append(export_session(tmp_path / "state.db", "a")))
        _db_flush_write(agent, [{"role": "user", "content": "hello"}], [{}])
        assert len(captured) == 1
        config = json.loads(captured[0]["segments"][-1]["session"]["model_config"])
        assert config["model"] == "synthetic"
        assert config["provider"].startswith("custom")
        assert config["base_url"] == "http://localhost:1234/v1"
        assert "never-export-this" not in json.dumps(captured)
        agent.base_url = "http://secret:password@localhost:1234/v1"
        with pytest.raises(ValueError, match="unsafe"):
            _db_flush_write(agent, [{"role": "user", "content": "must not publish"}], [{}])
        assert len(captured) == 1
        assert agent._incremental_persistence_failed is True
        assert len(db.get_messages_as_conversation("a")) == 1
    finally:
        db.close()


def test_runtime_mismatch_is_rejected(tmp_path):
    db = SessionDB(db_path=tmp_path / "runtime.db")
    try:
        db.create_session("a", source="tui", model="m", model_config={"model": "m", "provider": "custom:test", "base_url": "http://localhost:8888/v1"})
        snapshot = export_session(tmp_path / "runtime.db", "a")
        validate_runtime(snapshot, "custom", "m", "http://localhost:8888/v1/")
        for provider, model, url in [("custom", "different", "http://localhost:8888/v1"), ("other", "m", "http://localhost:8888/v1"), ("custom", "m", "http://localhost:9999/v1")]:
            with pytest.raises(ValueError, match="mismatch"):
                validate_runtime(snapshot, provider, model, url)
    finally:
        db.close()


def test_pending_call_is_exposed_without_replaying(tmp_path):
    db = SessionDB(db_path=tmp_path / "state.db")
    try:
        db.create_session("a", source="cli")
        call = {"id": "uncertain-1", "type": "function", "function": {"name": "read_file", "arguments": '{"path":"/tmp/x"}'}}
        db.append_message("a", "assistant", tool_calls=[call])
        payload = export_session(tmp_path / "state.db", "a")
        assert [item["id"] for item in payload["pending_tool_calls"]] == ["uncertain-1"]
        imported = import_session(db, payload, tmp_path)
        assert [item["id"] for item in export_session(tmp_path / "state.db", imported)["pending_tool_calls"]] == ["uncertain-1"]
    finally:
        db.close()


def test_work_notes_cross_profile_import_remaps_session_without_grant(tmp_path):
    source = SessionDB(db_path=tmp_path / 'notes-a.db')
    source.create_session('notes', source='guardian', model='test')
    entry = {'stage':'next','text':'Verify the target first','operation_id':'op','call_id':'call','time_ms':1}
    source.set_meta('work_note:notes',json.dumps({'entries':[entry],'version':1}))
    source.set_meta('repair_grant:notes','sensitive-local-rule')
    source.close()
    saved=export_session(tmp_path / 'notes-a.db','notes')
    assert 'sensitive-local-rule' not in json.dumps(saved)
    target=SessionDB(db_path=tmp_path / 'notes-b.db')
    try:
        tip=import_session(target,saved,tmp_path)
        restored=export_session(tmp_path / 'notes-b.db',tip)
        control=next(c for c in restored['controls'] if c['kind']=='work_note')
        assert control['session_id']==tip
        assert json.loads(control['value'])=={'entries':[entry],'version':1}
        saved['controls'][0]['value']=json.dumps({'entries':[dict(entry,grant=True)],'version':1})
        with pytest.raises(ValueError):
            import_session(target,saved,tmp_path)
    finally:
        target.close()
