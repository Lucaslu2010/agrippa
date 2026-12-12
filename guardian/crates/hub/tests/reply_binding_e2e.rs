//! Hub reply-binding and workspace-forwarding regressions.
//! Uses real Hub/relay processes, private temporary state, and synthetic keys.
//! Build `cargo build --locked -p gap --bin gap-bus -p guardian-agent --bin guardian-agent`
//! first (or set GAP_BUS_BIN / GUARDIAN_AGENT_BIN), then run
//! `cargo test --locked -p guardian-hub --test reply_binding_e2e -- --ignored`.
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD as B64};
use gap::{ConversationId, Frame, Kind, Rx, Tx, handshake::TransportPolicy};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::VecDeque, path::PathBuf, process::Stdio, sync::OnceLock, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, Lines},
    net::{TcpListener, TcpStream},
    process::{Child, ChildStdout, Command},
    sync::{mpsc, oneshot},
    task::JoinHandle,
    time::timeout,
};

const WAIT: Duration = Duration::from_secs(15);
const OVERALL: Duration = Duration::from_secs(90);
const KEY: &str = "synthetic-h1-reply-binding-only";
const HUB: &str = "hub-reply-binding";
const VICTIM: &str = "agent-victim";
const EVIL: &str = "agent-evil";
const HONEST: &str = "H1_HONEST_VICTIM_RESULT";
const FORGED: &str = "H1_FORGED_ATTACK_RESULT";

// PBKDF2 is intentionally expensive; derive the shared synthetic account key
// once rather than adding a derivation to every frame and readiness retry.
fn key() -> &'static gap::Key {
    static KEY_BYTES: OnceLock<gap::Key> = OnceLock::new();
    KEY_BYTES.get_or_init(|| gap::derive_key(KEY))
}

struct Scratch(PathBuf);
impl Scratch {
    fn new() -> Result<Self> {
        let path = std::env::temp_dir().join(format!("guardian-h1-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path)?;
        let scratch = Self(path);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&scratch.0, std::fs::Permissions::from_mode(0o700))?;
        }
        Ok(scratch)
    }
}
impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct Peer {
    tx: Tx,
    rx: Rx,
    buffered: VecDeque<(Frame, Value)>,
}
impl Peer {
    async fn connect(url: &str, id: &str, caps: &[&str]) -> Result<Self> {
        let (tx, rx) = gap::connect_with_policy(
            url,
            id,
            key(),
            caps,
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
                return Ok(self.buffered.remove(index).expect("buffered index"));
            }
            loop {
                let (frame, body) = self.rx.next().await.context("peer connection closed")??;
                if frame.kind != Kind::DeliveryAck {
                    self.tx.acknowledge(&frame).await?;
                }
                if frame.kind == Kind::Ask && frame.to == "all" {
                    let projects = if self.tx.id() == VICTIM {
                        json!([{"name":"fixture-project","summary":"synthetic reply binding fixture"}])
                    } else {
                        json!([])
                    };
                    self.tx.reply(&frame, Kind::Answer, json!({"projects":projects})).await?;
                } else if matches(&frame) {
                    return Ok((frame, body));
                } else {
                    ensure!(self.buffered.len() < 128, "unexpected fixture traffic flood");
                    self.buffered.push_back((frame, body));
                }
            }
        })
        .await
        .with_context(|| format!("{} waiting for GAP delivery", self.tx.id()))?
    }

    async fn reply_to(&mut self, request: &Frame, kind: Kind) -> Result<Value> {
        let (_, body) = self
            .receive(|f| f.kind == kind && f.reply_to.as_deref() == Some(&request.id))
            .await?;
        Ok(body)
    }

    async fn request(&self, kind: Kind, body: Value) -> Result<Frame> {
        let frame = Frame::new(self.tx.id(), HUB, kind, &body, key())?;
        self.tx.send_frame(frame.clone()).await?;
        Ok(frame)
    }

    // Same sender, socket, relay router, and Hub receive loop as the forgery.
    // Its response proves the preceding forged frame was processed, not merely sent.
    async fn barrier(&mut self) -> Result<Value> {
        let request = self.request(Kind::ListTasks, json!({})).await?;
        let body = self.reply_to(&request, Kind::ListTasks).await?;
        ensure!(
            body["tasks"].is_array(),
            "Hub barrier did not return tasks: {body}"
        );
        Ok(body)
    }
}

struct Processes {
    hub: Option<Child>,
    // Keep the pipe open: the normal secretary prints another line per model turn.
    output: Option<Lines<BufReader<ChildStdout>>>,
    relay: Child,
    scratch: Scratch,
    url: String,
    conversation: ConversationId,
}
impl Processes {
    fn command(&self) -> Command {
        isolated_command(env!("CARGO_BIN_EXE_guardian-hub"), &self.scratch.0)
    }

    async fn start() -> Result<(Self, Peer, Peer)> {
        let scratch = Scratch::new()?;
        let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
        let address = listener.local_addr()?;
        drop(listener);
        let bus = std::env::var_os("GAP_BUS_BIN")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(env!("CARGO_BIN_EXE_guardian-hub"))
                    .parent()
                    .expect("Hub binary parent")
                    .join("gap-bus")
            });
        let relay = isolated_command(&bus, &scratch.0)
            .arg(address.to_string())
            .env("GUARDIAN_BUS_STATE", scratch.0.join("relay.sqlite3"))
            .env(
                "GUARDIAN_BUS_LEGACY_STATE",
                scratch.0.join("no-legacy.json"),
            )
            .env(
                "GUARDIAN_BUS_AUTH_KEY",
                gap::encode_key(&gap::derive_relay_auth_key(key())),
            )
            .stdout(Stdio::null())
            .spawn()
            .with_context(|| {
                format!(
                    "start relay {}; build gap-bus or set GAP_BUS_BIN",
                    bus.display()
                )
            })?;
        let mut processes = Self {
            hub: None,
            output: None,
            relay,
            scratch,
            url: format!("ws://{address}"),
            conversation: ConversationId(format!("h1-{}", uuid::Uuid::new_v4())),
        };
        let victim = timeout(WAIT, async {
            loop {
                if let Some(status) = processes.relay.try_wait()? {
                    anyhow::bail!("relay exited before ready: {status}");
                }
                if let Ok(peer) = Peer::connect(&processes.url, VICTIM, &["agent"]).await {
                    break Ok::<_, anyhow::Error>(peer);
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .context("relay readiness")??;
        // Both authenticated peers predate Hub discovery; no real agent is needed.
        let evil = timeout(
            WAIT,
            Peer::connect(&processes.url, EVIL, &["agent", "client"]),
        )
        .await
        .context("attacker connection")??;
        Ok((processes, victim, evil))
    }

    async fn start_hub(&mut self, provider: Option<&str>) -> Result<()> {
        let config = match provider {
            Some(url) => format!(
                "[[providers]]\nid = \"fixture\"\nbase_url = \"{url}/v1\"\nallow_insecure_loopback = true\nmodels = [\"fixture-model\"]\napi_key_env = \"H1_FIXTURE_API_KEY\"\n"
            ),
            None => "providers = []\n".into(),
        };
        std::fs::write(self.scratch.0.join("hub.toml"), config)?;
        let mut command = self.command();
        command
            .env(
                "GUARDIAN_SETTINGS_PROFILE",
                self.scratch.0.join("profile.json"),
            )
            .env("GUARDIAN_MODEL_STATE", self.scratch.0.join("models.json"))
            .env("GUARDIAN_HUB_STATE", self.scratch.0.join("state.json"))
            .env("GUARDIAN_HUB_CONFIG", self.scratch.0.join("hub.toml"))
            .env("GUARDIAN_DEVICE_ID", HUB)
            .env("GUARDIAN_CONVERSATION_ID", &self.conversation.0)
            .env("GUARDIAN_KEY", KEY)
            .env("GUARDIAN_BUS", &self.url)
            .env("GUARDIAN_ALLOW_INSECURE_LOOPBACK", "true")
            .env("H1_FIXTURE_API_KEY", "synthetic-h1-provider-key");
        if provider.is_some() {
            command.arg("Run the synthetic reply-binding fixture once.");
        } else {
            command.env("GUARDIAN_HUB_SERVICE", "1");
        }
        let mut child = command.spawn().context("start real Hub")?;
        self.output = Some(BufReader::new(child.stdout.take().context("Hub stdout")?).lines());
        self.hub = Some(child);
        timeout(WAIT, async {
            loop {
                let line = self
                    .output
                    .as_mut()
                    .expect("Hub output")
                    .next_line()
                    .await?
                    .context("Hub exited before ready")?;
                if line.contains(" via ") {
                    return Ok::<_, anyhow::Error>(());
                }
            }
        })
        .await
        .context("Hub readiness")??;
        Ok(())
    }

    fn state(&self) -> Result<Value> {
        Ok(serde_json::from_slice(&std::fs::read(
            self.scratch.0.join("state.json"),
        )?)?)
    }

    async fn stop(&mut self) -> Result<()> {
        if let Some(child) = self.hub.as_mut() {
            stop_child(child).await?;
        }
        stop_child(&mut self.relay).await
    }
}

fn isolated_command(program: impl AsRef<std::ffi::OsStr>, root: &std::path::Path) -> Command {
    let mut command = Command::new(program);
    // Never inherit a real account's configuration, credentials, or proxy route.
    for (name, _) in std::env::vars_os() {
        let text = name.to_string_lossy();
        if text.starts_with("GUARDIAN_")
            || matches!(
                text.to_ascii_lowercase().as_str(),
                "http_proxy" | "https_proxy" | "all_proxy" | "no_proxy"
            )
        {
            command.env_remove(name);
        }
    }
    command
        .env("HOME", root)
        .env("NO_PROXY", "*")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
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

// Minimal, bounded HTTP/1.1 fixture; no HTTP server or additional dependency.
async fn read_model_request(stream: &mut TcpStream) -> Result<Value> {
    let mut reader = BufReader::new(stream);
    let mut header = Vec::new();
    loop {
        ensure!(header.len() < 16 * 1024, "oversized model HTTP header");
        header.push(reader.read_u8().await?);
        if header.ends_with(b"\r\n\r\n") {
            break;
        }
    }
    let header = std::str::from_utf8(&header)?;
    ensure!(
        header.starts_with("POST /v1/chat/completions HTTP/1.1\r\n"),
        "unexpected model endpoint"
    );
    let length: usize = header
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
        .context("model request needs Content-Length")?
        .1
        .trim()
        .parse()?;
    ensure!(length <= 256 * 1024, "oversized model request");
    ensure!(
        header.lines().any(
            |line| line.eq_ignore_ascii_case("authorization: Bearer synthetic-h1-provider-key")
        ),
        "synthetic provider credential not used"
    );
    let mut body = vec![0; length];
    reader.read_exact(&mut body).await?;
    let body: Value = serde_json::from_slice(&body)?;
    ensure!(
        body["model"] == "fixture-model" && body["messages"][1]["role"] == "user",
        "unexpected model request shape"
    );
    Ok(body)
}

struct ModelFixture {
    url: String,
    inputs: mpsc::Receiver<Value>,
    finish: Option<oneshot::Sender<()>>,
    worker: JoinHandle<Result<()>>,
}
impl ModelFixture {
    async fn start() -> Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let (send, inputs) = mpsc::channel(2);
        let (finish, release) = oneshot::channel();
        let worker = tokio::spawn(async move {
            timeout(OVERALL, async {
                let mut release = Some(release);
                for turn in 0..2 {
                    let (mut stream, _) = listener.accept().await?;
                    let input = timeout(WAIT, read_model_request(&mut stream)).await??;
                    send.send(input).await.context("model input receiver closed")?;
                    let decision = if turn == 0 {
                        json!({"action":"delegate","agent":VICTIM,"project":"fixture-project","prompt":"Return the synthetic honest marker.","say":""})
                    } else {
                        // Keep a vulnerable Hub alive long enough to answer the barrier.
                        release.take().expect("second turn gate").await?;
                        json!({"action":"done","say":""})
                    };
                    let body = serde_json::to_vec(&json!({"choices":[{"message":{"content":decision.to_string()}}]}))?;
                    stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).as_bytes()).await?;
                    stream.write_all(&body).await?;
                    stream.shutdown().await?;
                }
                Ok::<_, anyhow::Error>(())
            }).await.context("model fixture overall timeout")?
        });
        Ok(Self {
            url,
            inputs,
            finish: Some(finish),
            worker,
        })
    }

    async fn input(&mut self) -> Result<Value> {
        timeout(WAIT, self.inputs.recv())
            .await
            .context("model input timeout")?
            .context("HTTP fixture stopped before model input")
    }
}
impl Drop for ModelFixture {
    fn drop(&mut self) {
        self.worker.abort();
    }
}

fn assert_clean(value: &Value) -> Result<()> {
    ensure!(
        !value.to_string().contains(FORGED),
        "forged marker reached Hub state/context: {value}"
    );
    Ok(())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires prebuilt gap-bus; real isolated Hub, relay, and fake provider"]
async fn archived_request_id_does_not_authorize_another_agents_task_result() -> Result<()> {
    timeout(OVERALL, async {
        let mut provider = ModelFixture::start().await?;
        let (mut processes, mut victim, mut evil) = Processes::start().await?;
        processes.start_hub(Some(&provider.url)).await?;
        let (request, _) = victim
            .receive(|f| f.kind == Kind::TaskSend && f.to == VICTIM)
            .await?;
        ensure!(
            request.from == HUB
                && request.conversation_id.as_ref() == Some(&processes.conversation),
            "unexpected task routing"
        );
        let task = request.task_id.clone().context("delegation task id")?;
        let initial = provider.input().await?;
        ensure!(
            initial["messages"][1]["content"]
                .as_str()
                .context("initial context")?
                .contains(VICTIM),
            "victim missing from discovery"
        );

        // Subscribe AFTER assignment: the attacker learns the request from the
        // committed full archive, not a victim-to-attacker test-only id leak.
        let subscribe = Frame::draft(EVIL, "bus", Kind::SubscribeConversation, &json!({}))
            .with_conversation(processes.conversation.clone())
            .with_relay_cursor(0)
            .seal(key())?;
        evil.tx.send_frame(subscribe).await?;
        let (archived, _) = evil
            .receive(|f| f.kind == Kind::TaskSend && f.to == VICTIM)
            .await?;
        ensure!(
            archived.id == request.id && archived.task_id == request.task_id,
            "archive did not expose victim request"
        );
        // The sender remains EVIL, correctly authenticated by the real relay.
        evil.tx
            .reply(
                &archived,
                Kind::TaskResult,
                json!({"ok":true,"output":FORGED}),
            )
            .await?;
        let barrier = evil.barrier().await?;
        assert_clean(&barrier)?;
        let assigned = barrier["tasks"]
            .as_array()
            .context("barrier tasks")?
            .iter()
            .find(|t| t["task_id"] == task.0)
            .context("assigned task disappeared")?;
        ensure!(
            assigned["assigned_agent"] == VICTIM
                && assigned["state"] == "assigned"
                && assigned["result"].is_null(),
            "forgery mutated task before honest reply: {assigned}"
        );
        assert_clean(&processes.state()?)?;

        victim
            .tx
            .reply(
                &request,
                Kind::TaskResult,
                json!({"ok":true,"output":HONEST}),
            )
            .await?;
        let second = provider.input().await?;
        assert_clean(&second)?;
        let context = second["messages"][1]["content"]
            .as_str()
            .context("second model context")?;
        ensure!(
            context.contains(&format!("Result: {HONEST}")),
            "honest result did not reach second model turn: {context}"
        );
        // Replaying a continuation must return the same child, not dispatch a
        // second task. The child response also exercises header/body identity.
        let continuation = Frame::draft(
            EVIL,
            HUB,
            Kind::TaskContinue,
            &json!({"prompt":"Continue the synthetic fixture."}),
        )
        .with_conversation(processes.conversation.clone())
        .with_task(task.clone())
        .seal(key())?;
        evil.tx.send_frame(continuation.clone()).await?;
        let (child_request, _) = victim
            .receive(|f| f.kind == Kind::TaskSend && f.from == HUB)
            .await?;
        let first_child = evil
            .reply_to(&continuation, Kind::TaskStatus)
            .await
            .context("first continuation status")?;
        let child_id = child_request
            .task_id
            .clone()
            .context("continuation child task")?;
        ensure!(
            first_child["task_id"] == child_id.0 && child_id != task,
            "invalid continuation identity"
        );
        let snapshot = evil.barrier().await?;
        ensure!(
            snapshot["tasks"]
                .as_array()
                .context("continuation tasks")?
                .len()
                == 2,
            "continuation replay created extra tasks"
        );
        victim
            .tx
            .reply(
                &child_request,
                Kind::TaskResult,
                json!({"ok":true,"output":"H1_HONEST_CONTINUATION_RESULT"}),
            )
            .await?;
        // A status request on the victim socket is an ordering barrier after its result.
        let victim_barrier = victim.barrier().await?;
        ensure!(
            victim_barrier["tasks"]
                .as_array()
                .context("child result tasks")?
                .iter()
                .any(|entry| entry["task_id"] == child_id.0
                    && entry["result"]["output"] == "H1_HONEST_CONTINUATION_RESULT"),
            "detached continuation result was not persisted"
        );

        provider
            .finish
            .take()
            .context("provider finish gate")?
            .send(())
            .map_err(|_| anyhow::anyhow!("provider stopped before done"))?;
        timeout(WAIT, &mut provider.worker)
            .await
            .context("provider completion")???;
        let status = timeout(WAIT, processes.hub.as_mut().context("Hub process")?.wait())
            .await
            .context("Hub completion")??;
        ensure!(status.success(), "Hub exited unsuccessfully: {status}");

        let state = processes.state()?;
        assert_clean(&state)?;
        let result = &state["tasks"][&task.0];
        ensure!(
            result["assigned_agent"] == VICTIM
                && result["state"] == "completed"
                && result["result"]["output"] == HONEST,
            "honest task projection missing: {result}"
        );
        let events = state["conversations"][&processes.conversation.0]["events"]
            .as_array()
            .context("persisted conversation events")?;
        ensure!(
            events.iter().any(|e| e["task_id"] == task.0
                && e["kind"] == "task_result"
                && e["content"]["output"] == HONEST),
            "honest result missing from persisted events"
        );
        // A new Hub connection clears the relay's per-connection delivery dedup.
        // Re-send the identical authenticated request after reopening durable state.
        processes.start_hub(None).await?;
        evil.tx.send_frame(continuation.clone()).await?;
        let repeated_child = evil
            .reply_to(&continuation, Kind::TaskStatus)
            .await
            .context("replayed continuation status after restart")?;
        ensure!(
            repeated_child["task_id"] == child_id.0 && repeated_child["duplicate"] == true,
            "continuation replay created a different task: {repeated_child}"
        );
        let snapshot = evil.barrier().await?;
        ensure!(
            snapshot["tasks"]
                .as_array()
                .context("reopened tasks")?
                .len()
                == 2,
            "continuation replay created extra tasks after restart"
        );
        processes.stop().await
    })
    .await
    .context("task reply-binding overall timeout")?
}

fn workspace_chunk(marker: &str) -> Value {
    let hash = format!("{:x}", Sha256::digest(marker.as_bytes()));
    json!({"workspace_id":"fixture-workspace","path":"result.txt","offset":0,
        "total_size":marker.len(),"data_base64":B64.encode(marker),
        "content_sha256":hash,"chunk_sha256":hash})
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires prebuilt gap-bus; real isolated Hub forwarding service"]
async fn service_forwarding_rejects_other_peers_artifact_and_workspace_chunks() -> Result<()> {
    timeout(OVERALL, async {
        let (mut processes, mut victim, mut evil) = Processes::start().await?;
        processes.start_hub(None).await?;
        let outer = evil.request(Kind::ArtifactRequest, json!({"device_id":VICTIM,"artifact_id":"fixture-artifact"})).await?;
        let (forwarded, _) = victim.receive(|f| f.kind == Kind::ArtifactRequest && f.from == HUB).await?;
        // Service requests have no conversation archive. The fixture shares the
        // observed header here to test reply binding independently of discovery.
        let artifact = |marker: &str| json!({"artifact":{"artifact_id":"fixture-artifact","name":marker,
            "media_type":"text/plain","size":marker.len(),"sha256":format!("{:x}", Sha256::digest(marker.as_bytes()))},
            "offset":0,"data_base64":B64.encode(marker),"chunk_sha256":format!("{:x}", Sha256::digest(marker.as_bytes()))});
        evil.tx.reply(&forwarded, Kind::ArtifactChunk, artifact(FORGED)).await?;
        evil.barrier().await?;
        let honest_artifact = artifact(HONEST);
        victim.tx.reply(&forwarded, Kind::ArtifactChunk, honest_artifact.clone()).await?;
        let returned = evil.reply_to(&outer, Kind::ArtifactChunk).await?;
        assert_clean(&returned)?;
        ensure!(returned == honest_artifact, "forwarded artifact did not come from victim: {returned}");

        let outer = evil.request(Kind::SyncWorkspace, json!({"source_device":VICTIM,"target_device":EVIL,
            "project":"fixture-project","workspace_id":"fixture-workspace"})).await?;
        let (manifest, _) = victim.receive(|f| f.kind == Kind::WorkspaceManifest && f.from == HUB).await?;
        let honest_chunk = workspace_chunk(HONEST);
        victim.tx.reply(&manifest, Kind::WorkspaceManifest, json!({"workspace_id":"fixture-workspace",
            "files":[{"path":"result.txt","size":HONEST.len(),"sha256":honest_chunk["content_sha256"]}]})).await?;
        let (forwarded, _) = victim.receive(|f| f.kind == Kind::WorkspaceRequest && f.from == HUB).await?;
        evil.tx.reply(&forwarded, Kind::WorkspaceChunk, workspace_chunk(FORGED)).await?;
        evil.barrier().await?;
        victim.tx.reply(&forwarded, Kind::WorkspaceChunk, honest_chunk.clone()).await?;
        let (apply, payload) = evil.receive(|f| f.kind == Kind::WorkspaceApplied && f.from == HUB).await?;
        assert_clean(&payload)?;
        ensure!(payload["chunk"] == honest_chunk, "forged workspace bytes were forwarded to destination: {payload}");
        ensure!(B64.decode(payload["chunk"]["data_base64"].as_str().context("workspace data")?)? == HONEST.as_bytes(), "workspace destination got non-victim content");
        evil.tx.reply(&apply, Kind::WorkspaceApplied, json!({"committed":true,
            "workspace_id":"fixture-workspace","path":"result.txt","total_size":HONEST.len(),
            "content_sha256":honest_chunk["content_sha256"]})).await?;
        let returned = evil.reply_to(&outer, Kind::SyncWorkspace).await?;
        ensure!(returned["files"] == 1 && returned["bytes"] == HONEST.len() && returned.get("error").is_none(), "workspace sync failed: {returned}");
        evil.barrier().await?;
        assert_clean(&processes.state()?)?;
        processes.stop().await
    }).await.context("service reply-binding overall timeout")?
}

// Empty-file forwarding uses the same authenticated process harness. The source
// is a deterministic peer fixture; the destination is the real Unix agent.
#[cfg(unix)]
const WORKSPACE_TARGET: &str = "agent-empty-workspace-target";

#[cfg(unix)]
async fn start_workspace_target(processes: &Processes) -> Result<Child> {
    let home = processes.scratch.0.join("target-home");
    let destination = processes.scratch.0.join("destination");
    gap::ensure_private_dir(&home)?;
    gap::ensure_private_dir(&destination)?;
    let agent = std::env::var_os("GUARDIAN_AGENT_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            PathBuf::from(env!("CARGO_BIN_EXE_guardian-hub"))
                .parent()
                .expect("Hub binary parent")
                .join("guardian-agent")
        });
    let mut child = isolated_command(&agent, &processes.scratch.0)
        .env_clear()
        .current_dir(&home)
        .env("HOME", &home)
        // No CLI, terminal enumeration, real project indexing or model calls.
        .env("PATH", &home)
        .env("GUARDIAN_ID", WORKSPACE_TARGET)
        .env("GUARDIAN_KEY", KEY)
        .env("GUARDIAN_BUS", &processes.url)
        .env("GUARDIAN_ALLOW_INSECURE_LOOPBACK", "true")
        .env("GUARDIAN_WORKSPACE_ROOT", &destination)
        .env("GUARDIAN_AGENT_STATE", home.join("tasks.json"))
        .spawn()
        .with_context(|| format!("start {}; build guardian-agent first", agent.display()))?;
    let mut output = BufReader::new(child.stdout.take().context("agent stdout")?).lines();
    timeout(WAIT, async {
        while let Some(line) = output.next_line().await? {
            if line.contains("connected to ") {
                return Ok::<_, anyhow::Error>(());
            }
        }
        anyhow::bail!("workspace target exited before ready")
    })
    .await
    .context("workspace target readiness")??;
    Ok(child)
}

async fn begin_workspace_sync(
    source: &mut Peer,
    client: &Peer,
    target: &str,
    files: Value,
    base_hashes: Value,
) -> Result<Frame> {
    let outer = client
        .request(
            Kind::SyncWorkspace,
            json!({"source_device":VICTIM,"target_device":target,
                "project":"fixture-project","workspace_id":"fixture-workspace",
                "base_hashes":base_hashes}),
        )
        .await?;
    let (manifest, _) = source
        .receive(|f| f.kind == Kind::WorkspaceManifest && f.from == HUB)
        .await?;
    source
        .tx
        .reply(
            &manifest,
            Kind::WorkspaceManifest,
            json!({"workspace_id":"fixture-workspace","files":files}),
        )
        .await?;
    Ok(outer)
}

#[cfg(unix)]
async fn sync_workspace_fixture(
    source: &mut Peer,
    client: &mut Peer,
    files: &[(&str, &[u8])],
    base_hashes: Value,
) -> Result<(Value, usize)> {
    let manifest = files
        .iter()
        .map(|(path, bytes)| {
            json!({"path":path,"size":bytes.len(),"sha256":format!("{:x}", Sha256::digest(bytes))})
        })
        .collect::<Vec<_>>();
    let outer = begin_workspace_sync(
        source,
        client,
        WORKSPACE_TARGET,
        json!(manifest),
        base_hashes,
    )
    .await?;
    let mut requests = 0;
    for (path, bytes) in files {
        // Include exactly one offset-zero request when the fixture is empty.
        for offset in (0..bytes.len().max(1)).step_by(1024 * 1024) {
            let (request, body) = source
                .receive(|f| f.kind == Kind::WorkspaceRequest && f.from == HUB)
                .await?;
            ensure!(
                body["path"] == *path && body["offset"] == offset,
                "unexpected workspace request: {body}"
            );
            let data = &bytes[offset..bytes.len().min(offset + 1024 * 1024)];
            source
                .tx
                .reply(
                    &request,
                    Kind::WorkspaceChunk,
                    json!({"workspace_id":"fixture-workspace","path":path,
                        "offset":offset,"total_size":bytes.len(),"data_base64":B64.encode(data),
                        "content_sha256":format!("{:x}", Sha256::digest(bytes)),
                        "chunk_sha256":format!("{:x}", Sha256::digest(data))}),
                )
                .await?;
            requests += 1;
        }
    }
    Ok((
        client.reply_to(&outer, Kind::SyncWorkspace).await?,
        requests,
    ))
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires prebuilt gap-bus and guardian-agent; isolated real Hub/relay/target"]
async fn empty_workspace_files_create_truncate_and_preserve_conflicts() -> Result<()> {
    timeout(OVERALL, async {
        let (mut processes, mut source, mut client) = Processes::start().await?;
        let mut target = start_workspace_target(&processes).await?;
        processes.start_hub(None).await?;
        let destination = processes.scratch.0.join("destination");
        let large = vec![b'x'; 1024 * 1024 + 17];
        let (result, requests) = sync_workspace_fixture(
            &mut source,
            &mut client,
            &[("nested/empty.txt", b""), ("large.bin", &large)],
            json!({}),
        )
        .await?;
        ensure!(requests == 3, "expected one empty plus two nonempty chunks");
        ensure!(
            result["files"] == 2
                && result["bytes"] == large.len()
                && result["deleted"] == 0
                && result.get("error").is_none(),
            "mixed sync counters: {result}"
        );
        ensure!(std::fs::read(destination.join("nested/empty.txt"))?.is_empty());
        ensure!(std::fs::read(destination.join("large.bin"))? == large);
        let empty = [("nested/empty.txt", b"".as_slice())];
        // Already-empty files remain idempotent without a base.
        let (result, requests) =
            sync_workspace_fixture(&mut source, &mut client, &empty, json!({})).await?;
        ensure!(requests == 1 && result["files"] == 1 && result["bytes"] == 0);
        std::fs::write(destination.join("nested/empty.txt"), b"local edit")?;
        for bases in [json!({}), json!({"nested/empty.txt":"wrong"})] {
            let (result, requests) =
                sync_workspace_fixture(&mut source, &mut client, &empty, bases).await?;
            ensure!(requests == 1);
            ensure!(
                result["error"]
                    .as_str()
                    .is_some_and(|e| e.contains("workspace conflict"))
                    && result.get("files").is_none()
                    && result.get("bytes").is_none(),
                "conflict must not report successful counters: {result}"
            );
            ensure!(std::fs::read(destination.join("nested/empty.txt"))? == b"local edit");
        }
        let base = format!("{:x}", Sha256::digest(b"local edit"));
        let (result, requests) = sync_workspace_fixture(
            &mut source,
            &mut client,
            &empty,
            json!({"nested/empty.txt":base}),
        )
        .await?;
        ensure!(
            requests == 1
                && result["files"] == 1
                && result["bytes"] == 0
                && result.get("error").is_none(),
            "intended truncation failed: {result}"
        );
        ensure!(std::fs::read(destination.join("nested/empty.txt"))?.is_empty());
        stop_child(&mut target).await?;
        processes.stop().await
    })
    .await
    .context("empty workspace filesystem overall timeout")?
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "requires prebuilt gap-bus; isolated Hub rejects malformed empty chunks"]
async fn empty_workspace_chunks_are_validated_before_forwarding() -> Result<()> {
    timeout(OVERALL, async {
        let (mut processes, mut source, mut client) = Processes::start().await?;
        processes.start_hub(None).await?;
        let empty = workspace_chunk("");
        let mut cases = Vec::new();
        for (field, value) in [
            ("offset", json!(1)),
            ("total_size", json!(1)),
            ("data_base64", json!(B64.encode(b"x"))),
            ("content_sha256", json!("wrong")),
            ("chunk_sha256", json!("wrong")),
            ("path", json!("other.txt")),
            ("workspace_id", json!("other-workspace")),
        ] {
            let mut chunk = empty.clone();
            chunk[field] = value;
            cases.push((0, empty["content_sha256"].clone(), chunk));
        }
        // Reject a stale/invalid manifest and retain the nonempty progress guard.
        cases.push((0, json!("wrong-manifest-hash"), empty.clone()));
        cases.push((1, empty["content_sha256"].clone(), empty.clone()));
        for (size, hash, chunk) in cases {
            let outer = begin_workspace_sync(
                &mut source,
                &client,
                EVIL,
                json!([{"path":"result.txt","size":size,"sha256":hash}]),
                json!({}),
            )
            .await?;
            let (request, _) = source
                .receive(|f| f.kind == Kind::WorkspaceRequest && f.from == HUB)
                .await?;
            source
                .tx
                .reply(&request, Kind::WorkspaceChunk, chunk.clone())
                .await?;
            let result = client.reply_to(&outer, Kind::SyncWorkspace).await?;
            ensure!(
                result["error"]
                    .as_str()
                    .is_some_and(|e| e.contains("workspace chunk"))
                    && result.get("files").is_none()
                    && result.get("bytes").is_none(),
                "invalid chunk reported success: {chunk} -> {result}"
            );
            client.barrier().await?;
            ensure!(
                !client
                    .buffered
                    .iter()
                    .any(|(f, _)| f.kind == Kind::WorkspaceApplied),
                "invalid empty chunk reached target"
            );
        }
        processes.stop().await
    })
    .await
    .context("empty workspace validation overall timeout")?
}
