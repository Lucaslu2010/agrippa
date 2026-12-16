"""Tests for the strict gateway command-line matcher.

Regression guard for the Windows ``agrippa gateway restart`` silent-outage bug:
the previous loose substring match (``"... gateway" in cmdline``) false-matched
``gateway status``/``dashboard`` siblings and unrelated processes such as
``python -m tui_gateway``, which let ``restart()`` race a still-draining old
process and ``status``/``start`` report false positives.
"""

from __future__ import annotations

import pytest

from gateway.status import (
    looks_like_gateway_command_line as matches,
    looks_like_gateway_runtime_command_line as matches_runtime,
)


ACCEPT = [
    "pythonw.exe -m agrippa_cli.main gateway run",
    r"C:\Users\me\agrippa\venv\Scripts\pythonw.exe -m agrippa_cli.main gateway run",
    "python -m agrippa_cli.main --profile work gateway run",
    "python -m agrippa_cli.main gateway run --replace",
    "python -m agrippa_cli/main.py gateway run",
    "python gateway/run.py",
    "agrippa-gateway.exe",
    "agrippa gateway",          # bare `agrippa gateway` defaults to run
    "agrippa gateway run",
    # profile selector AFTER the `gateway` token (argv is profile-position
    # agnostic — _apply_profile_override strips --profile/-p anywhere)
    "agrippa gateway --profile work run",
    "python -m agrippa_cli.main gateway -p work run",
    "agrippa gateway --profile=work run",
    # a profile literally NAMED "gateway"
    "agrippa -p gateway gateway run",
    "python -m agrippa_cli.main --profile gateway gateway run",
    # quoted Windows paths with spaces (shlex-aware tokenization)
    r'"C:\Program Files\Agrippa\agrippa-gateway.exe"',
    r'"C:\Program Files\Agrippa\gateway\run.py" run',
    r'"C:\Program Files\Py\pythonw.exe" -m agrippa_cli.main gateway run',
]

REJECT = [
    "python -m tui_gateway",                              # unrelated module
    "python -m agrippa_cli.main gateway status",           # other subcommand
    "python -m agrippa_cli.main gateway restart",
    "python -m agrippa_cli.main gateway stop",
    "python -m agrippa_cli.main --profile x dashboard",    # non-gateway subcommand
    "some random python -m mygateway thing",
    "",
    None,
]


@pytest.mark.parametrize("cmd", ACCEPT)
def test_accepts_real_gateway_run(cmd):
    assert matches(cmd) is True


