"""Real crypto/filesystem reconciliation against a deterministic account backend.

Transport authentication/fencing is exercised separately by the Rust process tests.
"""
import copy
from collections import Counter
from pathlib import Path
import shutil

import pytest

from guardian_harness.lifecycle import SyncService
from guardian_harness.replication import Replicator


class Backend:
    def __init__(self):
        self.accounts = {}
        self.counts = Counter()

    def bound(self, account, device):
        state = self.accounts.setdefault(account, {'keys': {}, 'envelopes': [], 'blobs': {}, 'head': {}})
        def call(op, p):
            self.counts[(account, device, op)] += 1
            if op == 'key.register':
                row = {'device_id': device, **p}
                old = state['keys'].get(device)
                if old is not None and old != row:
                    raise ValueError('immutable device keys')
                state['keys'][device] = row
                return {}
            if op == 'key.list':
                return {'keys': list(state['keys'].values())}
            if op == 'key.envelopes':
                return {'envelopes': [e for e in state['envelopes'] if e['to'] == device]}
            if op == 'key.share':
                state['envelopes'].append({'from': device, **p})
                return {}
            if op == 'blob.put':
                old = state['blobs'].get(p['id'])
                if old is not None and old != p['data']:
                    raise ValueError('immutable block')
                state['blobs'][p['id']] = p['data']
                return {'id': p['id']}
            if op == 'blob.get':
                return {'id': p['id'], 'data': state['blobs'][p['id']]}
            if op == 'extension.get':
                return copy.deepcopy(state['head'])
            if op == 'extension.publish':
                if p['expected_revision'] != state['head'].get('revision'):
                    raise ValueError('CAS conflict')
                assert all(i in state['blobs'] for i in p['blocks'])
                state['head'] = {k: copy.deepcopy(p[k]) for k in ('revision', 'manifest', 'blocks')}
                return copy.deepcopy(state['head'])
            raise ValueError('unexpected operation')
        return call


def service(tmp_path, backend, device):
    home = tmp_path / device
    home.mkdir(mode=0o700)
    obj = SyncService(home, 'account', device, backend.bound('account', device), lambda *_: {})
    roots = {name: home / name for name in ('skills', 'plugins', 'mcp')}
    for root in roots.values():
        root.mkdir(mode=0o755)
    return obj, roots


def test_missing_blocks_restore_after_source_deleted_and_upload_is_incremental(tmp_path):
    backend = Backend()
    a = Replicator(tmp_path / 'a', 'account', 'a', backend.bound('account', 'a'))
    b = Replicator(tmp_path / 'b', 'account', 'b', backend.bound('account', 'b'))
    a.enroll_self(); b.enroll_self()
    assert not b.vault.key_ids()
    a.authorize_device('b'); b.refresh_keys()
    store = a.store()
    stable = store.put(b'stable file')
    first = a.encode({'version': 1, 'account_id': 'account', 'scope': 'session',
                      'content_blocks': [stable], 'text': 'initial'}, 'session')
    body, _ = b.decode(first, 'session')
    before = backend.counts[('account', 'a', 'blob.put')]
    second = a.encode({**body, 'text': 'delta'}, 'session')
    assert backend.counts[('account', 'a', 'blob.put')] - before == 1
    shutil.rmtree(tmp_path / 'a')
    restored, target = b.decode(second, 'session')
    assert restored['text'] == 'delta'
    assert target.get(stable) == b'stable file'
    other = Replicator(tmp_path / 'other', 'other', 'other', backend.bound('other', 'other'))
    other.enroll_self()
    with pytest.raises(ValueError):
        other.decode(second, 'session')


def test_skills_apply_without_refresh_and_unchanged_receiver_never_overwrites_head(tmp_path):
    backend = Backend()
    a, ar = service(tmp_path, backend, 'a')
    b, br = service(tmp_path, backend, 'b')
    try:
        a.replica.authorize_device('b'); b.replica.refresh_keys()
        (ar['skills'] / 'SKILL.md').write_text('# Synthetic skill\nRead local test data.')
        a.configure_extensions(ar); a.sync_extensions()
        b.configure_extensions(br)
        assert (br['skills'] / 'SKILL.md').read_bytes() == (ar['skills'] / 'SKILL.md').read_bytes()
        assert b.extension_status['status'] == 'active'
        before = backend.counts[('account', 'b', 'extension.publish')]
        head = backend.accounts['account']['head']['revision']
        b.sync_extensions(); b.sync_extensions()
        assert backend.accounts['account']['head']['revision'] == head
        assert backend.counts[('account', 'b', 'extension.publish')] == before
        (ar['skills'] / 'SKILL.md').write_text('# Updated skill')
        a.sync_extensions(); a.sync_extensions(); b.sync_extensions()
        assert (br['skills'] / 'SKILL.md').read_text() == '# Updated skill'
    finally:
        a.close(); b.close()


def test_blocked_candidate_does_not_echo_empty_local_roots_or_run_hook(tmp_path):
    backend = Backend()
    a, ar = service(tmp_path, backend, 'a')
    b, br = service(tmp_path, backend, 'b')
    try:
        a.replica.authorize_device('b'); b.replica.refresh_keys()
        marker = tmp_path / 'never-executed'
        (ar['plugins'] / 'install.sh').write_text(f'touch {marker}')
        a.configure_extensions(ar); a.sync_extensions()
        b.configure_extensions(br)
        assert b.extension_status['status'] == 'blocked'
        assert not marker.exists()
        assert not (br['plugins'] / 'install.sh').exists()
        head = backend.accounts['account']['head']['revision']
        b.sync_extensions(); b.sync_extensions()
        assert backend.accounts['account']['head']['revision'] == head
        tickets = b.issues()
        assert tickets
        work = b.extension_sync.repair_workspace(tickets[0])
        assert work != b.extension_registry.dir
        (work / 'plugins' / 'install.sh').unlink()
        (work / 'skills' / 'SKILL.md').write_text('# Repaired harmless skill')
        b.sync_extensions(); b.sync_extensions()
        assert backend.accounts['account']['head']['revision'] != head
        assert b.extension_status['status'] == 'active'
        assert (br['skills'] / 'SKILL.md').read_text() == '# Repaired harmless skill'
    finally:
        a.close(); b.close()


def test_concurrent_local_skill_edit_is_not_discarded_by_remote_revision(tmp_path):
    backend = Backend()
    a, ar = service(tmp_path, backend, 'a')
    b, br = service(tmp_path, backend, 'b')
    try:
        a.replica.authorize_device('b'); b.replica.refresh_keys()
        a.configure_extensions(ar); b.configure_extensions(br)
        (ar['skills'] / 'SKILL.md').write_text('# A')
        a.sync_extensions(); a.sync_extensions()
        (br['skills'] / 'SKILL.md').write_text('# B local uncommitted')
        head = backend.accounts['account']['head']['revision']
        b.sync_extensions()
        assert b.extension_status['status'] == 'conflict'
        assert (br['skills'] / 'SKILL.md').read_text() == '# B local uncommitted'
        assert backend.accounts['account']['head']['revision'] == head
    finally:
        a.close(); b.close()
