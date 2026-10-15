"""Guardian routing contract enforced inside the vendored harness.

Guardian's Swift UI writes the non-secret routing projection; this module is
the final guard at the runtime boundary. It prevents a superficially valid UI
state from launching a harness with Smart Approval silently detached from its
selected reviewer.
"""

from typing import Any


class GuardianRoutingError(RuntimeError):
    """The generated Guardian routing projection violates its runtime contract."""


def _mapping(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise GuardianRoutingError(f"Guardian routing requires {label} to be a mapping")
    return value


def _nonempty(mapping: dict[str, Any], field: str, label: str) -> None:
    if not isinstance(mapping.get(field), str) or not mapping[field].strip():
        raise GuardianRoutingError(f"Guardian routing requires {label}.{field}")


def validate_loaded_config(config: dict[str, Any]) -> None:
    """Reject only Guardian-owned invariants; leave generic harness settings alone."""
    model = _mapping(config.get("model"), "model")
    provider = str(model.get("provider") or "").strip()
    if provider and provider != "auto":
        _nonempty(model, "default", "model")

    approvals = _mapping(config.get("approvals", {}), "approvals")
    if str(approvals.get("mode") or "manual").strip().lower() != "smart":
        return

    auxiliary = _mapping(config.get("auxiliary"), "auxiliary")
    approval = _mapping(auxiliary.get("approval"), "auxiliary.approval")
    _nonempty(approval, "provider", "auxiliary.approval")
    _nonempty(approval, "model", "auxiliary.approval")
    if "default" in approval:
        raise GuardianRoutingError(
            "Guardian reviewer routes must use auxiliary.approval.model, not default"
        )

    fallback_chain = approval.get("fallback_chain", [])
    if not isinstance(fallback_chain, list):
        raise GuardianRoutingError("Guardian routing requires auxiliary.approval.fallback_chain to be a list")
    for index, route in enumerate(fallback_chain):
        route = _mapping(route, f"auxiliary.approval.fallback_chain[{index}]")
        _nonempty(route, "provider", f"auxiliary.approval.fallback_chain[{index}]")
        _nonempty(route, "model", f"auxiliary.approval.fallback_chain[{index}]")


def validate_runtime_config() -> None:
    """Load and validate the generated config using the harness's real parser."""
    from hermes_cli.config import load_config_readonly

    config = load_config_readonly()
    if not isinstance(config, dict):
        raise GuardianRoutingError("Guardian routing config did not load as a mapping")
    validate_loaded_config(config)
