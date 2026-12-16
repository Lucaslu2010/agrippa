"""APT-managed Agrippa installs must never fall through to the git updater."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import patch

import pytest

from agrippa_cli.main import cmd_update
from agrippa_cli.update_cmd import _cmd_update_check


def test_apt_stamp_is_detected_and_recommends_pkg_upgrade(tmp_path):
    from agrippa_cli.config import detect_install_method, recommended_update_command_for_method

    (tmp_path / ".install_method").write_text("apt\n", encoding="utf-8")
    assert detect_install_method(project_root=tmp_path) == "apt"
    assert recommended_update_command_for_method("apt") == "pkg upgrade agrippa-runtime"


@patch("agrippa_cli.config.is_managed", return_value=False)
@patch("agrippa_cli.config.detect_install_method", return_value="apt")
@patch("subprocess.run")
def test_cmd_update_apt_prints_pkg_guidance_without_git(
    mock_run, _mock_method, _mock_managed, capsys
):
    with pytest.raises(SystemExit) as excinfo:
        cmd_update(SimpleNamespace(check=False))

    # exit 2 = refused-by-contract (#91277 Phase 3), distinct from exit-1 errors
    assert excinfo.value.code == 2
    assert "pkg upgrade agrippa-runtime" in capsys.readouterr().out
    assert mock_run.call_args_list == []


@patch("agrippa_cli.config.detect_install_method", return_value="apt")
@patch("subprocess.run")
def test_cmd_update_check_apt_prints_pkg_guidance_without_git(
    mock_run, _mock_method, capsys
):
    with pytest.raises(SystemExit) as excinfo:
        _cmd_update_check()

    # exit 2 = refused-by-contract (#91277 Phase 3)
    assert excinfo.value.code == 2
    assert "pkg upgrade agrippa-runtime" in capsys.readouterr().out
    assert mock_run.call_args_list == []
