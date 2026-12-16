use crate::{ApiError, ApiResult, now_ms};
use agrippa_protocol::{Account, Device};
use rusqlite::{Connection, OptionalExtension, params};
use std::{path::Path, sync::Mutex};

pub struct Store {
    pub(crate) connection: Mutex<Connection>,
}
impl Store {
    pub fn open(path: &Path) -> anyhow::Result<Self> {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        {
            if !parent.exists() {
                use std::os::unix::fs::DirBuilderExt;
                std::fs::DirBuilder::new()
                    .recursive(true)
                    .mode(0o700)
                    .create(parent)?;
            }
            // Only use a dedicated state directory: never change an existing directory's permissions.
            anyhow::ensure!(
                std::fs::metadata(parent)?.permissions().mode() & 0o077 == 0,
                "database parent must be private (0700); use a dedicated state directory"
            );
        }
        if let Ok(metadata) = std::fs::symlink_metadata(path) {
            anyhow::ensure!(
                metadata.is_file() && !metadata.file_type().is_symlink(),
                "database must be a regular file, not a symlink"
            );
        }
        let mut options = std::fs::OpenOptions::new();
        options.read(true).write(true).create(true).mode(0o600);
        let file = options.open(path)?;
        anyhow::ensure!(
            file.metadata()?.is_file(),
            "database must be a regular file"
        );
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
        // POSIX record locks are process-scoped: closing any descriptor for this
        // inode after SQLite locks it can release SQLite's locks. Finish and close
        // the validation descriptor before opening the SQLite connection.
        drop(file);
        let conn = Connection::open(path)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
            CREATE TABLE IF NOT EXISTS accounts (
                id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sessions (
                digest TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                expires_at_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS sessions_account ON sessions(account_id);
            CREATE TABLE IF NOT EXISTS challenges (
                challenge TEXT PRIMARY KEY, session_digest TEXT NOT NULL REFERENCES sessions(digest) ON DELETE CASCADE,
                account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, expires_at_ms INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS devices (
                id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                name TEXT NOT NULL, platform TEXT NOT NULL, public_key TEXT NOT NULL, last_seen_ms INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS devices_account ON devices(account_id);
            CREATE TABLE IF NOT EXISTS device_claims (
                id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
                public_key TEXT NOT NULL
            );
            INSERT OR IGNORE INTO device_claims(id,account_id,public_key) SELECT id,account_id,public_key FROM devices;")?;
        crate::sync::migrate(&conn)?;
        Ok(Self {
            connection: Mutex::new(conn),
        })
    }
}
impl From<rusqlite::Error> for ApiError {
    fn from(_: rusqlite::Error) -> Self {
        Self::internal()
    }
}

#[derive(Clone)]
pub struct Session {
    pub digest: String,
    pub account: Account,
    pub expires_at_ms: u64,
}
pub fn session(conn: &Connection, digest: &str) -> ApiResult<Session> {
    conn.query_row("SELECT a.id,a.username,s.expires_at_ms FROM sessions s JOIN accounts a ON a.id=s.account_id WHERE s.digest=?1 AND s.expires_at_ms>?2", params![digest, now_ms()], |r| Ok(Session { digest: digest.into(), account: Account { id:r.get(0)?,username:r.get(1)? }, expires_at_ms:r.get(2)? })).optional()?.ok_or_else(ApiError::unauthorized)
}
pub fn device(conn: &Connection, owner: &str, id: &str) -> ApiResult<Device> {
    conn.query_row("SELECT id,name,platform,public_key,last_seen_ms FROM devices WHERE account_id=?1 AND id=?2", params![owner,id], row_device).optional()?.ok_or_else(ApiError::unavailable)
}
fn row_device(r: &rusqlite::Row<'_>) -> rusqlite::Result<Device> {
    Ok(Device {
        id: r.get(0)?,
        name: r.get(1)?,
        platform: r.get(2)?,
        public_key: r.get(3)?,
        online: false,
        chat_available: false,
        chat_public_key: None,
        last_seen_ms: r.get(4)?,
    })
}
pub fn devices(conn: &Connection, owner: &str) -> ApiResult<Vec<Device>> {
    let mut stmt = conn.prepare("SELECT id,name,platform,public_key,last_seen_ms FROM devices WHERE account_id=?1 ORDER BY name,id")?;
    Ok(stmt
        .query_map([owner], row_device)?
        .collect::<rusqlite::Result<Vec<_>>>()?)
}
