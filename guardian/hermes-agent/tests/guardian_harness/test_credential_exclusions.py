"""Credential ciphertext, temporary files, and backups are device-local, never snapshots."""
import os
from pathlib import Path

import pytest

from guardian_harness.blocks import BlockStore
from guardian_harness.extensions import ExtensionError, ExtensionRegistry
from guardian_harness.workspace import Workspace


def test_private_vault_never_enters_git_blocks_or_restored_workspace(tmp_path):
    root = tmp_path / 'source'; root.mkdir()
    (root / 'notes.txt').write_bytes(b'portable content')
    private = root / 'CredentialVault'; private.mkdir()
    (private / 'credentials.v1.enc').write_bytes(b'synthetic ciphertext')
    for name in ('credentials.v1.enc', 'credentials.v1.enc.backup', '.credentials.v1.enc.tmp', '.vault-fixture'):
        (root / name).write_bytes(b'synthetic ciphertext')
    blocks = BlockStore(tmp_path / 'blocks', os.urandom(32), 'synthetic-account', 'synthetic-workspace')
    workspace = Workspace(root, tmp_path / 'git', blocks)
    captured = workspace.capture()
    assert set(captured['files']) == {'notes.txt'}
    assert 'CredentialVault/' in captured['excluded']
    assert b'synthetic ciphertext' not in b''.join(blocks.get(key) for key in captured['blocks'])
    restored = tmp_path / 'restored'
    Workspace.restore(captured, restored, tmp_path / 'restored-git', blocks)
    assert {path.name for path in restored.iterdir()} == {'notes.txt'}
    assert workspace._git('ls-tree', '-r', '--name-only', captured['tree']).splitlines() == [b'notes.txt']


def test_vault_names_rejected_by_extension_capture(tmp_path):
    blocks = BlockStore(tmp_path / 'blocks', os.urandom(32), 'synthetic-account', 'synthetic-workspace')
    for index, name in enumerate(('CredentialVault/credentials.v1.enc', 'credentials.v1.enc',
                                  'credentials.v1.enc.backup', '.credentials.v1.enc.tmp', '.vault-fixture')):
        root = tmp_path / f'extensions-{index}'; root.mkdir()
        (root / 'SKILL.md').write_bytes(b'synthetic skill')
        secret = root / name; secret.parent.mkdir(parents=True, exist_ok=True)
        secret.write_bytes(b'synthetic ciphertext')
        registry = ExtensionRegistry({'skills': root}, blocks, tmp_path / f'state-{index}', 'synthetic-device', 'synthetic-account')
        with pytest.raises(ExtensionError):
            registry.capture()
