"""Application is durable only after both managed roots and raw MCP config agree.

Real encrypted replication/filesystem paths; only dependency screening and injected
I/O failures are synthetic. No candidate execution or live tool refresh is allowed.
"""
import json

import pytest
import yaml

from guardian_harness.extension_sync import ExtensionSync
from guardian_harness.extensions import ExtensionError
from guardian_harness.lifecycle import SyncService
from test_replication_service import Backend, service


@pytest.fixture
def passed_screening(monkeypatch):
    def scan(sync, revision, **kwargs):
        registry = sync._registry()
        before = registry.state(revision)
        result = registry.scan(revision, lambda *_: {
            'status': 'passed', 'revision': revision, 'findings': []}, scan_key='a' * 64)
        return {**result, 'deduplicated': bool(before.get('scan_key')),
                'profile_id': 'synthetic-profile'}
    monkeypatch.setattr(ExtensionSync, '_scan_candidate', scan)


def pair(tmp_path):
    backend = Backend()
    a, ar = service(tmp_path, backend, 'a')
    b, br = service(tmp_path, backend, 'b')
    a.replica.authorize_device('b'); b.replica.refresh_keys()
    (ar['skills'] / 'custom.md').write_text('initial')
    a.configure_extensions(ar); a.sync_extensions(); b.configure_extensions(br)
    previous = b.extension_status['revision']
    (a.home / 'config.yaml').write_text('mcp_servers:\n  synthetic:\n    command: python3\n')
    (ar['skills'] / 'custom.md').write_text('updated')
    a.sync_extensions(); a.sync_extensions()
    target = a.extension_sync.state['candidate']
    assert target != previous
    (b.home / 'config.yaml').write_text('# receiver comment\nmodel:\n  default: synthetic\ncustom: keep\n')
    return backend, a, b, br, previous, target


def restart(b, roots, backend):
    b.close()
    restored = SyncService(b.home, 'account', 'b', backend.bound('account', 'b'), lambda *_: {})
    restored.extension_sync = ExtensionSync(restored, roots)
    restored.extension_sync._registry()
    return restored


@pytest.mark.parametrize('failure', ['before_activation', 'apply', 'projection_state', 'sync_state'])
@pytest.mark.parametrize('reopen', [False, True], ids=['next-tick', 'restart'])
def test_pending_application_completes_before_export_and_never_claims_false_active(
        tmp_path, monkeypatch, passed_screening, failure, reopen):
    backend, a, b, roots, previous, target = pair(tmp_path)
    try:
        sync = b.extension_sync
        registry = b.extension_registry
        activate = registry.activate
        def checked_activate(revision, **kwargs):
            # The intent must survive a crash even before roots activation starts.
            saved = json.loads(sync.path.read_text())
            assert saved.get('pending_application', {}).get('revision') == revision
            return activate(revision, **kwargs)
        monkeypatch.setattr(registry, 'activate', checked_activate)
        tripped = False
        def fail_once(operation, *args, **kwargs):
            nonlocal tripped
            if not tripped:
                tripped = True
                raise OSError('synthetic application interruption')
            return operation(*args, **kwargs)
        if failure == 'before_activation':
            monkeypatch.setattr(registry, 'activate', lambda *args, **kw: fail_once(checked_activate, *args, **kw))
        elif failure == 'apply':
            apply = sync.projection.apply
            monkeypatch.setattr(sync.projection, 'apply', lambda: fail_once(apply))
        elif failure == 'projection_state':
            save = sync.projection._save_state
            def interrupted_projection_save(servers, exported):
                # Export may save its empty baseline before apply writes the config.
                return fail_once(save, servers, exported) if servers else save(servers, exported)
            monkeypatch.setattr(sync.projection, '_save_state', interrupted_projection_save)
        else:
            save = sync._save
            def interrupted_sync_save():
                if sync.state.get('applied_revision') == target and not sync.state.get('pending_application'):
                    return fail_once(save)
                return save()
            monkeypatch.setattr(sync, '_save', interrupted_sync_save)
        publishes = backend.counts[('account', 'b', 'extension.publish')]
        with pytest.raises(OSError, match='synthetic application interruption'):
            b.sync_extensions()
        assert tripped
        saved = json.loads(sync.path.read_text())
        assert saved['pending_application']['revision'] == target
        assert saved.get('applied_revision') != target
        assert b.extension_status.get('revision') != target
        assert b.extension_status['status'] != 'active'
        if failure == 'projection_state':
            assert yaml.safe_load((b.home / 'config.yaml').read_text())['mcp_servers']['synthetic']['command'] == 'python3'
        if reopen:
            b = restart(b, roots, backend)
            sync = b.extension_sync
        # Screening, including after restart, cannot promote a roots-only marker.
        result = sync.rescan(target)
        assert result['status'] == 'passed'
        assert result['active_revision'] != target
        assert b.extension_status.get('revision') != target
        assert b.extension_status['status'] != 'active'
        config = b.home / 'config.yaml'
        config.write_text(config.read_text() + '# edit during retry\nunrelated: latest\n')
        incoming = sync.projection.projection.read_bytes() if sync.projection.projection.exists() else None
        export = sync.projection.export
        repairs = sync._repair_changes
        def checked_export():
            assert not sync.state.get('pending_application')
            assert yaml.safe_load(config.read_text())['mcp_servers']['synthetic']['command'] == 'python3'
            return export()
        def checked_repairs(*args):
            assert not sync.state.get('pending_application')
            return repairs(*args)
        monkeypatch.setattr(sync.projection, 'export', checked_export)
        monkeypatch.setattr(sync, '_repair_changes', checked_repairs)
        rpc_calls = []
        b.rpc = lambda *args: rpc_calls.append(args)
        b.sync_extensions(); b.sync_extensions()
        updated = config.read_text()
        assert '# receiver comment' in updated and '# edit during retry' in updated
        assert yaml.safe_load(updated) == {'model': {'default': 'synthetic'}, 'custom': 'keep',
                                          'unrelated': 'latest', 'mcp_servers': {
                                              'synthetic': {'command': 'python3'}}}
        assert (roots['skills'] / 'custom.md').read_text() == 'updated'
        assert b.extension_status == {'status': 'active', 'revision': target}
        saved = json.loads(sync.path.read_text())
        assert saved['applied_revision'] == saved['local_revision'] == target
        assert not saved.get('pending_application')
        assert b.extension_registry.capture()['revision'] == target
        if incoming is not None:
            assert sync.projection.projection.read_bytes() == incoming
        assert backend.counts[('account', 'b', 'extension.publish')] == publishes
        assert rpc_calls == []
    finally:
        a.close(); b.close()


@pytest.mark.parametrize('external_edit', ['mcp', 'roots'])
@pytest.mark.parametrize('reopen', [False, True], ids=['next-tick', 'restart'])
def test_pending_application_keeps_local_edit_cas_and_cannot_publish_repairs(
        tmp_path, monkeypatch, passed_screening, external_edit, reopen):
    backend, a, b, roots, previous, target = pair(tmp_path)
    try:
        sync = b.extension_sync
        apply = sync.projection.apply
        with monkeypatch.context() as fault:
            fault.setattr(sync.projection, 'apply', lambda: (_ for _ in ()).throw(OSError('transient apply')))
            with pytest.raises(OSError, match='transient apply'):
                b.sync_extensions()
        assert b.extension_registry.active_revision() == target
        if reopen:
            b = restart(b, roots, backend)
            sync = b.extension_sync
        config = b.home / 'config.yaml'
        config_before = config.read_text()
        if external_edit == 'mcp':
            config.write_text(config_before + 'mcp_servers:\n  local:\n    command: node\n')
        else:
            (roots['skills'] / 'custom.md').write_text('external local edit')
        incoming = sync.projection.projection.read_bytes()
        head = backend.accounts['account']['head']['revision']
        def forbidden(*args):
            pytest.fail('pending application reached export or repair publishing')
        with monkeypatch.context() as guards:
            guards.setattr(sync.projection, 'export', forbidden)
            guards.setattr(sync, '_repair_changes', forbidden)
            for _ in range(2):
                with pytest.raises(ExtensionError, match='changed'):
                    b.sync_extensions()
                assert b.extension_status['status'] == 'conflict'
                assert b.extension_status.get('revision') != target
                assert sync.rescan(target)['active_revision'] != target
        assert backend.accounts['account']['head']['revision'] == head
        assert backend.counts[('account', 'b', 'extension.publish')] == 0
        assert sync.projection.projection.read_bytes() == incoming
        assert json.loads(sync.path.read_text())['pending_application']['revision'] == target
        if external_edit == 'mcp':
            assert yaml.safe_load(config.read_text())['mcp_servers'] == {'local': {'command': 'node'}}
            config.write_text(config_before)
        else:
            assert (roots['skills'] / 'custom.md').read_text() == 'external local edit'
            (roots['skills'] / 'custom.md').write_text('updated')
        b.sync_extensions()
        assert b.extension_status == {'status': 'active', 'revision': target}
        assert yaml.safe_load(config.read_text())['mcp_servers'] == {'synthetic': {'command': 'python3'}}
    finally:
        a.close(); b.close()


@pytest.mark.parametrize('verdict', ['blocked', 'incomplete'])
@pytest.mark.parametrize('reopen', [False, True], ids=['next-tick', 'restart'])
def test_pending_application_requires_current_scan_approval_after_explicit_rescan(
        tmp_path, monkeypatch, passed_screening, verdict, reopen):
    backend, a, b, roots, previous, target = pair(tmp_path)
    try:
        sync = b.extension_sync
        config = b.home / 'config.yaml'
        original = config.read_bytes()
        with monkeypatch.context() as fault:
            fault.setattr(sync.projection, 'apply', lambda: (_ for _ in ()).throw(OSError('transient apply')))
            with pytest.raises(OSError, match='transient apply'):
                b.sync_extensions()
        assert b.extension_registry.active_revision() == target
        approval = {'status': verdict}
        def changed_evidence(sync, revision, **kwargs):
            registry = sync._registry()
            result = registry.scan(revision, lambda *_: {
                'status': approval['status'], 'revision': revision, 'findings': []},
                scan_key=('a' if approval['status'] == 'passed' else 'b') * 64)
            return {**result, 'deduplicated': False, 'profile_id': 'synthetic-profile'}
        monkeypatch.setattr(ExtensionSync, '_scan_candidate', changed_evidence)
        result = sync.rescan(target)
        assert result['status'] == verdict and result['active_revision'] is None
        assert config.read_bytes() == original  # rescan itself is read-only
        pending = json.loads(sync.path.read_text())['pending_application']
        if reopen:
            b = restart(b, roots, backend)
            sync = b.extension_sync
        head = backend.accounts['account']['head']['revision']
        def forbidden(*args):
            pytest.fail('unapproved pending application reached apply, export, or repair publishing')
        with monkeypatch.context() as guards:
            guards.setattr(sync.projection, 'apply', forbidden)
            guards.setattr(sync.projection, 'export', forbidden)
            guards.setattr(sync, '_repair_changes', forbidden)
            b.sync_extensions(); b.sync_extensions()
        assert b.extension_status == {'status': verdict, 'revision': None, 'pending_revision': target}
        assert config.read_bytes() == original
        assert json.loads(sync.path.read_text())['pending_application'] == pending
        assert backend.accounts['account']['head']['revision'] == head
        assert backend.counts[('account', 'b', 'extension.publish')] == 0
        # Fresh approval permits completion, not the prior roots marker alone.
        approval['status'] = 'passed'
        assert sync.rescan(target)['active_revision'] is None
        b.sync_extensions()
        assert b.extension_status == {'status': 'active', 'revision': target}
        assert yaml.safe_load(config.read_text())['mcp_servers'] == {'synthetic': {'command': 'python3'}}
    finally:
        a.close(); b.close()


def test_legacy_roots_marker_without_applied_revision_is_reconciled_not_advertised(
        tmp_path, monkeypatch, passed_screening):
    backend, a, b, roots, previous, target = pair(tmp_path)
    try:
        b.sync_extensions()
        sync = b.extension_sync
        assert b.extension_registry.active_revision() == target
        del sync.state['applied_revision']
        sync._save()  # pre-application-journal state shape
        b = restart(b, roots, backend)
        sync = b.extension_sync
        assert b.extension_status['status'] != 'active'
        assert b.extension_status.get('revision') is None
        assert sync.rescan(target)['active_revision'] is None
        calls = []
        apply = sync.projection.apply
        def observed_apply():
            calls.append(target)
            assert json.loads(sync.path.read_text())['pending_application']['revision'] == target
            return apply()
        monkeypatch.setattr(sync.projection, 'apply', observed_apply)
        b.sync_extensions(); b.sync_extensions()
        assert calls == [target]
        assert b.extension_status == {'status': 'active', 'revision': target}
        assert json.loads(sync.path.read_text())['applied_revision'] == target
        assert backend.counts[('account', 'b', 'extension.publish')] == 0
    finally:
        a.close(); b.close()
