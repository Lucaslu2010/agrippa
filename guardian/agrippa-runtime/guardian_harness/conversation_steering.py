from __future__ import annotations


def can_steer_turn(session):
    return session is not None and getattr(session.get('agent'), 'api_mode', '') != 'codex_app_server'


def submit_steer(manager, params):
    oid, cid = params['operation_id'], params['conversation_id']
    item, text = params['item_id'], params['text'].strip()
    if not text or len(text.encode()) > 65536:
        raise ValueError('invalid steer text')
    with manager.lock:
        row = manager.store.operation(oid)
        if not row or row['kind'] != 'submit' or row['purpose'] != 'normal' or row['conversation_id'] != cid:
            raise ValueError('this steer does not belong to the turn')
        _, session = manager.live(cid)
        if row['status'] == 'running' and session is None:
            raise ValueError('this transport does not own the turn')
        active = (row['status'] == 'running' and can_steer_turn(session) and session.get('running')
                  and session.get('_agrippa_operation') == oid)

        def reserve(conn):
            saved = conn.execute('SELECT operation_id, text FROM agrippa_steers WHERE item_id=?', (item,)).fetchone()
            if saved:
                if tuple(saved) != (oid, text):
                    raise ValueError('steer ID conflicts with saved intent')
                return
            if conn.execute('SELECT count(*) FROM agrippa_steers WHERE operation_id=?', (oid,)).fetchone()[0] >= 16:
                raise ValueError('steer limit reached')
            status = 'pending' if active else ('unknown' if row['status'] == 'unknown' else 'missed')
            conn.execute('INSERT INTO agrippa_steers VALUES (?,?,?,?)', (item, oid, text, status))
        manager.store.write(reserve)
        receipt = manager.operation(params)
        if active and any(note['status'] == 'pending' for note in receipt['steers']):
            session['_agrippa_steer_pending'] = oid
        return receipt


def consume_steers(manager, sid, session, oid, messages):
    """Called on the turn thread at the next legal tool→user boundary."""
    if session.get('_agrippa_steer_pending') != oid:
        return
    from agent.prompt_builder import steer_user_row
    with manager.lock:
        if (manager.server._sessions.get(sid) is not session or session.get('_agrippa_operation') != oid
                or not session.get('running') or not messages or messages[-1].get('role') != 'tool'):
            return
        def consume(conn):
            rows = conn.execute("""SELECT text FROM agrippa_steers WHERE operation_id=? AND status='pending'
                                   AND EXISTS (SELECT 1 FROM agrippa_operations WHERE operation_id=? AND status='running')
                                   ORDER BY rowid""", (oid, oid)).fetchall()
            if rows:
                conn.execute("UPDATE agrippa_steers SET status='accepted' WHERE operation_id=? AND status='pending'", (oid,))
            return rows
        rows = manager.store.write(consume)
        session.pop('_agrippa_steer_pending', None)
        if not rows:
            return
        messages.append(steer_user_row('\n'.join(row[0] for row in rows)))
        receipt = manager.operation({'operation_id': oid})
    manager.server._emit("agrippa.steer", sid, {k: receipt[k] for k in ('conversation_id', 'operation_id', 'steers')})
