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
import tempfile

from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey, X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

CHUNK_SIZE = 8192
MAX_JSON = 8 * 1024 * 1024
_ID = re.compile(r'^[a-f0-9]{64}$')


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


def identifier(value: str) -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise ValueError('invalid content identifier')
    return value


def private_dir(path: Path) -> Path:
    path = Path(path).absolute()
    if path.is_symlink():
        raise ValueError('private directory cannot be a symlink')
    if not path.exists():
        if not path.parent.exists():
            private_dir(path.parent)
        path.mkdir(mode=0o700)
    info = path.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError('private directory must be owned and mode 0700')
    return path


def read_private(path: Path, maximum: int = MAX_JSON) -> bytes:
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_nlink != 1 or info.st_mode & 0o077 or info.st_size > maximum):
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
    if path.exists() or path.is_symlink():
        read_private(path, max(MAX_JSON, len(data)))
    fd, temporary = tempfile.mkstemp(prefix='.write-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as destination:
            destination.write(data)
            destination.flush()
            os.fsync(destination.fileno())
        os.replace(temporary, path)
        directory_fd = os.open(path.parent, os.O_RDONLY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


class BlockStore:
    """The keyed plaintext ID deduplicates only within this account/content domain."""
    def __init__(self, root: Path, key: bytes, account: str, scope: str):
        if len(key) != 32:
            raise ValueError('archive key must be 32 bytes')
        self.root = private_dir(root)
        self.key, self.account, self.scope = key, account, scope
        self.context = canonical(['guardian-block-v1', account, scope])
        self.id_key = HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
                           info=b'guardian-block-id-v1' + self.context).derive(key)

    def _id(self, data: bytes) -> str:
        return hmac.new(self.id_key, data, hashlib.sha256).hexdigest()

    def _aad(self, ident: str) -> bytes:
        return self.context + identifier(ident).encode()

    def put(self, data: bytes) -> str:
        if not isinstance(data, bytes) or len(data) > CHUNK_SIZE:
            raise ValueError('block exceeds 8192 bytes')
        ident = self._id(data)
        path = self.root / ident
        if path.exists():
            if self.get(ident) != data:
                raise ValueError('immutable content collision')
            return ident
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
        if not hmac.compare_digest(self._id(data), identifier(ident)):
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
        path = self.root / 'device.json'
        if path.exists():
            value = json.loads(read_private(path))
            if value['account'] != account or value['device'] != device:
                raise ValueError('device archive identity mismatch')
        else:
            value = {'account': account, 'device': device, 'encryption': b64(os.urandom(32)),
                     'signing': b64(os.urandom(32)), 'keys': {}}
            atomic_private(path, canonical(value))
        self._value = value
        self.encryption = X25519PrivateKey.from_private_bytes(unb64(value['encryption'], 32))
        self.signing = Ed25519PrivateKey.from_private_bytes(unb64(value['signing'], 32))
        self.public_key = b64(self.encryption.public_key().public_bytes_raw())
        self.archive_signing_key = b64(self.signing.public_key().public_bytes_raw())

    def _save(self):
        atomic_private(self.root / 'device.json', canonical(self._value))

    def create_key(self) -> tuple[str, bytes]:
        key = os.urandom(32)
        ident = hashlib.sha256(key).hexdigest()
        self._value['keys'][ident] = b64(key)
        self._save()
        return ident, key

    def key(self, key_id: str) -> bytes:
        try:
            return unb64(self._value['keys'][identifier(key_id)], 32)
        except KeyError as exc:
            raise ValueError('archive key unavailable; enrollment required') from exc

    def key_ids(self) -> list[str]:
        return sorted(self._value['keys'])

    def share(self, key_id: str, recipient: str, public_key: str) -> dict:
        ephemeral = X25519PrivateKey.generate()
        context = ['guardian-key-v1', self.account, self.device, recipient, identifier(key_id)]
        secret = ephemeral.exchange(X25519PublicKey.from_public_bytes(unb64(public_key, 32)))
        wrap_key = HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
                        info=canonical(context)).derive(secret)
        nonce = os.urandom(12)
        value = {'version': 1, 'from': self.device, 'to': recipient, 'key_id': key_id,
                 'ephemeral': b64(ephemeral.public_key().public_bytes_raw()), 'nonce': b64(nonce),
                 'ciphertext': b64(AESGCM(wrap_key).encrypt(nonce, self.key(key_id), canonical(context)))}
        return {**value, 'signature': b64(self.signing.sign(canonical(value)))}

    def accept_share(self, envelope: dict, sender: str, signing_key: str) -> str:
        value = {k: v for k, v in envelope.items() if k != 'signature'}
        if value.get('version') != 1 or value.get('to') != self.device or value.get('from') != sender:
            raise ValueError('key recipient or sender mismatch')
        try:
            Ed25519PublicKey.from_public_bytes(unb64(signing_key, 32)).verify(
                unb64(envelope['signature'], 64), canonical(value))
            key_id = identifier(value['key_id'])
            context = ['guardian-key-v1', self.account, sender, self.device, key_id]
            secret = self.encryption.exchange(X25519PublicKey.from_public_bytes(unb64(value['ephemeral'], 32)))
            wrap_key = HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
                            info=canonical(context)).derive(secret)
            key = AESGCM(wrap_key).decrypt(unb64(value['nonce'], 12), unb64(value['ciphertext'], 64), canonical(context))
        except (InvalidSignature, InvalidTag, KeyError, TypeError) as exc:
            raise ValueError('archive key envelope authentication failed') from exc
        if len(key) != 32 or hashlib.sha256(key).hexdigest() != key_id:
            raise ValueError('archive key identity mismatch')
        self._value['keys'][key_id] = b64(key)
        self._save()
        return key_id

    def seal(self, payload: dict, key_id: str, scope: str) -> dict:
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
