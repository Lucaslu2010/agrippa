"""Resolve AGRIPPA_HOME for standalone skill scripts.

Skill scripts may run outside the Agrippa process (system Python, nix env,
CI) where ``agrippa_constants`` is not importable.  This module provides the
same ``get_agrippa_home()`` contract without requiring it on ``sys.path``.

When ``agrippa_constants`` IS available it is used directly so profile
resolution and any future enhancements are picked up automatically.
"""

from __future__ import annotations

import os
from pathlib import Path

try:
    from agrippa_constants import get_agrippa_home as get_agrippa_home
except (ModuleNotFoundError, ImportError):

    def get_agrippa_home() -> Path:
        """Return the Agrippa home directory (default: ``~/.agrippa``)."""
        val = os.environ.get("AGRIPPA_HOME", "").strip()
        return Path(val) if val else Path.home() / ".agrippa"
