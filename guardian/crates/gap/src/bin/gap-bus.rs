//! GAP v2 relay. Routing is visible; payload keys never belong on a public bus.
use anyhow::{Context, Result, bail, ensure};
use futures_util::{SinkExt, StreamExt};
use gap::handshake::{Handshake, PendingChallenge, REGISTER_TIMEOUT};
use gap::relay_store::{RelayStore, Replay};
use gap::{Frame, Key, Kind, MAX_FRAME_BYTES, PROTOCOL_VERSION, WireEnvelope};
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch};
use tokio_tungstenite::tungstenite::{Message, protocol::WebSocketConfig};

const QUEUE_RECORDS: usize = 32;
const PEER_PENDING_BYTES: usize = 8 * 1024 * 1024;
const GLOBAL_PENDING_BYTES: usize = 64 * 1024 * 1024;
const MAX_CONNECTIONS: usize = 64;
const MAX_PER_IP: usize = 8;
const WRITE_TIMEOUT: Duration = Duration::from_secs(10);

type Registry = Arc<Mutex<HashMap<String, Peer>>>;
#[derive(Clone)]
struct Peer {
    out: Outbox,
    caps: Vec<String>,
    conversations: HashSet<String>,
}
struct Queued {
    message: Message,
    _peer_bytes: OwnedSemaphorePermit,
    _global_bytes: OwnedSemaphorePermit,
    _slot: OwnedSemaphorePermit,
}
#[derive(Default)]
struct Seen {
    ids: HashSet<String>,
    order: VecDeque<String>,
}
struct Deferred {
    id: String,
    cursor: Option<u64>,
    queued: Queued,
}
struct LiveGate {
    paused: bool,
    pending: Vec<Deferred>,
    ids: HashSet<String>,
}
#[derive(Clone)]
struct Outbox {
    sender: mpsc::Sender<Queued>,
    slots: Arc<Semaphore>,
    peer_bytes: Arc<Semaphore>,
    global_bytes: Arc<Semaphore>,
    disconnect: watch::Sender<bool>,
    seen: Arc<Mutex<Seen>>,
    gate: Arc<Mutex<LiveGate>>,
}
impl Outbox {
    fn new(global_bytes: Arc<Semaphore>) -> (Self, mpsc::Receiver<Queued>, watch::Receiver<bool>) {
        let (sender, receiver) = mpsc::channel(QUEUE_RECORDS);
        let (disconnect, stop) = watch::channel(false);
        (
            Self {
                sender,
                slots: Arc::new(Semaphore::new(QUEUE_RECORDS)),
                peer_bytes: Arc::new(Semaphore::new(PEER_PENDING_BYTES)),
                global_bytes,
                disconnect,
                seen: Default::default(),
                gate: Arc::new(Mutex::new(LiveGate {
                    paused: true,
                    pending: Vec::new(),
                    ids: HashSet::new(),
                })),
            },
            receiver,
            stop,
        )
    }
    fn unique(&self, id: &str) -> bool {
        let mut seen = self.seen.lock().unwrap();
        if !seen.ids.insert(id.to_string()) {
            return false;
        }
        seen.order.push_back(id.to_string());
        if seen.order.len() > 10_000
            && let Some(old) = seen.order.pop_front()
        {
            seen.ids.remove(&old);
        }
        true
    }
    fn stop(&self) {
        let _ = self.disconnect.send(true);
    }
    fn pause_live(&self) {
        self.gate.lock().unwrap().paused = true;
    }
    fn make_queued(&self, message: Message) -> Result<Queued> {
        let bytes = u32::try_from(message.len())?;
        Ok(Queued {
            _slot: self
                .slots
                .clone()
                .try_acquire_owned()
                .context("peer outbound record capacity exhausted")?,
            _peer_bytes: self
                .peer_bytes
                .clone()
                .try_acquire_many_owned(bytes)
                .context("peer pending byte capacity exhausted")?,
            _global_bytes: self
                .global_bytes
                .clone()
                .try_acquire_many_owned(bytes)
                .context("global pending byte capacity exhausted")?,
            message,
        })
    }
    fn live(&self, envelope: &WireEnvelope) -> Result<()> {
        let result = (|| -> Result<()> {
            let mut gate = self.gate.lock().unwrap();
            let id = &envelope.frame.id;
            if gate.paused {
                if self.seen.lock().unwrap().ids.contains(id) || !gate.ids.insert(id.clone()) {
                    return Ok(());
                }
                let queued = self.make_queued(Message::Text(serde_json::to_string(envelope)?))?;
                gate.pending.push(Deferred {
                    id: id.clone(),
                    cursor: envelope.relay_cursor,
                    queued,
                });
            } else if self.unique(id) {
                self.sender
                    .try_send(self.make_queued(Message::Text(serde_json::to_string(envelope)?))?)
                    .context("peer outbound queue full or closed")?;
            }
            Ok(())
        })();
        if result.is_err() {
            self.stop();
        }
        result
    }
    fn try_message(&self, message: Message) -> Result<()> {
        let result = self.make_queued(message).and_then(|queued| {
            self.sender
                .try_send(queued)
                .context("peer outbound queue full or closed")
        });
        if result.is_err() {
            self.stop();
        }
        result
    }
    fn finish_replay(&self) -> Result<()> {
        let mut gate = self.gate.lock().unwrap();
        let mut pending = std::mem::take(&mut gate.pending);
        gate.ids.clear();
        pending.sort_by_key(|d| d.cursor.unwrap_or(u64::MAX));
        for deferred in pending {
            // Deferred duplicates covered by the snapshot are discarded only
            // AFTER historical frames have taken their proper queue position.
            if self.unique(&deferred.id) && self.sender.try_send(deferred.queued).is_err() {
                self.stop();
                bail!("replay writer closed");
            }
        }
        gate.paused = false;
        Ok(())
    }
    async fn replay(
        &self,
        envelope: &WireEnvelope,
        peer_page_budget: &mut OwnedSemaphorePermit,
        page_budget: &mut OwnedSemaphorePermit,
    ) -> Result<()> {
        if !self.unique(&envelope.frame.id) {
            return Ok(());
        }
        let message = Message::Text(serde_json::to_string(envelope)?);
        let result = tokio::time::timeout(WRITE_TIMEOUT, async {
            let bytes = message.len();
            let peer = peer_page_budget
                .split(bytes)
                .context("replay page exceeded reserved peer budget")?;
            let global = page_budget
                .split(bytes)
                .context("replay page exceeded reserved global budget")?;
            let slot = self.slots.clone().acquire_owned().await?;
            self.sender
                .send(Queued {
                    message,
                    _peer_bytes: peer,
                    _global_bytes: global,
                    _slot: slot,
                })
                .await
                .context("replay writer closed")?;
            Ok::<_, anyhow::Error>(())
        })
        .await
        .context("slow peer during replay")
        .and_then(|r| r);
        if result.is_err() {
            self.stop();
        }
        result
    }
}

struct RouteCommand {
    frame: Frame,
    reply: oneshot::Sender<Result<()>>,
}
#[derive(Clone)]
struct Router {
    sender: mpsc::Sender<RouteCommand>,
}
impl Router {
    fn new(registry: Registry, store: RelayStore) -> Self {
        let (sender, mut receiver) = mpsc::channel::<RouteCommand>(32);
        tokio::spawn(async move {
            // Serialize commit + live routing without holding ANY registry lock
            // across DB/network awaits. Otherwise concurrent sender futures can
            // forward archive cursor N+1 before N and poison resume highwater.
            while let Some(command) = receiver.recv().await {
                let result = match store.insert(command.frame).await {
                    Ok(envelope) => {
                        route(&registry, &envelope.frame.from, &envelope);
                        Ok(())
                    }
                    Err(error) => Err(error),
                };
                let _ = command.reply.send(result);
            }
        });
        Self { sender }
    }
    async fn submit(&self, frame: Frame) -> Result<()> {
        let (reply, response) = oneshot::channel();
        self.sender
            .send(RouteCommand { frame, reply })
            .await
            .context("relay router stopped")?;
        response.await.context("relay router interrupted")?
    }
}

#[derive(Default)]
struct Admissions {
    total: usize,
    per_ip: HashMap<IpAddr, usize>,
}
struct Admission {
    state: Arc<Mutex<Admissions>>,
    ip: IpAddr,
}
impl Admission {
    fn acquire(state: &Arc<Mutex<Admissions>>, ip: IpAddr) -> Option<Self> {
        let ip = match ip {
            IpAddr::V6(ip) => ip
                .to_ipv4_mapped()
                .map(IpAddr::V4)
                .unwrap_or(IpAddr::V6(ip)),
            ip => ip,
        };
        let mut counts = state.lock().unwrap();
        if counts.total >= MAX_CONNECTIONS
            || counts.per_ip.get(&ip).copied().unwrap_or(0) >= MAX_PER_IP
        {
            return None;
        }
        counts.total += 1;
        *counts.per_ip.entry(ip).or_default() += 1;
        Some(Self {
            state: state.clone(),
            ip,
        })
    }
}
impl Drop for Admission {
    fn drop(&mut self) {
        let mut counts = self.state.lock().unwrap();
        counts.total -= 1;
        if let Some(n) = counts.per_ip.get_mut(&self.ip) {
            *n -= 1;
            if *n == 0 {
                counts.per_ip.remove(&self.ip);
            }
        }
    }
}

fn auth_key(
    bind: SocketAddr,
    explicit: Option<&str>,
    development: bool,
    payload_passphrase: Option<&str>,
) -> Result<Key> {
    if let Some(raw) = explicit {
        return gap::decode_key(raw).context("invalid GUARDIAN_BUS_AUTH_KEY");
    }
    ensure!(
        development
            && (bind.ip() == IpAddr::V4(std::net::Ipv4Addr::LOCALHOST)
                || bind.ip() == IpAddr::V6(std::net::Ipv6Addr::LOCALHOST)),
        "GUARDIAN_BUS_AUTH_KEY is required; GUARDIAN_KEY fallback is only permitted by explicit loopback development opt-in"
    );
    let passphrase = payload_passphrase
        .context("loopback development needs GUARDIAN_BUS_AUTH_KEY or GUARDIAN_KEY")?;
    eprintln!(
        "warning: explicit loopback development uses GUARDIAN_KEY; public relays must only have GUARDIAN_BUS_AUTH_KEY"
    );
    Ok(gap::derive_relay_auth_key(&gap::derive_key(passphrase)))
}

#[tokio::main]
async fn main() -> Result<()> {
    let mut bind = None;
    let mut quarantine = false;
    for arg in std::env::args().skip(1) {
        if arg == "--quarantine-legacy-state" {
            quarantine = true;
        } else if bind.is_none() {
            bind = Some(
                arg.parse::<SocketAddr>()
                    .context("bind must be a literal IP:port")?,
            );
        } else {
            bail!("usage: gap-bus [IP:port] [--quarantine-legacy-state]");
        }
    }
    let bind = bind.unwrap_or_else(|| "127.0.0.1:9500".parse().unwrap());
    let development = std::env::var("GUARDIAN_ALLOW_INSECURE_LOOPBACK").as_deref() == Ok("true");
    let explicit = std::env::var("GUARDIAN_BUS_AUTH_KEY").ok();
    // Do not even read the payload passphrase on a public or independently keyed relay.
    let passphrase = if explicit.is_none() && development && bind.ip().is_loopback() {
        std::env::var("GUARDIAN_KEY").ok()
    } else {
        None
    };
    let key = auth_key(
        bind,
        explicit.as_deref(),
        development,
        passphrase.as_deref(),
    )?;
    let configured = std::env::var_os("GUARDIAN_BUS_STATE").map(PathBuf::from);
    let legacy = std::env::var_os("GUARDIAN_BUS_LEGACY_STATE")
        .map(PathBuf::from)
        .or(configured
            .as_ref()
            .map(|p| legacy_candidate(p))
            .transpose()?
            .flatten())
        .unwrap_or_else(|| PathBuf::from("guardian-gap-backlog.json"));
    let state = configured.unwrap_or_else(|| {
        PathBuf::from(std::env::var_os("HOME").unwrap_or_else(|| ".".into()))
            .join(".guardian/relay/bus-v2.sqlite3")
    });
    handle_legacy(&legacy, &state, quarantine)?;
    gap::check_private_parent(&state)?;
    let store = RelayStore::open(state.clone()).await?;
    let listener = TcpListener::bind(bind).await?;
    println!(
        "gap-bus v2 listening on {}; private SQLite {}",
        listener.local_addr()?,
        state.display()
    );
    let registry: Registry = Default::default();
    let router = Router::new(registry.clone(), store.clone());
    let admissions = Arc::new(Mutex::new(Admissions::default()));
    let pending = Arc::new(Semaphore::new(GLOBAL_PENDING_BYTES));
    loop {
        let (socket, address) = listener.accept().await?;
        let Some(admission) = Admission::acquire(&admissions, address.ip()) else {
            drop(socket);
            continue;
        };
        let (registry, store, pending, router) = (
            registry.clone(),
            store.clone(),
            pending.clone(),
            router.clone(),
        );
        tokio::spawn(async move {
            // Admission lasts through the actual connection task and writer
            // shutdown, not merely through a caller's wait/cancel future.
            let _admission = admission;
            if let Err(e) = serve(socket, registry, store, key, pending, router).await {
                eprintln!("{address}: {e:#}");
            }
        });
    }
}

fn legacy_candidate(path: &Path) -> Result<Option<PathBuf>> {
    use std::io::Read;
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    ensure!(
        metadata.is_file() && !metadata.file_type().is_symlink(),
        "relay state must be a regular file, not a symlink"
    );
    if metadata.len() == 0 {
        return Ok(None);
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_CLOEXEC);
    }
    let mut prefix = Vec::with_capacity(16);
    options.open(path)?.take(16).read_to_end(&mut prefix)?;
    Ok((prefix != b"SQLite format 3\0").then(|| path.to_path_buf()))
}

fn handle_legacy(legacy: &Path, state: &Path, quarantine: bool) -> Result<()> {
    let mut name = legacy
        .file_name()
        .context("legacy path needs filename")?
        .to_os_string();
    name.push(".conversations");
    let paths = [legacy.to_path_buf(), legacy.with_file_name(name)];
    for path in paths {
        match std::fs::symlink_metadata(&path) {
            Ok(metadata) => {
                ensure!(
                    metadata.is_file() && !metadata.file_type().is_symlink(),
                    "legacy state is not a regular file: {}",
                    path.display()
                );
                ensure!(
                    quarantine,
                    "legacy GAP JSON state found at {}. Stop old writers, back up both JSON stores, then use --quarantine-legacy-state to preserve private exclusive backups and start empty v2 state. No old frame is automatically imported/executed.",
                    path.display()
                );
                let backup = gap::quarantine_private_file_to(
                    &path,
                    state.parent().unwrap_or(Path::new(".")),
                )?;
                eprintln!(
                    "preserved legacy state {} as {}; no old frames imported",
                    path.display(),
                    backup.display()
                );
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

async fn serve(
    socket: TcpStream,
    registry: Registry,
    store: RelayStore,
    key: Key,
    global: Arc<Semaphore>,
    router: Router,
) -> Result<()> {
    let config = WebSocketConfig {
        max_message_size: Some(MAX_FRAME_BYTES),
        max_frame_size: Some(MAX_FRAME_BYTES),
        ..Default::default()
    };
    // Same 10s deadline covers WebSocket upgrade and the one-use registration.
    let (mut sink, mut stream, registration) = tokio::time::timeout(REGISTER_TIMEOUT, async {
        let mut ws = tokio_tungstenite::accept_async_with_config(socket, Some(config)).await?;
        let pending = PendingChallenge::new();
        ws.send(Message::Text(serde_json::to_string(
            &Handshake::Challenge {
                challenge: pending.challenge.clone(),
            },
        )?))
        .await?;
        let registration = loop {
            match ws.next().await.context("closed before registration")?? {
                Message::Text(text) if text.len() <= gap::handshake::MAX_HANDSHAKE_BYTES => {
                    let Handshake::Register { registration } = serde_json::from_str(&text)? else {
                        bail!("expected v2 register");
                    };
                    break pending.accept(registration, &key)?;
                }
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => bail!("invalid registration message"),
            }
        };
        let (sink, stream) = ws.split();
        Ok::<_, anyhow::Error>((sink, stream, registration))
    })
    .await
    .context("registration timed out")??;
    let id = registration.id.clone();
    let (out, mut queued, mut disconnected) = Outbox::new(global);
    {
        let mut peers = registry.lock().unwrap();
        ensure!(!peers.contains_key(&id), "duplicate active peer id");
        // Register BEFORE taking highwater so live sends spanning snapshot are
        // queued. A bounded per-connection ID window removes replay/live overlap.
        peers.insert(
            id.clone(),
            Peer {
                out: out.clone(),
                caps: registration.caps.clone(),
                conversations: Default::default(),
            },
        );
    }
    let ready_result = tokio::time::timeout(
        WRITE_TIMEOUT,
        sink.send(Message::Text(serde_json::to_string(
            &gap::handshake::ready(&key, registration),
        )?)),
    )
    .await;
    if !matches!(ready_result, Ok(Ok(()))) {
        registry.lock().unwrap().remove(&id);
        bail!("ready send failed");
    }
    let disconnect = out.disconnect.clone();
    let mut writer_stop = disconnected.clone();
    // Writer is running BEFORE any backlog query or page enqueue.
    let writer = tokio::spawn(async move {
        loop {
            let item = tokio::select! {
                biased;
                _ = writer_stop.changed() => break,
                item = queued.recv() => match item { Some(item) => item, None => break },
            };
            // Byte permits cover queued AND currently sending messages, and are
            // only released after actual write completion/failure/drop.
            let Queued {
                message,
                _peer_bytes,
                _global_bytes,
                _slot,
            } = item;
            if !matches!(
                tokio::time::timeout(WRITE_TIMEOUT, sink.send(message)).await,
                Ok(Ok(()))
            ) {
                break;
            }
            drop((_peer_bytes, _global_bytes, _slot));
        }
        let _ = disconnect.send(true);
    });
    let result = async {
        let water = store.high_water().await?;
        replay(&store,&out,Replay::Delivery { recipient: id.clone() },0,water.delivery).await?;
        out.finish_replay()?;
        loop {
            let message = tokio::select! { biased; _ = disconnected.changed() => break, message = stream.next() => message };
            let Some(message) = message else { break };
            let text = match message? { Message::Text(text) => text, Message::Close(_) => break, _ => continue };
            ensure!(text.len() <= MAX_FRAME_BYTES, "oversized frame");
            let frame: Frame = serde_json::from_str(&text).context("invalid v2 frame")?;
            ensure!(frame.protocol_version == PROTOCOL_VERSION && frame.from == id && frame.id.len() <= 256 && !frame.id.is_empty(), "invalid version or sender identity");
            ensure!(frame.kind != Kind::Register, "registration already consumed");
            if frame.kind == Kind::DeliveryAck {
                ensure!(frame.to == "bus", "ACK must target bus");
                let frame_id = frame.reply_to.as_deref().context("ACK needs reply_to")?;
                store.ack(&id,frame_id).await?;
                continue;
            }
            if matches!(frame.kind,Kind::SubscribeConversation|Kind::SyncConversation) && frame.to == "bus" {
                let conversation = frame.conversation_id.as_ref().context("subscription needs conversation id")?.0.clone();
                let cursor = frame.options.get("relay_cursor").and_then(|c| c.as_u64()).unwrap_or(0);
                ensure!(cursor <= i64::MAX as u64, "invalid relay cursor");
                { let mut peers = registry.lock().unwrap(); if let Some(peer) = peers.get_mut(&id) {
                    ensure!(peer.conversations.len() < 256 || peer.conversations.contains(&conversation), "subscription limit exceeded");
                    out.pause_live();
                    peer.conversations.insert(conversation.clone());
                } }
                let water = store.high_water().await?;
                replay(&store,&out,Replay::Conversation { conversation },cursor,water.archive).await?;
                out.finish_replay()?;
                continue;
            }
            if frame.kind == Kind::ConversationEvent {
                ensure!(frame.conversation_id.is_some() && frame.event_id.is_some() && frame.sequence.is_some(), "conversation event needs authenticated metadata");
            }
            // COMMIT BOTH logical stores before forwarding. A saturated store
            // rejects explicitly; no confirm-then-evict or partial delivery.
            match router.submit(frame).await {
                Ok(()) => {},
                Err(error) => {
                    out.try_message(Message::Text(serde_json::to_string(&serde_json::json!({"type":"relay_error","error":error.to_string()}))?))?;
                }
            }
        }
        Ok::<_,anyhow::Error>(())
    }.await;
    registry.lock().unwrap().remove(&id);
    out.stop();
    writer.abort();
    let _ = writer.await;
    result
}

async fn replay(
    store: &RelayStore,
    out: &Outbox,
    query: Replay,
    mut after: u64,
    through: u64,
) -> Result<()> {
    while after < through {
        // Loaded replay pages are pending bytes too. Reserve before the DB
        // worker materializes a page, then transfer permits to queued writes.
        let mut peer_page_budget = tokio::time::timeout(
            WRITE_TIMEOUT,
            out.peer_bytes
                .clone()
                .acquire_many_owned(gap::relay_store::REPLAY_PAGE_BYTES as u32),
        )
        .await
        .context("peer replay pending capacity exhausted")??;
        let mut page_budget = tokio::time::timeout(
            WRITE_TIMEOUT,
            out.global_bytes
                .clone()
                .acquire_many_owned(gap::relay_store::REPLAY_PAGE_BYTES as u32),
        )
        .await
        .context("global replay pending capacity exhausted")??;
        let page = store.page(query.clone(), after, through).await?;
        if page.is_empty() {
            break;
        }
        for mut retained in page {
            after = retained.delivery_cursor;
            if matches!(query, Replay::Delivery { .. }) {
                retained.envelope.relay_cursor = None;
            }
            out.replay(&retained.envelope, &mut peer_page_budget, &mut page_budget)
                .await?;
        }
    }
    Ok(())
}
fn route(registry: &Registry, sender: &str, envelope: &WireEnvelope) {
    let frame = &envelope.frame;
    let targets: Vec<(Outbox, bool)> = {
        let peers = registry.lock().unwrap();
        peers
            .iter()
            .filter_map(|(id, peer)| {
                let direct = frame.to == id.as_str()
                    || (id.as_str() != sender
                        && (frame.to == "all"
                            || frame
                                .to
                                .strip_prefix("cap:")
                                .is_some_and(|cap| peer.caps.iter().any(|c| c == cap))));
                let subscribed = frame
                    .conversation_id
                    .as_ref()
                    .is_some_and(|c| peer.conversations.contains(&c.0));
                (direct || (id.as_str() != sender && subscribed && envelope.relay_cursor.is_some()))
                    .then(|| (peer.out.clone(), subscribed))
            })
            .collect()
    }; // Registry lock never spans queue, DB, or network waits.
    for (target, subscribed) in targets {
        if subscribed {
            let _ = target.live(envelope);
        } else {
            // Seeing one direct frame is not proof all preceding conversation
            // history was consumed. Never poison the subscription resume cursor.
            let mut delivery = envelope.clone();
            delivery.relay_cursor = None;
            let _ = target.live(&delivery);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn directory() -> PathBuf {
        let d = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("gap-bus-test-{}", uuid::Uuid::new_v4()));
        gap::ensure_private_dir(&d).unwrap();
        d
    }
    #[test]
    fn public_bind_requires_independent_key_and_development_is_explicit_literal_only() {
        let key = gap::encode_key(&[5; 32]);
        for bind in ["0.0.0.0:1", "192.0.2.1:1", "[::]:1", "127.0.0.2:1"] {
            assert!(auth_key(bind.parse().unwrap(), None, true, Some("pass")).is_err());
            assert_eq!(
                auth_key(bind.parse().unwrap(), Some(&key), false, None).unwrap(),
                [5; 32]
            );
        }
        assert!(auth_key("127.0.0.1:1".parse().unwrap(), None, false, Some("pass")).is_err());
        assert!(auth_key("127.0.0.1:1".parse().unwrap(), None, true, Some("pass")).is_ok());
    }
    #[test]
    fn admission_total_per_ip_and_actual_lifetime() {
        let counts = Arc::new(Mutex::new(Admissions::default()));
        let mut guards = Vec::new();
        for i in 0..8 {
            for j in 0..8 {
                let ip = IpAddr::V4(std::net::Ipv4Addr::new(192, 0, 2, i));
                guards.push(Admission::acquire(&counts, ip).unwrap());
                if j == 7 {
                    assert!(Admission::acquire(&counts, ip).is_none());
                }
            }
        }
        assert!(Admission::acquire(&counts, "198.51.100.1".parse().unwrap()).is_none());
        guards.pop();
        assert!(Admission::acquire(&counts, "198.51.100.1".parse().unwrap()).is_some());
        drop(guards);
        assert_eq!(counts.lock().unwrap().total, 0);
    }
    #[tokio::test]
    async fn queue_and_peer_global_byte_budgets_disconnect_without_leaking_permits() {
        let global = Arc::new(Semaphore::new(GLOBAL_PENDING_BYTES));
        let (out, mut queued, stop) = Outbox::new(global.clone());
        for _ in 0..QUEUE_RECORDS {
            out.try_message(Message::Text("x".into())).unwrap();
        }
        assert!(out.try_message(Message::Text("full".into())).is_err());
        assert!(*stop.borrow());
        while queued.try_recv().is_ok() {}
        assert_eq!(global.available_permits(), GLOBAL_PENDING_BYTES);
        let (out, mut queued, stop) = Outbox::new(global.clone());
        out.try_message(Message::Text("x".repeat(PEER_PENDING_BYTES)))
            .unwrap();
        assert_eq!(
            global.available_permits(),
            GLOBAL_PENDING_BYTES - PEER_PENDING_BYTES
        );
        assert!(out.try_message(Message::Text("x".into())).is_err());
        assert!(*stop.borrow());
        let sending = queued.recv().await.unwrap();
        assert_eq!(out.peer_bytes.available_permits(), 0);
        drop(sending);
        assert_eq!(out.peer_bytes.available_permits(), PEER_PENDING_BYTES);
        let global = Arc::new(Semaphore::new(3));
        let (out, _q, stop) = Outbox::new(global);
        assert!(out.try_message(Message::Text("four".into())).is_err());
        assert!(*stop.borrow());
    }
    #[test]
    fn legacy_json_is_refused_then_explicitly_quarantined_without_import() {
        let d = directory();
        let legacy = d.join("old.json");
        let archive = d.join("old.json.conversations");
        let state = d.join("v2.sqlite3");
        std::fs::write(&legacy, b"[encrypted old frames]").unwrap();
        std::fs::write(&archive, b"old history").unwrap();
        assert!(handle_legacy(&legacy, &state, false).is_err());
        assert!(legacy.exists());
        handle_legacy(&legacy, &state, true).unwrap();
        assert!(!legacy.exists());
        assert!(!archive.exists());
        assert!(!state.exists());
        assert_eq!(std::fs::read_dir(d).unwrap().count(), 2);
    }
    async fn server() -> (String, RelayStore, Registry, tokio::task::JoinHandle<()>) {
        let store = RelayStore::open(directory().join("relay.sqlite3"))
            .await
            .unwrap();
        let registry: Registry = Default::default();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let (db, peers) = (store.clone(), registry.clone());
        let router = Router::new(registry.clone(), store.clone());
        let global = Arc::new(Semaphore::new(GLOBAL_PENDING_BYTES));
        let key = gap::derive_relay_auth_key(&[3; 32]);
        let handle = tokio::spawn(async move {
            loop {
                let (socket, _) = listener.accept().await.unwrap();
                let (db, peers, router, global) =
                    (db.clone(), peers.clone(), router.clone(), global.clone());
                tokio::spawn(async move {
                    let _ = serve(socket, peers, db, key, global, router).await;
                });
            }
        });
        (url, store, registry, handle)
    }
    fn policy() -> gap::handshake::TransportPolicy {
        gap::handshake::TransportPolicy {
            allow_insecure_loopback: true,
        }
    }
    #[tokio::test]
    async fn replay_over_queue_length_live_boundary_ack_and_restart_retention() {
        let (url, store, _registry, server) = server().await;
        let conversation = gap::ConversationId("history".into());
        let mut expected = HashSet::new();
        for n in 0..80 {
            let f = Frame::draft(
                "sender",
                "receiver",
                Kind::TaskSend,
                &serde_json::json!({"n":n}),
            )
            .with_conversation(conversation.clone())
            .with_task(gap::TaskId(n.to_string()))
            .with_sequence(900 + n)
            .seal(&[3; 32])
            .unwrap();
            expected.insert(f.id.clone());
            store.insert(f).await.unwrap();
        }
        let (receiver, mut incoming) =
            gap::connect_with_policy(&url, "receiver", &[3; 32], &[], policy())
                .await
                .unwrap();
        let (sender, _rx) = gap::connect_with_policy(&url, "sender", &[3; 32], &[], policy())
            .await
            .unwrap();
        let live = Frame::draft(
            "sender",
            "receiver",
            Kind::TaskSend,
            &serde_json::json!({"n":80}),
        )
        .with_conversation(conversation.clone())
        .with_task(gap::TaskId("80".into()))
        .with_sequence(980)
        .seal(&[3; 32])
        .unwrap();
        expected.insert(live.id.clone());
        sender.send_frame(live).await.unwrap();
        let mut actual = HashSet::new();
        let mut max_cursor = 0;
        while actual.len() < expected.len() {
            let (f, _, cursor) =
                tokio::time::timeout(Duration::from_secs(5), incoming.next_with_cursor())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap();
            assert!(f.sequence.unwrap() >= 900);
            max_cursor = max_cursor.max(cursor.unwrap_or(0));
            actual.insert(f.id.clone());
            receiver.acknowledge(&f).await.unwrap();
        }
        assert_eq!(actual, expected);
        assert_eq!(max_cursor, 0); // direct backlog/live is not history coverage
        // DB command barrier: wait until the last ACK has committed.
        for _ in 0..100 {
            if store
                .page(
                    Replay::Delivery {
                        recipient: "receiver".into(),
                    },
                    0,
                    1000,
                )
                .await
                .unwrap()
                .is_empty()
            {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(
            store
                .page(
                    Replay::Delivery {
                        recipient: "receiver".into()
                    },
                    0,
                    1000
                )
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(store.high_water().await.unwrap().archive, 81);
        let (observer, mut history) =
            gap::connect_with_policy(&url, "observer", &[3; 32], &[], policy())
                .await
                .unwrap();
        observer
            .send_frame(
                Frame::draft(
                    "observer",
                    "bus",
                    Kind::SyncConversation,
                    &serde_json::json!({}),
                )
                .with_conversation(conversation)
                .with_relay_cursor(80)
                .seal(&[3; 32])
                .unwrap(),
            )
            .await
            .unwrap();
        let (frame, _, cursor) =
            tokio::time::timeout(Duration::from_secs(5), history.next_with_cursor())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
        assert_eq!(cursor, Some(81));
        assert_eq!(frame.sequence, Some(980));
        server.abort();
    }
    #[tokio::test]
    async fn high_direct_backlog_cursor_cannot_skip_partial_conversation_replay_after_reconnect() {
        let (url, store, _registry, server) = server().await;
        let conversation = gap::ConversationId("partial-history".into());
        for n in 1..=100 {
            let recipient = if n == 100 { "receiver" } else { "old-hub" };
            let frame = Frame::draft(
                "sender",
                recipient,
                Kind::TaskResult,
                &serde_json::json!({"n":n}),
            )
            .with_conversation(conversation.clone())
            .with_task(gap::TaskId(n.to_string()))
            .with_sequence(1000 + n)
            .seal(&[3; 32])
            .unwrap();
            store.insert(frame).await.unwrap();
        }
        let (receiver, mut incoming) =
            gap::connect_with_policy(&url, "receiver", &[3; 32], &[], policy())
                .await
                .unwrap();
        let (_, body, cursor) =
            tokio::time::timeout(Duration::from_secs(3), incoming.next_with_cursor())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
        assert_eq!(body["n"], 100);
        assert_eq!(cursor, None);
        receiver
            .send_frame(
                Frame::draft(
                    "receiver",
                    "bus",
                    Kind::SyncConversation,
                    &serde_json::json!({}),
                )
                .with_conversation(conversation.clone())
                .with_relay_cursor(0)
                .seal(&[3; 32])
                .unwrap(),
            )
            .await
            .unwrap();
        let mut saved = 0;
        for n in 1..=10 {
            let (frame, body, cursor) =
                tokio::time::timeout(Duration::from_secs(3), incoming.next_with_cursor())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap();
            assert_eq!(body["n"], n);
            assert_eq!(frame.sequence, Some(1000 + n));
            saved = cursor.unwrap();
        }
        assert_eq!(saved, 10);
        drop(receiver);
        drop(incoming);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let (receiver, mut incoming) = loop {
            match gap::connect_with_policy(&url, "receiver", &[3; 32], &[], policy()).await {
                Ok(pair) => break pair,
                Err(_) => {
                    assert!(tokio::time::Instant::now() < deadline);
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            }
        };
        let (_, body, cursor) =
            tokio::time::timeout(Duration::from_secs(3), incoming.next_with_cursor())
                .await
                .unwrap()
                .unwrap()
                .unwrap();
        assert_eq!(body["n"], 100);
        assert_eq!(cursor, None);
        receiver
            .send_frame(
                Frame::draft(
                    "receiver",
                    "bus",
                    Kind::SyncConversation,
                    &serde_json::json!({}),
                )
                .with_conversation(conversation)
                .with_relay_cursor(saved)
                .seal(&[3; 32])
                .unwrap(),
            )
            .await
            .unwrap();
        for n in 11..=99 {
            let (_, body, cursor) =
                tokio::time::timeout(Duration::from_secs(3), incoming.next_with_cursor())
                    .await
                    .unwrap()
                    .unwrap()
                    .unwrap();
            assert_eq!(body["n"], n);
            assert_eq!(cursor, Some(n));
        }
        server.abort();
    }
}
