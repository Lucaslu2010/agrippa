import threading
from contextvars import ContextVar
from pathlib import Path
from types import SimpleNamespace

import pytest

from guardian_harness.runtime_identity import source_digest, runtime_fingerprint
from guardian_harness.recovery_lease import RecoveryLease
from guardian_harness.lifecycle import RecoveryBlocked, SyncService, RUNTIME_VERSION


def test_content_compatibility_tracks_executable_and_bundled_skill_changes(tmp_path):
    a, b = tmp_path / 'a', tmp_path / 'b'
    for root in (a, b):
        (root / 'agent').mkdir(parents=True)
        (root / 'agent' / 'turn.py').write_text('value = 1\n')
        (root / 'skills').mkdir()
        (root / 'skills' / 'example.md').write_text('stock skill')
    assert source_digest(a) == source_digest(b)
    (b / 'tests').mkdir(); (b / 'tests' / 'example.py').write_text('test-only difference')
    assert source_digest(a) == source_digest(b)
    (b / 'agent' / 'turn.py').write_text('value = 2\n')
    assert source_digest(a) != source_digest(b)
    (b / 'agent' / 'turn.py').write_text('value = 1\n')
    (b / 'skills' / 'example.md').write_text('changed stock skill')
    assert source_digest(a) != source_digest(b)


@pytest.mark.parametrize(('revision', 'reason'), [
    (None, 'snapshot_changed'),
    ('b' * 64, 'snapshot_changed'),
    ('a' * 64, 'runtime_build'),
])
def test_incompatible_snapshot_does_not_claim_or_restore(tmp_path, revision, reason):
    service = SyncService.__new__(SyncService)
    service.closed = False; service.lock = threading.RLock()
    service.device = 'local-test-device'
    calls = []
    def backend(operation, params):
        calls.append(operation)
        if operation == 'session.get':
            return {'executor': 'agrippa', 'runtime_version': RUNTIME_VERSION,
                    'revision': 'a' * 64, 'workspace_id': 'workspace'}
        if operation == 'snapshot.get':
            assert params == {'session_id': 'session', 'revision': 'a' * 64}
            return {'revision': revision} if revision else {}
        raise AssertionError('must reject before lease claim')
    service.backend = backend
    service.replica = SimpleNamespace(decode=lambda *_: ({
        'runtime_version': RUNTIME_VERSION, 'runtime_fingerprint': '0' * 64,
        'workspace_id': 'workspace'}, None))
    with pytest.raises(RecoveryBlocked) as exc:
        service.takeover('session', str(tmp_path / 'target'))
    assert exc.value.reason == reason
    assert calls == ['session.get', 'snapshot.get']
    assert not (tmp_path / 'target').exists()


def test_replaced_local_runtime_cannot_use_new_runtime_lease(monkeypatch):
    from guardian_harness import lifecycle
    renewals, checkpoints = [], []
    service = SimpleNamespace(records={'logical': {'stored_session_id': 'old', 'epoch': 1}},
        failures={}, closed=False, recovering=set(), lock=threading.RLock(), execution_lock=threading.RLock(),
        renew=lambda *a, **k: renewals.append((a, k)),
        checkpoint=lambda *a: checkpoints.append(a))
    agent = SimpleNamespace(session_id='old', _session_db=SimpleNamespace(get_compression_tip=lambda sid: sid))
    monkeypatch.setattr(lifecycle, '_lookup', lambda _: (service, 'logical'))
    lifecycle.guard_execution(agent)
    assert len(renewals) == 1
    service.records['logical']['stored_session_id'] = 'new'
    for operation in (lifecycle.guard_execution, lifecycle.durable_boundary):
        with pytest.raises(RuntimeError, match='replaced'):
            operation(agent)
    assert len(renewals) == 1 and not checkpoints
    assert not service.failures  # Do not poison the replacement agent's session.
    assert agent._incremental_persistence_failed


def test_restore_renewal_copies_transport_context_and_sticks_on_loss():
    transport = ContextVar('synthetic_transport', default='missing')
    token = transport.set('synthetic-owner')
    renewed = threading.Event(); calls = []
    def renew():
        assert transport.get() == 'synthetic-owner'
        calls.append(1)
        if len(calls) > 1:
            renewed.set()
            raise ValueError('simulated lease revocation')
    try:
        with pytest.raises(RuntimeError, match='lease lost'):
            with RecoveryLease(renew, interval=.05) as lease:
                assert renewed.wait(5), 'renewal must continue while restore work is pending'
                lease.check()
        assert lease.failed.is_set()
        assert not lease.thread.is_alive()
        with pytest.raises(RuntimeError, match='lease lost'):
            lease.check()
    finally:
        transport.reset(token)

@pytest.mark.parametrize('source', [
    '54cf0025178d956206fb070b7be7e61009275252035ba9af1c6dc4af4892a28a',
    'ed8f1c71ee54966641e30cf86910637037d0a4fd78ebc54454684c2a502dadb1',
])
def test_previous_desktop_snapshot_needs_the_same_interpreter_and_packages(monkeypatch, source):
    from guardian_harness import runtime_identity as identity
    exact = identity.fingerprint_for_source(source)
    current = runtime_fingerprint()
    assert identity.can_resume(current, current)
    assert identity.can_resume(exact, current)
    assert not identity.can_resume({"source": source}, current)
    assert not identity.can_resume(current, exact)
    assert not identity.can_resume(identity.fingerprint_for_source('f' * 64), current)
    monkeypatch.setattr(identity.sqlite3, 'sqlite_version', 'another version')
    assert not identity.can_resume(identity.fingerprint_for_source(source), current)
