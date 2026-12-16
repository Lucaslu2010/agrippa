"""Real encrypted candidate/profile config integration; all model/native peers are synthetic."""
from datetime import datetime, timedelta, timezone
import importlib
import json
import os

import pytest
import yaml

from guardian_harness import dependency_agent
from guardian_harness.extension_advisory import profile_id
from test_replication_service import Backend, service


@pytest.fixture
def reviewer(monkeypatch):
    calls = []
    runner = dependency_agent.DependencyAgentRunner
    def review(revision, evidence):
        calls.append((revision, evidence))
        return {'revision': revision, 'findings': []}
    monkeypatch.setattr(dependency_agent, 'DependencyAgentRunner',
                        lambda route=None: runner(route, callback=review))
    return calls


def snapshot(obj, context, *, stamp=None, findings=None):
    path = obj.home / 'advisories' / 'local.json'
    path.parent.mkdir(exist_ok=True)
    (obj.home / 'config.yaml').write_text(yaml.safe_dump({
        'guardian': {'extension_scan': {'advisory_snapshot': 'advisories/local.json'}}}))
    value = {'version': 1, 'profile_id': context['profile_id'], 'revision': context['revision'],
             'inventory_digest': context['inventory_digest'], 'advisory': {
                 'timestamp': stamp or datetime.now(timezone.utc).isoformat(),
                 'findings': [] if findings is None else findings}}
    path.write_text(json.dumps(value))
    return path, value


def candidate_pair(tmp_path, text='raise RuntimeError("must not import candidate")\n'):
    backend = Backend()
    a, ar = service(tmp_path, backend, 'a')
    b, br = service(tmp_path, backend, 'b')
    a.replica.authorize_device('b'); b.replica.refresh_keys()
    (ar['plugins'] / 'entry.py').write_text(text)
    a.configure_extensions(ar); a.sync_extensions()
    b.configure_extensions(br)
    revision = b.extension_sync.state['candidate']
    return backend, a, b, ar, br, revision


def test_local_advisory_rescan_is_bound_deduplicated_and_read_only_across_profiles(tmp_path, reviewer):
    backend, a, b, ar, br, revision = candidate_pair(tmp_path)
    try:
        before_environment = dict(os.environ)
        missing = b.extension_sync.rescan(revision)
        assert missing['status'] == 'incomplete' and missing['advisory_status'] == 'unavailable'
        assert missing['inventory_digest'] and missing['profile_id'] == profile_id(b.home)
        snapshot(b, missing)
        calls_before = len(reviewer)
        passed = b.extension_sync.rescan(revision)
        assert passed['status'] == 'passed' and passed['advisory_status'] == 'valid'
        assert not passed['deduplicated'] and len(reviewer) == calls_before + 1
        assert not (br['plugins'] / 'entry.py').exists()  # rescan never deploys
        assert passed['active_revision'] is None and 'not a full vulnerability audit' in passed['limitations']
        assert b.extension_sync.rescan(revision)['deduplicated']
        assert len(reviewer) == calls_before + 1
        # A -> B -> A uses separate profile files, not a cached process-global input.
        assert a.extension_sync.rescan(revision)['advisory_status'] == 'unavailable'
        assert a.extension_sync.rescan(revision)['status'] == 'incomplete'
        assert b.extension_sync.rescan(revision)['status'] == 'passed'
        b.sync_extensions()  # deployment remains the existing separate reconciliation operation
        assert (br['plugins'] / 'entry.py').read_bytes() == (ar['plugins'] / 'entry.py').read_bytes()
        assert b.extension_sync.rescan(revision)['active_revision'] == revision
        assert dict(os.environ) == before_environment
        assert all(set(e) <= {'missing_dependency', 'missing_environment', 'install_script', 'suspicious_source',
                              'platform_mismatch', 'version_requirement', 'dependency_count'} for _, e in reviewer)
        assert str(b.home) not in str(reviewer) and 'must not import' not in str(reviewer)
    finally:
        a.close(); b.close()


def test_fresh_to_stale_advisory_reevaluates_without_input_file_changes(tmp_path, monkeypatch, reviewer):
    from guardian_harness import extension_advisory
    backend, a, b, ar, br, revision = candidate_pair(tmp_path)
    clock = datetime.now(timezone.utc)
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock
    monkeypatch.setattr(extension_advisory, 'datetime', Clock)
    try:
        context = b.extension_sync.rescan(revision)
        snapshot(b, context, stamp=(clock - timedelta(days=6)).isoformat())
        assert b.extension_sync.rescan(revision)['status'] == 'passed'
        b.sync_extensions()
        original = (br['plugins'] / 'entry.py').read_bytes()
        calls = len(reviewer)
        clock += timedelta(days=2)
        stale = b.extension_sync.rescan(revision)
        assert stale['status'] == 'incomplete' and stale['advisory_status'] == 'stale'
        assert len(reviewer) == calls + 1
        assert stale['active_revision'] == revision
        assert (br['plugins'] / 'entry.py').read_bytes() == original
        assert b.extension_sync.rescan(revision)['deduplicated']
        assert any(f['code'] == 'advisory_unavailable' for f in stale['findings'])
    finally:
        a.close(); b.close()


@pytest.mark.parametrize('invalid', ['profile', 'revision', 'inventory', 'schema', 'findings', 'future',
                                      'naive', 'timestamp', 'json', 'yaml', 'symlink', 'directory_symlink',
                                      'config_symlink', 'escape', 'duplicate'])
def test_bad_local_advisory_inputs_fail_closed(tmp_path, reviewer, invalid):
    _, a, b, _, _, revision = candidate_pair(tmp_path)
    try:
        context = b.extension_sync.rescan(revision)
        path, value = snapshot(b, context)
        bindings = {'profile': 'profile_id', 'revision': 'revision', 'inventory': 'inventory_digest'}
        if invalid in bindings:
            value[bindings[invalid]] = 'f' * 64
        payload_updates = {
            'schema': {'unexpected': True}, 'findings': {'findings': [{}]},
            'future': {'timestamp': (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()},
            'naive': {'timestamp': '2026-01-01T00:00:00'}, 'timestamp': {'timestamp': 123}}
        value['advisory'].update(payload_updates.get(invalid, {}))
        path.write_text(json.dumps(value))
        def replace_with_link(source, target):
            directory = source.is_dir()
            source.rename(target)
            source.symlink_to(target, target_is_directory=directory)
        config = b.home / 'config.yaml'
        actions = {
            'json': lambda: path.write_text('{invalid'),
            'yaml': lambda: config.write_text('guardian: [unterminated'),
            'duplicate': lambda: path.write_text(json.dumps(value)[:-1] + ', "version": 1}'),
            'symlink': lambda: replace_with_link(path, tmp_path / 'other.json'),
            'directory_symlink': lambda: replace_with_link(b.home / 'advisories', b.home / 'original-advisories'),
            'config_symlink': lambda: replace_with_link(config, b.home / 'original-config.yaml'),
            'escape': lambda: config.write_text('guardian:\n  extension_scan:\n    advisory_snapshot: ../a/advisories/local.json\n')}
        if invalid in actions:
            actions[invalid]()
        result = b.extension_sync.rescan(revision)
        assert result['status'] == 'incomplete' and result['advisory_status'] == 'unavailable'
        assert result['advisory_timestamp'] is None
        assert not (b.home / 'plugins' / 'entry.py').exists()
    finally:
        a.close(); b.close()


def test_changed_environment_and_interpreter_dependencies_invalidate_local_evidence(tmp_path, monkeypatch, reviewer):
    _, a, b, _, br, revision = candidate_pair(tmp_path, '# ${GUARDIAN_SYNTHETIC_REF}\n')
    try:
        initial = b.extension_sync.rescan(revision)
        assert any(f['code'] == 'missing_environment' for f in initial['findings'])
        snapshot(b, initial)
        assert b.extension_sync.rescan(revision)['status'] == 'blocked'
        (b.home / '.env').write_text('GUARDIAN_SYNTHETIC_REF=synthetic-private-value\n')
        # Automatic polling, not just the RPC, notices input changes for the same head.
        b.sync_extensions()
        changed = b.extension_sync.rescan(revision)
        assert changed['inventory_digest'] != initial['inventory_digest']
        assert changed['advisory_status'] == 'unavailable' and changed['status'] == 'incomplete'
        assert not any(f['code'] == 'missing_environment' for f in changed['findings'])
        assert 'synthetic-private-value' not in json.dumps(changed) + str(reviewer)
        snapshot(b, changed)
        assert b.extension_sync.rescan(revision)['status'] == 'passed'
        calls = len(reviewer)
        (b.home / '.env').write_text('GUARDIAN_SYNTHETIC_REF=different-private-value\n')
        assert b.extension_sync.rescan(revision)['deduplicated']
        assert len(reviewer) == calls  # only presence is relevant; secrets never enter the fingerprint
        assert not (br['plugins'] / 'entry.py').exists()
    finally:
        a.close(); b.close()

    # Installed metadata is read, never imported. The same candidate changes from
    # missing dependency to available in the running interpreter's search path.
    other = tmp_path / 'dependency-case'; other.mkdir()
    backend = Backend()
    a, ar = service(other, backend, 'a'); b, br = service(other, backend, 'b')
    try:
        metadata_root = other / 'site-packages'; metadata_root.mkdir()
        monkeypatch.syspath_prepend(str(metadata_root))
        a.replica.authorize_device('b'); b.replica.refresh_keys()
        (ar['plugins'] / 'requirements.txt').write_text('guardian-synthetic-dep==1.0\n')
        a.configure_extensions(ar); a.sync_extensions(); b.configure_extensions(br)
        revision = b.extension_sync.state['candidate']
        missing = b.extension_sync.rescan(revision)
        snapshot(b, missing)
        assert b.extension_sync.rescan(revision)['status'] == 'blocked'
        dist = metadata_root / 'guardian_synthetic_dep-1.0.dist-info'; dist.mkdir()
        (dist / 'METADATA').write_text('Metadata-Version: 2.1\nName: guardian-synthetic-dep\nVersion: 1.0\n')
        importlib.invalidate_caches()
        available = b.extension_sync.rescan(revision)
        assert available['inventory_digest'] != missing['inventory_digest']
        assert available['status'] == 'incomplete' and available['advisory_status'] == 'unavailable'
        assert not any(f['code'] == 'missing_dependency' for f in available['findings'])
        snapshot(b, available)
        assert b.extension_sync.rescan(revision)['status'] == 'passed'
        assert 'guardian-synthetic-dep' not in str(reviewer)
    finally:
        a.close(); b.close()


def test_advisory_matches_block_and_no_missing_findings_are_invented(tmp_path, reviewer):
    _, a, b, _, _, revision = candidate_pair(tmp_path)
    try:
        context = b.extension_sync.rescan(revision)
        path, value = snapshot(b, context, findings=[{'id': 'SYNTHETIC-2026-1', 'severity': 'high'}])
        blocked = b.extension_sync.rescan(revision)
        assert blocked['advisory_status'] == 'valid' and blocked['status'] == 'blocked'
        assert any(f['code'] == 'advisory_match' for f in blocked['findings'])
        assert 'SYNTHETIC-2026-1' not in str(blocked) + str(reviewer)
        del value['advisory']['findings']; path.write_text(json.dumps(value))
        assert b.extension_sync.rescan(revision)['status'] == 'incomplete'
    finally:
        a.close(); b.close()
