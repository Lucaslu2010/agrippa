"""Agrippa's product identity, separate from the retained execution engine.

Only known auto-seeded upstream defaults are replaceable. Custom SOUL text is
user-owned; changing product defaults must never rewrite it or a frozen prompt.
"""
from __future__ import annotations

_STYLE = (
    "Be direct. Match the length of your reply "
    "to the weight of the ask. A short question gets a short answer; completed work gets a clear "
    "report of what changed, what was verified, and what remains. Avoid filler, repeating the request, "
    "and narrating tool calls the user can already see. State uncertainty plainly and distinguish "
    "observed results from assumptions. Give depth when requested or when the task requires it. "
    "Use plain, task-focused language: no decorative emoji, emoticons, mascots, role-play, or whimsical "
    "status phrases unless the user asks for them. Preserve meaningful symbols, quoted text, code, "
    "and requested creative content."
)

DEFAULT_IDENTITY = "You are Agrippa, a personal assistant for work across devices. " + _STYLE
# Migrate only our exact previous seed, never a user-edited variant.
_PREVIOUS_SEED = "You are Agrippa, the assistant running in Guardian. " + _STYLE.replace(
    "Be direct. Match", "Be direct: match", 1
)

HELP_GUIDANCE = (
    "The product and assistant are both called Agrippa. Agrippa manages accounts, encrypted "
    "credentials, model routing, approvals, workspaces and conversations. Use only available "
    "tool schemas and product configuration when explaining a workflow. Users register on the "
    "Agrippa website and sign in from their devices. Phone, tablet, web and terminal chats on the same account "
    "are text-only. Do not substitute another app's instructions or invent commands. "
    "Keep the user's goal and later corrections together. Before repeating interrupted work, "
    "check the latest confirmed result. Distinguish a queued request from a finished task. "
    "Never claim an operation, approval, cancellation, synchronization, or deployment succeeded "
    "without its authoritative result."
)


def default_soul(existing: str | None) -> str | None:
    """Return the product seed only for missing/known unmodified upstream SOULs."""
    from agrippa_cli.default_soul import DEFAULT_SOUL_MD, _normalize_soul, is_legacy_template_soul
    if (existing is None
            or _normalize_soul(existing) in {_normalize_soul(DEFAULT_SOUL_MD), _normalize_soul(_PREVIOUS_SEED)}
            or is_legacy_template_soul(existing)):
        return DEFAULT_IDENTITY
    return None
