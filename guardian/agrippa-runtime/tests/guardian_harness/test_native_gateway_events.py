"""Exercise the real Python event emitter and macOS Swift consumer together."""
import json
from pathlib import Path
import shutil
import subprocess

import pytest


def emitted_update():
    from tui_gateway import guardian_transport, transport

    frames = []
    class Peer:
        def write(self, frame):
            frames.append(frame)
            return True
        def close(self):
            pass

    payload = {
        'status': 'connected',
        'sessions': [{'logical_session_id': 'synthetic-session', 'revision': 'a' * 64}],
        'issues': [{'ticket_id': 'b' * 64, 'summary': 'synthetic dependency issue'}],
        'extensions': {'status': 'incomplete', 'revision': None, 'pending_revision': 'c' * 64},
    }
    token = transport.bind_transport(Peer())
    try:
        guardian_transport.update(payload)
    finally:
        transport.reset_transport(token)
    assert len(frames) == 1
    return frames[0], payload


def test_guardian_update_uses_declared_event_envelope():
    frame, payload = emitted_update()
    assert frame['method'] == 'event'
    assert frame['params']['type'] == 'guardian.update'
    assert frame['params']['session_id'] == ''
    assert frame['params']['payload'] == payload


@pytest.mark.macos_only
def test_actual_python_update_reaches_native_callback_without_polling(tmp_path):
    compiler = shutil.which('swiftc')
    assert compiler, 'macOS native event regression requires swiftc'
    frame, _ = emitted_update()
    root = Path(__file__).resolve().parents[3]
    native = root / 'native' / 'macos'
    binary = tmp_path / 'gateway-event-tests'
    # Compile production code, not a copied parser or source-text assertion.
    result = subprocess.run([
        compiler, '-parse-as-library', '-D', 'GUARDIAN_MODE_TESTS',
        '-framework', 'AppKit', '-framework', 'Security',
        '-framework', 'WebKit', '-framework', 'UserNotifications',
        *[str(native / name) for name in (
            'ProjectTerminal.swift', 'ProjectBrowser.swift', 'GuardianApp.swift', 'PastedFiles.swift', 'AgrippaHarness.swift', 'AgrippaGateway.swift',
            'GuardianMode.swift', 'ConversationStore.swift', 'DesktopStore.swift', 'ManagedConversation.swift',
            'CredentialVault.swift', 'AgrippaConnection.swift', 'CompanionProtocol.swift', 'CompanionHost.swift', 'tests/AgrippaGatewayEventTests.swift')],
        '-o', str(binary),
    ], capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr
    result = subprocess.run([str(binary)], input=json.dumps(frame),
                            capture_output=True, text=True, timeout=20)
    assert result.returncode == 0, result.stdout + result.stderr
    assert 'Guardian event dispatcher:' in result.stdout
