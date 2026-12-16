"""Resolve AGRIPPA_HOME for standalone skill scripts.

Skill scripts may run outside the Agrippa process (e.g. system Python,
nix env, CI) where ``agrippa_constants`` is not importable.  This module
provides the same ``get_agrippa_home()`` and ``display_agrippa_home()``
contracts as ``agrippa_constants`` without requiring it on ``sys.path``.

When ``agrippa_constants`` IS available it is used directly so that any
future enhancements (profile resolution, Docker detection, etc.) are
picked up automatically.  The fallback path replicates the core logic
from ``agrippa_constants.py`` using only the stdlib.

All scripts under ``google-workspace/scripts/`` should import from here
instead of duplicating the ``AGRIPPA_HOME = Path(os.getenv(...))`` pattern.
"""

from __future__ import annotations

import os
from pathlib import Path

try:
    from agrippa_constants import display_agrippa_home as display_agrippa_home
    from agrippa_constants import get_agrippa_home as get_agrippa_home
except (ModuleNotFoundError, ImportError):

    def get_agrippa_home() -> Path:
        """Return the Agrippa home directory (default: ~/.agrippa).

        Mirrors ``agrippa_constants.get_agrippa_home()``."""
        val = os.environ.get("AGRIPPA_HOME", "").strip()
        return Path(val) if val else Path.home() / ".agrippa"

    def display_agrippa_home() -> str:
        """Return a user-friendly ``~/``-shortened display string.

        Mirrors ``agrippa_constants.display_agrippa_home()``."""
        home = get_agrippa_home()
        try:
            return "~/" + home.relative_to(Path.home()).as_posix()
        except ValueError:
            return str(home)
