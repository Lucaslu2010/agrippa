//! Durable, account-scoped encrypted sync directory. The server authenticates
//! key-envelope metadata. Clients decrypt the opaque payloads and verify their
//! content hashes before accepting them.
mod model_grants;
use crate::{ApiError, ApiResult, App, auth, now_ms, store};
use agrippa_protocol::{SyncRequest, sync_signing_bytes, verify};
use axum::{
    Json,
    extract::{ConnectInfo, State, rejection::JsonRejection},
    http::{HeaderMap, StatusCode},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;

const LEASE_MS: u64 = 30_000;
const WINDOW_MS: u64 = 300_000;
const BLOB_BYTES: usize = 12 * 1024;
const BLOB_QUOTA: i64 = 128 * 1024 * 1024;
const MANIFEST_BYTES: usize = 16 * 1024;
const MANIFEST_QUOTA: i64 = 16 * 1024 * 1024;
const ML_KEM_768_PUBLIC_BYTES: usize = 1184;
const XWING_PUBLIC_BYTES: usize = ML_KEM_768_PUBLIC_BYTES + 32;
const WRAPPED_KEY_BYTES: usize = 1168;
const KEY_SUITE: &str = "XWing-HKDF-SHA256-AES256GCM";
const MAX_BLOCKS: usize = 256;
const MAX_SESSIONS: i64 = 32;
const MAX_EVENTS: i64 = 10_000;
const MAX_BLOBS: i64 = 20_000;
const MAX_MANIFESTS: i64 = 10_000;
const MAX_SHARES: i64 = 4096;
const MAX_RECIPIENT_SHARES: i64 = 128;
const GRANTS_PER_PAGE: usize = 20;
const MAX_NONCES_PER_DEVICE: i64 = 32768;

pub(crate) fn migrate(c: &Connection) -> rusqlite::Result<()> {
    model_grants::migrate(c)?;
    c.execute_batch("CREATE TABLE IF NOT EXISTS sync_nonces (account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, device_id TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL, PRIMARY KEY(account_id,device_id,nonce));
    CREATE INDEX IF NOT EXISTS sync_nonces_expiry ON sync_nonces(expires);
    CREATE TABLE IF NOT EXISTS sync_sessions (account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, session_id TEXT NOT NULL, workspace_id TEXT NOT NULL, executor TEXT NOT NULL, runtime_version TEXT NOT NULL, owner_device TEXT, epoch INTEGER NOT NULL DEFAULT 0, lease_expires_at_ms INTEGER NOT NULL DEFAULT 0, revision TEXT, PRIMARY KEY(account_id,session_id));
    CREATE TABLE IF NOT EXISTS sync_blobs (account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, id TEXT NOT NULL, data BLOB NOT NULL, PRIMARY KEY(account_id,id));
    CREATE TABLE IF NOT EXISTS sync_manifests (account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, domain TEXT NOT NULL, entity_id TEXT NOT NULL, revision TEXT NOT NULL, manifest TEXT NOT NULL, blocks TEXT NOT NULL, PRIMARY KEY(account_id,domain,entity_id,revision));
    CREATE TABLE IF NOT EXISTS sync_extension_heads (account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE, revision TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sync_events (cursor INTEGER NOT NULL, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, kind TEXT NOT NULL, entity_id TEXT NOT NULL, revision TEXT, PRIMARY KEY(account_id,cursor));
    CREATE INDEX IF NOT EXISTS sync_events_account ON sync_events(account_id,cursor);
    CREATE TABLE IF NOT EXISTS sync_keys (device_id TEXT PRIMARY KEY REFERENCES device_claims(id) ON DELETE CASCADE, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, public_key TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sync_shares (account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, sender TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, recipient TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE, key_id TEXT NOT NULL, envelope TEXT NOT NULL, PRIMARY KEY(account_id,sender,recipient,key_id));")?;
    // Old shares were opaque JSON. Only envelopes verified under the new protocol
    // get version 2, even if older clients supplied a JSON field named "version".
    let tx = Transaction::new_unchecked(c, rusqlite::TransactionBehavior::Immediate)?;
    for (table, column, migration) in [
        (
            "sync_keys",
            "archive_signing_key",
            "ALTER TABLE sync_keys ADD COLUMN archive_signing_key TEXT",
        ),
        (
            "sync_keys",
            "previous_public_key",
            "ALTER TABLE sync_keys ADD COLUMN previous_public_key TEXT",
        ),
        (
            "sync_shares",
            "version",
            "ALTER TABLE sync_shares ADD COLUMN version INTEGER NOT NULL DEFAULT 1",
        ),
    ] {
        let exists: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)",
            params![table, column],
            |row| row.get(0),
        )?;
        if !exists {
            tx.execute(migration, [])?;
        }
    }
    tx.commit()
}
fn conflict(msg: &'static str) -> ApiError {
    ApiError(StatusCode::CONFLICT, "sync_conflict", msg)
}
fn absent() -> ApiError {
    ApiError(StatusCode::NOT_FOUND, "unavailable", "Resource unavailable")
}
fn forbidden() -> ApiError {
    ApiError(
        StatusCode::FORBIDDEN,
        "invalid_proof",
        "Invalid device proof",
    )
}
fn parse<T: DeserializeOwned>(v: Value) -> ApiResult<T> {
    serde_json::from_value(v).map_err(|_| ApiError::bad("Invalid sync payload"))
}
fn field(v: &Value, name: &str) -> ApiResult<()> {
    if v.get(name).is_none() {
        Err(ApiError::bad("Missing sync field"))
    } else {
        Ok(())
    }
}
fn identifier(s: &str) -> ApiResult<()> {
    if s.is_empty() || s.len() > 128 || s.chars().any(char::is_control) {
        return Err(ApiError::bad("Invalid identifier"));
    }
    Ok(())
}
fn hash(s: &str) -> ApiResult<()> {
    if s.len() != 64
        || !s
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return Err(ApiError::bad("Invalid hash"));
    }
    Ok(())
}
fn rev(r: &Option<String>) -> ApiResult<()> {
    if let Some(r) = r {
        hash(r)?;
    }
    Ok(())
}
fn object(v: &Value, limit: usize) -> ApiResult<String> {
    if !v.is_object() {
        return Err(ApiError::bad("Expected encrypted JSON object"));
    }
    let s = serde_json::to_string(v).map_err(|_| ApiError::bad("Invalid JSON"))?;
    if s.len() > limit {
        return Err(ApiError::bad("Encrypted object too large"));
    }
    Ok(s)
}
fn limit_count(tx: &Transaction<'_>, sql: &str, account: &str, max: i64) -> ApiResult<()> {
    let n: i64 = tx.query_row(sql, [account], |r| r.get(0))?;
    if n >= max {
        return Err(conflict("Account quota reached"));
    }
    Ok(())
}
fn event(
    tx: &Transaction<'_>,
    account: &str,
    kind: &str,
    entity: &str,
    revision: Option<&str>,
) -> ApiResult<()> {
    limit_count(
        tx,
        "SELECT count(*) FROM sync_events WHERE account_id=?1",
        account,
        MAX_EVENTS,
    )?;
    tx.execute("INSERT INTO sync_events(account_id,cursor,kind,entity_id,revision) VALUES(?1,(SELECT coalesce(max(cursor),0)+1 FROM sync_events WHERE account_id=?1),?2,?3,?4)",params![account,kind,entity,revision])?;
    Ok(())
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Create {
    session_id: String,
    workspace_id: String,
    executor: String,
    runtime_version: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SessionId {
    session_id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Claim {
    session_id: String,
    expected_revision: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lease {
    session_id: String,
    epoch: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Publish {
    session_id: String,
    epoch: u64,
    expected_revision: Option<String>,
    revision: String,
    blocks: Vec<String>,
    manifest: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExtPublish {
    expected_revision: Option<String>,
    revision: String,
    blocks: Vec<String>,
    manifest: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    session_id: String,
    revision: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExtGet {
    revision: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BlobPut {
    id: String,
    data: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BlobGet {
    id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Poll {
    cursor: u64,
    limit: Option<u32>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeyRegister {
    public_key: String,
    archive_signing_key: String,
    previous_public_key: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeyShare {
    to: String,
    key_id: String,
    envelope: KeyEnvelope,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct KeyPage {
    after: Option<(String, String)>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct KeyEnvelope {
    version: u8,
    suite: String,
    from: String,
    to: String,
    key_id: String,
    legacy: bool,
    ciphertext: String,
    signature: String,
}

fn standard_bytes(value: &str, size: usize, error: &'static str) -> ApiResult<Vec<u8>> {
    let bytes = STANDARD.decode(value).map_err(|_| ApiError::bad(error))?;
    if bytes.len() != size || STANDARD.encode(&bytes) != value {
        return Err(ApiError::bad(error));
    }
    Ok(bytes)
}

fn hybrid_public_key(value: &str) -> ApiResult<()> {
    let bytes = standard_bytes(value, XWING_PUBLIC_BYTES, "Invalid hybrid encryption key")?;
    let (ml_kem, x25519) = bytes.split_at(ML_KEM_768_PUBLIC_BYTES);
    if ml_kem.iter().all(|&v| v == 0) || x25519.iter().all(|&v| v == 0) {
        return Err(ApiError::bad("Invalid hybrid encryption key"));
    }
    Ok(())
}

fn register_key(
    tx: &Transaction<'_>,
    account: &str,
    device: &str,
    key: KeyRegister,
) -> ApiResult<Value> {
    hybrid_public_key(&key.public_key)?;
    let archive = standard_bytes(&key.archive_signing_key, 32, "Invalid archive signing key")?;
    if archive.iter().all(|&v| v == 0) {
        return Err(ApiError::bad("Invalid archive signing key"));
    }
    if let Some(previous) = &key.previous_public_key {
        let bytes = standard_bytes(previous, 32, "Invalid previous encryption key")?;
        if bytes.iter().all(|&v| v == 0) {
            return Err(ApiError::bad("Invalid previous encryption key"));
        }
    }
    let stored: Option<(String, Option<String>, Option<String>)> = tx.query_row(
        "SELECT public_key,archive_signing_key,previous_public_key FROM sync_keys WHERE account_id=?1 AND device_id=?2",
        params![account, device], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    ).optional()?;
    let result = json!({"device_id":device,"public_key":key.public_key,"archive_signing_key":key.archive_signing_key});
    if let Some((public, archive, previous)) = stored {
        if archive
            .as_ref()
            .is_some_and(|old| old != &key.archive_signing_key)
        {
            return Err(conflict("Archive signing key already registered"));
        }
        if public == key.public_key {
            if key.previous_public_key.is_some() && key.previous_public_key != previous {
                return Err(conflict("Previous encryption key mismatch"));
            }
            return Ok(result);
        }
        if key.previous_public_key.as_ref() != Some(&public) {
            return Err(conflict("Encryption key already registered"));
        }
        tx.execute("UPDATE sync_keys SET public_key=?1,archive_signing_key=?2,previous_public_key=?3 WHERE account_id=?4 AND device_id=?5",
            params![key.public_key, key.archive_signing_key, key.previous_public_key, account, device])?;
    } else {
        tx.execute("INSERT INTO sync_keys(device_id,account_id,public_key,archive_signing_key,previous_public_key) VALUES(?1,?2,?3,?4,?5)",
            params![device, account, key.public_key, key.archive_signing_key, key.previous_public_key])?;
    }
    event(tx, account, "key.register", device, None)?;
    Ok(result)
}

fn hybrid_archive_key(tx: &Transaction<'_>, account: &str, device: &str) -> ApiResult<String> {
    let row: Option<(String, Option<String>)> = tx.query_row(
        "SELECT public_key,archive_signing_key FROM sync_keys WHERE account_id=?1 AND device_id=?2",
        params![account, device], |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional()?;
    if let Some((key, Some(archive))) = row
        && hybrid_public_key(&key).is_ok()
    {
        return Ok(archive);
    }
    Err(conflict("Device needs a hybrid encryption key"))
}

fn share_key(
    tx: &Transaction<'_>,
    account: &str,
    sender: &str,
    share: KeyShare,
) -> ApiResult<Value> {
    hash(&share.key_id)?;
    let env = &share.envelope;
    if env.version != 2
        || env.suite != KEY_SUITE
        || env.from != sender
        || env.to != share.to
        || env.key_id != share.key_id
    {
        return Err(ApiError::bad("Invalid key envelope metadata"));
    }
    standard_bytes(&env.ciphertext, WRAPPED_KEY_BYTES, "Invalid key ciphertext")?;
    standard_bytes(&env.signature, 64, "Invalid key envelope signature")?;
    store::device(tx, account, &share.to).map_err(|_| absent())?;
    hybrid_archive_key(tx, account, &share.to)?;
    let archive = hybrid_archive_key(tx, account, sender)?;
    let mut signed = serde_json::to_value(env).map_err(|_| ApiError::internal())?;
    let fields = signed.as_object_mut().ok_or_else(ApiError::internal)?;
    let wire = serde_json::to_string(fields).map_err(|_| ApiError::internal())?;
    fields.remove("signature");
    fields.sort_keys();
    let unsigned = serde_json::to_vec(fields).map_err(|_| ApiError::internal())?;
    verify(&archive, &unsigned, &env.signature).map_err(|_| forbidden())?;

    let old: Option<(u8, Option<bool>)> = tx.query_row(
        "SELECT version, CASE WHEN version=2 THEN json_extract(envelope,'$.legacy') END FROM sync_shares
         WHERE account_id=?1 AND sender=?2 AND recipient=?3 AND key_id=?4",
        params![account, sender, share.to, share.key_id], |r| Ok((r.get(0)?, r.get(1)?)),
    ).optional()?;
    match old {
        Some((2, Some(legacy))) if legacy == env.legacy => return Ok(json!({"stored":true})),
        Some((1, _)) => {}
        Some(_) => return Err(conflict("Key envelope collision")),
        None => limit_count(
            tx,
            "SELECT count(*) FROM sync_shares WHERE account_id=?1",
            account,
            MAX_SHARES,
        )?,
    }
    let stored: i64 = tx.query_row(
        "SELECT count(*) FROM sync_shares WHERE account_id=?1 AND recipient=?2 AND version=2",
        params![account, share.to],
        |r| r.get(0),
    )?;
    if stored >= MAX_RECIPIENT_SHARES {
        return Err(conflict("Recipient envelope quota reached"));
    }
    tx.execute("INSERT INTO sync_shares(account_id,sender,recipient,key_id,envelope,version) VALUES(?1,?2,?3,?4,?5,2)
                ON CONFLICT(account_id,sender,recipient,key_id) DO UPDATE SET envelope=excluded.envelope,version=2",
        params![account, sender, share.to, share.key_id, wire])?;
    event(tx, account, "key.share", &share.to, Some(&share.key_id))?;
    Ok(json!({"stored":true}))
}

fn key_page(tx: &Transaction<'_>, account: &str, device: &str, page: KeyPage) -> ApiResult<Value> {
    if let Some((sender, key_id)) = &page.after {
        identifier(sender)?;
        hash(key_id)?;
    }
    let (sender, key_id) = page.after.unwrap_or_default();
    let mut statement = tx.prepare(
        "SELECT sender,key_id,envelope FROM sync_shares
         WHERE account_id=?1 AND recipient=?2 AND version=2 AND (sender,key_id)>(?3,?4)
         ORDER BY sender,key_id LIMIT ?5",
    )?;
    let mut rows = statement.query(params![
        account,
        device,
        sender,
        key_id,
        GRANTS_PER_PAGE + 1
    ])?;
    let mut envelopes = Vec::new();
    let mut next = None;
    while let Some(row) = rows.next()? {
        if envelopes.len() == GRANTS_PER_PAGE {
            let last: &Value = envelopes.last().ok_or_else(ApiError::internal)?;
            next = Some(json!([last["from"], last["key_id"]]));
            break;
        }
        let sender: String = row.get(0)?;
        let key_id: String = row.get(1)?;
        let wire: String = row.get(2)?;
        let envelope: Value = serde_json::from_str(&wire).map_err(|_| ApiError::internal())?;
        envelopes.push(json!({"from":sender,"to":device,"key_id":key_id,"envelope":envelope}));
    }
    let page = json!({"envelopes":envelopes,"next":next});
    if serde_json::to_vec(&page)
        .map_err(|_| ApiError::internal())?
        .len()
        > 48 * 1024
    {
        return Err(conflict("Too many key envelopes to return"));
    }
    Ok(page)
}

#[derive(Clone)]
struct Metadata {
    session_id: String,
    workspace_id: String,
    executor: String,
    runtime_version: String,
    owner: Option<String>,
    epoch: u64,
    expires: u64,
    revision: Option<String>,
}
impl Metadata {
    fn json(&self) -> Value {
        json!({"session_id":self.session_id,"workspace_id":self.workspace_id,"executor":self.executor,"runtime_version":self.runtime_version,"owner_device":self.owner,"epoch":self.epoch,"lease_expires_at_ms":self.expires,"revision":self.revision})
    }
}
fn metadata(tx: &Transaction<'_>, account: &str, id: &str) -> ApiResult<Metadata> {
    tx.query_row("SELECT session_id,workspace_id,executor,runtime_version,owner_device,epoch,lease_expires_at_ms,revision FROM sync_sessions WHERE account_id=?1 AND session_id=?2",params![account,id],|r|Ok(Metadata{session_id:r.get(0)?,workspace_id:r.get(1)?,executor:r.get(2)?,runtime_version:r.get(3)?,owner:r.get(4)?,epoch:r.get(5)?,expires:r.get(6)?,revision:r.get(7)?})).optional()?.ok_or_else(absent)
}
fn owned(m: &Metadata, device: &str, epoch: u64, now: u64) -> ApiResult<()> {
    if m.owner.as_deref() != Some(device) || m.epoch != epoch || m.expires <= now {
        return Err(conflict("Lease is absent, expired or fenced"));
    }
    Ok(())
}
fn blocks(tx: &Transaction<'_>, account: &str, blocks: &[String]) -> ApiResult<String> {
    if blocks.len() > MAX_BLOCKS {
        return Err(ApiError::bad("Too many blocks"));
    }
    for b in blocks {
        hash(b)?;
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM sync_blobs WHERE account_id=?1 AND id=?2)",
            params![account, b],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(conflict("Referenced blob unavailable"));
        }
    }
    serde_json::to_string(blocks).map_err(|_| ApiError::internal())
}
fn save_manifest(
    tx: &Transaction<'_>,
    account: &str,
    domain: &str,
    entity: &str,
    revision: &str,
    manifest: &Value,
    block_ids: &[String],
) -> ApiResult<()> {
    hash(revision)?;
    let m = object(manifest, MANIFEST_BYTES)?;
    let b = blocks(tx, account, block_ids)?;
    let old:Option<(String,String)>=tx.query_row("SELECT manifest,blocks FROM sync_manifests WHERE account_id=?1 AND domain=?2 AND entity_id=?3 AND revision=?4",params![account,domain,entity,revision],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
    if old.is_some() {
        return Err(conflict("Revision already published"));
    }
    limit_count(
        tx,
        "SELECT count(*) FROM sync_manifests WHERE account_id=?1",
        account,
        MAX_MANIFESTS,
    )?;
    let used:i64=tx.query_row("SELECT coalesce(sum(length(CAST(manifest AS BLOB))+length(CAST(blocks AS BLOB))),0) FROM sync_manifests WHERE account_id=?1",[account],|r|r.get(0))?;
    if used + (m.len() + b.len()) as i64 > MANIFEST_QUOTA {
        return Err(conflict("Manifest quota reached"));
    }
    tx.execute("INSERT INTO sync_manifests(account_id,domain,entity_id,revision,manifest,blocks) VALUES(?1,?2,?3,?4,?5,?6)",params![account,domain,entity,revision,m,b])?;
    Ok(())
}
fn get_manifest(
    tx: &Transaction<'_>,
    account: &str,
    domain: &str,
    entity: &str,
    revision: &str,
) -> ApiResult<Value> {
    let (m,b):(String,String)=tx.query_row("SELECT manifest,blocks FROM sync_manifests WHERE account_id=?1 AND domain=?2 AND entity_id=?3 AND revision=?4",params![account,domain,entity,revision],|r|Ok((r.get(0)?,r.get(1)?))).optional()?.ok_or_else(absent)?;
    Ok(
        json!({"revision":revision,"manifest":serde_json::from_str::<Value>(&m).map_err(|_|ApiError::internal())?,"blocks":serde_json::from_str::<Value>(&b).map_err(|_|ApiError::internal())?}),
    )
}

pub(crate) async fn handle(
    State(app): State<Arc<App>>,
    ConnectInfo(peer): ConnectInfo<std::net::SocketAddr>,
    headers: HeaderMap,
    body: Result<Json<SyncRequest>, JsonRejection>,
) -> ApiResult<Json<Value>> {
    let Json(request) = body.map_err(|_| ApiError::bad("Invalid sync request"))?;
    let s = auth::authenticate(&app, &headers, true).await?;
    let now = now_ms();
    if request.timestamp_ms.abs_diff(now) > WINDOW_MS
        || request.nonce.len() < 16
        || request.nonce.len() > 128
        || !request
            .nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        || request.device_id.len() > 128
        || request.operation.len() > 64
        || request.proof.len() > 128
    {
        return Err(ApiError::bad("Invalid sync request"));
    }
    // A session alone must not grant access to a password oracle. Check the
    // sender before running Argon2 without a database lock, then recheck the
    // signing key and the current session in the grant transaction below.
    let password_check = if request.operation == "model.authorize" {
        let owner = s.account.id.clone();
        let sender = request.device_id.clone();
        let device = app
            .db(move |db| store::device(db, &owner, &sender).map_err(|_| forbidden()))
            .await?;
        verify(
            &device.public_key,
            &sync_signing_bytes(&request),
            &request.proof,
        )
        .map_err(|_| forbidden())?;
        let password = request
            .payload
            .get("password")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError::bad("Missing current password"))?;
        Some(auth::verify_model_password(&app, peer, &headers, &s, password.to_owned()).await?)
    } else {
        None
    };
    let result=app.db(move |conn| {
        let tx=conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let current=store::session(&tx,&s.digest)?;
        let account=&current.account.id;
        let device=store::device(&tx,account,&request.device_id).map_err(|_|forbidden())?;
        verify(&device.public_key,&sync_signing_bytes(&request),&request.proof).map_err(|_|forbidden())?;
        let now=now_ms();
        if request.timestamp_ms.abs_diff(now)>WINDOW_MS {return Err(ApiError::bad("Expired sync request"));}
        tx.execute("DELETE FROM sync_nonces WHERE expires<?1",[now])?;
        if tx.query_row("SELECT EXISTS(SELECT 1 FROM sync_nonces WHERE account_id=?1 AND device_id=?2 AND nonce=?3)",params![account,request.device_id,request.nonce],|r|r.get::<_,bool>(0))? {return Err(conflict("Request replay"));}
        // Replay records are never evicted while valid. Scope admission to the
        // authenticated signing device, so a flooding sibling cannot block the account.
        let nonce_count: i64 = tx.query_row(
            "SELECT count(*) FROM sync_nonces WHERE account_id=?1 AND device_id=?2",
            params![account, request.device_id], |row| row.get(0),
        )?;
        if nonce_count >= MAX_NONCES_PER_DEVICE { return Err(conflict("Device nonce quota reached")); }
        tx.execute("INSERT INTO sync_nonces(account_id,device_id,nonce,expires) VALUES(?1,?2,?3,?4)",params![account,request.device_id,request.nonce,request.timestamp_ms.saturating_add(WINDOW_MS)])?;
        // Roll back operation changes on error while still consuming the signed nonce.
        tx.execute_batch("SAVEPOINT sync_operation")?;
        let result=if let Some(verified_hash)=password_check {
            model_grants::authorize(&tx,&current,&request.device_id,request.payload,&verified_hash,now)
        } else {dispatch(&tx,account,&request.device_id,&request.operation,request.payload,now)};
        if result.is_ok() {tx.execute_batch("RELEASE sync_operation")?;} else {tx.execute_batch("ROLLBACK TO sync_operation; RELEASE sync_operation")?;}
        tx.commit()?;
        result
    }).await?;
    Ok(Json(result))
}

fn dispatch(
    tx: &Transaction<'_>,
    a: &str,
    d: &str,
    op: &str,
    p: Value,
    now: u64,
) -> ApiResult<Value> {
    match op {
        "model.consume" => model_grants::consume(tx, a, d, p, now),
        "session.create" => {
            let x: Create = parse(p)?;
            identifier(&x.session_id)?;
            identifier(&x.workspace_id)?;
            identifier(&x.executor)?;
            identifier(&x.runtime_version)?;
            if let Ok(existing) = metadata(tx, a, &x.session_id) {
                if existing.workspace_id == x.workspace_id
                    && existing.executor == x.executor
                    && existing.runtime_version == x.runtime_version
                {
                    return Ok(existing.json());
                }
                return Err(conflict("Session already exists"));
            }
            limit_count(
                tx,
                "SELECT count(*) FROM sync_sessions WHERE account_id=?1",
                a,
                MAX_SESSIONS,
            )?;
            tx.execute("INSERT INTO sync_sessions(account_id,session_id,workspace_id,executor,runtime_version) VALUES(?1,?2,?3,?4,?5)",params![a,x.session_id,x.workspace_id,x.executor,x.runtime_version])?;
            event(tx, a, "session.create", &x.session_id, None)?;
            Ok(metadata(tx, a, &x.session_id)?.json())
        }
        "session.list" => {
            let _: Empty = parse(p)?;
            let mut st = tx.prepare(
                "SELECT session_id FROM sync_sessions WHERE account_id=?1 ORDER BY session_id",
            )?;
            let ids = st
                .query_map([a], |r| r.get::<_, String>(0))?
                .collect::<rusqlite::Result<Vec<_>>>()?;
            let sessions = ids
                .iter()
                .map(|id| metadata(tx, a, id).map(|m| m.json()))
                .collect::<ApiResult<Vec<_>>>()?;
            Ok(json!({"sessions":sessions}))
        }
        "session.get" => {
            let x: SessionId = parse(p)?;
            identifier(&x.session_id)?;
            Ok(metadata(tx, a, &x.session_id)?.json())
        }
        "session.claim" => {
            field(&p, "expected_revision")?;
            let x: Claim = parse(p)?;
            identifier(&x.session_id)?;
            rev(&x.expected_revision)?;
            let mut m = metadata(tx, a, &x.session_id)?;
            if m.revision != x.expected_revision {
                return Err(conflict("Revision changed"));
            }
            if m.owner.as_deref() == Some(d) && m.expires > now {
                return Ok(m.json());
            }
            if m.owner.is_some() && m.expires > now {
                return Err(conflict("Lease held"));
            }
            m.epoch = m
                .epoch
                .checked_add(1)
                .filter(|e| *e <= i64::MAX as u64)
                .ok_or_else(|| conflict("Epoch exhausted"))?;
            tx.execute("UPDATE sync_sessions SET owner_device=?1,epoch=?2,lease_expires_at_ms=?3 WHERE account_id=?4 AND session_id=?5",params![d,m.epoch,now+LEASE_MS,a,x.session_id])?;
            event(tx, a, "session.claim", &x.session_id, m.revision.as_deref())?;
            Ok(metadata(tx, a, &x.session_id)?.json())
        }
        "session.renew" | "session.release" => {
            let x: Lease = parse(p)?;
            identifier(&x.session_id)?;
            let m = metadata(tx, a, &x.session_id)?;
            owned(&m, d, x.epoch, now)?;
            if op == "session.renew" {
                tx.execute("UPDATE sync_sessions SET lease_expires_at_ms=?1 WHERE account_id=?2 AND session_id=?3",params![now+LEASE_MS,a,x.session_id])?;
            } else {
                tx.execute("UPDATE sync_sessions SET owner_device=NULL,lease_expires_at_ms=0 WHERE account_id=?1 AND session_id=?2",params![a,x.session_id])?;
                event(
                    tx,
                    a,
                    "session.release",
                    &x.session_id,
                    m.revision.as_deref(),
                )?;
            }
            Ok(metadata(tx, a, &x.session_id)?.json())
        }
        "session.publish" => {
            field(&p, "expected_revision")?;
            let x: Publish = parse(p)?;
            identifier(&x.session_id)?;
            rev(&x.expected_revision)?;
            let m = metadata(tx, a, &x.session_id)?;
            owned(&m, d, x.epoch, now)?;
            if m.revision != x.expected_revision {
                return Err(conflict("Revision changed"));
            }
            if m.revision.as_deref() == Some(x.revision.as_str()) {
                return Err(conflict("Revision must advance"));
            }
            save_manifest(
                tx,
                a,
                "session",
                &x.session_id,
                &x.revision,
                &x.manifest,
                &x.blocks,
            )?;
            tx.execute(
                "UPDATE sync_sessions SET revision=?1 WHERE account_id=?2 AND session_id=?3",
                params![x.revision, a, x.session_id],
            )?;
            event(tx, a, "session.publish", &x.session_id, Some(&x.revision))?;
            Ok(metadata(tx, a, &x.session_id)?.json())
        }
        "snapshot.get" => {
            let x: Snapshot = parse(p)?;
            identifier(&x.session_id)?;
            rev(&x.revision)?;
            let m = metadata(tx, a, &x.session_id)?;
            let r = x.revision.or(m.revision).ok_or_else(absent)?;
            get_manifest(tx, a, "session", &x.session_id, &r)
        }
        "blob.put" => {
            let x: BlobPut = parse(p)?;
            hash(&x.id)?;
            if x.data.len() > 4 * BLOB_BYTES.div_ceil(3) {
                return Err(ApiError::bad("Blob too large"));
            }
            let data = STANDARD
                .decode(&x.data)
                .map_err(|_| ApiError::bad("Invalid base64"))?;
            if data.len() > BLOB_BYTES || data.is_empty() || STANDARD.encode(&data) != x.data {
                return Err(ApiError::bad("Invalid ciphertext"));
            }
            let old: Option<Vec<u8>> = tx
                .query_row(
                    "SELECT data FROM sync_blobs WHERE account_id=?1 AND id=?2",
                    params![a, x.id],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(old) = old {
                if old != data {
                    return Err(conflict("Blob collision"));
                }
                return Ok(json!({"id":x.id,"stored":false}));
            }
            limit_count(
                tx,
                "SELECT count(*) FROM sync_blobs WHERE account_id=?1",
                a,
                MAX_BLOBS,
            )?;
            let used: i64 = tx.query_row(
                "SELECT coalesce(sum(length(data)),0) FROM sync_blobs WHERE account_id=?1",
                [a],
                |r| r.get(0),
            )?;
            if used + data.len() as i64 > BLOB_QUOTA {
                return Err(conflict("Blob quota reached"));
            }
            tx.execute(
                "INSERT INTO sync_blobs(account_id,id,data) VALUES(?1,?2,?3)",
                params![a, x.id, data],
            )?;
            Ok(json!({"id":x.id,"stored":true}))
        }
        "blob.get" => {
            let x: BlobGet = parse(p)?;
            hash(&x.id)?;
            let data: Vec<u8> = tx
                .query_row(
                    "SELECT data FROM sync_blobs WHERE account_id=?1 AND id=?2",
                    params![a, x.id],
                    |r| r.get(0),
                )
                .optional()?
                .ok_or_else(absent)?;
            Ok(json!({"id":x.id,"data":STANDARD.encode(data)}))
        }
        "events.poll" => {
            let x: Poll = parse(p)?;
            let limit = x.limit.unwrap_or(100);
            if !(1..=100).contains(&limit) || x.cursor > i64::MAX as u64 {
                return Err(ApiError::bad("Invalid event cursor or limit"));
            }
            let mut st=tx.prepare("SELECT cursor,kind,entity_id,revision FROM sync_events WHERE account_id=?1 AND cursor>?2 ORDER BY cursor LIMIT ?3")?;
            let events=st.query_map(params![a,x.cursor,limit],|r|Ok(json!({"cursor":r.get::<_,u64>(0)?,"kind":r.get::<_,String>(1)?,"entity_id":r.get::<_,String>(2)?,"revision":r.get::<_,Option<String>>(3)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
            let cursor = events
                .last()
                .and_then(|e| e["cursor"].as_u64())
                .unwrap_or(x.cursor);
            Ok(json!({"events":events,"cursor":cursor}))
        }
        "extension.publish" => {
            field(&p, "expected_revision")?;
            let x: ExtPublish = parse(p)?;
            rev(&x.expected_revision)?;
            let old: Option<String> = tx
                .query_row(
                    "SELECT revision FROM sync_extension_heads WHERE account_id=?1",
                    [a],
                    |r| r.get(0),
                )
                .optional()?;
            if old != x.expected_revision {
                return Err(conflict("Revision changed"));
            }
            if old.as_deref() == Some(x.revision.as_str()) {
                return Err(conflict("Revision must advance"));
            }
            save_manifest(tx, a, "extension", "", &x.revision, &x.manifest, &x.blocks)?;
            tx.execute("INSERT INTO sync_extension_heads(account_id,revision) VALUES(?1,?2) ON CONFLICT(account_id) DO UPDATE SET revision=excluded.revision",params![a,x.revision])?;
            event(tx, a, "extension.publish", "", Some(&x.revision))?;
            Ok(json!({"revision":x.revision,"manifest":x.manifest,"blocks":x.blocks}))
        }
        "extension.get" => {
            let x: ExtGet = parse(p)?;
            rev(&x.revision)?;
            let r = match x.revision {
                Some(r) => Some(r),
                None => tx
                    .query_row(
                        "SELECT revision FROM sync_extension_heads WHERE account_id=?1",
                        [a],
                        |r| r.get(0),
                    )
                    .optional()?,
            };
            match r {
                Some(r) => get_manifest(tx, a, "extension", "", &r),
                None => Ok(json!({"revision":null,"manifest":null,"blocks":[]})),
            }
        }
        "key.register" => register_key(tx, a, d, parse(p)?),
        "key.list" => {
            let _: Empty = parse(p)?;
            let mut st=tx.prepare("SELECT d.id,k.public_key,d.public_key,k.archive_signing_key FROM devices d JOIN sync_keys k ON k.device_id=d.id AND k.account_id=d.account_id WHERE d.account_id=?1 ORDER BY d.id")?;
            let keys=st.query_map([a],|r|Ok(json!({"device_id":r.get::<_,String>(0)?,"public_key":r.get::<_,String>(1)?,"signing_key":r.get::<_,String>(2)?,"archive_signing_key":r.get::<_,Option<String>>(3)?})))?.collect::<rusqlite::Result<Vec<_>>>()?;
            Ok(json!({"keys":keys}))
        }
        "key.share" => share_key(tx, a, d, parse(p)?),
        "key.envelopes" => key_page(tx, a, d, parse(p)?),
        _ => Err(ApiError::bad("Unsupported sync operation")),
    }
}
