import base64
import hashlib
import json
import os

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from guardian_harness.blocks import Vault, atomic_private, b64, canonical
from guardian_harness.lifecycle import SyncService
from guardian_harness.replication import Replicator
from tests.guardian_harness.test_lifecycle_recovery import tracked
from tests.guardian_harness.test_replication_service import Backend, service


def reopen_as_upgrade(original, backend):
    original.close()
    folder = original.replica.root / 'keys'
    previous = folder / 'synthetic-before-upgrade.json'
    (folder / 'device-v2.json').rename(previous)
    old = json.loads(previous.read_bytes())
    legacy = {k: old[k] for k in ('account', 'device', 'signing', 'keys')}
    legacy['encryption'] = b64(os.urandom(32))
    atomic_private(folder / 'device.json', canonical(legacy))
    state = original.root / 'extension-sync.json'
    if state.exists():
        baseline = json.loads(state.read_bytes())
        baseline.pop('key_id', None)
        atomic_private(state, canonical(baseline))
    backend.accounts[original.account]['keys'].pop(original.device)
    restored = SyncService(original.home, original.account, original.device,
                           backend.bound(original.account, original.device), original.rpc)
    restored._watch = lambda *_: None
    return restored


@pytest.mark.parametrize('fault', ['before', 'after'])
def test_existing_git_snapshot_rotates_all_blocks_once_despite_lost_ack(tmp_path, fault):
    sync, backend, db, workspace = tracked(tmp_path)
    try:
        sync.checkpoint('logical')
        old = backend.snapshots[sync.records['logical']['revision']]
        old_id = old['manifest']['key_id']
        sync = reopen_as_upgrade(sync, backend)
        old_body, old_store = sync.replica.decode(old, 'logical')
        backend.fault = fault
        with pytest.raises(OSError):
            sync.checkpoint('logical')
        assert sync.records['logical']['key_id'] == old_id
        pending = sync.records['logical']['pending_publication']['encoded']
        assert pending['manifest']['key_id'] != old_id
        sync.checkpoint('logical')
        assert sync.records['logical']['key_id'] == sync.replica.vault.write_key_id()
        assert sync.records['logical']['revision'] == pending['revision']
        new_body, new_store = sync.replica.decode(pending, 'logical')
        assert set(old_body['content_blocks']).isdisjoint(new_body['content_blocks'])
        for body, store in [(old_body, old_store), (new_body, new_store)]:
            chunks = body['workspace']['files']['sample']['chunks']
            assert store.unpack(chunks) == (workspace / 'sample').read_bytes()
        count = len(backend.publications)
        sync.checkpoint('logical')
        assert len(backend.publications) == count
    finally:
        sync.close()
        db.close()


def test_extensions_republish_under_fresh_key_without_changing_clean_roots(tmp_path):
    backend = Backend()
    source, roots = service(tmp_path, backend, 'a')
    target, other = service(tmp_path, backend, 'b')
    try:
        path = roots['skills'] / 'custom.md'
        path.write_text('initial')
        source.configure_extensions(roots)
        source.sync_extensions()
        before = backend.accounts['account']['head']
        old_id = before['manifest']['key_id']
        source = reopen_as_upgrade(source, backend)
        source.configure_extensions(roots)
        assert source.extension_status['status'] == 'active'
        assert backend.accounts['account']['head'] == before
        source.replica.authorize_device('b')
        target.replica.refresh_keys()
        target.configure_extensions(other)
        copy = other['skills'] / path.name
        assert copy.read_text() == 'initial'
        historical = target.replica.store(old_id)
        previous_ids = historical.ids()
        copy.write_text('updated')
        target.sync_extensions()
        target.sync_extensions()
        assert historical.ids() == previous_ids
        after = backend.accounts['account']['head']
        assert after['manifest']['key_id'] == source.replica.vault.write_key_id() != old_id
        source.sync_extensions()
        assert source.extension_status['status'] == 'active'
        assert path.read_text() == 'updated'
        target.close()
        target = SyncService(target.home, 'account', 'b', backend.bound('account', 'b'), target.rpc)
        target.configure_extensions(other)
        assert target.extension_status['status'] == 'active'
        assert backend.accounts['account']['head'] == after
    finally:
        source.close()
        target.close()


def test_archive_grant_requires_both_recipient_keys_and_bound_metadata(tmp_path):
    sender = Vault(tmp_path / 'sender', 'account', 'sender')
    recipient = Vault(tmp_path / 'recipient', 'account', 'recipient')
    other = Vault(tmp_path / 'other', 'account', 'other')
    key_id, key = sender.create_key()
    public = base64.b64decode(recipient.public_key, validate=True)
    different = base64.b64decode(other.public_key, validate=True)
    assert len(public) == 1184 + 32
    for invalid in (public[:1184], public[-32:], public + b'0'):
        with pytest.raises(ValueError):
            sender.share(key_id, 'recipient', b64(invalid))

    def receive(grant):
        return recipient.accept_share(grant, 'sender', sender.archive_signing_key)

    original = sender.share(key_id, 'recipient', recipient.public_key)
    assert original['version'] == 2 and original['legacy'] is False
    assert original['suite'] == 'XWing-HKDF-SHA256-AES256GCM'
    encrypted = base64.b64decode(original['ciphertext'], validate=True)
    assert len(encrypted) == 1120 + 32 + 16
    for changes in ({'version': 1}, {'legacy': True}, {'to': 'other'},
                    {'ciphertext': b64(encrypted[:-1])}, {'signature': b64(bytes(64))}):
        with pytest.raises(ValueError):
            receive({**original, **changes})
    for mixed in (different[:1184] + public[1184:], public[:1184] + different[1184:]):
        with pytest.raises(ValueError):
            receive(sender.share(key_id, 'recipient', b64(mixed)))
    assert recipient.key_ids() == []
    assert receive(original) == key_id
    assert receive(original) == key_id
    assert Vault(tmp_path / 'recipient', 'account', 'recipient').key(key_id) == key


def test_hybrid_enrollment_follows_bounded_pages_and_rejects_repeated_cursor(tmp_path):
    backend = Backend()
    sender = Replicator(tmp_path / 'sender', 'account', 'a', backend.bound('account', 'a'))
    sender.enroll_self()
    for _ in range(31):
        sender.vault.create_key()
    remote = backend.bound('account', 'b')
    def paged(op, payload):
        if op != 'key.envelopes':
            return remote(op, payload)
        after = payload.get('after', ['', ''])
        rows = sorted(remote(op, {})['envelopes'], key=lambda row: row['key_id'])
        remaining = [row for row in rows if [row['from'], row['key_id']] > after]
        result = {'envelopes': remaining[:20]}
        if len(remaining) > 20:
            result['next'] = ['a', remaining[19]['key_id']]
        return result
    receiver = Replicator(tmp_path / 'receiver', 'account', 'b', paged)
    receiver.enroll_self()
    sender.authorize_device('b')
    receiver.refresh_keys()
    assert sender.vault.key_ids() == receiver.vault.key_ids()
    receiver.backend = lambda op, p: paged(op, {} if op == 'key.envelopes' else p)
    with pytest.raises(ValueError, match='cursor'):
        receiver.refresh_keys()


def test_migration_keeps_history_but_rotates_new_writes_and_grants(tmp_path):
    backend = Backend()
    root = tmp_path / 'source'
    device = X25519PrivateKey.generate()
    signing = Ed25519PrivateKey.generate()
    old_key = os.urandom(32)
    old_id = hashlib.sha256(old_key).hexdigest()
    legacy = {'account': 'account', 'device': 'a', 'encryption': b64(device.private_bytes_raw()),
              'signing': b64(signing.private_bytes_raw()), 'keys': {old_id: b64(old_key)}}
    atomic_private(root / 'keys' / 'device.json', canonical(legacy))
    nonce = os.urandom(12)
    aad = canonical(['guardian-manifest-v1', 'account', 'history', old_id])
    manifest = {'version': 1, 'key_id': old_id, 'device_id': 'a', 'nonce': b64(nonce),
                'ciphertext': b64(AESGCM(old_key).encrypt(nonce, b'{"past":true}', aad)),
                'signing_key': b64(signing.public_key().public_bytes_raw())}
    manifest['signature'] = b64(signing.sign(canonical(manifest)))
    a = Replicator(root, 'account', 'a', backend.bound('account', 'a'))
    a.enroll_self()
    record = backend.accounts['account']['keys']['a']
    assert record['previous_public_key'] == b64(device.public_key().public_bytes_raw())
    assert record['archive_signing_key'] == manifest['signing_key']
    assert a.vault.open(manifest, 'history') == {'past': True}
    new_id = a.store().key_id
    assert new_id != old_id
    with pytest.raises(ValueError):
        a.encode({'version': 1}, 'new', old_id)
    assert not backend.accounts['account']['blobs']
    reopened = Replicator(root, 'account', 'a', backend.bound('account', 'a'))
    reopened.enroll_self()
    assert reopened.store().key_id == new_id
    assert reopened.vault.public_key == a.vault.public_key
    b = Replicator(tmp_path / 'b', 'account', 'b', backend.bound('account', 'b'))
    b.enroll_self()
    reopened.authorize_device('b')
    b.refresh_keys()
    assert (root / 'keys' / 'device.json').read_bytes() == canonical(legacy)
    assert b.vault.open(manifest, 'history', record['archive_signing_key']) == {'past': True}
    assert b.store().key_id == new_id
    assert {e['envelope']['version'] for e in backend.accounts['account']['envelopes']} == {2}
    with pytest.raises(ValueError):
        b.vault.seal({'text': 'new'}, old_id, 'history')
