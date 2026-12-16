//! Password confirmation is single-use and bound to both signing devices.
//! Central stores only a digest, never model configuration or credentials.
use super::{absent, conflict, identifier, parse};
use crate::{ApiError, ApiResult, auth, store};
use rusqlite::{Connection, Transaction, params};
use serde::Deserialize;
use serde_json::{Value, json};

pub(super) fn migrate(db: &Connection) -> rusqlite::Result<()> {
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS model_sync_grants (
        digest TEXT PRIMARY KEY,
        session_digest TEXT NOT NULL REFERENCES sessions(digest) ON DELETE CASCADE,
        sender TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        recipient TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        expires_at_ms INTEGER NOT NULL,
        UNIQUE(sender,recipient), CHECK(sender<>recipient)
    );
    CREATE INDEX IF NOT EXISTS model_sync_expiry ON model_sync_grants(expires_at_ms);",
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Authorize {
    recipient: String,
    password: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Consume {
    sender: String,
    grant: String,
}

pub(super) fn authorize(
    tx: &Transaction<'_>,
    session: &store::Session,
    sender: &str,
    payload: Value,
    verified_hash: &str,
    now: u64,
) -> ApiResult<Value> {
    let Authorize {
        recipient,
        password,
    } = parse(payload)?;
    drop(password);
    identifier(&recipient)?;
    if recipient == sender {
        return Err(conflict("Choose a different computer"));
    }
    let account = &session.account.id;
    store::device(tx, account, &recipient)?;
    if !tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM accounts WHERE id=?1 AND password_hash=?2)",
        params![account, verified_hash],
        |r| r.get::<_, bool>(0),
    )? {
        return Err(ApiError::unauthorized());
    }
    tx.execute(
        "DELETE FROM model_sync_grants WHERE expires_at_ms<=?1",
        [now],
    )?;
    let grant = auth::random_secret();
    tx.execute(
        "INSERT INTO model_sync_grants(digest,session_digest,sender,recipient,expires_at_ms)
        VALUES(?1,?2,?3,?4,?5)
        ON CONFLICT(sender,recipient) DO UPDATE SET digest=excluded.digest,
        session_digest=excluded.session_digest, expires_at_ms=excluded.expires_at_ms",
        params![
            auth::digest(&grant),
            session.digest,
            sender,
            recipient,
            now + 120_000
        ],
    )?;
    Ok(json!({"grant":grant}))
}

pub(super) fn consume(
    tx: &Transaction<'_>,
    account: &str,
    recipient: &str,
    payload: Value,
    now: u64,
) -> ApiResult<Value> {
    let Consume { sender, grant } = parse(payload)?;
    identifier(&sender)?;
    if sender == recipient || grant.len() != 43 {
        return Err(absent());
    }
    let used = tx.execute(
        "DELETE FROM model_sync_grants
        WHERE digest=?1 AND sender=?2 AND recipient=?3 AND expires_at_ms>?4
        AND session_digest IN (SELECT digest FROM sessions WHERE account_id=?5 AND expires_at_ms>?4)",
        params![auth::digest(&grant), sender, recipient, now, account],
    )?;
    if used != 1 {
        return Err(absent());
    }
    Ok(json!({"accepted":true}))
}
