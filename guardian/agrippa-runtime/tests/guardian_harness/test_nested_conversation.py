"""A queued UI operation is scoped to the owning managed turn and completed receipt."""
import json

from guardian_harness.nested_conversation import bind_request, nested_turn, queue_nested, toolsets_for
from guardian_harness.conversation_store import ConversationStore
from agrippa_state import SessionDB


def test_nested_request_is_durable_idempotent_and_not_executable_before_anchor(tmp_path):
    db = SessionDB(db_path=tmp_path / 'state.db')
    try:
        store = ConversationStore(db)
        from types import SimpleNamespace
        co = SimpleNamespace(store=store)
        store.write(lambda conn: store.reserve(conn, 'parent-turn', 'submit', 'parent', {}, purpose='normal'))
        session = {'_agrippa_operation': 'parent-turn'}
        bind_request(co, session, 'parent-turn')
        with nested_turn(session):
            assert 'error' in json.loads(queue_nested({'title': 'Child'}, task_id='delegated-child'))
            first = json.loads(queue_nested({'title': 'Child'}))
            assert first['status'] == 'queued'
            assert json.loads(queue_nested({'title': 'Child'})) == first
            assert 'error' in json.loads(queue_nested({'title': 'Different'}))
            assert 'nested_conversation' not in store.result(store.operation('parent-turn'))
            store.finish('parent-turn', 'failed')
            assert 'nested_conversation' not in store.result(store.operation('parent-turn'))
            assert 'error' in json.loads(queue_nested({'title': 'Child'}))
        assert 'error' in json.loads(queue_nested({'title': 'Outside turn'}))
        store.finish('parent-turn', 'complete')
        assert store.result(store.operation('parent-turn'))['nested_conversation']['operation_id'] == first['operation_id']
        store.finish('parent-turn', 'complete', anchor_id='committed-anchor')
        reopened = ConversationStore(db)
        assert reopened.result(reopened.operation('parent-turn'))['nested_conversation'] == {
            'operation_id': first['operation_id'], 'title': 'Child'}
    finally:
        db.close()


def test_nested_tools_are_only_enabled_for_managed_parent_and_child_sources():
    for source in ('guardian', 'guardian_hatch', 'cli', 'desktop', 'guardian_side_task', 'guardian_repair'):
        disabled = set()
        enabled = toolsets_for(source, ['file'], disabled)
        owned = source in ('guardian', 'guardian_hatch')
        assert ('agrippa_conversations' in enabled) == owned
        assert ('agrippa_conversations' in disabled) != owned
        assert 'file' in enabled
        assert toolsets_for(source, None, disabled) is None
