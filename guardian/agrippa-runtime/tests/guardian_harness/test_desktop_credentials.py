"""The selected desktop account must survive import, restart and alias resolution."""
import pytest
import yaml

from agent.secret_scope import reset_secret_scope, set_multiplex_active, set_secret_scope
from agrippa_cli.auth import AuthError
from agrippa_cli.runtime_provider import resolve_runtime_provider
from agrippa_constants import reset_agrippa_home_override, set_agrippa_home_override
from guardian_harness.blocks import atomic_private
from guardian_harness.runtime_config import install_routing


KEY = 'GUARDIAN_HARNESS_2CECC3DB_8A17_4166_80BD_33F03FC3D27A_API_KEY'
BASE = 'https://fixture.example/tenant/v1'
ROUTE = {'provider': 'custom', 'default': 'fixture-model', 'base_url': BASE, 'key_env': KEY}


@pytest.fixture
def launch(tmp_path, monkeypatch):
    token = set_agrippa_home_override(tmp_path)
    monkeypatch.setenv('GUARDIAN_HARNESS', '1')
    monkeypatch.setenv(KEY, 'process-default-key')
    monkeypatch.setenv('OPENAI_API_KEY', 'unrelated-provider-key')

    def prepare(route):
        atomic_private(tmp_path / 'guardian-routing.yaml', yaml.safe_dump({'model': route}).encode())
        return install_routing(tmp_path)

    try:
        yield prepare
    finally:
        reset_agrippa_home_override(token)


@pytest.mark.parametrize('mode', ['chat_completions', 'anthropic_messages'])
def test_selected_account_wins_after_restart_and_resume(launch, tmp_path, monkeypatch, mode):
    route = {**ROUTE, 'api_mode': mode}
    # Earlier installs share a URL with this account and the desktop may
    # resume with an explicit base URL. Neither should change the key.
    monkeypatch.setattr('agrippa_cli.runtime_provider._try_resolve_from_custom_pool',
                        lambda *a, **kw: {'api_key': 'different-account'})
    scope = set_secret_scope({KEY: 'selected-key'})
    try:
        assert launch(route)
        for kwargs in [{}, {'requested': 'custom', 'explicit_base_url': BASE + '/'}]:
            assert not launch(route)
            result = resolve_runtime_provider(**kwargs)
            assert result['provider'] == 'custom'
            assert result['base_url'] == BASE
            assert result['api_key'] == 'selected-key'
            assert result['api_mode'] == mode
    finally:
        reset_secret_scope(scope)
    assert 'selected-key' not in (tmp_path / 'config.yaml').read_text()


def test_missing_profile_key_does_not_borrow_default_or_treat_cloud_as_local(launch):
    launch(ROUTE)
    set_multiplex_active(True)
    scope = set_secret_scope({})
    try:
        with pytest.raises(AuthError, match='Sign in'):
            resolve_runtime_provider()
    finally:
        reset_secret_scope(scope)
        set_multiplex_active(False)


def test_missing_key_with_another_provider_in_the_environment(launch, monkeypatch):
    launch(ROUTE)
    monkeypatch.delenv(KEY)
    with pytest.raises(AuthError, match='Sign in'):
        resolve_runtime_provider()


def test_explicit_fallback_does_not_reuse_primary(launch):
    launch(ROUTE)
    result = resolve_runtime_provider(requested='custom', explicit_base_url=BASE, explicit_api_key='fallback-key')
    assert result['api_key'] == 'fallback-key'


@pytest.mark.parametrize('override', [BASE + '/alternative', 'https://other.example/v1'])
def test_explicit_endpoint_must_match_entire_route(launch, override):
    launch(ROUTE)
    result = resolve_runtime_provider(requested='custom', explicit_base_url=override)
    assert result['base_url'] == override
    assert result['api_key'] != 'process-default-key'


def test_mutating_an_alias_cannot_retarget_the_bound_key(launch, tmp_path):
    launch(ROUTE)
    changed = {**ROUTE, 'base_url': 'https://other.example/v1'}
    atomic_private(tmp_path / 'config.yaml', yaml.safe_dump({'model': changed}).encode())
    assert not launch(ROUTE)
    result = resolve_runtime_provider(requested='custom', explicit_base_url=changed['base_url'])
    assert result['api_key'] != 'process-default-key'


@pytest.mark.parametrize('options', [
    {'base_url': 'http://127.0.0.1:11434/v1', 'agrippa_local': True},
    {'base_url': BASE, 'agrippa_no_auth': True},
])
def test_anonymous_endpoint_never_uses_ambient_key(launch, options):
    launch({**ROUTE, **options})
    assert resolve_runtime_provider()['api_key'] == 'local-no-auth'


def test_only_desktop_vault_names_are_read(launch):
    launch({**ROUTE, 'key_env': 'OPENAI_API_KEY'})
    assert resolve_runtime_provider()['api_key'] != 'unrelated-provider-key'


def test_cli_keeps_existing_custom_resolution(launch, monkeypatch):
    launch(ROUTE)
    monkeypatch.delenv('GUARDIAN_HARNESS')
    assert resolve_runtime_provider()['api_key'] != 'process-default-key'
