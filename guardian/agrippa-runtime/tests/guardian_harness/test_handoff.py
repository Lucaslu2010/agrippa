"""Exercise the data a second machine can read and the work it can resume."""
import copy

import pytest

from agrippa_state import SessionDB
from guardian_harness.replication import Replicator
from guardian_harness.session_adapter import export_session, import_session
from tests.guardian_harness.test_replication_service import Backend


def test_full_sync_rejects_home_and_profile_without_blocking_folderless_chats(tmp_path, monkeypatch):
    from pathlib import Path
    from types import SimpleNamespace
    from guardian_harness.project_rpc import artifact_directory, require_sync_root

    home = tmp_path / 'home'
    home.mkdir()
    monkeypatch.setattr(Path, 'home', lambda: home)
    db = SimpleNamespace(db_path=home / 'profiles' / 'active' / 'state.db')
    chat = artifact_directory(SimpleNamespace(db=db), 'first', create=True)
    require_sync_root(chat, db.db_path, 'first')
    require_sync_root(home / 'project', db.db_path, 'first')
    for unsafe in (home, home.parent, db.db_path.parent, db.db_path.parent.parent,
                   home / '.ssh', home / '.aws' / 'sso', chat.parent, chat):
        with pytest.raises(ValueError):
            require_sync_root(unsafe, db.db_path, 'second')


def test_only_verified_same_source_can_move_across_different_platform_stacks():
    from guardian_harness.runtime_identity import compatible_snapshot, executable_source

    snapshot = {'runtime_fingerprint': 'b' * 64, 'runtime_source': executable_source()}
    other_stack = 'c' * 64
    assert compatible_snapshot(snapshot, other_stack, scoped=True)
    assert not compatible_snapshot(snapshot, other_stack, scoped=False)
    assert not compatible_snapshot(dict(snapshot, runtime_source='a' * 64), other_stack, scoped=True)


def test_selected_device_gets_only_that_conversation_even_after_legacy_enrollment(tmp_path):
    backend = Backend()
    grants = {}

    def source(op, p):
        if op == 'session.grant':
            grants[p['session_id'], p['to']] = p['envelope']
            return {'stored': True}
        return backend.bound('account', 'a')(op, p)

    a = Replicator(tmp_path / 'a', 'account', 'a', source)
    b = Replicator(tmp_path / 'b', 'account', 'b', backend.bound('account', 'b'))
    c = Replicator(tmp_path / 'c', 'account', 'c', backend.bound('account', 'c'))
    for peer in (a, b, c):
        peer.enroll_self()
    archive = a.vault.write_key_id()
    first = a.grant_session('first', 1, ['b'])
    second = a.grant_session('second', 1, ['c'])
    assert len({archive, first, second}) == 3
    assert a.vault.write_key_id() == archive

    def snapshot(scope, key):
        return a.encode({'version': 1, 'account_id': 'account', 'scope': scope,
                         'members': ['a', 'b' if scope == 'first' else 'c']}, scope, key)

    one, two = snapshot('first', first), snapshot('second', second)
    assert b.decode(dict(one, grant=grants['first', 'b']), 'first')[0]['scope'] == 'first'
    assert not b.vault.key_ids()  # no account archive or extension access
    a.authorize_device('b')
    b.refresh_keys()
    b.authorize_device('c')
    c.refresh_keys()
    assert b.vault.key_ids() == c.vault.key_ids() == [archive]
    with pytest.raises(ValueError):
        b.decode(two, 'second')
    with pytest.raises(ValueError):
        c.decode(one, 'first')
    reloaded = Replicator(tmp_path / 'b', 'account', 'b', backend.bound('account', 'b'))
    assert reloaded.decode(one, 'first')[0]['scope'] == 'first'
    with pytest.raises(ValueError):
        reloaded.decode(dict(two, grant=grants['second', 'c']), 'second')


def test_remote_tool_log_keeps_the_preview_but_never_follows_a_foreign_path(tmp_path):
    from guardian_harness.handoff import active_turn, portable_tool_previews, prepare_continuation
    from tools.tool_result_storage import _build_persisted_message

    db = SessionDB(db_path=tmp_path / 'state.db')
    try:
        db.create_session('source', source='guardian')
        db.append_message('source', 'user', content='Fix the failing test.')
        db.append_message('source', 'assistant', content='', tool_calls=[
            {'type': 'function', 'id': '1', 'function': {'name': 'terminal', 'arguments': '{}'}}])
        original = _build_persisted_message('ImportError: library missing', True, 85000,
                                            '/previous/cache/spillover/full.txt')
        db.append_message('source', 'tool', content=original, tool_call_id='1')
        state = export_session(db.db_path, 'source')
        ready = prepare_continuation(portable_tool_previews(state), active_turn(state, 'work'))
        tip = import_session(db, ready, tmp_path)
        result = export_session(db.db_path, tip)['segments'][-1]['messages'][-1]
        assert result['tool_call_id'] == '1' and 'ImportError: library missing' in result['content']
        assert 'preview only' in result['content'] and '/previous/' not in result['content']
        assert state['blockers'] and state['segments'][-1]['messages'][-1]['content'] == original
        db.append_message('source', 'user', content=original)
        assert portable_tool_previews(export_session(db.db_path, 'source'))['blockers']
    finally:
        db.close()


def test_takeover_preserves_completed_results_and_records_uncertain_effects(tmp_path):
    from guardian_harness.handoff import active_turn, completed_reply, prepare_continuation, resumed_operations

    db = SessionDB(db_path=tmp_path / 'state.db')
    try:
        db.create_session('source', source='guardian', system_prompt='original instructions')
        db.append_message('source', 'user', content='Fix this and test it.')
        first = export_session(db.db_path, 'source')
        assert active_turn(first, 'work')
        resumed = prepare_continuation(first, active_turn(first, 'work'))
        assert [m['role'] for m in resumed['segments'][-1]['messages']] == ['user', 'assistant']
        calls = [{'type': 'function', 'id': str(i), 'function': {'name': name, 'arguments': '{}'}}
                 for i, name in enumerate(('read_file', 'terminal', 'search_files'))]
        db.append_message('source', 'assistant', content='', tool_calls=calls)
        db.append_message('source', 'tool', content='previous result', tool_call_id='0')
        state = export_session(db.db_path, 'source')
        original = copy.deepcopy(state)
        assert not active_turn(state, None)
        turn = active_turn(state, 'work')
        ready = prepare_continuation(state, turn)
        tip = import_session(db, ready, tmp_path)
        restored = export_session(db.db_path, tip)
        assert state == original and not restored['pending_tool_calls']
        messages = restored['segments'][-1]['messages']
        assert messages[:3] == state['segments'][-1]['messages']
        assert [(m['tool_call_id'], m['effect_disposition']) for m in messages[3:]] == [
            ('1', 'unknown'), ('2', 'none')]
        assert restored['segments'][-1]['session']['system_prompt'] == 'original instructions'
        db.append_message('source', 'user', content='A later unrelated turn.')
        with pytest.raises(ValueError):
            prepare_continuation(export_session(db.db_path, 'source'), turn)
        db.append_message(tip, 'assistant', content='Verified and complete.')
        final = export_session(db.db_path, tip)
        assert not active_turn(final, 'work')
        lineage = resumed_operations({'turn': turn, 'resumed_from': ['original']})
        body = {'resumed_from': lineage}
        for operation in ('original', 'work'):
            assert completed_reply(final, body, operation)['text'] == 'Verified and complete.'
        assert completed_reply(final, body, 'unrelated') is None
        assert completed_reply(final, dict(body, turn=turn), 'work') is None
        assert completed_reply(state, body, 'work') is None
        final['segments'][-1]['messages'][-1]['display_kind'] = 'hidden'
        assert completed_reply(final, body, 'work') is None
    finally:
        db.close()
