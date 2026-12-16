import os

import pytest

from guardian_harness.blocks import BlockStore
from guardian_harness.extensions import ExtensionRegistry, ExtensionError


def test_bundled_skill_bytes_remain_local_and_survive_custom_activation(tmp_path):
    baseline = tmp_path / 'bundle'; baseline.mkdir()
    example = '# Builtin example\nexample key: sk-' + 'x' * 25
    (baseline / 'SKILL.md').write_text(example)
    live = tmp_path / 'skills'; live.mkdir()
    (live / 'SKILL.md').write_text(example)
    (live / '.bundled_manifest').write_text('local installer state')
    store = BlockStore(tmp_path / 'blocks', os.urandom(32), 'account', 'extensions')
    registry = ExtensionRegistry({'skills': live}, store, tmp_path / 'registry', 'device', 'account',
                                 baseline_roots={'skills': baseline})
    assert registry.capture()['files'] == []
    assert store.ids() == []
    (live / 'custom.md').write_text('one')
    initial = registry.capture()
    (live / 'custom.md').write_text('two')
    update = registry.capture()
    registry.stage(update)
    registry.scan(update['revision'], lambda *_: {'status': 'passed'})
    (live / 'custom.md').write_text('one')
    registry.activate(update['revision'], expected_local_revision=initial['revision'])
    assert (live / 'SKILL.md').read_text() == example
    assert (live / '.bundled_manifest').read_text() == 'local installer state'
    assert (live / 'custom.md').read_text() == 'two'
    (live / 'SKILL.md').write_text(example + '\nmodified')
    with pytest.raises(ExtensionError):
        registry.capture()


def test_incoming_bundled_override_replaces_only_exact_paths_and_keeps_local_provenance(tmp_path):
    baseline = tmp_path / 'bundle'
    (baseline / 'guide').mkdir(parents=True)
    (baseline / 'other').mkdir()
    bundled = {'guide/SKILL.md': 'original guide', 'guide/reference.txt': 'bundled sibling',
               'other/SKILL.md': 'other bundled skill'}
    for path, text in bundled.items():
        (baseline / path).write_text(text)
    source, receiver = tmp_path / 'source', tmp_path / 'receiver'
    for live in (source, receiver):
        for path, text in bundled.items():
            (live / path).parent.mkdir(parents=True, exist_ok=True)
            (live / path).write_text(text)
        (live / '.bundled_manifest').write_text('local provenance ' + live.name)
    (source / 'guide/SKILL.md').write_text('account override')
    (source / 'guide/SKILL.md').chmod(0o640)
    store = BlockStore(tmp_path / 'blocks', os.urandom(32), 'account', 'extensions')
    a = ExtensionRegistry({'skills': source}, store, tmp_path / 'registry-a', 'a', 'account',
                          baseline_roots={'skills': baseline})
    b = ExtensionRegistry({'skills': receiver}, store, tmp_path / 'registry-b', 'b', 'account',
                          baseline_roots={'skills': baseline})
    descriptor = a.capture()
    assert [f['path'] for f in descriptor['files']] == ['skills/guide/SKILL.md']
    before = b.capture()
    assert before['files'] == []
    b.stage(descriptor)
    b.scan(descriptor['revision'], lambda *_: {'status': 'passed'})
    b.activate(descriptor['revision'], expected_local_revision=before['revision'])
    assert (receiver / 'guide/SKILL.md').read_text() == 'account override'
    assert (receiver / 'guide/SKILL.md').stat().st_mode & 0o777 == 0o640
    for path in ('guide/reference.txt', 'other/SKILL.md'):
        assert (receiver / path).read_text() == bundled[path]
    assert (receiver / '.bundled_manifest').read_text() == 'local provenance receiver'
    assert b.capture() == descriptor
    assert b.active_revision() == descriptor['revision']
