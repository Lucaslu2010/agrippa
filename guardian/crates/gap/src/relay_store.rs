//! Bounded transactional relay retention. The connection lives on one blocking
//! worker, not behind an async mutex. Delivery ACKs never delete history.
use crate::{Frame, Kind, MAX_FRAME_BYTES, PROTOCOL_VERSION, WireEnvelope};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use std::path::{Path, PathBuf};
use tokio::sync::{mpsc, oneshot};

pub const MAX_RECORDS: u64 = 10_000;
pub const MAX_STORE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_DATABASE_BYTES: u64 = 128 * 1024 * 1024;
pub const PAGE_SIZE: usize = 16;
/// Includes conservative delivery-envelope overhead for every page record.
pub const REPLAY_PAGE_BYTES: usize = MAX_FRAME_BYTES + 1024;

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub records: u64,
    pub bytes: u64,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            records: MAX_RECORDS,
            bytes: MAX_STORE_BYTES,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Retained {
    pub delivery_cursor: u64,
    pub envelope: WireEnvelope,
}
#[derive(Debug, Clone, Copy)]
pub struct HighWater {
    pub delivery: u64,
    pub archive: u64,
}
#[derive(Debug, Clone)]
pub enum Replay {
    Delivery { recipient: String },
    Conversation { conversation: String },
}

enum Command {
    Insert(Box<Frame>, oneshot::Sender<Result<WireEnvelope>>),
    Ack(String, String, oneshot::Sender<Result<bool>>),
    HighWater(oneshot::Sender<Result<HighWater>>),
    Page(Replay, u64, u64, oneshot::Sender<Result<Vec<Retained>>>),
}
#[derive(Clone)]
pub struct RelayStore {
    commands: mpsc::Sender<Command>,
}
impl RelayStore {
    pub async fn open(path: PathBuf) -> Result<Self> {
        Self::open_with_limits(path, Limits::default()).await
    }
    pub async fn open_with_limits(path: PathBuf, limits: Limits) -> Result<Self> {
        ensure!(
            limits.records <= MAX_RECORDS && limits.bytes <= MAX_STORE_BYTES,
            "invalid retention limits"
        );
        let (commands, mut receiver) = mpsc::channel(32);
        let (ready, initialized) = oneshot::channel();
        std::thread::Builder::new()
            .name("gap-relay-sqlite".into())
            .spawn(move || {
                let db = Database::open(&path, limits);
                let mut db = match db {
                    Ok(db) => {
                        let _ = ready.send(Ok(()));
                        db
                    }
                    Err(e) => {
                        let _ = ready.send(Err(e));
                        return;
                    }
                };
                while let Some(command) = receiver.blocking_recv() {
                    match command {
                        Command::Insert(frame, reply) => {
                            let _ = reply.send(db.insert(&frame));
                        }
                        Command::Ack(recipient, id, reply) => {
                            let _ = reply.send(db.ack(&recipient, &id));
                        }
                        Command::HighWater(reply) => {
                            let _ = reply.send(db.high_water());
                        }
                        Command::Page(replay, after, through, reply) => {
                            let _ = reply.send(db.page(&replay, after, through));
                        }
                    }
                }
            })?;
        initialized
            .await
            .context("relay DB worker failed during startup")??;
        Ok(Self { commands })
    }
    pub async fn insert(&self, frame: Frame) -> Result<WireEnvelope> {
        let (tx, rx) = oneshot::channel();
        self.commands
            .send(Command::Insert(Box::new(frame), tx))
            .await
            .context("relay DB worker stopped")?;
        rx.await.context("relay DB insert interrupted")?
    }
    pub async fn ack(&self, recipient: &str, id: &str) -> Result<bool> {
        let (tx, rx) = oneshot::channel();
        self.commands
            .send(Command::Ack(recipient.into(), id.into(), tx))
            .await
            .context("relay DB worker stopped")?;
        rx.await.context("relay DB ACK interrupted")?
    }
    pub async fn high_water(&self) -> Result<HighWater> {
        let (tx, rx) = oneshot::channel();
        self.commands
            .send(Command::HighWater(tx))
            .await
            .context("relay DB worker stopped")?;
        rx.await.context("relay DB high water interrupted")?
    }
    pub async fn page(&self, replay: Replay, after: u64, through: u64) -> Result<Vec<Retained>> {
        let (tx, rx) = oneshot::channel();
        self.commands
            .send(Command::Page(replay, after, through, tx))
            .await
            .context("relay DB worker stopped")?;
        rx.await.context("relay DB replay interrupted")?
    }
}

fn sql_u64(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<u64> {
    let value: i64 = row.get(index)?;
    u64::try_from(value).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(
            index,
            rusqlite::types::Type::Integer,
            Box::new(e),
        )
    })
}
fn sql_optional_u64(row: &rusqlite::Row<'_>, index: usize) -> rusqlite::Result<Option<u64>> {
    let value: Option<i64> = row.get(index)?;
    value
        .map(|v| {
            u64::try_from(v).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    index,
                    rusqlite::types::Type::Integer,
                    Box::new(e),
                )
            })
        })
        .transpose()
}

struct Database {
    connection: Connection,
    limits: Limits,
}
fn sidecar(path: &Path, suffix: &str) -> PathBuf {
    let mut s = path.as_os_str().to_os_string();
    s.push(suffix);
    s.into()
}
impl Database {
    fn open(path: &Path, limits: Limits) -> Result<Self> {
        crate::check_private_parent(path)?;
        for file in [
            path.to_path_buf(),
            sidecar(path, "-wal"),
            sidecar(path, "-shm"),
            sidecar(path, "-journal"),
        ] {
            if crate::ensure_private_file(&file)? {
                ensure!(
                    std::fs::metadata(&file)?.len() <= MAX_DATABASE_BYTES,
                    "relay SQLite state exceeds bounded startup size; preserve it and inspect offline"
                );
            }
        }
        // All validation descriptors are closed BEFORE Connection::open. Never
        // run ensure_private_file on the live DB inode (POSIX lock semantics).
        crate::prepare_private_database(path)?;
        let connection = Connection::open(path)?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        let version: i64 = connection.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        let tables: i64 = connection.query_row(
            "SELECT count(*) FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'",
            [],
            |r| r.get(0),
        )?;
        ensure!(
            version == 2 || (version == 0 && tables == 0),
            "unsupported relay state schema; preserve legacy state and migrate explicitly"
        );
        connection.execute_batch("PRAGMA page_size=4096; PRAGMA max_page_count=32768;
            PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
            PRAGMA wal_autocheckpoint=128; PRAGMA journal_size_limit=8388608;
            CREATE TABLE IF NOT EXISTS delivery (
                cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
                recipient TEXT NOT NULL, raw BLOB NOT NULL, size INTEGER NOT NULL CHECK(size=length(raw))
            );
            CREATE INDEX IF NOT EXISTS delivery_recipient_cursor ON delivery(recipient,cursor);
            CREATE TABLE IF NOT EXISTS archive (
                cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
                conversation TEXT NOT NULL, raw BLOB NOT NULL, size INTEGER NOT NULL CHECK(size=length(raw))
            );
            CREATE INDEX IF NOT EXISTS archive_conversation_cursor ON archive(conversation,cursor);
            PRAGMA user_version=2;")?;
        let db = Self { connection, limits };
        for table in ["delivery", "archive"] {
            db.validate_capacity(table)?;
        }
        Ok(db)
    }
    fn validate_capacity(&self, table: &str) -> Result<()> {
        // Read at most 10,001 small metadata rows, never deserialize an unbounded
        // JSON file or load retained ciphertexts just to check startup quotas.
        let sql = format!(
            "SELECT count(*),coalesce(sum(length(raw)),0),coalesce(max(length(raw)),0),coalesce(sum(size != length(raw)),0) FROM (SELECT raw,size FROM {table} LIMIT 10001)"
        );
        let (count, bytes, max, invalid): (u64, u64, u64, u64) =
            self.connection.query_row(&sql, [], |r| {
                Ok((
                    sql_u64(r, 0)?,
                    sql_u64(r, 1)?,
                    sql_u64(r, 2)?,
                    sql_u64(r, 3)?,
                ))
            })?;
        ensure!(
            count <= self.limits.records
                && bytes <= self.limits.bytes
                && max <= MAX_FRAME_BYTES as u64
                && invalid == 0,
            "relay {table} exceeds startup retention limits or is corrupt; preserve state and inspect offline"
        );
        Ok(())
    }
    fn insert(&mut self, frame: &Frame) -> Result<WireEnvelope> {
        ensure!(
            frame.protocol_version == PROTOCOL_VERSION,
            "relay requires v2 frames"
        );
        let raw = serde_json::to_vec(frame)?;
        ensure!(raw.len() <= MAX_FRAME_BYTES, "frame exceeds 2 MiB");
        let direct = frame.to != "bus" && frame.to != "all" && !frame.to.starts_with("cap:");
        let archive = frame.conversation_id.is_some()
            && matches!(
                frame.kind,
                Kind::ConversationEvent
                    | Kind::TaskSend
                    | Kind::TaskAccept
                    | Kind::TaskStatus
                    | Kind::TaskProgress
                    | Kind::TaskResult
                    | Kind::TaskCancel
                    | Kind::TaskContinue
            );
        let tx = self
            .connection
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut cursor = None;
        if archive {
            cursor = Some(insert_record(
                &tx,
                "archive",
                "conversation",
                &frame.conversation_id.as_ref().unwrap().0,
                &frame.id,
                &raw,
                self.limits,
            )?);
        }
        if direct {
            insert_record(
                &tx,
                "delivery",
                "recipient",
                &frame.to,
                &frame.id,
                &raw,
                self.limits,
            )?;
        }
        tx.commit().context("commit durable relay frame")?;
        Ok(WireEnvelope {
            frame: frame.clone(),
            relay_cursor: cursor,
        })
    }
    fn ack(&mut self, recipient: &str, id: &str) -> Result<bool> {
        let tx = self.connection.transaction()?;
        let removed = tx.execute(
            "DELETE FROM delivery WHERE recipient=?1 AND id=?2",
            params![recipient, id],
        )?;
        tx.commit()?;
        Ok(removed > 0)
    }
    fn high_water(&self) -> Result<HighWater> {
        Ok(HighWater {
            delivery: self.connection.query_row(
                "SELECT coalesce(max(cursor),0) FROM delivery",
                [],
                |r| sql_u64(r, 0),
            )?,
            archive: self.connection.query_row(
                "SELECT coalesce(max(cursor),0) FROM archive",
                [],
                |r| sql_u64(r, 0),
            )?,
        })
    }
    fn page(&self, replay: &Replay, after: u64, through: u64) -> Result<Vec<Retained>> {
        ensure!(
            after <= i64::MAX as u64 && through <= i64::MAX as u64,
            "relay cursor out of range"
        );
        let (sql, target) = match replay {
            Replay::Delivery { recipient } => (
                "SELECT d.cursor,d.raw,a.cursor FROM delivery d LEFT JOIN archive a ON a.id=d.id WHERE d.recipient=?1 AND d.cursor>?2 AND d.cursor<=?3 ORDER BY d.cursor LIMIT 16",
                recipient,
            ),
            Replay::Conversation { conversation } => (
                "SELECT cursor,raw,cursor FROM archive WHERE conversation=?1 AND cursor>?2 AND cursor<=?3 ORDER BY cursor LIMIT 16",
                conversation,
            ),
        };
        let mut statement = self.connection.prepare(sql)?;
        let rows = statement.query_map(
            params![target, i64::try_from(after)?, i64::try_from(through)?],
            |r| {
                Ok((
                    sql_u64(r, 0)?,
                    r.get::<_, Vec<u8>>(1)?,
                    sql_optional_u64(r, 2)?,
                ))
            },
        )?;
        let mut page = Vec::new();
        let mut bytes = 0usize;
        for row in rows {
            let (delivery_cursor, raw, relay_cursor) = row?;
            ensure!(
                raw.len() <= MAX_FRAME_BYTES,
                "corrupt oversized stored frame"
            );
            // The outer envelope is <128 bytes. Keeping a page's serialized
            // byte bound lets the relay reserve its global budget BEFORE query.
            let record_bytes = raw.len() + 128;
            if !page.is_empty() && bytes + record_bytes > REPLAY_PAGE_BYTES {
                break;
            }
            bytes += record_bytes;
            let frame: Frame = serde_json::from_slice(&raw)?;
            ensure!(
                frame.protocol_version == PROTOCOL_VERSION,
                "stored legacy frame; do not replay without explicit migration"
            );
            page.push(Retained {
                delivery_cursor,
                envelope: WireEnvelope {
                    frame,
                    relay_cursor,
                },
            });
        }
        Ok(page)
    }
}
fn insert_record(
    tx: &Transaction<'_>,
    table: &str,
    target_column: &str,
    target: &str,
    id: &str,
    raw: &[u8],
    limits: Limits,
) -> Result<u64> {
    let existing: Option<(u64, Vec<u8>, String)> = tx
        .query_row(
            &format!("SELECT cursor,raw,{target_column} FROM {table} WHERE id=?1"),
            [id],
            |r| Ok((sql_u64(r, 0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    if let Some((cursor, prior, prior_target)) = existing {
        ensure!(
            prior == raw && prior_target == target,
            "conflicting frame id already retained"
        );
        return Ok(cursor);
    }
    let (count, bytes): (u64, u64) = tx.query_row(
        &format!("SELECT count(*),coalesce(sum(size),0) FROM {table}"),
        [],
        |r| Ok((sql_u64(r, 0)?, sql_u64(r, 1)?)),
    )?;
    if count >= limits.records || bytes.saturating_add(raw.len() as u64) > limits.bytes {
        bail!(
            "relay {table} capacity exhausted; durable frame rejected (not confirmed or evicted)"
        );
    }
    tx.execute(
        &format!("INSERT INTO {table}(id,{target_column},raw,size) VALUES(?1,?2,?3,?4)"),
        params![id, target, raw, i64::try_from(raw.len())?],
    )?;
    Ok(tx.last_insert_rowid() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn path() -> PathBuf {
        let directory = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("gap-sqlite-{}", uuid::Uuid::new_v4()));
        crate::ensure_private_dir(&directory).unwrap();
        directory.join("relay.sqlite3")
    }
    fn frame(n: u64) -> Frame {
        crate::Frame::draft(
            "sender",
            "receiver",
            Kind::TaskSend,
            &serde_json::json!({"n":n}),
        )
        .with_conversation(crate::ConversationId("conversation".into()))
        .with_task(crate::TaskId(n.to_string()))
        .with_sequence(77)
        .seal(&[3; 32])
        .unwrap()
    }
    #[tokio::test]
    async fn committed_delivery_restarts_ack_does_not_remove_archive_and_cursor_is_separate() {
        let path = path();
        let frame = frame(0);
        let store = RelayStore::open(path.clone()).await.unwrap();
        let envelope = store.insert(frame.clone()).await.unwrap();
        assert_eq!(envelope.frame.sequence, Some(77));
        assert_eq!(envelope.relay_cursor, Some(1));
        assert_eq!(
            store.insert(frame.clone()).await.unwrap().relay_cursor,
            Some(1)
        );
        let second = RelayStore::open(path.clone()).await.unwrap();
        assert_eq!(
            second
                .page(
                    Replay::Delivery {
                        recipient: "receiver".into()
                    },
                    0,
                    10
                )
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(!second.ack("other", &frame.id).await.unwrap());
        assert!(second.ack("receiver", &frame.id).await.unwrap());
        assert!(
            second
                .page(
                    Replay::Delivery {
                        recipient: "receiver".into()
                    },
                    0,
                    10
                )
                .await
                .unwrap()
                .is_empty()
        );
        let history = second
            .page(
                Replay::Conversation {
                    conversation: "conversation".into(),
                },
                0,
                10,
            )
            .await
            .unwrap();
        assert_eq!(history.len(), 1);
        assert_eq!(
            history[0].envelope.frame.open_body(&[3; 32]).unwrap()["n"],
            0
        );
        drop(second);
        drop(store);
    }
    #[tokio::test]
    async fn count_and_byte_caps_reject_atomically_without_evicting_or_partial_commit() {
        for limits in [
            Limits {
                records: 1,
                bytes: MAX_STORE_BYTES,
            },
            Limits {
                records: 100,
                bytes: serde_json::to_vec(&frame(0)).unwrap().len() as u64 + 10,
            },
        ] {
            let path = path();
            let store = RelayStore::open_with_limits(path.clone(), limits)
                .await
                .unwrap();
            let first = frame(0);
            store.insert(first.clone()).await.unwrap();
            assert!(store.insert(frame(1)).await.is_err());
            assert_eq!(store.high_water().await.unwrap().delivery, 1);
            assert_eq!(store.high_water().await.unwrap().archive, 1);
            assert!(store.ack("receiver", &first.id).await.unwrap());
            // Archive remains full: no new delivery can partially commit.
            assert!(store.insert(frame(2)).await.is_err());
            assert!(
                store
                    .page(
                        Replay::Delivery {
                            recipient: "receiver".into()
                        },
                        0,
                        100
                    )
                    .await
                    .unwrap()
                    .is_empty()
            );
        }
    }
    #[tokio::test]
    async fn full_delivery_rolls_back_new_archive_and_delivery_only_has_no_archive_cursor() {
        let path = path();
        let store = RelayStore::open_with_limits(
            path,
            Limits {
                records: 1,
                bytes: MAX_STORE_BYTES,
            },
        )
        .await
        .unwrap();
        let direct = Frame::new(
            "sender",
            "receiver",
            Kind::Status,
            &serde_json::json!({}),
            &[3; 32],
        )
        .unwrap();
        assert_eq!(store.insert(direct).await.unwrap().relay_cursor, None);
        assert!(store.insert(frame(1)).await.is_err());
        let water = store.high_water().await.unwrap();
        assert_eq!(water.delivery, 1);
        assert_eq!(water.archive, 0);
    }

    #[test]
    fn bounded_startup_refuses_excess_or_legacy_database() {
        let path = path();
        let mut db = Database::open(&path, Limits::default()).unwrap();
        db.insert(&frame(0)).unwrap();
        db.insert(&frame(1)).unwrap();
        drop(db);
        assert!(
            Database::open(
                &path,
                Limits {
                    records: 1,
                    bytes: MAX_STORE_BYTES
                }
            )
            .is_err()
        );
        let old = path.with_file_name("old.json");
        std::fs::write(&old, b"[]").unwrap();
        assert!(Database::open(&old, Limits::default()).is_err());
    }
    #[cfg(unix)]
    #[test]
    fn sqlite_and_wal_are_private_and_symlink_is_refused() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let path = path();
        let mut db = Database::open(&path, Limits::default()).unwrap();
        db.insert(&frame(0)).unwrap();
        for file in [&path, &sidecar(&path, "-wal"), &sidecar(&path, "-shm")] {
            assert_eq!(
                std::fs::metadata(file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        let link = path.with_file_name("link");
        symlink(&path, &link).unwrap();
        assert!(Database::open(&link, Limits::default()).is_err());
    }
    #[test]
    fn sqlite_independent_process_worker() {
        let Ok(path) = std::env::var("GAP_SQLITE_LOCK_TEST") else {
            return;
        };
        let connection = Connection::open(path).unwrap();
        connection
            .busy_timeout(std::time::Duration::from_millis(100))
            .unwrap();
        let result = connection.execute_batch("BEGIN IMMEDIATE; INSERT INTO delivery(id,recipient,raw,size) VALUES('other','x',X'00',1); COMMIT;");
        assert!(
            result.is_err(),
            "independent writer must stay locked out while parent holds transaction"
        );
    }
    #[test]
    fn independent_process_wal_lock_survives_validation_fd_lifecycle() {
        let path = path();
        let db = Database::open(&path, Limits::default()).unwrap();
        db.connection.execute_batch("BEGIN IMMEDIATE;").unwrap();
        // Repeat the central regression: no extra validation fd may survive open
        // and subsequently close while this write transaction owns POSIX locks.
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "relay_store::tests::sqlite_independent_process_worker",
                "--nocapture",
            ])
            .env("GAP_SQLITE_LOCK_TEST", &path)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        db.connection.execute_batch("ROLLBACK;").unwrap();
        let other = Connection::open(&path).unwrap();
        other.execute_batch("BEGIN IMMEDIATE; ROLLBACK;").unwrap();
    }
}
