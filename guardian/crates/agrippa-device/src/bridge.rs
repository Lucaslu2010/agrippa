mod model_sync;
use crate::{
    client::{self, Api, NetEvent, StoredCredentials},
    rtc::{Rtc, RtcEvent},
};
use agrippa_protocol::*;
use anyhow::{Result, bail};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    path::{Path, PathBuf},
    time::{Duration, Instant},
};
use tokio::{io::AsyncWriteExt, sync::mpsc, task::JoinHandle};

const MAX_PEERS: usize = 128;
const MAX_PENDING: usize = 128;
const TTL: Duration = Duration::from_secs(300);
const MAX_BLOB_BYTES: usize = 12 * 1024; // Central's existing ciphertext bound.
const MAX_CACHED_BLOBS: usize = 256;
const MAX_CACHED_BYTES: usize = 4 * 1024 * 1024;
const BLOB_PEER_BUDGET: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BlobGet {
    id: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BlobData {
    id: String,
    data: String,
}
fn validate_blob_id(id: &str) -> Result<()> {
    if id.len() != 64
        || !id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        bail!("invalid opaque blob id");
    }
    Ok(())
}
impl BlobData {
    fn parse(value: Value, expected: &str) -> Result<Self> {
        let blob: Self =
            serde_json::from_value(value).map_err(|_| anyhow::anyhow!("invalid blob response"))?;
        validate_blob_id(&blob.id)?;
        if blob.id != expected
            || blob.data.is_empty()
            || blob.data.len() > 4 * MAX_BLOB_BYTES.div_ceil(3)
        {
            bail!("invalid blob identity or length");
        }
        let bytes = B64
            .decode(&blob.data)
            .map_err(|_| anyhow::anyhow!("invalid blob encoding"))?;
        if bytes.is_empty() || bytes.len() > MAX_BLOB_BYTES || B64.encode(&bytes) != blob.data {
            bail!("invalid blob ciphertext length or encoding");
        }
        // The ID is keyed over plaintext, NOT a ciphertext hash. Only Python's
        // existing BlockStore AEAD/ID validation can authenticate archive content.
        Ok(blob)
    }
    fn value(&self) -> Value {
        json!({"id":self.id,"data":self.data})
    }
}

/// Only ciphertext confirmed by central is eligible to be served. No archive
/// keys, filesystem access, or unverified peer responses enter this cache.
struct BlobCache {
    entries: VecDeque<(BlobData, Instant)>,
    bytes: usize,
}
impl BlobCache {
    fn new() -> Self {
        Self {
            entries: VecDeque::new(),
            bytes: 0,
        }
    }
    fn prune(&mut self) {
        while self.entries.front().is_some_and(|e| e.1.elapsed() >= TTL) {
            self.pop();
        }
    }
    fn pop(&mut self) {
        if let Some((blob, _)) = self.entries.pop_front() {
            self.bytes -= blob.id.len() + blob.data.len();
        }
    }
    fn insert(&mut self, blob: BlobData) {
        self.prune();
        if self.entries.iter().any(|e| e.0.id == blob.id) {
            return;
        }
        let size = blob.id.len() + blob.data.len();
        while self.entries.len() >= MAX_CACHED_BLOBS || self.bytes + size > MAX_CACHED_BYTES {
            self.pop();
        }
        self.bytes += size;
        self.entries.push_back((blob, Instant::now()));
    }
    fn get(&mut self, id: &str) -> Option<Value> {
        self.prune();
        self.entries
            .iter()
            .find(|e| e.0.id == id)
            .map(|e| e.0.value())
    }
}

struct BlobFetch {
    id: String,
    candidates: VecDeque<String>,
    start: Instant,
    attempts: u8,
}

#[derive(Deserialize)]
pub struct Input {
    pub id: Value,
    #[serde(flatten)]
    pub action: Command,
}
#[derive(Deserialize)]
#[serde(tag = "command", rename_all = "snake_case", deny_unknown_fields)]
pub enum Command {
    Login {
        server: Option<String>,
        username: String,
        password: String,
        device_name: Option<String>,
    },
    Resume {
        credentials: StoredCredentials,
    },
    Devices,
    ModelSyncAuthorize {
        to: String,
        password: String,
    },
    ModelSyncSend {
        to: String,
        permit: String,
        package: Value,
    },
    ModelSyncReceipt {
        receipt: String,
        status: String,
        added: usize,
        skipped: usize,
    },
    CompanionMode {
        public_key: Option<String>,
    },
    CompanionReply {
        request_id: String,
        payload: String,
    },
    Sync {
        operation: String,
        payload: Value,
    },
    Ping {
        to: String,
        payload: Option<Value>,
    },
    /// Safe CLI diagnostic: drop transport only, retain the authenticated cipher.
    DisconnectP2p {
        to: String,
    },
    Logout,
    Shutdown,
}
fn valid_command_id(id: &Value) -> bool {
    (id.is_null() || id.is_string() || id.is_number())
        && serde_json::to_vec(id).is_ok_and(|bytes| bytes.len() <= 1024)
}
fn parse(line: &[u8]) -> Result<Input> {
    if line.len() > model_sync::IPC_LIMIT {
        bail!("invalid local frame length");
    }
    let value: Value =
        serde_json::from_slice(line).map_err(|_| anyhow::anyhow!("invalid command JSON"))?;
    if line.len() > MAX_WIRE_BYTES && value["command"] != "model_sync_send" {
        bail!("command exceeds 64 KiB");
    }
    if !value.get("id").is_some_and(valid_command_id) {
        bail!("command requires a scalar id of at most 1024 bytes");
    }
    let allowed: &[&str] = match value.get("command").and_then(Value::as_str) {
        Some("login") => &[
            "id",
            "command",
            "server",
            "username",
            "password",
            "device_name",
        ],
        Some("resume") => &["id", "command", "credentials"],
        Some("model_sync_authorize") => &["id", "command", "to", "password"],
        Some("model_sync_send") => &["id", "command", "to", "permit", "package"],
        Some("model_sync_receipt") => &["id", "command", "receipt", "status", "added", "skipped"],
        Some("companion_mode") => &["id", "command", "public_key"],
        Some("companion_reply") => &["id", "command", "request_id", "payload"],
        Some("sync") => &["id", "command", "operation", "payload"],
        Some("ping") => &["id", "command", "to", "payload"],
        Some("disconnect_p2p") => &["id", "command", "to"],
        Some("devices" | "logout" | "shutdown") => &["id", "command"],
        _ => bail!("unknown command"),
    };
    if value
        .as_object()
        .is_none_or(|object| object.keys().any(|key| !allowed.contains(&key.as_str())))
    {
        bail!("unknown command field");
    }
    serde_json::from_value(value).map_err(|_| anyhow::anyhow!("invalid command fields"))
}

#[derive(Default, Serialize, Deserialize)]
struct Profile {
    credentials: Option<StoredCredentials>,
    #[serde(default)]
    pins: HashMap<String, String>,
}
fn save_profile(
    path: Option<&Path>,
    credentials: Option<&StoredCredentials>,
    pins: &HashMap<String, String>,
) -> Result<()> {
    if let Some(path) = path {
        let bytes = serde_json::to_vec(&Profile {
            credentials: credentials.cloned(),
            pins: pins.clone(),
        })?;
        if bytes.len() > 1024 * 1024 {
            bail!("profile exceeds size bound");
        }
        gap::write_private_atomic(path, &bytes)
            .map_err(|_| anyhow::anyhow!("cannot save private profile"))?;
    }
    Ok(())
}
fn load_profile(path: &Path) -> Result<Profile> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Profile::default()),
        Err(_) => bail!("cannot read profile"),
    };
    if !metadata.is_file() || metadata.file_type().is_symlink() || metadata.len() > 1024 * 1024 {
        bail!("unsafe profile file");
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o077 != 0 {
            bail!("profile must have private 0600 permissions");
        }
    }
    let bytes = std::fs::read(path).map_err(|_| anyhow::anyhow!("cannot read profile"))?;
    let mut profile: Profile =
        serde_json::from_slice(&bytes).map_err(|_| anyhow::anyhow!("invalid profile"))?;
    if profile.pins.len() > 4096 {
        bail!("profile contains too many pins");
    }
    if let Some(c) = profile.credentials.as_mut() {
        c.validate()?;
    }
    Ok(profile)
}

struct Peer {
    epoch: String,
    ephemeral: Ephemeral,
    hello: Option<PeerHello>,
    cipher: Option<SessionCipher>,
    rtc: Option<Rtc>,
    rtc_failed: bool,
    touched: Instant,
}
struct Pending {
    command_id: Value,
    peer: String,
    message: PeerMessage,
    start: Instant,
    sent: Option<Instant>,
    p2p_sent: bool,
    relay_sent: bool,
    reason: Option<&'static str>,
    sent_epoch: Option<String>,
    blob: Option<BlobFetch>,
}
/// Cache the response, not the encrypted envelope: retries can span crypto epochs.
struct ResponseCache {
    entries: VecDeque<(String, String, PeerMessage, Instant)>,
}
impl ResponseCache {
    fn new() -> Self {
        Self {
            entries: VecDeque::new(),
        }
    }
    fn prune(&mut self) {
        while self.entries.front().is_some_and(|e| e.3.elapsed() >= TTL) {
            self.entries.pop_front();
        }
    }
    fn get(&mut self, peer: &str, id: &str) -> Option<PeerMessage> {
        self.prune();
        self.entries
            .iter()
            .find(|e| e.0 == peer && e.1 == id)
            .map(|e| e.2.clone())
    }
    fn insert(&mut self, peer: String, id: String, response: PeerMessage) {
        self.prune();
        if self.entries.len() >= 1024 {
            self.entries.pop_front();
        }
        self.entries.push_back((peer, id, response, Instant::now()));
    }
}

struct Bridge {
    output: mpsc::Sender<Value>,
    profile: Option<PathBuf>,
    pins: HashMap<String, String>,
    credentials: Option<StoredCredentials>,
    account: Option<Account>,
    api: Option<Api>,
    devices: Vec<Device>,
    stun: Vec<String>,
    online: bool,
    upgrade_required: bool,
    status: &'static str,
    disable_p2p: bool,
    network: Option<JoinHandle<()>>,
    wire: Option<mpsc::Sender<ClientFrame>>,
    net_tx: mpsc::Sender<NetEvent>,
    net_rx: mpsc::Receiver<NetEvent>,
    rtc_tx: mpsc::Sender<RtcEvent>,
    rtc_rx: mpsc::Receiver<RtcEvent>,
    peers: HashMap<String, Peer>,
    retired: VecDeque<(String, String, Instant)>,
    pending: HashMap<String, Pending>,
    responses: ResponseCache,
    blobs: BlobCache,
    models: model_sync::Transfers,
    model_vault: bool,
}
impl Bridge {
    fn new(
        output: mpsc::Sender<Value>,
        profile: Option<PathBuf>,
        disable_p2p: bool,
        pins: HashMap<String, String>,
    ) -> Self {
        let (net_tx, net_rx) = mpsc::channel(256);
        let (rtc_tx, rtc_rx) = mpsc::channel(256);
        Self {
            output,
            profile,
            pins,
            credentials: None,
            account: None,
            api: None,
            devices: vec![],
            stun: vec![],
            online: false,
            upgrade_required: false,
            status: "signed_out",
            disable_p2p,
            network: None,
            wire: None,
            net_tx,
            net_rx,
            rtc_tx,
            rtc_rx,
            peers: HashMap::new(),
            retired: VecDeque::new(),
            pending: HashMap::new(),
            responses: ResponseCache::new(),
            blobs: BlobCache::new(),
            models: Default::default(),
            model_vault: false,
        }
    }
    async fn emit(&self, value: Value) {
        let _ = self.output.send(value).await;
    }
    async fn result(&self, id: Value, result: Result<Value>) {
        self.emit(match result {
            Ok(value) => json!({"event":"result","id":id,"ok":true,"result":value}),
            Err(error) => json!({"event":"result","id":id,"ok":false,"error":error.to_string()}),
        })
        .await;
    }
    async fn state(&self) {
        self.emit(json!({
            "event": "state",
            "server": self.api.as_ref().map(|a| a.server.as_str()).unwrap_or(client::DEFAULT_SERVER),
            "account": self.account,
            "device_id": self.credentials.as_ref().map(|c| &c.device_id),
            "devices": self.devices,
            "status": self.status,
            "upgrade_required": self.upgrade_required,
        })).await;
    }
    async fn notice(&self, peer: Option<&str>, message: &str) {
        self.emit(json!({"event":"status","peer_id":peer,"message":message}))
            .await;
    }
    fn persist(&self) -> Result<()> {
        save_profile(
            self.profile.as_deref(),
            self.credentials.as_ref(),
            &self.pins,
        )
    }
    fn send(&self, frame: ClientFrame) -> Result<()> {
        if !self.online {
            bail!("central is offline");
        }
        if serde_json::to_vec(&frame)?.len() > MAX_WIRE_BYTES {
            bail!("wire frame exceeds 64 KiB");
        }
        self.wire
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("not connected"))?
            .try_send(frame)
            .map_err(|_| anyhow::anyhow!("central writer busy"))
    }
    fn signal(&self, peer: &str, epoch: &str, signal: PeerSignal) -> Result<()> {
        self.send(ClientFrame::Signal {
            to: peer.into(),
            connection_id: epoch.into(),
            body: serde_json::to_value(signal)?,
        })
    }
    async fn clear(&mut self, reason: &str) {
        if let Some(task) = self.network.take() {
            task.abort();
            let _ = task.await;
        }
        self.wire = None;
        self.online = false;
        self.upgrade_required = false;
        for (_, peer) in self.peers.drain() {
            if let Some(rtc) = peer.rtc {
                rtc.close().await;
            }
        }
        for (_, pending) in self.pending.drain() {
            let _ = self
                .output
                .send(json!({"event":"result","id":pending.command_id,"ok":false,"error":reason}))
                .await;
        }
        while self.net_rx.try_recv().is_ok() {}
        while self.rtc_rx.try_recv().is_ok() {}
        self.credentials = None;
        self.account = None;
        self.api = None;
        self.devices.clear();
        self.stun.clear();
        self.retired.clear();
        self.models = Default::default();
        self.responses = ResponseCache::new();
        self.blobs = BlobCache::new();
        self.status = "signed_out";
    }
    async fn activate(&mut self, mut credentials: StoredCredentials) -> Result<()> {
        credentials.validate()?;
        let api = Api::new(&credentials.server)?;
        let account = api.me(&credentials.token).await?;
        if account.id != credentials.account_id || account.username != credentials.username {
            bail!("stored account does not match session");
        }
        let devices = api.devices(&credentials.token).await?;
        let local = devices
            .iter()
            .find(|d| d.id == credentials.device_id)
            .ok_or_else(|| anyhow::anyhow!("device was revoked; login required"))?;
        if local.public_key != Identity::from_seed(&credentials.seed)?.public_key() {
            bail!("device identity mismatch; login required");
        }
        let mut new_pins = 0;
        for (peer, key) in &credentials.pinned_keys {
            let pin = serde_json::to_string(&(&credentials.server, &credentials.account_id, peer))?;
            if !self.pins.contains_key(&pin) {
                new_pins += 1;
            }
            if self.pins.get(&pin).is_some_and(|old| old != key) {
                bail!("stored peer pins conflict; refusing identity change");
            }
        }
        if self.pins.len() + new_pins > 4096 {
            bail!("peer pin store full");
        }
        for (peer, key) in &credentials.pinned_keys {
            self.pins.insert(
                serde_json::to_string(&(&credentials.server, &credentials.account_id, peer))?,
                key.clone(),
            );
        }
        // Export only this account's pins, never previous-account state.
        for (pin, key) in &self.pins {
            if let Ok((server, account, peer)) =
                serde_json::from_str::<(String, String, String)>(pin)
                && server == credentials.server
                && account == credentials.account_id
            {
                credentials.pinned_keys.insert(peer, key.clone());
            }
        }
        credentials.validate()?;
        self.credentials = Some(credentials.clone());
        self.api = Some(api);
        self.account = Some(account);
        self.devices = devices;
        if let Err(error) = self.persist() {
            self.clear("profile write failed").await;
            return Err(error);
        }
        self.emit(json!({"event":"credentials","credentials":credentials}))
            .await;
        self.status = "connecting";
        self.state().await;
        let (tx, rx) = mpsc::channel(256);
        self.wire = Some(tx);
        self.network = Some(tokio::spawn(client::websocket(
            credentials,
            self.net_tx.clone(),
            rx,
        )));
        Ok(())
    }
    async fn authenticate(
        &mut self,
        server: Option<String>,
        username: String,
        password: String,
        device_name: Option<String>,
    ) -> Result<Value> {
        self.clear("account changed").await;
        // Clear old persisted credentials even when the next login fails.
        self.emit(json!({"event":"credentials","credentials":null}))
            .await;
        self.state().await;
        self.persist()?;
        if username.is_empty()
            || username.len() > 256
            || password.is_empty()
            || password.len() > 4096
        {
            bail!("invalid username or password length");
        }
        let api = Api::new(server.as_deref().unwrap_or(client::DEFAULT_SERVER))?;
        let auth = api.authenticate(Credentials { username, password }).await?;
        client::validate_token(&auth.token)?;
        let identity = Identity::generate();
        let name = device_name.unwrap_or_else(|| format!("Agrippa {}", std::env::consts::OS));
        if name.is_empty() || name.len() > 128 {
            bail!("invalid device name");
        }
        let device = api
            .register_device(&auth.token, &auth.account.id, &identity, &name)
            .await?;
        let credentials = StoredCredentials {
            server: api.server.clone(),
            token: auth.token,
            device_id: device.id,
            seed: identity.seed(),
            username: auth.account.username,
            account_id: auth.account.id,
            pinned_keys: HashMap::new(),
        };
        self.activate(credentials).await?;
        Ok(json!({"device_id":self.credentials.as_ref().map(|c| &c.device_id)}))
    }
    async fn command(&mut self, input: Input) -> bool {
        let Input { id, action } = input;
        let result = match action {
            Command::Login {
                server,
                username,
                password,
                device_name,
            } => {
                self.authenticate(server, username, password, device_name)
                    .await
            }
            Command::Resume { credentials } => {
                self.clear("account changed").await;
                // A transient connectivity failure must not erase a saved login.
                // activate emits/persists replacement credentials only after validation.
                self.state().await;
                self.activate(credentials)
                    .await
                    .map(|_| json!({"resumed":true}))
            }
            Command::Sync { .. }
            | Command::ModelSyncAuthorize { .. }
            | Command::ModelSyncSend { .. }
            | Command::ModelSyncReceipt { .. }
            | Command::CompanionMode { .. }
            | Command::CompanionReply { .. }
                if self.upgrade_required =>
            {
                Err(anyhow::anyhow!(
                    "Update Agrippa Central and reconnect to enable encrypted sync and chat sharing."
                ))
            }
            Command::CompanionMode { public_key } => self
                .send(ClientFrame::CompanionMode { public_key })
                .map(|_| json!({})),
            Command::CompanionReply {
                request_id,
                payload,
            } => self
                .send(ClientFrame::CompanionReply {
                    request_id,
                    payload,
                })
                .map(|_| json!({})),
            Command::ModelSyncAuthorize { to, password } => {
                self.authorize_models(to, password).await
            }
            Command::ModelSyncSend {
                to,
                permit,
                package,
            } => match self.send_models(id.clone(), to, permit, package).await {
                Ok(()) => return false,
                Err(e) => Err(e),
            },
            Command::ModelSyncReceipt {
                receipt,
                status,
                added,
                skipped,
            } => self.model_receipt(receipt, status, added, skipped).await,
            Command::Devices => self
                .refresh()
                .await
                .map(|_| json!({"devices":self.devices})),
            Command::Sync { operation, payload } => {
                if !self.online && self.credentials.is_some() {
                    Err(anyhow::anyhow!("central is offline; wait for online state"))
                } else if operation == "blob.get" {
                    match self.blob_get(id.clone(), payload).await {
                        Ok(()) => return false, // The event loop must receive the RTC response.
                        Err(error) => Err(error),
                    }
                } else {
                    self.sync(operation, payload).await
                }
            }
            Command::Ping { to, payload } => {
                match self
                    .ping(id.clone(), to, payload.unwrap_or(Value::Null))
                    .await
                {
                    Ok(()) => return false,
                    Err(error) => Err(error),
                }
            }
            Command::DisconnectP2p { to } => {
                if let Some(peer) = self.peers.get_mut(&to) {
                    peer.rtc_failed = true;
                    if let Some(rtc) = peer.rtc.take() {
                        rtc.close().await;
                    }
                    Ok(json!({"peer_id":to,"p2p_disconnected":true}))
                } else {
                    Err(anyhow::anyhow!("peer session unavailable"))
                }
            }
            Command::Logout => {
                let session = self
                    .api
                    .clone()
                    .zip(self.credentials.as_ref().map(|c| c.token.clone()));
                self.clear("logged out").await;
                self.pins.clear();
                let saved = self.persist();
                self.emit(json!({"event":"credentials","credentials":null}))
                    .await;
                self.state().await;
                // Local logout is immediate even if the revoke request times out.
                let revoke = match session {
                    Some((api, token)) => api.logout(&token).await,
                    None => Ok(()),
                };
                revoke.and(saved).map(|_| json!({"logged_out":true}))
            }
            Command::Shutdown => {
                self.result(id, Ok(json!({"shutdown":true}))).await;
                return true;
            }
        };
        self.result(id, result).await;
        false
    }
    async fn sync(&mut self, operation: String, payload: Value) -> Result<Value> {
        let upload = if operation == "blob.put" {
            let id = payload
                .get("id")
                .and_then(Value::as_str)
                .ok_or_else(|| anyhow::anyhow!("invalid blob upload"))?;
            Some(BlobData::parse(payload.clone(), id)?)
        } else {
            None
        };
        let (api, credentials) = self
            .api
            .as_ref()
            .zip(self.credentials.as_ref())
            .ok_or_else(|| anyhow::anyhow!("login required"))?;
        // Never publish or acknowledge blob.put based on the peer cache. Central
        // must commit it first, including immutable-collision/quota checks.
        let result = api.sync(credentials, operation, payload).await?;
        if let Some(blob) = upload {
            if result["id"] != blob.id || !result["stored"].is_boolean() {
                bail!("invalid durable blob acknowledgement");
            }
            self.blobs.insert(blob);
        }
        Ok(result)
    }
    async fn blob_result(&self, command_id: Value, result: Result<Value>, transport: &str) {
        match result {
            Ok(value) => self.emit(json!({"event":"result","id":command_id,"ok":true,"result":value,"transport":transport})).await,
            Err(error) => self.result(command_id, Err(error)).await,
        }
    }
    async fn central_blob(&mut self, command_id: Value, id: String) {
        let result = async {
            let value = self.sync("blob.get".into(), json!({"id":id})).await?;
            let blob = BlobData::parse(value, &id)?;
            let value = blob.value();
            self.blobs.insert(blob);
            Ok(value)
        }
        .await;
        // Metadata on the private result event, not inside Python's unchanged DTO.
        self.blob_result(command_id, result, "central").await;
    }
    async fn blob_get(&mut self, command_id: Value, payload: Value) -> Result<()> {
        let request: BlobGet =
            serde_json::from_value(payload).map_err(|_| anyhow::anyhow!("invalid blob request"))?;
        validate_blob_id(&request.id)?;
        if self.credentials.is_none() {
            bail!("login required");
        }
        if self.pending.len() >= MAX_PENDING {
            bail!("too many pending requests");
        }
        // Fresh directory membership, not a long-lived cached authorization.
        let refreshed = self.refresh().await.is_ok();
        let mut candidates: Vec<_> = self
            .devices
            .iter()
            .filter(|d| {
                d.online
                    && self
                        .credentials
                        .as_ref()
                        .is_some_and(|c| d.id != c.device_id)
            })
            .map(|d| d.id.clone())
            .collect();
        candidates.sort_by_key(|id| {
            (
                !self
                    .peers
                    .get(id)
                    .is_some_and(|p| p.rtc.as_ref().is_some_and(Rtc::open) && !p.rtc_failed),
                id.clone(),
            )
        });
        candidates.truncate(3);
        if !refreshed || !self.online || self.disable_p2p {
            candidates.clear();
        }
        self.next_blob(
            command_id,
            BlobFetch {
                id: request.id,
                candidates: candidates.into(),
                start: Instant::now(),
                attempts: 0,
            },
        )
        .await;
        Ok(())
    }
    async fn next_blob(&mut self, command_id: Value, mut blob: BlobFetch) {
        while blob.start.elapsed() < BLOB_PEER_BUDGET && self.online {
            let Some(peer) = blob.candidates.pop_front() else {
                break;
            };
            if self.pinned_key(&peer).await.is_err() || self.ensure_peer(&peer).is_err() {
                continue;
            }
            let id = uuid::Uuid::new_v4().to_string();
            let message = PeerMessage::Request {
                id: id.clone(),
                method: "blob.get".into(),
                payload: json!({"id":blob.id}),
            };
            blob.attempts = 0;
            self.pending.insert(
                id,
                Pending {
                    command_id,
                    peer,
                    message,
                    start: Instant::now(),
                    sent: None,
                    p2p_sent: false,
                    relay_sent: false,
                    reason: None,
                    sent_epoch: None,
                    blob: Some(blob),
                },
            );
            return;
        }
        self.central_blob(command_id, blob.id).await;
    }
    fn ensure_peer(&mut self, peer: &str) -> Result<()> {
        if !self.peers.contains_key(peer) {
            if self.peers.len() >= MAX_PEERS {
                bail!("too many peer connections");
            }
            let p = self.new_peer(peer, uuid::Uuid::new_v4().to_string())?;
            self.signal(
                peer,
                &p.epoch,
                PeerSignal::Hello {
                    hello: p.ephemeral.hello.clone(),
                },
            )?;
            self.peers.insert(peer.into(), p);
        }
        Ok(())
    }
    async fn refresh(&mut self) -> Result<()> {
        let (api, credentials) = self
            .api
            .as_ref()
            .zip(self.credentials.as_ref())
            .ok_or_else(|| anyhow::anyhow!("login required"))?;
        let devices = api.devices(&credentials.token).await?;
        self.update_devices(devices).await;
        if self.credentials.is_none() {
            bail!("device was revoked; login required");
        }
        self.state().await;
        Ok(())
    }
    async fn pinned_key(&mut self, peer: &str) -> Result<String> {
        let c = self
            .credentials
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("login required"))?;
        if peer == c.device_id {
            bail!("cannot connect to self");
        }
        let device = self
            .devices
            .iter()
            .find(|d| d.id == peer)
            .ok_or_else(|| anyhow::anyhow!("peer not in account directory"))?;
        let key = device.public_key.clone();
        let pin = serde_json::to_string(&(&c.server, &c.account_id, peer))?;
        match self.pins.get(&pin) {
            Some(previous) if previous != &key => {
                bail!("peer identity changed; refusing automatic connection")
            }
            Some(_) => (),
            None => {
                if self.pins.len() >= 4096 {
                    bail!("peer pin store full");
                }
                self.pins.insert(pin.clone(), key.clone());
                self.credentials
                    .as_mut()
                    .unwrap()
                    .pinned_keys
                    .insert(peer.into(), key.clone());
                let saved = self
                    .credentials
                    .as_mut()
                    .unwrap()
                    .validate()
                    .and_then(|_| self.persist());
                if let Err(e) = saved {
                    self.pins.remove(&pin);
                    self.credentials.as_mut().unwrap().pinned_keys.remove(peer);
                    return Err(e);
                }
                self.emit(json!({"event":"credentials","credentials":self.credentials}))
                    .await;
            }
        }
        Ok(key)
    }
    async fn update_devices(&mut self, devices: Vec<Device>) {
        if let Some(c) = &self.credentials
            && !devices.iter().any(|d| {
                d.id == c.device_id
                    && Identity::from_seed(&c.seed).is_ok_and(|i| i.public_key() == d.public_key)
            })
        {
            self.clear("device was revoked; login required").await;
            let _ = self.persist();
            self.emit(json!({"event":"credentials","credentials":null}))
                .await;
            self.status = "login_required";
            return;
        }
        self.devices = devices;
        let peers: Vec<String> = self.peers.keys().cloned().collect();
        for peer in peers {
            if self.pinned_key(&peer).await.is_err() {
                self.remove_peer(&peer).await;
                self.notice(
                    Some(&peer),
                    "peer removed or key changed; connection rejected",
                )
                .await;
            }
        }
    }
    async fn remove_peer(&mut self, peer: &str) {
        if let Some(p) = self.peers.remove(peer) {
            if let Some(rtc) = p.rtc {
                rtc.close().await;
            }
            if self.retired.len() >= 1024 {
                self.retired.pop_front();
            }
            self.retired
                .push_back((peer.into(), p.epoch, Instant::now()));
        }
    }
    fn new_peer(&self, peer: &str, epoch: String) -> Result<Peer> {
        let c = self
            .credentials
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("login required"))?;
        let identity = Identity::from_seed(&c.seed)?;
        Ok(Peer {
            ephemeral: Ephemeral::new(&identity, &c.account_id, &c.device_id, peer, &epoch),
            epoch,
            hello: None,
            cipher: None,
            rtc: None,
            rtc_failed: self.disable_p2p,
            touched: Instant::now(),
        })
    }
    async fn ping(&mut self, command_id: Value, peer: String, payload: Value) -> Result<()> {
        self.queue_peer_request(command_id, peer, "ping", payload)
            .await
            .map(|_| ())
    }
    async fn queue_peer_request(
        &mut self,
        command_id: Value,
        peer: String,
        method: &str,
        payload: Value,
    ) -> Result<String> {
        if !self.online {
            bail!("central is offline; wait for online state");
        }
        if self.pending.len() >= MAX_PENDING {
            bail!("too many pending requests");
        }
        self.pinned_key(&peer).await?;
        let id = uuid::Uuid::new_v4().to_string();
        let message = PeerMessage::Request {
            id: id.clone(),
            method: method.into(),
            payload,
        };
        // Validate the actual protocol message size, including the generated stable id.
        if serde_json::to_vec(&message)?.len() > MAX_PAYLOAD_BYTES {
            bail!("peer payload exceeds 16 KiB protocol bound");
        }
        self.ensure_peer(&peer)?;
        self.pending.insert(
            id.clone(),
            Pending {
                command_id,
                peer,
                message,
                start: Instant::now(),
                sent: None,
                p2p_sent: false,
                relay_sent: false,
                reason: None,
                sent_epoch: None,
                blob: None,
            },
        );
        Ok(id)
    }
    async fn peer_signal(&mut self, peer: String, epoch: String, signal: PeerSignal) -> Result<()> {
        if epoch.len() > 64 || uuid::Uuid::parse_str(&epoch).is_err() {
            bail!("invalid connection epoch");
        }
        let key = self.pinned_key(&peer).await?;
        if self
            .retired
            .iter()
            .any(|(p, e, _)| p == &peer && e == &epoch)
        {
            return Ok(());
        }
        if let PeerSignal::Hello { hello } = signal {
            let c = self
                .credentials
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("login required"))?;
            // Verify before replacing any established session or allocating RTC resources.
            let identity = Identity::from_seed(&c.seed)?;
            let probe = Ephemeral::new(&identity, &c.account_id, &c.device_id, &peer, &epoch);
            probe.establish(&key, &hello, &c.account_id, &c.device_id, &peer, &epoch)?;
            let same = self.peers.get(&peer).is_some_and(|p| p.epoch == epoch);
            if !same {
                if let Some(old) = self.peers.get(&peer) {
                    // Simultaneous initiators converge on the lexicographically smaller UUID.
                    if old.cipher.is_none() && old.epoch < epoch {
                        return Ok(());
                    }
                }
                self.remove_peer(&peer).await;
                if self.peers.len() >= MAX_PEERS {
                    bail!("too many peer connections");
                }
                let p = self.new_peer(&peer, epoch.clone())?;
                self.signal(
                    &peer,
                    &epoch,
                    PeerSignal::Hello {
                        hello: p.ephemeral.hello.clone(),
                    },
                )?;
                self.peers.insert(peer.clone(), p);
            }
            let c = self.credentials.as_ref().unwrap();
            let p = self.peers.get_mut(&peer).unwrap();
            if let Some(previous) = &p.hello {
                if serde_json::to_vec(previous)? != serde_json::to_vec(&hello)? {
                    bail!("hello changed inside connection epoch");
                }
                return Ok(());
            }
            p.cipher = Some(p.ephemeral.establish(
                &key,
                &hello,
                &c.account_id,
                &c.device_id,
                &peer,
                &epoch,
            )?);
            p.hello = Some(hello);
            p.touched = Instant::now();
            if !self.disable_p2p {
                match Rtc::new(&peer, &epoch, &self.stun, self.rtc_tx.clone()).await {
                    Ok(mut rtc) => {
                        if c.device_id < peer {
                            match rtc.offer(&peer, &epoch, self.rtc_tx.clone()).await {
                                Ok(offer) => {
                                    self.signal(&peer, &epoch, offer)?;
                                }
                                Err(_) => {
                                    rtc.close().await;
                                    self.peers.get_mut(&peer).unwrap().rtc_failed = true;
                                    return Ok(());
                                }
                            }
                        }
                        self.peers.get_mut(&peer).unwrap().rtc = Some(rtc);
                    }
                    Err(_) => self.peers.get_mut(&peer).unwrap().rtc_failed = true,
                }
            }
        } else {
            let Some(p) = self
                .peers
                .get_mut(&peer)
                .filter(|p| p.epoch == epoch && p.cipher.is_some())
            else {
                return Ok(());
            };
            if let Some(rtc) = p.rtc.as_mut() {
                match rtc.signal(signal).await {
                    Ok(Some(answer)) => self.signal(&peer, &epoch, answer)?,
                    Ok(None) => (),
                    Err(_) => {
                        p.rtc_failed = true;
                        self.notice(
                            Some(&peer),
                            "P2P negotiation failed; encrypted relay available",
                        )
                        .await;
                    }
                }
            }
        }
        Ok(())
    }
    async fn send_message(&self, peer: &str, message: &PeerMessage, p2p: bool) -> Result<()> {
        let p = self
            .peers
            .get(peer)
            .ok_or_else(|| anyhow::anyhow!("peer session unavailable"))?;
        let cipher = p
            .cipher
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("peer handshake incomplete"))?;
        let id = match message {
            PeerMessage::Request { id, .. }
            | PeerMessage::Response { id, .. }
            | PeerMessage::Ack { id } => id,
        };
        let envelope = cipher.seal(id, message)?;
        if p2p {
            p.rtc
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("P2P unavailable"))?
                .send(&envelope)
                .await
        } else {
            self.send(ClientFrame::Relay {
                to: peer.into(),
                connection_id: p.epoch.clone(),
                envelope,
            })
        }
    }
    async fn serve_blob(
        &mut self,
        peer: &str,
        epoch: &str,
        id: String,
        payload: Value,
        via_p2p: bool,
    ) -> PeerMessage {
        let result = async {
            if !via_p2p || !self.online {
                bail!("blob requires authenticated P2P");
            }
            let request: BlobGet = serde_json::from_value(payload)
                .map_err(|_| anyhow::anyhow!("invalid blob request"))?;
            validate_blob_id(&request.id)?;
            self.refresh().await?;
            self.pinned_key(peer).await?;
            if !self.online
                || !self.devices.iter().any(|d| d.id == peer && d.online)
                || !self
                    .peers
                    .get(peer)
                    .is_some_and(|p| p.epoch == epoch && p.cipher.is_some())
            {
                bail!("peer unavailable");
            }
            self.blobs
                .get(&request.id)
                .ok_or_else(|| anyhow::anyhow!("blob unavailable"))
        }
        .await;
        let response = match result {
            Ok(result) => PeerMessage::Response {
                id: id.clone(),
                ok: true,
                result,
                error: None,
            },
            Err(_) => PeerMessage::Response {
                id: id.clone(),
                ok: false,
                result: Value::Null,
                error: Some("blob unavailable".into()),
            },
        };
        // Includes DTO overhead and the base64 already present in the blob. The
        // SessionCipher adds its own AEAD + outer-base64 bound; never enlarge it.
        if serde_json::to_vec(&response).is_ok_and(|b| b.len() <= MAX_PAYLOAD_BYTES) {
            response
        } else {
            PeerMessage::Response {
                id,
                ok: false,
                result: Value::Null,
                error: Some("blob exceeds peer frame bound".into()),
            }
        }
    }
    async fn envelope(
        &mut self,
        peer: &str,
        epoch: &str,
        envelope: Envelope,
        via_p2p: bool,
    ) -> Result<()> {
        if !self.online {
            bail!("peer authorization unavailable while central is offline");
        }
        self.pinned_key(peer).await?;
        let Some(p) = self.peers.get_mut(peer).filter(|p| p.epoch == epoch) else {
            return Ok(());
        };
        let message = p
            .cipher
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("peer handshake incomplete"))?
            .open(&envelope)?;
        let id = match &message {
            PeerMessage::Request { id, .. }
            | PeerMessage::Response { id, .. }
            | PeerMessage::Ack { id } => id,
        };
        if *id != envelope.message_id || id.is_empty() || id.len() > 128 {
            bail!("invalid peer message id");
        }
        p.touched = Instant::now();
        match message {
            PeerMessage::Request {
                id,
                method,
                payload,
            } => {
                if method == "models.offer.v1" || method == "models.part.v1" {
                    self.model_request(peer, epoch, id, &method, payload, via_p2p)
                        .await;
                    return Ok(());
                }
                if method == "blob.get" {
                    // This reads bounded
                    // helper memory, never arbitrary paths or central on behalf
                    // of a caller. Revalidate even duplicate requests.
                    let response = self.serve_blob(peer, epoch, id, payload, via_p2p).await;
                    let _ = self.send_message(peer, &response, via_p2p).await;
                    return Ok(());
                }
                let response = if let Some(response) = self.responses.get(peer, &id) {
                    response
                } else {
                    let allowed = method == "ping" || method == "echo";
                    let response = PeerMessage::Response {
                        id: id.clone(),
                        ok: allowed,
                        result: if allowed { payload } else { Value::Null },
                        error: if allowed {
                            None
                        } else {
                            Some("method not allowed".into())
                        },
                    };
                    // Reserve response overhead inside the protocol's plaintext bound.
                    let response = if serde_json::to_vec(&response)?.len() > MAX_PAYLOAD_BYTES {
                        PeerMessage::Response {
                            id: id.clone(),
                            ok: false,
                            result: Value::Null,
                            error: Some("response exceeds payload bound".into()),
                        }
                    } else {
                        response
                    };
                    self.responses
                        .insert(peer.into(), id.clone(), response.clone());
                    response
                };
                let _ = self
                    .send_message(peer, &PeerMessage::Ack { id }, via_p2p)
                    .await;
                if self.send_message(peer, &response, via_p2p).await.is_err() && via_p2p {
                    self.send_message(peer, &response, false).await?;
                }
            }
            PeerMessage::Response {
                id,
                ok,
                result,
                error,
            } => {
                if self.pending.get(&id).is_some_and(|p| {
                    p.peer == peer
                        && p.sent_epoch.as_deref() == Some(epoch)
                        && (p.p2p_sent || p.relay_sent)
                }) {
                    let pending = self.pending.remove(&id).unwrap();
                    if model_sync::is_model(&pending.message) {
                        self.model_response(pending, &id, ok && error.is_none(), result)
                            .await;
                        return Ok(());
                    }
                    if let Some(blob) = pending.blob {
                        let valid = if via_p2p && pending.p2p_sent && ok && error.is_none() {
                            BlobData::parse(result, &blob.id).ok()
                        } else {
                            None
                        };
                        if let Some(data) = valid {
                            // A pre-revocation frame queued on RTC is not enough.
                            // HTTP authorization is independent of this event loop.
                            let authorized = self.refresh().await.is_ok()
                                && self.online
                                && self.pinned_key(peer).await.is_ok()
                                && self.devices.iter().any(|d| d.id == peer && d.online)
                                && self.peers.get(peer).is_some_and(|p| p.epoch == epoch);
                            if authorized {
                                // Never serve unverified peer data from our cache.
                                self.blob_result(pending.command_id, Ok(data.value()), "p2p")
                                    .await;
                                return Ok(());
                            }
                        }
                        self.next_blob(pending.command_id, blob).await;
                        return Ok(());
                    }
                    if ok {
                        let path = if via_p2p && pending.p2p_sent {
                            "p2p"
                        } else {
                            "relay"
                        };
                        self.result(pending.command_id, Ok(json!({"path":path,"peer_id":peer,"rtt_ms":pending.start.elapsed().as_millis() as u64,"payload":result,"reason":pending.reason}))).await;
                    } else {
                        self.result(
                            pending.command_id,
                            Err(anyhow::anyhow!("peer rejected request")),
                        )
                        .await;
                    }
                }
            }
            PeerMessage::Ack { .. } => (), // ACK is not completion: retain pending until response.
        }
        Ok(())
    }
    async fn tick(&mut self) {
        self.expire_models().await;
        let ids: Vec<String> = self.pending.keys().cloned().collect();
        for id in ids {
            let pending = &self.pending[&id];
            if let Some(blob) = &pending.blob {
                let peer = self.peers.get(&pending.peer);
                let unavailable = !self.online
                    || !self
                        .devices
                        .iter()
                        .any(|d| d.id == pending.peer && d.online)
                    || peer.is_some_and(|p| p.rtc_failed);
                let expired = blob.start.elapsed() >= BLOB_PEER_BUDGET
                    || pending.start.elapsed() >= Duration::from_secs(4)
                    || pending
                        .sent
                        .is_some_and(|t| t.elapsed() >= Duration::from_secs(2));
                if unavailable || expired {
                    let pending = self.pending.remove(&id).unwrap();
                    self.next_blob(pending.command_id, pending.blob.unwrap())
                        .await;
                    continue;
                }
                let ready = peer
                    .is_some_and(|p| p.cipher.is_some() && p.rtc.as_ref().is_some_and(Rtc::open));
                let retry = pending.sent.is_none()
                    || (blob.attempts < 2
                        && pending
                            .sent
                            .is_some_and(|t| t.elapsed() >= Duration::from_millis(500)));
                if ready && retry {
                    let peer_id = pending.peer.clone();
                    let message = pending.message.clone();
                    let epoch = self.peers[&peer_id].epoch.clone();
                    if self.send_message(&peer_id, &message, true).await.is_ok() {
                        let pending = self.pending.get_mut(&id).unwrap();
                        pending.p2p_sent = true;
                        pending.sent_epoch = Some(epoch);
                        // Timeout is measured from the FIRST send, not reset by retries.
                        pending.sent.get_or_insert_with(Instant::now);
                        pending.blob.as_mut().unwrap().attempts += 1;
                    } else {
                        self.peers.get_mut(&peer_id).unwrap().rtc_failed = true;
                    }
                }
                continue;
            }
            if pending.start.elapsed() > Duration::from_secs(25) {
                let p = self.pending.remove(&id).unwrap();
                let reason = if model_sync::is_model(&p.message) {
                    self.clear_sending();
                    "model_timeout"
                } else {
                    "peer request timed out"
                };
                self.result(p.command_id, Err(anyhow::anyhow!(reason)))
                    .await;
                continue;
            }
            let Some(peer) = self.peers.get(&pending.peer).filter(|p| p.cipher.is_some()) else {
                continue;
            };
            let ready = peer.rtc.as_ref().is_some_and(Rtc::open) && !peer.rtc_failed;
            let fallback = self.disable_p2p
                || (model_sync::is_model(&pending.message) && !ready)
                || peer.rtc_failed
                || pending.start.elapsed() >= Duration::from_secs(10)
                || (pending.p2p_sent
                    && pending
                        .sent
                        .is_some_and(|t| t.elapsed() >= Duration::from_secs(3)));
            let retry = pending.relay_sent
                && pending
                    .sent
                    .is_some_and(|t| t.elapsed() >= Duration::from_secs(3));
            let p2p = ready && !fallback && !pending.p2p_sent;
            if !p2p && !((fallback && !pending.relay_sent) || retry) {
                continue;
            }
            let peer_id = pending.peer.clone();
            let message = pending.message.clone();
            let epoch = peer.epoch.clone();
            let sent = self.send_message(&peer_id, &message, p2p).await;
            let pending = self.pending.get_mut(&id).unwrap();
            if sent.is_ok() {
                pending.sent_epoch = Some(epoch);
                pending.sent = Some(Instant::now());
                if p2p {
                    pending.p2p_sent = true;
                } else {
                    pending.relay_sent = true;
                    pending.reason = Some(if self.disable_p2p {
                        "p2p_disabled"
                    } else if pending.p2p_sent {
                        "datachannel_response_timeout"
                    } else {
                        "p2p_unavailable_or_timeout"
                    });
                }
            } else if p2p && let Some(peer) = self.peers.get_mut(&peer_id) {
                peer.rtc_failed = true;
            }
        }
        while self.retired.front().is_some_and(|e| e.2.elapsed() >= TTL) {
            self.retired.pop_front();
        }
        self.responses.prune();
        self.blobs.prune();
        let idle: Vec<_> = self
            .peers
            .iter()
            .filter(|(id, p)| {
                p.touched.elapsed() >= TTL && !self.pending.values().any(|q| &q.peer == *id)
            })
            .map(|(id, _)| id.clone())
            .collect();
        for peer in idle {
            self.remove_peer(&peer).await;
        }
    }
    async fn network(&mut self, event: NetEvent) {
        match event {
            NetEvent::Frame(ServerFrame::Ready {
                account,
                device_id,
                stun_urls,
                desktop_protocol,
            }) => {
                if !self
                    .credentials
                    .as_ref()
                    .is_some_and(|c| c.account_id == account.id && c.device_id == device_id)
                {
                    self.clear("central identity mismatch").await;
                    self.state().await;
                    return;
                }
                self.online = true;
                self.upgrade_required = desktop_protocol < DESKTOP_PROTOCOL;
                self.account = Some(account);
                self.stun = stun_urls;
                self.status = "online";
                if self.refresh().await.is_err() {
                    self.notice(None, "device directory refresh failed").await;
                }
                self.state().await;
            }
            NetEvent::Frame(ServerFrame::Presence { devices }) => {
                self.update_devices(devices).await;
                self.state().await;
            }
            NetEvent::Frame(ServerFrame::CompanionRequest {
                request_id,
                payload,
            }) if self.online && !self.upgrade_required => {
                self.emit(
                    json!({"event":"companion_request","request_id":request_id,"payload":payload}),
                )
                .await;
            }
            NetEvent::Frame(ServerFrame::Signal {
                from,
                connection_id,
                body,
            }) => {
                if let Ok(signal) = serde_json::from_value::<PeerSignal>(body)
                    && self
                        .peer_signal(from.clone(), connection_id, signal)
                        .await
                        .is_err()
                {
                    self.notice(Some(&from), "peer signaling rejected").await;
                }
            }
            NetEvent::Frame(ServerFrame::Relay {
                from,
                connection_id,
                envelope,
            }) => {
                if self
                    .envelope(&from, &connection_id, envelope, false)
                    .await
                    .is_err()
                {
                    self.notice(Some(&from), "invalid encrypted relay rejected")
                        .await;
                }
            }
            NetEvent::Frame(ServerFrame::Error { .. }) => {
                self.notice(None, "central rejected a frame").await;
            }
            NetEvent::Frame(_) => (),
            NetEvent::Disconnected => {
                self.models = Default::default();
                self.online = false;
                self.upgrade_required = false;
                self.status = "reconnecting";
                for device in &mut self.devices {
                    device.online = false;
                }
                let peers: Vec<_> = self.peers.keys().cloned().collect();
                for peer in peers {
                    self.remove_peer(&peer).await;
                }
                // Requests fail explicitly rather than silently surviving transport epochs.
                let pending: Vec<_> = self.pending.drain().map(|(_, p)| p).collect();
                for p in pending {
                    if let Some(blob) = p.blob {
                        self.central_blob(p.command_id, blob.id).await;
                        continue;
                    }
                    self.result(
                        p.command_id,
                        Err(anyhow::anyhow!("central disconnected; retry request")),
                    )
                    .await;
                }
                self.state().await;
            }
            NetEvent::Expired => {
                self.clear("session expired; login required").await;
                let _ = self.persist();
                self.emit(json!({"event":"credentials","credentials":null}))
                    .await;
                self.status = "login_required";
                self.state().await;
            }
        }
    }
    async fn rtc(&mut self, event: RtcEvent) {
        match event {
            RtcEvent::Signal {
                peer,
                epoch,
                signal,
            } => {
                if self.peers.get(&peer).is_some_and(|p| p.epoch == epoch) {
                    let _ = self.signal(&peer, &epoch, signal);
                }
            }
            RtcEvent::Open {
                peer,
                epoch,
                channel,
            } => {
                if let Some(p) = self.peers.get_mut(&peer).filter(|p| p.epoch == epoch)
                    && let Some(rtc) = p.rtc.as_mut()
                {
                    rtc.channel = Some(channel);
                }
            }
            RtcEvent::Data {
                peer,
                epoch,
                envelope,
            } => {
                if self.envelope(&peer, &epoch, envelope, true).await.is_err() {
                    self.notice(Some(&peer), "invalid encrypted P2P frame rejected")
                        .await;
                }
            }
        }
    }
}

struct Line {
    bytes: Vec<u8>,
    oversized: bool,
}
fn read_lines(tx: mpsc::Sender<Line>) {
    use std::io::BufRead;
    // Do not use tokio::io::stdin: its uncancellable blocking-pool read prevents
    // runtime shutdown while Swift still holds the pipe open after shutdown.
    let mut input = std::io::BufReader::new(std::io::stdin());
    loop {
        let mut bytes = Vec::new();
        let mut oversized = false;
        let mut eof = false;
        loop {
            let available = match input.fill_buf() {
                Ok(bytes) => bytes,
                Err(_) => return,
            };
            if available.is_empty() {
                eof = true;
                break;
            }
            let newline = available.iter().position(|c| *c == b'\n');
            let n = newline.map(|n| n + 1).unwrap_or(available.len());
            if !oversized {
                if bytes.len() + n > model_sync::IPC_LIMIT {
                    oversized = true;
                    bytes.clear();
                } else {
                    bytes.extend_from_slice(&available[..n]);
                }
            }
            input.consume(n);
            if newline.is_some() {
                break;
            }
        }
        if eof && bytes.is_empty() && !oversized {
            return;
        }
        if tx.blocking_send(Line { bytes, oversized }).is_err() || eof {
            return;
        }
    }
}

pub async fn run() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let first = args.next();
    if matches!(first.as_deref(), Some("--help" | "-h" | "help")) {
        eprintln!(
            "Agrippa chat [--zh | --en] [--server HTTPS_ORIGIN]\n    Read and chat with an online desktop on your account. Sign up on the website.\nagrippa-device bridge [--profile PATH] [--disable-p2p]\nJSON-lines helper: login/resume/devices/sync/ping/logout/shutdown.\nNever pass passwords in argv. Send username/password on private stdin.\nstdout is JSON only. credentials events contain secrets: store in the system vault, never WebView.\nWithout --profile nothing is persisted. --profile is for private CLI testing (0600).\nOnly HTTPS origins are allowed, except localhost HTTP for tests. Password-confirmed model transfers use private model_sync_* frames. Never expose model_sync_incoming to the UI."
        );
        return Ok(());
    }
    if first.as_deref() != Some("bridge") {
        bail!("usage: agrippa-device bridge [--profile PATH] [--disable-p2p]; see --help");
    }
    let mut path = None;
    let mut disable_p2p = false;
    let mut model_vault = false;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--profile" if path.is_none() => {
                path =
                    Some(PathBuf::from(args.next().ok_or_else(|| {
                        anyhow::anyhow!("--profile requires a path")
                    })?))
            }
            "--disable-p2p" => disable_p2p = true,
            "--model-vault" => model_vault = true,
            _ => bail!("unknown bridge option"),
        }
    }
    let profile = match path.as_deref() {
        Some(p) => load_profile(p)?,
        None => Profile::default(),
    };
    let (output, mut output_rx) = mpsc::channel::<Value>(128);
    let mut writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(value) = output_rx.recv().await {
            let Ok(mut line) = serde_json::to_vec(&value) else {
                continue;
            };
            let limit = if value["event"] == "model_sync_incoming" {
                model_sync::IPC_LIMIT
            } else {
                MAX_WIRE_BYTES
            };
            if line.len() >= limit {
                continue;
            }
            line.push(b'\n');
            if stdout.write_all(&line).await.is_err() || stdout.flush().await.is_err() {
                break;
            }
        }
    });
    let (tx, mut commands) = mpsc::channel(64);
    std::thread::Builder::new()
        .name("agrippa-stdin".into())
        .spawn(move || read_lines(tx))?;
    if model_vault && path.is_some() {
        bail!("model sync requires a private desktop pipe");
    }
    let mut bridge = Bridge::new(output, path, disable_p2p, profile.pins);
    bridge.model_vault = model_vault;
    bridge.state().await;
    if let Some(credentials) = profile.credentials
        && bridge.activate(credentials).await.is_err()
    {
        bridge.clear("resume failed").await;
        bridge.status = "login_required";
        bridge.state().await;
        bridge
            .notice(None, "profile resume failed; login required")
            .await;
    }
    let mut tick = tokio::time::interval(Duration::from_millis(50));
    loop {
        tokio::select! {
            command = commands.recv() => {
                let Some(line) = command else { break; };
                if line.oversized { bridge.result(Value::Null, Err(anyhow::anyhow!("command exceeds 64 KiB"))).await; continue; }
                match parse(&line.bytes) {
                    Ok(input) => if bridge.command(input).await { break; },
                    Err(error) => {
                        let id = serde_json::from_slice::<Value>(&line.bytes).ok().and_then(|v| v.get("id").filter(|id| valid_command_id(id)).cloned()).unwrap_or(Value::Null);
                        bridge.result(id, Err(error)).await;
                    }
                }
            }
            Some(event) = bridge.net_rx.recv() => bridge.network(event).await,
            Some(event) = bridge.rtc_rx.recv() => bridge.rtc(event).await,
            _ = tick.tick() => bridge.tick().await,
            _ = tokio::signal::ctrl_c() => break,
        }
    }
    bridge.clear("helper shutting down").await;
    drop(bridge);
    drop(commands);
    if tokio::time::timeout(Duration::from_secs(2), &mut writer)
        .await
        .is_err()
    {
        writer.abort();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn helper_parse() {
        assert!(matches!(
            parse(br#"{"id":"1","command":"ping","to":"b","payload":{"hello":true}}"#)
                .unwrap()
                .action,
            Command::Ping { .. }
        ));
        assert!(matches!(
            parse(br#"{"id":2,"command":"login","username":"u","password":"p"}"#)
                .unwrap()
                .action,
            Command::Login { .. }
        ));
        for bad in [
            br#"{"command":"shutdown"}"#.as_slice(),
            br#"{"id":{},"command":"shutdown"}"#,
            br#"{"id":1,"command":"shell","payload":"ls"}"#,
            br#"{"id":1,"command":"shutdown","password":"leak"}"#,
        ] {
            assert!(parse(bad).is_err());
        }
        assert!(parse(&vec![b'x'; MAX_WIRE_BYTES + 1]).is_err());
    }
    #[test]
    fn bounded_response_dedup_and_ttl() {
        let mut cache = ResponseCache::new();
        let response = PeerMessage::Response {
            id: "same".into(),
            ok: true,
            result: json!("original"),
            error: None,
        };
        cache.insert("peer".into(), "same".into(), response);
        assert!(cache.get("peer", "same").is_some());
        assert!(cache.get("other", "same").is_none());
        cache.entries.front_mut().unwrap().3 = Instant::now() - TTL;
        assert!(cache.get("peer", "same").is_none());
        for n in 0..1100 {
            cache.insert(
                "peer".into(),
                n.to_string(),
                PeerMessage::Ack { id: n.to_string() },
            );
        }
        assert_eq!(cache.entries.len(), 1024);
        assert!(cache.get("peer", "0").is_none());
    }
    fn pair(
        disable_p2p: bool,
    ) -> (
        Bridge,
        Bridge,
        mpsc::Receiver<Value>,
        mpsc::Receiver<Value>,
        mpsc::Receiver<ClientFrame>,
        mpsc::Receiver<ClientFrame>,
    ) {
        let ai = Identity::generate();
        let bi = Identity::generate();
        let device = |id: &str, identity: &Identity| Device {
            id: id.into(),
            name: id.into(),
            platform: "test".into(),
            public_key: identity.public_key(),
            online: true,
            chat_available: false,
            chat_public_key: None,
            last_seen_ms: 0,
        };
        let devices = vec![device("a", &ai), device("b", &bi)];
        let (atx, arx) = mpsc::channel(128);
        let (btx, brx) = mpsc::channel(128);
        let mut a = Bridge::new(atx, None, disable_p2p, HashMap::new());
        let mut b = Bridge::new(btx, None, disable_p2p, HashMap::new());
        for (bridge, id, identity) in [(&mut a, "a", ai), (&mut b, "b", bi)] {
            bridge.credentials = Some(StoredCredentials {
                server: client::DEFAULT_SERVER.into(),
                token: "test-token".into(),
                device_id: id.into(),
                seed: identity.seed(),
                username: "user".into(),
                account_id: "account".into(),
                pinned_keys: HashMap::new(),
            });
            bridge.account = Some(Account {
                id: "account".into(),
                username: "user".into(),
            });
            bridge.devices = devices.clone();
            bridge.online = true;
        }
        let (atx, awire) = mpsc::channel(256);
        let (btx, bwire) = mpsc::channel(256);
        a.wire = Some(atx);
        b.wire = Some(btx);
        (a, b, arx, brx, awire, bwire)
    }
    #[tokio::test]
    async fn legacy_central_preserves_login_but_blocks_sync_and_chat_until_reconnect() {
        let (mut a, _, mut output, _, mut wire, _) = pair(true);
        let mut ready = json!({"type":"ready","account":{"id":"account","username":"user"},
            "device_id":"a","stun_urls":[]});
        a.network(NetEvent::Frame(
            serde_json::from_value(ready.clone()).unwrap(),
        ))
        .await;
        let state = std::iter::from_fn(|| output.try_recv().ok())
            .find(|e| e["event"] == "state")
            .unwrap();
        assert_eq!(state["status"], "online");
        assert_eq!(state["account"]["id"], "account");
        assert_eq!(state["upgrade_required"], true);

        let share = br#"{"id":1,"command":"companion_mode","public_key":"new-key"}"#;
        for line in [
            share.as_slice(),
            br#"{"id":2,"command":"sync","operation":"key.register","payload":{}}"#,
            br#"{"id":3,"command":"sync","operation":"blob.get","payload":{}}"#,
            br#"{"id":4,"command":"companion_reply","request_id":"raw","payload":"test"}"#,
        ] {
            a.command(parse(line).unwrap()).await;
            let result = output.try_recv().unwrap();
            assert_eq!(result["ok"], false);
            assert!(
                result["error"]
                    .as_str()
                    .unwrap()
                    .contains("Update Agrippa Central")
            );
        }
        assert!(wire.try_recv().is_err());
        a.network(NetEvent::Disconnected).await;
        let offline = output.try_recv().unwrap();
        assert_eq!(offline["status"], "reconnecting");
        assert_eq!(offline["upgrade_required"], false);
        a.command(
            parse(br#"{"id":5,"command":"sync","operation":"key.register","payload":{}}"#).unwrap(),
        )
        .await;
        let rejected = output.try_recv().unwrap();
        assert_eq!(rejected["ok"], false);
        assert!(rejected["error"].as_str().unwrap().contains("offline"));
        ready["desktop_protocol"] = json!(2);
        a.network(NetEvent::Frame(serde_json::from_value(ready).unwrap()))
            .await;
        let state = std::iter::from_fn(|| output.try_recv().ok())
            .find(|e| e["status"] == "online")
            .unwrap();
        assert_eq!(state["upgrade_required"], false);
        a.command(parse(share).unwrap()).await;
        assert_eq!(output.try_recv().unwrap()["ok"], true);
        assert!(matches!(
            wire.try_recv(),
            Ok(ClientFrame::CompanionMode { .. })
        ));
    }
    async fn forward(bridge: &mut Bridge, from: &str, frame: ClientFrame, duplicate_relay: bool) {
        match frame {
            ClientFrame::Signal {
                connection_id,
                body,
                ..
            } => bridge
                .peer_signal(
                    from.into(),
                    connection_id,
                    serde_json::from_value(body).unwrap(),
                )
                .await
                .unwrap(),
            ClientFrame::Relay {
                connection_id,
                envelope,
                ..
            } => {
                bridge
                    .envelope(from, &connection_id, envelope.clone(), false)
                    .await
                    .unwrap();
                if duplicate_relay {
                    bridge
                        .envelope(from, &connection_id, envelope, false)
                        .await
                        .unwrap();
                }
            }
            _ => (),
        }
    }
    async fn pair_roundtrip(disable_p2p: bool, force_response_timeout: bool) {
        let (mut a, mut b, mut aout, _bout, mut awire, mut bwire) = pair(disable_p2p);
        a.ping(json!(42), "b".into(), json!({"safe":"echo"}))
            .await
            .unwrap();
        let exchange = async {
            let mut timer = tokio::time::interval(Duration::from_millis(10));
            loop {
                tokio::select! {
                    Some(frame) = awire.recv() => forward(&mut b,"a",frame,true).await,
                    Some(frame) = bwire.recv() => forward(&mut a,"b",frame,false).await,
                    Some(event) = a.rtc_rx.recv() => {
                        if force_response_timeout && matches!(event,RtcEvent::Data { .. }) {
                            // Simulate a lost DataChannel response, then resend the SAME id over relay.
                            for p in a.pending.values_mut() { p.sent = Some(Instant::now()-Duration::from_secs(4)); }
                        } else { a.rtc(event).await; }
                    }
                    Some(event) = b.rtc_rx.recv() => b.rtc(event).await,
                    Some(value) = aout.recv() => {
                        if value["event"] == "result" {
                            assert_eq!(value["id"],42); assert_eq!(value["ok"],true);
                            assert_eq!(value["result"]["payload"],json!({"safe":"echo"}));
                            assert_eq!(value["result"]["path"],if disable_p2p || force_response_timeout {"relay"} else {"p2p"});
                            if force_response_timeout { assert_eq!(value["result"]["reason"],"datachannel_response_timeout"); }
                            assert!(a.pending.is_empty()); assert_eq!(b.responses.entries.len(),1);
                            break;
                        }
                    }
                    _ = timer.tick() => { a.tick().await; b.tick().await; }
                }
            }
        };
        let result = tokio::time::timeout(Duration::from_secs(20), exchange).await;
        a.clear("test completed").await;
        b.clear("test completed").await;
        result.unwrap();
    }
    #[tokio::test]
    async fn forced_relay_uses_hello_crypto_and_deduplicates() {
        pair_roundtrip(true, false).await;
    }
    #[tokio::test]
    async fn bridge_real_p2p_roundtrip() {
        pair_roundtrip(false, false).await;
    }
    #[tokio::test]
    async fn datachannel_response_timeout_retries_same_id_via_relay() {
        pair_roundtrip(false, true).await;
    }
    #[tokio::test]
    async fn revoked_peer_and_changed_pin_rejected() {
        let (mut a, mut b, _aout, _bout, mut awire, mut bwire) = pair(true);
        a.ping(json!(1), "b".into(), Value::Null).await.unwrap();
        forward(&mut b, "a", awire.recv().await.unwrap(), false).await;
        forward(&mut a, "b", bwire.recv().await.unwrap(), false).await;
        assert!(a.peers["b"].cipher.is_some());
        let mut changed = a.devices.clone();
        changed.iter_mut().find(|d| d.id == "b").unwrap().public_key =
            Identity::generate().public_key();
        a.update_devices(changed).await;
        assert!(!a.peers.contains_key("b"));
        assert!(a.ping(json!(2), "b".into(), Value::Null).await.is_err());
        a.update_devices(vec![]).await;
        assert!(a.ping(json!(3), "b".into(), Value::Null).await.is_err());
        a.clear("done").await;
        b.clear("done").await;
    }
    #[test]
    fn blob_validation_cache_and_frame_bounds() {
        let id = "a".repeat(64);
        for bad in ["", "../escape", &"A".repeat(64), &"a".repeat(65)] {
            assert!(validate_blob_id(bad).is_err());
        }
        for value in [
            json!({"id":id,"data":""}),
            json!({"id":id,"data":"YQ"}), // noncanonical/unpadded base64
            json!({"id":id,"data":"!!!!"}),
            json!({"id":"b".repeat(64),"data":"YQ=="}),
            json!({"id":id,"data":B64.encode(vec![0; MAX_BLOB_BYTES + 1])}),
            json!({"id":id,"data":"YQ==","path":"not-an-rpc"}),
        ] {
            assert!(BlobData::parse(value, &id).is_err());
        }
        let mut cache = BlobCache::new();
        for n in 0..MAX_CACHED_BLOBS + 10 {
            let id = format!("{n:064x}");
            cache.insert(
                BlobData::parse(
                    json!({"id":id,"data":B64.encode(vec![0;MAX_BLOB_BYTES])}),
                    &id,
                )
                .unwrap(),
            );
        }
        assert!(cache.entries.len() <= MAX_CACHED_BLOBS);
        assert!(cache.bytes <= MAX_CACHED_BYTES);
        assert!(cache.get(&"0".repeat(64)).is_none());
        let actual: usize = cache
            .entries
            .iter()
            .map(|e| e.0.id.len() + e.0.data.len())
            .sum();
        assert_eq!(cache.bytes, actual);
        for entry in &mut cache.entries {
            entry.1 = Instant::now() - TTL;
        }
        cache.prune();
        assert_eq!(cache.bytes, 0);
        assert!(cache.entries.is_empty());
        // A current Python block (8 KiB + nonce + tag) fits BOTH base64 layers,
        // while central's larger allowed blob must fall back without widening crypto.
        for (bytes, fits) in [(8192 + 28, true), (MAX_BLOB_BYTES, false)] {
            let response = PeerMessage::Response {
                id: uuid::Uuid::new_v4().to_string(),
                ok: true,
                result: json!({"id":id,"data":B64.encode(vec![0;bytes])}),
                error: None,
            };
            let plaintext = serde_json::to_vec(&response).unwrap();
            assert_eq!(plaintext.len() <= MAX_PAYLOAD_BYTES, fits);
            if fits {
                let envelope = Envelope {
                    message_id: "r".repeat(36),
                    nonce: B64.encode([0; 12]),
                    ciphertext: B64.encode(vec![0; plaintext.len() + 16]),
                };
                assert!(serde_json::to_vec(&envelope).unwrap().len() <= MAX_WIRE_BYTES);
            }
        }
    }
    #[tokio::test]
    async fn blob_invalid_responses_never_complete_as_success() {
        for mode in [
            "wrong_blob",
            "error",
            "relay",
            "timeout",
            "wrong_epoch",
            "wrong_message_id",
        ] {
            let (mut a, mut b, mut output, _bout, mut awire, mut bwire) = pair(true);
            a.ping(json!(1), "b".into(), Value::Null).await.unwrap();
            forward(&mut b, "a", awire.recv().await.unwrap(), false).await;
            forward(&mut a, "b", bwire.recv().await.unwrap(), false).await;
            a.pending.clear();
            let epoch = a.peers["b"].epoch.clone();
            let blob_id = "a".repeat(64);
            a.pending.insert(
                "request".into(),
                Pending {
                    command_id: json!(99),
                    peer: "b".into(),
                    message: PeerMessage::Request {
                        id: "request".into(),
                        method: "blob.get".into(),
                        payload: json!({"id":blob_id}),
                    },
                    start: Instant::now() - Duration::from_secs(5),
                    sent: Some(Instant::now()),
                    p2p_sent: true,
                    relay_sent: false,
                    reason: None,
                    sent_epoch: Some(epoch.clone()),
                    blob: Some(BlobFetch {
                        id: blob_id,
                        candidates: VecDeque::new(),
                        start: Instant::now(),
                        attempts: 1,
                    }),
                },
            );
            if mode == "timeout" {
                a.tick().await;
            } else {
                let response = PeerMessage::Response {
                    id: if mode == "wrong_message_id" {
                        "other".into()
                    } else {
                        "request".into()
                    },
                    ok: mode != "error",
                    result: json!({"id":"b".repeat(64),"data":"YQ=="}),
                    error: (mode == "error").then(|| "unavailable".into()),
                };
                let envelope = b.peers["a"]
                    .cipher
                    .as_ref()
                    .unwrap()
                    .seal("request", &response)
                    .unwrap();
                let result = a
                    .envelope(
                        "b",
                        if mode == "wrong_epoch" {
                            "stale"
                        } else {
                            &epoch
                        },
                        envelope,
                        mode != "relay",
                    )
                    .await;
                if mode == "wrong_epoch" || mode == "wrong_message_id" {
                    assert!(a.pending.contains_key("request"));
                    if mode == "wrong_message_id" {
                        assert!(result.is_err());
                    }
                    a.tick().await;
                } else {
                    result.unwrap();
                }
            }
            assert!(a.pending.is_empty(), "{mode}");
            let mut completed = false;
            while let Ok(event) = output.try_recv() {
                if event["event"] == "result" && event["id"] == 99 {
                    assert_eq!(event["ok"], false, "{mode}");
                    // Our isolated in-memory pair deliberately has no central Api.
                    // Reaching this error proves fallback, not acceptance of peer data.
                    assert_eq!(event["error"], "login required");
                    completed = true;
                }
            }
            assert!(completed, "{mode}");
            a.clear("done").await;
            b.clear("done").await;
        }
    }
    #[tokio::test]
    async fn blob_real_rtc_retry_keeps_correlation_and_fresh_encryption() {
        let (mut a, mut b, mut output, _bout, mut awire, mut bwire) = pair(false);
        a.next_blob(
            json!(77),
            BlobFetch {
                id: "a".repeat(64),
                candidates: VecDeque::from(["b".into()]),
                start: Instant::now(),
                attempts: 0,
            },
        )
        .await;
        let mut requests = Vec::new();
        let exchange = async {
            let mut timer = tokio::time::interval(Duration::from_millis(10));
            loop {
                tokio::select! {
                    Some(frame) = awire.recv() => forward(&mut b, "a", frame, false).await,
                    Some(frame) = bwire.recv() => forward(&mut a, "b", frame, false).await,
                    Some(event) = a.rtc_rx.recv() => a.rtc(event).await,
                    Some(event) = b.rtc_rx.recv() => {
                        if let RtcEvent::Data { envelope, .. } = event {
                            let PeerMessage::Request { id, method, payload } = b.peers["a"].cipher.as_ref().unwrap().open(&envelope).unwrap() else { panic!("expected request") };
                            assert_eq!(method, "blob.get");
                            assert_eq!(payload, json!({"id":"a".repeat(64)}));
                            requests.push((id, envelope.nonce));
                            // Deliberately lose the response on the real channel.
                        } else { b.rtc(event).await; }
                    }
                    Some(event) = output.recv() => {
                        if event["event"] == "result" && event["id"] == 77 {
                            assert_eq!(event["ok"], false);
                            assert_eq!(event["error"], "login required");
                            break;
                        }
                    }
                    _ = timer.tick() => { a.tick().await; b.tick().await; }
                }
            }
        };
        let result = tokio::time::timeout(Duration::from_secs(15), exchange).await;
        a.clear("done").await;
        b.clear("done").await;
        result.unwrap();
        assert_eq!(requests.len(), 2);
        assert_eq!(requests[0].0, requests[1].0);
        assert_ne!(requests[0].1, requests[1].1);
    }
    #[tokio::test]
    async fn offline_resume_keeps_saved_credentials_and_emits_no_delete() {
        // Only a disposable, closed loopback port; never the public server.
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let path = std::env::temp_dir().join(format!("agrippa-resume-{}", uuid::Uuid::new_v4()));
        let credentials = StoredCredentials {
            server: format!("http://127.0.0.1:{port}"),
            token: "synthetic-token".into(),
            device_id: "synthetic-device".into(),
            seed: Identity::generate().seed(),
            username: "synthetic-user".into(),
            account_id: "synthetic-account".into(),
            pinned_keys: HashMap::new(),
        };
        save_profile(Some(&path), Some(&credentials), &HashMap::new()).unwrap();
        let before = std::fs::read(&path).unwrap();
        let (sender, mut events) = mpsc::channel(16);
        let mut bridge = Bridge::new(sender, Some(path.clone()), true, HashMap::new());
        assert!(
            !bridge
                .command(Input {
                    id: json!("offline-resume"),
                    action: Command::Resume { credentials }
                })
                .await
        );
        let mut failure = false;
        while let Ok(event) = events.try_recv() {
            assert_ne!(
                event["event"], "credentials",
                "Failed resume must not publish credential mutations"
            );
            if event["event"] == "result" {
                failure = event["ok"] == false;
            }
        }
        assert!(failure);
        assert!(bridge.credentials.is_none());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn private_profile_roundtrip_and_logout() {
        let path = std::env::temp_dir().join(format!("agrippa-device-{}", uuid::Uuid::new_v4()));
        let c = StoredCredentials {
            server: client::DEFAULT_SERVER.into(),
            token: "token".into(),
            device_id: "device".into(),
            seed: Identity::generate().seed(),
            username: "user".into(),
            account_id: "account".into(),
            pinned_keys: HashMap::new(),
        };
        save_profile(Some(&path), Some(&c), &HashMap::new()).unwrap();
        assert_eq!(
            load_profile(&path).unwrap().credentials.unwrap().device_id,
            "device"
        );
        save_profile(Some(&path), None, &HashMap::new()).unwrap();
        assert!(load_profile(&path).unwrap().credentials.is_none());
        std::fs::remove_file(path).unwrap();
    }
}
