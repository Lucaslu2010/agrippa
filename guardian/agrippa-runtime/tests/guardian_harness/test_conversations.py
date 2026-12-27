"""Canonical fork/receipt invariants against real SQLite, not display snapshots."""
import copy
import json
import threading
from pathlib import Path
from types import SimpleNamespace

import pytest

from guardian_harness.conversations import Conversations
from guardian_harness.conversation_store import ConversationStore
from guardian_harness.session_adapter import export_session, import_session
from agrippa_state import SessionDB


@pytest.fixture
def context(tmp_path, monkeypatch):
    monkeypatch.setattr(Path, 'home', lambda: tmp_path)
    monkeypatch.setenv('AGRIPPA_HOME', str(tmp_path))
    db = SessionDB(db_path=tmp_path / 'state.db')
    db.create_session('parent-stored', source='guardian', model='synthetic', system_prompt='frozen system',
                      model_config={'provider': 'custom', 'model': 'synthetic', 'base_url': 'http://127.0.0.1:9/v1'})
    db.update_session_tool_names('parent-stored', ['read_file'])
    db.append_message('parent-stored', 'user', content='past', api_content='past + canonical sidecar')
    db.append_message('parent-stored', 'assistant', content='', tool_calls=[{'id': 'call-1', 'type': 'function', 'function': {'name': 'read_file', 'arguments': '{}'}}])
    db.append_message('parent-stored', 'tool', content='already completed tool result', tool_call_id='call-1')
    db.append_message('parent-stored', 'assistant', content='anchor answer')
    db.set_meta('goal:parent-stored', json.dumps({'goal': 'do not copy', 'status': 'paused'}))
    calls = []
    server = SimpleNamespace(_sessions={}, _open_requests=lambda sid: [], _session_processes=lambda session: [],
                             _current_model_runtime=lambda *_: ('custom', 'synthetic', 'http://127.0.0.1:9/v1', 'dummy'))
    coordinator = Conversations(server, db)
    coordinator.store.write(lambda c: c.execute('INSERT INTO agrippa_conversations VALUES (?,?,?,?,?,?)',
                            ('parent', 'parent-stored', None, coordinator.fingerprint, str(tmp_path), 'Parent')))
    state = export_session(db.db_path, 'parent-stored')
    coordinator.store.write(lambda c: coordinator.store.save_anchor(c, 'anchor', 'parent', coordinator.fingerprint, state, 'anchor answer'))
    def rpc(method, params):
        calls.append((method, copy.deepcopy(params)))
        return {'status': 'streaming'}
    coordinator.rpc = rpc
    yield coordinator, db, server, calls
    db.close()


def hatch_request(**changes):
    return {'operation_id': 'hatch-1', 'parent_conversation_id': 'parent', 'anchor_id': 'anchor',
            'child_conversation_id': 'child', 'title': 'Child', **changes}


def live(server, cid='child'):
    record = {'_agrippa_conversation': cid, 'history_lock': threading.Lock(), 'transport': None, 'running': False}
    server._sessions[cid + '-live'] = record
    return record


def test_fork_is_frozen_canonical_prefix_and_not_live_controls(context):
    co, db, server, calls = context
    db.append_message('parent-stored', 'user', content='FUTURE PARENT SECRET')
    db.append_message('parent-stored', 'assistant', content='future answer')
    result = co.hatch(hatch_request())
    assert result['status'] == 'complete' and result['conversation_id'] == 'child'
    child = co.row('child')
    snapshot = export_session(db.db_path, child['stored_id'])
    assert snapshot['controls'] == []
    messages = snapshot['segments'][-1]['messages']
    assert [m['content'] for m in messages] == ['past', '', 'already completed tool result', 'anchor answer']
    assert messages[0]['api_content'] == 'past + canonical sidecar'
    segment = snapshot['segments'][-1]['session']
    assert segment['system_prompt'] == 'frozen system'
    assert json.loads(segment['tool_names']) == ['read_file']
    assert json.loads(segment['model_config'])['_agrippa_fork']['parent_conversation_id'] == 'parent'
    assert segment['source'] == 'guardian_hatch'
    assert calls == []  # fork itself never starts a model or tool
    assert co.hatch(hatch_request()) == result
    with pytest.raises(ValueError, match='conflict'):
        co.hatch(hatch_request(title='different'))


def test_child_and_receipt_share_import_transaction(context, monkeypatch):
    co, db, _, _ = context
    before = db._execute_write(lambda c: c.execute('SELECT count(*) FROM sessions').fetchone()[0])
    original = co.store.reserve
    def fail(conn, *args, **kwargs):
        original(conn, *args, **kwargs)
        raise OSError('synthetic write failure')
    monkeypatch.setattr(co.store, 'reserve', fail)
    with pytest.raises(OSError):
        co.hatch(hatch_request())
    assert co.store.operation('hatch-1') is None and co.store.conversation('child') is None
    assert db._execute_write(lambda c: c.execute('SELECT count(*) FROM sessions').fetchone()[0]) == before


def test_hatch_reads_saved_anchor_while_parent_is_running_and_rejects_foreign_anchor(context):
    co, _, server, _ = context
    record = live(server, 'parent')
    record['running'] = True
    server._open_requests = lambda sid: ['question']
    server._session_processes = lambda session: [{'status': 'running'}]
    co.store.write(lambda c: co.store.reserve(c, 'unknown', 'submit', 'parent', {}, status='unknown'))
    assert co.hatch(hatch_request())['status'] == 'complete'
    assert record['running']
    co.store.write(lambda c: c.execute("UPDATE agrippa_anchors SET conversation_id='foreign'"))
    with pytest.raises(ValueError, match='another'):
        co.hatch({**hatch_request(), 'operation_id':'different', 'child_conversation_id':'other-child'})


def test_cancel_unconfirmed_turn_before_resuming_and_fences_late_submit(context):
    co, _, server, _ = context
    co.store.write(lambda c: co.store.reserve(c, 'unknown', 'submit', 'parent', {}, status='unknown'))
    record = live(server, 'parent')
    record['running'] = True
    with pytest.raises(ValueError, match='live work'):
        co.cancel({'operation_id':'unknown','conversation_id':'parent'})
    record['running'] = False
    assert co.cancel({'operation_id':'unknown','conversation_id':'parent'})['status'] == 'failed'
    assert co.cancel({'operation_id':'missing','conversation_id':'parent'})['status'] == 'failed'
    with pytest.raises(ValueError, match='conflicts'):
        co.submit({'operation_id':'missing','conversation_id':'parent','text':'late submission'})


def test_admission_precedes_core_call_replay_and_restart_never_resubmits(context):
    co, db, server, calls = context
    record = live(server, 'parent')
    p = {'operation_id': 'submit-1', 'conversation_id': 'parent', 'text': 'next', 'purpose': 'normal'}
    def inspect(method, params):
        assert co.store.operation('submit-1')['status'] == 'running'
        calls.append((method, params))
    co.rpc = inspect
    assert co.submit(p)['status'] == 'running'
    assert co.submit(p)['status'] == 'running' and len(calls) == 1
    with pytest.raises(ValueError, match='conflict'):
        co.submit({**p, 'text': 'different'})
    restarted = Conversations(server, db)
    assert restarted.operation({'operation_id': 'submit-1'})['status'] == 'unknown'
    assert restarted.submit(p)['status'] == 'unknown' and len(calls) == 1
    record.pop('_agrippa_operation', None)
    with pytest.raises(ValueError, match='unresolved'):
        restarted.submit({**p, 'operation_id': 'new-id'})


def test_cancel_targets_original_operation_and_waits_for_terminal(context):
    co, _, server, calls = context
    live(server, 'parent')
    p = {'operation_id': 'turn', 'conversation_id': 'parent', 'text': 'next'}
    co.submit(p)
    with pytest.raises(ValueError, match='belong'):
        co.cancel({'operation_id': 'turn', 'conversation_id': 'other'})
    assert co.cancel({'operation_id': 'turn', 'conversation_id': 'parent'})['status'] == 'cancel_requested'
    assert calls[-1] == ('session.interrupt', {'session_id': 'parent-live'})
    co.store.finish('turn', 'failed', error='interrupted, effects not undone')
    assert co.cancel({'operation_id': 'turn', 'conversation_id': 'parent'})['status'] == 'failed'


def test_summary_requires_completed_exact_child_and_is_delivered_once_on_next_parent_turn(context):
    co, _, server, calls = context
    co.hatch(hatch_request())
    co.store.write(lambda c: co.store.reserve(c, 'summary', 'submit', 'child', {}, purpose='summary'))
    attach = {'operation_id': 'attach', 'parent_conversation_id': 'parent', 'child_conversation_id': 'child', 'summary_operation_id': 'summary'}
    with pytest.raises(ValueError):
        co.summary_attach(attach)
    co.store.finish('summary', 'complete', text='Persisted summary, not client text')
    assert co.summary_attach(attach)['status'] == 'complete'
    assert co.summary_attach(attach)['text'] == 'Persisted summary, not client text'
    co.summary_attach({**attach, 'operation_id': 'duplicate-source'})
    assert len(co.store.rows('SELECT * FROM agrippa_summaries')) == 1
    record = live(server, 'parent')
    co.submit({'conversation_id': 'parent', 'operation_id': 'parent-next', 'text': 'my next user turn'})
    assert 'Persisted summary, not client text' in calls[-1][1]['text']
    assert calls[-1][1]['text'].endswith('my next user turn')
    co.store.finish('parent-next', 'complete'); record.pop('_agrippa_operation')
    co.submit({'conversation_id': 'parent', 'operation_id': 'parent-after', 'text': 'after'})
    assert calls[-1][1]['text'] == 'after'


def test_bulk_sharing_and_revocation_do_not_start_agents_for_closed_chats(context):
    co, _, server, calls = context
    shared = []

    def adopt(cid, stored, cwd, title, workspace, **kwargs):
        shared.append((cid, stored, kwargs['devices'], kwargs['runtime_session_id']))
        return {'status': 'ready'}

    def detach(cid, stored, runtime, **kwargs):
        shared.append((cid, stored, [], runtime))
        return {'status': 'local_only'}

    service = SimpleNamespace(adopt=adopt, detach=detach)
    for peers in (['desktop'], []):
        co.sync({'conversation_id': 'parent', 'devices': peers}, service)
        assert shared[-1] == ('parent', 'parent-stored', peers, '')
    assert not server._sessions and not calls


def test_sync_uncertain_enrollment_remains_fenced(context):
    co, _, server, _ = context
    live(server, 'parent')
    def unavailable(*args, **kwargs):
        raise OSError('synthetic helper ACK loss')
    with pytest.raises(OSError):
        co.sync({'conversation_id': 'parent'}, SimpleNamespace(adopt=unavailable))
    with pytest.raises(ValueError, match='synchronization'):
        co.submit({'conversation_id': 'parent', 'operation_id': 'blocked', 'text': 'must not run'})


def test_receipt_capacity_never_evicts_and_homes_are_isolated(context, tmp_path, monkeypatch):
    import guardian_harness.conversation_store as module
    co, _, _, _ = context
    monkeypatch.setattr(module, 'OP_LIMIT', 1)
    co.hatch(hatch_request())
    with pytest.raises(ValueError, match='capacity'):
        co.hatch(hatch_request(operation_id='other', child_conversation_id='other-child'))
    assert co.store.operation('hatch-1')['status'] == 'complete'
    other = SessionDB(db_path=tmp_path / 'other.db')
    try:
        assert ConversationStore(other).operation('hatch-1') is None
    finally:
        other.close()


def test_missing_canonical_binding_never_falls_back_to_display_seed(context):
    co, _, _, calls = context
    with pytest.raises(ValueError, match='missing'):
        co.open({'conversation_id': 'lost-child', 'require_existing': True,
                 'messages': [{'role': 'user', 'content': 'display only'}]})
    assert calls == []


@pytest.mark.parametrize('failure', ['build', 'cancel', 'admission', 'exception'])
def test_pre_run_failures_settle_original_receipt_outside_history_lock(context, monkeypatch, failure):
    from tui_gateway import server as core
    import guardian_harness.conversations as module
    co, _, facade, _ = context
    session = live(facade, 'parent')
    co.store.write(lambda c: c.execute('INSERT INTO agrippa_summaries VALUES (?,?,?,?,NULL)',
                                     ('confirmed-summary', 'parent', 'child', 'confirmed context')))
    co.submit({'operation_id': 'early', 'conversation_id': 'parent', 'text': 'not executed'})
    assert co.store.rows('SELECT consumed_by FROM agrippa_summaries')[0]['consumed_by'] == 'early'
    session['running'] = True
    session['agent'] = None
    session['_turn_cancel_requested'] = failure == 'cancel'
    monkeypatch.setattr(module, 'manager', lambda server: co)
    monkeypatch.setattr(core, '_wait_agent_for_prompt', lambda *args: {'error': {'message': 'synthetic build failure'}} if failure == 'build' else None)
    monkeypatch.setattr(core, '_clear_inflight_turn', lambda s: None)
    monkeypatch.setattr(core, '_session_info', lambda *args: {})
    events = []
    def emitted(*args, **kwargs):
        assert session['history_lock'].acquire(blocking=False), 'receipt settlement must not invert cancel locks'
        session['history_lock'].release()
        assert co.store.operation('early')['status'] == 'failed'
        events.append(args)
    monkeypatch.setattr(core, '_emit_terminal_turn_error', emitted)
    monkeypatch.setattr(core, '_emit', emitted)
    def no_run(*args, **kwargs):
        if failure == 'exception':
            raise RuntimeError('synthetic admission failure')
        assert failure == 'admission'
        return False
    monkeypatch.setattr(core, '_run_prompt_submit', no_run)
    if failure == 'exception':
        with pytest.raises(RuntimeError, match='synthetic admission'):
            core._run_after_agent_ready('rpc', 'parent-live', session, 'not executed', None, None)
    else:
        core._run_after_agent_ready('rpc', 'parent-live', session, 'not executed', None, None)
    assert co.operation({'operation_id': 'early'})['status'] == 'failed'
    assert '_agrippa_operation' not in session
    assert co.store.rows('SELECT consumed_by FROM agrippa_summaries')[0]['consumed_by'] is None
    assert not co.store.rows('SELECT * FROM agrippa_anchors WHERE anchor_id != ?', ('anchor',))
    assert bool(events) == (failure in ('build', 'cancel'))


def test_compressed_child_recovers_parent_from_lineage_and_rejects_conflicts(context):
    from guardian_harness.session_adapter import fork_origin
    co, db, facade, _ = context
    co.hatch(hatch_request())
    child = co.row('child')
    db.end_session(child['stored_id'], 'compression')
    db.create_session('rotated-tip', source='guardian_hatch', model='synthetic',
                      parent_session_id=child['stored_id'],
                      model_config={'provider': 'custom', 'model': 'synthetic', 'base_url': 'http://127.0.0.1:9/v1'})
    db.append_message('rotated-tip', 'assistant', content='compressed summary', _compressed_summary=True)
    state = export_session(db.db_path, 'rotated-tip')
    assert '_agrippa_fork' not in json.loads(state['segments'][-1]['session']['model_config'])
    assert fork_origin(state)['parent_conversation_id'] == 'parent'
    live(facade)
    service = SimpleNamespace(records={'child': {'stored_session_id': 'rotated-tip',
                              'runtime_session_id': 'child-live', 'cwd': child['cwd'], 'title': 'Child'}},
                              recovering=set(), failures={})
    assert co.adopt_recovered('child', service) == 'parent'
    assert co.row('child')['parent_id'] == 'parent'
    assert co.row('child')['stored_id'] == 'rotated-tip'
    conflicting = copy.deepcopy(state)
    config = json.loads(conflicting['segments'][-1]['session']['model_config'])
    config['_agrippa_fork'] = {**fork_origin(state), 'parent_conversation_id': 'other'}
    conflicting['segments'][-1]['session']['model_config'] = json.dumps(config)
    with pytest.raises(ValueError, match='conflicting provenance'):
        fork_origin(conflicting)


def test_sync_adopts_existing_rows_without_creating_or_resuming_duplicate_runtime(tmp_path):
    from guardian_harness.lifecycle import SyncService
    from tests.guardian_harness.test_lifecycle_recovery import SessionBackend
    home, work = tmp_path / 'home', tmp_path / 'work'
    home.mkdir(mode=0o700); work.mkdir()
    db = SessionDB(db_path=home / 'state.db')
    db.create_session('canonical', source='guardian_hatch', model='synthetic', model_config={'provider': 'custom', 'model': 'synthetic'})
    db.append_message('canonical', 'user', content='already canonical')
    calls = []
    backend = SessionBackend()
    svc = SyncService(home, 'synthetic-account', 'device', backend.bound('synthetic-account', 'device'),
                      lambda method, params: calls.append(method) or {})
    svc._watch = lambda *_: None
    try:
        result = svc.adopt('child', 'canonical', str(work), 'Child', runtime_session_id='live-child')
        assert result['session_id'] == 'live-child' and result['revision']
        assert calls == ['guardian.runtime.validate']
        assert svc.records['child']['stored_session_id'] == 'canonical'
        assert svc.adopt('child', 'canonical', str(work), 'Child', runtime_session_id='reopened')['session_id'] == 'reopened'
        assert all(method != 'session.create' and method != 'session.resume' for method in calls)
    finally:
        svc.close(); db.close()


def test_revision_uses_verified_pre_submit_snapshot_and_preserves_parent(context):
    co, db, server, calls = context
    record = live(server, 'parent')
    co.store.write(lambda c: co.store.reserve(c, 'previous', 'submit', 'parent', {}))
    co.store.finish('previous', 'complete', 'anchor answer', 'anchor')
    intent = dict(operation_id='second', conversation_id='parent', message_id='user-2', text='original second')
    co.store.write(lambda c: c.execute("INSERT INTO agrippa_summaries VALUES ('note','parent','prior','prior summary',NULL)"))
    admitted = co.submit(intent)
    assert admitted['can_revise']
    params = dict(operation_id='edit-second', parent_conversation_id='parent', child_conversation_id='edited',
                  source_operation_id='second', source_message_id='user-2', title='Edited', mode='edit')
    while_running = {**params, 'operation_id': 'while-running', 'child_conversation_id': 'early-edit'}
    early = co.revise(while_running)
    assert early['status'] == 'complete' and co.store.conversation('early-edit') is not None
    assert co.store.operation('second')['status'] == 'running'
    db.append_message('parent-stored', 'user', content='original second')
    db.append_message('parent-stored', 'assistant', content='later parent reply')
    co.store.finish('second', 'complete', 'later parent reply')
    record.pop('_agrippa_operation')
    assert co.revise(while_running) == early
    assert co.revise({**params, 'operation_id': 'wrong-message', 'source_message_id': 'wrong'})['status'] == 'failed'
    assert co.revise({**params, 'operation_id': 'wrong-operation', 'source_operation_id': 'previous'})['status'] == 'failed'
    result = co.revise(params)
    assert result['status'] == 'complete' and co.revise(params) == result
    assert len(calls) == 1
    child = export_session(db.db_path, co.row('edited')['stored_id'])
    assert child['segments'][0]['messages'] == co.store.anchor('anchor')['state']['segments'][0]['messages']
    assert db.get_messages_as_conversation('parent-stored')[-1]['content'] == 'later parent reply'
    with pytest.raises(ValueError, match='conflict'):
        co.revise({**params, 'mode': 'rewind'})
    live(server, 'edited')
    co.submit(dict(operation_id='correction', conversation_id='edited', text='corrected second'))
    assert calls[-1][1]['text'].count('prior summary') == 1
    assert calls[-1][1]['text'].endswith('corrected second')


def test_steering_never_starts_another_turn_or_follows_an_old_operation(context):
    co, db, server, calls = context
    record = live(server, 'parent')
    co.submit(dict(conversation_id='parent', operation_id='first', text='first turn'))
    record['running'] = True
    request = dict(operation_id='first', conversation_id='parent', item_id='correction', text='change direction')
    assert co.steer(request)['steers'] == [{'item_id': 'correction', 'status': 'pending'}]
    assert co.steer(request)['steers'] == [{'item_id': 'correction', 'status': 'pending'}]
    with pytest.raises(ValueError):
        co.steer({**request, 'text': 'conflict'})
    with pytest.raises(ValueError):
        co.steer({**request, 'conversation_id': 'other'})
    co.completed(record, 'error', '')
    record['running'] = False
    assert co.steer(request)['steers'][0]['status'] == 'missed'
    co.submit(dict(conversation_id='parent', operation_id='second', text='fresh turn'))
    assert co.steer({**request, 'item_id': 'too-late'})['steers'][-1]['status'] == 'missed'
    assert [p['text'] for method, p in calls if method == 'prompt.submit'] == ['first turn', 'fresh turn']
    record['running'] = True
    co.steer({**request, 'item_id': 'uncertain', 'operation_id': 'second'})
    restarted = Conversations(server, db)
    assert restarted.operation({'operation_id': 'second'})['steers'][0]['status'] == 'unknown'

def test_origin_capacity_can_disable_revisions_but_an_invalid_snapshot_aborts_admission(context, monkeypatch):
    from guardian_harness import conversation_store
    from guardian_harness.conversation_revisions import reserve_origin

    co, *_ = context
    row = {'conversation_id': 'parent', 'cwd': '/project'}
    params = {'operation_id': 'fresh-turn', 'message_id': 'question'}
    monkeypatch.setattr(conversation_store, 'ANCHOR_LIMIT', 1)
    co.store.write(lambda conn: reserve_origin(co, conn, ('new', {}), row, params, []))
    assert not co.store.rows('SELECT * FROM agrippa_turn_origins')
    with pytest.raises(ValueError):
        co.store.write(lambda conn: reserve_origin(co, conn, ('new', {'usage': float('nan')}), row, params, []))

def test_filtered_notes_only_consume_the_selected_summary_once(context):
    co, _, server, calls = context
    record = live(server, 'parent')
    for key in ('a', 'b'):
        co.store.write(lambda c: c.execute('INSERT INTO agrippa_summaries VALUES (?,?,?,?,NULL)',
                                           ('id-' + key, 'parent', 'child', 'summary ' + key)))
    for step, allowed, expected in [('first', [], []), ('second', ['id-b', 'unrelated'], ['b']),
                                    ('last', None, ['a'])]:
        params = {'conversation_id': 'parent', 'operation_id': step, 'text': 'question'}
        if allowed is not None:
            params['summary_ids'] = allowed
        co.submit(params)
        text = calls[-1][1]['text']
        assert [k for k in ('a', 'b') if 'summary ' + k in text] == expected
        assert text.endswith('question')
        co.store.finish(step, 'complete')
        record.pop('_agrippa_operation')


def test_reconcile_missing_branch_fences_delayed_creation(context):
    coordinator, _, _, calls = context
    query = {'operation_id': 'hatch-1'}
    assert coordinator.operation(query)['status'] == 'not_found'
    query['close_missing_branch'] = {'parent_id': 'parent', 'child_id': 'child'}
    receipt = coordinator.operation(query)
    assert receipt == {'operation_id': 'hatch-1', 'kind': 'hatch', 'conversation_id': 'child', 'status': 'failed'}
    assert coordinator.operation(query) == receipt
    with pytest.raises(ValueError, match='conflicts'):
        coordinator.hatch(hatch_request())
    assert coordinator.store.conversation('child') is None
    assert not calls


def test_branch_recovery_respects_existing_receipt_and_profile(context):
    coordinator, _, _, _ = context
    saved = coordinator.hatch(hatch_request())
    query = {'operation_id': 'hatch-1', 'close_missing_branch': {'parent_id': 'parent', 'child_id': 'child'}}
    assert coordinator.operation(query) == saved
    query['operation_id'] = 'missing'
    for parent, child in [('parent', 'child'), ('other', 'new')]:
        query['close_missing_branch'] = {'parent_id': parent, 'child_id': child}
        with pytest.raises(ValueError, match='cannot verify'):
            coordinator.operation(query)
        assert coordinator.store.operation('missing') is None
