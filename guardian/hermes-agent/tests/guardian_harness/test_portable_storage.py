"""Public storage contracts for a project copied between desktop installations."""
import pytest

from guardian_harness.blocks import atomic_private, private_dir, read_private
from guardian_harness.workspace import excluded, safe_relative


def test_private_round_trip_replaces_in_place_in_a_unicode_directory(tmp_path):
    root = private_dir(tmp_path / '工作 区')
    target = root / 'state.json'
    atomic_private(target, b'old')
    atomic_private(target, b'new\r\n\x1a\x00')
    assert read_private(target) == b'new\r\n\x1a\x00'
    assert list(root.iterdir()) == [target]


def test_portable_project_rejects_ambiguous_names_before_capture_or_restore():
    assert safe_relative('docs/会议 1.txt') == 'docs/会议 1.txt'
    for name in ('CON.txt', 'src/AUX', 'COM1.log', 'test?.py', 'folder/abc.', 'doc/<summary>'):
        with pytest.raises(ValueError):
            safe_relative(name)
    for name in ('.ENV.local', 'Credentials.JSON', '.Git', 'KEY.PEM'):
        assert excluded(name)
