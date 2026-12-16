"""Guardian RPC contracts and repeated repair clicks with real local profile state."""
import importlib
from pathlib import Path
import threading

import pytest

from guardian_harness import gateway
from guardian_harness.lifecycle import SyncService
from test_extension_rescan import candidate_pair, reviewer, snapshot


@pytest.fixture
def connected_gateway(tmp_path, monkeypatch, reviewer):
    backend, a, previous, _, _, revision = candidate_pair(tmp_path)
    previous.close()
    home = previous.home
    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    monkeypatch.setenv('AGRIPPA_HOME', str(home))
    monkeypatch.setenv('GUARDIAN_HARNESS', '1')
    server = importlib.import_module('tui_gateway.server')
    native = importlib.import_module('tui_gateway.guardian_transport')
    transport = importlib.import_module('tui_gateway.transport')
    monkeypatch.setattr(server, '_agrippa_home', str(home))
    monkeypatch.setattr(server, '_current_model_runtime', lambda *_: (None, None, None, None))
    monkeypatch.setattr(native, 'request', lambda op, payload, account, device: {
        'ok': True, 'result': backend.bound(account, device)(op, payload)})
    monkeypatch.setattr(native, 'update', lambda *_: None)
    monkeypatch.setattr(SyncService, 'start', lambda self: None)  # ticks are driven explicitly
    monkeypatch.setattr(gateway, '_SERVICES', {})
    monkeypatch.setattr(gateway, '_GENERATIONS', {})
    gateway.install(server)
    class Peer:
        def write(self, frame):
            return True
        def close(self):
            pass
    peer = Peer()
    def rpc(method, params):
        token = transport.bind_transport(peer)
        try:
            return server.handle_request({'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params})
        finally:
            transport.reset_transport(token)
    try:
        configured = rpc('guardian.configure', {'account_id': 'account', 'device_id': 'b'})
        assert configured['result']['status'] == 'connected'
        current = next(iter(gateway._SERVICES.values()))
        yield server, rpc, current, backend, revision
    finally:
        gateway.shutdown()
        a.close()


def test_gateway_supplies_local_advisory_and_validates_rescan_contract(connected_gateway):
    server, rpc, current, backend, revision = connected_gateway
    context = rpc('guardian.extensions.rescan', {'revision': revision})['result']
    assert context['status'] == 'incomplete' and context['advisory_status'] == 'unavailable'
    assert rpc('guardian.extensions.rescan', {'revision': revision, 'retry_incomplete': True})['result']['deduplicated']
    snapshot(current, context)
    passed = rpc('guardian.extensions.rescan', {'revision': revision})['result']
    assert passed['status'] == 'passed' and passed['advisory_status'] == 'valid'
    assert passed['active_revision'] is None
    assert not (current.home / 'plugins' / 'entry.py').exists()
    assert rpc('guardian.extensions.rescan', {'revision': revision})['result']['deduplicated']
    for params in ({'revision': revision, 'advisory': {}},
                   {'revision': revision, 'path': '/not-an-rpc-input'}):
        assert rpc('guardian.extensions.rescan', params)['error']['code'] == 4000
    for params in ({'revision': 'invalid'}, {'revision': revision, 'retry_incomplete': 'false'}):
        assert rpc('guardian.extensions.rescan', params)['error']['code'] == 4701
    failed = rpc('guardian.extensions.rescan', {'revision': 'f' * 64})
    assert failed['error']['code'] == 4701 and str(current.home) not in str(failed)


def test_explicit_retry_recovers_incomplete_reviewer_without_disabling_dedup(connected_gateway, monkeypatch):
    from guardian_harness import dependency_agent
    server, rpc, current, backend, revision = connected_gateway
    context = rpc('guardian.extensions.rescan', {'revision': revision})['result']
    snapshot(current, context)
    available, calls = False, []
    class Reviewer:
        def __call__(self, rev, evidence):
            calls.append(rev)
            return {'status': 'complete' if available else 'incomplete', 'findings': [], 'model': 'synthetic'}
    monkeypatch.setattr(dependency_agent, 'DependencyAgentRunner', lambda *_: Reviewer())
    assert rpc('guardian.extensions.rescan', {'revision': revision})['result']['status'] == 'incomplete'
    available = True
    assert rpc('guardian.extensions.rescan', {'revision': revision})['result']['deduplicated']
    assert len(calls) == 1
    retried = rpc('guardian.extensions.rescan', {'revision': revision, 'retry_incomplete': True})['result']
    assert retried['status'] == 'passed' and not retried['deduplicated'] and len(calls) == 2
    assert rpc('guardian.extensions.rescan', {'revision': revision, 'retry_incomplete': True})['result']['deduplicated']
    assert len(calls) == 2


def test_concurrent_repair_clicks_create_once_and_revalidate_existing_mapping(connected_gateway, monkeypatch):
    server, rpc, current, backend, revision = connected_gateway
    ticket = current.issues()[0]['ticket_id']
    real_dispatch = server.handle_request
    entered, release, second_started = threading.Event(), threading.Event(), threading.Event()
    created, resumed = [], []
    def runtime(frame):
        if frame['method'] == 'session.create':
            created.append(frame['params'])
            entered.set()
            assert release.wait(5)
            return {'result': {'session_id': 'runtime-1', 'stored_session_id': 'stored-1'}}
        if frame['method'] == 'session.resume':
            resumed.append(frame['params'])
            return {'result': {'session_id': 'resumed-1'}}
        return real_dispatch(frame)
    monkeypatch.setattr(server, 'handle_request', runtime)
    results, errors = [], []
    def click(second=False):
        try:
            if second:
                second_started.set()
            results.append(rpc('guardian.repair', {'ticket_id': ticket}))
        except Exception as exc:
            errors.append(exc)
    first = threading.Thread(target=click)
    second = threading.Thread(target=lambda: click(True))
    try:
        first.start(); assert entered.wait(5)
        second.start(); assert second_started.wait(5)
    finally:
        release.set()
        first.join(5); second.join(5)
    assert not first.is_alive() and not second.is_alive() and not errors
    assert len(created) == 1 and len(resumed) == 1
    assert all(row['result']['status'] == 'ready' for row in results)
    assert results[0]['result']['logical_session_id'] == results[1]['result']['logical_session_id']
    # The same head but a now-resolved finding is not authority to resume an old repair.
    context = rpc('guardian.extensions.rescan', {'revision': revision})['result']
    snapshot(current, context)
    assert rpc('guardian.extensions.rescan', {'revision': revision})['result']['status'] == 'passed'
    assert rpc('guardian.repair', {'ticket_id': ticket})['error']['code'] == 4701
    assert len(resumed) == 1
    # Nor is an existing durable mapping authority after a remote head change.
    backend.accounts['account']['head']['revision'] = 'f' * 64
    assert rpc('guardian.repair', {'ticket_id': ticket})['error']['code'] == 4701
    assert len(created) == 1 and len(resumed) == 1


def test_interrupted_repair_creation_is_fenced_instead_of_duplicated(connected_gateway, monkeypatch):
    server, rpc, current, backend, revision = connected_gateway
    ticket = current.issues()[0]['ticket_id']
    real_dispatch = server.handle_request
    attempted = []
    def runtime(frame):
        if frame['method'] == 'session.create':
            attempted.append(frame)
            raise RuntimeError('synthetic ambiguous creation failure')
        return real_dispatch(frame)
    monkeypatch.setattr(server, 'handle_request', runtime)
    assert rpc('guardian.repair', {'ticket_id': ticket})['error']['code'] == 4701
    assert rpc('guardian.repair', {'ticket_id': ticket})['error']['code'] == 4701
    assert len(attempted) == 1


def test_recovery_failure_has_only_bounded_actionable_reason(connected_gateway):
    _, rpc, current, _, _ = connected_gateway
    response = rpc('guardian.takeover', {'logical_session_id': 'test', 'cwd': str(current.home)})
    assert response['error']['code'] == 4703
    assert response['error']['data'] == {'recovery_reason': 'destination'}
    assert str(current.home) not in str(response)
