//! Guardian side client — task receive/send only, no user control surface.
//!
//! Runs headless on Linux/Windows/macOS. Indexes local Claude and Codex
//! projects, answers queries about them, and executes prompts against them by
//! spawning the CLI in the project directory.
//!
//! Env:
//!   GUARDIAN_BUS  ws://host:9500        (default ws://127.0.0.1:9500)
//!   GUARDIAN_KEY  shared passphrase     (required)
//!   GUARDIAN_ID   agent id              (default: hostname)

mod identity;
mod index;
mod task_store;
mod terminal;
mod workspace;

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use gap::{Kind, TaskId, TaskState, WorkspaceId};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, RwLock, Semaphore, watch};

/// A runaway agent run shouldn't wedge the slot forever.
const TASK_TIMEOUT: Duration = Duration::from_secs(600);
const REINDEX_EVERY: Duration = Duration::from_secs(60);
/// Summaries are generated a couple per cycle, not all at once — each one is a
/// billed model call, and they are cached permanently once written.
const SUMMARIES_PER_CYCLE: usize = 2;
const SUMMARY_TIMEOUT: Duration = Duration::from_secs(120);
/// How many times to resume a broken turn with "continue".
///
/// Unstable APIs drop turns partway; resuming keeps the work already done
/// instead of restarting and possibly repeating side effects.
const MAX_CONTINUES: u32 = 3;
const MAX_ACTIVE_TASKS: usize = 8;

#[tokio::main]
async fn main() -> Result<()> {
    let id = match std::env::var("GUARDIAN_ID") {
        Ok(id) => id,
        Err(std::env::VarError::NotPresent) => identity::persistent_agent_id()?,
        Err(e) => return Err(e.into()),
    };
    let key = gap::derive_key(
        &std::env::var("GUARDIAN_KEY").context("GUARDIAN_KEY (shared passphrase) must be set")?,
    );
    let servers = gap::servers_from_env();

    let projects = Arc::new(RwLock::new(index::index(&id)));
    println!("[{id}] indexed {} projects", projects.read().await.len());
    let state_path = std::env::var("GUARDIAN_AGENT_STATE")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| {
            std::path::PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
                .join(".guardian/agent-tasks.json")
        });
    let mut task_store = task_store::TaskStore::open(state_path)?;
    let reconciled = task_store.reconcile_after_restart()?;
    if reconciled > 0 {
        eprintln!("[{id}] reconciled {reconciled} interrupted task(s)");
    }
    let task_store = Arc::new(Mutex::new(task_store));
    let admission = Arc::new(Semaphore::new(MAX_ACTIVE_TASKS));
    let cancellations: Arc<Mutex<std::collections::HashMap<String, watch::Sender<bool>>>> =
        Default::default();

    // Indexing runs independently of the socket, so a server outage never
    // interrupts it and reconnecting never restarts it.
    let (events, mut event_rx) = tokio::sync::mpsc::unbounded_channel();
    tokio::spawn({
        let (projects, id) = (projects.clone(), id.clone());
        async move {
            loop {
                tokio::time::sleep(REINDEX_EVERY).await;

                for path in index::needs_summary(&projects.read().await.clone())
                    .into_iter()
                    .take(SUMMARIES_PER_CYCLE)
                {
                    match summarize(&path).await {
                        Ok(s) => {
                            println!("[{id}] summarized {path}: {s}");
                            index::Summaries::put(&path, &s);
                        }
                        // Left uncached so it retries next cycle instead of
                        // blocking the queue behind one bad project.
                        Err(e) => eprintln!("[{id}] summarize {path}: {e}"),
                    }
                }

                let device = id.clone();
                let fresh = tokio::task::spawn_blocking(move || index::index(&device))
                    .await
                    .unwrap_or_default();
                if fresh.len() != projects.read().await.len() {
                    let _ = events.send(json!({"event": "index_changed", "count": fresh.len()}));
                }
                *projects.write().await = fresh;
            }
        }
    });

    // Reconnect forever: if a server dies, the next-fastest one takes over.
    let mut backoff = 1;
    loop {
        match gap::connect_best(&servers, &id, &key, &["exec", "index"]).await {
            Ok((tx, rx, server)) => {
                println!("[{id}] connected to {server}");
                backoff = 1;
                serve(
                    &id,
                    tx,
                    rx,
                    &projects,
                    &task_store,
                    &cancellations,
                    &admission,
                    &mut event_rx,
                )
                .await;
                eprintln!("[{id}] lost {server}, reselecting");
            }
            Err(e) => {
                eprintln!("[{id}] no server ({e}); retry in {backoff}s");
                tokio::time::sleep(Duration::from_secs(backoff)).await;
                backoff = (backoff * 2).min(30);
            }
        }
    }
}

/// Serve one connection until it drops. Runtime task admission outlives any
/// individual connection, just like the durable store and cancellations map.
#[allow(clippy::too_many_arguments)]
async fn serve(
    id: &str,
    tx: gap::Tx,
    mut rx: gap::Rx,
    projects: &Arc<RwLock<Vec<index::Project>>>,
    tasks: &Arc<Mutex<task_store::TaskStore>>,
    cancellations: &Arc<Mutex<std::collections::HashMap<String, watch::Sender<bool>>>>,
    admission: &Arc<Semaphore>,
    events: &mut tokio::sync::mpsc::UnboundedReceiver<serde_json::Value>,
) {
    loop {
        tokio::select! {
            // Outbound: index changes noticed while we were connected.
            Some(evt) = events.recv() => {
                let _ = tx.send("all", Kind::Event, evt).await;
            }
            incoming = rx.next() => {
                let Some(msg) = incoming else { return };
                let (frame, body) = match msg {
                    Ok(v) => v,
                    // Unopenable frame: wrong key or tampered peer. Log, continue.
                    Err(e) => {
                        eprintln!("[{id}] drop frame: {e}");
                        continue;
                    }
                };
                let received = frame.clone();

                match frame.kind {
                    Kind::Ask => {
                        let list = projects.read().await.clone();
                        let terminals = terminal::sessions().await;
                        let _ = tx
                            .reply(&frame, Kind::Answer, json!({"projects": list, "terminals": terminals}))
                            .await;
                    }
                    Kind::TaskSend => {
                        let (Some(task_id), Some(conversation_id)) = (frame.task_id.clone(),frame.conversation_id.clone()) else {
                            let _ = tx.reply(&frame,Kind::TaskStatus,json!({"error":"TaskSend requires authenticated task_id and conversation_id"})).await;
                            let _ = tx.acknowledge(&received).await;
                            continue;
                        };
                        let existing = tasks.lock().await.check_request(&task_id,&conversation_id,&frame.id,&frame.from,&body);
                        let existing = match existing {
                            Ok(existing) => existing,
                            Err(error) => {
                                let _ = tx.reply(&frame,Kind::TaskStatus,json!({"task_id":task_id,"error":error.to_string(),"conflict":true})).await;
                                let _ = tx.acknowledge(&received).await;
                                continue;
                            }
                        };
                        if let Some(existing) = existing {
                            let payload = json!({
                                "task_id": task_id,
                                "state": existing.state,
                                "result": existing.result,
                                "error": existing.error,
                                "artifacts": existing.artifacts,
                                "attempts": existing.attempts,
                                "duplicate": true
                            });
                            let kind = if existing.state.is_terminal() {
                                Kind::TaskResult
                            } else {
                                Kind::TaskStatus
                            };
                            let _ = tx.reply(&frame, kind, payload).await;
                            // It was already durably handled; acknowledge the
                            // replay so the relay can retire this delivery.
                            if let Err(e) = tx.acknowledge(&received).await {
                                eprintln!("[{id}] acknowledge duplicate {}: {e}", received.id);
                            }
                            continue;
                        }

                        let permit = match admission.clone().try_acquire_owned() {
                            Ok(permit) => permit,
                            Err(_) => {
                                let _ = tx.reply(&frame,Kind::TaskStatus,json!({"task_id":task_id,"error":"agent task capacity exhausted; durable request was not accepted","retryable":true})).await;
                                // Do not ACK unaccepted work. It remains retained
                                // for explicit retry/reconnect rather than loss.
                                continue;
                            }
                        };
                        let durable = task_store::DurableTask::new(
                            task_id.clone(),
                            conversation_id,
                            frame.id.clone(),
                            frame.from.clone(),
                            body.clone(),
                        );
                        if let Err(e) = tasks.lock().await.insert(durable) {
                            eprintln!("[{id}] persist task {task_id}: {e}");
                            continue;
                        }
                        if let Err(e) = tasks.lock().await.transition(&task_id, TaskState::Assigned) {
                            eprintln!("[{id}] assign task {task_id}: {e}");
                            continue;
                        }

                        let (tx, projects, tasks, cancellations) =
                            (tx.clone(), projects.clone(), tasks.clone(), cancellations.clone());
                        let (cancel_tx, mut cancel_rx) = watch::channel(false);
                        cancellations.lock().await.insert(task_id.0.clone(), cancel_tx);
                        // Spawn so a long run doesn't block the receive loop.
                        tokio::spawn(async move {
                            // Owned by the actual execution task, including its
                            // cancellation/result cleanup, not the socket waiter.
                            let _permit = permit;
                            let prepared = {
                                let mut store = tasks.lock().await;
                                (|| -> Result<String> {
                                    store.transition(&task_id,TaskState::Accepted)?;
                                    store.transition(&task_id,TaskState::Running)?;
                                    store.progress(&task_id,"execution started".into())?;
                                    store.begin_attempt(&task_id)
                                })()
                            };
                            let attempt_id = match prepared {
                                Ok(id) => id,
                                Err(error) => {
                                    eprintln!("persist execution admission {task_id}: {error}");
                                    cancellations.lock().await.remove(&task_id.0);
                                    return;
                                }
                            };
                            let _ = tx.reply(&frame,Kind::TaskAccept,json!({"task_id":task_id,"state":TaskState::Accepted})).await;
                            let _ = tx
                                .reply(
                                    &frame,
                                    Kind::TaskProgress,
                                    json!({"task_id": task_id, "state": TaskState::Running, "progress": "execution started"}),
                                )
                                .await;
                            let mut payload = match tokio::select! {
                                _ = cancel_rx.changed() => Err(anyhow::anyhow!("task cancelled")),
                                result = run_task(&body, &projects) => result,
                            } {
                                Ok(mut v) => {
                                    if let Some(paths) = body.get("artifact_paths").and_then(|value| value.as_array()) {
                                        let paths = paths.iter().filter_map(|value| value.as_str().map(str::to_string)).collect::<Vec<_>>();
                                        if !paths.is_empty() {
                                            let project_root = if let Some(project) = body.get("project").and_then(|value| value.as_str()) {
                                                projects.read().await.iter().find(|item| item.path == project || item.name == project).map(|item| std::path::PathBuf::from(&item.path))
                                            } else {
                                                None
                                            };
                                            if let Some(project_root) = project_root {
                                                match tasks.lock().await.capture_artifacts(&task_id, &project_root, &paths) {
                                                    Ok(artifacts) => v["artifacts"] = serde_json::to_value(artifacts).unwrap_or_else(|_| json!([])),
                                                    Err(error) => v["artifact_error"] = json!(error.to_string()),
                                                }
                                            }
                                        }
                                    }
                                    v["ok"] = json!(true);
                                    let _ = tasks.lock().await.complete(&task_id, v.clone());
                                    v
                                }
                                Err(e) => {
                                    let error = e.to_string();
                                    let _ = tasks.lock().await.fail(&task_id, error.clone());
                                    json!({"ok": false, "error": error})
                                }
                            };
                            if let Some(attempts) = tasks.lock().await.get(&task_id).map(|task| task.attempts.clone()) {
                                // Keep attempt history in the durable result so another Hub can
                                // reconstruct retries without contacting the originating agent.
                                if let Some(object) = payload.as_object_mut() {
                                    object.insert("attempts".into(), serde_json::to_value(attempts).unwrap_or_else(|_| json!([])));
                                }
                            }
                            if tasks.lock().await.get(&task_id).map(|task| task.state == TaskState::Cancelled).unwrap_or(false) {
                                let _ = tasks.lock().await.finish_attempt(&task_id, &attempt_id, "cancelled");
                                cancellations.lock().await.remove(&task_id.0);
                                return;
                            }
                            let outcome = tasks
                                .lock()
                                .await
                                .get(&task_id)
                                .map(|task| format!("{:?}", task.state))
                                .unwrap_or_else(|| "unknown".into());
                            let _ = tasks.lock().await.finish_attempt(&task_id, &attempt_id, outcome);
                            cancellations.lock().await.remove(&task_id.0);
                            let _ = tx.reply(&frame, Kind::TaskResult, payload).await;
                        });
                    }
                    Kind::TaskCancel => {
                        let task_id = frame.task_id.clone()
                            .or_else(|| body.get("task_id").and_then(|value| value.as_str()).map(|value| TaskId(value.to_string())))
                            .filter(|task_id| !task_id.0.trim().is_empty());
                        if let Some(task_id) = task_id {
                            // Check and persist under one lock, before notifying execution.
                            // Terminal tasks retain their actual durable state.
                            let outcome = {
                                let mut store = tasks.lock().await;
                                match store.get(&task_id).map(|task| task.state) {
                                    None => Ok(None),
                                    Some(state) if state.is_terminal() => Ok(Some((state, false))),
                                    Some(_) => store.transition(&task_id, TaskState::Cancelled)
                                        .map(|()| Some((TaskState::Cancelled, true))),
                                }
                            };
                            match outcome {
                                Ok(Some((state, signal))) => {
                                    if signal
                                        && let Some(cancel) = cancellations.lock().await.get(&task_id.0)
                                    {
                                        let _ = cancel.send(true);
                                    }
                                    let _ = tx.reply(&frame, Kind::TaskStatus, json!({"task_id": task_id, "state": state})).await;
                                }
                                Ok(None) => {
                                    let _ = tx.reply(&frame, Kind::TaskStatus, json!({"task_id": task_id, "error": "task not found"})).await;
                                }
                                Err(error) => {
                                    let _ = tx.reply(&frame, Kind::TaskStatus, json!({"task_id": task_id, "error": format!("could not persist task cancellation: {error}"), "retryable": true})).await;
                                    // Persistence rolled back: leave this delivery unacknowledged.
                                    continue;
                                }
                            }
                        } else {
                            let _ = tx.reply(&frame, Kind::TaskStatus, json!({"error": "TaskCancel requires a nonempty task_id"})).await;
                        }
                    }
                    Kind::TaskStatus => {
                        let task_id = frame
                            .task_id
                            .clone()
                            .or_else(|| {
                                body.get("task_id")
                                    .and_then(|value| value.as_str())
                                    .map(|value| TaskId(value.to_string()))
                            });
                        let task = if let Some(task_id) = task_id {
                            tasks.lock().await.get(&task_id).cloned()
                        } else {
                            None
                        };
                        let payload = task
                            .map(|task| json!({
                                "task_id": task.task_id,
                                "conversation_id": task.conversation_id,
                                "state": task.state,
                                "result": task.result,
                                "error": task.error,
                                "artifacts": task.artifacts,
                                "attempts": task.attempts,
                                "updated_at_ms": task.updated_at_ms
                            }))
                            .unwrap_or_else(|| json!({"error": "task not found"}));
                        let _ = tx.reply(&frame, Kind::TaskStatus, payload).await;
                    }
                    Kind::WorkspaceManifest => {
                        let response = workspace_project(&body, projects).await
                            .and_then(|root| workspace::manifest(&root, body.get("workspace_id").and_then(|v| v.as_str()).map(|id| WorkspaceId(id.to_string())).unwrap_or_default()))
                            .and_then(|manifest| serde_json::to_value(manifest).map_err(Into::into));
                        match response {
                            Ok(payload) => { let _ = tx.reply(&frame, Kind::WorkspaceManifest, payload).await; }
                            Err(e) => { let _ = tx.reply(&frame, Kind::WorkspaceManifest, json!({"error": e.to_string()})).await; }
                        }
                    }
                    Kind::WorkspaceRequest => {
                        let response: Result<serde_json::Value> = async {
                            let root = workspace_project(&body, projects).await?;
                            let workspace_id = body.get("workspace_id").and_then(|v| v.as_str()).map(|id| WorkspaceId(id.to_string())).context("workspace request needs workspace_id")?;
                            let path = body.get("path").and_then(|v| v.as_str()).context("workspace request needs path")?;
                            let offset = body.get("offset").and_then(|v| v.as_u64()).unwrap_or(0);
                            let size = body.get("chunk_size").and_then(|v| v.as_u64()).unwrap_or(workspace::MAX_CHUNK_SIZE as u64) as usize;
                            Ok::<_, anyhow::Error>(serde_json::to_value(workspace::chunk(&root, workspace_id, path, offset, size)?)?)
                        }.await;
                        match response {
                            Ok(payload) => { let _ = tx.reply(&frame, Kind::WorkspaceChunk, payload).await; }
                            Err(e) => { let _ = tx.reply(&frame, Kind::WorkspaceChunk, json!({"error": e.to_string()})).await; }
                        }
                    }
                    Kind::WorkspaceApplied => {
                        // The destination is deliberately device-local config,
                        // never a path sent by the remote caller.
                        let response = (|| -> Result<_> {
                            let root = workspace_destination(id, &body)?;
                            if let Some(deleted_path) = body.get("deleted_path").and_then(|value| value.as_str()) {
                                let base = body.get("expected_base_hash").and_then(|value| value.as_str());
                                let removed = workspace::apply_deletion(std::path::Path::new(&root), deleted_path, base)?;
                                return Ok(json!({"deleted": deleted_path, "removed": removed}));
                            }
                            let chunk = serde_json::from_value(body.get("chunk").cloned().unwrap_or_else(|| body.clone())).context("invalid workspace chunk")?;
                            let base = body.get("expected_base_hash").and_then(|v| v.as_str());
                            let receipt = workspace::apply_chunk(std::path::Path::new(&root), &chunk, base)?;
                            Ok(serde_json::to_value(receipt)?)
                        })();
                        match response {
                            Ok(payload) => { let _ = tx.reply(&frame, Kind::WorkspaceApplied, payload).await; }
                            Err(e) => { let _ = tx.reply(&frame, Kind::WorkspaceApplied, json!({"error": e.to_string()})).await; }
                        }
                    }
                    Kind::ArtifactRequest => {
                        let response: Result<serde_json::Value> = async {
                            let artifact_id = body.get("artifact_id").and_then(|value| value.as_str()).context("artifact request needs artifact_id")?;
                            let offset = body.get("offset").and_then(|value| value.as_u64()).unwrap_or(0);
                            let size = body.get("chunk_size").and_then(|value| value.as_u64()).unwrap_or(1024 * 1024) as usize;
                            let (artifact, bytes) = tasks.lock().await.artifact_chunk(&gap::ArtifactId(artifact_id.to_string()), offset, size)?;
                            let digest = Sha256::digest(&bytes);
                            let chunk_sha256 = digest.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
                            Ok(json!({
                                "artifact": artifact,
                                "offset": offset,
                                "data_base64": B64.encode(bytes),
                                "chunk_sha256": chunk_sha256,
                            }))
                        }.await;
                        match response {
                            Ok(payload) => { let _ = tx.reply(&frame, Kind::ArtifactChunk, payload).await; }
                            Err(e) => { let _ = tx.reply(&frame, Kind::ArtifactChunk, json!({"error": e.to_string()})).await; }
                        }
                    }
                    _ => {}
                }
                if received.kind != Kind::DeliveryAck
                    && let Err(e) = tx.acknowledge(&received).await
                {
                    eprintln!("[{id}] acknowledge {}: {e}", received.id);
                }
            }
        }
    }
}

fn workspace_destination(device_id: &str, body: &serde_json::Value) -> Result<std::path::PathBuf> {
    if let Ok(root) = std::env::var("GUARDIAN_WORKSPACE_ROOT") {
        return Ok(root.into());
    }
    let path = std::env::var("GUARDIAN_WORKSPACE_DESTINATIONS")
        .map(Into::into)
        .unwrap_or_else(|_| {
            std::path::PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
                .join(".guardian/workspace-destinations.json")
        });
    let project = body.get("project").and_then(|value| value.as_str());
    workspace::DestinationMap::open(&path)?
        .destination(device_id, project)
        .context("no configured workspace destination for this device/project")
}

async fn workspace_project(
    body: &serde_json::Value,
    projects: &RwLock<Vec<index::Project>>,
) -> Result<std::path::PathBuf> {
    let requested = body
        .get("project")
        .and_then(|v| v.as_str())
        .context("workspace request needs project")?;
    projects
        .read()
        .await
        .iter()
        .find(|project| project.exists && (project.path == requested || project.name == requested))
        .map(|project| std::path::PathBuf::from(&project.path))
        .with_context(|| format!("`{requested}` is not an indexed project on this device"))
}

/// Execute a prompt against an indexed project.
///
/// The directory is resolved from our own index, never taken from the message.
/// That is the trust boundary: a caller can choose *which known project* to act
/// on, but cannot point execution at an arbitrary path.
///
/// The project directory is also the entire context Claude gets — it discovers
/// `CLAUDE.md`, the file tree, and its tool scope from there. Passing `session`
/// resumes a previous thread instead of starting cold, which is what lets a
/// multi-step task remember what it already did.
async fn run_task(
    body: &serde_json::Value,
    projects: &RwLock<Vec<index::Project>>,
) -> Result<serde_json::Value> {
    let prompt = body
        .get("prompt")
        .and_then(|v| v.as_str())
        .context("task needs `prompt`")?;

    // `terminal` targets a live multiplexer session instead of spawning a new
    // process — the way to reach an agent someone already has running. It needs
    // no project, because the session already has its own working directory.
    if let Some(term) = body.get("terminal").and_then(|v| v.as_str()) {
        terminal::send(term, prompt).await?;
        return Ok(json!({"output": format!("sent to {term}"), "mode": "terminal"}));
    }

    let want = body
        .get("project")
        .and_then(|v| v.as_str())
        .context("task needs `project`")?;
    let tool = body
        .get("tool")
        .and_then(|v| v.as_str())
        .unwrap_or("claude");
    let session = body.get("session").and_then(|v| v.as_str());

    let project = projects
        .read()
        .await
        .iter()
        .find(|p| p.path == want || p.name == want)
        .cloned()
        .with_context(|| format!("`{want}` is not an indexed project on this device"))?;
    if !project.exists {
        bail!("project directory no longer exists: {}", project.path);
    }

    match tool {
        "claude" => run_claude(&project.path, prompt, session).await,
        "codex" => {
            let mut cmd = tokio::process::Command::new("codex");
            apply_proxy_environment(&mut cmd);
            cmd.kill_on_drop(true)
                .arg("exec")
                .arg("--")
                .arg(prompt)
                .current_dir(&project.path);
            let out = tokio::time::timeout(TASK_TIMEOUT, cmd.output())
                .await
                .map_err(|_| anyhow::anyhow!("timed out after {}s", TASK_TIMEOUT.as_secs()))?
                .context("spawning `codex` (is it on PATH?)")?;

            if !out.status.success() {
                bail!(
                    "codex exited {}: {}",
                    out.status,
                    String::from_utf8_lossy(&out.stderr).trim()
                );
            }
            Ok(json!({ "output": String::from_utf8_lossy(&out.stdout).trim() }))
        }
        other => bail!("unknown tool `{other}` (expected claude or codex)"),
    }
}

/// Run Claude, resuming with "continue" if the turn dies partway.
///
/// A one-shot `-p` run throws away everything it did if the API blips at the
/// wrong moment. But the session survives the failure, so resuming it with
/// "continue" picks up from the work already done rather than starting over —
/// the same thing a person does when a turn cuts out.
async fn run_claude(dir: &str, prompt: &str, resume: Option<&str>) -> Result<serde_json::Value> {
    if let Some(id) = resume
        && (id.is_empty()
            || id.starts_with('-')
            || id.chars().any(|c| c.is_control() || c.is_whitespace()))
    {
        bail!("invalid claude session id");
    }
    let mut session = resume.map(str::to_string);
    let mut observed_turn_session = false;
    let mut last_err = String::new();

    for attempt in 0..=MAX_CONTINUES {
        // Only send "continue" when Claude actually accepted this turn and returned
        // a session id; otherwise resend the real prompt so resumed-session
        // startup failures never silently drop the user's request.
        let text = if attempt > 0 && observed_turn_session && session.is_some() {
            "continue"
        } else {
            prompt
        };

        let mut cmd = tokio::process::Command::new("claude");
        apply_proxy_environment(&mut cmd);
        cmd.kill_on_drop(true);
        cmd.arg("-p").arg("--output-format").arg("json");
        if let Some(id) = &session {
            cmd.arg("--resume").arg(id);
        }
        cmd.arg("--").arg(text).current_dir(dir);

        let out = tokio::time::timeout(TASK_TIMEOUT, cmd.output())
            .await
            .map_err(|_| anyhow::anyhow!("timed out after {}s", TASK_TIMEOUT.as_secs()))?
            .context("spawning `claude` (is it on PATH?)")?;

        let stdout = String::from_utf8_lossy(&out.stdout);
        let parsed: Option<serde_json::Value> = serde_json::from_str(stdout.trim()).ok();

        // Keep the session id even from a failed run — it is what lets us continue.
        if let Some(id) = parsed.as_ref().and_then(|v| v["session_id"].as_str()) {
            session = Some(id.to_string());
            observed_turn_session = true;
        }

        match parsed {
            Some(v) if !v["is_error"].as_bool().unwrap_or(false) && out.status.success() => {
                return Ok(json!({
                    "output": v["result"].as_str().unwrap_or_default(),
                    "session": session,
                    "cost_usd": v["total_cost_usd"],
                    "continues": attempt,
                }));
            }
            Some(v) => last_err = v["result"].as_str().unwrap_or("unknown error").to_string(),
            None => last_err = String::from_utf8_lossy(&out.stderr).trim().to_string(),
        }

        if attempt < MAX_CONTINUES {
            match &session {
                Some(id) => eprintln!(
                    "[agent] claude failed ({last_err}); continuing {id} ({}/{MAX_CONTINUES})",
                    attempt + 1
                ),
                None => eprintln!(
                    "[agent] claude failed before starting ({last_err}); retrying ({}/{MAX_CONTINUES})",
                    attempt + 1
                ),
            }
            tokio::time::sleep(Duration::from_secs(2 << attempt)).await;
        }
    }
    bail!("claude failed after {MAX_CONTINUES} retries: {last_err}")
}

/// Ask Claude what a project is, from inside the project. It can read the
/// actual files, so this beats guessing from the directory name.
async fn summarize(path: &str) -> Result<String> {
    let mut cmd = tokio::process::Command::new("claude");
    apply_proxy_environment(&mut cmd);
    cmd.kill_on_drop(true)
        .arg("-p")
        .arg("In one sentence under 15 words, what does this project do? Reply with only the sentence.")
        .arg("--output-format")
        .arg("json")
        .current_dir(path);
    let out = tokio::time::timeout(SUMMARY_TIMEOUT, cmd.output())
        .await
        .map_err(|_| anyhow::anyhow!("timed out"))??;

    let v: serde_json::Value =
        serde_json::from_slice(&out.stdout).context("no JSON from claude")?;
    if v["is_error"].as_bool().unwrap_or(false) {
        bail!("{}", v["result"].as_str().unwrap_or("failed"));
    }
    let s = v["result"].as_str().unwrap_or_default().trim().to_string();
    if s.is_empty() {
        bail!("empty summary");
    }
    Ok(s)
}

fn apply_proxy_environment(command: &mut tokio::process::Command) {
    let Ok(proxy) = std::env::var("GUARDIAN_PROXY_URL") else {
        return;
    };
    if proxy.trim().is_empty() {
        return;
    }
    command
        .env("HTTP_PROXY", &proxy)
        .env("HTTPS_PROXY", &proxy)
        .env("ALL_PROXY", &proxy)
        .env("http_proxy", &proxy)
        .env("https_proxy", &proxy)
        .env("all_proxy", &proxy);
}

#[cfg(test)]
mod security_tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio_tungstenite::tungstenite::Message;

    async fn authenticated_connection() -> (
        gap::Tx,
        gap::Rx,
        tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    ) {
        let key = [3; 32];
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let relay = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(socket).await.unwrap();
            let pending = gap::handshake::PendingChallenge::new();
            let auth = gap::derive_relay_auth_key(&key);
            ws.send(Message::Text(
                serde_json::to_string(&gap::handshake::Handshake::Challenge {
                    challenge: pending.challenge.clone(),
                })
                .unwrap(),
            ))
            .await
            .unwrap();
            let Message::Text(text) = ws.next().await.unwrap().unwrap() else {
                panic!()
            };
            let gap::handshake::Handshake::Register { registration } =
                serde_json::from_str(&text).unwrap()
            else {
                panic!()
            };
            let registration = pending.accept(registration, &auth).unwrap();
            ws.send(Message::Text(
                serde_json::to_string(&gap::handshake::ready(&auth, registration)).unwrap(),
            ))
            .await
            .unwrap();
            ws
        });
        let (tx, rx) = gap::connect_with_policy(
            &url,
            "agent",
            &key,
            &["exec"],
            gap::handshake::TransportPolicy {
                allow_insecure_loopback: true,
            },
        )
        .await
        .unwrap();
        (tx, rx, relay.await.unwrap())
    }

    #[tokio::test]
    async fn agent_dispatch_is_durable_and_rejects_cross_task_frame_replay() {
        let key = [3; 32];
        let directory = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("guardian-agent-replay-{}", uuid::Uuid::new_v4()));
        gap::ensure_private_dir(&directory).unwrap();
        let path = directory.join("tasks.json");
        let tasks = Arc::new(Mutex::new(task_store::TaskStore::open(&path).unwrap()));
        let (tx, rx, mut wire) = authenticated_connection().await;
        let (_events, mut events) = tokio::sync::mpsc::unbounded_channel();
        let worker_tasks = tasks.clone();
        let worker = tokio::spawn(async move {
            serve(
                "agent",
                tx,
                rx,
                &Arc::new(RwLock::new(Vec::new())),
                &worker_tasks,
                &Default::default(),
                &Arc::new(Semaphore::new(1)),
                &mut events,
            )
            .await;
        });
        let task_id = TaskId::new();
        let conversation = gap::ConversationId::new();
        // An unknown indexed project fails without spawning any external CLI.
        let body = json!({"project":"not-an-indexed-project","prompt":"test admission only"});
        let original = gap::Frame::draft("hub", "agent", Kind::TaskSend, &body)
            .with_task(task_id.clone())
            .with_conversation(conversation.clone())
            .seal(&key)
            .unwrap();
        async fn result(
            wire: &mut tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
            request: &gap::Frame,
            kind: Kind,
        ) -> serde_json::Value {
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    let Message::Text(text) = wire.next().await.unwrap().unwrap() else {
                        continue;
                    };
                    let frame: gap::Frame = serde_json::from_str(&text).unwrap();
                    let body = frame.open_body(&[3; 32]).unwrap();
                    if frame.kind == kind && frame.reply_to.as_deref() == Some(&request.id) {
                        return body;
                    }
                }
            })
            .await
            .unwrap()
        }
        wire.send(Message::Text(serde_json::to_string(&original).unwrap()))
            .await
            .unwrap();
        let first = result(&mut wire, &original, Kind::TaskResult).await;
        assert_eq!(first["ok"], false);
        assert_eq!(tasks.lock().await.get(&task_id).unwrap().attempts.len(), 1);
        let other_task = TaskId::new();
        let mut forged = gap::Frame::draft("hub", "agent", Kind::TaskSend, &body)
            .with_task(other_task.clone())
            .with_conversation(conversation.clone());
        forged.id = original.id.clone();
        let forged = forged.seal(&key).unwrap();
        wire.send(Message::Text(serde_json::to_string(&forged).unwrap()))
            .await
            .unwrap();
        assert_eq!(
            result(&mut wire, &forged, Kind::TaskStatus).await["conflict"],
            true
        );
        assert!(tasks.lock().await.get(&other_task).is_none());
        let replacement = gap::Frame::draft("hub", "agent", Kind::TaskSend, &body)
            .with_task(task_id.clone())
            .with_conversation(conversation)
            .seal(&key)
            .unwrap();
        wire.send(Message::Text(serde_json::to_string(&replacement).unwrap()))
            .await
            .unwrap();
        assert_eq!(
            result(&mut wire, &replacement, Kind::TaskStatus).await["conflict"],
            true
        );
        wire.send(Message::Text(serde_json::to_string(&original).unwrap()))
            .await
            .unwrap();
        assert_eq!(
            result(&mut wire, &original, Kind::TaskResult).await["duplicate"],
            true
        );
        wire.close(None).await.unwrap();
        worker.await.unwrap();
        drop(tasks);
        let persisted = task_store::TaskStore::open(&path).unwrap();
        let task = persisted.get(&task_id).unwrap();
        assert_eq!(task.request_frame_id, original.id);
        assert_eq!(task.attempts.len(), 1);
        std::fs::remove_dir_all(directory).unwrap();
    }

    struct CancellationHarness {
        directory: std::path::PathBuf,
        path: std::path::PathBuf,
        tasks: Arc<Mutex<task_store::TaskStore>>,
        cancellations: Arc<Mutex<std::collections::HashMap<String, watch::Sender<bool>>>>,
        wire: tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
        worker: tokio::task::JoinHandle<()>,
    }

    impl CancellationHarness {
        async fn new() -> Self {
            let directory = std::env::temp_dir()
                .canonicalize()
                .unwrap()
                .join(format!("guardian-agent-cancel-{}", uuid::Uuid::new_v4()));
            gap::ensure_private_dir(&directory).unwrap();
            let path = directory.join("tasks.json");
            let tasks = Arc::new(Mutex::new(task_store::TaskStore::open(&path).unwrap()));
            let cancellations = Arc::new(Mutex::new(std::collections::HashMap::new()));
            let (tx, rx, wire) = authenticated_connection().await;
            let worker_tasks = tasks.clone();
            let worker_cancellations = cancellations.clone();
            let worker = tokio::spawn(async move {
                let (_events, mut events) = tokio::sync::mpsc::unbounded_channel();
                serve(
                    "agent",
                    tx,
                    rx,
                    &Arc::new(RwLock::new(Vec::new())),
                    &worker_tasks,
                    &worker_cancellations,
                    &Arc::new(Semaphore::new(1)),
                    &mut events,
                )
                .await;
            });
            Self {
                directory,
                path,
                tasks,
                cancellations,
                wire,
                worker,
            }
        }

        async fn insert(&self, state: TaskState) -> (TaskId, watch::Receiver<bool>) {
            let task_id = TaskId::new();
            let mut task = task_store::DurableTask::new(
                task_id.clone(),
                gap::ConversationId::new(),
                uuid::Uuid::new_v4().to_string(),
                "hub".into(),
                json!({"prompt":"synthetic task; never dispatched"}),
            );
            task.state = state;
            self.tasks.lock().await.insert(task).unwrap();
            let (sender, receiver) = watch::channel(false);
            self.cancellations
                .lock()
                .await
                .insert(task_id.0.clone(), sender);
            (task_id, receiver)
        }

        async fn next_frame(&mut self) -> (gap::Frame, serde_json::Value) {
            tokio::time::timeout(Duration::from_secs(3), async {
                loop {
                    if let Message::Text(text) = self.wire.next().await.unwrap().unwrap() {
                        let frame: gap::Frame = serde_json::from_str(&text).unwrap();
                        let body = frame.open_body(&[3; 32]).unwrap();
                        return (frame, body);
                    }
                }
            })
            .await
            .expect("agent response timed out")
        }

        async fn request(&mut self, request: &gap::Frame) -> serde_json::Value {
            self.wire
                .send(Message::Text(serde_json::to_string(request).unwrap()))
                .await
                .unwrap();
            let (frame, body) = self.next_frame().await;
            assert_eq!(frame.kind, Kind::TaskStatus);
            assert_eq!(frame.reply_to.as_deref(), Some(request.id.as_str()));
            body
        }

        async fn ack(&mut self) {
            assert_eq!(self.next_frame().await.0.kind, Kind::DeliveryAck);
        }

        async fn close(mut self) {
            self.wire.close(None).await.unwrap();
            self.worker.await.unwrap();
            std::fs::remove_dir_all(self.directory).unwrap();
        }
    }

    fn cancel_request(task_id: Option<&TaskId>, body: serde_json::Value) -> gap::Frame {
        let mut frame = gap::Frame::draft("hub", "agent", Kind::TaskCancel, &body);
        if let Some(task_id) = task_id {
            frame = frame.with_task(task_id.clone());
        }
        frame.seal(&[3; 32]).unwrap()
    }

    #[tokio::test]
    async fn cancellation_reports_unknown_and_preserves_terminal_states() {
        let mut harness = CancellationHarness::new().await;
        let unknown = TaskId::new();
        let (sender, receiver) = watch::channel(false);
        harness
            .cancellations
            .lock()
            .await
            .insert(unknown.0.clone(), sender);
        let response = harness
            .request(&cancel_request(Some(&unknown), json!({})))
            .await;
        assert!(response["error"].as_str().is_some());
        assert!(response.get("state").is_none());
        assert!(!receiver.has_changed().unwrap());
        harness.ack().await;

        for body in [json!({}), json!({"task_id":""}), json!({"task_id":42})] {
            let response = harness.request(&cancel_request(None, body)).await;
            assert!(response["error"].as_str().is_some());
            assert!(response.get("state").is_none());
            harness.ack().await;
        }
        for state in [
            TaskState::Completed,
            TaskState::Failed,
            TaskState::Cancelled,
        ] {
            let (task_id, receiver) = harness.insert(state).await;
            let before = std::fs::read(&harness.path).unwrap();
            let response = harness
                .request(&cancel_request(Some(&task_id), json!({})))
                .await;
            assert_eq!(response["task_id"], json!(task_id));
            assert_eq!(response["state"], json!(state));
            assert!(response.get("error").is_none());
            harness.ack().await;
            assert!(!receiver.has_changed().unwrap());
            assert_eq!(
                harness.tasks.lock().await.get(&task_id).unwrap().state,
                state
            );
            assert_eq!(std::fs::read(&harness.path).unwrap(), before);
        }
        harness.close().await;
    }

    #[tokio::test]
    async fn cancellation_is_durable_and_duplicate_is_idempotent() {
        let mut harness = CancellationHarness::new().await;
        let (task_id, mut receiver) = harness.insert(TaskState::Running).await;
        // Exercise the legacy body ID fallback as well as authenticated metadata IDs.
        let request = cancel_request(None, json!({"task_id":task_id}));
        let response = harness.request(&request).await;
        assert_eq!(response["state"], json!(TaskState::Cancelled));
        harness.ack().await;
        assert!(receiver.has_changed().unwrap());
        assert!(*receiver.borrow_and_update());
        let persisted = task_store::TaskStore::open(&harness.path).unwrap();
        assert_eq!(persisted.get(&task_id).unwrap().state, TaskState::Cancelled);
        let before = std::fs::read(&harness.path).unwrap();
        let duplicate = harness.request(&request).await;
        assert_eq!(duplicate, response);
        harness.ack().await;
        assert!(!receiver.has_changed().unwrap());
        assert_eq!(std::fs::read(&harness.path).unwrap(), before);
        harness.close().await;
    }

    #[tokio::test]
    async fn cancellation_write_failure_is_retryable_without_signal_or_ack() {
        let mut harness = CancellationHarness::new().await;
        let (task_id, receiver) = harness.insert(TaskState::Running).await;
        let before =
            serde_json::to_value(harness.tasks.lock().await.get(&task_id).unwrap()).unwrap();
        let durable_before = std::fs::read(&harness.path).unwrap();
        // A directory at the snapshot destination forces atomic state-write failure,
        // independently of file permissions (including when tests run as root).
        let backup = harness.directory.join("saved-tasks.json");
        std::fs::rename(&harness.path, &backup).unwrap();
        std::fs::create_dir(&harness.path).unwrap();
        let request = cancel_request(Some(&task_id), json!({}));
        let response = harness.request(&request).await;
        assert_eq!(response["retryable"], true);
        assert!(response["error"].as_str().unwrap().contains("persist"));
        assert!(response.get("state").is_none());
        assert!(!receiver.has_changed().unwrap());
        assert_eq!(
            serde_json::to_value(harness.tasks.lock().await.get(&task_id).unwrap()).unwrap(),
            before
        );
        assert_eq!(std::fs::read(&backup).unwrap(), durable_before);
        assert!(
            tokio::time::timeout(Duration::from_millis(100), harness.wire.next())
                .await
                .is_err(),
            "failed cancellation must not receive a DeliveryAck"
        );

        std::fs::remove_dir(&harness.path).unwrap();
        std::fs::rename(&backup, &harness.path).unwrap();
        assert_eq!(
            task_store::TaskStore::open(&harness.path)
                .unwrap()
                .get(&task_id)
                .unwrap()
                .state,
            TaskState::Running
        );
        // Retry the identical delivery: the receive loop must still be live and
        // there must be no failed-request ACK queued ahead of this response.
        let response = harness.request(&request).await;
        assert_eq!(response["state"], json!(TaskState::Cancelled));
        harness.ack().await;
        assert!(receiver.has_changed().unwrap());
        assert_eq!(
            task_store::TaskStore::open(&harness.path)
                .unwrap()
                .get(&task_id)
                .unwrap()
                .state,
            TaskState::Cancelled
        );
        harness.close().await;
    }

    #[tokio::test]
    async fn admission_is_released_by_actual_execution_end_not_waiter_cancellation() {
        let slots = Arc::new(Semaphore::new(1));
        let permit = slots.clone().acquire_owned().await.unwrap();
        let (finish, finished) = tokio::sync::oneshot::channel::<()>();
        let (complete, wait) = tokio::sync::oneshot::channel();
        let execution = tokio::spawn(async move {
            let _permit = permit;
            let _ = finished.await;
            let _ = complete.send(());
        });
        let waiter = tokio::spawn(async move {
            let _ = wait.await;
        });
        waiter.abort();
        let _ = waiter.await;
        assert!(slots.clone().try_acquire_owned().is_err());
        finish.send(()).unwrap();
        execution.await.unwrap();
        assert!(slots.try_acquire_owned().is_ok());
    }
}
