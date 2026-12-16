"""``agrippa console`` subcommand parser."""

from __future__ import annotations

from typing import Callable


def build_console_parser(subparsers, *, cmd_console: Callable) -> None:
    """Attach the safe Agrippa Console REPL subcommand."""
    console_parser = subparsers.add_parser(
        "console", help="Open the safe Agrippa command console",
        description="Open a curated Agrippa command REPL. This is not a raw shell and "
            "does not expose the full Agrippa CLI.")
    console_parser.set_defaults(func=cmd_console)
