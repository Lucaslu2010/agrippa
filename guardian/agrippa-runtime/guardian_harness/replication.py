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
        self.backend('key.register', self.vault.registration())
        self.refresh_keys()
        if len(self.keys) == 1 and not self.vault.key_ids():
            self.vault.create_key()

    @_serialized
    def refresh_keys(self):
        value = self.backend('key.list', {})
        keys = {row['device_id']: row for row in value['keys']}
        own = keys.get(self.device, {})
        if (own.get('public_key') != self.vault.public_key or
                own.get('archive_signing_key') != self.vault.archive_signing_key):
            raise ValueError('hybrid archive registration mismatch')
        self.keys = keys
        for row in self._grants():
            sender = self.keys.get(row['from'])
            if sender and sender.get('archive_signing_key'):
                if (row['to'] != self.device or not isinstance(row.get('envelope'), dict) or
                        row['key_id'] != row['envelope'].get('key_id')):
                    raise ValueError('archive grant does not match the directory')
                self.vault.accept_share(row['envelope'], row['from'], sender['archive_signing_key'])

    def _grants(self):
        after = None
        total = 0
        while True:
            result = self.backend('key.envelopes', {'after': after} if after else {})
            rows = result['envelopes']
            total += len(rows)
            if total > 128:
                raise ValueError('archive grant quota exceeded')
            cursor = result.get('next')
            if cursor is not None and (not rows or cursor != [rows[-1]['from'], rows[-1]['key_id']]
                                       or (after is not None and cursor <= after)):
                raise ValueError('invalid archive grant cursor')
            yield from rows
            if cursor is None:
                return
            after = cursor

    @_serialized
    def authorize_device(self, device: str):
        self.refresh_keys()
        if device == self.device or device not in self.keys:
            raise ValueError('select a different enrolled account device')
        recipient = self.keys[device]
        if not recipient.get('archive_signing_key') or len(unb64(recipient['public_key'], 1216)) != 1216:
            raise ValueError('upgrade the recipient before granting hybrid archive access')
        current = self.vault.write_key_id()
        remaining = [key for key in self.vault.key_ids() if key != current]
        for key_id in [current, *remaining]:
            self.backend('key.share', {'to': device, 'key_id': key_id,
                                      'envelope': self.vault.share(key_id, device, recipient['public_key'])})
        return {'status': 'enrolled', 'device_id': device}

    @_serialized
    def new_workspace_key(self) -> str:
        """Only explicit workspace creation may start an independent archive."""
        if not self.vault.key_ids():
            return self.vault.create_key()[0]
        return self.vault.write_key_id()

    @_serialized
    def grant_session(self, logical, epoch, devices):
        self.refresh_keys()
        if (not devices or self.device in devices or len(set(devices)) != len(devices)
                or any(not self.keys.get(peer, {}).get('archive_signing_key') for peer in devices)):
            raise ValueError('select registered peers from this account')
        key_id, _ = self.vault.create_key(session=logical)
        for peer in devices:
            grant = self.vault.share(key_id, peer, self.keys[peer]['public_key'])
            self.backend('session.grant', {'session_id': logical, 'epoch': epoch, 'to': peer,
                                           'key_id': key_id, 'envelope': grant})
        return key_id

    @_serialized
    def store(self, key_id: str | None = None):
        if key_id is None:
            key_id = self.vault.write_key_id()
        if key_id not in self._stores:
            self._stores[key_id] = BlockStore(private_dir(self.root / ('blocks-' + identifier(key_id))),
                                               self.vault.key(key_id), self.account, 'account-data',
                                               read_only=self.vault.is_legacy(key_id))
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
        key_id = store.key_id
        if self.vault.is_legacy(key_id):
            raise ValueError('historical archive keys are read-only')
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
        grant = record.get('grant')
        if grant is not None and self.vault.session_for(envelope['key_id']) is None:
            sender = self.keys.get(grant.get('from'))
            if not sender or grant.get('key_id') != envelope['key_id'] or grant.get('legacy') is not False:
                raise ValueError('session key grant mismatch')
            self.vault.accept_share(grant, grant['from'], sender['archive_signing_key'], session=scope)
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
