"""Private, account-scoped immutable blocks. No provider/auth state belongs here."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import stat

from . import native_files as files

from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives import hashes, hpke
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.mlkem import MLKEM768PrivateKey, MLKEM768PublicKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

CHUNK_SIZE = 8192
MAX_JSON = 8 * 1024 * 1024
_ID = re.compile(r'^[a-f0-9]{64}$')
_SUITE_NAME = 'XWing-HKDF-SHA256-AES256GCM'
_HPKE = hpke.Suite(hpke.KEM.MLKEM768_X25519, hpke.KDF.HKDF_SHA256, hpke.AEAD.AES_256_GCM)
_SEALED_KEY_SIZE = hpke.KEM.MLKEM768_X25519.enc_length() + 32 + 16


def canonical(value) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True, allow_nan=False).encode()


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode('ascii')


def unb64(value: str, maximum: int = MAX_JSON) -> bytes:
    if not isinstance(value, str) or len(value) > maximum * 2:
        raise ValueError('invalid encoded data size')
    try:
        result = base64.b64decode(value, validate=True)
    except (ValueError, TypeError) as exc:
        raise ValueError('invalid encoded data') from exc
    if len(result) > maximum:
        raise ValueError('encoded data exceeds limit')
    return result


def _decode_fixed(value: str, size: int) -> bytes:
    raw = unb64(value, size)
    if len(raw) != size or b64(raw) != value:
        raise ValueError('invalid archive key encoding')
    return raw


def _recipient_key(public_key: str) -> hpke.MLKEM768X25519PublicKey:
    raw = _decode_fixed(public_key, 1184 + 32)
    if not any(raw[:1184]) or not any(raw[1184:]):
        raise ValueError('invalid hybrid archive public key')
    return hpke.MLKEM768X25519PublicKey(MLKEM768PublicKey.from_public_bytes(raw[:1184]),
                                        X25519PublicKey.from_public_bytes(raw[1184:]))


def identifier(value: str) -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise ValueError('invalid content identifier')
    return value


def private_dir(path: Path) -> Path:
    path = Path(path).absolute()
    if files.linked(path):
        raise ValueError('private directory cannot be a symlink')
    if not path.exists():
        if not path.parent.exists():
            private_dir(path.parent)
        path.mkdir(mode=0o700)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or not files.private_entry(path, info):
        raise ValueError('private directory must be owned and mode 0700')
    return path


def read_private(path: Path, maximum: int = MAX_JSON) -> bytes:
    fd = files.open_regular(path)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or not files.private_entry(path, info, fd)
                or info.st_nlink != 1 or info.st_size > maximum):
            raise ValueError('unsafe private state file')
        with os.fdopen(fd, 'rb', closefd=False) as source:
            data = source.read(maximum + 1)
        if len(data) > maximum:
            raise ValueError('private state exceeds limit')
        return data
    finally:
        os.close(fd)


def atomic_private(path: Path, data: bytes) -> None:
    private_dir(path.parent)
    if path.exists() or files.linked(path):
        read_private(path, max(MAX_JSON, len(data)))
    fd, temporary = files.private_temp(path.parent)
    try:
        with os.fdopen(fd, 'wb') as destination:
            destination.write(data)
            destination.flush()
            os.fsync(destination.fileno())
        files.replace_private(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


class BlockStore:
    """The keyed plaintext ID deduplicates only within this account/content domain."""
    def __init__(self, root: Path, key: bytes, account: str, scope: str, *, read_only=False):
        if len(key) != 32:
            raise ValueError('archive key must be 32 bytes')
        self.root = private_dir(root)
        self.read_only = read_only
        self.key, self.account, self.scope = key, account, scope
        self.context = canonical(['guardian-block-v1', account, scope])
        self.id_key = HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
                           info=b'guardian-block-id-v1' + self.context).derive(key)
        self.path_key = HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
                             info=b'agrippa-git-path-v2' + self.context).derive(key)

    def git_path(self, path: str) -> str:
        return hmac.new(self.path_key, path.encode('utf-8'), hashlib.sha256).hexdigest()

    def block_id(self, data: bytes) -> str:
        if not isinstance(data, bytes) or len(data) > CHUNK_SIZE:
            raise ValueError('block exceeds 8192 bytes')
        return hmac.new(self.id_key, data, hashlib.sha256).hexdigest()

    def _aad(self, ident: str) -> bytes:
        return self.context + identifier(ident).encode()

    def put(self, data: bytes) -> str:
        ident = self.block_id(data)
        path = self.root / ident
        if path.exists():
            if self.get(ident) != data:
                raise ValueError('immutable content collision')
            return ident
        if self.read_only:
            raise ValueError('historical archive keys are read-only')
        nonce = os.urandom(12)
        wire = nonce + AESGCM(self.key).encrypt(nonce, data, self._aad(ident))
        atomic_private(path, wire)
        return ident

    def _open(self, ident: str, wire: bytes) -> bytes:
        if not 28 <= len(wire) <= CHUNK_SIZE + 28:
            raise ValueError('invalid block length')
        try:
            data = AESGCM(self.key).decrypt(wire[:12], wire[12:], self._aad(ident))
        except InvalidTag as exc:
            raise ValueError('block authentication failed') from exc
        if not hmac.compare_digest(self.block_id(data), identifier(ident)):
            raise ValueError('block identity mismatch')
        return data

    def accept(self, ident: str, wire: bytes) -> None:
        self._open(ident, wire)
        path = self.root / identifier(ident)
        if path.exists():
            if self.get(ident) != self._open(ident, wire):
                raise ValueError('immutable content collision')
            return
        atomic_private(path, wire)

    def wire(self, ident: str) -> bytes:
        wire = read_private(self.root / identifier(ident), CHUNK_SIZE + 28)
        self._open(ident, wire)
        return wire

    def get(self, ident: str) -> bytes:
        return self._open(ident, read_private(self.root / identifier(ident), CHUNK_SIZE + 28))

    def ids(self) -> list[str]:
        return sorted(path.name for path in self.root.iterdir() if _ID.fullmatch(path.name))

    def pack(self, data: bytes, maximum: int = MAX_JSON) -> list[str]:
        if len(data) > maximum:
            raise ValueError('snapshot document exceeds limit')
        return [self.put(data[i:i + CHUNK_SIZE]) for i in range(0, len(data), CHUNK_SIZE)]

    def unpack(self, chunks: list[str], maximum: int = MAX_JSON) -> bytes:
        if not isinstance(chunks, list) or len(chunks) * CHUNK_SIZE > maximum + CHUNK_SIZE:
            raise ValueError('snapshot block list exceeds limit')
        data = b''.join(self.get(ident) for ident in chunks)
        if len(data) > maximum:
            raise ValueError('snapshot exceeds limit')
        return data


class Vault:
    """Persistent device keys are independent of connection epochs and provider credentials."""
    def __init__(self, root: Path, account: str, device: str):
        self.root, self.account, self.device = private_dir(root), account, device
        self.path = self.root / 'device-v2.json'
        existing = self.path.exists()
        value = json.loads(read_private(self.path)) if existing else self._new_identity()
        if value['account'] != account or value['device'] != device or value['version'] != 2:
            raise ValueError('device archive identity mismatch')
        if not isinstance(value['legacy_keys'], list) or not set(value['legacy_keys']) <= value['keys'].keys():
            raise ValueError('invalid historical archive keys')
        self._value = value
        mlkem = MLKEM768PrivateKey.from_seed_bytes(_decode_fixed(value['mlkem768'], 64))
        x25519 = X25519PrivateKey.from_private_bytes(_decode_fixed(value['x25519'], 32))
        self.encryption = hpke.MLKEM768X25519PrivateKey(mlkem, x25519)
        self.public_key = b64(mlkem.public_key().public_bytes_raw() + x25519.public_key().public_bytes_raw())
        self.signing = Ed25519PrivateKey.from_private_bytes(_decode_fixed(value['signing'], 32))
        self.archive_signing_key = b64(self.signing.public_key().public_bytes_raw())
        for key_id in [*self.key_ids(), *value.get('session_keys', {})]:
            self.key(key_id)
        if not existing:
            atomic_private(self.path, canonical(value))

    def _new_identity(self) -> dict:
        value = {'version': 2, 'account': self.account, 'device': self.device,
                 'mlkem768': b64(MLKEM768PrivateKey.generate().private_bytes_raw()),
                 'x25519': b64(X25519PrivateKey.generate().private_bytes_raw()),
                 'signing': b64(Ed25519PrivateKey.generate().private_bytes_raw()),
                 'keys': {}, 'legacy_keys': []}
        old_path = self.root / 'device.json'
        if old_path.exists():
            old = json.loads(read_private(old_path))
            if old['account'] != self.account or old['device'] != self.device:
                raise ValueError('device archive identity mismatch')
            previous = X25519PrivateKey.from_private_bytes(_decode_fixed(old['encryption'], 32))
            value.update(previous_public_key=b64(previous.public_key().public_bytes_raw()),
                         signing=old['signing'], keys=old['keys'], legacy_keys=sorted(old['keys']))
            if value['legacy_keys']:
                key = os.urandom(32)
                value['keys'][hashlib.sha256(key).hexdigest()] = b64(key)
        return value

    def registration(self) -> dict:
        fields = {'public_key': self.public_key, 'archive_signing_key': self.archive_signing_key}
        if 'previous_public_key' in self._value:
            fields['previous_public_key'] = self._value['previous_public_key']
        return fields

    def _remember(self, key_id: str, key: bytes, legacy: bool, session=None):
        scoped = self._value.get('session_keys', {})
        if key_id in self._value['keys'] or key_id in scoped:
            if (self.session_for(key_id) != session or self.is_legacy(key_id) != legacy
                    or not hmac.compare_digest(self.key(key_id), key)):
                raise ValueError('conflicting archive grant')
            return
        if session is not None:
            if legacy or not isinstance(session, str) or not session or session == 'account-extensions':
                raise ValueError('invalid session key scope')
            updated = {**self._value, 'session_keys': {**scoped, key_id: {'session': session, 'key': b64(key)}}}
        else:
            updated = {**self._value, 'keys': {**self._value['keys'], key_id: b64(key)}}
        if legacy:
            updated['legacy_keys'] = [*self._value['legacy_keys'], key_id]
        atomic_private(self.path, canonical(updated))
        self._value = updated

    def create_key(self, *, session=None) -> tuple[str, bytes]:
        key = os.urandom(32)
        ident = hashlib.sha256(key).hexdigest()
        self._remember(ident, key, False, session)
        return ident, key

    def key(self, key_id: str) -> bytes:
        try:
            scoped = self._value.get('session_keys', {}).get(identifier(key_id))
            key = _decode_fixed(scoped['key'] if scoped else self._value['keys'][key_id], 32)
        except KeyError as exc:
            raise ValueError('archive key unavailable; enrollment required') from exc
        if hashlib.sha256(key).hexdigest() != key_id:
            raise ValueError('archive key identity mismatch')
        return key

    def key_ids(self) -> list[str]:
        """Only account-wide keys can be forwarded by legacy device enrollment."""
        return sorted(self._value['keys'])

    def session_for(self, key_id):
        return self._value.get('session_keys', {}).get(key_id, {}).get('session')

    def is_legacy(self, key_id: str) -> bool:
        return key_id in self._value['legacy_keys']

    def write_key_id(self) -> str:
        current = self._value['keys'].keys() - set(self._value['legacy_keys'])
        if not current:
            raise ValueError('archive key unavailable; approve enrollment on an upgraded device')
        return max(current)

    def share(self, key_id: str, recipient: str, public_key: str) -> dict:
        header = {'version': 2, 'suite': _SUITE_NAME, 'from': self.device, 'to': recipient,
                  'key_id': identifier(key_id), 'legacy': self.is_legacy(key_id)}
        info = canonical(['agrippa-archive-key-v2', self.account, header])
        ciphertext = _HPKE.encrypt(self.key(key_id), _recipient_key(public_key), info=info)
        value = {**header, 'ciphertext': b64(ciphertext)}
        return {**value, 'signature': b64(self.signing.sign(canonical(value)))}

    def accept_share(self, envelope: dict, sender: str, signing_key: str, *, session=None) -> str:
        if (not isinstance(envelope, dict) or
                set(envelope) != {'version', 'suite', 'from', 'to', 'key_id', 'legacy', 'ciphertext', 'signature'}
                or type(envelope['version']) is not int or envelope['version'] != 2
                or envelope['suite'] != _SUITE_NAME or type(envelope['legacy']) is not bool
                or envelope['to'] != self.device or envelope['from'] != sender):
            raise ValueError('invalid hybrid archive grant')
        key_id = identifier(envelope['key_id'])
        value = dict(envelope)
        signature = _decode_fixed(value.pop('signature'), 64)
        ciphertext = _decode_fixed(value['ciphertext'], _SEALED_KEY_SIZE)
        try:
            Ed25519PublicKey.from_public_bytes(_decode_fixed(signing_key, 32)).verify(signature, canonical(value))
            del value['ciphertext']
            info = canonical(['agrippa-archive-key-v2', self.account, value])
            key = _HPKE.decrypt(ciphertext, self.encryption, info=info)
        except (InvalidSignature, InvalidTag) as exc:
            raise ValueError('archive key envelope authentication failed') from exc
        if len(key) != 32 or hashlib.sha256(key).hexdigest() != key_id:
            raise ValueError('archive key identity mismatch')
        self._remember(key_id, key, value['legacy'], session)
        return key_id

    def seal(self, payload: dict, key_id: str, scope: str) -> dict:
        if self.session_for(key_id) not in (None, scope):
            raise ValueError('session key scope mismatch')
        if self.is_legacy(key_id):
            raise ValueError('historical archive keys are read-only')
        data = canonical(payload)
        if len(data) > MAX_JSON:
            raise ValueError('manifest exceeds size limit')
        nonce = os.urandom(12)
        aad = canonical(['guardian-manifest-v1', self.account, scope, key_id])
        value = {'version': 1, 'key_id': key_id, 'device_id': self.device,
                 'nonce': b64(nonce), 'ciphertext': b64(AESGCM(self.key(key_id)).encrypt(nonce, data, aad)),
                 'signing_key': self.archive_signing_key}
        return {**value, 'signature': b64(self.signing.sign(canonical(value)))}

    def open(self, envelope: dict, scope: str, signing_key: str | None = None) -> dict:
        if self.session_for(envelope['key_id']) not in (None, scope):
            raise ValueError('session key scope mismatch')
        value = {k: v for k, v in envelope.items() if k != 'signature'}
        if value.get('version') != 1:
            raise ValueError('unsupported manifest schema')
        expected = signing_key or self.archive_signing_key
        if value.get('signing_key') != expected:
            raise ValueError('manifest signer is not enrolled')
        try:
            Ed25519PublicKey.from_public_bytes(unb64(expected, 32)).verify(
                unb64(envelope['signature'], 64), canonical(value))
            aad = canonical(['guardian-manifest-v1', self.account, scope, value['key_id']])
            data = AESGCM(self.key(value['key_id'])).decrypt(
                unb64(value['nonce'], 12), unb64(value['ciphertext']), aad)
            result = json.loads(data)
        except (InvalidSignature, InvalidTag, KeyError, json.JSONDecodeError) as exc:
            raise ValueError('manifest authentication failed') from exc
        if not isinstance(result, dict):
            raise ValueError('manifest must be an object')
        return result
