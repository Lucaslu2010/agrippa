"""Real authenticated Agrippa host -> canonical Hatch -> core -> loopback model.

Synthetic homes and an instrumented no-external-network worker only. No real
account, credential, user profile, app installation or external model is used.
"""
import json
import sqlite3
import threading
from http.server import ThreadingHTTPServer

import pytest
from websockets.sync.client import connect

from tests.guardian_harness.test_agrippa_runtime import running_runtime
from tests.guardian_harness.test_distributed_process import LocalModel as BaseModel
from tests.agent.test_api_content_sidecar import _tc_resp, _text_resp


class LocalModel(BaseModel):
    hold = False
    started = threading.Event()
    release = threading.Event()

    def do_POST(self):
        if type(self).hold and self.path.endswith('/chat/completions'):
            type(self).started.set()
            assert type(self).release.wait(30), 'fixture response was never released'
        try:
            super().do_POST()
        except (BrokenPipeError, ConnectionResetError):
            pass  # expected after an intentionally killed client process

    def do_GET(self):
        # Provider lookup consults the existing configurable models.dev catalog
        # before the custom-provider pool. Keep that real path on loopback too.
        body = json.dumps({'fixture-registry': {'id': 'fixture-registry', 'name': 'Fixture', 'models': {}}}).encode()
        self.send_response(200 if self.path == '/catalog' else 404)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers(); self.wfile.write(body)


class NativePeer:
    def __init__(self, token, port):
        self.ws = connect(f'ws://127.0.0.1:{port}/api/ws?token={token}', proxy=None)
        self.number = 0
        self.events = []
        self.observed_events = []
        self.requests = []

    def receive(self):
        frame = json.loads(self.ws.recv(timeout=90))
        if frame.get('method') == 'event':
            self.events.append(frame['params'])
            self.observed_events.append(frame['params'])
        elif frame.get('method') and 'id' in frame:
            self.requests.append(frame)
            # Any permission prompt in this fixture is explicitly declined. The
            # test must not grant ambient authority just to make tools pass.
            self.ws.send(json.dumps({'jsonrpc': '2.0', 'id': frame['id'], 'result': {'choice': 'deny'}}))
        return frame

    def call(self, suffix, **params):
        return self.rpc('agrippa.conversation.' + suffix, **params)

    def rpc(self, method, **params):
        self.number += 1
        ident = self.number
        self.ws.send(json.dumps({'jsonrpc': '2.0', 'id': ident, 'method': method, 'params': params}))
        while True:
            frame = self.receive()
            if frame.get('id') == ident and 'method' not in frame:
                assert 'error' not in frame, frame
                return frame['result']

    def event(self, kind):
        while True:
            for i, event in enumerate(self.events):
                if event['type'] == kind:
                    del self.events[:i + 1]
                    return event
            self.receive()

    def turn(self, cid, oid, text, response, *, purpose='normal'):
        self.events.clear()
        self.observed_events.clear()
        LocalModel.response_queue = response
        admitted = self.call('submit', conversation_id=cid, operation_id=oid, text=text, purpose=purpose)
        assert admitted['status'] in ('running', 'complete'), admitted
        completion = self.event('message.complete')['payload']
        self.event('session.info')  # authoritative turn-finally bookend, not a sleep
        assert completion['status'] == 'complete', completion
        assert completion['agrippa']['operation_id'] == oid, completion
        return completion

    def close(self):
        self.ws.close()


def test_real_hatch_excludes_future_preserves_tools_summary_and_restart_receipt(tmp_path, guardian_bundle):
    LocalModel.captured_requests, LocalModel.response_queue = [], []
    model = ThreadingHTTPServer(('127.0.0.1', 0), LocalModel)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    config = {'model': {'provider': 'custom:synthetic', 'default': 'synthetic-model', 'context_length': 128000},
              'models_dev': {'url': f'http://127.0.0.1:{model.server_address[1]}/catalog'},
              'approvals': {'mode': 'manual'}, 'auxiliary': {'title_generation': {'enabled': False}},
              'custom_providers': [{'name': 'synthetic', 'base_url': f'http://127.0.0.1:{model.server_address[1]}/v1',
                                    'api_key': 'synthetic-not-secret', 'api_mode': 'chat_completions', 'context_length': 128000}]}
    workspace = tmp_path / 'workspace'; workspace.mkdir()
    sample = workspace / 'sample.txt'; sample.write_text('immutable completed tool result')
    try:
        with running_runtime(tmp_path, bundle=guardian_bundle, config=config) as (home, token, port):
            peer = NativePeer(token, port)
            try:
                opened = peer.call('open', conversation_id='parent', title='Synthetic parent', cwd=str(workspace),
                                   messages=[{'role': 'system', 'content': 'Legacy confirmed system context'}, {'role': 'assistant', 'content': ''}, {'role': 'user', 'content': 'legacy initial question'}, {'role': 'assistant', 'content': 'legacy initial response'}])
                first = peer.turn('parent', 'parent-first', 'Read my synthetic sample. ily <3 🔬',
                                  [_tc_resp('read_file', json.dumps({'path': str(sample)})), _text_resp('first complete ✅')])
                assert first['text'] == 'first complete ✅'  # semantic/model text is never stripped
                thinking = [e['payload']['text'] for e in peer.observed_events if e['type'] == 'thinking.delta']
                assert thinking and set(thinking) <= {'Thinking', ''}
                assert not any(e['type'] == 'reaction' for e in peer.observed_events)
                assert first['agrippa'].get('anchor_id'), first
                parent_anchor = first['agrippa']['anchor_id']
                first_calls = [req for req in LocalModel.captured_requests if req.get('messages')]
                from guardian_harness.persona import DEFAULT_IDENTITY, HELP_GUIDANCE
                original_prompt = first_calls[0]['messages'][0]
                assert original_prompt['content'].startswith(DEFAULT_IDENTITY)
                assert HELP_GUIDANCE in original_prompt['content']
                assert (home / 'SOUL.md').read_text() == DEFAULT_IDENTITY
                assert 'ily <3 🔬' in json.dumps(first_calls[0], ensure_ascii=False)
                assert any('immutable completed tool result' in str(m.get('content')) for req in first_calls for m in req['messages'] if m['role'] == 'tool')
                peer.turn('parent', 'parent-future', 'FUTURE PARENT CONTENT MUST NOT REACH CHILD', [_text_resp('future complete')])
                request = {'operation_id': 'fork-op', 'parent_conversation_id': 'parent', 'anchor_id': parent_anchor,
                           'child_conversation_id': 'child', 'title': 'Synthetic child'}
                forked = peer.call('hatch', **request)
                count = len(LocalModel.captured_requests)
                assert peer.call('hatch', **request) == forked
                assert len(LocalModel.captured_requests) == count  # no auto-submit, even on replay
                child = peer.call('open', conversation_id='child', require_existing=True,
                                  messages=[{'role': 'user', 'content': 'DISPLAY HISTORY MUST NOT BE USED'}])
                assert child['parent_conversation_id'] == 'parent'
                assert child['stored_session_id'] != opened['stored_session_id']
                LocalModel.captured_requests = []
                child_done = peer.turn('child', 'child-next', 'Continue only my inherited prefix.', [_text_resp('child complete')])
                assert child_done['agrippa'].get('anchor_id'), child_done
                requests = [req for req in LocalModel.captured_requests if req.get('messages')]
                assert len(requests) == 1, 'completed read_file must not run again'
                wire = json.dumps(requests[0])
                assert 'immutable completed tool result' in wire and 'first complete' in wire
                assert 'legacy initial question' in wire and 'legacy initial response' in wire
                assert 'Legacy confirmed system context' in wire
                assert 'FUTURE PARENT CONTENT' not in wire and 'DISPLAY HISTORY' not in wire
                assert requests[0]['messages'][0] == first_calls[0]['messages'][0]
                assert requests[0].get('tools') == first_calls[0].get('tools')
                summary = peer.turn('child', 'summary-op', 'Summarize this child for my parent.', [_text_resp('Explicit child summary')], purpose='summary')
                assert summary['agrippa']['purpose'] == 'summary'
                attached = peer.call('summary.attach', operation_id='attach-op', parent_conversation_id='parent',
                                     child_conversation_id='child', summary_operation_id='summary-op')
                assert attached['text'] == 'Explicit child summary'
                LocalModel.captured_requests = []
                peer.turn('parent', 'parent-summary-next', 'Use my confirmed summary now.', [_text_resp('summary received')])
                next_request = next(req for req in LocalModel.captured_requests if req.get('messages'))
                assert 'Explicit child summary' in next_request['messages'][-1]['content']
                assert next_request['messages'][-1]['content'].endswith('Use my confirmed summary now.')
                with sqlite3.connect(home / 'state.db') as db:
                    assert db.execute("SELECT count(*) FROM agrippa_conversations WHERE parent_id='parent'").fetchone()[0] == 1
            finally:
                peer.close()
        # A new production process and a new token, same private data: replay the
        # exact receipt and resume canonical state, with no model call on open.
        # Changing a product default/user persona affects new conversations, not
        # the saved parent/child prompt. This is a synthetic private home only.
        custom_soul = 'User-owned test persona: concise French responses.'
        (home / 'SOUL.md').write_text(custom_soul)
        LocalModel.captured_requests = []
        with running_runtime(tmp_path, bundle=guardian_bundle, config=config) as (_, token, port):
            peer = NativePeer(token, port)
            try:
                assert peer.call('operation', operation_id='fork-op')['status'] == 'complete'
                assert peer.call('hatch', **request) == forked
                reopened = peer.call('open', conversation_id='child', require_existing=True)
                assert reopened['stored_session_id'] == child['stored_session_id']
                assert not [req for req in LocalModel.captured_requests if req.get('messages')]
                peer.turn('child', 'child-after-restart', 'Continue after restart.', [_text_resp('restarted complete')])
                request_after = next(req for req in LocalModel.captured_requests if req.get('messages'))
                assert request_after['messages'][0] == original_prompt
                assert 'Explicit child summary' in json.dumps(request_after)
                assert 'FUTURE PARENT CONTENT' not in json.dumps(request_after)
                LocalModel.captured_requests = []
                peer.call('open', conversation_id='new-custom', cwd=str(workspace))
                peer.turn('new-custom', 'custom-first', 'A new ordinary conversation.', [_text_resp('custom response')])
                custom_request = next(req for req in LocalModel.captured_requests if req.get('messages'))
                assert custom_request['messages'][0]['content'].startswith(custom_soul)
                assert HELP_GUIDANCE in custom_request['messages'][0]['content']
                assert (home / 'SOUL.md').read_text() == custom_soul
            finally:
                peer.close()
    finally:
        model.shutdown(); model.server_close()


def test_cancel_and_hard_restart_reconcile_original_intent_without_reexecution(tmp_path, guardian_bundle):
    LocalModel.captured_requests, LocalModel.response_queue = [], []
    LocalModel.hold = False
    model = ThreadingHTTPServer(('127.0.0.1', 0), LocalModel)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    config = {'model': {'provider': 'custom:synthetic', 'default': 'synthetic-model', 'context_length': 128000},
              'models_dev': {'url': f'http://127.0.0.1:{model.server_address[1]}/catalog'},
              'approvals': {'mode': 'manual'}, 'auxiliary': {'title_generation': {'enabled': False}},
              'custom_providers': [{'name': 'synthetic', 'base_url': f'http://127.0.0.1:{model.server_address[1]}/v1',
                                    'api_key': 'synthetic-not-secret', 'api_mode': 'chat_completions', 'context_length': 128000}]}
    processes = []
    try:
        with running_runtime(tmp_path, bundle=guardian_bundle, config=config, process_observer=processes.append) as (_, token, port):
            peer = NativePeer(token, port)
            try:
                peer.call('open', conversation_id='cancel-parent', cwd=str(tmp_path), title='Cancellation fixture')
                LocalModel.hold = True; LocalModel.started.clear(); LocalModel.release.clear()
                LocalModel.response_queue = [_text_resp('response after cancel')]
                assert peer.call('submit', conversation_id='cancel-parent', operation_id='cancel-original', text='Synthetic cancellation turn')['status'] == 'running'
                assert LocalModel.started.wait(10)
                with pytest.raises(AssertionError, match='error'):
                    peer.call('cancel', conversation_id='different-conversation', operation_id='cancel-original')
                assert peer.call('cancel', conversation_id='cancel-parent', operation_id='cancel-original')['status'] == 'cancel_requested'
                LocalModel.release.set(); LocalModel.hold = False
                completion = peer.event('message.complete')['payload']
                peer.event('session.info')
                assert completion['status'] == 'interrupted', completion
                status = peer.call('operation', operation_id='cancel-original')
                assert status['status'] == 'failed' and not status.get('anchor_id')
                LocalModel.hold = True; LocalModel.started.clear(); LocalModel.release.clear()
                LocalModel.response_queue = [_text_resp('response lost on process death')]
                intent = {'conversation_id': 'cancel-parent', 'operation_id': 'crash-original', 'text': 'Crash while response is pending.'}
                assert peer.call('submit', **intent)['status'] == 'running'
                assert LocalModel.started.wait(10)
                processes[0].kill(); processes[0].wait(timeout=10)
                LocalModel.release.set(); LocalModel.hold = False
            finally:
                peer.close()
        before = len(LocalModel.captured_requests)
        with running_runtime(tmp_path, bundle=guardian_bundle, config=config) as (_, token, port):
            peer = NativePeer(token, port)
            try:
                assert peer.call('operation', operation_id='crash-original')['status'] == 'unknown'
                assert peer.call('submit', **intent)['status'] == 'unknown'
                with pytest.raises(AssertionError, match='error'):
                    peer.call('submit', **{**intent, 'operation_id': 'must-not-bypass-unknown'})
                assert len(LocalModel.captured_requests) == before
            finally:
                peer.close()
    finally:
        LocalModel.hold = False; LocalModel.release.set()
        model.shutdown(); model.server_close()

def test_single_model_effort_reaches_new_and_resumed_turns_without_changing_profile_defaults(tmp_path, guardian_bundle):
    LocalModel.captured_requests = []
    model = ThreadingHTTPServer(('127.0.0.1', 0), LocalModel)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{model.server_address[1]}'
    route = {'provider': 'custom', 'default': 'synthetic-model', 'base_url': url + '/v1',
             'agrippa_local': True, 'key_env': 'GUARDIAN_HARNESS_TEST_API_KEY'}
    config = {'model': route, 'agrippa_capabilities': {}, 'approvals': {'mode': 'manual'},
              'models_dev': {'url': url + '/catalog'},
              'agent': {'reasoning_effort': 'medium'}, 'auxiliary': {'title_generation': {'enabled': False}}}
    try:
        for index, (profile, level) in enumerate([('a', 'high'), ('b', 'low'), ('a', 'none'), ('a', None)]):
            root = tmp_path / profile
            root.mkdir(exist_ok=True)
            config['model'] = {**route, **({'agrippa_reasoning_effort': level} if level else {})}
            with running_runtime(root, config=config, bundle=guardian_bundle) as (_, token, port):
                peer = NativePeer(token, port)
                try:
                    peer.call('open', conversation_id='one', title='Effort', cwd=str(root), require_existing=index >= 2)
                    peer.turn('one', 'turn-' + str(index), f'Question {index}', [_text_resp('Answer')])
                finally:
                    peer.close()
            requests = [r for r in LocalModel.captured_requests if r.get('messages')]
            assert len(requests) == index + 1
            assert requests[-1].get('reasoning_effort') == (level or 'medium')
            if index >= 2:
                assert 'Question 0' in str(requests[-1]['messages'])
                assert 'Question 1' not in str(requests[-1]['messages'])
    finally:
        model.shutdown()
        model.server_close()


@pytest.mark.parametrize('provider', ['named', 'desktop', 'keyless_local'])
def test_chat_is_a_single_tool_free_turn_through_the_selected_provider(tmp_path, provider, guardian_bundle):
    LocalModel.captured_requests = []
    LocalModel.response_queue = [_text_resp('Mobile answer')]
    model = ThreadingHTTPServer(('127.0.0.1', 0), LocalModel)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{model.server_address[1]}'
    config = {'model': {'provider': 'custom:synthetic', 'default': 'synthetic-chat'},
              'models_dev': {'url': url + '/catalog'}, 'approvals': {'mode': 'manual'},
              'custom_providers': [{'name': 'synthetic', 'base_url': url + '/v1',
                                    'api_key': 'synthetic-not-secret', 'api_mode': 'chat_completions'}]}
    if provider != 'named':
        config.pop('custom_providers')
        config['model'] = {'provider': 'custom', 'default': 'synthetic-chat', 'base_url': url + '/v1',
                           'key_env': 'GUARDIAN_HARNESS_TEST_API_KEY'}
        if provider == 'keyless_local':
            config['model']['agrippa_local'] = True
        else:
            config['model']['agrippa_reasoning_effort'] = 'high'
    try:
        with running_runtime(tmp_path, bundle=guardian_bundle, config=config, provider_fixture=provider == 'desktop') as (_, token, port):
            peer = NativePeer(token, port)
            try:
                history = [{'role': 'user', 'content': 'Mobile text'},
                           {'role': 'assistant', 'content': 'Previous answer'},
                           {'role': 'user', 'content': '/help is a literal message.'}]
                assert peer.call('chat', messages=history) == {'text': 'Mobile answer'}
                calls = [r for r in LocalModel.captured_requests if r.get('messages')]
                assert len(calls) == 1
                assert calls[0]['model'] == config['model']['default']
                assert calls[0].get('reasoning_effort') == ('high' if provider == 'desktop' else None)
                assert calls[0]['messages'][1:] == history
                assert not calls[0].get('tools') and not peer.requests
                assert 'Agrippa' in calls[0]['messages'][0]['content']
                with pytest.raises(AssertionError, match='error'):
                    peer.call('chat', messages=[{'role': 'system', 'content': 'unsupported'}])
                assert len([r for r in LocalModel.captured_requests if r.get('messages')]) == 1
            finally:
                peer.close()
    finally:
        model.shutdown()
        model.server_close()


def test_turn_correction_and_revision_from_first_and_later_messages(tmp_path, guardian_bundle):
    LocalModel.captured_requests, LocalModel.response_queue = [], []
    model = ThreadingHTTPServer(('127.0.0.1', 0), LocalModel)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{model.server_address[1]}'
    config = {'model': {'provider': 'custom:synthetic', 'default': 'synthetic-model', 'context_length': 128000},
              'models_dev': {'url': base + '/catalog'}, 'approvals': {'mode': 'manual'},
              'auxiliary': {'title_generation': {'enabled': False}},
              'custom_providers': [{'name': 'synthetic', 'base_url': base + '/v1',
                                    'api_key': 'synthetic-not-secret', 'api_mode': 'chat_completions', 'context_length': 128000}]}
    workspace = tmp_path / 'revisions'
    workspace.mkdir()
    sample = workspace / 'note.txt'
    sample.write_text('retained tool result')
    try:
        with running_runtime(tmp_path, bundle=guardian_bundle, config=config) as (_, token, port):
            peer = NativePeer(token, port)
            try:
                peer.call('open', conversation_id='parent', cwd=str(workspace))
                LocalModel.hold = True
                LocalModel.started.clear()
                LocalModel.release.clear()
                LocalModel.response_queue = [_tc_resp('read_file', json.dumps({'path': str(sample)})), _text_resp('old answer')]
                turn = peer.call('submit', conversation_id='parent', operation_id='turn1',
                                 message_id='user1', text='old first question')
                assert turn['can_steer'] and turn['can_revise']
                assert LocalModel.started.wait(10)
                correction = dict(conversation_id='parent', operation_id='turn1',
                                  item_id='direction', text='only inspect the footer')
                pending = peer.call('steer', **correction)
                assert pending['steers'] == [{'item_id': 'direction', 'status': 'pending'}]
                assert peer.call('steer', **correction) == pending
                LocalModel.hold = False
                LocalModel.release.set()
                assert peer.event('agrippa.steer')['payload']['steers'][0]['status'] == 'accepted'
                completion = peer.event('message.complete')['payload']['agrippa']
                peer.event('session.info')
                assert completion['steers'][0]['status'] == 'accepted'
                assert json.dumps(LocalModel.captured_requests[-1]).count('only inspect the footer') == 1
                assert peer.call('steer', **{**correction, 'item_id': 'late'})['steers'][-1]['status'] == 'missed'

                LocalModel.response_queue = [_text_resp('old second answer')]
                second = peer.call('submit', conversation_id='parent', operation_id='turn2',
                                   message_id='user2', text='old second question')
                assert second['can_revise']
                peer.event('message.complete')
                peer.event('session.info')
                for number in [1, 2]:
                    revision = dict(operation_id='change' + str(number), parent_conversation_id='parent',
                                    child_conversation_id='branch' + str(number), mode='edit',
                                    source_operation_id='turn' + str(number), source_message_id='user' + str(number),
                                    title='Revised')
                    assert peer.call('revise', **revision)['status'] == 'complete'
            finally:
                peer.close()
        LocalModel.captured_requests = []
        with running_runtime(tmp_path, bundle=guardian_bundle, config=config) as (_, token, port):
            peer = NativePeer(token, port)
            try:
                assert peer.call('revise', **revision)['status'] == 'complete'
                assert peer.call('operation', operation_id='turn1')['steers'][0]['status'] == 'accepted'
                for number in [1, 2]:
                    cid = 'branch' + str(number)
                    peer.call('open', conversation_id=cid, require_existing=True)
                    assert not LocalModel.captured_requests
                    peer.turn(cid, 'revised-' + str(number), 'corrected question', [_text_resp('new answer')])
                    assert len(LocalModel.captured_requests) == 1
                    wire = json.dumps(LocalModel.captured_requests.pop())
                    assert 'corrected question' in wire and 'old second' not in wire
                    for retained in ('old first question', 'old answer', 'retained tool result', 'only inspect the footer'):
                        assert wire.count(retained) == number - 1
            finally:
                peer.close()
    finally:
        LocalModel.hold = False
        LocalModel.release.set()
        model.shutdown()
        model.server_close()


def test_managed_delegation_and_model_changes_share_the_original_turn(tmp_path, guardian_bundle):
    LocalModel.captured_requests, LocalModel.response_queue = [], []
    model = ThreadingHTTPServer(('127.0.0.1', 0), LocalModel)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    base = f'http://127.0.0.1:{model.server_address[1]}'
    config = {
        'model': {'provider': 'custom:synthetic', 'default': 'synthetic-model', 'context_length': 128000},
        'models_dev': {'url': base + '/catalog'},
        'approvals': {'mode': 'manual'},
        'auxiliary': {'title_generation': {'enabled': False}},
        'custom_providers': [{'name': 'synthetic', 'base_url': base + '/v1', 'api_key': 'synthetic-not-secret',
                              'api_mode': 'chat_completions', 'context_length': 128000}],
    }
    route = {'provider': 'custom', 'model': 'new-synthetic-model', 'base_url': base + '/v1',
             'api_key': 'second-fixture-key', 'effort': 'high'}
    try:
        with running_runtime(tmp_path, bundle=guardian_bundle, config=config) as (home, token, port):
            peer = NativePeer(token, port)
            try:
                peer.call('open', conversation_id='delegation-chat')
                LocalModel.hold = True
                LocalModel.started.clear()
                LocalModel.release.clear()
                LocalModel.response_queue = [
                    _tc_resp('delegate_task', json.dumps({'goal': 'Return a fixture result', 'context': 'Use no tools.'})),
                    _text_resp('Child finished'), _text_resp('Parent used the child result'),
                ]
                intent = {'conversation_id': 'delegation-chat', 'operation_id': 'delegation-op',
                          'message_id':'original-message', 'text': 'Delegate one task and report the result.'}
                receipt = peer.call('submit', **intent)
                assert receipt['status'] == 'running' and receipt['can_revise']
                assert LocalModel.started.wait(10)
                rewind = peer.call('revise', parent_conversation_id='delegation-chat', child_conversation_id='rewound',
                                   source_operation_id='delegation-op', source_message_id='original-message',
                                   mode='rewind', title='Rewind while parent is active', operation_id='rewind-op')
                assert rewind['status'] == 'complete'
                assert peer.call('operation',operation_id='delegation-op')['status'] == 'running'
                assert peer.call('route', conversation_id='delegation-chat', route={**route,'revision':2})['accepted']
                assert peer.call('route', conversation_id='delegation-chat', route={**route,'revision':1,'effort':'low'})['accepted']
                LocalModel.hold = False
                LocalModel.release.set()
                done = peer.event('message.complete')['payload']
                peer.event('session.info')
                assert done['status'] == 'complete'
                assert done['agrippa']['operation_id'] == 'delegation-op'
                assert done['text'] == 'Parent used the child result'
                requests = [r for r in LocalModel.captured_requests if r.get('messages')]
                assert requests[0]['model'] == 'synthetic-model'
                assert requests[-1]['model'] == route['model']
                assert requests[-1]['reasoning_effort'] == 'high'
                assert any('Child finished' in str(m.get('content')) for m in requests[-1]['messages'] if m['role'] == 'tool')
                children = peer.rpc('agrippa.workspace.subagents', conversation_id='delegation-chat')['subagents']
                assert len(children) == 1
                transcript = peer.rpc('agrippa.workspace.subagents', conversation_id='delegation-chat',
                                      subagent_id=children[0]['id'])
                assert [m['text'] for m in transcript['messages'] if m['role'] == 'assistant'] == ['Child finished']
                peer.call('open', conversation_id='other-chat')
                assert peer.rpc('agrippa.workspace.subagents', conversation_id='other-chat')['subagents'] == []
                LocalModel.response_queue = [_text_resp('Follow-up complete')]
                followup = {**intent, 'operation_id': 'followup', 'text': 'Follow up.',
                            'desktop_route': {**route, 'revision':3, 'effort': 'low'}}
                assert peer.call('submit', **followup)['status'] in ('running','complete')
                assert peer.event('message.complete')['payload']['agrippa']['operation_id'] == 'followup'
                assert LocalModel.captured_requests[-1]['reasoning_effort'] == 'low'
                with sqlite3.connect(home / 'state.db') as db:
                    assert all('second-fixture-key' not in row[0] for row in db.execute('SELECT intent FROM agrippa_operations'))
            finally:
                peer.close()
    finally:
        LocalModel.hold = False
        LocalModel.release.set()
        model.shutdown()
        model.server_close()
