"""The desktop passes provider settings and explicit notes through different paths."""
import json

import pytest
import yaml

from guardian_harness.blocks import atomic_private
from guardian_harness.desktop_preferences import disabled_toolsets, turn_guidance
from guardian_harness.runtime_config import install_routing


@pytest.mark.parametrize('name,expected', [
    ('files', {'file'}),
    ('terminal', {'terminal', 'code_execution'}),
    ('memory', {'memory', 'session_search'}),
    ('skills', {'skills'}),
])
def test_tool_selection(name, expected):
    assert set(disabled_toolsets({name: False})) == expected | {'delegation'}
    assert disabled_toolsets({name: True}) == []


def test_invalid_settings_cannot_replace_a_working_projection(tmp_path):
    config = tmp_path / 'config.yaml'
    original = b'model: {default: fixture}\n'
    atomic_private(config, original)
    for invalid in [{'files': 0}, {'terminal': 'false'}, {'shell': True}, ['memory']]:
        data = yaml.safe_dump({'agrippa_capabilities': invalid}).encode()
        atomic_private(tmp_path / 'guardian-routing.yaml', data)
        with pytest.raises(ValueError):
            install_routing(tmp_path)
        assert config.read_bytes() == original


def test_guidance_does_not_enter_saved_intent():
    params = {'conversation_id': 'conversation', 'operation_id': 'test', 'text': 'example'}
    record, text = turn_guidance(params)
    assert record == params and not text
    request = {**params, 'desktop_context': {'memory': ['prefer tall trees'], 'skills': ['explain with diagrams']}}
    record, text = turn_guidance(request)
    assert 'prefer tall trees' in text and 'explain with diagrams' in text
    assert 'prefer tall trees' not in json.dumps(record)
    assert 'explain with diagrams' not in json.dumps(record)
    assert record == turn_guidance(request)[0]
    assert record != turn_guidance({**params, 'desktop_context': {'memory': ['prefer short trees']}})[0]


def test_guidance_retains_only_whole_entries():
    params = {'desktop_context': {'memory': ['简' * 12000], 'skills': ['写清步骤']}}
    record, text = turn_guidance(params)
    assert '简' not in text and '写清步骤' in text
    assert set(record) == {'context_digest'}


def test_native_effort_is_scoped_to_execution_and_removed_on_reset(tmp_path):
    config = tmp_path / 'config.yaml'
    proposal = tmp_path / 'guardian-routing.yaml'
    agent = {'reasoning_effort': 'high', 'reasoning_overrides': {'test': 'low'}}
    atomic_private(config, yaml.safe_dump({'agent': agent}).encode())
    route = {'provider': 'custom', 'default': 'test'}
    for effort in ('xhigh', None):
        model = {**route, **({'agrippa_reasoning_effort': effort} if effort else {})}
        atomic_private(proposal, yaml.safe_dump({'model': model}).encode())
        assert install_routing(tmp_path)
        assert yaml.safe_load(config.read_bytes()) == {'agent': agent, 'model': model}
    prior = config.read_bytes()
    for invalid in ('bogus', True, None, ['high'], 'default', 'ultra'):
        atomic_private(proposal, yaml.safe_dump({'model': {**route, 'agrippa_reasoning_effort': invalid}}).encode())
        with pytest.raises(ValueError):
            install_routing(tmp_path)
        assert config.read_bytes() == prior
