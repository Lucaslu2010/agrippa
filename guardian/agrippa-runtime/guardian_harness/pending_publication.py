"""Replay only a specific durable publication attempt, never adopt an arbitrary head.

The outbox lives in the private session record so acknowledgment and outbox removal
share one atomic save. Only ciphertext references and capture metadata are retained.
Callers hold the coordinator lock and separately enforce execution/recovery fencing.
"""
from __future__ import annotations

import hashlib


def stage(service, logical, encoded, workspace, state_digest, fingerprint, turn=None):
    record = service.records[logical]
    pending = {
        'stored_session_id': record['stored_session_id'],
        'epoch': record['epoch'], 'parent': record.get('revision'),
        'encoded': encoded, 'workspace': workspace, 'state_digest': state_digest,
        'display_title': record.get('display_title'),
        'members': record.get('members'), 'turn': turn,
    }
    service._replace_record(logical, {**record, 'pending_publication': pending,
                                      'runtime_fingerprint': fingerprint})


def _require_binding(record, pending):
    if (pending['stored_session_id'] != record['stored_session_id'] or
            pending['epoch'] != record['epoch'] or
            record.get('revision') != pending['parent']):
        raise ValueError('pending publication no longer belongs to this runtime')


def retarget(record, head):
    """Change recipients without resending an unacknowledged snapshot to old ones."""
    updated = record.copy()
    pending = updated.pop('pending_publication', None)
    if pending:
        _require_binding(record, pending)
        if head == pending['encoded']['revision']:
            updated['revision'] = head
    if updated['revision'] != head:
        raise ValueError('new remote revision conflicts with device selection')
    # The next share has a fresh key and must publish even if the files match.
    updated.pop('published_members', None)
    return updated


def finish(service, logical):
    record = service.records[logical]
    pending = record.get('pending_publication')
    if pending is None:
        return None
    _require_binding(record, pending)
    encoded = pending['encoded']
    metadata = service.backend('session.get', {'session_id': logical})
    if metadata['owner_device'] != service.device or metadata['epoch'] != pending['epoch']:
        raise ValueError('pending publication execution ownership changed')
    head = metadata.get('revision')
    if head == pending['parent']:
        metadata = service.backend('session.publish', {
            'session_id': logical, 'epoch': pending['epoch'],
            'expected_revision': pending['parent'], **encoded,
            **({'members': pending['members']} if pending.get('members') else {}),
        })
        if (metadata.get('revision') != encoded['revision'] or
                metadata.get('owner_device') != service.device or
                metadata.get('epoch') != pending['epoch']):
            raise ValueError('publication acknowledgment mismatch')
    elif head == encoded['revision']:
        committed = service.backend('snapshot.get', {'session_id': logical, 'revision': head})
        if any(committed.get(key) != encoded[key] for key in ('revision', 'manifest', 'blocks')):
            raise ValueError('committed snapshot differs from pending publication')
        body, store = service.replica.decode(committed, logical)
        if (body.get('logical_session_id') != logical or
                body.get('workspace_id') != record['workspace_id'] or
                body.get('runtime_fingerprint') != record['runtime_fingerprint'] or
                body.get('epoch') != pending['epoch'] or
                body.get('parent') != pending['parent'] or
                body.get('display_title') != pending.get('display_title') or
                body.get('members') != pending.get('members') or
                body.get('turn') != pending.get('turn') or
                body.get('workspace') != pending['workspace'] or
                hashlib.sha256(store.unpack(body['state_chunks'])).hexdigest() != pending['state_digest']):
            raise ValueError('committed snapshot identity differs from pending publication')
    else:
        raise ValueError('new remote revision conflicts with pending publication')
    if pending.get('members') and metadata.get('members') != pending['members']:
        raise ValueError('published recipients differ from selected devices')
    updated = {**record, 'key_id': encoded['manifest']['key_id'],
               'revision': encoded['revision'], 'workspace': pending['workspace'],
               'published_title': pending.get('display_title'),
               'published_members': pending.get('members'), 'published_turn': pending.get('turn'),
               'state_digest': pending['state_digest']}
    updated.pop('pending_publication')
    service._replace_record(logical, updated)
    return metadata
