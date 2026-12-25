import json
from http.server import ThreadingHTTPServer
import threading

import pytest

from tests.agent.test_api_content_sidecar import _tc_resp, _text_resp
from tests.guardian_harness.test_agrippa_runtime import running_runtime
from tests.guardian_harness.test_conversation_process import LocalModel, NativePeer


def _workspace(peer, method, **params):
    peer.number += 1
    peer.ws.send(json.dumps({'jsonrpc': '2.0', 'id': peer.number, 'method': 'agrippa.workspace.' + method,
                             'params': {'conversation_id': 'author', **params}}))
    while True:
        frame = peer.receive()
        if frame.get('id') == peer.number and 'method' not in frame:
            assert 'result' in frame, frame
            return frame['result']


def test_native_browser_and_real_tool_edits_survive_restart(tmp_path, guardian_bundle):
    model = ThreadingHTTPServer(('127.0.0.1', 0), LocalModel)
    LocalModel.captured_requests, LocalModel.response_queue = [], []
    threading.Thread(target=model.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{model.server_address[1]}'
    config = {'model': {'provider': 'custom:synthetic', 'default': 'synthetic-model', 'context_length': 128000},
              'models_dev': {'url': url + '/catalog'}, 'approvals': {'mode': 'manual'},
              'security': {'tirith_path': str(tmp_path / 'offline-checker'), 'tirith_fail_open': False},
              'auxiliary': {'title_generation': {'enabled': False}},
              'custom_providers': [{'name': 'synthetic', 'base_url': url + '/v1',
                                    'api_key': 'synthetic-not-secret', 'api_mode': 'chat_completions',
                                    'context_length': 128000}]}
    root = tmp_path / 'project'
    root.mkdir()
    original = root / 'notes.txt'
    original.write_text('local draft')
    target = root / 'index.html'
    try:
        with running_runtime(tmp_path, bundle=guardian_bundle, config=config) as (_, token, port):
            peer = NativePeer(token, port)
            try:
                peer.call('open', conversation_id='author', cwd=str(root))
                assert _workspace(peer, 'read', path='notes.txt')['text'] == 'local draft'
                assert not [r for r in LocalModel.captured_requests if r.get('messages')]
                peer.turn('author', 'build', 'Create a page.', [
                    _tc_resp('write_file', json.dumps({'path': str(target), 'content': '<p>Sample</p>'})),
                    _text_resp('page complete')])
                assert target.read_text() == '<p>Sample</p>'
                result = _workspace(peer, 'changes', scope='turn', operation_id='build', path=target.name)
                assert result['files'][0]['restorable'] and '+<p>Sample</p>' in result['diff']
                assert not result['partial']
                assert _workspace(peer, 'outputs')['files'][0]['conversation_id'] == 'author'
                peer.turn('author', 'shell', 'Show the project name.', [
                    _tc_resp('terminal', json.dumps({'command': 'pwd'})), _text_resp('finished')])
                shell = _workspace(peer, 'changes', scope='turn', operation_id='shell')
                assert shell['partial'] and not shell['files']
            finally:
                peer.close()
        LocalModel.captured_requests = []
        with running_runtime(tmp_path, bundle=guardian_bundle, config=config) as (_, token, port):
            peer = NativePeer(token, port)
            try:
                peer.call('open', conversation_id='author', require_existing=True, cwd=str(root))
                preview = _workspace(peer, 'restore.preview', operation_id='build')
                assert preview['partial'] and preview['files'][0]['restorable']
                applied = _workspace(peer, 'restore.apply', preview_id=preview['preview_id'], paths=[target.name])
                assert applied['status'] == 'complete' and not target.exists()
            finally:
                peer.close()
        with running_runtime(tmp_path, bundle=guardian_bundle, config=config) as (_, token, port):
            peer = NativePeer(token, port)
            try:
                peer.call('open', conversation_id='author', require_existing=True)
                undo_id = _workspace(peer, 'history')['undo_id']
                assert undo_id == applied['undo_id']
                assert _workspace(peer, 'restore.undo', undo_id=undo_id)['status'] == 'complete'
                assert target.read_text() == '<p>Sample</p>' and original.read_text() == 'local draft'
                assert peer.call('operation', operation_id='build')['text'] == 'page complete'
                assert not [r for r in LocalModel.captured_requests if r.get('messages')]
            finally:
                peer.close()
    finally:
        model.shutdown()
        model.server_close()

def test_home_files_are_read_only_and_independent_of_the_project(tmp_path, guardian_bundle):
    with running_runtime(tmp_path, bundle=guardian_bundle) as (home, token, port):
        documents = home / 'Documents'
        documents.mkdir()
        (documents / 'notes.txt').write_text('home preview')
        (home / '.hidden').write_text('private')
        (documents / 'outside').symlink_to(tmp_path, target_is_directory=True)
        project = tmp_path / 'project'
        project.mkdir()
        (project / 'notes.txt').write_text('project preview')
        peer = NativePeer(token, port)
        try:
            home_entries = peer.rpc('agrippa.workspace.home.list', conversation_id='draft')['entries']
            assert 'Documents' in {entry['name'] for entry in home_entries}
            assert '.hidden' not in {entry['name'] for entry in home_entries}
            listing = peer.rpc('agrippa.workspace.home.list', conversation_id='draft', path='Documents')
            assert [entry['name'] for entry in listing['entries']] == ['notes.txt']
            preview = peer.rpc('agrippa.workspace.home.read', conversation_id='draft', path='Documents/notes.txt')
            assert preview['text'] == 'home preview'
            with pytest.raises(AssertionError, match='error'):
                peer.rpc('agrippa.workspace.home.read', conversation_id='draft', path='.hidden')
            with pytest.raises(AssertionError, match='error'):
                peer.rpc('agrippa.workspace.read', conversation_id='draft', path='Documents/notes.txt')
            peer.call('open', conversation_id='project', cwd=str(project))
            preview = peer.rpc('agrippa.workspace.read', conversation_id='project', path='notes.txt')
            assert preview['text'] == 'project preview'
        finally:
            peer.close()


def test_artifact_svg_and_binary_download_use_private_conversation_storage(tmp_path, guardian_bundle):
    import shutil
    from pathlib import Path

    with running_runtime(tmp_path, bundle=guardian_bundle) as (home, token, port):
        peer = NativePeer(token, port)
        try:
            peer.call('open', conversation_id='artifact-author')
            peer.call('open', conversation_id='other-chat')
            storage = home / '.agrippa' / 'inline-artifacts'
            assert not (home / 'sample.svg').exists()
            from hashlib import sha256
            author = next(storage.glob('*/' + sha256(b'artifact-author').hexdigest()))
            svg = b'<svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8"/></svg>'
            (author / 'sample.svg').write_bytes(svg)
            read = peer.rpc('agrippa.workspace.artifact.read', conversation_id='artifact-author', path='artifact:sample.svg')
            assert read['data_url'].startswith('data:image/svg+xml;base64,')
            (author / 'sample.bin').write_bytes(bytes(range(256)) * 4096)
            transfer = peer.rpc('agrippa.workspace.artifact.stage', conversation_id='artifact-author', path='artifact:sample.bin')
            staged = Path(transfer['staged_file'])
            try:
                assert staged.read_bytes() == (author / 'sample.bin').read_bytes()
                assert staged.parent.name.startswith('agrippa-file-')
            finally:
                shutil.rmtree(staged.parent)
            with pytest.raises(AssertionError, match='error'):
                peer.rpc('agrippa.workspace.artifact.read', conversation_id='other-chat', path='artifact:sample.svg')
            with pytest.raises(AssertionError, match='error'):
                peer.rpc('agrippa.workspace.artifact.read', conversation_id='artifact-author', path='artifact:../sample.svg')
        finally:
            peer.close()


def test_agent_writes_inline_example_in_private_default_working_directory(tmp_path, guardian_bundle):
    model = ThreadingHTTPServer(('127.0.0.1', 0), LocalModel)
    LocalModel.captured_requests, LocalModel.response_queue = [], []
    threading.Thread(target=model.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{model.server_address[1]}'
    config = {'model': {'provider': 'custom:synthetic', 'default': 'synthetic-model', 'context_length': 128000},
              'models_dev': {'url': url + '/catalog'}, 'approvals': {'mode': 'manual'},
              'auxiliary': {'title_generation': {'enabled': False}},
              'custom_providers': [{'name': 'synthetic', 'base_url': url + '/v1', 'api_key': 'synthetic-not-secret',
                                    'api_mode': 'chat_completions', 'context_length': 128000}]}
    try:
        with running_runtime(tmp_path, bundle=guardian_bundle, config=config) as (home, token, port):
            peer = NativePeer(token, port)
            try:
                peer.call('open', conversation_id='inline-demo')
                svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="8" height="8"/></svg>'
                peer.turn('inline-demo', 'create-image', 'Make an example diagram.', [
                    _tc_resp('write_file', json.dumps({'path':'generated.svg','content':svg})),
                    _text_resp('![Example](artifact:generated.svg)')])
                read = peer.rpc('agrippa.workspace.artifact.read', conversation_id='inline-demo', path='artifact:generated.svg')
                assert read['data_url'].startswith('data:image/svg+xml;base64,')
                assert not (home / 'generated.svg').exists()
                assert 'artifact:filename.svg' in json.dumps(LocalModel.captured_requests)
            finally:
                peer.close()
    finally:
        model.shutdown()
        model.server_close()
