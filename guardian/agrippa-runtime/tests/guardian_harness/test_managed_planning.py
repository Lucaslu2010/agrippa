from types import SimpleNamespace

from guardian_harness.conversations import Conversations
from tools.todo_tool import TodoStore


def test_desktop_plan_is_driven_by_model_updates_only_until_turn_end(monkeypatch):
    from guardian_harness.planning import desktop_plan

    monkeypatch.delenv("GUARDIAN_HARNESS", raising=False)
    agent = SimpleNamespace(_todo_store=TodoStore(), ephemeral_system_prompt="keep me")
    session = {'_agrippa_operation': 'op'}
    with desktop_plan(session, agent) as plan:
        assert 'todo_list' in agent.ephemeral_system_prompt
        assert plan.block_reason("write_file") is None
        def update(status):
            agent._todo_store.write([{"id": "one", "content": "检查", "status": status}])
            plan.observe(agent._todo_store.snapshot())

        update("pending")
        assert plan.phase == "planning"
        assert all(plan.block_reason(name) for name in ("terminal", "write_file", "delegate_task"))
        assert not any(plan.block_reason(name) for name in ("read_file", "clarify", "todo_list"))
        update("in_progress")
        assert plan.phase == "executing"
        assert plan.block_reason("write_file") is None
        update("completed")
        assert plan.phase == "finished"
        update("pending")
    assert agent.ephemeral_system_prompt == "keep me"
    assert getattr(agent, "_desktop_plan", None) is None
    with desktop_plan({}, agent) as inactive:
        assert inactive is None
        assert agent.ephemeral_system_prompt == "keep me"


def test_plan_guidance_matches_both_ways_of_submitting_a_managed_conversation():
    from guardian_harness.planning import desktop_plan

    agent = SimpleNamespace(ephemeral_system_prompt="preserve prior guidance")
    session = {'_agrippa_conversation': 'child'}
    with desktop_plan(session, agent) as plan:
        assert plan is not None
        initial = agent.ephemeral_system_prompt
    session['_agrippa_operation'] = 'continued'
    with desktop_plan(session, agent):
        assert agent.ephemeral_system_prompt == initial
    assert agent.ephemeral_system_prompt == "preserve prior guidance"


def test_native_gateway_uses_identical_guidance_before_and_after_takeover(monkeypatch):
    from guardian_harness.planning import desktop_plan

    monkeypatch.setenv("GUARDIAN_HARNESS", "1")
    agent = SimpleNamespace(valid_tool_names={"todo_list"}, ephemeral_system_prompt="")
    with desktop_plan({}, agent) as plan:
        assert plan is not None
        first = agent.ephemeral_system_prompt
    with desktop_plan({"_agrippa_conversation": "restored"}, agent):
        assert agent.ephemeral_system_prompt == first
    agent.valid_tool_names.clear()
    with desktop_plan({"_agrippa_conversation": "text", "_agrippa_guidance": "brief"}, agent):
        assert agent.ephemeral_system_prompt == "brief"


def test_reopen_only_returns_live_questions_and_proven_todos():
    todo = {"todos": [{"id": "a", "content": "预览", "status": "pending"}], "revision": 1}
    question = {"method": "clarify", "id": "request", "params": {"session_id": "s",
                "questions": [{"qid": "a", "question": "where?"}], "answers": {"a": "here"}}}
    host = Conversations.__new__(Conversations)
    host.server = SimpleNamespace(_sessions={"s": {"todo_state": todo}},
                                  _open_requests=lambda sid: [question, {"method": "approval", "id": "other"}])
    row = {"stored_id": "db", "parent_id": None}
    state = host.open_result("one", "s", row)
    assert state["pending_questions"] == [question]
    assert state["todo_state"]["todos"] == todo["todos"]
    host.server._open_requests = lambda sid: []
    assert not host.open_result("one", "s", row).get("pending_questions")

def test_deferred_tool_search_keeps_both_interactive_desktop_tools_direct(monkeypatch):
    from agrippa_cli import config
    from tools.tool_search import _config_from_loader

    opts = {"tools": {"tool_search": {"defer": ["clarify", "todo_list", "web_search"]}}}
    monkeypatch.setattr(config, "load_config", lambda: opts)
    assert set(_config_from_loader('load_config').effective_defer_tools) == {"clarify", "todo_list", "web_search"}
    opts["agrippa_capabilities"] = {}
    assert set(_config_from_loader('load_config').effective_defer_tools) == {"web_search"}
