"""Agrippa's durable conversation/operation ledger in the owning state.db.

The fork rows and their receipt commit in the SAME SQLite write transaction.
Accepted work surviving a process exit is unknown, never automatically replayed.
This ledger is per private runtime home/device, not a distributed exactly-once bus.
"""
from __future__ import annotations

import json
from .blocks import canonical

OP_LIMIT = 4096
ANCHOR_LIMIT = 512
ANCHOR_BYTES = 128 * 1024 * 1024


class ConversationStore:
    def __init__(self, db):
        self.db = db
        def create(conn):
            conn.execute('''CREATE TABLE IF NOT EXISTS agrippa_conversations (
                conversation_id TEXT PRIMARY KEY, stored_id TEXT NOT NULL,
                parent_id TEXT, fingerprint TEXT NOT NULL, cwd TEXT NOT NULL, title TEXT NOT NULL)''')
            conn.execute('''CREATE TABLE IF NOT EXISTS agrippa_operations (
                operation_id TEXT PRIMARY KEY, intent TEXT NOT NULL, kind TEXT NOT NULL,
                conversation_id TEXT NOT NULL, status TEXT NOT NULL,
                text TEXT, anchor_id TEXT, purpose TEXT, error TEXT)''')
            conn.execute('''CREATE TABLE IF NOT EXISTS agrippa_anchors (
                anchor_id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL,
                fingerprint TEXT NOT NULL, state BLOB NOT NULL, text TEXT NOT NULL)''')
            conn.execute('''CREATE TABLE IF NOT EXISTS agrippa_sync_intents (
                conversation_id TEXT PRIMARY KEY, status TEXT NOT NULL)''')
            conn.execute('''CREATE TABLE IF NOT EXISTS agrippa_summaries (
                summary_operation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL,
                child_id TEXT NOT NULL, text TEXT NOT NULL, consumed_by TEXT)''')
        db._execute_write(create)

    def write(self, fn):
        return self.db._execute_write(fn)

    def rows(self, sql, params=()):
        # The writer seam provides the same connection/lock semantics as the
        # session importer; no separate connection can observe a half receipt.
        return self.write(lambda conn: [dict(row) for row in conn.execute(sql, params)])

    def conversation(self, cid):
        rows = self.rows('SELECT * FROM agrippa_conversations WHERE conversation_id=?', (cid,))
        return rows[0] if rows else None

    @staticmethod
    def operation_on(conn, oid):
        row = conn.execute('SELECT * FROM agrippa_operations WHERE operation_id=?', (oid,)).fetchone()
        return dict(row) if row else None

    def operation(self, oid):
        return self.write(lambda conn: self.operation_on(conn, oid))

    @staticmethod
    def result(row, oid=None):
        if row is None:
            return {'operation_id': oid, 'kind': 'submit', 'conversation_id': '', 'status': 'not_found'}
        return {k: v for k, v in row.items() if k != 'intent' and v is not None}

    @staticmethod
    def reserve(conn, oid, kind, cid, intent, *, status='running', purpose=None):
        encoded = canonical(intent).decode()
        existing = ConversationStore.operation_on(conn, oid)
        if existing:
            if existing['intent'] != encoded or existing['kind'] != kind or existing['conversation_id'] != cid:
                raise ValueError('operation ID conflicts with saved intent')
            return existing
        if conn.execute('SELECT count(*) FROM agrippa_operations').fetchone()[0] >= OP_LIMIT:
            raise ValueError('operation receipt capacity reached; history is never evicted')
        conn.execute('INSERT INTO agrippa_operations (operation_id,intent,kind,conversation_id,status,purpose) VALUES (?,?,?,?,?,?)',
                     (oid, encoded, kind, cid, status, purpose))
        return None

    def recover(self):
        self.write(lambda c: c.execute("UPDATE agrippa_operations SET status='unknown', error='Runtime restarted; execution outcome requires reconciliation.' WHERE status IN ('running','cancel_requested')"))

    def anchor(self, aid):
        rows = self.rows('SELECT * FROM agrippa_anchors WHERE anchor_id=?', (aid,))
        if not rows:
            raise ValueError('canonical anchor unavailable')
        result = rows[0]
        result['state'] = json.loads(result['state'])
        return result

    @staticmethod
    def save_anchor(conn, aid, cid, fingerprint, state, text):
        encoded = canonical(state)
        count, size = conn.execute('SELECT count(*),coalesce(sum(length(state)),0) FROM agrippa_anchors').fetchone()
        if count >= ANCHOR_LIMIT or size + len(encoded) > ANCHOR_BYTES:
            raise ValueError('canonical anchor capacity reached')
        conn.execute('INSERT INTO agrippa_anchors VALUES (?,?,?,?,?)', (aid, cid, fingerprint, encoded, text))

    def finish(self, oid, status, text='', anchor_id=None, error=None):
        self.write(lambda conn: conn.execute('UPDATE agrippa_operations SET status=?,text=?,anchor_id=?,error=? WHERE operation_id=?',
                                             (status, text, anchor_id, error, oid)))
