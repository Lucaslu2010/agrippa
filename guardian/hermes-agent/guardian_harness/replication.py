"""Encrypted immutable revision publication over an authenticated Agrippa backend."""
from __future__ import annotations

from functools import wraps
import hashlib
import json
from pathlib import Path
import threading


def _serialized(method):
    @wraps(method)
    def call(self, *args, **kwargs):
        with self._lock:
            return method(self, *args, **kwargs)
    return call

from guardian_harness.blocks import (BlockStore, Vault, atomic_private, b64, canonical,
                                     identifier, private_dir, read_private, unb64)


class Replicator:
    def __init__(self, root: Path, account: str, device: str, backend):
        self._lock = threading.RLock()
        self.root = private_dir(root)
        self.account, self.device, self.backend = account, device, backend
        self.vault = Vault(private_dir(root / 'keys'), account, device)
        self.keys = {}
        self._stores = {}
        self._uploaded = set()
        journal = self.root / 'uploaded.json'
        if journal.exists():
            self._uploaded = {identifier(value) for value in json.loads(read_private(journal))}

    @_serialized
    def enroll_self(self):
        self.backend('key.register', {'public_key': self.vault.public_key,
                                     'archive_signing_key': self.vault.archive_signing_key})
        self.refresh_keys()
        if len(self.keys) == 1 and not self.vault.key_ids():
            self.vault.create_key()

    @_serialized
    def refresh_keys(self):
        value = self.backend('key.list', {})
        self.keys = {row['device_id']: row for row in value['keys']}
        for row in self.backend('key.envelopes', {})['envelopes']:
            sender = self.keys.get(row['from'])
            if sender and sender.get('archive_signing_key'):
                self.vault.accept_share(row['envelope'], row['from'], sender['archive_signing_key'])

    @_serialized
    def authorize_device(self, device: str):
        self.refresh_keys()
        if device == self.device or device not in self.keys:
            raise ValueError('select a different enrolled account device')
        recipient = self.keys[device]
        for key_id in self.vault.key_ids():
            self.backend('key.share', {'to': device, 'key_id': key_id,
                                      'envelope': self.vault.share(key_id, device, recipient['public_key'])})
        return {'status': 'enrolled', 'device_id': device}

    @_serialized
    def store(self, key_id: str | None = None):
        if key_id is None:
            ids = self.vault.key_ids()
            if not ids:
                raise ValueError('archive key unavailable; approve enrollment on an existing device')
            key_id = ids[-1]
        if key_id not in self._stores:
            self._stores[key_id] = BlockStore(private_dir(self.root / ('blocks-' + identifier(key_id))),
                                               self.vault.key(key_id), self.account, 'account-data')
            self._stores[key_id].key_id = key_id
        return self._stores[key_id]

    @_serialized
    def upload(self, store: BlockStore, ids, renew=None):
        for index, ident in enumerate(sorted(set(ids))):
            identifier(ident)
            if renew is not None and index % 16 == 0:
                renew()
            if ident not in self._uploaded:
                try:
                    self.backend('blob.put', {'id': ident, 'data': b64(store.wire(ident))})
                except ValueError:
                    # Another authorized device may have encrypted the same keyed
                    # plaintext ID with a different random nonce. Accept only a
                    # decryptable, identity-checked existing immutable block.
                    existing = self.backend('blob.get', {'id': ident})
                    if existing.get('id') != ident:
                        raise ValueError('existing block identity mismatch')
                    store.accept(ident, unb64(existing['data'], 12288))
                self._uploaded.add(ident)
        # A journal is a hint; a new central does not inherit its account/session ID.
        atomic_private(self.root / 'uploaded.json', canonical(sorted(self._uploaded)))

    @_serialized
    def download(self, store: BlockStore, ids):
        for ident in ids:
            identifier(ident)
            try:
                store.get(ident)
            except FileNotFoundError:
                row = self.backend('blob.get', {'id': ident})
                if row.get('id') != ident:
                    raise ValueError('download block identity mismatch')
                store.accept(ident, unb64(row['data'], 12288))

    @_serialized
    def encode(self, body: dict, scope: str, key_id=None, renew=None) -> dict:
        store = self.store(key_id)
        key_id = key_id or self.vault.key_ids()[-1]
        chunks = store.pack(canonical(body))
        if len(chunks) > 256:
            raise ValueError('snapshot root document exceeds bounded manifest references')
        self.upload(store, [*body.get('content_blocks', []), *chunks], renew)
        envelope = self.vault.seal({'version': 1, 'scope': scope, 'chunks': chunks}, key_id, scope)
        return {'revision': hashlib.sha256(canonical(envelope)).hexdigest(), 'manifest': envelope,
                # All children were durably put before publication. Root is small, avoiding
                # a per-frame ceiling on total workspace size. Central performs no blob GC.
                'blocks': chunks}

    @_serialized
    def decode(self, record: dict, scope: str) -> tuple[dict, BlockStore]:
        identifier(record['revision'])
        envelope = record['manifest']
        if hashlib.sha256(canonical(envelope)).hexdigest() != record['revision']:
            raise ValueError('snapshot manifest revision mismatch')
        self.refresh_keys()
        signer = self.keys.get(envelope.get('device_id'))
        if not signer or not signer.get('archive_signing_key'):
            raise ValueError('snapshot signer is not an enrolled account device')
        pointer = self.vault.open(envelope, scope, signer['archive_signing_key'])
        if pointer.get('version') != 1 or pointer.get('scope') != scope or pointer.get('chunks') != record['blocks']:
            raise ValueError('snapshot root reference mismatch')
        store = self.store(envelope['key_id'])
        self.download(store, pointer['chunks'])
        body = json.loads(store.unpack(pointer['chunks']))
        if body.get('version') != 1 or body.get('account_id') != self.account or body.get('scope') != scope:
            raise ValueError('snapshot account/session mismatch')
        refs = body.get('content_blocks', [])
        if not isinstance(refs, list) or len(refs) > 16384:
            raise ValueError('snapshot content reference quota exceeded')
        self.download(store, refs)
        return body, store
