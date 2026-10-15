//! GAP — Guardian Agent Protocol.
//!
//! A chat room for agents. Header is cleartext so the bus can route on it;
//! the body is AES-256-GCM sealed, so the bus is a dumb relay that never sees
//! payloads.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use hmac::{Hmac, Mac};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::Message};

pub type Key = [u8; 32];

macro_rules! durable_id {
    ($name:ident) => {
        #[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
        #[serde(transparent)]
        pub struct $name(pub String);

        impl $name {
            pub fn new() -> Self {
                Self(uuid::Uuid::new_v4().to_string())
            }
        }

        impl Default for $name {
            fn default() -> Self {
                Self::new()
            }
        }

        impl std::fmt::Display for $name {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                self.0.fmt(f)
            }
        }
    };
}

durable_id!(ConversationId);
durable_id!(MessageId);
durable_id!(TaskId);
durable_id!(TaskEventId);
durable_id!(WorkspaceId);
durable_id!(ArtifactId);
durable_id!(DeviceId);
durable_id!(SideTaskId);

/// A durable, append-only item in a conversation.  This deliberately keeps
/// the user-visible stream separate from the transport `Frame`: a frame can
/// be retried many times while an event is applied exactly once.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ConversationEvent {
    pub event_id: TaskEventId,
    pub conversation_id: ConversationId,
    pub sequence: u64,
    pub timestamp_ms: u64,
    pub source: String,
    pub kind: ConversationEventKind,
    pub content: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<TaskId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_task_id: Option<SideTaskId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConversationEventKind {
    Message,
    TaskState,
    TaskProgress,
    TaskResult,
    WorkspaceUpdate,
    SideTaskResult,
    System,
}

/// A portable workspace inventory. Paths are always relative slash-separated
/// paths; absolute paths belong only in device-local configuration.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceManifest {
    pub workspace_id: WorkspaceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_identity: Option<String>,
    pub files: Vec<WorkspaceFile>,
    #[serde(default)]
    pub deleted_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceFile {
    pub path: String,
    pub size: u64,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<u32>,
}

/// One resumable piece of a workspace object. `content_sha256` identifies the
/// complete file while `chunk_sha256` verifies this individual payload.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceChunk {
    pub workspace_id: WorkspaceId,
    pub path: String,
    pub content_sha256: String,
    pub chunk_sha256: String,
    pub offset: u64,
    pub total_size: u64,
    pub data_base64: String,
}

/// Metadata for a non-conversational task output. Content is transferred via
/// the workspace/object layer; this record is safe to keep in durable task
/// state and lets any client present logs, screenshots, patches, or reports.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Artifact {
    pub artifact_id: ArtifactId,
    pub name: String,
    pub media_type: String,
    pub size: u64,
    pub sha256: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<TaskId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskState {
    Queued,
    Assigned,
    Accepted,
    Running,
    Waiting,
    Completed,
    Failed,
    Cancelled,
}

impl TaskState {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Completed | Self::Failed | Self::Cancelled)
    }

    pub fn can_transition_to(self, next: Self) -> bool {
        use TaskState::*;
        matches!(
            (self, next),
            (Queued, Assigned)
                | (Queued, Cancelled)
                | (Assigned, Accepted)
                | (Assigned, Cancelled)
                | (Accepted, Running)
                | (Accepted, Cancelled)
                | (Running, Waiting)
                | (Running, Completed)
                | (Running, Failed)
                | (Running, Cancelled)
                | (Waiting, Running)
                | (Waiting, Completed)
                | (Waiting, Failed)
                | (Waiting, Cancelled)
        )
    }
}

/// Group key from a shared passphrase.
///
/// ponytail: fixed salt. Every agent must derive the same key from the same
/// passphrase, so a per-agent random salt is meaningless here — this is a group
/// key, not a stored credential. Rotate by changing the passphrase.
pub fn derive_key(passphrase: &str) -> Key {
    let mut key = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<sha2::Sha256>(
        passphrase.as_bytes(),
        b"guardian-agent-protocol-v1",
        600_000,
        &mut key,
    );
    key
}

/// Separate key domain for synchronized user settings and credential envelopes.
/// It must never be interchangeable with the transport frame key.
pub fn derive_settings_key(passphrase: &str) -> Key {
    let mut key = [0u8; 32];
    pbkdf2::pbkdf2_hmac::<sha2::Sha256>(
        passphrase.as_bytes(),
        b"guardian-settings-sync-v1",
        600_000,
        &mut key,
    );
    key
}

/// Proof used by the relay during the cleartext registration handshake.
///
/// The bus can verify this HMAC without possessing the ability to decrypt
/// frame bodies. It binds the claimed device id and advertised capabilities
/// so an observer cannot simply guess another registered id.
pub fn registration_proof(key: &Key, id: &str, caps: &[String]) -> String {
    let mut mac =
        <Hmac<sha2::Sha256> as Mac>::new_from_slice(key).expect("HMAC accepts 32-byte keys");
    mac.update(b"guardian-register-v1\n");
    mac.update(id.as_bytes());
    mac.update(b"\n");
    for cap in caps {
        mac.update(cap.as_bytes());
        mac.update(b"\n");
    }
    B64.encode(mac.finalize().into_bytes())
}

/// Constant-time verification for the relay's cleartext registration proof.
pub fn verify_registration_proof(key: &Key, id: &str, caps: &[String], proof: &str) -> bool {
    let Ok(proof_bytes) = B64.decode(proof) else {
        return false;
    };
    let mut mac =
        <Hmac<sha2::Sha256> as Mac>::new_from_slice(key).expect("HMAC accepts 32-byte keys");
    mac.update(b"guardian-register-v1\n");
    mac.update(id.as_bytes());
    mac.update(b"\n");
    for cap in caps {
        mac.update(cap.as_bytes());
        mac.update(b"\n");
    }
    mac.verify_slice(&proof_bytes).is_ok()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    /// First frame on every connection: announces id + capabilities.
    Register,
    Ask,
    Answer,
    TaskSend,
    TaskAccept,
    TaskStatus,
    TaskProgress,
    TaskResult,
    TaskCancel,
    TaskContinue,
    SubscribeConversation,
    SyncConversation,
    ConversationEvent,
    WorkspaceManifest,
    WorkspaceRequest,
    WorkspaceChunk,
    WorkspaceApplied,
    SyncWorkspace,
    ArtifactRequest,
    ArtifactChunk,
    SideTaskStart,
    SideTaskMessage,
    SideTaskResult,
    SideTaskStop,
    InspectSideTask,
    ListSideTasks,
    /// Client-facing persistent API operations. These are intentionally
    /// transport-level operations so mobile clients need not embed Hub code.
    ListConversations,
    ListTasks,
    InspectTask,
    ListArtifacts,
    InspectArtifact,
    ListDevices,
    InspectDevice,
    InspectDiagnostics,
    ListModels,
    EnableModel,
    DisableModel,
    ReorderModel,
    RefreshModels,
    ListProviders,
    CreateProvider,
    UpdateProvider,
    PauseProvider,
    DeleteProvider,
    TestProvider,
    ProviderAuthStart,
    ProviderAuthPoll,
    ProviderAuthDisconnect,
    GetSettingsProfile,
    PutSettingsProfile,
    SyncSettingsProfile,
    SendMessage,
    /// Confirms durable receipt of a frame. The relay may remove the matching
    /// frame from its store-and-forward backlog after receiving this.
    DeliveryAck,
    Status,
    Event,
}

/// Cleartext routing header + sealed body.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Frame {
    pub id: String,
    pub from: String,
    /// `"all"`, `"cap:<name>"`, or an agent id.
    pub to: String,
    pub kind: Kind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<ConversationId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_id: Option<TaskId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub event_id: Option<TaskEventId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sequence: Option<u64>,
    /// Advertised capabilities. Cleartext routing metadata, set on `Register`,
    /// so the bus can resolve `to: "cap:<name>"` without holding the key.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub caps: Vec<String>,
    /// HMAC proof used only on the initial `Register` frame. It is cleartext
    /// routing metadata, not an encrypted conversation payload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<String>,
    /// base64(nonce ‖ ciphertext). Opaque to the bus.
    pub body: String,
}

impl Frame {
    pub fn new(
        from: &str,
        to: &str,
        kind: Kind,
        body: &serde_json::Value,
        key: &Key,
    ) -> Result<Self> {
        Ok(Self {
            id: uuid::Uuid::new_v4().to_string(),
            from: from.into(),
            to: to.into(),
            kind,
            reply_to: None,
            conversation_id: None,
            task_id: None,
            event_id: None,
            sequence: None,
            caps: Vec::new(),
            auth: None,
            body: seal(key, &serde_json::to_vec(body)?)?,
        })
    }

    pub fn reply(
        &self,
        from: &str,
        kind: Kind,
        body: &serde_json::Value,
        key: &Key,
    ) -> Result<Self> {
        let mut f = Frame::new(from, &self.from, kind, body, key)?;
        f.reply_to = Some(self.id.clone());
        f.conversation_id = self.conversation_id.clone();
        f.task_id = self.task_id.clone();
        Ok(f)
    }

    pub fn with_conversation(mut self, conversation_id: ConversationId) -> Self {
        self.conversation_id = Some(conversation_id);
        self
    }

    pub fn with_task(mut self, task_id: TaskId) -> Self {
        self.task_id = Some(task_id);
        self
    }

    pub fn as_event(mut self, event_id: TaskEventId, sequence: u64) -> Self {
        self.event_id = Some(event_id);
        self.sequence = Some(sequence);
        self
    }

    /// Sets an ordering cursor on control frames such as
    /// `SubscribeConversation`. Unlike `as_event`, subscriptions are not
    /// durable user-visible events and therefore have no event identity.
    pub fn with_sequence(mut self, sequence: u64) -> Self {
        self.sequence = Some(sequence);
        self
    }

    pub fn open_body(&self, key: &Key) -> Result<serde_json::Value> {
        Ok(serde_json::from_slice(&open(key, &self.body)?)?)
    }
}

pub fn seal(key: &Key, plaintext: &[u8]) -> Result<String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| anyhow!("bad key: {e}"))?;
    let mut nonce = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut nonce);
    let ct = cipher
        .encrypt(Nonce::from_slice(&nonce), plaintext)
        .map_err(|e| anyhow!("encrypt: {e}"))?;
    let mut out = nonce.to_vec();
    out.extend_from_slice(&ct);
    Ok(B64.encode(out))
}

pub fn open(key: &Key, sealed: &str) -> Result<Vec<u8>> {
    let raw = B64.decode(sealed).context("base64")?;
    if raw.len() < 12 {
        bail!("frame body too short");
    }
    let (nonce, ct) = raw.split_at(12);
    Aes256Gcm::new_from_slice(key)
        .map_err(|e| anyhow!("bad key: {e}"))?
        .decrypt(Nonce::from_slice(nonce), ct)
        // Wrong passphrase and tampering are indistinguishable here, by design.
        .map_err(|_| anyhow!("decrypt failed (wrong passphrase or tampered frame)"))
}

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

#[derive(Clone)]
pub struct Tx {
    sink: Arc<Mutex<SplitSink<Ws, Message>>>,
    id: String,
    key: Key,
}

pub struct Rx {
    stream: SplitStream<Ws>,
    key: Key,
}

impl Tx {
    pub async fn send(&self, to: &str, kind: Kind, body: serde_json::Value) -> Result<()> {
        self.send_frame(Frame::new(&self.id, to, kind, &body, &self.key)?)
            .await
    }

    pub async fn reply(&self, to: &Frame, kind: Kind, body: serde_json::Value) -> Result<()> {
        self.send_frame(to.reply(&self.id, kind, &body, &self.key)?)
            .await
    }

    pub async fn send_frame(&self, f: Frame) -> Result<()> {
        let txt = serde_json::to_string(&f)?;
        self.sink.lock().await.send(Message::Text(txt)).await?;
        Ok(())
    }

    /// Acknowledge a durably delivered frame to the relay.
    ///
    /// The acknowledged frame id is deliberately placed in `reply_to`, which
    /// is clear routing metadata. The body remains encrypted like every other
    /// GAP frame.
    pub async fn acknowledge(&self, frame: &Frame) -> Result<()> {
        let mut ack = Frame::new(
            &self.id,
            "bus",
            Kind::DeliveryAck,
            &serde_json::json!({}),
            &self.key,
        )?;
        ack.reply_to = Some(frame.id.clone());
        ack.conversation_id = frame.conversation_id.clone();
        ack.task_id = frame.task_id.clone();
        self.send_frame(ack).await
    }

    pub fn id(&self) -> &str {
        &self.id
    }
}

impl Rx {
    /// Next frame, with its body already decrypted. Returns `None` at close.
    pub async fn next(&mut self) -> Option<Result<(Frame, serde_json::Value)>> {
        loop {
            match self.stream.next().await? {
                Ok(Message::Text(t)) => {
                    return Some(
                        serde_json::from_str::<Frame>(&t)
                            .context("bad frame")
                            .and_then(|f| {
                                let body = f.open_body(&self.key)?;
                                Ok((f, body))
                            }),
                    );
                }
                Ok(Message::Close(_)) => return None,
                // Ping/pong/binary: tungstenite auto-pongs, nothing for us to do.
                Ok(_) => continue,
                Err(e) => return Some(Err(e.into())),
            }
        }
    }
}

/// Connect and register. `caps` is what this agent advertises it can do.
pub async fn connect(url: &str, id: &str, key: &Key, caps: &[&str]) -> Result<(Tx, Rx)> {
    let (ws, _) = tokio_tungstenite::connect_async(url)
        .await
        .with_context(|| format!("connect {url}"))?;
    let (sink, stream) = ws.split();
    let tx = Tx {
        sink: Arc::new(Mutex::new(sink)),
        id: id.into(),
        key: *key,
    };
    let mut reg = Frame::new(id, "bus", Kind::Register, &serde_json::json!({}), key)?;
    reg.caps = caps.iter().map(|s| s.to_string()).collect();
    reg.auth = Some(registration_proof(key, id, &reg.caps));
    tx.send_frame(reg).await?;
    Ok((tx, Rx { stream, key: *key }))
}

/// Connect to the fastest reachable server.
///
/// Servers are interchangeable relays — the only thing separating them is
/// whether they answer and how quickly. Racing the connections means the
/// winner is by definition the lowest-latency one that is actually up, so
/// availability and latency are the same check.
pub async fn connect_best(
    urls: &[String],
    id: &str,
    key: &Key,
    caps: &[&str],
) -> Result<(Tx, Rx, String)> {
    if urls.is_empty() {
        bail!("no servers configured");
    }
    if let [only] = urls {
        let (tx, rx) = connect(only, id, key, caps).await?;
        return Ok((tx, rx, only.clone()));
    }

    let attempts = urls.iter().map(|url| {
        Box::pin(async move {
            let (ws, _) = tokio_tungstenite::connect_async(url.as_str())
                .await
                .with_context(|| format!("connect {url}"))?;
            Ok::<_, anyhow::Error>((ws, url.clone()))
        })
    });

    // First to complete is the fastest that worked; the rest are dropped.
    let ((ws, url), _rest) = futures_util::future::select_ok(attempts)
        .await
        .context("no server reachable")?;

    let (sink, stream) = ws.split();
    let tx = Tx {
        sink: Arc::new(Mutex::new(sink)),
        id: id.into(),
        key: *key,
    };
    let mut reg = Frame::new(id, "bus", Kind::Register, &serde_json::json!({}), key)?;
    reg.caps = caps.iter().map(|s| s.to_string()).collect();
    reg.auth = Some(registration_proof(key, id, &reg.caps));
    tx.send_frame(reg).await?;
    Ok((tx, Rx { stream, key: *key }, url))
}

/// Server list from `GUARDIAN_BUS`, comma-separated, in no particular order —
/// selection is by measured latency, not config order.
pub fn servers_from_env() -> Vec<String> {
    std::env::var("GUARDIAN_BUS")
        .unwrap_or_else(|_| "ws://127.0.0.1:9500".into())
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_rejection() {
        let k = derive_key("hunter2");
        let body = serde_json::json!({"task": "index", "n": 3});
        let f = Frame::new("a", "b", Kind::TaskSend, &body, &k).unwrap();

        // Body must not leak into the cleartext header.
        assert!(!serde_json::to_string(&f).unwrap().contains("index"));
        assert_eq!(f.open_body(&k).unwrap(), body);

        // Wrong passphrase must fail, not return garbage.
        assert!(f.open_body(&derive_key("wrong")).is_err());

        // Tampered ciphertext must fail (GCM auth tag).
        let mut bad = f.clone();
        let mut raw = B64.decode(&bad.body).unwrap();
        *raw.last_mut().unwrap() ^= 1;
        bad.body = B64.encode(raw);
        assert!(bad.open_body(&k).is_err());
    }

    #[test]
    fn registration_proof_binds_identity_and_capabilities() {
        let key = derive_key("registration-secret");
        let caps = vec!["agent".to_string(), "workspace".to_string()];
        let proof = registration_proof(&key, "device-a", &caps);
        assert_eq!(proof, registration_proof(&key, "device-a", &caps));
        assert!(verify_registration_proof(&key, "device-a", &caps, &proof));
        assert!(!verify_registration_proof(
            &key,
            "device-a",
            &caps,
            "not-base64"
        ));
        assert_ne!(proof, registration_proof(&key, "device-b", &caps));
        assert_ne!(
            proof,
            registration_proof(&key, "device-a", &["agent".into()])
        );
        assert_ne!(
            proof,
            registration_proof(&derive_key("other"), "device-a", &caps)
        );
    }

    #[test]
    fn settings_key_is_domain_separated() {
        let passphrase = "same secret";
        assert_ne!(derive_key(passphrase), derive_settings_key(passphrase));
        let sealed = seal(&derive_settings_key(passphrase), b"api-key").unwrap();
        assert_eq!(
            open(&derive_settings_key(passphrase), &sealed).unwrap(),
            b"api-key"
        );
        assert!(open(&derive_key(passphrase), &sealed).is_err());
    }

    #[test]
    fn durable_metadata_roundtrips_and_replies_keep_identity() {
        let key = derive_key("metadata");
        let conversation_id = ConversationId::new();
        let task_id = TaskId::new();
        let event_id = TaskEventId::new();
        let frame = Frame::new("hub", "agent", Kind::TaskSend, &serde_json::json!({}), &key)
            .unwrap()
            .with_conversation(conversation_id.clone())
            .with_task(task_id.clone())
            .as_event(event_id.clone(), 7);

        let encoded = serde_json::to_string(&frame).unwrap();
        let decoded: Frame = serde_json::from_str(&encoded).unwrap();
        assert_eq!(decoded.conversation_id, Some(conversation_id.clone()));
        assert_eq!(decoded.task_id, Some(task_id.clone()));
        assert_eq!(decoded.event_id, Some(event_id));
        assert_eq!(decoded.sequence, Some(7));

        let reply = decoded
            .reply("agent", Kind::TaskAccept, &serde_json::json!({}), &key)
            .unwrap();
        assert_eq!(reply.conversation_id, Some(conversation_id));
        assert_eq!(reply.task_id, Some(task_id));
    }

    #[test]
    fn task_state_machine_rejects_terminal_and_skipped_transitions() {
        assert!(TaskState::Queued.can_transition_to(TaskState::Assigned));
        assert!(TaskState::Running.can_transition_to(TaskState::Completed));
        assert!(!TaskState::Queued.can_transition_to(TaskState::Running));
        assert!(!TaskState::Completed.can_transition_to(TaskState::Running));
        assert!(TaskState::Completed.is_terminal());
        assert!(!TaskState::Waiting.is_terminal());
    }
}
