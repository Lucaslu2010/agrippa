"""Optional actual-release entrypoint for the isolated distributed acceptance test."""
from pathlib import Path

import pytest


def pytest_addoption(parser):
    parser.addoption('--guardian-app', default=None,
                     help='Built macOS Agrippa.app providing both runtime and device helper in recovery tests')


@pytest.fixture
def guardian_bundle(request):
    selected = request.config.getoption('--guardian-app')
    if selected is None:
        return None
    bundle = Path(selected).resolve() / 'Contents/Resources/AgrippaRuntime'
    if not (bundle / 'agrippa-harness').is_file() or not (bundle / 'python-runtime/bin/python3').is_file():
        pytest.fail('selected Agrippa.app lacks an embedded harness runtime')
    if not (bundle.parents[1] / 'MacOS/agrippa-device').is_file():
        pytest.fail('selected Agrippa.app lacks the companion helper')
    return bundle
