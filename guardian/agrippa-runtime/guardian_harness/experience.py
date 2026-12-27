"""Versioned, revocable project guidance. Only runtime evidence can verify a note."""
from __future__ import annotations

import json

from .project_files import WorkspaceError


def install(db):
    db.execute('''CREATE TABLE IF NOT EXISTS agrippa_experience (
        project TEXT NOT NULL, session_id TEXT NOT NULL, version INTEGER NOT NULL,
        enabled INTEGER NOT NULL, text TEXT NOT NULL, operation_id TEXT NOT NULL,
        tool_call_id TEXT NOT NULL, verified_at_ms INTEGER NOT NULL,
        PRIMARY KEY(project,session_id))''')


def capture(db, recorder, entry, previous=None):
    """A model assertion alone is insufficient. Require a linked successful process."""
    if entry['stage'] not in ('verification','failed'):
        return False
    project = recorder.history.project.key
    if entry['stage'] == 'failed':
        sid = previous or recorder.note_id
        db.execute('''UPDATE agrippa_experience SET version=version+1,enabled=0,verified_at_ms=0
                      WHERE project=? AND session_id=? AND enabled=1''', (project,sid))
        return False
    proof = db.execute('''SELECT result,ended_ms FROM agrippa_work_calls
        WHERE operation_id=? AND call_id=? AND tool='terminal' AND ended_ms IS NOT NULL''',
        (recorder.oid,entry['call_id'])).fetchone()
    if not proof:
        return False
    result = json.loads(proof[0])
    if (not isinstance(result,dict) or type(result.get('exit_code')) is not int
            or result['exit_code'] != 0 or result.get('error') or result.get('timed_out')):
        return False
    # Refuse to promote a stale check made before another mutation.
    if db.execute('''SELECT 1 FROM agrippa_file_edits WHERE operation_id=? AND updated_at>?''',
                  (recorder.oid,proof[1])).fetchone():
        return False
    db.execute('''INSERT INTO agrippa_experience VALUES (?,?,1,1,?,?,?,?)
        ON CONFLICT(project,session_id) DO UPDATE SET version=version+1, text=excluded.text,
        operation_id=excluded.operation_id, tool_call_id=excluded.tool_call_id,
        verified_at_ms=excluded.verified_at_ms''',
        (project,recorder.note_id,entry['text'],recorder.oid,entry['call_id'],proof[1]))
    return True


def list_items(store, project, *, verified_only=False):
    from .work_journal import clean
    rows=store.rows('''SELECT e.*,c.title FROM agrippa_experience e
        JOIN agrippa_conversations c ON c.stored_id=e.session_id
        JOIN agrippa_project_bindings b ON b.conversation_id=c.conversation_id AND b.project=e.project
        JOIN agrippa_operations o ON o.operation_id=e.operation_id AND o.conversation_id=c.conversation_id
        JOIN agrippa_work_calls j ON j.operation_id=o.operation_id AND j.call_id=e.tool_call_id
        WHERE e.project=? AND (?=0 OR (e.enabled=1 AND e.verified_at_ms>0 AND o.status='complete'))
        ORDER BY e.verified_at_ms DESC, e.session_id LIMIT ?''',(project,int(verified_only),3 if verified_only else 100))
    items=[]
    for row in rows:
        row.pop('project')
        row.update(verified=bool(row['verified_at_ms']),enabled=bool(row['enabled']),
                   title=clean(row['title'],128),text=clean(row['text'],1600))
        items.append(row)
    return items


def manage(history, action='list', session_id=None, version=None, text=None):
    from .work_journal import clean
    project,store=history.project.refresh().key,history.store
    if action != 'list':
        def update(db):
            params = (project,session_id,version)
            predicate=' WHERE project=? AND session_id=? AND version=?'
            if action=='delete':
                changed=db.execute('DELETE FROM agrippa_experience'+predicate,params)
            elif action=='disable':
                changed=db.execute('UPDATE agrippa_experience SET version=version+1,enabled=0'+predicate,params)
            elif action=='edit' and text and text.strip() and len(text)<=1600:
                changed=db.execute('UPDATE agrippa_experience SET version=version+1,text=?,verified_at_ms=0'+predicate,
                                   (clean(text.strip(),1600),*params))
            else:
                raise WorkspaceError('invalid')
            if changed.rowcount!=1:
                raise WorkspaceError('changed')
        store.write(update)
    result={'items':list_items(store,project)}
    if action=='list':
        from .work_journal import _note
        sid=store.conversation(history.cid)['stored_id']
        notes=store.write(lambda db:_note(db,sid))
        for entry in reversed(notes['entries']):
            if entry['stage']=='proposal':
                try:
                    draft=json.loads(entry['text'])
                    if isinstance(draft,dict) and all(isinstance(draft.get(k),str) for k in ('before','after','notes')):
                        result['proposal']={k:draft[k] for k in ('before','after','notes')}
                except ValueError:
                    pass
                break
    return result
