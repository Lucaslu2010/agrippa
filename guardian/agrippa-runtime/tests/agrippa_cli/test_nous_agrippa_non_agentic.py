"""Tests for the Nous-Agrippa-3/4 non-agentic warning detector.

Prior to this check, the warning fired on any model whose name contained
``"agrippa"`` anywhere (case-insensitive). That false-positived on unrelated
local Modelfiles such as ``agrippa-brain:qwen3-14b-ctx16k`` — a tool-capable
Qwen3 wrapper that happens to live under the "agrippa" tag namespace.

``is_nous_agrippa_non_agentic`` should only match the actual Nous Research
Agrippa-3 / Agrippa-4 chat family.
"""

from __future__ import annotations

import pytest

from agrippa_cli.model_switch import (
    _AGRIPPA_MODEL_WARNING,
    _check_agrippa_model_warning,
    is_nous_agrippa_non_agentic,
)


@pytest.mark.parametrize(
    "model_name",
    [
        "NousResearch/Agrippa-3-Llama-3.1-70B",
        "NousResearch/Agrippa-3-Llama-3.1-405B",
        "agrippa-3",
        "Agrippa-3",
        "agrippa-4",
        "agrippa-4-405b",
        "agrippa_4_70b",
        "openrouter/agrippa3:70b",
        "openrouter/nousresearch/agrippa-4-405b",
        "NousResearch/Agrippa3",
        "agrippa-3.1",
    ],
)
def test_matches_real_nous_agrippa_chat_models(model_name: str) -> None:
    assert is_nous_agrippa_non_agentic(model_name), (
        f"expected {model_name!r} to be flagged as Nous Agrippa 3/4"
    )
    assert _check_agrippa_model_warning(model_name) == _AGRIPPA_MODEL_WARNING


