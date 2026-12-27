"""Regression coverage for Guardian-owned runtime-routing invariants."""

import pytest

from guardian_harness.routing import GuardianRoutingError, validate_loaded_config


def _smart_config() -> dict:
    return {
        "model": {"provider": "custom", "default": "worker-primary"},
        "fallback_providers": [
            {"provider": "custom", "model": "worker-fallback"},
        ],
        "approvals": {"mode": "smart"},
        "auxiliary": {
            "approval": {
                "provider": "custom",
                "model": "reviewer-primary",
                "fallback_chain": [
                    {"provider": "custom", "model": "reviewer-fallback"},
                ],
            },
        },
    }


def test_smart_approval_accepts_explicit_reviewer_hierarchy():
    validate_loaded_config(_smart_config())


def test_smart_approval_rejects_primary_default_field_for_reviewer():
    config = _smart_config()
    approval = config["auxiliary"]["approval"]
    approval["default"] = approval.pop("model")

    with pytest.raises(GuardianRoutingError, match=r"auxiliary\.approval\.model"):
        validate_loaded_config(config)


def test_smart_approval_rejects_incomplete_reviewer_fallback():
    config = _smart_config()
    config["auxiliary"]["approval"]["fallback_chain"] = [{"provider": "custom"}]

    with pytest.raises(GuardianRoutingError, match=r"fallback_chain\[0\]\.model"):
        validate_loaded_config(config)


def test_smart_approval_accepts_empty_desktop_route_without_enabling_manual():
    config = _smart_config()
    config['auxiliary']['approval'] = {'provider': 'auto', 'model': '', 'fallback_chain': []}
    validate_loaded_config(config)
    assert config['approvals']['mode'] == 'smart'
