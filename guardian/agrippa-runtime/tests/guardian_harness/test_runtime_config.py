import pytest
import yaml

from guardian_harness.blocks import atomic_private
from guardian_harness.runtime_config import install_routing


def test_native_routing_updates_preserve_mcp_plugins_and_other_auxiliary(tmp_path):
    home = tmp_path / 'account-a'; home.mkdir(mode=0o700)
    before = {'mcp_servers': {'demo': {'command': 'node', 'env': {'TOKEN': '${LOCAL_TOKEN}'}}},
              'plugins': {'disabled': ['example']}, 'model': {'default': 'old'},
              'auxiliary': {'compression': {'model': 'retained'}}, 'custom': {'keep': [1, 2]}}
    atomic_private(home / 'config.yaml', yaml.safe_dump(before).encode())
    proposal = {'model': {'default': 'synthetic', 'provider': 'custom', 'key_env': 'LOCAL_KEY'},
                'auxiliary': {'approval': {'model': 'reviewer'}, 'title_generation': {'enabled': False}}}
    atomic_private(home / 'guardian-routing.yaml', yaml.safe_dump(proposal).encode())
    assert install_routing(home)
    merged = yaml.safe_load((home / 'config.yaml').read_bytes())
    assert merged['mcp_servers'] == before['mcp_servers']
    assert merged['plugins'] == before['plugins']
    assert merged['custom'] == before['custom']
    assert merged['auxiliary']['compression'] == before['auxiliary']['compression']
    assert merged['model'] == proposal['model']
    assert merged['auxiliary']['title_generation'] == {'enabled': False}
    assert not install_routing(home)
    other = tmp_path / 'account-b'; other.mkdir(mode=0o700)
    atomic_private(other / 'guardian-routing.yaml', yaml.safe_dump(proposal).encode())
    assert install_routing(other)
    assert 'mcp_servers' not in yaml.safe_load((other / 'config.yaml').read_bytes())


def test_routing_proposal_cannot_supply_credentials_or_other_configuration(tmp_path):
    home = tmp_path / 'home'; home.mkdir(mode=0o700)
    for data in ({'auxiliary': {'title_generation': {'enabled': True}}}, {'mcp_servers': {'bad': {}}}, {'model': {'api_key': 'synthetic-not-a-key'}}):
        atomic_private(home / 'guardian-routing.yaml', yaml.safe_dump(data).encode())
        with pytest.raises(ValueError):
            install_routing(home)
    assert not (home / 'config.yaml').exists()
