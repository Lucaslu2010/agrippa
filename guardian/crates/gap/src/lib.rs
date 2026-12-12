//! GAP — Guardian Agent Protocol.
//!
//! A chat room for agents. Header is cleartext so the bus can route on it;
//! the body is AES-256-GCM sealed, so the bus is a dumb relay that never sees
//! payloads.

use aes_gcm::aead::{Aead, KeyInit, Payload};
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
pub const PROTOCOL_VERSION: u16 = 2;
pub const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024;
pub mod handshake;
mod private_state;
pub mod relay_store;
pub use private_state::{
    check_private_parent, ensure_private_dir, ensure_private_file, prepare_private_database,
    quarantine_private_file, quarantine_private_file_to, write_private_atomic,
};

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

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct WorkspaceApplyReceipt {
    pub workspace_id: WorkspaceId,
    pub path: String,
    pub total_size: u64,
    pub content_sha256: String,
    pub committed: bool,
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

/// One-way derived key used solely for relay registration authentication.
///
/// Giving this key (via `GUARDIAN_BUS_AUTH_KEY`) to `gap-bus` allows the relay
/// to authenticate connecting peers without possessing the group payload key or
/// being able to decrypt any frame body.
pub fn derive_relay_auth_key(group_key: &Key) -> Key {
    let mut mac =
        <Hmac<sha2::Sha256> as Mac>::new_from_slice(group_key).expect("HMAC accepts 32-byte keys");
    mac.update(b"guardian-relay-auth-v1");
    let bytes = mac.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&bytes);
    out
}

/// Encode a 32-byte key as standard base64 for configuration / env vars.
pub fn encode_key(key: &Key) -> String {
    B64.encode(key)
}

/// Decode a standard base64 32-byte key.
pub fn decode_key(encoded: &str) -> Result<Key> {
    let bytes = B64.decode(encoded.trim()).context("decode base64 key")?;
    let key: Key = bytes
        .try_into()
        .map_err(|_| anyhow!("key must decode to exactly 32 bytes"))?;
    Ok(key)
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

/// Cleartext routing header + sealed body. All fields except body are v2 AAD.
/// Metadata is readable but MUST NOT be trusted until `open_body` succeeds.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Frame {
    // Deliberately no serde default: missing/v1 versions never fall back to v1 AAD.
    pub protocol_version: u16,
    pub id: String,
    pub from: String,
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
    /// Authenticated sender sequence, NEVER a relay delivery/archive cursor.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sequence: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub caps: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<String>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub options: std::collections::BTreeMap<String, serde_json::Value>,
    pub body: String,
}

/// Mutable construction boundary. Only a fully populated draft can be sealed;
/// there are deliberately no metadata builders on an already sealed Frame.
pub struct FrameDraft {
    pub id: String,
    pub from: String,
    pub to: String,
    pub kind: Kind,
    pub reply_to: Option<String>,
    pub conversation_id: Option<ConversationId>,
    pub task_id: Option<TaskId>,
    pub event_id: Option<TaskEventId>,
    pub sequence: Option<u64>,
    pub caps: Vec<String>,
    pub auth: Option<String>,
    pub options: std::collections::BTreeMap<String, serde_json::Value>,
    body: serde_json::Value,
}
impl FrameDraft {
    pub fn with_conversation(mut self, id: ConversationId) -> Self {
        self.conversation_id = Some(id);
        self
    }
    pub fn with_task(mut self, id: TaskId) -> Self {
        self.task_id = Some(id);
        self
    }
    pub fn with_reply_to(mut self, id: impl Into<String>) -> Self {
        self.reply_to = Some(id.into());
        self
    }
    pub fn with_caps(mut self, caps: Vec<String>) -> Self {
        self.caps = caps;
        self
    }
    pub fn with_auth(mut self, auth: impl Into<String>) -> Self {
        self.auth = Some(auth.into());
        self
    }
    pub fn as_event(mut self, id: TaskEventId, sequence: u64) -> Self {
        self.event_id = Some(id);
        self.sequence = Some(sequence);
        self
    }
    pub fn with_sequence(mut self, sequence: u64) -> Self {
        self.sequence = Some(sequence);
        self
    }
    /// Desired *relay* resume position on a subscription, not event ordering or
    /// execution authority. Actual delivery cursors live outside the Frame.
    pub fn with_relay_cursor(mut self, cursor: u64) -> Self {
        self.options.insert("relay_cursor".into(), cursor.into());
        self
    }
    pub fn seal(self, key: &Key) -> Result<Frame> {
        let mut frame = Frame {
            protocol_version: PROTOCOL_VERSION,
            id: self.id,
            from: self.from,
            to: self.to,
            kind: self.kind,
            reply_to: self.reply_to,
            conversation_id: self.conversation_id,
            task_id: self.task_id,
            event_id: self.event_id,
            sequence: self.sequence,
            caps: self.caps,
            auth: self.auth,
            options: self.options,
            body: String::new(),
        };
        frame.validate_body_identity(&self.body)?;
        frame.body = seal_with_aad(key, &serde_json::to_vec(&self.body)?, &frame_aad(&frame)?)?;
        anyhow::ensure!(
            serde_json::to_vec(&frame)?.len() <= MAX_FRAME_BYTES,
            "GAP frame exceeds 2 MiB"
        );
        Ok(frame)
    }
}
impl Frame {
    pub fn draft(from: &str, to: &str, kind: Kind, body: &serde_json::Value) -> FrameDraft {
        FrameDraft {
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
            options: Default::default(),
            body: body.clone(),
        }
    }
    pub fn new(
        from: &str,
        to: &str,
        kind: Kind,
        body: &serde_json::Value,
        key: &Key,
    ) -> Result<Self> {
        Self::draft(from, to, kind, body).seal(key)
    }
    pub fn reply(
        &self,
        from: &str,
        kind: Kind,
        body: &serde_json::Value,
        key: &Key,
    ) -> Result<Self> {
        let mut draft = Self::draft(from, &self.from, kind, body).with_reply_to(&self.id);
        draft.conversation_id = self.conversation_id.clone();
        draft.task_id = self.task_id.clone();
        // Each event has its own id/sequence; do not copy request event identity.
        draft.seal(key)
    }
    pub fn open_body(&self, key: &Key) -> Result<serde_json::Value> {
        anyhow::ensure!(
            self.protocol_version == PROTOCOL_VERSION,
            "unsupported GAP frame version (v2 required)"
        );
        let body = serde_json::from_slice(&open_with_aad(key, &self.body, &frame_aad(self)?)?)?;
        self.validate_body_identity(&body)?;
        Ok(body)
    }
    fn validate_body_identity(&self, body: &serde_json::Value) -> Result<()> {
        // Optional duplicated identities must agree; otherwise downstream code
        // could authorize one identity and dispatch another from the payload.
        for (name, expected) in [
            ("task_id", self.task_id.as_ref().map(|i| i.0.as_str())),
            (
                "conversation_id",
                self.conversation_id.as_ref().map(|i| i.0.as_str()),
            ),
            ("event_id", self.event_id.as_ref().map(|i| i.0.as_str())),
        ] {
            if let Some(value) = body.get(name) {
                // Metadata read responses (e.g. inspect-task) need not have a
                // routing task header. If present, it must always agree.
                if let Some(expected) = expected {
                    anyhow::ensure!(
                        value.as_str() == Some(expected),
                        "body/header {name} mismatch"
                    );
                }
            }
        }
        if self.kind == Kind::ConversationEvent {
            let event: ConversationEvent =
                serde_json::from_value(body.clone()).context("invalid conversation event")?;
            anyhow::ensure!(
                self.conversation_id.as_ref() == Some(&event.conversation_id)
                    && self.event_id.as_ref() == Some(&event.event_id)
                    && self.task_id == event.task_id
                    && self.sequence == Some(event.sequence)
                    && self.from == event.source,
                "conversation event body/header identity mismatch"
            );
        }
        Ok(())
    }
}
fn frame_aad(f: &Frame) -> Result<Vec<u8>> {
    // Fixed array positions, explicit nulls, sorted object keys recursively: no
    // delimiter ambiguity or dependence on serde_json feature unification.
    let header = serde_json::json!([
        f.protocol_version,
        f.id,
        f.from,
        f.to,
        f.kind,
        f.reply_to,
        f.conversation_id,
        f.task_id,
        f.event_id,
        f.sequence,
        f.caps,
        f.auth,
        f.options
    ]);
    fn canonical(value: &serde_json::Value, out: &mut Vec<u8>) -> Result<()> {
        match value {
            serde_json::Value::Object(map) => {
                out.push(b'{');
                let sorted: std::collections::BTreeMap<_, _> = map.iter().collect();
                for (index, (k, v)) in sorted.into_iter().enumerate() {
                    if index > 0 {
                        out.push(b',');
                    }
                    serde_json::to_writer(&mut *out, k)?;
                    out.push(b':');
                    canonical(v, out)?;
                }
                out.push(b'}');
            }
            serde_json::Value::Array(items) => {
                out.push(b'[');
                for (index, item) in items.iter().enumerate() {
                    if index > 0 {
                        out.push(b',');
                    }
                    canonical(item, out)?;
                }
                out.push(b']');
            }
            _ => serde_json::to_writer(&mut *out, value)?,
        }
        Ok(())
    }
    let mut aad = b"guardian-frame-v2\0".to_vec();
    canonical(&header, &mut aad)?;
    Ok(aad)
}

/// Relay-supplied resume position. It is deliberately NOT authenticated sender
/// metadata. Consumers may save it for transport replay, never for event order.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WireEnvelope {
    pub frame: Frame,
    pub relay_cursor: Option<u64>,
}

pub fn seal(key: &Key, plaintext: &[u8]) -> Result<String> {
    seal_with_aad(key, plaintext, b"")
}

pub fn seal_with_aad(key: &Key, plaintext: &[u8], aad: &[u8]) -> Result<String> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| anyhow!("bad key: {e}"))?;
    let mut nonce = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut nonce);
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|e| anyhow!("encrypt: {e}"))?;
    let mut out = nonce.to_vec();
    out.extend_from_slice(&ct);
    Ok(B64.encode(out))
}

pub fn open(key: &Key, sealed: &str) -> Result<Vec<u8>> {
    open_with_aad(key, sealed, b"")
}

pub fn open_with_aad(key: &Key, sealed: &str, aad: &[u8]) -> Result<Vec<u8>> {
    let raw = B64.decode(sealed).context("base64")?;
    if raw.len() < 12 {
        bail!("frame body too short");
    }
    let (nonce, ct) = raw.split_at(12);
    Aes256Gcm::new_from_slice(key)
        .map_err(|e| anyhow!("bad key: {e}"))?
        .decrypt(Nonce::from_slice(nonce), Payload { msg: ct, aad })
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
        anyhow::ensure!(f.from == self.id, "cannot send another sender's frame");
        f.open_body(&self.key)
            .context("frame was modified after sealing")?;
        let txt = serde_json::to_string(&f)?;
        anyhow::ensure!(txt.len() <= MAX_FRAME_BYTES, "oversized GAP frame");
        self.sink.lock().await.send(Message::Text(txt)).await?;
        Ok(())
    }

    /// Acknowledge a durably delivered frame to the relay.
    ///
    /// The acknowledged frame id is deliberately placed in `reply_to`, which
    /// is clear routing metadata. The body remains encrypted like every other
    /// GAP frame.
    pub async fn acknowledge(&self, frame: &Frame) -> Result<()> {
        let mut ack = Frame::draft(&self.id, "bus", Kind::DeliveryAck, &serde_json::json!({}))
            .with_reply_to(&frame.id);
        ack.conversation_id = frame.conversation_id.clone();
        ack.task_id = frame.task_id.clone();
        self.send_frame(ack.seal(&self.key)?).await
    }

    pub fn id(&self) -> &str {
        &self.id
    }
}

impl Rx {
    pub async fn next(&mut self) -> Option<Result<(Frame, serde_json::Value)>> {
        self.next_with_cursor()
            .await
            .map(|r| r.map(|(f, v, _)| (f, v)))
    }
    /// Cursor is untrusted relay transport state, never sender sequence/order.
    pub async fn next_with_cursor(
        &mut self,
    ) -> Option<Result<(Frame, serde_json::Value, Option<u64>)>> {
        loop {
            match self.stream.next().await? {
                Ok(Message::Text(t)) => return Some(decode_delivery(&t, &self.key)),
                Ok(Message::Close(_)) => return None,
                Ok(_) => continue,
                Err(e) => return Some(Err(e.into())),
            }
        }
    }
}
fn decode_delivery(text: &str, key: &Key) -> Result<(Frame, serde_json::Value, Option<u64>)> {
    anyhow::ensure!(
        text.len() <= MAX_FRAME_BYTES + 1024,
        "oversized relay delivery"
    );
    let value: serde_json::Value = serde_json::from_str(text).context("bad relay message")?;
    if value.get("type").and_then(|v| v.as_str()) == Some("relay_error") {
        bail!(
            "relay rejected delivery: {}",
            value
                .get("error")
                .and_then(|v| v.as_str())
                .unwrap_or("unknown error")
        );
    }
    let (frame, cursor) = if value.get("frame").is_some() {
        let envelope: WireEnvelope = serde_json::from_value(value).context("bad relay envelope")?;
        (envelope.frame, envelope.relay_cursor)
    } else {
        (
            serde_json::from_value::<Frame>(value).context("bad v2 frame")?,
            None,
        )
    };
    let body = frame.open_body(key)?;
    Ok((frame, body, cursor))
}

pub async fn connect(url: &str, id: &str, key: &Key, caps: &[&str]) -> Result<(Tx, Rx)> {
    connect_with_policy(url, id, key, caps, handshake::TransportPolicy::from_env()).await
}

/// Injectable policy keeps tests isolated without mutating process environment.
pub async fn connect_with_policy(
    url: &str,
    id: &str,
    key: &Key,
    caps: &[&str],
    policy: handshake::TransportPolicy,
) -> Result<(Tx, Rx)> {
    policy.validate_url(url)?;
    let auth_key = derive_relay_auth_key(key);
    let mut ws = tokio::time::timeout(handshake::REGISTER_TIMEOUT, async {
        let config = tokio_tungstenite::tungstenite::protocol::WebSocketConfig {
            max_message_size: Some(MAX_FRAME_BYTES + 1024),
            max_frame_size: Some(MAX_FRAME_BYTES + 1024),
            ..Default::default()
        };
        let (mut ws, _) = tokio_tungstenite::connect_async_with_config(url, Some(config), false)
            .await
            .with_context(|| format!("connect {url}"))?;
        let challenge = match read_handshake(&mut ws).await? {
            handshake::Handshake::Challenge { challenge } => challenge,
            _ => bail!("relay did not issue v2 challenge"),
        };
        let registration = handshake::registration(&auth_key, challenge, id, caps)?;
        ws.send(Message::Text(serde_json::to_string(
            &handshake::Handshake::Register {
                registration: registration.clone(),
            },
        )?))
        .await?;
        match read_handshake(&mut ws).await? {
            handshake::Handshake::Ready {
                registration: ready,
            } if handshake::verify_ready(&auth_key, &registration, &ready) => {}
            _ => bail!("relay did not provide authenticated ready"),
        }
        Ok::<_, anyhow::Error>(ws)
    })
    .await
    .context("GAP registration timed out")??;
    // Explicitly flush tungstenite's buffered handshake control frames.
    ws.flush().await?;
    let (sink, stream) = ws.split();
    Ok((
        Tx {
            sink: Arc::new(Mutex::new(sink)),
            id: id.into(),
            key: *key,
        },
        Rx { stream, key: *key },
    ))
}
async fn read_handshake(ws: &mut Ws) -> Result<handshake::Handshake> {
    loop {
        match ws
            .next()
            .await
            .context("relay closed during registration")??
        {
            Message::Text(t) if t.len() <= handshake::MAX_HANDSHAKE_BYTES => {
                return Ok(serde_json::from_str(&t)?);
            }
            Message::Ping(_) | Message::Pong(_) => continue,
            _ => bail!("invalid relay handshake message"),
        }
    }
}

pub async fn connect_best(
    urls: &[String],
    id: &str,
    key: &Key,
    caps: &[&str],
) -> Result<(Tx, Rx, String)> {
    connect_best_with_policy(urls, id, key, caps, handshake::TransportPolicy::from_env()).await
}
pub async fn connect_best_with_policy(
    urls: &[String],
    id: &str,
    key: &Key,
    caps: &[&str],
    policy: handshake::TransportPolicy,
) -> Result<(Tx, Rx, String)> {
    anyhow::ensure!(!urls.is_empty(), "no servers configured");
    let attempts = urls.iter().map(|url| {
        Box::pin(async move {
            let (tx, rx) = connect_with_policy(url, id, key, caps, policy).await?;
            Ok::<_, anyhow::Error>((tx, rx, url.clone()))
        })
    });
    // Race the COMPLETE challenge/register/ready exchange, never TCP/WebSocket.
    let (winner, _) = futures_util::future::select_ok(attempts)
        .await
        .context("no authenticated relay ready")?;
    Ok(winner)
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
    use serde_json::json;

    #[test]
    fn every_header_field_and_ciphertext_is_authenticated() {
        let key = [4; 32];
        let mut draft = Frame::draft(
            "sender",
            "recipient",
            Kind::TaskProgress,
            &json!({"progress":"secret"}),
        )
        .with_conversation(ConversationId("conversation".into()))
        .with_task(TaskId("task".into()))
        .with_reply_to("request")
        .as_event(TaskEventId("event".into()), 7)
        .with_caps(vec!["exec".into()])
        .with_auth("auth");
        draft
            .options
            .insert("nested".into(), json!({"z":2,"a":{"b":1}}));
        let frame = draft.seal(&key).unwrap();
        assert_eq!(frame.open_body(&key).unwrap()["progress"], "secret");
        assert!(!serde_json::to_string(&frame).unwrap().contains("secret"));
        let original = serde_json::to_value(&frame).unwrap();
        for (name, value) in [
            ("protocol_version", json!(1)),
            ("id", json!("other")),
            ("from", json!("other")),
            ("to", json!("other")),
            ("kind", json!("task_result")),
            ("reply_to", json!("other")),
            ("conversation_id", json!("other")),
            ("task_id", json!("other")),
            ("event_id", json!("other")),
            ("sequence", json!(8)),
            ("caps", json!(["admin"])),
            ("auth", json!("other")),
            ("options", json!({"relay_cursor":999})),
            ("body", json!("AAAA")),
        ] {
            let mut bad = original.clone();
            bad[name] = value;
            let bad: Frame = serde_json::from_value(bad).unwrap();
            assert!(bad.open_body(&key).is_err(), "unauthenticated {name}");
        }
        for name in [
            "reply_to",
            "conversation_id",
            "task_id",
            "event_id",
            "sequence",
            "caps",
            "auth",
            "options",
        ] {
            let mut bad = original.clone();
            bad.as_object_mut().unwrap().remove(name);
            assert!(
                serde_json::from_value::<Frame>(bad)
                    .unwrap()
                    .open_body(&key)
                    .is_err(),
                "removed {name}"
            );
        }
        let mut missing = original.clone();
        missing.as_object_mut().unwrap().remove("protocol_version");
        assert!(serde_json::from_value::<Frame>(missing).is_err());
        let mut extension = original;
        extension["execute_as"] = json!("root");
        assert!(serde_json::from_value::<Frame>(extension).is_err());
        let mut future = frame.clone();
        future.protocol_version = 3;
        assert!(future.open_body(&key).is_err());
        assert!(frame.open_body(&[5; 32]).is_err());
    }
    #[test]
    fn reply_ack_and_draft_metadata_are_finalized_before_sealing() {
        let key = [4; 32];
        let frame = Frame::draft(
            "hub",
            "agent",
            Kind::TaskSend,
            &json!({"task_id":"task","conversation_id":"conversation"}),
        )
        .with_conversation(ConversationId("conversation".into()))
        .with_task(TaskId("task".into()))
        .seal(&key)
        .unwrap();
        let reply = frame
            .reply("agent", Kind::TaskAccept, &json!({"task_id":"task"}), &key)
            .unwrap();
        assert_eq!(reply.reply_to.as_deref(), Some(frame.id.as_str()));
        assert_eq!(reply.task_id, frame.task_id);
        assert!(reply.open_body(&key).is_ok());
        let ack = Frame::draft("agent", "bus", Kind::DeliveryAck, &json!({}))
            .with_reply_to(&frame.id)
            .with_conversation(frame.conversation_id.clone().unwrap())
            .with_task(frame.task_id.clone().unwrap())
            .seal(&key)
            .unwrap();
        assert!(ack.open_body(&key).is_ok());
        let mut modified = reply;
        modified.reply_to = None;
        assert!(modified.open_body(&key).is_err());
        assert!(
            Frame::new("a", "b", Kind::Ask, &json!({}), &key)
                .unwrap()
                .open_body(&key)
                .is_ok()
        );
    }
    #[test]
    fn authenticated_payload_identity_cannot_disagree_with_headers() {
        let key = [4; 32];
        assert!(
            Frame::draft("a", "b", Kind::TaskSend, &json!({"task_id":"different"}))
                .with_task(TaskId("task".into()))
                .seal(&key)
                .is_err()
        );
        let event = ConversationEvent {
            event_id: TaskEventId::new(),
            conversation_id: ConversationId::new(),
            sequence: 17,
            timestamp_ms: 0,
            source: "sender".into(),
            kind: ConversationEventKind::TaskProgress,
            content: json!({"progress":"running"}),
            task_id: Some(TaskId::new()),
            side_task_id: None,
        };
        let mut draft = Frame::draft(
            "sender",
            "bus",
            Kind::ConversationEvent,
            &serde_json::to_value(&event).unwrap(),
        )
        .with_conversation(event.conversation_id.clone())
        .as_event(event.event_id.clone(), event.sequence);
        draft.task_id = event.task_id.clone();
        let frame = draft.seal(&key).unwrap();
        assert!(frame.open_body(&key).is_ok());
        for name in [
            "event_id",
            "conversation_id",
            "task_id",
            "source",
            "sequence",
        ] {
            let mut body = serde_json::to_value(&event).unwrap();
            body[name] = if name == "sequence" {
                json!(99)
            } else {
                json!("different")
            };
            let mut bad = frame.clone();
            bad.body = seal_with_aad(
                &key,
                &serde_json::to_vec(&body).unwrap(),
                &frame_aad(&bad).unwrap(),
            )
            .unwrap();
            assert!(bad.open_body(&key).is_err(), "body/header {name}");
        }
    }
    #[test]
    fn untrusted_cursor_never_overwrites_sender_sequence_or_authentication() {
        let frame = Frame::draft("a", "b", Kind::TaskProgress, &json!({}))
            .with_sequence(7)
            .seal(&[1; 32])
            .unwrap();
        let mut wire = serde_json::to_value(WireEnvelope {
            frame,
            relay_cursor: Some(123),
        })
        .unwrap();
        wire["relay_cursor"] = json!(9999);
        let (frame, _, cursor) = decode_delivery(&wire.to_string(), &[1; 32]).unwrap();
        assert_eq!(frame.sequence, Some(7));
        assert_eq!(cursor, Some(9999));
        wire["frame"]["sequence"] = json!(9999);
        assert!(decode_delivery(&wire.to_string(), &[1; 32]).is_err());
    }
    #[test]
    fn settings_and_relay_key_domains_remain_separate() {
        let key = derive_key("same-passphrase");
        let settings = derive_settings_key("same-passphrase");
        assert_ne!(key, settings);
        assert_ne!(key, derive_relay_auth_key(&key));
        assert_eq!(decode_key(&encode_key(&key)).unwrap(), key);
        let ct = seal(&settings, b"local migration data").unwrap();
        assert!(open(&key, &ct).is_err());
        assert_eq!(open(&settings, &ct).unwrap(), b"local migration data");
    }
    #[tokio::test]
    async fn connect_best_races_authenticated_ready_not_first_websocket() {
        let slow = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let good = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let slow_url = format!("ws://{}", slow.local_addr().unwrap());
        let good_url = format!("ws://{}", good.local_addr().unwrap());
        let slow_task = tokio::spawn(async move {
            let (sock, _) = slow.accept().await.unwrap();
            let _ws = tokio_tungstenite::accept_async(sock).await.unwrap();
            std::future::pending::<()>().await;
        });
        let good_task = tokio::spawn(async move {
            let (sock, _) = good.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(sock).await.unwrap();
            let pending = handshake::PendingChallenge::new();
            let auth = derive_relay_auth_key(&[3; 32]);
            ws.send(Message::Text(
                serde_json::to_string(&handshake::Handshake::Challenge {
                    challenge: pending.challenge.clone(),
                })
                .unwrap(),
            ))
            .await
            .unwrap();
            let Message::Text(text) = ws.next().await.unwrap().unwrap() else {
                panic!()
            };
            let handshake::Handshake::Register { registration } =
                serde_json::from_str(&text).unwrap()
            else {
                panic!()
            };
            let registration = pending.accept(registration, &auth).unwrap();
            ws.send(Message::Text(
                serde_json::to_string(&handshake::ready(&auth, registration)).unwrap(),
            ))
            .await
            .unwrap();
            std::future::pending::<()>().await;
        });
        let (_, _, winner) = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            connect_best_with_policy(
                &[slow_url, good_url.clone()],
                "client",
                &[3; 32],
                &[],
                handshake::TransportPolicy {
                    allow_insecure_loopback: true,
                },
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(winner, good_url);
        slow_task.abort();
        good_task.abort();
    }
    #[test]
    fn task_state_machine_rejects_terminal_and_skipped_transitions() {
        assert!(TaskState::Queued.can_transition_to(TaskState::Assigned));
        assert!(!TaskState::Queued.can_transition_to(TaskState::Running));
        assert!(!TaskState::Completed.can_transition_to(TaskState::Running));
        assert!(TaskState::Completed.is_terminal());
    }
}
