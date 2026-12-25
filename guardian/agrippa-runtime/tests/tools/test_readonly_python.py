import json
import subprocess
import sys
from types import SimpleNamespace

import pytest

from tools import approval, approval_context, readonly_python, terminal_tool


COMMAND = "python3 - <<'PY'\nprint('hello')\nPY"


@pytest.fixture
def workspace(tmp_path, monkeypatch):
    project = tmp_path / "project"
    project.mkdir()
    monkeypatch.setattr(readonly_python, "sys", SimpleNamespace(
        platform="darwin", executable=sys.executable, base_prefix=sys.base_prefix,
    ))
    return project


@pytest.mark.parametrize("command", [
    "python3 - <<PY\nprint('hello')\nPY",
    "python3 - <<'PY'\nprint('hello')\nPY\necho another command",
    'python3 -c "print(\'$HOME\')"',
    "cd ~/project && " + COMMAND,
])
def test_shell_expansion_or_extra_commands_require_the_normal_path(command, workspace):
    assert not readonly_python.is_readonly_python_candidate(command)
    assert readonly_python.readonly_python_command(command, str(workspace), str(workspace)) is None


@pytest.mark.parametrize("command", [COMMAND, 'python3 -c "print(\'hello\')"'])
def test_sandbox_plan_checks_the_workspace_and_platform_support(command, workspace, monkeypatch):
    monkeypatch.setattr(readonly_python, "_can_launch", lambda argv, cwd: True)
    plan = readonly_python.readonly_python_command(command, str(workspace), str(workspace))
    assert plan.cwd == workspace.resolve()
    assert plan.argv[0] == "/usr/bin/sandbox-exec"
    assert plan.argv[-1] == "print('hello')"
    assert readonly_python.readonly_python_command(command, str(workspace), str(workspace.parent)) is None
    assert readonly_python.readonly_python_command("cd .. && " + command, str(workspace), str(workspace)) is None
    monkeypatch.setattr(readonly_python, "_can_launch", lambda argv, cwd: False)
    assert readonly_python.readonly_python_command(command, str(workspace), str(workspace)) is None


def test_system_python_alias_uses_the_exact_confined_framework_binary(workspace, tmp_path, monkeypatch):
    versions = tmp_path / "Python.framework" / "Versions"
    framework = versions / "3.13"
    python = framework / "bin" / "python3.13"
    python.parent.mkdir(parents=True)
    python.touch()
    stdlib = framework / "lib" / "python3.13"
    stdlib.mkdir(parents=True)
    alias = tmp_path / "python3"
    alias.symlink_to(python)
    monkeypatch.setattr(readonly_python, "_FRAMEWORK_VERSIONS", versions.resolve())
    monkeypatch.setattr(readonly_python, "_system_owned", lambda path: True)
    monkeypatch.setattr(readonly_python, "_can_launch", lambda argv, cwd: True)

    command = f"cd '{workspace}' && '{alias}' -c \"print(\\\"hello\\\")\""
    plan = readonly_python.readonly_python_command(command, str(workspace), str(tmp_path))
    assert plan.cwd == workspace.resolve()
    assert plan.argv[0] == "/usr/bin/sandbox-exec"
    assert f"PYTHON={python.resolve()}" in plan.argv
    assert str(python.resolve()) in plan.argv
    assert f"PYTHON_ROOT={framework.resolve()}" in plan.argv
    assert plan.argv[-1] == 'print("hello")'

    monkeypatch.setattr(readonly_python, "_system_owned", lambda path: path != python.resolve())
    assert readonly_python.readonly_python_command(command, str(workspace), str(tmp_path)) is None
    alias.unlink()
    other = tmp_path / "custom" / "python3"
    other.parent.mkdir()
    other.touch()
    alias.symlink_to(other)
    assert readonly_python.readonly_python_command(command, str(workspace), str(tmp_path)) is None


@pytest.mark.parametrize("command", [COMMAND, 'python3 -c "print(\'hello\')"'])
def test_terminal_entry_point_uses_the_confined_argv_without_asking(command, workspace, monkeypatch):
    session = "readonly-python-test"
    monkeypatch.setattr(approval_context, "_get_approval_config", lambda: {"mode": "smart"})
    monkeypatch.setattr(approval_context, "get_current_session_key", lambda **kwargs: session)
    monkeypatch.setattr(approval, "get_current_session_key", lambda **kwargs: session)
    monkeypatch.setattr(approval, "_presence", lambda callback: (callback, False, True, False))
    monkeypatch.setattr(approval, "_tirith_scan", lambda command: {"action": "allow"})
    monkeypatch.setattr(readonly_python, "_can_launch", lambda argv, cwd: True)
    monkeypatch.setattr(approval, "_human_decision", lambda *args, **kwargs: pytest.fail("asked for approval"))
    spawned = []
    child = object()

    def spawn(plan):
        spawned.append(plan)
        return child

    def wait(proc, **kwargs):
        assert proc is child
        assert kwargs["bounded_capture"]
        return {"returncode": 0, "output": "hello\n"}

    monkeypatch.setattr(readonly_python.ReadonlyPython, "spawn", spawn)
    monkeypatch.setattr(terminal_tool, "_acquire_env", lambda *args: SimpleNamespace(_wait_for_process=wait))
    monkeypatch.setattr(terminal_tool, "_pre_exec_block", lambda *args, **kwargs: None)
    terminal_tool.register_task_env_overrides(session, {
        "cwd": str(workspace), "analysis_workspace": str(workspace),
    })
    try:
        result = json.loads(terminal_tool.terminal_tool(command, task_id=session))
    finally:
        terminal_tool.clear_task_env_overrides(session)
    assert result["output"] == "hello"
    assert "read-only project access" in result["approval"]
    assert [item.argv[0] for item in spawned] == ["/usr/bin/sandbox-exec"]


def test_confinement_does_not_override_configured_denies_or_scanner_findings(monkeypatch):
    monkeypatch.setattr(approval, "_presence", lambda callback: (callback, False, True, False))
    monkeypatch.setattr(approval_context, "_get_approval_config", lambda: {"mode": "smart", "deny": ["python3 *"]})
    assert approval.check_all_command_guards(COMMAND, "local", readonly_python=True)["user_deny"]

    monkeypatch.setattr(approval_context, "_get_approval_config", lambda: {"mode": "smart"})
    monkeypatch.setattr(approval, "_tirith_scan", lambda command: {"action": "warn", "summary": "review required"})
    monkeypatch.setattr(approval, "_human_decision", lambda *args, **kwargs: {"approved": False, "review": True})
    assert approval.check_all_command_guards(COMMAND, "local", readonly_python=True) == {
        "approved": False, "review": True,
    }


def test_real_seatbelt_denies_writes_outside_reads_and_network(tmp_path):
    project = tmp_path / "project"
    project.mkdir()
    (project / "input.txt").write_text("workspace data\n")
    outside = tmp_path / "outside.txt"
    outside.write_text("outside data\n")
    source = f"""import socket
print(open('input.txt').read().strip())
for path, mode in [('write.txt', 'w'), ({str(outside)!r}, 'r')]:
    try:
        with open(path, mode):
            print('unexpected access')
    except PermissionError:
        print('denied')
try:
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        print('unexpected network')
except PermissionError:
    print('denied')"""
    plan = readonly_python.readonly_python_command(
        f"python3 - <<'PY'\n{source}\nPY", str(project), str(project),
    )
    if plan is None:
        if sys.platform != "darwin" or subprocess.run(
            ["/usr/bin/sandbox-exec", "-p", "(version 1) (deny default) (allow process-exec) (allow file-read*)",
             "/usr/bin/true"], capture_output=True, timeout=3,
        ).returncode != 0:
            pytest.skip("The test environment does not allow launching macOS Seatbelt")
        pytest.fail("Seatbelt is available but the confined interpreter did not start")
    with plan.spawn() as proc:
        try:
            output, _ = proc.communicate(timeout=5)
        finally:
            if proc.poll() is None:
                proc.kill()
    assert proc.returncode == 0, output
    assert output.splitlines() == ["workspace data", "denied", "denied", "denied"]
    assert not (project / "write.txt").exists()
