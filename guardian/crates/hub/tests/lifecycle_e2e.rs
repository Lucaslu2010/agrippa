//! Real-process lifecycle regressions; nothing leaves literal loopback.
//! Build `cargo build --locked -p gap --bin gap-bus` first (or set GAP_BUS_BIN),
//! then `cargo test --locked -p guardian-hub --test lifecycle_e2e -- --ignored`.
//! All homes, stores, credentials and provider responses are synthetic/private.
//! Side results are authenticated publications; cancellation remains pending until
//! an assigned-agent terminal outcome is observed.
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use gap::{
    ConversationEvent, ConversationEventKind, ConversationId, Frame, Kind, Rx, TaskEventId, TaskId,
    Tx, handshake::TransportPolicy, relay_store::RelayStore,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        Arc, OnceLock,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    process::{Child, Command},
    sync::{mpsc, oneshot},
    task::{JoinHandle, JoinSet},
    time::timeout,
};

const WAIT: Duration = Duration::from_secs(20);
const FAST: Duration = Duration::from_secs(2);
const OVERALL: Duration = Duration::from_secs(180);
const KEY: &str = "synthetic-lifecycle-account-only";
const HUB: &str = "hub-lifecycle-fixture";
const HONEST: &str = "agent-lifecycle-honest";
const CLIENT: &str = "client-lifecycle-forged";
const FORGED: &str = "LIFECYCLE_FORGED_RESULT_MUST_NOT_APPEAR";
const PROVIDER_KEY: &str = "synthetic-lifecycle-provider-key";

fn key() -> &'static gap::Key {
    static KEY_BYTES: OnceLock<gap::Key> = OnceLock::new();
    KEY_BYTES.get_or_init(|| gap::derive_key(KEY))
}

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Result<Self> {
        let root =
            std::env::temp_dir().join(format!("guardian-lifecycle-{}", uuid::Uuid::new_v4()));
        gap::ensure_private_dir(&root)?;
        Ok(Self(root))
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn isolated_command(program: &Path, home: &Path) -> Command {
    let mut command = Command::new(program);
    // Absolute binaries, private cwd/HOME, no real credentials, proxy, model or
    // Guardian environment. PATH cannot find a voice/CLI/execution helper.
    command
        .env_clear()
        .current_dir(home)
        .env("HOME", home)
        .env("PATH", home)
        .env("NO_PROXY", "*")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    command
}

async fn stop_child(child: &mut Child) -> Result<()> {
    if child.try_wait()?.is_none() {
        child.start_kill()?;
    }
    timeout(WAIT, child.wait())
        .await
        .context("child cleanup timeout")??;
    Ok(())
}

struct Peer {
    tx: Tx,
    rx: Rx,
    buffered: VecDeque<(Frame, Value)>,
}
impl Peer {
    async fn connect(url: &str, id: &str) -> Result<Self> {
        let (tx, rx) = gap::connect_with_policy(
            url,
            id,
            key(),
            &["agent", "client"],
            TransportPolicy {
                allow_insecure_loopback: true,
            },
        )
        .await?;
        Ok(Self {
            tx,
            rx,
            buffered: VecDeque::new(),
        })
    }

    async fn receive(&mut self, matches: impl Fn(&Frame) -> bool) -> Result<(Frame, Value)> {
        timeout(WAIT, async {
            if let Some(index) = self.buffered.iter().position(|(frame, _)| matches(frame)) {
                return Ok(self.buffered.remove(index).expect("buffered position"));
            }
            loop {
                let (frame, body) = self.rx.next().await.context("peer socket closed")??;
                if frame.kind != Kind::DeliveryAck {
                    self.tx.acknowledge(&frame).await?;
                }
                if frame.kind == Kind::Ask && frame.to == "all" {
                    self.tx
                        .reply(&frame, Kind::Answer, json!({"projects":[]}))
                        .await?;
                } else if matches(&frame) {
                    return Ok((frame, body));
                } else {
                    ensure!(
                        self.buffered.len() < 256,
                        "unexpected fixture traffic flood"
                    );
                    self.buffered.push_back((frame, body));
                }
            }
        })
        .await
        .with_context(|| format!("{} awaiting GAP delivery", self.tx.id()))?
    }

    async fn response(&mut self, request: &Frame, kind: Kind) -> Result<(Frame, Value)> {
        let recipient = self.tx.id().to_string();
        self.receive(|f| {
            f.from == HUB
                && f.to == recipient
                && f.kind == kind
                && f.reply_to.as_deref() == Some(request.id.as_str())
        })
        .await
    }

    async fn request(&self, kind: Kind, body: Value) -> Result<Frame> {
        let frame = Frame::new(self.tx.id(), HUB, kind, &body, key())?;
        self.tx.send_frame(frame.clone()).await?;
        Ok(frame)
    }

    async fn exchange(&mut self, kind: Kind, body: Value, reply_kind: Kind) -> Result<Value> {
        let request = self.request(kind, body).await?;
        Ok(self.response(&request, reply_kind).await?.1)
    }

    // Same authenticated sender/socket/router/Hub loop as the preceding forgery.
    // This is an ordering barrier, not a sleep claiming a payload was rejected.
    async fn barrier(&mut self) -> Result<Value> {
        let body = timeout(
            FAST,
            self.exchange(Kind::ListTasks, json!({}), Kind::ListTasks),
        )
        .await
        .context("ListTasks blocked for over two seconds")??;
        ensure!(body["tasks"].is_array(), "bad inspection response: {body}");
        Ok(body)
    }

    fn has_response(&self, request: &Frame) -> bool {
        self.buffered
            .iter()
            .any(|(f, _)| f.reply_to.as_deref() == Some(request.id.as_str()))
    }
}

// Both Hub streams are continuously drained, including during a held provider
// call. Retain readiness/disconnect markers without risking a full child pipe.
fn drain_log<R: AsyncRead + Unpin + Send + 'static>(
    stream: R,
    send: mpsc::UnboundedSender<String>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut lines = BufReader::new(stream).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            if send.send(line).is_err() {
                break;
            }
        }
    })
}

struct Processes {
    hub: Option<Child>,
    relay: Option<Child>,
    readers: Vec<JoinHandle<()>>,
    logs: mpsc::UnboundedReceiver<String>,
    log_send: mpsc::UnboundedSender<String>,
    // Scratch drops last, after children/readers have been stopped.
    scratch: Scratch,
    bus: PathBuf,
    address: std::net::SocketAddr,
    url: String,
    conversation: ConversationId,
}
impl Processes {
    fn new() -> Result<Self> {
        let scratch = Scratch::new()?;
        gap::ensure_private_dir(&scratch.0.join("hub-state"))?;
        gap::ensure_private_dir(&scratch.0.join("hub-state/store"))?;
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let address = listener.local_addr()?;
        drop(listener);
        let bus = std::env::var_os("GAP_BUS_BIN")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(env!("CARGO_BIN_EXE_guardian-hub"))
                    .parent()
                    .expect("binary parent")
                    .join("gap-bus")
            });
        let bus = bus
            .canonicalize()
            .with_context(|| format!("build gap-bus or set GAP_BUS_BIN: {}", bus.display()))?;
        let (log_send, logs) = mpsc::unbounded_channel();
        Ok(Self {
            hub: None,
            relay: None,
            readers: Vec::new(),
            logs,
            log_send,
            scratch,
            bus,
            address,
            url: format!("ws://{address}"),
            conversation: ConversationId::new(),
        })
    }

    fn state_path(&self) -> PathBuf {
        self.scratch.0.join("hub-state/store/state.json")
    }
    fn relay_path(&self) -> PathBuf {
        self.scratch.0.join("relay.sqlite3")
    }
    fn state(&self) -> Result<Value> {
        Ok(serde_json::from_slice(&std::fs::read(self.state_path())?)?)
    }
    fn hub_alive(&mut self) -> Result<u32> {
        let hub = self.hub.as_mut().context("Hub not started")?;
        ensure!(hub.try_wait()?.is_none(), "Hub exited unexpectedly");
        hub.id().context("Hub pid")
    }

    async fn start_hub(&mut self, provider: Option<&str>) -> Result<()> {
        let config = match provider {
            Some(url) => format!(
                "[[providers]]\nid = \"lifecycle-fixture\"\nbase_url = \"{url}/v1\"\nallow_insecure_loopback = true\nmodels = [\"fixture-model\"]\napi_key_env = \"GUARDIAN_LIFECYCLE_FIXTURE_API_KEY\"\n"
            ),
            None => "providers = []\n".into(),
        };
        std::fs::write(self.scratch.0.join("hub.toml"), config)?;
        let mut hub = isolated_command(
            Path::new(env!("CARGO_BIN_EXE_guardian-hub")),
            &self.scratch.0,
        )
        .env(
            "GUARDIAN_SETTINGS_PROFILE",
            self.scratch.0.join("profile.json"),
        )
        .env("GUARDIAN_MODEL_STATE", self.scratch.0.join("models.json"))
        .env("GUARDIAN_HUB_STATE", self.state_path())
        .env("GUARDIAN_HUB_CONFIG", self.scratch.0.join("hub.toml"))
        .env("GUARDIAN_DEVICE_ID", HUB)
        .env("GUARDIAN_CONVERSATION_ID", &self.conversation.0)
        .env("GUARDIAN_KEY", KEY)
        .env("GUARDIAN_BUS", &self.url)
        .env("GUARDIAN_ALLOW_INSECURE_LOOPBACK", "true")
        .env("GUARDIAN_HUB_SERVICE", "1")
        .env("GUARDIAN_LIFECYCLE_FIXTURE_API_KEY", PROVIDER_KEY)
        .spawn()
        .context("start isolated Hub service")?;
        self.readers.push(drain_log(
            hub.stdout.take().context("Hub stdout")?,
            self.log_send.clone(),
        ));
        self.readers.push(drain_log(
            hub.stderr.take().context("Hub stderr")?,
            self.log_send.clone(),
        ));
        self.hub = Some(hub);
        Ok(())
    }

    async fn log(&mut self, marker: &str) -> Result<()> {
        timeout(WAIT, async {
            loop {
                self.hub_alive()?;
                let line = self.logs.recv().await.context("Hub log closed")?;
                if line.contains(marker) {
                    return Ok::<_, anyhow::Error>(());
                }
            }
        })
        .await
        .with_context(|| format!("Hub log marker {marker:?}"))?
    }

    async fn start_relay(&mut self) -> Result<(Peer, Peer)> {
        ensure!(self.relay.is_none(), "relay already started");
        let relay = isolated_command(&self.bus, &self.scratch.0)
            .arg(self.address.to_string())
            .env("GUARDIAN_BUS_STATE", self.relay_path())
            .env(
                "GUARDIAN_BUS_LEGACY_STATE",
                self.scratch.0.join("absent-legacy.json"),
            )
            .env(
                "GUARDIAN_BUS_AUTH_KEY",
                gap::encode_key(&gap::derive_relay_auth_key(key())),
            )
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .context("start gap-bus")?;
        self.relay = Some(relay);
        let honest = timeout(WAIT, async {
            loop {
                if let Some(status) = self.relay.as_mut().expect("relay").try_wait()? {
                    anyhow::bail!("relay exited before ready: {status}");
                }
                if let Ok(peer) = Peer::connect(&self.url, HONEST).await {
                    return Ok::<_, anyhow::Error>(peer);
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .context("relay readiness")??;
        let client = timeout(WAIT, Peer::connect(&self.url, CLIENT))
            .await
            .context("client connect")??;
        Ok((honest, client))
    }

    async fn stop_relay(&mut self) -> Result<()> {
        if let Some(mut child) = self.relay.take() {
            stop_child(&mut child).await?;
        }
        Ok(())
    }

    async fn restart(&mut self, honest: &mut Peer, client: &mut Peer) -> Result<()> {
        let pid = self.hub_alive()?;
        self.stop_relay().await?;
        self.log("relay disconnected; reconnecting").await?;
        let (next_honest, next_client) = self.start_relay().await?;
        *honest = next_honest;
        *client = next_client;
        self.log(" via ").await?;
        client.barrier().await?;
        ensure!(
            self.hub_alive()? == pid,
            "Hub was restarted instead of supervised"
        );
        Ok(())
    }

    async fn wait_state(&mut self, matches: impl Fn(&Value) -> bool) -> Result<Value> {
        timeout(WAIT, async {
            loop {
                self.hub_alive()?;
                let state = self.state()?;
                if matches(&state) {
                    return Ok::<_, anyhow::Error>(state);
                }
                // Poll a durable observation, never use a guessed processing delay.
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        })
        .await
        .context("durable Hub projection")?
    }

    async fn stop(&mut self) -> Result<()> {
        if let Some(child) = self.hub.as_mut() {
            stop_child(child).await?;
        }
        self.stop_relay().await?;
        for reader in self.readers.drain(..) {
            reader.abort();
        }
        Ok(())
    }
}
impl Drop for Processes {
    fn drop(&mut self) {
        // Also cover assertion failures and cancellation by the overall timeout.
        if let Some(child) = self.hub.as_mut() {
            let _ = child.start_kill();
        }
        if let Some(child) = self.relay.as_mut() {
            let _ = child.start_kill();
        }
        for reader in &self.readers {
            reader.abort();
        }
    }
}

// A separate oneshot gate for EVERY HTTP request. Additional/concurrent model
// calls are observed, not silently hidden behind a single-threaded HTTP server.
struct ModelCall {
    input: Value,
    release: oneshot::Sender<String>,
    written: oneshot::Receiver<()>,
}
impl ModelCall {
    async fn finish(self, content: String) -> Result<()> {
        self.release
            .send(content)
            .map_err(|_| anyhow::anyhow!("model gate closed"))?;
        timeout(WAIT, self.written)
            .await
            .context("model response write timeout")?
            .context("HTTP worker failed before response")
    }
}
struct ModelFixture {
    url: String,
    calls: mpsc::Receiver<ModelCall>,
    count: Arc<AtomicUsize>,
    worker: JoinHandle<Result<()>>,
}
impl ModelFixture {
    async fn start() -> Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let (send, calls) = mpsc::channel(16);
        let count = Arc::new(AtomicUsize::new(0));
        let observed = count.clone();
        let worker = tokio::spawn(async move {
            timeout(OVERALL, async {
                let mut workers = JoinSet::new();
                loop {
                    tokio::select! {
                        result = workers.join_next(), if !workers.is_empty() => {
                            result.context("HTTP worker missing")???;
                        }
                        accepted = listener.accept() => {
                            let (mut stream, _) = accepted?;
                            let send = send.clone();
                            let observed = observed.clone();
                            workers.spawn(async move {
                                let input = timeout(WAIT, read_model_request(&mut stream)).await??;
                                observed.fetch_add(1, Ordering::SeqCst);
                                let (release, gate) = oneshot::channel();
                                let (written, completion) = oneshot::channel();
                                send.send(ModelCall { input, release, written: completion }).await
                                    .map_err(|_| anyhow::anyhow!("model observer dropped"))?;
                                let content = timeout(OVERALL, gate).await??;
                                let body = serde_json::to_vec(&json!({"choices":[{"message":{"content":content}}]}))?;
                                stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes()).await?;
                                stream.write_all(&body).await?;
                                stream.shutdown().await?;
                                let _ = written.send(());
                                Ok::<_, anyhow::Error>(())
                            });
                        }
                    }
                }
                #[allow(unreachable_code)]
                Ok::<_, anyhow::Error>(())
            }).await.context("HTTP fixture overall timeout")?
        });
        Ok(Self {
            url,
            calls,
            count,
            worker,
        })
    }
    async fn call(&mut self) -> Result<ModelCall> {
        timeout(WAIT, self.calls.recv())
            .await
            .context("model request timeout")?
            .context("HTTP fixture stopped")
    }
    fn assert_count(&mut self, expected: usize) -> Result<()> {
        ensure!(
            self.count.load(Ordering::SeqCst) == expected,
            "extra model invocation"
        );
        ensure!(
            matches!(self.calls.try_recv(), Err(mpsc::error::TryRecvError::Empty)),
            "unexpected HTTP call or stopped worker"
        );
        ensure!(!self.worker.is_finished(), "HTTP fixture worker failed");
        Ok(())
    }
}
impl Drop for ModelFixture {
    fn drop(&mut self) {
        self.worker.abort();
    }
}
async fn read_model_request(stream: &mut TcpStream) -> Result<Value> {
    let mut reader = BufReader::new(stream);
    let mut header = Vec::new();
    loop {
        ensure!(header.len() < 16 * 1024, "oversized HTTP header");
        header.push(reader.read_u8().await?);
        if header.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let header = std::str::from_utf8(&header)?;
    ensure!(
        header.starts_with("POST /v1/chat/completions HTTP/1.1\r\n"),
        "unexpected provider route"
    );
    ensure!(header.lines().any(|line| line.eq_ignore_ascii_case(&format!("authorization: Bearer {PROVIDER_KEY}"))), "provider did not use synthetic key");
    let length: usize = header
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .context("HTTP Content-Length required")?
        .1
        .trim()
        .parse()?;
    ensure!(length <= 256 * 1024, "oversized HTTP body");
    let mut body = vec![0; length];
    reader.read_exact(&mut body).await?;
    let body: Value = serde_json::from_slice(&body)?;
    ensure!(
        body["model"] == "fixture-model"
            && body["messages"][0]["role"] == "system"
            && body["messages"][1]["role"] == "user",
        "unexpected provider request: {body}"
    );
    Ok(body)
}

fn event_frame(
    from: &str,
    conversation: &ConversationId,
    sequence: u64,
    kind: ConversationEventKind,
    content: Value,
    task: Option<TaskId>,
) -> Result<Frame> {
    let event = ConversationEvent {
        event_id: TaskEventId::new(),
        conversation_id: conversation.clone(),
        sequence,
        timestamp_ms: 1,
        source: from.into(),
        kind,
        content,
        task_id: task.clone(),
        side_task_id: None,
    };
    let mut draft = Frame::draft(
        from,
        "bus",
        Kind::ConversationEvent,
        &serde_json::to_value(&event)?,
    )
    .with_conversation(conversation.clone())
    .as_event(event.event_id, sequence);
    if let Some(task) = task {
        draft = draft.with_task(task);
    }
    draft.seal(key())
}
fn clean(value: &Value) -> Result<()> {
    ensure!(
        !value.to_string().contains(FORGED),
        "forged bytes reached state/consumer: {value}"
    );
    Ok(())
}
fn task<'a>(snapshot: &'a Value, id: &TaskId) -> Result<&'a Value> {
    snapshot["tasks"]
        .as_array()
        .context("task list")?
        .iter()
        .find(|task| task["task_id"] == id.0)
        .context("task missing")
}
fn artifact(marker: &str) -> Value {
    let hash = format!("{:x}", Sha256::digest(marker.as_bytes()));
    json!({"artifact":{"artifact_id":"fixture-artifact","name":marker,"media_type":"text/plain",
        "size":marker.len(),"sha256":hash},"offset":0,"data_base64":B64.encode(marker),"chunk_sha256":hash})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires prebuilt gap-bus; isolated Hub startup/reconnect and durable archive"]
async fn service_starts_before_relay_and_replays_archive_after_same_store_restart() -> Result<()> {
    timeout(OVERALL, async {
        let mut processes = Processes::new()?;
        let other = std::net::TcpListener::bind("127.0.0.1:0")?;
        let other_url = format!("ws://{}", other.local_addr()?);
        let unrelated = ConversationId::new();
        // A sentinel in a DIFFERENT relay and conversation domain must neither
        // suppress this relay's replay nor be overwritten by it.
        let seeded = json!({"relay_cursors":{
            &other_url:{&processes.conversation.0:9_000_000},
            &processes.url:{&unrelated.0:314_159}
        }});
        gap::write_private_atomic(&processes.state_path(), &serde_json::to_vec(&seeded)?)?;
        processes.start_hub(None).await?;
        processes.log("relay unavailable; retry").await?;
        let pid = processes.hub_alive()?;
        let (honest, mut client) = processes.start_relay().await?;
        processes.log(" via ").await?;
        client.barrier().await?;
        let first = event_frame(
            CLIENT,
            &processes.conversation,
            1_000_000,
            ConversationEventKind::Message,
            json!({"marker":"before-outage"}),
            None,
        )?;
        client.tx.send_frame(first).await?;
        client.barrier().await?;
        let url = processes.url.clone();
        let conversation_id = processes.conversation.0.clone();
        let before = processes
            .wait_state(|state| {
                state["relay_cursors"][&url][&conversation_id]
                    .as_u64()
                    .is_some_and(|c| c > 0)
            })
            .await?;
        let cursor = before["relay_cursors"][&processes.url][&processes.conversation.0]
            .as_u64()
            .context("first relay cursor")?;
        ensure!(
            cursor < 1_000_000,
            "event sequence was confused with relay cursor"
        );
        processes.stop_relay().await?;
        processes.log("relay disconnected; reconnecting").await?;
        drop((honest, client));

        // Queue an ARCHIVE-ONLY frame while the relay is down. Using the real
        // relay store avoids a race between a publishing peer and Hub reconnect;
        // there is no direct recipient backlog that could mask broken subscription.
        let queued = event_frame(
            CLIENT,
            &processes.conversation,
            7,
            ConversationEventKind::Message,
            json!({"marker":"queued-during-outage"}),
            None,
        )?;
        let queued_id = queued.event_id.clone().context("queued event id")?;
        let store = RelayStore::open(processes.relay_path()).await?;
        let queued_cursor = store
            .insert(queued)
            .await?
            .relay_cursor
            .context("queued archive cursor")?;
        ensure!(queued_cursor > cursor && queued_cursor < 1_000_000);
        drop(store);
        let (_honest, mut client) = processes.start_relay().await?;
        processes.log(" via ").await?;
        client.barrier().await?;
        let state = processes
            .wait_state(|state| {
                state["conversations"][&conversation_id]["events"]
                    .as_array()
                    .is_some_and(|events| events.iter().any(|e| e["event_id"] == queued_id.0))
                    && state["relay_cursors"][&url][&conversation_id] == queued_cursor
            })
            .await?;
        ensure!(
            processes.hub_alive()? == pid,
            "Hub did not survive relay outage"
        );
        ensure!(state["relay_cursors"][&other_url] == seeded["relay_cursors"][&other_url]);
        ensure!(state["relay_cursors"][&processes.url][&unrelated.0] == 314_159);
        let conversation = &state["conversations"][&processes.conversation.0];
        ensure!(conversation["next_sequence"] == 1_000_000);
        ensure!(
            conversation["events"]
                .as_array()
                .context("events")?
                .iter()
                .filter(|e| e["event_id"] == queued_id.0)
                .count()
                == 1,
            "archive event applied more than once"
        );
        client.barrier().await?;
        processes.stop().await
    })
    .await
    .context("startup/reconnect overall timeout")?
}

async fn side_snapshot(client: &mut Peer) -> Result<Value> {
    let value = timeout(
        FAST,
        client.exchange(Kind::ListSideTasks, json!({}), Kind::SideTaskResult),
    )
    .await
    .context("ListSideTasks blocked")??;
    ensure!(
        value["side_tasks"].as_array().context("side tasks")?.len() == 1,
        "duplicate/overlapping start created another side task: {value}"
    );
    Ok(value["side_tasks"][0].clone())
}
async fn inspect_side(client: &mut Peer, id: &str) -> Result<Value> {
    let value = timeout(
        FAST,
        client.exchange(
            Kind::InspectSideTask,
            json!({"side_task_id":id}),
            Kind::SideTaskResult,
        ),
    )
    .await
    .context("InspectSideTask blocked for over two seconds")??;
    ensure!(
        value["side_task"]["side_task_id"] == id,
        "bad side inspection: {value}"
    );
    Ok(value["side_task"].clone())
}

// A synthetic coordinator assignment is followed by the REAL TaskContinue path,
// giving us genuine Hub->assigned-agent requests and registered result waiters.
async fn delegate(
    processes: &Processes,
    client: &mut Peer,
    honest: &mut Peer,
    parent: &TaskId,
) -> Result<Frame> {
    timeout(FAST, async {
        let request = Frame::draft(
            CLIENT,
            HUB,
            Kind::TaskContinue,
            &json!({"project":"fixture-project","prompt":"synthetic task only","tool":"fixture"}),
        )
        .with_conversation(processes.conversation.clone())
        .with_task(parent.clone())
        .seal(key())?;
        client.tx.send_frame(request.clone()).await?;
        let (forwarded, _) = honest
            .receive(|f| f.from == HUB && f.to == HONEST && f.kind == Kind::TaskSend)
            .await?;
        let (_, status) = client.response(&request, Kind::TaskStatus).await?;
        ensure!(
            status["task_id"] == forwarded.task_id.as_ref().context("assigned task id")?.0
                && status["state"] == "assigned",
            "delegation failed: {status}"
        );
        Ok::<_, anyhow::Error>(forwarded)
    })
    .await
    .context("task delegation blocked behind model")?
}

async fn exercise_control_and_bound_consumer(
    processes: &Processes,
    client: &mut Peer,
    honest: &mut Peer,
    parent: &TaskId,
    phase: usize,
) -> Result<()> {
    let cancel_task = delegate(processes, client, honest, parent).await?;
    let result_task = delegate(processes, client, honest, parent).await?;
    let cancel_id = cancel_task.task_id.clone().context("cancel task")?;
    let result_id = result_task.task_id.clone().context("result task")?;
    timeout(FAST, async {
        let request = Frame::draft(CLIENT, HUB, Kind::TaskCancel, &json!({}))
            .with_conversation(processes.conversation.clone())
            .with_task(cancel_id.clone())
            .seal(key())?;
        client.tx.send_frame(request.clone()).await?;
        let (_, status) = client.response(&request, Kind::TaskStatus).await?;
        ensure!(
            status["state"] == "assigned"
                && status["task_id"] == cancel_id.0
                && status["cancellation_pending"] == true
        );
        let (forwarded, _) = honest
            .receive(|f| {
                f.kind == Kind::TaskCancel
                    && f.from == HUB
                    && f.to == HONEST
                    && f.task_id.as_ref() == Some(&cancel_id)
            })
            .await?;
        ensure!(forwarded.conversation_id.as_ref() == Some(&processes.conversation));
        let pending = client.barrier().await?;
        ensure!(
            task(&pending, &cancel_id)?["state"] == "assigned"
                && task(&pending, &cancel_id)?["cancellation_requested_at_ms"].is_u64()
        );
        honest
            .tx
            .reply(
                &forwarded,
                Kind::TaskStatus,
                json!({"task_id":cancel_id,"state":"cancelled"}),
            )
            .await?;
        let confirmed = honest.barrier().await?;
        ensure!(
            task(&confirmed, &cancel_id)?["state"] == "cancelled"
                && task(&confirmed, &cancel_id)?["cancellation_requested_at_ms"].is_null()
        );
        Ok::<_, anyhow::Error>(())
    })
    .await
    .context("TaskCancel forwarding blocked behind model")??;
    let snapshot = client.barrier().await?;
    ensure!(task(&snapshot, &cancel_id)?["state"] == "cancelled");

    client
        .tx
        .reply(
            &result_task,
            Kind::TaskResult,
            json!({"ok":true,"output":FORGED}),
        )
        .await?;
    let barrier = client.barrier().await?;
    clean(&barrier)?;
    ensure!(
        task(&barrier, &result_id)?["state"] == "assigned"
            && task(&barrier, &result_id)?["result"].is_null(),
        "wrong sender completed assigned task"
    );
    let marker = format!("honest-result-{phase}");
    honest
        .tx
        .reply(
            &result_task,
            Kind::TaskResult,
            json!({"ok":true,"output":marker}),
        )
        .await?;
    let projected = honest.barrier().await?;
    ensure!(
        task(&projected, &result_id)?["state"] == "completed"
            && task(&projected, &result_id)?["result"]["output"] == marker,
        "assigned-agent TaskResult was not projected while provider held"
    );

    timeout(FAST, async {
        let outer = client
            .request(
                Kind::ArtifactRequest,
                json!({"device_id":HONEST,"artifact_id":"fixture-artifact"}),
            )
            .await?;
        let (forwarded, _) = honest
            .receive(|f| f.kind == Kind::ArtifactRequest && f.from == HUB)
            .await?;
        client
            .tx
            .reply(&forwarded, Kind::ArtifactChunk, artifact(FORGED))
            .await?;
        client.barrier().await?;
        ensure!(
            !client.has_response(&outer),
            "forged artifact satisfied bound consumer"
        );
        let expected = artifact(&format!("honest-artifact-{phase}"));
        honest
            .tx
            .reply(&forwarded, Kind::ArtifactChunk, expected.clone())
            .await?;
        let (_, returned) = client.response(&outer, Kind::ArtifactChunk).await?;
        clean(&returned)?;
        ensure!(
            returned == expected,
            "consumer accepted non-assigned artifact reply"
        );
        Ok::<_, anyhow::Error>(())
    })
    .await
    .context("bound artifact consumer blocked behind model")??;
    clean(&processes.state()?)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires prebuilt gap-bus; real Hub and independently gated loopback provider"]
async fn held_side_start_message_stop_keep_controls_live_and_replay_one_stable_response()
-> Result<()> {
    timeout(OVERALL, async {
        let mut provider = ModelFixture::start().await?;
        let mut processes = Processes::new()?;
        let (mut honest, mut client) = processes.start_relay().await?;
        processes.start_hub(Some(&provider.url)).await?;
        processes.log(" via ").await?;
        client.barrier().await?;
        let parent = TaskId::new();
        let assignment = event_frame(CLIENT, &processes.conversation, 1,
            ConversationEventKind::TaskState, json!({"state":"assigned","agent":HONEST}), Some(parent.clone()))?;
        client.tx.send_frame(assignment).await?;
        let snapshot = client.barrier().await?;
        ensure!(task(&snapshot, &parent)?["assigned_agent"] == HONEST);
        let mut side_id = String::new();
        for (phase, kind) in [Kind::SideTaskStart, Kind::SideTaskMessage, Kind::SideTaskStop].into_iter().enumerate() {
            let payload = match kind {
                Kind::SideTaskStart => json!({"instruction":"lifecycle-side-instruction"}),
                Kind::SideTaskMessage => json!({"side_task_id":side_id,"message":{"role":"user","content":"lifecycle-follow-up"}}),
                // No supplied summary: Stop MUST make its own held model call.
                Kind::SideTaskStop => json!({"side_task_id":side_id}),
                _ => unreachable!(),
            };
            let request = Frame::draft(CLIENT, HUB, kind, &payload)
                .with_conversation(processes.conversation.clone()).seal(key())?;
            client.tx.send_frame(request.clone()).await?;
            let held = provider.call().await?; // deterministic "inside provider await" barrier
            clean(&held.input)?;
            let prompt = held.input["messages"][1]["content"].as_str().context("side model prompt")?;
            ensure!(prompt.contains("lifecycle-side-instruction"));
            if phase == 1 { ensure!(prompt.contains("lifecycle-follow-up")); }
            if phase == 2 { ensure!(prompt.contains("Return JSON with arrays")); }
            let side = side_snapshot(&mut client).await?;
            side_id = side["side_task_id"].as_str().context("side identity")?.into();
            ensure!(inspect_side(&mut client, &side_id).await?["state"] == "running");
            client.barrier().await?;
            ensure!(!client.has_response(&request), "provider call was not actually held");

            // Restart clears the RELAY's per-connection delivery-ID filter.
            // The unacknowledged original is now actually replayed into the Hub,
            // so this tests Hub active identity dedup, not merely router dedup.
            processes.restart(&mut honest, &mut client).await?;
            client.tx.send_frame(request.clone()).await?;
            client.barrier().await?;
            ensure!(!client.has_response(&request), "active duplicate got a premature/busy response");
            ensure!(side_snapshot(&mut client).await?["side_task_id"] == side_id);

            // The lane is GLOBAL, even a Start in another conversation is busy.
            for overlapping in [Kind::SideTaskStart, Kind::SideTaskMessage, Kind::SideTaskStop] {
                let payload = if overlapping == Kind::SideTaskStart {
                    json!({"instruction":"overlapping-side-must-not-start"})
                } else { json!({"side_task_id":side_id,"message":"must-not-append"}) };
                let overlap = Frame::draft(CLIENT, HUB, overlapping, &payload)
                    .with_conversation(ConversationId::new()).seal(key())?;
                client.tx.send_frame(overlap.clone()).await?;
                let (_, busy) = timeout(FAST, client.response(&overlap, Kind::SideTaskResult))
                    .await.context("overlapping side request did not reject promptly")??;
                ensure!(busy["error"].as_str().is_some_and(|s| s.contains("busy")), "not a busy response: {busy}");
            }
            exercise_control_and_bound_consumer(&processes, &mut client, &mut honest, &parent, phase).await?;
            let during = inspect_side(&mut client, &side_id).await?;
            ensure!(during["messages"] == side["messages"], "duplicate/busy request mutated side messages");
            provider.assert_count(phase + 1)?;
            let summary = json!({"conclusions":["fixture-compacted"],"file_changes":[],"artifacts":[],"unresolved":[]});
            let answer = if phase == 2 { summary.to_string() } else { format!("fixture-side-answer-{phase}") };
            if phase == 2 {
                let subscription = Frame::draft(CLIENT, "bus", Kind::SubscribeConversation, &json!({}))
                    .with_conversation(processes.conversation.clone()).seal(key())?;
                client.tx.send_frame(subscription).await?;
                client.barrier().await?;
            }
            held.finish(answer.clone()).await?;
            let (first, body) = client.response(&request, Kind::SideTaskResult).await?;
            if phase == 2 {
                ensure!(body.get("error").is_none() && body["kind"] == "side_task_result"
                    && body["source"] == HUB && body["side_task_id"] == side_id
                    && body["content"]["conclusions"] == summary["conclusions"],
                    "Stop failed to publish its authenticated completion: {body}");
                let event_id = body["event_id"].as_str().context("side event identity")?;
                let (publication, published) = client.receive(|f| f.kind == Kind::ConversationEvent
                    && f.from == HUB && f.event_id.as_ref().map(|id| id.0.as_str()) == Some(event_id)).await?;
                ensure!(publication.conversation_id.as_ref() == Some(&processes.conversation)
                    && published == body, "published side event differs from returned receipt");
            } else {
                ensure!(body["side_task_id"] == side_id && body["response"] == answer
                    && body.get("error").is_none(), "side response failed: {body}");
            }
            let completed = inspect_side(&mut client, &side_id).await?;
            ensure!(completed["messages"].as_array().context("side messages")?.len() == if phase == 0 { 2 } else { 4 });
            if phase == 2 {
                ensure!(completed["state"] == "completed" && completed["conclusions"] == summary["conclusions"]);
                let state = processes.state()?;
                ensure!(state["conversations"][&processes.conversation.0]["events"].as_array().context("events")?
                    .iter().any(|e| e["kind"] == "side_task_result" && e["source"] == HUB
                        && e["side_task_id"] == side_id), "durable compaction event missing");
            }

            // Fence the response ACK at the relay BEFORE restarting, preventing
            // an old pending response from masquerading as a cached replay.
            client.barrier().await?;
            honest.barrier().await?;
            processes.restart(&mut honest, &mut client).await?;
            ensure!(!client.has_response(&request), "old response was still pending before explicit replay");
            client.tx.send_frame(request.clone()).await?;
            let (replayed, replay_body) = timeout(FAST, client.response(&request, Kind::SideTaskResult))
                .await.context("completed replay recomputed or stalled")??;
            ensure!(replayed.id == first.id && replay_body == body
                && serde_json::to_value(&replayed)? == serde_json::to_value(&first)?,
                "completed replay did not preserve the exact sealed response");
            ensure!(inspect_side(&mut client, &side_id).await? == completed);
            ensure!(side_snapshot(&mut client).await?["side_task_id"] == side_id);
            provider.assert_count(phase + 1)?;
            clean(&processes.state()?)?;
        }
        processes.stop().await
    }).await.context("held side lifecycle overall timeout")?
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires prebuilt gap-bus; eight independently held artifact requests"]
async fn eight_shared_jobs_reject_excess_work_and_recover_slots_after_success_and_error()
-> Result<()> {
    timeout(OVERALL, async {
        let mut processes = Processes::new()?;
        let (mut honest, mut client) = processes.start_relay().await?;
        processes.start_hub(None).await?;
        processes.log(" via ").await?;
        client.barrier().await?;
        let mut held = VecDeque::new();
        for index in 0..8 {
            let outer = client
                .request(
                    Kind::ArtifactRequest,
                    json!({"device_id":HONEST,"artifact_id":format!("held-{index}")}),
                )
                .await?;
            let (forwarded, body) = honest
                .receive(|f| f.kind == Kind::ArtifactRequest && f.from == HUB)
                .await?;
            ensure!(body["artifact_id"] == format!("held-{index}"));
            held.push_back((outer, forwarded));
        }
        // These all share the same eight-slot budget, not three independent pools.
        for (kind, reply_kind, body) in [
            (
                Kind::ArtifactRequest,
                Kind::ArtifactChunk,
                json!({"device_id":HONEST,"artifact_id":"ninth"}),
            ),
            (
                Kind::SyncWorkspace,
                Kind::SyncWorkspace,
                json!({"source_device":HONEST,"target_device":CLIENT}),
            ),
            (
                Kind::SideTaskStart,
                Kind::SideTaskResult,
                json!({"instruction":"must-not-start"}),
            ),
        ] {
            let request = Frame::draft(CLIENT, HUB, kind, &body)
                .with_conversation(processes.conversation.clone())
                .seal(key())?;
            client.tx.send_frame(request.clone()).await?;
            let (_, result) = timeout(FAST, client.response(&request, reply_kind))
                .await
                .context("admission stalled")??;
            ensure!(
                result["error"].as_str().is_some_and(|s| s.contains("busy")),
                "ninth job admitted: {result}"
            );
        }
        client.barrier().await?;
        let sides = client
            .exchange(Kind::ListSideTasks, json!({}), Kind::SideTaskResult)
            .await?;
        ensure!(sides["side_tasks"] == json!([]), "busy start mutated state");
        // A peer-side barrier proves no rejected forwarding reached the source.
        honest.barrier().await?;
        ensure!(
            !honest
                .buffered
                .iter()
                .any(|(f, _)| matches!(f.kind, Kind::ArtifactRequest | Kind::WorkspaceManifest)),
            "rejected work was forwarded"
        );
        let (outer, forwarded) = held.pop_front().context("first held job")?;
        let expected = artifact("release-one-slot");
        honest
            .tx
            .reply(&forwarded, Kind::ArtifactChunk, expected.clone())
            .await?;
        ensure!(client.response(&outer, Kind::ArtifactChunk).await?.1 == expected);
        // A failed worker must release its slot too, not just successful workers.
        let invalid = client.request(Kind::ArtifactRequest, json!({})).await?;
        let (_, error) = timeout(FAST, client.response(&invalid, Kind::ArtifactChunk)).await??;
        ensure!(
            error["error"]
                .as_str()
                .is_some_and(|s| s.contains("requires task_id or device_id")),
            "slot was not recovered after success: {error}"
        );
        let replacement = client
            .request(
                Kind::ArtifactRequest,
                json!({"device_id":HONEST,"artifact_id":"replacement"}),
            )
            .await?;
        let (forwarded, body) = timeout(
            FAST,
            honest.receive(|f| f.kind == Kind::ArtifactRequest && f.from == HUB),
        )
        .await
        .context("slot was not recovered after worker error")??;
        ensure!(body["artifact_id"] == "replacement");
        held.push_back((replacement, forwarded));
        for (index, (outer, forwarded)) in held.into_iter().enumerate() {
            let expected = artifact(&format!("released-{index}"));
            honest
                .tx
                .reply(&forwarded, Kind::ArtifactChunk, expected.clone())
                .await?;
            ensure!(client.response(&outer, Kind::ArtifactChunk).await?.1 == expected);
        }
        client.barrier().await?;
        processes.stop().await
    })
    .await
    .context("shared admission overall timeout")?
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires prebuilt gap-bus; isolated fatal durable-write failure and redelivery"]
async fn deferred_persistence_failure_exits_without_acknowledging_original_request() -> Result<()> {
    timeout(OVERALL, async {
        for destination_is_directory in [true, false] {
            let case = if destination_is_directory {
                "destination shape validation"
            } else {
                "ancestor ENOTDIR"
            };
            let mut provider = ModelFixture::start().await?;
            let mut processes = Processes::new()?;
            let (_honest, client) = processes.start_relay().await?;
            processes.start_hub(Some(&provider.url)).await?;
            processes.log(" via ").await?;
            let request = Frame::draft(
                CLIENT,
                HUB,
                Kind::SideTaskStart,
                &json!({"instruction":"synthetic fatal persistence fixture"}),
            )
            .with_conversation(processes.conversation.clone())
            .seal(key())?;
            client.tx.send_frame(request.clone()).await?;
            let held = provider.call().await?;
            // The provider gate proves initial side-state writes already succeeded.
            if destination_is_directory {
                // A private-state destination-shape validation failure is fatal at
                // the flush write boundary, even without std::io::Error in
                // its cause chain. Never turn it into an ACKed ordinary job error.
                std::fs::rename(
                    processes.state_path(),
                    processes.scratch.0.join("before-failure.json"),
                )?;
                std::fs::create_dir(processes.state_path())?;
            } else {
                // Independently exercise a genuine I/O failure. Breaking an ancestor
                // produces ENOTDIR without permission tricks that fail under root.
                let ancestor = processes.scratch.0.join("hub-state");
                std::fs::rename(&ancestor, processes.scratch.0.join("before-failure"))?;
                gap::write_private_atomic(&ancestor, b"synthetic ENOTDIR fixture")?;
            }
            held.finish("synthetic response that cannot be persisted".into())
                .await?;
            let status = timeout(WAIT, processes.hub.as_mut().context("Hub child")?.wait())
                .await
                .with_context(|| {
                    format!("Hub swallowed fatal deferred persistence failure: {case}")
                })??;
            ensure!(
                !status.success(),
                "Hub continued after failed durable state write: {case}"
            );
            provider.assert_count(1)?;
            // Take over the dead Hub's authenticated identity. The real relay must
            // still have the original direct delivery, not an ACKed/lost operation.
            let mut replacement = timeout(WAIT, async {
                loop {
                    if let Ok(peer) = Peer::connect(&processes.url, HUB).await {
                        break peer;
                    }
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            })
            .await
            .context("replacement Hub identity registration")?;
            let (pending, body) = replacement
                .receive(|f| f.id == request.id && f.kind == Kind::SideTaskStart)
                .await?;
            ensure!(
                serde_json::to_value(&pending)? == serde_json::to_value(&request)?
                    && body["instruction"] == "synthetic fatal persistence fixture",
                "failed worker's original direct request was lost or changed: {case}"
            );
            processes.stop().await?;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await
    .context("fatal persistence overall timeout")?
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires prebuilt gap-bus; pending cancellation, restart, genuine outcome and completion race"]
async fn cancellation_waits_for_assigned_agent_and_survives_restart() -> Result<()> {
    timeout(OVERALL, async {
        let mut processes = Processes::new()?;
        let (mut honest, mut client) = processes.start_relay().await?;
        processes.start_hub(None).await?;
        processes.log(" via ").await?;
        client.barrier().await?;
        for completion_wins in [false, true] {
            let id = TaskId::new();
            let assignment = event_frame(
                CLIENT,
                &processes.conversation,
                1,
                ConversationEventKind::TaskState,
                json!({"state":"assigned","agent":HONEST}),
                Some(id.clone()),
            )?;
            client.tx.send_frame(assignment).await?;
            client.barrier().await?;
            let running = Frame::draft(HONEST, HUB, Kind::TaskStatus, &json!({"state":"running"}))
                .with_conversation(processes.conversation.clone())
                .with_task(id.clone())
                .seal(key())?;
            honest.tx.send_frame(running).await?;
            ensure!(task(&honest.barrier().await?, &id)?["state"] == "running");
            let cancel = Frame::draft(CLIENT, HUB, Kind::TaskCancel, &json!({}))
                .with_conversation(processes.conversation.clone())
                .with_task(id.clone())
                .seal(key())?;
            client.tx.send_frame(cancel.clone()).await?;
            let (_, requested) = client.response(&cancel, Kind::TaskStatus).await?;
            ensure!(requested["state"] == "running" && requested["cancellation_pending"] == true);
            let requested_at = requested["cancellation_requested_at_ms"].clone();
            let (mut forwarded, _) = honest
                .receive(|f| f.kind == Kind::TaskCancel && f.task_id.as_ref() == Some(&id))
                .await?;
            client
                .tx
                .reply(&forwarded, Kind::TaskStatus, json!({"state":"cancelled"}))
                .await?;
            let pending = client.barrier().await?;
            ensure!(
                task(&pending, &id)?["state"] == "running"
                    && task(&pending, &id)?["cancellation_requested_at_ms"] == requested_at,
                "forged cancellation confirmation changed execution state"
            );
            if !completion_wins {
                stop_child(processes.hub.as_mut().context("Hub child")?).await?;
                processes.start_hub(None).await?;
                processes.log(" via ").await?;
                let recovered = client.barrier().await?;
                ensure!(
                    task(&recovered, &id)?["state"] == "running"
                        && task(&recovered, &id)?["cancellation_requested_at_ms"] == requested_at
                );
                let retry = Frame::draft(CLIENT, HUB, Kind::TaskCancel, &json!({}))
                    .with_conversation(processes.conversation.clone())
                    .with_task(id.clone())
                    .seal(key())?;
                client.tx.send_frame(retry.clone()).await?;
                let (_, retried) = client.response(&retry, Kind::TaskStatus).await?;
                ensure!(
                    retried["state"] == "running"
                        && retried["cancellation_pending"] == true
                        && retried["cancellation_requested_at_ms"] == requested_at
                );
                let (next, _) = honest
                    .receive(|f| f.kind == Kind::TaskCancel && f.task_id.as_ref() == Some(&id))
                    .await?;
                ensure!(
                    next.id != forwarded.id,
                    "a retry must be deliverable on the existing agent connection"
                );
                forwarded = next;
            } else {
                let completed = Frame::draft(
                    HONEST,
                    HUB,
                    Kind::TaskResult,
                    &json!({"ok":true,"output":"completion won"}),
                )
                .with_conversation(processes.conversation.clone())
                .with_task(id.clone())
                .seal(key())?;
                honest.tx.send_frame(completed).await?;
                ensure!(task(&honest.barrier().await?, &id)?["state"] == "completed");
            }
            honest
                .tx
                .reply(&forwarded, Kind::TaskStatus, json!({"state":"cancelled"}))
                .await?;
            let outcome = honest.barrier().await?;
            let expected = if completion_wins {
                "completed"
            } else {
                "cancelled"
            };
            ensure!(
                task(&outcome, &id)?["state"] == expected
                    && task(&outcome, &id)?["cancellation_requested_at_ms"].is_null()
            );
            let again = Frame::draft(CLIENT, HUB, Kind::TaskCancel, &json!({}))
                .with_conversation(processes.conversation.clone())
                .with_task(id.clone())
                .seal(key())?;
            client.tx.send_frame(again.clone()).await?;
            let (_, terminal) = client.response(&again, Kind::TaskStatus).await?;
            ensure!(terminal["state"] == expected && terminal["cancellation_pending"] == false);
            honest.barrier().await?;
            ensure!(
                !honest
                    .buffered
                    .iter()
                    .any(|(f, _)| f.kind == Kind::TaskCancel && f.task_id.as_ref() == Some(&id)),
                "already-terminal cancellation was forwarded again"
            );
        }
        processes.stop().await
    })
    .await
    .context("pending cancellation overall timeout")?
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires prebuilt gap-bus; post-commit side publication retry and durable receipt recovery"]
async fn side_publication_recovers_after_offline_commit_and_hub_restart() -> Result<()> {
    timeout(OVERALL, async {
        let mut provider = ModelFixture::start().await?;
        let mut processes = Processes::new()?;
        let (_honest, mut client) = processes.start_relay().await?;
        processes.start_hub(Some(&provider.url)).await?;
        processes.log(" via ").await?;
        client.barrier().await?;
        let start = Frame::draft(CLIENT, HUB, Kind::SideTaskStart, &json!({"instruction":"durable side publication fixture"}))
            .with_conversation(processes.conversation.clone()).seal(key())?;
        client.tx.send_frame(start.clone()).await?;
        provider.call().await?.finish("fixture side answer".into()).await?;
        let (_, started) = client.response(&start, Kind::SideTaskResult).await?;
        let side_id = started["side_task_id"].as_str().context("side id")?.to_owned();
        let stop = client.request(Kind::SideTaskStop, json!({"side_task_id":side_id})).await?;
        let held = provider.call().await?;
        processes.stop_relay().await?;
        processes.log("relay disconnected; reconnecting").await?;
        held.finish(json!({"conclusions":["publish once"],"file_changes":[],"artifacts":[],"unresolved":[]}).to_string()).await?;
        let committed = processes.wait_state(|s| s["side_tasks"][&side_id]["state"] == "completed").await?;
        let receipt = committed["side_tasks"][&side_id]["result_event"].clone();
        ensure!(receipt.is_object() && receipt["source"] == HUB, "committed publication receipt missing");
        processes.log("deferred completion delivery failed").await?;
        let (_honest, next_client) = processes.start_relay().await?;
        client = next_client;
        processes.log(" via ").await?;
        let (_, recovered) = client.response(&stop, Kind::SideTaskResult).await?;
        ensure!(recovered == receipt, "offline completion replay changed event or cached an error");
        let subscribe = Frame::draft(CLIENT, "bus", Kind::SubscribeConversation, &json!({}))
            .with_conversation(processes.conversation.clone()).seal(key())?;
        client.tx.send_frame(subscribe).await?;
        client.barrier().await?;
        let event_id = receipt["event_id"].as_str().context("receipt event id")?;
        let (published, body) = client.receive(|f| f.kind == Kind::ConversationEvent
            && f.event_id.as_ref().map(|id| id.0.as_str()) == Some(event_id)).await?;
        ensure!(published.from == HUB && body == receipt, "receipt did not reach authenticated archive");
        provider.assert_count(2)?;
        client.barrier().await?;
        stop_child(processes.hub.as_mut().context("Hub child")?).await?;
        processes.start_hub(Some(&provider.url)).await?;
        processes.log(" via ").await?;
        client.barrier().await?;
        let repeat = client.request(Kind::SideTaskStop, json!({"side_task_id":side_id})).await?;
        let (_, repeated) = client.response(&repeat, Kind::SideTaskResult).await?;
        ensure!(repeated == receipt, "Hub restart recomputed side completion");
        provider.assert_count(2)?;
        let state = processes.state()?;
        ensure!(state["conversations"][&processes.conversation.0]["events"].as_array().context("events")?
            .iter().filter(|e| e["kind"] == "side_task_result" && e["side_task_id"] == side_id).count() == 1,
            "publication retry appended another completion event");
        ensure!(state["side_tasks"][&side_id]["result_event"] == receipt);
        processes.stop().await
    }).await.context("side publication recovery overall timeout")?
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires prebuilt gap-bus; inline fatal durable-write failures and redelivery"]
async fn inline_persistence_failures_exit_without_acknowledging_original_requests() -> Result<()> {
    timeout(OVERALL, async {
        for kind in [Kind::SendMessage, Kind::TaskCancel, Kind::TaskContinue] {
            for directory in [true, false] {
                let mut processes = Processes::new()?;
                let (_honest, mut client) = processes.start_relay().await?;
                processes.start_hub(None).await?;
                processes.log(" via ").await?;
                client.barrier().await?;
                let parent = TaskId::new();
                if kind != Kind::SendMessage {
                    let assignment = event_frame(CLIENT, &processes.conversation, 1,
                        ConversationEventKind::TaskState, json!({"state":"assigned","agent":HONEST}), Some(parent.clone()))?;
                    client.tx.send_frame(assignment).await?;
                    let snapshot = client.barrier().await?;
                    ensure!(task(&snapshot, &parent)?["assigned_agent"] == HONEST);
                }
                let body = if kind == Kind::TaskContinue {
                    json!({"project":"fixture-project","prompt":"synthetic continuation","tool":"fixture"})
                } else { json!({"content":"synthetic inline persistence failure"}) };
                let mut draft = Frame::draft(CLIENT, HUB, kind, &body)
                    .with_conversation(processes.conversation.clone());
                if kind != Kind::SendMessage { draft = draft.with_task(parent); }
                let request = draft.seal(key())?;
                if directory {
                    std::fs::rename(processes.state_path(), processes.scratch.0.join("before-inline-failure.json"))?;
                    std::fs::create_dir(processes.state_path())?;
                } else {
                    let ancestor = processes.scratch.0.join("hub-state");
                    std::fs::rename(&ancestor, processes.scratch.0.join("before-inline-failure"))?;
                    gap::write_private_atomic(&ancestor, b"synthetic inline ENOTDIR fixture")?;
                }
                client.tx.send_frame(request.clone()).await?;
                let status = timeout(WAIT, processes.hub.as_mut().context("Hub child")?.wait())
                    .await.with_context(|| format!("Hub swallowed inline {kind:?} persistence failure, directory={directory}"))??;
                ensure!(!status.success(), "Hub continued after failed inline mutation");
                let mut replacement = timeout(WAIT, async {
                    loop {
                        if let Ok(peer) = Peer::connect(&processes.url, HUB).await { break peer; }
                        tokio::time::sleep(Duration::from_millis(25)).await;
                    }
                }).await.context("replacement inline Hub registration")?;
                let (pending, _) = replacement.receive(|frame| frame.id == request.id).await?;
                ensure!(serde_json::to_value(&pending)? == serde_json::to_value(&request)?,
                    "failed inline request was lost or changed");
                processes.stop().await?;
            }
        }
        Ok::<_, anyhow::Error>(())
    }).await.context("inline persistence overall timeout")?
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires prebuilt gap-bus; near-frame-limit routing metadata must not kill Hub"]
async fn unreplyable_deferred_routing_metadata_keeps_service_alive() -> Result<()> {
    timeout(OVERALL, async {
        let mut processes = Processes::new()?;
        let (_honest, mut client) = processes.start_relay().await?;
        processes.start_hub(None).await?;
        processes.log(" via ").await?;
        client.barrier().await?;
        let pid = processes.hub_alive()?;
        let base = Frame::draft(CLIENT, HUB, Kind::ArtifactRequest, &json!({}))
            .with_conversation(ConversationId(String::new()))
            .seal(key())?;
        let size = gap::MAX_FRAME_BYTES - serde_json::to_vec(&base)?.len();
        let request = Frame::draft(CLIENT, HUB, Kind::ArtifactRequest, &json!({}))
            .with_conversation(ConversationId("x".repeat(size)))
            .seal(key())?;
        ensure!(serde_json::to_vec(&request)?.len() == gap::MAX_FRAME_BYTES);
        ensure!(
            request
                .reply(HUB, Kind::ArtifactChunk, &json!({"error":"fixture"}), key())
                .is_err()
        );
        client.tx.send_frame(request).await?;
        processes
            .log("background response cannot fit authenticated routing metadata")
            .await?;
        client.barrier().await?;
        let request = client.request(Kind::ArtifactRequest, json!({})).await?;
        let (_, error) = client.response(&request, Kind::ArtifactChunk).await?;
        ensure!(
            error["error"]
                .as_str()
                .is_some_and(|s| s.contains("requires task_id or device_id"))
        );
        ensure!(
            processes.hub_alive()? == pid,
            "unreplyable metadata killed service"
        );
        processes.stop().await
    })
    .await
    .context("unreplyable routing overall timeout")?
}
