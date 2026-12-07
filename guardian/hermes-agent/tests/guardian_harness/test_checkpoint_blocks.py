"""Guardian private Git and encrypted incremental content contracts."""
import os
import subprocess
from pathlib import Path

import pytest

from guardian_harness.blocks import BlockStore, Vault, canonical
from guardian_harness.workspace import Workspace


def stores(tmp_path):
    key = os.urandom(32)
    return (BlockStore(tmp_path / 'a', key, 'account', 'workspace'),
            BlockStore(tmp_path / 'b', key, 'account', 'workspace'))


def test_incremental_blocks_restore_without_source_and_keep_git_index(tmp_path):
    a, b = stores(tmp_path)
    source = tmp_path / 'work'; source.mkdir()
    subprocess.run(['git', 'init', '-q', str(source)], check=True)
    (source / 'hello.txt').write_text('baseline')
    subprocess.run(['git', '-C', str(source), 'add', 'hello.txt'], check=True)
    index = (source / '.git/index').read_bytes()
    head = (source / '.git/HEAD').read_bytes()
    (source / '.env').write_text('PRIVATE_KEY=do-not-sync')
    work = Workspace(source, tmp_path / 'private-git', a)
    first = work.capture()
    (source / 'hello.txt').write_text('next version')
    (source / 'other.txt').write_text('unchanged')
    second = work.capture(first)
    old_ids = set(a.ids())
    (source / 'hello.txt').write_text('final')
    third = work.capture(second)
    assert set(a.ids()) - old_ids
    assert third['files']['other.txt'] == second['files']['other.txt']
    assert (source / '.git/index').read_bytes() == index
    assert (source / '.git/HEAD').read_bytes() == head
    assert '.env' not in third['files']
    assert '.env' in third['excluded']
    for ident in third['blocks']:
        b.accept(ident, a.wire(ident))
    target = tmp_path / 'restored'
    Workspace.restore(third, target, tmp_path / 'target-git', b)
    assert (target / 'hello.txt').read_text() == 'final'
    assert (target / 'other.txt').read_text() == 'unchanged'
    assert not (target / '.env').exists()
    assert Workspace(target, tmp_path / 'verify-git', b).capture()['tree'] == third['tree']
    assert work.capture(third) == third
    with pytest.raises(FileExistsError):
        Workspace.restore(third, target, tmp_path / 'target-git', b)


def test_blocks_are_account_bound_authenticated_and_deduplicated(tmp_path):
    a, b = stores(tmp_path)
    ident = a.put(b'secret payload')
    assert a.put(b'secret payload') == ident
    wire = a.wire(ident)
    assert b'secret payload' not in wire
    b.accept(ident, wire)
    assert b.get(ident) == b'secret payload'
    with pytest.raises(ValueError):
        b.accept(ident, wire[:-1] + bytes([wire[-1] ^ 1]))
    wrong = BlockStore(tmp_path / 'c', a.key, 'other-account', 'workspace')
    with pytest.raises(ValueError):
        wrong.accept(ident, wire)
    with pytest.raises(ValueError):
        a.put(b'x' * 8193)


def test_snapshot_manifest_seal_is_bound_to_identity(tmp_path):
    vault = Vault(tmp_path / 'vault', 'account', 'device')
    key_id, key = vault.create_key()
    sealed = vault.seal({'version': 1, 'value': 'private context'}, key_id, 'session')
    assert 'private context' not in canonical(sealed).decode()
    assert vault.open(sealed, 'session')['value'] == 'private context'
    with pytest.raises(ValueError):
        vault.open(sealed, 'another-session')
    reopened = Vault(tmp_path / 'vault', 'account', 'device')
    assert reopened.key(key_id) == key


def test_workspace_rejects_symlinks_and_malicious_restore(tmp_path):
    a, b = stores(tmp_path)
    source = tmp_path / 'src'; source.mkdir()
    (source / 'escape').symlink_to(tmp_path)
    with pytest.raises(ValueError):
        Workspace(source, tmp_path / 'git', a).capture()
    with pytest.raises(ValueError):
        Workspace.restore({'version': 1, 'files': {'../escape': {}}, 'directories': [],
                           'tree': '', 'blocks': []}, tmp_path / 'dst', tmp_path / 'git2', b)


def test_watcher_checkpoints_changes_without_an_agent(tmp_path):
    import queue
    from guardian_harness.workspace import WorkspaceWatcher
    a, _ = stores(tmp_path)
    root = tmp_path / 'watch'; root.mkdir()
    (root / 'file.txt').write_text('one')
    workspace = Workspace(root, tmp_path / 'watch-git', a)
    events = queue.Queue()
    previous = [None]
    def changed():
        previous[0] = workspace.capture(previous[0])
        events.put(previous[0])
    watcher = WorkspaceWatcher(workspace, changed, lambda failure: events.put(failure))
    watcher.start()
    try:
        first = events.get(timeout=10)
        assert isinstance(first, dict)
        (root / 'file.txt').write_text('two')
        second = events.get(timeout=10)
        assert isinstance(second, dict)
        assert second['files']['file.txt']['hash'] != first['files']['file.txt']['hash']
        (root / 'file.txt').unlink()
        third = events.get(timeout=10)
        assert third['deleted'] == ['file.txt']
    finally:
        watcher.stop()
