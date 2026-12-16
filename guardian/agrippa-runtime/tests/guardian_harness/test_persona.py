"""Product identity/defaults are scoped; cosmetic signals never rewrite content."""
from pathlib import Path
from types import SimpleNamespace

from agrippa_constants import set_agrippa_home_override, reset_agrippa_home_override
from agrippa_cli.default_soul import DEFAULT_SOUL_MD
from guardian_harness.persona import DEFAULT_IDENTITY, HELP_GUIDANCE


def test_product_defaults_preserve_custom_soul_and_profile_round_trip(tmp_path, monkeypatch):
    from agrippa_cli.config import _ensure_default_soul_md
    from agent.system_prompt import build_system_prompt
    from tests.agent.test_system_prompt import _make_agent
    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    monkeypatch.chdir(tmp_path)
    a, b = tmp_path / 'home-a', tmp_path / 'home-b'
    a.mkdir(); b.mkdir()
    monkeypatch.setenv('AGRIPPA_HOME', str(a))
    monkeypatch.setenv('GUARDIAN_HARNESS', '1')
    # The current old product seed (not just the legacy scaffold) is migrated.
    (a / 'SOUL.md').write_text(DEFAULT_SOUL_MD)
    custom = 'User-owned persona: precise French answers. Preserve my symbol: ☀.\r\n'
    (b / 'SOUL.md').write_bytes(custom.encode())
    prompts = []
    for home in (a, b, a):
        token = set_agrippa_home_override(home)
        try:
            _ensure_default_soul_md(home)
            agent = _make_agent(_session_db=SimpleNamespace(db_path=home / 'state.db'))
            prompts.append(build_system_prompt(agent))
        finally:
            reset_agrippa_home_override(token)
    assert prompts[0].startswith(DEFAULT_IDENTITY) and prompts[2].startswith(DEFAULT_IDENTITY)
    assert all(HELP_GUIDANCE in prompt for prompt in prompts)
    assert custom.strip() in prompts[1] and custom.strip() not in prompts[0] + prompts[2]
    assert (b / 'SOUL.md').read_bytes() == custom.encode()
    assert (a / 'SOUL.md').read_text() == DEFAULT_IDENTITY
    assert __import__('os').environ['AGRIPPA_HOME'] == str(a)

    from guardian_harness.persona import _PREVIOUS_SEED, default_soul
    assert "Guardian" not in DEFAULT_IDENTITY + HELP_GUIDANCE
    assert default_soul(_PREVIOUS_SEED.replace("\n", "\r\n")) == DEFAULT_IDENTITY
    assert default_soul(_PREVIOUS_SEED + " Speak Italian.") is None

    # A linked, read-only upstream seed is rendered as Agrippa without writing
    # through a user-owned symlink. Non-product callers keep upstream behavior.
    linked_home = tmp_path / 'linked'; linked_home.mkdir()
    target = tmp_path / 'linked-default'; target.write_text(DEFAULT_SOUL_MD)
    (linked_home / 'SOUL.md').symlink_to(target)
    token = set_agrippa_home_override(linked_home)
    try:
        _ensure_default_soul_md(linked_home)
        assert target.read_text() == DEFAULT_SOUL_MD
        assert build_system_prompt(_make_agent()).startswith(DEFAULT_IDENTITY)
    finally:
        reset_agrippa_home_override(token)
    monkeypatch.delenv('GUARDIAN_HARNESS')
    ordinary = tmp_path / 'ordinary'; ordinary.mkdir()
    token = set_agrippa_home_override(ordinary)
    try:
        _ensure_default_soul_md(ordinary)
        assert (ordinary / 'SOUL.md').read_text() == DEFAULT_SOUL_MD
        assert HELP_GUIDANCE not in build_system_prompt(_make_agent())
    finally:
        reset_agrippa_home_override(token)


def test_spinner_and_reactions_are_plain_without_filtering_reasoning_or_tool_events(monkeypatch):
    from tui_gateway import server
    from agent.turn_context import _emit_reaction
    from agent.turn_iteration_prep import announce_api_call
    events = []
    monkeypatch.setenv('GUARDIAN_HARNESS', '1')
    monkeypatch.setattr(server, '_emit', lambda kind, sid, payload: events.append((kind, sid, payload)))
    callbacks = server._agent_cbs('synthetic-session')
    agent = SimpleNamespace(quiet_mode=True, verbose_logging=False, **callbacks)
    announce_api_call(agent, messages=[], api_messages=[], api_call_count=1, approx_tokens=0, total_chars=0)
    agent.thinking_callback('')  # retains the core's clear-indicator signal
    _emit_reaction(agent, 'ily <3')
    assert events == [('thinking.delta', 'synthetic-session', {'text': 'Thinking'}),
                      ('thinking.delta', 'synthetic-session', {'text': ''})]
    text = 'Quoted user symbols: ✅ <3; actual reasoning remains intact.'
    callbacks['reasoning_callback'](text)
    callbacks['tool_gen_callback']('read_file')
    assert events[-2][2]['text'] == text and events[-1][0] == 'tool.generating'
    assert callbacks['reaction_callback'] is None
    monkeypatch.delenv('GUARDIAN_HARNESS')
    upstream = server._agent_cbs('upstream')
    upstream['thinking_callback']('upstream custom label')
    _emit_reaction(SimpleNamespace(**upstream), 'ily <3')
    assert events[-2][2]['text'] == 'upstream custom label'
    assert events[-1] == ('reaction', 'upstream', {'kind': 'vibe'})
