"""Read only the delegated descendants of one managed conversation."""
from agent.redact import redact_sensitive_text
from tools.delegate_tool_registry import _active_subagents, _active_subagents_lock

from .project_files import WorkspaceError


def _text(value, limit):
    return redact_sensitive_text(value[:limit], force=True, redact_url_credentials=True)


def transcripts(coordinator, cid, subagent_id=None):
    root = coordinator.row(cid)['stored_id']
    _, session = coordinator.live(cid)
    with _active_subagents_lock:
        live = {
            getattr(record.get('agent'), 'session_id', None): record.get('goal', '')
            for record in _active_subagents.values()
            if session is not None and record.get('owner_session_record') is session
        }
    # Compression continues the same conversation. Ordinary branches, resets,
    # and hatches are separate chats and must not bring their children along.
    root_chain = coordinator.db.get_compression_chain(root)
    seeds = ','.join('(?)' for _ in root_chain)
    rows = coordinator.store.rows(f"""
        WITH RECURSIVE roots(id) AS (VALUES {seeds}),
        tree(id, delegated_id, parent_delegate) AS (
            SELECT id, NULL, NULL FROM roots
            UNION
            SELECT child.id,
                   CASE WHEN parent.end_reason = 'compression'
                        AND json_extract(child.model_config, '$._delegate_from')
                            IS NOT parent.id THEN tree.delegated_id ELSE child.id END,
                   CASE WHEN json_extract(child.model_config, '$._delegate_from') = parent.id
                        THEN tree.delegated_id ELSE tree.parent_delegate END
            FROM tree JOIN sessions parent ON parent.id = tree.id
            JOIN sessions child ON child.parent_session_id = parent.id
            WHERE json_extract(child.model_config, '$._delegate_from') = parent.id
               OR (tree.delegated_id IS NOT NULL AND parent.end_reason = 'compression'
                   AND json_extract(child.model_config, '$._delegate_from')
                       = json_extract(parent.model_config, '$._delegate_from')
                   AND json_extract(child.model_config, '$._branched_from') IS NULL
                   AND json_extract(child.model_config, '$._reset_from') IS NULL)
        )
        SELECT s.id, s.model, s.title, s.ended_at, tree.parent_delegate,
               (SELECT substr(m.content, 1, 300) FROM messages m
                WHERE m.session_id=s.id AND m.role='user' ORDER BY m.id LIMIT 1) AS prompt
        FROM tree JOIN sessions s ON s.id=tree.id WHERE s.id=tree.delegated_id
        ORDER BY s.started_at DESC LIMIT 100
    """, root_chain)
    agents = [{'id': row['id'], 'parent_id': row['parent_delegate'], 'model': row['model'],
               'title': _text(live.get(row['id']) or row['title'] or row['prompt'] or '', 300),
               'status': ('running' if row['id'] in live else 'finished' if row['ended_at'] else 'stopped')}
              for row in rows]
    messages = []
    if subagent_id:
        if not any(row['id'] == subagent_id for row in rows):
            raise WorkspaceError('changed')
        chain = coordinator.db.get_compression_chain(subagent_id)
        markers = ','.join('?' for _ in chain)
        rows = coordinator.store.rows(f"""
            SELECT role, substr(content, 1, 12000) AS text, length(content) AS size
            FROM messages WHERE session_id IN ({markers}) AND role IN ('user','assistant')
                AND content IS NOT NULL AND content != ''
            ORDER BY id DESC LIMIT 41
        """, chain)
        messages = [{'role': row['role'], 'text': _text(row['text'], 12000)} for row in reversed(rows[:40])]
    return {'subagents': agents, 'messages': messages,
            'truncated': bool(subagent_id and (len(rows) > 40 or any(row['size'] > 12000 for row in rows)))}
