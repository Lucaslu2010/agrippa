"""Keep selected devices warm and let Central arbitrate every transfer."""
from __future__ import annotations

from pathlib import Path
import hashlib
import time
import uuid

from .blocks import atomic_private, canonical, private_dir
from .handoff import completed_reply
from .lifecycle import RecoveryBlocked, _display_title, _namespace
from .workspace import Workspace


def recovery_directory(logical):
    root = private_dir(Path.home().resolve() / 'Agrippa Workspaces')
    return str(root / (_namespace(logical)[:12] + '-' + uuid.uuid4().hex[:12]))


class Standby:
    def __init__(self, service, coordinator):
        self.service, self.coordinator = service, coordinator
        self.catalog = None
        self.copies = {}
        self.mirrored = {}
        self.retry_at = {}

    def list_sessions(self):
        rows, after = {}, None
        while True:
            page = self.service.backend('session.list', {'after': after} if after else {})
            sessions = page['sessions']
            rows.update((s['session_id'], s) for s in sessions)
            cursor = page.get('next')
            if not cursor:
                return rows
            if not sessions or cursor != sessions[-1]['session_id'] or (after and cursor <= after):
                raise ValueError('invalid session catalog cursor')
            after = cursor

    def committed(self, meta):
        """Include newly won leases and publications in the next native event."""
        if meta.get('session_id') and meta.get('owner_device') == self.service.device:
            self.catalog = {**(self.catalog or {}), meta['session_id']: meta}

    def superseded(self, logical, meta):
        # Only name an operation from this device's own durable outbox.
        # A peer's snapshot must never be able to close a local request.
        previous = self.service.records.get(logical)
        if (previous and not previous.get('detached') and meta.get('owner_device')
                and meta['owner_device'] != self.service.device and previous['epoch'] < meta['epoch']):
            turn = (previous.get('pending_publication') or {}).get('turn') or previous.get('published_turn')
            if turn:
                return turn['operation_id']

    def rows(self, *, refresh=False):
        service = self.service
        catalog = self.list_sessions() if refresh else self.catalog
        local = {row['logical_session_id']: row for row in service.local_status()}
        if catalog is None:
            return list(local.values())
        result = []
        for logical, meta in catalog.items():
            if meta.get('members') == [service.device] and not meta.get('owner_device'):
                continue
            entry = {k: meta[k] for k in ('workspace_id', 'owner_device', 'epoch', 'revision',
                     'lease_expires_at_ms', 'executor', 'runtime_version', 'lease_active', 'members') if k in meta}
            entry.update(logical_session_id=logical, title='Account session', status='available')
            if meta.get('members'):
                entry.update(automatic=True, status='remote')
                if operation := self.superseded(logical, meta):
                    entry['superseded_operation_id'] = operation
                copy = self.copies.get(logical)
                if copy and copy['revision'] == meta['revision']:
                    entry.update(copy)
            own = local.pop(logical, None)
            if own and (not meta.get('members') or (meta.get('owner_device') == service.device
                                                   and own['epoch'] == meta['epoch'] and meta['lease_active'])):
                entry.update(own)
            result.append(entry)
        return result

    def run(self):
        service = self.service
        previous = None
        while not service.stop_event.is_set():
            try:
                self.poll()
                rows = self.rows()
                # A heartbeat updates the server's clock, not the visible state.
                current = [{k: v for k, v in row.items() if k != 'lease_expires_at_ms'} for row in rows]
                if current != previous:
                    service.notify(service.status())
                    previous = current
            except Exception:
                # A catalog outage never authorizes offline execution.
                pass
            service.stop_event.wait(1.0)

    def poll(self):
        service = self.service
        catalog = self.list_sessions()
        self.catalog = catalog
        for logical in self.copies.keys() - catalog.keys():
            self.copies.pop(logical)
            self.retry_at.pop(logical, None)
            self.mirrored.pop(logical, None)
        for logical, meta in catalog.items():
            if service.closed or len(meta.get('members') or ()) < 2 or not meta.get('revision'):
                continue
            try:
                if meta.get('owner_device') == service.device:
                    local = service.records.get(logical, {})
                    if (local.get('epoch') == meta['epoch'] and not local.get('published_turn') and
                            (logical not in service.watchers or not meta['lease_active'])):
                        service.rejoin(logical, meta)
                    if (meta['lease_active'] or local.get('detached') or
                            service.records.get(logical, {}).get('epoch', 0) > meta['epoch']):
                        self.copies.pop(logical, None)
                        continue
                elif logical in service.watchers:
                    service.retire(logical, meta['epoch'])
                self.follow(logical, meta)
            except Exception as exc:
                self.copies[logical] = {'revision': meta['revision'], 'status': 'blocked',
                                        'reason': exc.reason if isinstance(exc, RecoveryBlocked) else 'interrupted'}
                self.retry_at[logical] = time.monotonic() + 5

    def follow(self, logical, meta):
        service = self.service
        row = self.copies.get(logical)
        if not row or row['revision'] != meta['revision'] or row['status'] == 'blocked':
            if row and row['revision'] == meta['revision'] and time.monotonic() < self.retry_at.get(logical, 0):
                return
            blockers = []
            _, record, body, store, state, _ = service._recovery_material(logical, meta['revision'], blockers=blockers)
            root = private_dir(service.root / 'standby' / _namespace(logical))
            digest = hashlib.sha256(canonical(body['workspace'])).digest()
            if self.mirrored.get(logical) != digest or not (root / 'git' / 'objects').is_dir():
                Workspace.mirror(body['workspace'], root / 'git', store)
                self.mirrored[logical] = digest
            atomic_private(root / 'snapshot.json', canonical(record))
            row = {'status': 'standby', 'revision': meta['revision'], 'active_turn': bool(body.get('turn')),
                   'title': _display_title(body.get('display_title')) or 'Account session'}
            if reply := completed_reply(state, body, self.superseded(logical, meta)):
                row['remote_reply'] = reply
            self.copies[logical] = row
            if reasons := [b for b in blockers if b != 'lease']:
                row.update(status='blocked', reason=reasons[0])
                self.retry_at[logical] = time.monotonic() + 10
                return
        if meta.get('lease_active') is not False or not row.get('active_turn'):
            return
        coordinator = self.coordinator()
        coordinator.check_recovery(logical, service)
        row['status'] = 'recovering'
        service.notify(service.status())
        service.takeover(logical, recovery_directory(logical), meta['revision'], expected_epoch=meta['epoch'])
        coordinator.continue_recovered(logical, service)
        self.copies.pop(logical, None)
