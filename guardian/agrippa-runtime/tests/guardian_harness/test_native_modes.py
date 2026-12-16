"""Compile production native mode integration against isolated boundaries."""
from pathlib import Path
import shutil
import subprocess

import pytest


@pytest.mark.macos_only
def test_native_modes(tmp_path):
    compiler = shutil.which('swiftc')
    assert compiler, 'Native mode regressions require the macOS Swift compiler'
    native = Path(__file__).resolve().parents[3] / 'native' / 'macos'
    binary = tmp_path / 'guardian-mode-tests'
    result = subprocess.run([
        compiler, '-parse-as-library', '-D', 'GUARDIAN_MODE_TESTS',
        '-framework', 'AppKit', '-framework', 'Security',
        '-framework', 'WebKit', '-framework', 'UserNotifications',
        *[str(native / name) for name in (
            'PastedFiles.swift', 'ProjectTerminal.swift', 'ProjectBrowser.swift', 'GuardianApp.swift', 'AgrippaHarness.swift', 'AgrippaGateway.swift',
            'GuardianMode.swift', 'ConversationStore.swift', 'DesktopStore.swift', 'ManagedConversation.swift',
            'CredentialVault.swift', 'AgrippaConnection.swift', 'CompanionProtocol.swift', 'CompanionHost.swift', 'tests/GuardianModeTests.swift')],
        '-o', str(binary),
    ], capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr
    result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr
    assert 'Guardian native modes:' in result.stdout


@pytest.mark.macos_only
def test_native_vault_integration(tmp_path):
    compiler = shutil.which('swiftc')
    assert compiler, 'Native credential integration requires the macOS Swift compiler'
    native = Path(__file__).resolve().parents[3] / 'native' / 'macos'
    binary = tmp_path / 'guardian-vault-integration'
    result = subprocess.run([
        compiler, '-parse-as-library', '-D', 'GUARDIAN_MODE_TESTS',
        '-framework', 'AppKit', '-framework', 'Security',
        '-framework', 'WebKit', '-framework', 'UserNotifications',
        *[str(native / name) for name in (
            'PastedFiles.swift', 'ProjectTerminal.swift', 'ProjectBrowser.swift', 'GuardianApp.swift', 'AgrippaHarness.swift', 'AgrippaGateway.swift',
            'GuardianMode.swift', 'ConversationStore.swift', 'DesktopStore.swift', 'ManagedConversation.swift',
            'CredentialVault.swift', 'AgrippaConnection.swift', 'CompanionProtocol.swift', 'CompanionHost.swift',
            'tests/GuardianVaultIntegrationTests.swift')], '-o', str(binary),
    ], capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr
    result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr
    assert 'Guardian credential integration:' in result.stdout


@pytest.mark.macos_only
def test_native_credential_vault(tmp_path):
    compiler = shutil.which('swiftc')
    assert compiler, 'Native vault regressions require the macOS Swift compiler'
    native = Path(__file__).resolve().parents[3] / 'native' / 'macos'
    binary = tmp_path / 'guardian-vault-tests'
    result = subprocess.run([
        compiler, '-parse-as-library', '-framework', 'Security',
        str(native / 'CredentialVault.swift'),
        str(native / 'tests' / 'CredentialVaultTests.swift'), '-o', str(binary),
    ], capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr
    result = subprocess.run([str(binary)], capture_output=True, text=True, timeout=30)
    assert result.returncode == 0, result.stdout + result.stderr
