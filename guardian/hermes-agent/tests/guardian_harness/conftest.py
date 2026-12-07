"""Optional actual-release entrypoint for the isolated distributed acceptance test."""
from pathlib import Path

import pytest


def pytest_addoption(parser):
    parser.addoption('--guardian-app', default=None,
                     help='Built macOS Guardian.app whose embedded launcher runs both recovery devices')


@pytest.fixture
def guardian_bundle(request):
    selected = request.config.getoption('--guardian-app')
    if selected is None:
        return None
    bundle = Path(selected).resolve() / 'Contents/Resources/GuardianHarness'
    if not (bundle / 'guardian-harness').is_file() or not (bundle / 'python-runtime/bin/python3').is_file():
        pytest.fail('selected Guardian.app lacks an embedded harness runtime')
    return bundle
