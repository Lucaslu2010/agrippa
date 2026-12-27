"""Auto tests use a temporary profile and never submit commands to a shell."""
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import yaml

from agrippa_cli import config
from tools import approval, approval_context, approval_smart, write_approval

COMMAND = 'python -I -S -c "print(42)"'


@pytest.fixture
def auto(tmp_path, monkeypatch):
    monkeypatch.setenv('AGRIPPA_HOME', str(tmp_path))
    monkeypatch.setenv('AGRIPPA_SESSION_KEY', 'auto-test')
    monkeypatch.setenv('AGRIPPA_INTERACTIVE', '1')
    monkeypatch.setattr(approval, '_YOLO_MODE_FROZEN', False)
    monkeypatch.setattr(approval, '_tirith_scan', lambda c: {'action': 'allow'})
    def install(mode='smart', **extra):
        values = {'approvals': {'mode': mode, 'timeout': 1, **extra},
                  'memory': {'write_approval': True}, 'skills': {'write_approval': True}}
        (tmp_path/'config.yaml').write_text(yaml.safe_dump(values))
        config._LOAD_CONFIG_CACHE.clear()
    install()
    yield install
    approval.clear_session('auto-test')
    config._LOAD_CONFIG_CACHE.clear()


@pytest.mark.parametrize("verdict", ["deny", "escalate", "invalid", "approve"])
def test_auto_never_asks_for_manual_override(auto, verdict, monkeypatch):
    monkeypatch.setattr(approval_smart, '_smart_approve', lambda *_: verdict)
    callback = Mock(return_value="always")
    result = approval.check_all_command_guards(COMMAND, 'local', approval_callback=callback)
    callback.assert_not_called()
    assert result['approved'] == (verdict == 'approve')
    assert result['decision'] == ('approve' if result['approved'] else 'deny')
    assert result['operation_id'] and result['scope']
    assert not result.get('approval_pending')


def test_missing_route_does_not_borrow_main_model(auto, monkeypatch):
    from agent import auxiliary_client as aux
    resolve = Mock(side_effect=AssertionError('unexpected model route'))
    monkeypatch.setattr(aux, '_get_cached_client', resolve)
    result = approval.check_all_command_guards(COMMAND, 'local', approval_callback=lambda *_a, **_kw: 'once')
    assert result['approved'] is False and result['reason_code'] == 'reviewer_unavailable'
    resolve.assert_not_called()
    assert approval.check_all_command_guards('pwd', 'local')['approved']


def test_action_label_is_not_an_executable_command(auto, monkeypatch):
    monkeypatch.setattr(approval_smart, '_smart_approve', lambda *_: "approve")
    callback = Mock(return_value='once')
    result = approval.request_tool_approval("read", "needs approval", approval_callback=callback)
    callback.assert_not_called()
    assert not result['approved']
    assert result['reason_code'] == 'outside_auto_scope'


@pytest.mark.parametrize('subsystem', ['memory','skills'])
@pytest.mark.parametrize('origin', ['foreground','background_review'])
def test_no_pending_cross_session_writes_in_auto(auto, subsystem, origin, monkeypatch):
    monkeypatch.setattr(write_approval, 'current_origin', lambda: origin)
    prompt = Mock(return_value=True)
    monkeypatch.setattr(write_approval, '_prompt_inline_memory_approval', prompt)
    decision = write_approval.evaluate_gate(subsystem)
    assert decision.blocked and not decision.stage and not decision.allow
    prompt.assert_not_called()


def test_stale_manual_grant_cannot_authorize_auto(auto):
    auto('manual')
    def switch(*args, **kwargs):
        auto('smart')
        return 'always'
    result = approval.check_all_command_guards(COMMAND, 'local', approval_callback=switch)
    assert not result['approved'] and result['reason_code'] == 'mode_changed'


@pytest.mark.parametrize('mode', ['deny','approve'])
def test_cron_auto_does_not_bypass_stricter_policy(auto, monkeypatch, mode):
    monkeypatch.setenv('AGRIPPA_CRON_SESSION', '1')
    auto(cron_mode=mode)
    monkeypatch.setattr(approval_smart, '_smart_approve', lambda *_: 'deny')
    result = approval.check_all_command_guards(COMMAND, 'local')
    assert not result['approved']
    assert not approval.check_execute_code_guard('pass', 'local')['approved']


def test_stale_session_allow_or_yolo_cannot_bypass_review(auto, monkeypatch):
    approval.approve_session('auto-test','execute_code')
    approval.enable_session_yolo('auto-test')
    monkeypatch.setattr(approval_smart, '_smart_approve', lambda *_: 'deny')
    assert not approval.check_execute_code_guard('pass', 'local')['approved']
    assert not approval.check_dangerous_command(COMMAND, 'local')['approved']


@pytest.mark.parametrize('first,expected,attempts', [
    ('DENY', False, 1), ('ESCALATE', False, 1), ('bad verdict', False, 1),
    (TimeoutError('test'), True, 2), (ConnectionError('test'), True, 2),
])
def test_only_technical_failures_reach_configured_fallback(auto, monkeypatch, first, expected, attempts):
    from agent import auxiliary_client as aux
    def route(model):
        return {'provider':'custom', 'base_url':'http://localhost:8000', 'model':model, 'agrippa_local':True}
    primary = route('primary')
    primary['fallback_chain'] = [route('backup')]
    monkeypatch.setattr(aux, '_get_auxiliary_task_config', lambda task: primary)
    monkeypatch.setattr(aux, '_resolve_fallback_entry', lambda item: (object(), item['model']))
    seen = []
    def fake(client, model, label, **kwargs):
        seen.append(model)
        if model == 'primary' and isinstance(first, Exception):
            raise first
        output = first if model == 'primary' else 'APPROVE'
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=output))])
    monkeypatch.setattr(aux, '_call_fallback_candidate_sync', fake)
    verdict = approval.check_all_command_guards(COMMAND, 'local')
    assert verdict['approved'] is expected
    assert seen == ['primary','backup'][:attempts]


def test_old_gateway_result_is_cancelled_after_switch(auto, monkeypatch):
    auto('manual')
    monkeypatch.setenv('AGRIPPA_GATEWAY_SESSION', '1')
    def notify(data):
        auto()
        assert approval.resolve_gateway_approval('auto-test','always',request_id=data['request_id']) == 0
    approval.register_gateway_notify('auto-test', notify)
    try:
        result = approval.check_all_command_guards(COMMAND, 'local')
        assert not result['approved'] and result['outcome'] == 'cancelled'
        assert not approval.has_blocking_approval('auto-test')
    finally:
        approval.unregister_gateway_notify('auto-test')


def test_protected_write_and_consent_never_dispatch(auto, monkeypatch):
    from tools import approval_prompt, file_tools_write_guards
    callback = Mock(return_value='once')
    monkeypatch.setattr('tools.terminal_tool._get_approval_callback', lambda:callback)
    assert file_tools_write_guards._request_protected_instruction_approval(['AGENTS.md'])
    assert approval_prompt.request_elicitation_consent('MCP', 'approval') == 'decline'
    callback.assert_not_called()


@pytest.mark.parametrize("reply,expected", [("APPROVE", True), ("DENY", False), ("APPROVE please", False)])
def test_desktop_reviewer_projection_uses_only_its_own_route(auto, monkeypatch, tmp_path, reply, expected):
    """Load native-style YAML and use the real provider router, stopping at the network boundary."""
    from agent import auxiliary_client as aux
    values = {
        "approvals": {"mode": "smart"},
        "model": {"provider": "custom", "default": "executor", "base_url": "https://example.invalid/v1"},
        "auxiliary": {"approval": {"provider": "custom", "model": "reviewer", "timeout": 1,
                                   "base_url": "http://localhost:9292/v1", "key_env": "GUARDIAN_HARNESS_REV_API_KEY",
                                   "fallback_chain": []}},
    }
    monkeypatch.setenv("GUARDIAN_HARNESS_REV_API_KEY", "synthetic-only")
    (tmp_path / "config.yaml").write_text(yaml.safe_dump(values))
    config._LOAD_CONFIG_CACHE.clear()
    sent = []
    def capture(client, options, task, **_):
        sent.append((task, options["model"], str(client.base_url).rstrip("/"), client.api_key == "synthetic-only"))
        return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=reply))])
    monkeypatch.setattr(aux, "_create_with_progress", capture)
    result = approval.check_all_command_guards(COMMAND, "local")
    assert sent == [("approval", "reviewer", "http://localhost:9292/v1", True)]
    assert result["approved"] is expected


def test_out_of_scope_not_sent_to_reviewer(auto, monkeypatch):
    review = Mock(return_value="approve")
    monkeypatch.setattr(approval_smart, "_smart_approve", review)
    assert approval.check_execute_code_guard("import os", "local")["reason_code"] == "outside_auto_scope"
    review.assert_not_called()


def test_approval_after_mode_change_is_stale(auto, monkeypatch):
    def review(*_):
        auto("manual")
        return "approve"
    monkeypatch.setattr(approval_smart, "_smart_approve", review)
    result = approval.check_all_command_guards(COMMAND, "local")
    assert result["decision"] == "deny" and result["reason_code"] == "mode_changed"


@pytest.mark.parametrize("case", ["multi", "tools", "truncated", "refusal"])
def test_contradictory_approval_is_not_a_grant(auto, monkeypatch, case):
    from agent import auxiliary_client as aux
    message = SimpleNamespace(content="APPROVE", tool_calls=["unexpected"] if case == "tools" else [],
                              refusal="refused" if case == "refusal" else None)
    choice = SimpleNamespace(message=message, finish_reason="length" if case == "truncated" else "stop")
    monkeypatch.setattr(aux, "call_llm", lambda **_: SimpleNamespace(choices=[choice] * (2 if case == "multi" else 1)))
    result = approval.check_all_command_guards(COMMAND, "local")
    assert result["decision"] == "deny" and result["reason_code"] == "invalid_response"



def test_live_codex_session_loses_disabled_approval_bypass_after_auto_switch(auto, monkeypatch):
    from agent.codex_runtime import _ensure_codex_session
    auto("off")
    callback = Mock(return_value="once")
    monkeypatch.setattr("tools.terminal_tool._get_approval_callback", lambda: callback)
    agent = SimpleNamespace(session_cwd="/tmp")
    _ensure_codex_session(agent)
    session = agent._codex_session
    assert session._decide_exec_approval({"command": "pwd"}) == "accept"
    auto("smart")
    assert session._decide_exec_approval({"command": "pwd"}) == "decline"
    assert session._decide_apply_patch_approval({"reason": "test"}) == "decline"
    callback.assert_not_called()
