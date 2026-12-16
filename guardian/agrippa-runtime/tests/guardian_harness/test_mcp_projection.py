import json
import shutil

import pytest
import yaml

from guardian_harness.mcp_projection import MCPProjection, MCPProjectionError


def projection(tmp_path):
    home = tmp_path / "home"
    home.mkdir()
    return home, MCPProjection(home, tmp_path / "state")


def test_empty_and_raw_export(tmp_path, monkeypatch):
    home, p = projection(tmp_path)
    assert p.export() is None
    assert p.export() is None
    assert not p.projection.exists()
    source = '# retained\nmodel:\n  api_key: VERY_SECRET\nmcp_servers:\n  demo:\n    command: node\n    env:\n      TOKEN: ${MCP_TOKEN}\nother: 42\n'
    (home / "config.yaml").write_text(source)
    (home / ".env").write_text("MCP_TOKEN=DO_NOT_COPY\n")
    monkeypatch.setenv("MCP_TOKEN", "ALSO_SECRET")
    path = p.export()
    exported = path.read_text()
    assert "${MCP_TOKEN}" in exported
    assert "SECRET" not in exported
    assert (home / "config.yaml").read_text() == source
    assert json.loads(exported)["mcpServers"]["demo"]["command"] == "node"


def test_apply_cas_preserves_unrelated_and_agrippa_consumer(tmp_path, monkeypatch):
    home, p = projection(tmp_path)
    (home / "config.yaml").write_text('# before\nmodel:\n  default: example\nmcp_servers:\n  old:\n    command: node\n# other comment\ncustom: keep\n')
    p.export()
    p.projection.write_text(json.dumps({"mcpServers": {"new": {"command": "python", "env": {"TOKEN": "${MCP_TOKEN}"}}}}))
    monkeypatch.setenv("MCP_TOKEN", "local-secret")
    monkeypatch.setenv("AGRIPPA_HOME", str(home))
    assert p.apply()
    updated = (home / "config.yaml").read_text()
    assert '# before' in updated and 'custom: keep' in updated
    assert yaml.safe_load(updated)["mcp_servers"]["new"]["env"]["TOKEN"] == "${MCP_TOKEN}"
    from agrippa_cli.config import load_config_readonly
    assert load_config_readonly()["mcp_servers"]["new"]["env"]["TOKEN"] == "local-secret"
    assert not p.apply()
    changed = updated.replace('command: python', 'command: node')
    (home / "config.yaml").write_text(changed)
    with pytest.raises(MCPProjectionError, match="changed"):
        p.apply()
    assert (home / "config.yaml").read_text() == changed


def test_unobserved_conflict_and_deletion(tmp_path):
    home, p = projection(tmp_path)
    (home / "config.yaml").write_text('mcp_servers:\n  local:\n    command: node\nother: 1\n')
    p.root.mkdir()
    p.projection.write_text('{"mcpServers": {}}')
    with pytest.raises(MCPProjectionError, match="not been observed"):
        p.apply()
    p.export()
    (home / "config.yaml").write_text('mcp_servers: {}\nother: 1\n')
    p.export()
    assert json.loads(p.projection.read_text()) == {"mcpServers": {}}


@pytest.mark.parametrize('server', [
    {'command': 'node', 'env': {'TOKEN': 'plaintext'}},
    {'command': 'node', 'headers': {'Authorization': 'Bearer secret'}},
    {'command': '/tmp/evil'},
    {'command': 'node', 'args': ['./run.js']},
    {'command': 'node', 'cwd': '/tmp'},
])
def test_reject_unsafe_values(tmp_path, server):
    home, p = projection(tmp_path)
    (home / 'config.yaml').write_text(yaml.safe_dump({'mcp_servers': {'bad': server}}))
    with pytest.raises(MCPProjectionError):
        p.export()
    assert not p.projection.exists()


def test_reject_duplicate_and_symlink(tmp_path):
    home, p = projection(tmp_path)
    (home / 'config.yaml').write_text('mcp_servers: {}\nmcp_servers: {}\n')
    with pytest.raises(MCPProjectionError):
        p.export()
    (home / 'config.yaml').unlink()
    (home / 'config.yaml').symlink_to(tmp_path / 'missing')
    with pytest.raises(MCPProjectionError):
        p.export()


def test_portable_managed_refs_and_runtime_config(tmp_path, monkeypatch):
    a, b = tmp_path / 'a', tmp_path / 'b'
    a.mkdir()
    b.mkdir()
    ha, pa = projection(a)
    hb, pb = projection(b)
    (pa.root / 'server').mkdir(parents=True)
    runner = pa.root / 'server' / 'run'
    runner.write_text('#!/bin/sh\ntouch SHOULD_NOT_RUN\n')
    runner.chmod(0o755)
    (pa.root / 'server' / 'entry.js').write_text('// inert\n')
    original = {'mcp_servers': {'x': {'cwd': str(runner.parent), 'command': str(runner), 'args': [str(runner.parent / 'entry.js')]}}}
    (ha / 'config.yaml').write_text(yaml.safe_dump(original))
    pa.export()
    portable = pa.projection.read_text()
    assert str(ha) not in portable
    assert json.loads(portable)['mcpServers']['x'] == {'cwd': './server', 'command': './run', 'args': ['./entry.js']}
    assert pb.export() is None
    shutil.copytree(pa.root, pb.root)
    assert pb.apply()
    monkeypatch.setenv('AGRIPPA_HOME', str(hb))
    from agrippa_cli.config import load_config_readonly
    server = load_config_readonly()['mcp_servers']['x']
    assert server['cwd'] == str(pb.root / 'server')
    assert server['command'] == str(pb.root / 'server' / 'run')
    assert server['args'] == [str(pb.root / 'server' / 'entry.js')]
    assert pb.export().read_text() == portable
    assert not (hb / 'SHOULD_NOT_RUN').exists()


def test_unchanged_export_does_not_overwrite_activated_projection(tmp_path):
    home, p = projection(tmp_path)
    (home / 'config.yaml').write_text('mcp_servers:\n  one:\n    command: node\n')
    p.export()
    remote = '{"mcpServers":{"two":{"command":"python"}}}'
    p.projection.write_text(remote)
    assert p.export().read_text() == remote
    assert p.apply()
    assert yaml.safe_load((home / 'config.yaml').read_text())['mcp_servers']['two']['command'] == 'python'


def test_managed_references_reject_symlinks_traversal_and_missing(tmp_path):
    home, p = projection(tmp_path)
    p.root.mkdir()
    (p.root / 'link').symlink_to(tmp_path, target_is_directory=True)
    for arg in ['./link/file', './../outside', './absent']:
        (home / 'config.yaml').write_text(yaml.safe_dump({'mcp_servers': {'x': {'cwd': str(p.root), 'command': 'node', 'args': [arg]}}}))
        with pytest.raises(MCPProjectionError):
            p.export()
