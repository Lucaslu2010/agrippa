"""Behavior contracts for recovery fencing, durable publication and watcher retry."""
import copy
import hashlib
import json
import threading
import time
from types import SimpleNamespace

import pytest

from guardian_harness.lifecycle import RecoveryBlocked, SyncService, guard_execution, durable_boundary
from guardian_harness.workspace import Workspace, WorkspaceWatcher
from agrippa_state import SessionDB, classify_persistence_error
from agent.turn_explainers import TurnExplainersMixin
from tests.guardian_harness.test_replication_service import Backend


class SessionBackend(Backend):
    def __init__(self):
        super().__init__()
        self.sessions, self.snapshots, self.publications = {}, {}, []
        self.fault = None

    def bound(self, account, device):
        base = super().bound(account, device)

        def call(op, p):
            if op == 'session.create':
                self.sessions.setdefault(p['session_id'], {
                    **p, 'revision': None, 'owner_device': device, 'epoch': 1})
                return copy.deepcopy(self.sessions[p['session_id']])
            if op in ('session.get', 'session.claim', 'session.renew'):
                row = self.sessions[p['session_id']]
                if op == 'session.claim' and row['owner_device'] is None:
                    assert p['expected_revision'] == row['revision']
                    row.update(owner_device=device, epoch=row['epoch'] + 1)
                if op != 'session.get' and (row['owner_device'] != device or
                        (op == 'session.renew' and p['epoch'] != row['epoch'])):
                    raise ValueError('execution ownership changed')
                return copy.deepcopy(row)
            if op == 'snapshot.get':
                return copy.deepcopy(self.snapshots[p['revision']])
            if op == 'session.grant':
                return {'stored': True}
            if op == 'session.release':
                row = self.sessions[p['session_id']]
                assert p['detach'] and p['epoch'] == row['epoch'] and row['owner_device'] == device
                row.update(owner_device=None, members=[device])
                return copy.deepcopy(row)
            if op == 'session.publish':
                self.publications.append(copy.deepcopy(p))
                row = self.sessions[p['session_id']]
                if p['epoch'] != row['epoch'] or row['owner_device'] != device:
                    raise ValueError('execution ownership changed')
                if p['expected_revision'] != row['revision']:
                    raise ValueError('Revision changed')
                fault, self.fault = self.fault, None
                if fault == 'before':
                    raise OSError('synthetic request loss')
                self.snapshots[p['revision']] = copy.deepcopy(p)
                row['revision'] = p['revision']
                if 'members' in p:
                    row['members'] = p['members']
                if fault == 'after':
                    raise OSError('synthetic response loss after commit')
                return copy.deepcopy(row)
            return base(op, p)
        return call


def tracked(tmp_path):
    backend = SessionBackend()
    home, workspace = tmp_path / 'home', tmp_path / 'workspace'
    home.mkdir(mode=0o700); workspace.mkdir()
    (workspace / 'sample').write_text('initial')
    db = SessionDB(db_path=home / 'state.db')
    db.create_session('stored', source='guardian', model='synthetic',
                      model_config={'provider': 'custom', 'model': 'synthetic'})
    db.append_message('stored', role='user', content='synthetic context')
    def rpc(op, p):
        if op == 'session.create':
            return {'stored_session_id': 'stored', 'session_id': 'stored'}
        return {'session_id': p.get('session_id', 'stored')}
    svc = SyncService(home, 'account', 'device', backend.bound('account', 'device'), rpc)
    svc._watch = lambda *_: None
    svc.create('logical', str(workspace), 'Synthetic', [])
    return svc, backend, db, workspace


def test_bulk_sync_restart_preserves_legacy_records_and_independent_outboxes(tmp_path):
    from guardian_harness.blocks import MAX_JSON, atomic_private, canonical

    svc, backend, db, _ = tracked(tmp_path)
    try:
        # A pre-upgrade file must still load, with newer per-chat state taking
        # precedence over an old copy of the same conversation.
        record = svc.records['logical']
        old = dict(record, logical_session_id='existing', stored_session_id='another')
        atomic_private(svc.root / 'sessions.json', canonical({'account': svc.account, 'device': svc.device,
                       'sessions': {'existing': old, 'logical': dict(record, title='old')}}))
        for i in range(10):
            cid = f'chat-{i}'
            svc.records[cid] = dict(record, logical_session_id=cid, stored_session_id=cid,
                                    workspace={'files': {'inventory': 'x' * (MAX_JSON // 9)}})
            svc._save(cid)
        svc.close()
        svc = SyncService(svc.home, svc.account, svc.device, backend.bound(svc.account, svc.device), svc.rpc)
        assert len(svc.records) == 12
        assert svc.records['existing'] == old
        assert svc.records['logical'] == record
        assert len(svc.records['chat-9']['workspace']['files']['inventory']) == MAX_JSON // 9
    finally:
        svc.close()
        db.close()


def test_sync_checkpoint_ignores_nested_virtualenv_and_reports_workspace_limit(tmp_path, monkeypatch):
    svc, backend, db, workspace = tracked(tmp_path)
    try:
        venv_bin = workspace / 'project' / '.venvs' / 'env' / 'bin'
        venv_bin.mkdir(parents=True)
        (venv_bin / 'python').symlink_to(tmp_path / 'local-python')
        agent = SimpleNamespace(session_id='stored', _session_db=db)

        durable_boundary(agent)
        assert backend.publications
        assert svc.records['logical']['workspace']['excluded'] == ['project/.venvs/']

        monkeypatch.setattr('guardian_harness.workspace.MAX_BYTES', 32)
        (workspace / 'large.txt').write_bytes(b'x' * 33)
        with pytest.raises(RuntimeError) as failure:
            durable_boundary(agent)
        cause = classify_persistence_error(failure.value)
        explanation = TurnExplainersMixin._format_turn_completion_explanation('session_persistence_failed', cause)
        assert 'exceeds the sync snapshot limits' in explanation
        assert agent._incremental_persistence_failed
    finally:
        svc.close()
        db.close()


def test_display_name_is_local_until_encrypted_checkpoint_and_survives_lost_ack(tmp_path):
    svc, backend, db, _ = tracked(tmp_path)
    try:
        svc.checkpoint('logical')
        before = len(backend.publications)
        with pytest.raises(ValueError):
            svc.rename('logical', 'wrong-binding', 'Not this session')
        for invalid in ['', '    ', '\x00', '班' * 334]:
            with pytest.raises(ValueError):
                svc.rename('logical', 'stored', invalid)
        svc.rename('logical', 'stored', '草稿')
        assert len(backend.publications) == before
        backend.fault = 'after'
        with pytest.raises(OSError, match='after commit'):
            svc.checkpoint('logical')
        title = '红杉计划 · 👩‍💻'
        svc.rename('logical', 'stored', title)
        revision = svc.checkpoint('logical')['revision']
        assert len(backend.publications) == before + 2
        body, _ = svc.replica.decode(backend.snapshots[revision], 'logical')
        assert body['display_title'] == title
        assert title not in json.dumps([backend.sessions, backend.publications], ensure_ascii=False)
        assert db.get_session_title('stored') != title
        svc.rename('logical', 'stored', title)
        assert svc.checkpoint('logical')['revision'] == revision
        assert len(backend.publications) == before + 2
    finally:
        svc.close()
        db.close()


@pytest.mark.parametrize('fail_restore', [False, True])
def test_recovery_fences_old_runtime_before_restore_and_keeps_failure_fenced(tmp_path, monkeypatch, fail_restore):
    svc, backend, db, _ = tracked(tmp_path)
    del svc.__dict__['_watch']  # Exercise retirement/rebinding of the real watcher.
    entered, release, checked = threading.Event(), threading.Event(), threading.Event()
    errors, authorized = [], []
    restore = Workspace.restore
    def paused_restore(*args):
        entered.set()
        assert release.wait(10)
        if fail_restore:
            raise OSError('synthetic restore failure')
        return restore(*args)
    monkeypatch.setattr(Workspace, 'restore', staticmethod(paused_restore))
    old_agent = SimpleNamespace(_session_db=db, session_id='stored')
    def takeover():
        try:
            svc.takeover('logical', str(tmp_path / 'recovered'))
        except Exception as exc:
            errors.append(exc)
    def probe():
        try:
            guard_execution(old_agent)
            authorized.append(True)
        except RuntimeError:
            pass
        finally:
            checked.set()
    worker = probe_thread = None
    try:
        svc.checkpoint('logical')
        original_watcher = svc.watchers['logical']
        guard_execution(old_agent)
        worker = threading.Thread(target=takeover)
        worker.start()
        assert entered.wait(10)
        probe_thread = threading.Thread(target=probe)
        probe_thread.start()
        try:
            assert checked.wait(5), 'execution check must reject recovery without blocking eager build'
            assert not authorized, 'old runtime authorized during same-device restore'
            assert backend.sessions['logical']['epoch'] == 1
        finally:
            release.set(); worker.join(15); probe_thread.join(10)
        assert not worker.is_alive()
        if fail_restore:
            assert len(errors) == 1
            assert isinstance(errors[0], RecoveryBlocked) and errors[0].reason == 'files'
            journal = json.loads(next(svc.root.glob('recovery-*.json')).read_text())
            assert (journal['phase'], journal['failed_stage']) == ('interrupted', 'files')
            with pytest.raises(RuntimeError):
                guard_execution(old_agent)
            with pytest.raises((RuntimeError, ValueError)):
                svc.checkpoint('logical')
            assert 'logical' in svc.failures
        else:
            assert not errors
            for operation in (guard_execution, durable_boundary):
                with pytest.raises(RuntimeError, match='replaced'):
                    operation(old_agent)
            new_agent = SimpleNamespace(_session_db=db,
                session_id=svc.records['logical']['stored_session_id'])
            guard_execution(new_agent)
            assert svc.watchers['logical'] is not original_watcher
            assert svc.watchers['logical'].workspace.root == tmp_path / 'recovered'
            with svc.lock:
                publications = len(backend.publications)
                original_watcher.changed()
                original_watcher.failed('stale failure must not poison replacement')
                assert len(backend.publications) == publications
                assert not svc.failures
        assert original_watcher.stop_event.is_set()
    finally:
        release.set()
        if worker:
            worker.join(15)
        if probe_thread:
            probe_thread.join(10)
        svc.close(); db.close()


@pytest.mark.parametrize('renew_fails', [False, True])
def test_renewal_crossing_replacement_cannot_authorize_or_poison_new_runtime(tmp_path, renew_fails):
    svc, _, db, _ = tracked(tmp_path)
    entered, release = threading.Event(), threading.Event()
    rejected, authorized = [], []
    backend = svc.backend
    def paused_backend(op, params):
        if op == 'session.renew' and threading.current_thread() is worker:
            result = backend(op, params)
            entered.set()
            assert release.wait(10)
            if renew_fails:
                raise OSError('old renewal response failed')
            return result
        return backend(op, params)
    svc.backend = paused_backend
    def probe():
        try:
            guard_execution(SimpleNamespace(_session_db=db, session_id='stored'))
            authorized.append(True)
        except RuntimeError as exc:
            rejected.append(exc)
    worker = threading.Thread(target=probe)
    try:
        svc.checkpoint('logical')
        worker.start()
        assert entered.wait(5)
        svc.takeover('logical', str(tmp_path / 'replacement'))
        release.set(); worker.join(10)
        assert not worker.is_alive() and rejected and not authorized
        assert not svc.failures
        guard_execution(SimpleNamespace(_session_db=db,
            session_id=svc.records['logical']['stored_session_id']))
    finally:
        release.set()
        if worker.ident:
            worker.join(10)
        svc.close(); db.close()


@pytest.mark.parametrize('fault,restart', [('before', False), ('after', False), ('before', True), ('after', True)])
def test_ambiguous_publish_recovers_exact_attempt_then_publishes_new_changes(tmp_path, fault, restart):
    svc, backend, db, workspace = tracked(tmp_path)
    try:
        backend.fault = fault
        with pytest.raises(OSError):
            svc.checkpoint('logical')
        attempted = backend.publications[-1]
        (workspace / 'sample').write_text('changed while publication pending')
        if restart:
            home, rpc = svc.home, svc.rpc
            svc.close()
            svc = SyncService(home, 'account', 'device', backend.bound('account', 'device'), rpc)
            svc._watch = lambda *_: None
            svc.create('logical', str(workspace), '', [])
        svc.checkpoint('logical')
        recovered = svc.records['logical']
        assert recovered['revision'] == backend.sessions['logical']['revision']
        assert not recovered.get('pending_publication')
        assert attempted['revision'] in backend.snapshots
        same_attempts = [p for p in backend.publications if p['revision'] == attempted['revision']]
        assert all(p == attempted for p in same_attempts)
        assert recovered['revision'] != attempted['revision']
        # A genuine edit after reconciliation can still publish/reopen normally.
        (workspace / 'sample').write_text('later edit')
        svc.checkpoint('logical')
        assert svc.create('logical', str(workspace), '', [])['status'] == 'ready'
    finally:
        svc.close(); db.close()


@pytest.mark.parametrize('fault', ['before', 'after'])
@pytest.mark.parametrize('stop', [False, True])
def test_changing_devices_never_retries_a_snapshot_to_removed_peers(tmp_path, fault, stop):
    from guardian_harness.replication import Replicator

    svc, backend, db, workspace = tracked(tmp_path)

    def select(peer):
        Replicator(tmp_path / peer, 'account', peer, backend.bound('account', peer)).enroll_self()
        svc.adopt('logical', 'stored', str(workspace), 'Synthetic', runtime_session_id='stored', devices=[peer])

    try:
        select('old')
        (workspace / 'sample').write_text('private edit')
        backend.fault = fault
        with pytest.raises(OSError):
            svc.checkpoint('logical')
        count = len(backend.publications)
        current = backend.sessions['logical']['revision']
        if stop:
            assert svc.detach('logical', 'stored', 'stored')['status'] == 'local_only'
            assert len(backend.publications) == count
            assert backend.sessions['logical']['members'] == ['device']
            assert svc.records['logical']['revision'] == current
            assert not svc.records['logical'].get('pending_publication')
        select('new')
        assert [p['members'] for p in backend.publications[count:]] == [['device', 'new']]
        assert backend.publications[-1]['expected_revision'] == current
        assert not svc.records['logical'].get('pending_publication')
    finally:
        svc.close()
        db.close()


@pytest.mark.parametrize('conflict', ['foreign_head', 'new_owner', 'save_failure'])
def test_publication_ack_is_specific_and_local_save_failure_is_retryable(tmp_path, monkeypatch, conflict):
    svc, backend, db, _ = tracked(tmp_path)
    try:
        backend.fault = 'after'
        with pytest.raises(OSError):
            svc.checkpoint('logical')
        committed = backend.sessions['logical']['revision']
        if conflict == 'foreign_head':
            backend.sessions['logical']['revision'] = 'f' * 64
        elif conflict == 'new_owner':
            backend.sessions['logical'].update(owner_device='other', epoch=2)
        else:
            save = svc._save
            monkeypatch.setattr(svc, '_save', lambda logical: (_ for _ in ()).throw(OSError('synthetic save failure')))
            with pytest.raises(OSError):
                svc.checkpoint('logical')
            assert svc.records['logical']['revision'] is None
            monkeypatch.setattr(svc, '_save', save)
            svc.checkpoint('logical')
            assert svc.records['logical']['revision'] == committed
            return
        with pytest.raises((ValueError, RuntimeError)):
            svc.checkpoint('logical')
        assert svc.records['logical']['revision'] is None
    finally:
        svc.close(); db.close()


def test_unchanged_workspace_retries_failed_checkpoint_without_agent(tmp_path):
    svc, backend, db, workspace = tracked(tmp_path)
    acknowledged = threading.Event()
    try:
        svc.checkpoint('logical')
        (workspace / 'sample').write_text('single edit during transient outage')
        backend.fault = 'after'
        save = svc._save
        def saved(logical):
            save(logical)
            if (len(backend.publications) >= 2 and
                    svc.records['logical']['revision'] == backend.sessions['logical']['revision'] and
                    not svc.records['logical'].get('pending_publication')):
                acknowledged.set()
        svc._save = saved
        del svc.__dict__['_watch']
        svc._watch('logical')
        assert acknowledged.wait(8), 'unchanged dirty files must retry after failed publication'
        with svc.lock:
            assert not svc.records['logical'].get('pending_publication')
            descriptor = svc.records['logical']['workspace']
            assert descriptor['files']['sample']['hash'] == hashlib.sha256((workspace / 'sample').read_bytes()).hexdigest()
            assert not svc.failures
    finally:
        svc.close(); db.close()


def test_heartbeat_batches_live_work_first_and_retries_only_unconfirmed_epochs(tmp_path):
    svc, _, db, _ = tracked(tmp_path)
    calls = []

    def heartbeat(method, params):
        assert method == 'session.heartbeat'
        calls.append(params['leases'])
        renewed = dict(params['leases'])
        if len(calls) == 1:
            svc.records['running']['epoch'] += 1
            renewed.pop('lost')
        return {'renewed': renewed}
    try:
        svc.backend = heartbeat
        svc.active_turns = {'running': 'turn', 'lost': 'second-turn'}
        svc.watchers = {str(i): None for i in range(40)}
        svc.records = {name: {'members': ['device', 'peer'], 'epoch': 2}
                       for name in svc.watchers.keys() | svc.active_turns.keys()}
        svc._renew_due()
        assert [len(batch) for batch in calls] == [32, 10]
        assert {'running', 'lost'} <= calls[0].keys()
        svc._renew_due()
        assert calls[2:] == [{'running': 3, 'lost': 2}]
        svc._renew_due()
        assert len(calls) == 3
    finally:
        svc.watchers.clear()
        svc.close()
        db.close()


def test_one_folder_watcher_keeps_separate_receipts_and_survives_peer_retirement(tmp_path):
    svc, _, db, workspace = tracked(tmp_path)
    counts = {'logical': 0, 'second': 0}
    first_ack, retry_ack, edit_ack = threading.Event(), threading.Event(), threading.Event()

    def checkpoint(cid):
        counts[cid] += 1
        if cid == 'logical':
            first_ack.set()
        elif counts[cid] == 1:
            raise OSError('second chat temporarily offline')
        elif counts[cid] == 2:
            retry_ack.set()
        elif (workspace / 'sample').read_text() == 'new work':
            edit_ack.set()
    try:
        del svc.__dict__['_watch']
        svc.checkpoint = checkpoint
        svc.records['second'] = dict(svc.records['logical'], logical_session_id='second')
        svc._watch('logical')
        svc._watch('second')
        assert svc.watchers['second'] is svc.watchers['logical']
        assert first_ack.wait(5) and retry_ack.wait(5)
        assert counts == {'logical': 1, 'second': 2}
        svc.retire('logical', svc.records['logical']['epoch'] + 1)
        (workspace / 'sample').write_text('new work')
        assert edit_ack.wait(5)
        assert counts['logical'] == 1
        watcher = svc.watchers['second']
        svc.retire('second', svc.records['second']['epoch'] + 1)
        assert watcher.stop_event.is_set()
    finally:
        svc.close()
        db.close()


def test_persistent_checkpoint_failure_is_rate_bounded_even_with_native_wakes(tmp_path):
    attempts = []
    completed = threading.Event()
    workspace = SimpleNamespace(root=tmp_path, fingerprint=lambda: 'unchanged')
    def changed():
        attempts.append(time.monotonic())
        watcher.wake.set()  # A write/event generated by the failed attempt itself.
        if len(attempts) == 4:
            completed.set()
        raise OSError('synthetic continuing outage')
    watcher = WorkspaceWatcher(workspace, changed, lambda _: None, interval=.8)
    watcher.start()
    try:
        assert completed.wait(8)
        watcher.stop()
        assert attempts[3] - attempts[0] >= 2.2
        assert len(attempts) == 4
    finally:
        watcher.stop()


@pytest.mark.parametrize('reason', ['catalog', 'no_snapshot', 'verification', 'snapshot_changed',
                                    'model_route', 'runtime_build', 'destination'])
def test_recovery_reason_does_not_claim_or_disclose_local_errors(tmp_path, monkeypatch, reason):
    svc, backend, db, workspace = tracked(tmp_path)
    try:
        svc.checkpoint('logical')
        row = backend.sessions['logical']
        revision = row['revision']
        if reason == 'no_snapshot':
            row['revision'] = None
        if reason == 'verification':
            backend.snapshots[revision]['manifest']['device_id'] = 'wrong'
        if reason == 'snapshot_changed':
            backend.snapshots[revision]['revision'] = 'a' * 64
        if reason == 'runtime_build':
            monkeypatch.setattr('guardian_harness.lifecycle.runtime_fingerprint', lambda: 'other')
        if reason == 'model_route':
            def wrong_route(*_):
                raise ValueError('local-profile-details')
            svc.rpc = wrong_route
        operations = []
        bound = svc.backend
        def counted(op, params):
            operations.append(op)
            if reason == 'catalog':
                raise OSError('local-profile-details')
            return bound(op, params)
        svc.backend = counted
        target = workspace if reason == 'destination' else tmp_path / 'recovered'
        with pytest.raises(RecoveryBlocked) as caught:
            svc.takeover('logical', str(target))
        assert caught.value.reason == reason
        assert 'local-profile-details' not in str(caught.value)
        assert 'session.claim' not in operations and not list(svc.root.glob('recovery-*.json'))
        assert not svc.recovering and not svc.failures
        assert not (tmp_path / 'recovered').exists()
    finally:
        svc.close()
        db.close()

def test_preview_inventory_is_read_only_binds_revision_and_reports_multiple_requirements(tmp_path, monkeypatch):
    svc, backend, db, workspace = tracked(tmp_path)
    try:
        (workspace / '.env').write_text('excluded data')
        (workspace / '🌱.md').write_text('Seed')
        svc.checkpoint('logical')
        row = backend.sessions['logical']
        revision = row['revision']
        original = copy.deepcopy(row)
        info = svc.recovery_preview('logical', revision)
        assert info['blockers'] == [] and info['revision'] == revision and row == original
        assert info['file_names'] == ['sample', '🌱.md'] and info['total_bytes'] == 11
        assert info['message_count'] == 1 and info['segment_count'] == 1 and info['excluded_count'] == 1
        assert all(term not in str(info) for term in ['synthetic context', 'excluded data', '.env', str(tmp_path)])
        assert not list(svc.root.glob('recovery-*.json'))
        (workspace / 'sample').write_text('new content')
        svc.checkpoint('logical')
        assert row['revision'] != revision
        with pytest.raises(RecoveryBlocked, match='snapshot_changed'):
            svc.takeover('logical', str(tmp_path / 'changed'), revision)
        assert not (tmp_path / 'changed').exists()
        row.update(owner_device='other', lease_expires_at_ms=int(time.time() * 1000) + 10000)
        monkeypatch.setattr('guardian_harness.lifecycle.runtime_fingerprint', lambda: 'different')
        def blocked(*args):
            raise ValueError('local provider details')
        svc.rpc = blocked
        info = svc.recovery_preview('logical', row['revision'])
        assert set(info['blockers']) == {'lease', 'runtime_build', 'model_route'}
        assert 'local provider details' not in str(info)
        assert not svc.recovering
    finally:
        svc.close()
        db.close()
