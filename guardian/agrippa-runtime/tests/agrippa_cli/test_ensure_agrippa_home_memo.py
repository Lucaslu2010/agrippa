"""ensure_agrippa_home is memoized per home path (perf: it runs on every
load_config), but a deleted home must still be recreated on the next call."""

import shutil

from agrippa_cli import config as cfg


def test_repeat_calls_are_memoized_but_deleted_home_is_recreated(tmp_path, monkeypatch):
    home = tmp_path / ".agrippa"
    monkeypatch.setenv("AGRIPPA_HOME", str(home))

    cfg.ensure_agrippa_home()
    assert (home / "sessions").is_dir()

    # Memoized: a second call must not recreate a removed SUBDIR (the fast
    # path only re-checks the home root)…
    shutil.rmtree(home / "sessions")
    cfg.ensure_agrippa_home()
    assert not (home / "sessions").exists()

    # …but a vanished HOME re-runs the full walk and restores the skeleton.
    shutil.rmtree(home)
    cfg.ensure_agrippa_home()
    assert (home / "sessions").is_dir()


def test_distinct_home_paths_each_get_the_skeleton(tmp_path, monkeypatch):
    first = tmp_path / "a" / ".agrippa"
    second = tmp_path / "b" / ".agrippa"

    monkeypatch.setenv("AGRIPPA_HOME", str(first))
    cfg.ensure_agrippa_home()

    # Profile switch: AGRIPPA_HOME moves → the new path is ensured too.
    monkeypatch.setenv("AGRIPPA_HOME", str(second))
    cfg.ensure_agrippa_home()

    assert (first / "logs").is_dir()
    assert (second / "logs").is_dir()
