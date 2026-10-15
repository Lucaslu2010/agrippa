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
use tokio::sync::{Mutex, RwLock, watch};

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

#[tokio::main]
async fn main() -> Result<()> {
    let id = std::env::var("GUARDIAN_ID").unwrap_or_else(|_| persistent_agent_id());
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

/// Serve one connection until it drops.
async fn serve(
    id: &str,
    tx: gap::Tx,
    mut rx: gap::Rx,
    projects: &Arc<RwLock<Vec<index::Project>>>,
    tasks: &Arc<Mutex<task_store::TaskStore>>,
    cancellations: &Arc<Mutex<std::collections::HashMap<String, watch::Sender<bool>>>>,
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
                        let task_id = frame.task_id.clone().unwrap_or_default();
                        let conversation_id = frame.conversation_id.clone().unwrap_or_default();
                        let existing = tasks.lock().await.get(&task_id).cloned();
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
                            let _ = tasks.lock().await.transition(&task_id, TaskState::Accepted);
                            let _ = tx
                                .reply(
                                    &frame,
                                    Kind::TaskAccept,
                                    json!({"task_id": task_id, "state": TaskState::Accepted}),
                                )
                                .await;
                            let _ = tasks.lock().await.transition(&task_id, TaskState::Running);
                            let _ = tasks
                                .lock()
                                .await
                                .progress(&task_id, "execution started".into());
                            let attempt_id = tasks
                                .lock()
                                .await
                                .begin_attempt(&task_id)
                                .unwrap_or_else(|_| "untracked-attempt".into());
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
                        let task_id = frame.task_id.clone().or_else(|| body.get("task_id").and_then(|value| value.as_str()).map(|value| TaskId(value.to_string())));
                        if let Some(task_id) = task_id {
                            if let Some(cancel) = cancellations.lock().await.get(&task_id.0) { let _ = cancel.send(true); }
                            let _ = tasks.lock().await.transition(&task_id, TaskState::Cancelled);
                            let _ = tx.reply(&frame, Kind::TaskStatus, json!({"task_id": task_id, "state": TaskState::Cancelled})).await;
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
                            let path = workspace::apply_chunk(std::path::Path::new(&root), &chunk, base)?;
                            Ok(json!({"applied": path}))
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
    let mut session = resume.map(str::to_string);
    let mut last_err = String::new();

    for attempt in 0..=MAX_CONTINUES {
        // With a session, resume it — the work so far survives, so "continue"
        // picks up rather than redoing. Without one, nothing has happened yet,
        // so resending the prompt is safe and is the only way forward.
        let text = if attempt > 0 && session.is_some() {
            "continue"
        } else {
            prompt
        };

        let mut cmd = tokio::process::Command::new("claude");
        apply_proxy_environment(&mut cmd);
        cmd.kill_on_drop(true);
        cmd.arg("-p")
            .arg(text)
            .arg("--output-format")
            .arg("json")
            .current_dir(dir);
        if let Some(id) = &session {
            cmd.arg("--resume").arg(id);
        }

        let out = tokio::time::timeout(TASK_TIMEOUT, cmd.output())
            .await
            .map_err(|_| anyhow::anyhow!("timed out after {}s", TASK_TIMEOUT.as_secs()))?
            .context("spawning `claude` (is it on PATH?)")?;

        let stdout = String::from_utf8_lossy(&out.stdout);
        let parsed: Option<serde_json::Value> = serde_json::from_str(stdout.trim()).ok();

        // Keep the session id even from a failed run — it is what lets us continue.
        if let Some(id) = parsed.as_ref().and_then(|v| v["session_id"].as_str()) {
            session = Some(id.to_string());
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

fn persistent_agent_id() -> String {
    let path = std::path::PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
        .join(".guardian/agent-device-id");
    if let Ok(id) = std::fs::read_to_string(&path) {
        let id = id.trim();
        if !id.is_empty() {
            return id.into();
        }
    }
    let id = format!("agent-{}", uuid::Uuid::new_v4());
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let temporary = path.with_extension("tmp");
    if std::fs::write(&temporary, &id).is_ok() {
        let _ = std::fs::rename(temporary, &path);
    }
    id
}
