"""Regression tests for symlink-safe Docker stage2 ownership repair."""
from __future__ import annotations

import re
import shutil
import subprocess
from pathlib import Path

import pytest

REPO_ROOT = Path(__file__).resolve().parents[2]
STAGE2_HOOK = REPO_ROOT / "docker" / "stage2-hook.sh"


@pytest.fixture(scope="module")
def stage2_text() -> str:
    if not STAGE2_HOOK.exists():
        pytest.skip("docker/stage2-hook.sh not present in this checkout")
    return STAGE2_HOOK.read_text()


def _chown_agrippa_tree_function(text: str) -> str:
    start = text.index("path_has_symlink_component() {")
    end = text.index("\n\nneeds_chown=false", start)
    return text[start:end]


def _run_helper(
    text: str,
    target: Path,
    log_path: Path,
    *,
    agrippa_home: Path | None = None,
) -> subprocess.CompletedProcess[str]:
    shell = shutil.which("sh")
    if shell is None:
        pytest.skip("sh not available")
    agrippa_home = target if agrippa_home is None else agrippa_home
    script = (
        "set -eu\n"
        f'AGRIPPA_HOME="{agrippa_home}"\n'
        f"{_chown_agrippa_tree_function(text)}\n"
        f'chown() {{ printf "%s\\n" "$*" >> "{log_path}"; }}\n'
        f'chown_agrippa_tree "{target}"\n'
    )
    return subprocess.run([shell, "-c", script], capture_output=True, text=True)


def test_chown_helper_repairs_real_directories(stage2_text: str, tmp_path: Path) -> None:
    target = tmp_path / "home"
    target.mkdir()
    log_path = tmp_path / "chown.log"

    proc = _run_helper(stage2_text, target, log_path)

    assert proc.returncode == 0, proc.stderr
    assert log_path.read_text().splitlines() == [
        f"-R agrippa:agrippa {target}",
    ]


def test_chown_helper_refuses_symlinked_directories(stage2_text: str, tmp_path: Path) -> None:
    real_home = tmp_path / "real-home"
    real_home.mkdir()
    symlinked_home = tmp_path / "agrippa-home"
    try:
        symlinked_home.symlink_to(real_home, target_is_directory=True)
    except (NotImplementedError, OSError):
        pytest.skip("directory symlinks are not available on this platform")
    log_path = tmp_path / "chown.log"

    proc = _run_helper(stage2_text, symlinked_home, log_path)

    assert proc.returncode == 0, proc.stderr
    assert not log_path.exists()
    assert "refusing recursive chown through symlinked path" in proc.stdout


def test_chown_helper_refuses_target_under_symlinked_home(
    stage2_text: str,
    tmp_path: Path,
) -> None:
    real_home = tmp_path / "real-home"
    (real_home / "cron").mkdir(parents=True)
    linked_home = tmp_path / "linked-home"
    try:
        linked_home.symlink_to(real_home, target_is_directory=True)
    except (NotImplementedError, OSError):
        pytest.skip("directory symlinks are not available on this platform")
    log_path = tmp_path / "chown.log"

    proc = _run_helper(
        stage2_text,
        linked_home / "cron",
        log_path,
        agrippa_home=linked_home,
    )

    assert proc.returncode == 0, proc.stderr
    assert not log_path.exists(), "must not chown through a symlinked AGRIPPA_HOME"
    assert "refusing recursive chown through symlinked path" in proc.stdout


def test_stage2_uses_symlink_safe_helper_for_agrippa_home_trees(stage2_text: str) -> None:
    assert 'chown_agrippa_tree "$AGRIPPA_HOME/$sub"' in stage2_text
    assert 'chown_agrippa_tree "$AGRIPPA_HOME/profiles"' in stage2_text
    assert 'chown_agrippa_tree "$AGRIPPA_HOME/cron"' in stage2_text
    assert 'chown -R agrippa:agrippa "$AGRIPPA_HOME/$sub"' not in stage2_text
    assert 'chown -R agrippa:agrippa "$AGRIPPA_HOME/profiles"' not in stage2_text
    assert 'chown -R agrippa:agrippa "$AGRIPPA_HOME/cron"' not in stage2_text


def test_stage2_skips_top_level_chown_for_symlinked_agrippa_home(
    stage2_text: str,
) -> None:
    assert 'refuse_symlinked_path "chown" "$AGRIPPA_HOME"' in stage2_text


def test_stage2_skips_recursive_repairs_when_tree_is_already_owned(
    stage2_text: str,
) -> None:
    assert "tree_has_non_agrippa_owner() {" in stage2_text
    assert 'if [ -e "$AGRIPPA_HOME/$sub" ] && tree_has_non_agrippa_owner "$AGRIPPA_HOME/$sub"; then' in stage2_text
    assert 'if [ -d "$AGRIPPA_HOME/profiles" ] && tree_has_non_agrippa_owner "$AGRIPPA_HOME/profiles"; then' in stage2_text
    # Sibling every-boot chown blocks carry the same warm-boot gate.
    assert 'if [ -d "$AGRIPPA_HOME/cron" ] && tree_has_non_agrippa_owner "$AGRIPPA_HOME/cron"; then' in stage2_text
    assert 'if [ -d "$AGRIPPA_HOME/platforms/pairing" ] && tree_has_non_agrippa_owner "$AGRIPPA_HOME/platforms/pairing"; then' in stage2_text
    assert 'if [ -d "$AGRIPPA_HOME/pairing" ] && tree_has_non_agrippa_owner "$AGRIPPA_HOME/pairing"; then' in stage2_text
