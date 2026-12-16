"""Queue a native Hatch from a managed turn; never fork an in-flight context."""
from contextlib import contextmanager
from contextvars import ContextVar
import json
import uuid

_request = ContextVar('agrippa_nested_conversation', default=None)


def queue_nested(args, **kwargs):
    scope = _request.get()
    if scope is None:
        return json.dumps({'error': 'Nested conversations require an active desktop conversation.'})
    request, session = scope
    owner = getattr(session.get('agent'), 'session_id', None)
    if kwargs.get('task_id') and kwargs['task_id'] != owner:
        return json.dumps({'error': 'A subagent cannot create a nested conversation for its parent.'})
    title = args.get('title')
    if not isinstance(title, str) or not title.strip() or len(title.strip()) > 200:
        return json.dumps({'error': 'Provide a nonempty title of at most 200 characters.'})
    return json.dumps(request(title.strip()))


@contextmanager
def nested_turn(session):
    callback = session.get('_agrippa_nested_request')
    token = _request.set((callback, session) if callback else None)
    try:
        yield
    finally:
        _request.reset(token)


def bind_request(coordinator, session, operation_id):
    def request(title):
        def save(conn):
            row = coordinator.store.operation_on(conn, operation_id)
            if (session.get('_agrippa_operation') != operation_id or not row
                    or row['status'] != 'running' or row['purpose'] != 'normal'):
                return {'error': 'This turn cannot request a nested conversation.'}
            existing = conn.execute('SELECT operation_id,title FROM agrippa_nested_requests WHERE parent_operation_id=?',
                                    (operation_id,)).fetchone()
            if existing is None:
                nested_id = str(uuid.uuid4())
                conn.execute('INSERT INTO agrippa_nested_requests VALUES (?,?,?)', (operation_id, nested_id, title))
            else:
                nested_id, title_saved = existing
                if title_saved != title:
                    return {'error': 'A nested conversation is already queued for this turn.'}
            return {'status': 'queued', 'operation_id': nested_id,
                    'message': 'The desktop will create the nested conversation after this reply completes successfully. '
                               'Do not claim it is already created. Finish your reply now. No child prompt is sent automatically.'}
        return coordinator.store.write(save)
    session['_agrippa_nested_request'] = request


def toolsets_for(source, enabled, disabled):
    """Surface ownership is session-scoped, including eager resume before registration."""
    if source in ('guardian', 'guardian_hatch'):
        if enabled is not None:
            enabled = sorted({*enabled, 'agrippa_conversations'})
    else:
        disabled.add('agrippa_conversations')
    return enabled
