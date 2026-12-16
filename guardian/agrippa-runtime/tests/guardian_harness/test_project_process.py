import json
from http.server import ThreadingHTTPServer
import threading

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
