"""Agrippa execution coordinator. This service, never a model tool, owns replication."""
from __future__ import annotations

from functools import wraps
from .native_files import linked
import hashlib
import json
import os
from pathlib import Path
import threading
import time

from guardian_harness.blocks import MAX_JSON, atomic_private, canonical, private_dir, read_private
from guardian_harness.replication import Replicator
from guardian_harness.workspace import Workspace, WorkspaceCaptureLimitError, WorkspaceWatcher
from guardian_harness.runtime_identity import can_resume, compatible_snapshot, executable_source, runtime_fingerprint
from guardian_harness.recovery_lease import RecoveryLease
from guardian_harness.handoff import active_turn, portable_tool_previews, prepare_continuation, resumed_operations

RUNTIME_VERSION = 'agrippa-snapshot-2'
_BINDINGS = {}
_BINDING_LOCK = threading.RLock()


class RecoveryBlocked(ValueError):
    """Only these fixed labels may cross the desktop RPC boundary."""

    reasons = frozenset({
        'destination', 'catalog', 'incompatible', 'no_snapshot', 'snapshot_changed',
        'verification', 'enrollment', 'runtime_build', 'extensions', 'history',
        'pending_tools', 'nonportable', 'model_route', 'claim', 'files',
        'database', 'resume', 'interrupted', 'lease',
    })

    def __init__(self, reason):
        self.reason = reason if reason in self.reasons else 'interrupted'
        super().__init__('Agrippa recovery blocked: ' + self.reason)


def _namespace(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _bind(service, logical, stored_id):
    with _BINDING_LOCK:
        _BINDINGS[(str(service.db_path), stored_id)] = (service, logical)


def _detach_bindings(service, logical):
    with _BINDING_LOCK:
        for key, value in list(_BINDINGS.items()):
            if value == (service, logical):
                del _BINDINGS[key]


def _lookup(agent):
    db = getattr(agent, '_session_db', None)
    path = getattr(db, 'db_path', None)
    sid = getattr(agent, 'session_id', None)
    if not path or not sid:
        return None
    with _BINDING_LOCK:
        found = _BINDINGS.get((str(Path(path)), sid))
        if found:
            return found
        # Compression rotates the stored ID but not the logical session.
        candidates = {id(service): service for service, _ in _BINDINGS.values()
                      if str(service.db_path) == str(Path(path))}
    for service in candidates.values():
        for logical, record in service.records.items():
            if record.get('detached'):
                continue
            try:
                if db.get_compression_tip(record['stored_session_id']) == sid:
                    _bind(service, logical, sid)
                    return service, logical
            except Exception:
                continue
    return None


def _require_current_runtime(agent, service, logical):
    record = service.records.get(logical)
    db = getattr(agent, '_session_db', None)
    if (record is None or db is None or
            db.get_compression_tip(record['stored_session_id']) != agent.session_id):
        agent._incremental_persistence_failed = True
        raise RuntimeError('Agrippa runtime was replaced; this agent is permanently fenced')


def _require_not_recovering(service, logical):
    if service.closed or logical in service.recovering:
        raise RuntimeError('Agrippa session is fenced during recovery or disconnection')


def begin_turn(agent, session):
    bound = _lookup(agent)
    if not bound:
        return
    service, logical = bound
    if not service.records[logical].get('members'):
        return
    guard_execution(agent)
    with service.lock:
        _require_current_runtime(agent, service, logical)
        if service.records[logical].get('detached'):
            return
        operation = session.get('_agrippa_continuable')
        handoff = service.handoffs.get(logical)
        if not handoff or handoff['operation_id'] != operation:
            service.handoffs.pop(logical, None)
            service.records[logical].pop('resumed_from', None)
        if operation:
            service.active_turns[logical] = operation


def end_turn(session):
    operation = session.pop('_agrippa_continuable', None)
    agent = session.get('agent')
    bound = _lookup(agent) if operation else None
    if not bound:
        return
    service, logical = bound
    with service.lock:
        if service.active_turns.get(logical) != operation:
            return
        del service.active_turns[logical]
        record = service.records[logical]
        if record.get('published_turn') or record.get('pending_publication'):
            durable_boundary(agent)


def durable_boundary(agent) -> None:
    bound = _lookup(agent)
    if bound is None:
        return
    service, logical = bound
    # Eager runtime construction must reject promptly, not wait for takeover's
    # coordinator lock while that same takeover waits for construction to finish.
    with service.execution_lock:
        _require_current_runtime(agent, service, logical)
        _require_not_recovering(service, logical)
    with service.lock:
        with service.execution_lock:
            _require_current_runtime(agent, service, logical)
            _require_not_recovering(service, logical)
            if service.records[logical].get('detached'):
                return
        try:
            service.checkpoint(logical)
        except WorkspaceCaptureLimitError:
            service.failures[logical] = 'The workspace exceeds the sync snapshot limits.'
            agent._incremental_persistence_failed = True
            raise RuntimeError('Agrippa sync workspace exceeds snapshot limits') from None
        except Exception:
            service.failures[logical] = 'Replication failed; execution paused before further tools.'
            agent._incremental_persistence_failed = True
            raise RuntimeError('Agrippa durable checkpoint failed; execution is fenced') from None


def guard_execution(agent) -> None:
    bound = _lookup(agent)
    if bound is None:
        return
    service, logical = bound
    with service.execution_lock:
        _require_current_runtime(agent, service, logical)
        _require_not_recovering(service, logical)
        record = service.records[logical]
        if record.get('detached'):
            return
        if logical in service.failures or record.get('pending_publication'):
            raise RuntimeError('Agrippa session is fenced; recover or retry its checkpoint first')
        identity = (record['stored_session_id'], record['epoch'])
    try:
        service.renew(logical, force=True)
    except Exception:
        with service.execution_lock:
            _require_current_runtime(agent, service, logical)
            _require_not_recovering(service, logical)
            if service.records[logical].get('detached'):
                return
            if identity == (service.records[logical]['stored_session_id'], service.records[logical]['epoch']):
                service.failures[logical] = 'Lease lost; no further tools may start.'
        raise RuntimeError('Agrippa execution lease unavailable') from None
    # A renewal begun before recovery/replacement must not authorize the old
    # runtime afterward. Do not hold either lock across an external tool call.
    with service.execution_lock:
        _require_current_runtime(agent, service, logical)
        _require_not_recovering(service, logical)
        current = service.records[logical]
        if (identity != (current['stored_session_id'], current['epoch']) or
                logical in service.failures or current.get('pending_publication')):
            raise RuntimeError('Agrippa execution generation changed; execution is fenced')


def _coordinated(method):
    @wraps(method)
    def call(self, *args, **kwargs):
        with self.lock:
            return method(self, *args, **kwargs)
    return call


def _display_title(value):
    if not isinstance(value, str):
        return None
    title = value.strip()
    if (not title or len(title) > 1000 or any(
            ord(c) < 32 or 127 <= ord(c) <= 159 or '\ud800' <= c <= '\udfff' for c in title)
            or len(title.encode('utf-8')) > 1000):
        return None
    return title


class SyncService:
    def __init__(self, home: Path, account: str, device: str, backend, rpc, notify=None):
        self.home, self.account, self.device = Path(home), account, device
        self.root = private_dir(self.home / 'guardian-sync')
        self.root = private_dir(self.root / _namespace(account + ':' + device))
        self.db_path = self.home / 'state.db'
        self.backend, self.rpc, self.notify = backend, rpc, notify or (lambda _: None)
        self.replica = Replicator(private_dir(self.root / 'replica'), account, device, backend)
        self.records, self.failures, self.watchers = {}, {}, {}
        self.active_turns = {}
        self.handoffs = {}
        self.standby = None
        self.closed = False
        self.lock = threading.RLock()
        self.execution_lock = threading.RLock()
        self.recovering = set()
        self._retired_watchers = []
        self.stop_event = threading.Event()
        self.extension_status = {'status': 'not_configured', 'revision': None}
        self.extension_registry = None
        self.extension_sync = None
        self.cursor = 0
        self._last_renew = {}
        self._load()
        self.replica.enroll_self()

    def _load(self):
        # Old profiles kept every workspace inventory in one file. Read that
        # baseline first and let each independently committed chat supersede it.
        path = self.root / 'sessions.json'
        if path.exists():
            value = json.loads(read_private(path))
            if value.get('account') != self.account or value.get('device') != self.device:
                raise ValueError('stored session account/device mismatch')
            self.records = value['sessions']
        for path in self.root.glob('conversation-*.json'):
            value = json.loads(read_private(path))
            record = value['session']
            logical = record['logical_session_id']
            if (value.get('account') != self.account or value.get('device') != self.device
                    or path != self._record_path(logical)):
                raise ValueError('stored conversation identity mismatch')
            self.records[logical] = record
        for logical, record in self.records.items():
            if record.get('detached'):
                continue
            _bind(self, logical, record['stored_session_id'])
            journal = self.root / ('recovery-' + _namespace(logical) + '.json')
            if journal.exists() and json.loads(read_private(journal)).get('phase') != 'complete':
                self.recovering.add(logical)
                self.failures[logical] = 'Previous recovery was interrupted; explicit retry is required.'

    def _record_path(self, logical):
        return self.root / ('conversation-' + _namespace(logical) + '.json')

    def _save(self, logical):
        data = canonical({'account': self.account, 'device': self.device, 'session': self.records[logical]})
        if len(data) > MAX_JSON:
            raise ValueError('conversation sync record exceeds local storage limit')
        atomic_private(self._record_path(logical), data)

    def _replace_record(self, logical, updated):
        with self.execution_lock:
            previous = self.records[logical]
            self.records[logical] = updated
            try:
                self._save(logical)
            except Exception:
                self.records[logical] = previous
                raise

    def start(self):
        from agent.memory_provider import spawn_context_thread
        self.thread = spawn_context_thread(self._run, name='guardian-sync-events')
        self.thread.start()
        spawn_context_thread(self._heartbeat, name='guardian-sync-leases').start()
        if self.standby:
            spawn_context_thread(self.standby.run, name='guardian-sync-standby').start()

    def close(self):
        with self.execution_lock:
            self.closed = True
        self.stop_event.set()
        for watcher in set(self.watchers.values()).union(self._retired_watchers):
            watcher.stop()
        # Do not release a lease while an already running external command might
        # still be active. It expires naturally; any subsequent dispatch is fenced.

    def _heartbeat(self):
        # A large download or an unavailable peer must not starve other sessions.
        while not self.stop_event.is_set():
            self._renew_due()
            self.stop_event.wait(1.0)

    def _renew_due(self):
        # Prioritize live work. An idle project's renewal must never block a
        # running turn behind one network round trip per chat in the folder.
        active = set(self.active_turns)
        now = time.monotonic()
        leases, legacy = [], []
        for logical in [*active, *(self.watchers.keys() - active)]:
            record = self.records.get(logical)
            if not record or record.get('detached') or now - self._last_renew.get(logical, -8) < 8:
                continue
            if record.get('members'):
                leases.append((logical, record['epoch']))
            else:
                legacy.append(logical)
        for offset in range(0, len(leases), 32):
            if self.closed:
                return
            batch = dict(leases[offset:offset + 32])
            try:
                renewed = self.backend('session.heartbeat', {'leases': batch})['renewed']
                for logical, epoch in batch.items():
                    if renewed.get(logical) == epoch == self.records[logical]['epoch']:
                        self._last_renew[logical] = now
            except Exception:
                # Only refresh the cache for confirmed epochs. Every new tool
                # dispatch still does a synchronous single-session renewal.
                continue
        for logical in legacy:
            try:
                self.renew(logical)
            except Exception:
                continue

    def _run(self):
        while not self.stop_event.is_set():
            try:
                result = self.backend('events.poll', {'cursor': self.cursor, 'limit': 100})
                changed = result.get('events', [])
                if any(event['kind'] in {'key.register', 'key.share'} for event in changed):
                    self.replica.refresh_keys()
                self.cursor = result.get('cursor', self.cursor)
                if self.extension_sync is not None:
                    self.sync_extensions()
                if changed:
                    self.notify(self.status())
            except Exception:
                self.notify({**self.status(), 'status': 'offline_or_blocked'})
            self.stop_event.wait(1.0)

    def _ensure_open(self):
        if self.closed:
            raise ValueError('account disconnected')

    def renew(self, logical: str, force=False):
        self._ensure_open()
        record = self.records[logical]
        if not force and time.monotonic() - self._last_renew.get(logical, 0) < 8:
            return
        result = self.backend('session.renew', {'session_id': logical, 'epoch': record['epoch']})
        if result['owner_device'] != self.device or result['epoch'] != record['epoch']:
            raise ValueError('execution ownership changed')
        self._last_renew[logical] = time.monotonic()

    def _new_workspace(self, logical: str, path: str, key_id: str):
        root = private_dir(self.root / ('session-' + _namespace(logical)))
        return Workspace(Path(path), private_dir(root / 'git'), self.replica.store(key_id))

    def _unwatch(self, logical):
        watcher = self.watchers.pop(logical, None)
        if watcher and not watcher.unsubscribe(logical):
            # A pending callback may need self.lock; do not join it here.
            watcher.stop(wait=False)
            self._retired_watchers.append(watcher)

    @_coordinated
    def retire(self, logical, epoch):
        if epoch <= self.records[logical]['epoch']:
            return
        self._unwatch(logical)
        self.failures[logical] = 'Another device is running this conversation.'
        self.handoffs.pop(logical, None)

    @_coordinated
    def rejoin(self, logical, meta):
        if (logical in self.recovering or logical in self.active_turns or
                (logical in self.watchers and meta['lease_active'])):
            return
        record = self.records[logical]
        if (record.get('detached') or record['epoch'] != meta['epoch']
                or meta.get('owner_device') != self.device or not Path(record['cwd']).is_dir()):
            return
        pending = record.get('pending_publication')
        if pending and pending['encoded']['revision'] == meta['revision']:
            from .pending_publication import finish
            finish(self, logical)
            record = self.records[logical]
        if record.get('published_turn') or record.get('pending_publication') or record['revision'] != meta['revision']:
            return
        if meta['lease_active']:
            self.renew(logical, force=True)
        else:
            # A returning owner may rejoin an idle, unchanged conversation.
            # An active turn instead goes through the verified recovery path.
            claim = self.backend('session.claim', {'session_id': logical, 'expected_revision': meta['revision'],
                                                   'expected_epoch': meta['epoch']})
            self._replace_record(logical, dict(record, epoch=claim['epoch']))
            if self.standby:
                self.standby.committed(claim)
        self._watch(logical)

    def _watch(self, logical):
        self._ensure_open()
        if logical in self.watchers:
            return
        record = self.records[logical]
        root = Path(record['cwd'])
        watcher = next((item for item in self.watchers.values() if item.workspace.root == root), None)
        def changed():
            with self.lock:
                if self.watchers.get(logical) is not watcher:
                    return
                _require_not_recovering(self, logical)
                # Failure must reach WorkspaceWatcher: its fingerprint is an
                # acknowledgment of a durable checkpoint, not merely a read.
                self.checkpoint(logical)
        def failed(message):
            with self.execution_lock:
                if (self.watchers.get(logical) is watcher and
                        logical not in self.recovering and not self.closed):
                    self.failures[logical] = message
        if watcher:
            self.watchers[logical] = watcher
            watcher.subscribe(logical, changed, failed)
            return
        workspace = self._new_workspace(logical, record['cwd'], record['key_id'])
        watcher = WorkspaceWatcher(workspace, changed, failed, subscriber=logical)
        self.watchers[logical] = watcher
        watcher.start()
        if self.closed:
            watcher.stop()

    @_coordinated
    def create(self, logical: str, cwd: str, title: str, messages: list, workspace_id=None):
        self._ensure_open()
        path = Path(cwd).absolute()
        if not path.is_dir() or linked(path):
            raise ValueError('choose a real local workspace directory')
        if logical in self.records:
            record = self.records[logical]
            if not can_resume(record.get('runtime_fingerprint'), runtime_fingerprint()):
                raise ValueError('local session executable runtime fingerprint is incompatible')
            if Path(record['cwd']) != path:
                raise ValueError('existing session workspace differs; use explicit takeover')
            _require_not_recovering(self, logical)
            from guardian_harness.pending_publication import finish
            finish(self, logical)
            record = self.records[logical]
            meta = self.backend('session.get', {'session_id': logical})
            if meta['revision'] != record.get('revision'):
                raise ValueError('new remote revision exists; restore it into a new directory')
            from guardian_harness.session_adapter import export_session
            self.rpc('guardian.runtime.validate', {'state': export_session(self.db_path, record['stored_session_id'])})
            claimed = self.backend('session.claim', {'session_id': logical, 'expected_revision': meta['revision']})
            record['epoch'] = claimed['epoch']
            resumed = self.rpc('session.resume', {'session_id': record['stored_session_id'], 'source': 'guardian',
                                                  'eager_build': True})
            record['runtime_session_id'] = resumed['session_id']
            self.failures.pop(logical, None)
            self._save(logical)
            self._watch(logical)
            return self._response(logical)
        key_id = self.replica.new_workspace_key()
        metadata = self.backend('session.create', {'session_id': logical,
                                'workspace_id': workspace_id or _namespace(str(path)),
                                'executor': 'agrippa', 'runtime_version': RUNTIME_VERSION})
        if metadata.get('revision'):
            raise ValueError('logical session already exists remotely; choose takeover')
        claimed = self.backend('session.claim', {'session_id': logical, 'expected_revision': None})
        created = self.rpc('session.create', {'source': 'guardian', 'cwd': str(path), 'title': title,
                                             'messages': messages})
        self.records[logical] = {'logical_session_id': logical, 'workspace_id': metadata['workspace_id'],
                                 'stored_session_id': created['stored_session_id'],
                                 'runtime_session_id': created['session_id'], 'cwd': str(path),
                                 'title': title[:200], 'epoch': claimed['epoch'], 'revision': None,
                                 'key_id': key_id, 'workspace': None,
                                 'extension_revision': self.extension_status.get('revision'),
                                 'runtime_fingerprint': runtime_fingerprint()}
        _bind(self, logical, created['stored_session_id'])
        self._save(logical)
        # Empty lazy drafts have no DB row yet. The first durable boundary starts
        # the watcher; a missing draft must not poison a valid first tool turn.
        return self._response(logical)

    @_coordinated
    def adopt(self, logical: str, stored_id: str, cwd: str, title: str, workspace_id=None,
              *, runtime_session_id: str, display_title=None, devices=None, operation=None):
        """Enroll existing canonical state; never seed a second runtime from display rows."""
        from guardian_harness.session_adapter import export_session
        from guardian_harness.pending_publication import finish, retarget
        self._ensure_open()
        path = Path(cwd)
        if not path.is_absolute() or not path.is_dir() or linked(path):
            raise ValueError('choose a real absolute local workspace')
        if devices is not None:
            from .project_rpc import require_sync_root
            require_sync_root(path, self.db_path, logical)
        state = export_session(self.db_path, stored_id)
        if devices:
            state = portable_tool_previews(state)
        has_history = any(segment['messages'] for segment in state['segments'])
        if state['blockers'] or (state['pending_tool_calls'] and not operation):
            raise ValueError('canonical state is not portable')
        if operation and state['pending_tool_calls']:
            prepare_continuation(state, active_turn(state, operation))
        if has_history and (devices is None or runtime_session_id):
            self.rpc('guardian.runtime.validate', {'state': state})
        if devices is not None and (not devices or self.device in devices or len(set(devices)) != len(devices)):
            raise ValueError('select distinct peer devices')
        members = sorted([self.device, *devices]) if devices else None
        if logical in self.records:
            record = self.records[logical]
            if (record['stored_session_id'] != stored_id or Path(record['cwd']) != path or
                    not can_resume(record.get('runtime_fingerprint'), runtime_fingerprint())):
                raise ValueError('existing synchronization binding differs')
            _require_not_recovering(self, logical)
            changing = members and members != record.get('members')
            if not changing:
                finish(self, logical)
            meta = self.backend('session.get', {'session_id': logical})
            record = retarget(record, meta['revision']) if changing else self.records[logical]
            if (meta['revision'] != record.get('revision') or
                    (record.get('members') and not record.get('detached') and
                     (meta.get('owner_device') != self.device or meta['epoch'] != record['epoch']))):
                raise ValueError('remote revision changed; explicit takeover required')
            claimed = self.backend('session.claim', {'session_id': logical, 'expected_revision': meta['revision']})
            record = dict(record, epoch=claimed['epoch'], runtime_session_id=runtime_session_id)
        else:
            meta = self.backend('session.create', {'session_id': logical,
                                'workspace_id': workspace_id or _namespace(str(path)),
                                'executor': 'agrippa', 'runtime_version': RUNTIME_VERSION,
                                **({'scoped': True} if devices else {})})
            if meta.get('revision'):
                raise ValueError('remote history exists; explicit takeover required')
            claimed = self.backend('session.claim', {'session_id': logical, 'expected_revision': None})
            record = {'logical_session_id': logical, 'workspace_id': meta['workspace_id'],
                      'stored_session_id': stored_id, 'runtime_session_id': runtime_session_id,
                      'cwd': str(path), 'title': title[:200], 'epoch': claimed['epoch'],
                      'revision': None, 'workspace': None,
                      'extension_revision': self.extension_status.get('revision'),
                      'runtime_fingerprint': runtime_fingerprint()}
        if members:
            if (members != record.get('members') or record.get('detached') or
                    (record.get('published_members') != members and claimed['epoch'] != meta['epoch'])):
                key = self.replica.grant_session(logical, claimed['epoch'], devices)
                record.update(members=members, key_id=key)
                record.pop('detached', None)
        elif record.get('detached'):
            raise ValueError('select recipients to resume sharing')
        elif 'key_id' not in record:
            record['key_id'] = self.replica.new_workspace_key()
        if name := _display_title(display_title):
            record.update(title=name, display_title=name)
        # Bind before checkpoint: failures then fence the existing agent too.
        self.records[logical] = record
        if operation:
            self.active_turns[logical] = operation
        self.failures[logical] = 'Canonical synchronization enrollment is not yet committed.'
        _bind(self, logical, stored_id)
        self._save(logical)
        if has_history:
            self.checkpoint(logical)
        else:
            self.failures.pop(logical, None)  # same lazy-draft boundary as create
        return self._response(logical)

    @_coordinated
    def detach(self, logical, stored_id, runtime_session_id, *, operation=None):
        self._ensure_open()
        record = self.records.get(logical)
        if record and not record.get('detached'):
            _require_not_recovering(self, logical)
            if (record['stored_session_id'] != stored_id or
                    logical in self.active_turns and self.active_turns[logical] != operation):
                raise ValueError('conversation binding changed or running')
            from .pending_publication import retarget
            meta = self.backend('session.get', {'session_id': logical})
            if meta.get('owner_device') not in (None, self.device):
                raise ValueError('another device owns the conversation')
            record = retarget(record, meta['revision'])
            if meta.get('members') != [self.device] or meta.get('owner_device'):
                claim = self.backend('session.claim', {'session_id': logical, 'expected_revision': record['revision']})
                released = self.backend('session.release', {'session_id': logical, 'epoch': claim['epoch'], 'detach': True})
                if released.get('members') != [self.device] or released.get('owner_device'):
                    raise ValueError('device removal could not be confirmed')
            self._unwatch(logical)
            record.pop('published_turn', None)
            record.pop('resumed_from', None)
            self._replace_record(logical, dict(record, detached=True, members=[self.device]))
            self.active_turns.pop(logical, None)
            self.handoffs.pop(logical, None)
            _detach_bindings(self, logical)
            self.failures.pop(logical, None)
        return {'logical_session_id': logical, 'session_id': runtime_session_id, 'status': 'local_only'}

    @_coordinated
    def rename(self, logical: str, stored_id: str, title: str):
        """Stage a local display name for the next encrypted checkpoint. Never claim a lease here."""
        self._ensure_open()
        _require_not_recovering(self, logical)
        record = self.records[logical]
        name = _display_title(title)
        if record['stored_session_id'] != stored_id or not name:
            raise ValueError('invalid conversation name or binding')
        if record.get('display_title') != name:
            self._replace_record(logical, {**record, 'title': name, 'display_title': name})
        return self._response(logical)

    def _response(self, logical):
        row = self.records[logical]
        return {'session_id': row['runtime_session_id'], 'logical_session_id': logical,
                'revision': row.get('revision'),
                'status': 'paused' if logical in self.failures or row.get('pending_publication') else 'ready'}

    def checkpoint(self, logical: str):
        from guardian_harness.session_adapter import export_session
        from guardian_harness.pending_publication import stage, finish
        with self.lock:
            self._ensure_open()
            _require_not_recovering(self, logical)
            record = self.records[logical]
            if record.get('detached'):
                raise ValueError('this conversation is local')
            if not can_resume(record.get('runtime_fingerprint'), runtime_fingerprint()):
                raise ValueError('executable runtime changed; checkpoint refused')
            self.renew(logical, force=True)
            # Complete the saved attempt before capturing edits made after it.
            finish(self, logical)
            record = self.records[logical]
            state = export_session(self.db_path, record['stored_session_id'])
            turn = active_turn(state, self.active_turns.get(logical))
            key_id = record['key_id']
            if self.replica.vault.is_legacy(key_id):
                key_id = self.replica.vault.write_key_id()
            workspace = self._new_workspace(logical, record['cwd'], key_id)
            descriptor = workspace.capture(record.get('workspace'))
            state_bytes = canonical(state)
            digest = hashlib.sha256(state_bytes).hexdigest()
            if (key_id == record['key_id'] and record.get('revision') and
                    record.get('members') == record.get('published_members') and
                    turn == record.get('published_turn') and
                    record.get('display_title') == record.get('published_title') and
                    record.get('state_digest') == digest and descriptor == record.get('workspace')):
                self.failures.pop(logical, None)
                if logical not in self.watchers:
                    self._watch(logical)
                return {'revision': record['revision']}
            store = self.replica.store(key_id)
            state_chunks = store.pack(state_bytes)
            content = sorted(set(descriptor['blocks']) | set(state_chunks))
            body = {'version': 1, 'account_id': self.account, 'scope': logical,
                    'logical_session_id': logical, 'workspace_id': record['workspace_id'],
                    'runtime_version': RUNTIME_VERSION, 'runtime_fingerprint': runtime_fingerprint(),
                    'parent': record.get('revision'),
                    'epoch': record['epoch'], 'workspace': descriptor, 'state_chunks': state_chunks,
                    'extension_revision': record.get('extension_revision'), 'content_blocks': content}
            if record.get('members'):
                body['members'] = record['members']
                body['runtime_source'] = executable_source()
                if record.get('resumed_from'):
                    body['resumed_from'] = record['resumed_from']
            if turn:
                body['turn'] = turn
            # UI names can repeat. Keep them out of the model's unique session
            # titles and the server's plaintext session catalog.
            if record.get('display_title'):
                body['display_title'] = record['display_title']
            encoded = self.replica.encode(body, logical, key_id, lambda: self.renew(logical))
            stage(self, logical, encoded, descriptor, digest, body['runtime_fingerprint'], turn)
            metadata = finish(self, logical)
            if self.standby:
                self.standby.committed(metadata)
            self.failures.pop(logical, None)
            if logical not in self.watchers:
                self._watch(logical)
            self.notify(self.status())
            return metadata

    def _recovery_material(self, logical, expected_revision=None, *, blockers=None):
        """Check the committed revision and local prerequisites before claiming it."""
        from guardian_harness.session_adapter import fork_origin
        try:
            meta = self.backend('session.get', {'session_id': logical})
        except Exception as exc:
            raise RecoveryBlocked('catalog') from exc
        if meta.get('runtime_version') != RUNTIME_VERSION or meta.get('executor') != 'agrippa':
            raise RecoveryBlocked('incompatible')
        if not meta.get('revision'):
            raise RecoveryBlocked('no_snapshot')
        if expected_revision is not None and expected_revision != meta['revision']:
            raise RecoveryBlocked('snapshot_changed')
        record = None
        try:
            record = self.backend('snapshot.get', {'session_id': logical, 'revision': meta['revision']})
            if record.get('revision') != meta['revision']:
                raise RecoveryBlocked('snapshot_changed')
            body, store = self.replica.decode(record, logical)
        except RecoveryBlocked:
            raise
        except Exception as exc:
            if isinstance(record, dict):
                manifest = record.get('manifest')
                key = manifest.get('key_id') if isinstance(manifest, dict) else None
                if key and key not in self.replica.vault.key_ids():
                    raise RecoveryBlocked('enrollment') from exc
            raise RecoveryBlocked('verification') from exc
        if body.get('runtime_version') != RUNTIME_VERSION or body.get('workspace_id') != meta.get('workspace_id'):
            raise RecoveryBlocked('incompatible')
        def check(reason):
            if blockers is None:
                raise RecoveryBlocked(reason)
            blockers.append(reason)

        scoped = bool(meta.get('members'))
        if scoped and (body.get('members') != meta['members'] or self.device not in meta['members']
                       or record['manifest'].get('device_id') not in meta['members']
                       or body.get('logical_session_id') != logical
                       or self.replica.vault.session_for(record['manifest']['key_id']) != logical):
            raise RecoveryBlocked('verification')
        if (meta.get('owner_device') not in (self.device, None, '')
                and (meta['lease_active'] if scoped else
                     meta.get('lease_expires_at_ms', 0) > int(time.time() * 1000))):
            check('lease')
        if not compatible_snapshot(body, runtime_fingerprint(), scoped=scoped):
            check('runtime_build')
        needed_extension = body.get('extension_revision')
        # Scoped sessions never grant the receiver the account extension
        # archive. Use only its own tools and approved local extensions.
        if not scoped and needed_extension and self.extension_status.get('revision') != needed_extension:
            check('extensions')
        try:
            state = json.loads(store.unpack(body['state_chunks']))
            if scoped:
                state = portable_tool_previews(state)
            origin = fork_origin(state)
            if scoped and 'turn' in body:
                state = prepare_continuation(state, body['turn'])
                resumed_operations(body)
        except Exception as exc:
            raise RecoveryBlocked('history') from exc
        if origin and origin['conversation_id'] != logical:
            raise RecoveryBlocked('history')
        if state.get('pending_tool_calls'):
            check('pending_tools')
        if state.get('blockers'):
            check('nonportable')
        try:
            self.rpc('guardian.runtime.validate', {'state': state})
        except Exception:
            check('model_route')
        try:
            Workspace.validate_manifest(body['workspace'])
            for entry in body['workspace']['files'].values():
                Workspace.read_verified(entry, store)
        except Exception as exc:
            raise RecoveryBlocked('verification') from exc
        return meta, record, body, store, state, origin

    @_coordinated
    def recovery_preview(self, logical: str, expected_revision: str):
        # This is a local, authenticated desktop RPC. The center stores only
        # opaque blocks. No lease, restore directory or conversation is created.
        self._ensure_open()
        blockers = []
        meta, _, body, _, state, origin = self._recovery_material(
            logical, expected_revision, blockers=blockers)
        workspace = body['workspace']
        files = workspace['files']
        # Keep long directory listings bounded even with multibyte paths.
        names = []
        budget = 48 * 1024
        for name in sorted(files):
            budget -= len(canonical(name)) + 1
            if budget < 0 or len(names) == 200:
                break
            names.append(name)
        return {
            'logical_session_id': logical, 'revision': meta['revision'],
            'file_count': len(files), 'directory_count': len(workspace.get('directories', [])),
            'total_bytes': sum(entry['size'] for entry in files.values()),
            'excluded_count': len(workspace.get('excluded', [])), 'file_names': names,
            'message_count': sum(len(segment['messages']) for segment in state['segments']),
            'segment_count': len(state['segments']), 'is_branch': origin is not None,
            'blockers': blockers, 'requires_extensions': bool(body.get('extension_revision')),
        }

    @_coordinated
    def takeover(self, logical: str, cwd: str, expected_revision=None, *, expected_epoch=None):
        from guardian_harness.session_adapter import import_session
        self._ensure_open()
        target = Path(cwd)
        if (not target.is_absolute() or target.exists() or linked(target)
                or not target.parent.is_dir() or linked(target.parent)):
            raise RecoveryBlocked('destination')
        meta, record, body, store, state, origin = self._recovery_material(logical, expected_revision)
        scoped = bool(meta.get('members'))
        if expected_epoch is not None:
            if not scoped or meta['epoch'] != expected_epoch or not body.get('turn'):
                raise RecoveryBlocked('snapshot_changed')
        elif scoped and body.get('turn'):
            raise RecoveryBlocked('pending_tools')
        if scoped and meta['lease_active'] is not False:
            raise RecoveryBlocked('lease')
        needed_extension = body.get('extension_revision')
        journal = self.root / ('recovery-' + _namespace(logical) + '.json')
        recovery = {'logical_session_id': logical, 'cwd': str(Path(cwd).absolute()),
                    'revision': meta['revision'], 'phase': 'claiming'}
        with self.execution_lock:
            self.recovering.add(logical)
            self.failures[logical] = 'Recovery has not finished building the local runtime.'
            self._unwatch(logical)
        stage = 'destination'
        try:
            atomic_private(journal, canonical(recovery))
            stage = 'claim'
            claim = self.backend('session.claim', {'session_id': logical, 'expected_revision': meta['revision'],
                                 **({'expected_epoch': meta['epoch']} if scoped else {})})
            def renew_recovery():
                self._ensure_open()
                result = self.backend('session.renew', {'session_id': logical, 'epoch': claim['epoch']})
                if result['owner_device'] != self.device or result['epoch'] != claim['epoch']:
                    raise ValueError('recovery execution ownership changed')
            stage = 'files'
            recovery.update(epoch=claim['epoch'], phase='claimed')
            atomic_private(journal, canonical(recovery))
            with RecoveryLease(renew_recovery) as lease:
                root = private_dir(self.root / ('session-' + _namespace(logical)))
                Workspace.restore(body['workspace'], Path(cwd), private_dir(root / 'git'), store)
                lease.check()
                stage = 'database'
                recovery['phase'] = 'workspace_restored'
                atomic_private(journal, canonical(recovery))
                # Import only into the known local profile DB; remote payload cannot name a path.
                from agrippa_state_registry import acquire, release_or_close
                db = acquire(self.db_path)
                try:
                    stored_id = import_session(db, state, Path(cwd))
                finally:
                    release_or_close(db)
                lease.check()
                name = _display_title(body.get('display_title'))
                self.records[logical] = {'logical_session_id': logical, 'workspace_id': meta['workspace_id'],
                                         'stored_session_id': stored_id, 'runtime_session_id': '',
                                         'cwd': str(Path(cwd).absolute()), 'title': name or 'Recovered session',
                                         'display_title': name, 'published_title': name,
                                         'epoch': claim['epoch'], 'revision': meta['revision'],
                                         'key_id': record['manifest']['key_id'], 'workspace': body['workspace'],
                                         'extension_revision': needed_extension,
                                         'runtime_fingerprint': body['runtime_fingerprint']}
                if scoped:
                    self.records[logical].update(members=meta['members'], published_members=meta['members'],
                                                 runtime_fingerprint=runtime_fingerprint(),
                                                 extension_revision=self.extension_status.get('revision'),
                                                 published_turn=body.get('turn'))
                    if body.get('turn'):
                        self.records[logical]['resumed_from'] = resumed_operations(body)
                _bind(self, logical, stored_id)
                self.failures[logical] = 'Recovery has not finished building the local runtime.'
                self._save(logical)
                stage = 'resume'
                recovery['phase'] = 'state_imported'
                atomic_private(journal, canonical(recovery))
                resumed = self.rpc('session.resume', {'session_id': stored_id,
                                      'source': 'guardian_hatch' if origin else 'guardian', 'eager_build': True,
                                      **({'desktop_use_config': True} if scoped else {})})
                lease.check()
                self.records[logical]['runtime_session_id'] = resumed['session_id']
                self._save(logical)
            recovery['phase'] = 'complete'
            atomic_private(journal, canonical(recovery))
            with self.execution_lock:
                self._ensure_open()
                self.recovering.discard(logical)
                self.failures.pop(logical, None)
            # A file watcher publishes its initial inventory immediately. Do
            # not clear the interrupted-turn marker before prompt admission.
            if expected_epoch is None:
                self._watch(logical)
            if self.standby:
                self.standby.committed(claim)
            result = self._response(logical)
            if name:
                result['title'] = name
            return result
        except Exception as exc:
            with self.execution_lock:
                self.recovering.add(logical)
                self.failures[logical] = 'Recovery interrupted; preserved local files must be reviewed before retry.'
            recovery.update(phase='interrupted', failed_stage=stage)
            try:
                atomic_private(journal, canonical(recovery))
            except OSError as write_error:
                raise RecoveryBlocked('interrupted') from write_error
            raise RecoveryBlocked(stage) from exc

    def local_status(self):
        return [{'logical_session_id': logical, 'session_id': row['runtime_session_id'],
                 'workspace_id': row['workspace_id'], 'title': row['title'], 'owner_device': self.device,
                 'epoch': row['epoch'], 'revision': row.get('revision'), 'executor': 'agrippa',
                 'runtime_version': RUNTIME_VERSION,
                 **({'automatic': True, 'members': row['members'],
                     'active_turn': bool(self.active_turns.get(logical) or row.get('published_turn'))}
                    if row.get('members') else {}),
                 **self.handoffs.get(logical, {}),
                 'status': 'blocked' if logical in self.failures or row.get('pending_publication')
                 else 'continuing' if logical in self.handoffs and row.get('published_turn')
                 else 'replicated' if row.get('revision') else 'local_only'}
                for logical, row in list(self.records.items()) if not row.get('detached')]

    def issues(self):
        if not self.extension_registry:
            return []
        from guardian_harness.repair_tickets import RepairTicketStore
        return RepairTicketStore(self.root / 'tickets.sqlite3').list(account_id=self.account, device_id=self.device)

    def status(self):
        eligible = sorted(device for device, key in self.replica.keys.items()
                          if device != self.device and key.get('archive_signing_key'))
        return {'status': 'connected' if not self.closed else 'disconnected',
                'sessions': self.standby.rows() if self.standby else self.local_status(),
                'eligible_devices': eligible,
                'issues': self.issues(), 'extensions': self.extension_status}

    def configure_extensions(self, roots: dict, route=None, advisory=None):
        from guardian_harness.extension_sync import ExtensionSync
        self.extension_sync = ExtensionSync(self, roots, route, advisory)
        self.sync_extensions()

    def sync_extensions(self):
        if self.extension_sync is not None:
            self.extension_sync.tick()
