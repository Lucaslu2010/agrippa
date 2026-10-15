//! The GAP bus: a WebSocket relay. It routes on the cleartext header and never
//! holds the key, so it cannot read any payload it forwards.

use anyhow::{Context, Result};
use futures_util::{SinkExt, StreamExt};
use gap::{Frame, Key, Kind, derive_key, verify_registration_proof};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, mpsc};
use tokio_tungstenite::tungstenite::Message;

#[derive(Clone)]
struct Peer {
    out: mpsc::UnboundedSender<Message>,
    caps: Vec<String>,
    conversations: HashSet<String>,
}

type Registry = Arc<Mutex<HashMap<String, Peer>>>;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredFrame {
    recipient: String,
    frame: Frame,
}

#[derive(Debug)]
struct Backlog {
    path: PathBuf,
    frames: Vec<StoredFrame>,
    ids: HashSet<String>,
}

impl Backlog {
    fn open(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        let frames: Vec<StoredFrame> = if path.exists() {
            let bytes = std::fs::read(&path)?;
            if bytes.is_empty() {
                Vec::new()
            } else {
                serde_json::from_slice(&bytes)?
            }
        } else {
            Vec::new()
        };
        let ids = frames.iter().map(|entry| entry.frame.id.clone()).collect();
        Ok(Self { path, frames, ids })
    }

    fn insert(&mut self, recipient: String, frame: Frame) -> Result<bool> {
        if !self.ids.insert(frame.id.clone()) {
            return Ok(false);
        }
        self.frames.push(StoredFrame { recipient, frame });
        self.flush()?;
        Ok(true)
    }

    fn remove(&mut self, recipient: &str, frame_id: &str) -> Result<bool> {
        let before = self.frames.len();
        self.frames
            .retain(|entry| !(entry.recipient == recipient && entry.frame.id == frame_id));
        if self.frames.len() == before {
            return Ok(false);
        }
        self.ids.remove(frame_id);
        self.flush()?;
        Ok(true)
    }

    fn for_recipient(&self, recipient: &str) -> Vec<Frame> {
        self.frames
            .iter()
            .filter(|entry| entry.recipient == recipient)
            .map(|entry| entry.frame.clone())
            .collect()
    }

    fn flush(&self) -> Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let temporary = temporary_path(&self.path);
        std::fs::write(&temporary, serde_json::to_vec_pretty(&self.frames)?)?;
        std::fs::rename(temporary, &self.path)?;
        Ok(())
    }
}

type DurableBacklog = Arc<Mutex<Backlog>>;

/// Conversation events are retained separately from the delivery queue. An
/// acknowledgement only means one client received a frame; it must never
/// erase history needed by a client that subscribes later.
#[derive(Debug)]
struct ConversationArchive {
    path: PathBuf,
    frames: Vec<Frame>,
    ids: HashSet<String>,
}

impl ConversationArchive {
    fn open(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        let frames: Vec<Frame> = if path.exists() {
            let bytes = std::fs::read(&path)?;
            if bytes.is_empty() {
                Vec::new()
            } else {
                serde_json::from_slice(&bytes)?
            }
        } else {
            Vec::new()
        };
        let ids = frames.iter().map(|frame| frame.id.clone()).collect();
        Ok(Self { path, frames, ids })
    }

    fn insert(&mut self, frame: Frame) -> Result<bool> {
        if !self.ids.insert(frame.id.clone()) {
            return Ok(false);
        }
        self.frames.push(frame);
        // Bound retained conversational telemetry. Clients store their own
        // complete view; this is the relay's reconnect window, not an
        // unbounded archive service.
        const MAX_EVENTS: usize = 10_000;
        if self.frames.len() > MAX_EVENTS {
            let excess = self.frames.len() - MAX_EVENTS;
            for expired in self.frames.drain(..excess) {
                self.ids.remove(&expired.id);
            }
        }
        self.flush()?;
        Ok(true)
    }

    fn assign_sequence(&self, frame: &mut Frame) {
        if frame.sequence.is_some() {
            return;
        }
        let Some(conversation_id) = frame.conversation_id.as_ref() else {
            return;
        };
        let next = self
            .frames
            .iter()
            .filter_map(|stored| {
                (stored.conversation_id.as_ref() == Some(conversation_id))
                    .then_some(stored.sequence.unwrap_or(0))
            })
            .max()
            .unwrap_or(0)
            .saturating_add(1);
        frame.sequence = Some(next);
    }

    fn after(&self, conversation_id: &str, sequence: u64) -> Vec<Frame> {
        self.frames
            .iter()
            .filter(|frame| {
                frame.conversation_id.as_ref().map(|id| id.0.as_str()) == Some(conversation_id)
                    && frame.sequence.unwrap_or(0) > sequence
            })
            .cloned()
            .collect()
    }

    fn flush(&self) -> Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let temporary = temporary_path(&self.path);
        std::fs::write(&temporary, serde_json::to_vec_pretty(&self.frames)?)?;
        std::fs::rename(temporary, &self.path)?;
        Ok(())
    }
}

type DurableArchive = Arc<Mutex<ConversationArchive>>;

#[tokio::main]
async fn main() -> Result<()> {
    let bind = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "0.0.0.0:9500".into());
    let listener = TcpListener::bind(&bind).await?;
    println!("gap-bus listening on {bind}");

    let registry: Registry = Default::default();
    let backlog_path = std::env::var("GUARDIAN_BUS_STATE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| PathBuf::from("guardian-gap-backlog.json"));
    let backlog = Arc::new(Mutex::new(Backlog::open(&backlog_path)?));
    let archive_path = backlog_path.with_file_name(format!(
        "{}.conversations",
        backlog_path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("guardian-gap-backlog.json")
    ));
    let archive = Arc::new(Mutex::new(ConversationArchive::open(&archive_path)?));
    let auth_key = std::env::var("GUARDIAN_KEY")
        .map(|passphrase| derive_key(&passphrase))
        .context("GUARDIAN_KEY must be set")?;
    println!("gap-bus durable backlog: {}", backlog_path.display());
    println!("gap-bus conversation archive: {}", archive_path.display());
    while let Ok((sock, addr)) = listener.accept().await {
        let registry = registry.clone();
        let backlog = backlog.clone();
        let archive = archive.clone();
        tokio::spawn(async move {
            if let Err(e) = serve(sock, registry, backlog, archive, auth_key).await {
                eprintln!("{addr}: {e}");
            }
        });
    }
    Ok(())
}

async fn serve(
    sock: TcpStream,
    registry: Registry,
    backlog: DurableBacklog,
    archive: DurableArchive,
    auth_key: Key,
) -> Result<()> {
    let ws = tokio_tungstenite::accept_async(sock).await?;
    let (mut sink, mut stream) = ws.split();

    // First frame must be Register — it's how we learn the id to route to.
    let first = match stream.next().await {
        Some(Ok(Message::Text(t))) => serde_json::from_str::<Frame>(&t)?,
        _ => return Ok(()),
    };
    if first.kind != Kind::Register {
        return Ok(());
    }
    let id = first.from.clone();
    let caps = first.caps.clone();
    if !registration_is_valid(&first, &auth_key) {
        eprintln!("reject unauthenticated registration from {id}");
        return Ok(());
    }
    let (out, mut rx) = mpsc::unbounded_channel();
    let mut peers = registry.lock().await;
    if peers.contains_key(&id) {
        eprintln!("reject duplicate active registration from {id}");
        return Ok(());
    }
    peers.insert(
        id.clone(),
        Peer {
            out,
            caps: caps.clone(),
            conversations: HashSet::new(),
        },
    );
    drop(peers);
    println!("+ {id} {caps:?}");

    let replay = backlog.lock().await.for_recipient(&id);
    if !replay.is_empty() {
        println!("  replay {} durable frame(s) to {id}", replay.len());
        let peer = registry.lock().await.get(&id).cloned();
        if let Some(peer) = peer {
            for frame in replay {
                if let Ok(raw) = serde_json::to_string(&frame) {
                    let _ = peer.out.send(Message::Text(raw));
                }
            }
        }
    }

    let writer = tokio::spawn(async move {
        while let Some(m) = rx.recv().await {
            if sink.send(m).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(msg)) = stream.next().await {
        let Message::Text(txt) = msg else { continue };
        let Ok(mut frame) = serde_json::from_str::<Frame>(&txt) else {
            continue;
        };
        if frame.kind == Kind::DeliveryAck {
            if let Some(frame_id) = frame.reply_to.as_deref()
                && let Err(error) = backlog.lock().await.remove(&id, frame_id)
            {
                eprintln!("  backlog ack {id}/{frame_id}: {error}");
            }
            continue;
        }
        if matches!(
            frame.kind,
            Kind::SubscribeConversation | Kind::SyncConversation
        ) && frame.to == "bus"
        {
            if let Some(conversation_id) = frame.conversation_id.as_ref() {
                let cursor = frame.sequence.unwrap_or(0);
                let replay = archive.lock().await.after(&conversation_id.0, cursor);
                if let Some(peer) = registry.lock().await.get_mut(&id) {
                    peer.conversations.insert(conversation_id.0.clone());
                    for replayed in replay {
                        if let Ok(raw) = serde_json::to_string(&replayed) {
                            let _ = peer.out.send(Message::Text(raw));
                        }
                    }
                }
            }
            continue;
        }
        if frame.kind == Kind::ConversationEvent && frame.to == "bus" {
            if frame.conversation_id.is_none()
                || frame.event_id.is_none()
                || frame.sequence.is_none()
            {
                eprintln!("  reject conversation event from {id}: missing durable metadata");
                continue;
            }
            if let Err(error) = archive.lock().await.insert(frame.clone()) {
                eprintln!("  archive conversation event {}: {error}", frame.id);
                continue;
            }
            route_conversation(&registry, &id, &frame).await;
            continue;
        }
        // Agent task lifecycle frames are also durable conversation history.
        // The relay only assigns cleartext ordering metadata and stores the
        // sealed body; it cannot inspect task output.
        if frame.conversation_id.is_some()
            && matches!(
                frame.kind,
                Kind::TaskSend
                    | Kind::TaskAccept
                    | Kind::TaskStatus
                    | Kind::TaskProgress
                    | Kind::TaskResult
                    | Kind::TaskCancel
                    | Kind::TaskContinue
            )
        {
            let mut archive = archive.lock().await;
            archive.assign_sequence(&mut frame);
            if let Err(error) = archive.insert(frame.clone()) {
                eprintln!("  archive task frame {}: {error}", frame.id);
            }
        }
        let raw = match serde_json::to_string(&frame) {
            Ok(raw) => raw,
            Err(_) => continue,
        };
        route(&registry, &backlog, &id, &frame, raw).await;
    }

    registry.lock().await.remove(&id);
    writer.abort();
    println!("- {id}");
    Ok(())
}

async fn route_conversation(registry: &Registry, from: &str, frame: &Frame) {
    let Some(conversation_id) = frame.conversation_id.as_ref() else {
        return;
    };
    let raw = match serde_json::to_string(frame) {
        Ok(raw) => raw,
        Err(_) => return,
    };
    let peers = registry.lock().await;
    for (peer_id, peer) in peers.iter() {
        if peer_id != from && peer.conversations.contains(&conversation_id.0) {
            let _ = peer.out.send(Message::Text(raw.clone()));
        }
    }
}

async fn route(
    registry: &Registry,
    backlog: &DurableBacklog,
    from: &str,
    frame: &Frame,
    raw: String,
) {
    let peers = registry.lock().await;
    let msg = Message::Text(raw);

    let targets: Vec<&Peer> = match frame.to.as_str() {
        "bus" => return,
        "all" => peers
            .iter()
            .filter(|(k, _)| *k != from)
            .map(|(_, p)| p)
            .collect(),
        t => match t.strip_prefix("cap:") {
            Some(cap) => peers
                .iter()
                .filter(|(k, p)| *k != from && p.caps.iter().any(|c| c == cap))
                .map(|(_, p)| p)
                .collect(),
            None => peers.get(t).into_iter().collect(),
        },
    };

    if targets.is_empty() {
        eprintln!("  no route: {from} -> {}", frame.to);
    }
    for p in targets {
        let _ = p.out.send(msg.clone());
    }

    // Direct frames are durable until the named recipient acknowledges them.
    // Broadcast and capability routes are intentionally transient because
    // their recipient set is not stable while devices are offline.
    if frame.to != "bus"
        && frame.to != "all"
        && !frame.to.starts_with("cap:")
        && frame.kind != Kind::Register
        && let Err(error) = backlog.lock().await.insert(frame.to.clone(), frame.clone())
    {
        eprintln!("  persist {} -> {}: {error}", frame.id, frame.to);
    }
}

fn temporary_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{}.tmp", std::process::id()));
    path.with_file_name(name)
}

fn registration_is_valid(frame: &Frame, key: &Key) -> bool {
    if frame.kind != Kind::Register {
        return false;
    }
    frame
        .auth
        .as_deref()
        .is_some_and(|proof| verify_registration_proof(key, &frame.from, &frame.caps, proof))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "guardian-gap-backlog-{name}-{}-{}.json",
            std::process::id(),
            uuid::Uuid::new_v4()
        ))
    }

    #[test]
    fn backlog_persists_deduplicates_replays_and_acknowledges() {
        let path = path("roundtrip");
        let key = gap::derive_key("test");
        let frame = Frame::new(
            "hub-a",
            "agent-a",
            Kind::TaskSend,
            &serde_json::json!({"secret": "sealed"}),
            &key,
        )
        .unwrap();

        let mut backlog = Backlog::open(&path).unwrap();
        assert!(backlog.insert("agent-a".into(), frame.clone()).unwrap());
        assert!(!backlog.insert("agent-a".into(), frame.clone()).unwrap());

        let mut reopened = Backlog::open(&path).unwrap();
        let replay = reopened.for_recipient("agent-a");
        assert_eq!(replay.len(), 1);
        assert_eq!(replay[0].id, frame.id);
        assert!(reopened.remove("agent-a", &frame.id).unwrap());
        assert!(reopened.for_recipient("agent-a").is_empty());
        assert!(
            Backlog::open(&path)
                .unwrap()
                .for_recipient("agent-a")
                .is_empty()
        );

        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn conversation_archive_survives_acknowledgements_and_replays_by_cursor() {
        let path = path("conversation");
        let key = gap::derive_key("test");
        let conversation_id = gap::ConversationId::new();
        let mut first = Frame::new(
            "agent",
            "hub-old",
            Kind::TaskResult,
            &serde_json::json!({"ok": true}),
            &key,
        )
        .unwrap()
        .with_conversation(conversation_id.clone());
        let mut archive = ConversationArchive::open(&path).unwrap();
        archive.assign_sequence(&mut first);
        assert_eq!(first.sequence, Some(1));
        assert!(archive.insert(first.clone()).unwrap());
        drop(archive);
        let archive = ConversationArchive::open(&path).unwrap();
        assert_eq!(archive.after(&conversation_id.0, 0)[0].id, first.id);
        assert!(archive.after(&conversation_id.0, 1).is_empty());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn registration_rejects_guessed_ids_and_modified_capabilities() {
        let key = gap::derive_key("test");
        let mut frame = Frame::new(
            "device-a",
            "bus",
            Kind::Register,
            &serde_json::json!({}),
            &key,
        )
        .unwrap();
        frame.caps = vec!["client".into()];
        frame.auth = Some(gap::registration_proof(&key, &frame.from, &frame.caps));
        assert!(registration_is_valid(&frame, &key));
        frame.from = "device-b".into();
        assert!(!registration_is_valid(&frame, &key));
        frame.from = "device-a".into();
        frame.caps.push("exec".into());
        assert!(!registration_is_valid(&frame, &key));
    }

    #[tokio::test]
    async fn authenticated_offline_delivery_replays_after_recipient_reconnects() {
        let key = gap::derive_key("integration-secret");
        let backlog_path = path("integration-backlog");
        let archive_path = path("integration-archive");
        let registry: Registry = Default::default();
        let backlog = Arc::new(Mutex::new(Backlog::open(&backlog_path).unwrap()));
        let archive = Arc::new(Mutex::new(
            ConversationArchive::open(&archive_path).unwrap(),
        ));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server_registry = registry.clone();
        let server_backlog = backlog.clone();
        let server_archive = archive.clone();
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (socket, _) = listener.accept().await.unwrap();
                serve(
                    socket,
                    server_registry.clone(),
                    server_backlog.clone(),
                    server_archive.clone(),
                    key,
                )
                .await
                .unwrap();
            }
        });
        let url = format!("ws://{address}");
        let conversation_id = gap::ConversationId::new();
        {
            let (sender, _receiver) = gap::connect(&url, "sender", &key, &["client"])
                .await
                .unwrap();
            let frame = Frame::new(
                "sender",
                "receiver",
                Kind::TaskSend,
                &serde_json::json!({"prompt": "persist me"}),
                &key,
            )
            .unwrap();
            sender
                .send_frame(frame.with_conversation(conversation_id.clone()))
                .await
                .unwrap();
            let continuation = Frame::new(
                "sender",
                "receiver",
                Kind::TaskContinue,
                &serde_json::json!({"prompt": "continue me"}),
                &key,
            )
            .unwrap()
            .with_conversation(conversation_id.clone());
            sender.send_frame(continuation).await.unwrap();
        }
        let (receiver, mut incoming) = gap::connect(&url, "receiver", &key, &["agent"])
            .await
            .unwrap();
        for (kind, prompt) in [
            (Kind::TaskSend, "persist me"),
            (Kind::TaskContinue, "continue me"),
        ] {
            let replayed = tokio::time::timeout(std::time::Duration::from_secs(2), incoming.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
            assert_eq!(replayed.0.kind, kind);
            assert_eq!(replayed.0.from, "sender");
            assert_eq!(replayed.1["prompt"], prompt);
        }
        let sync = Frame::new(
            "receiver",
            "bus",
            Kind::SyncConversation,
            &serde_json::json!({}),
            &key,
        )
        .unwrap()
        .with_conversation(conversation_id)
        .with_sequence(0);
        receiver.send_frame(sync).await.unwrap();
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(2), incoming.next())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .0
                .kind,
            Kind::TaskSend
        );
        server.abort();
        let _ = std::fs::remove_file(backlog_path);
        let _ = std::fs::remove_file(archive_path);
    }
}
