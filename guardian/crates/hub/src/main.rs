//! Guardian hub — the 秘书.
//!
//! Full client: takes a goal, decides what to do, drives agents on any device,
//! and speaks. Runs on macOS today; iOS/Android bind this same loop through FFI.
//!
//! Env:
//!   GUARDIAN_BUS  ws://host:9500     (default ws://127.0.0.1:9500)
//!   GUARDIAN_KEY  shared passphrase  (required)
//!   GUARDIAN_HUB_CONFIG  path to providers toml (default ~/.guardian/hub.toml)

mod cascade;
mod endpoint;
mod lifecycle;
mod local_settings;
mod models;
mod proxy;
mod replies;
mod secretary;
mod settings;
mod state;
mod voice;

use anyhow::{Context, Result};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use gap::{
    ConversationEvent, ConversationEventKind, ConversationId, Kind, SideTaskId, TaskId, TaskState,
    WorkspaceChunk, WorkspaceManifest,
};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;

/// Stop before an unproductive loop can spend the day talking to itself.
const MAX_STEPS: usize = 12;
/// How long to wait for an agent's TaskResult before deciding without it.
const AGENT_TIMEOUT: Duration = Duration::from_secs(300);
/// Fresh desktop launches start the bundled agent at the same time as the
/// hub; give its WebSocket registration time to arrive before inventorying.
const DISCOVERY_WAIT: Duration = Duration::from_secs(2);

#[derive(Deserialize)]
struct Config {
    providers: Vec<cascade::Provider>,
    #[serde(default)]
    proxy: Option<proxy::ProxyConfig>,
}

#[tokio::main]
async fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "settings") {
        return local_settings::run(&args[1..]).await;
    }
    let arg = args.join(" ");
    let service_mode = std::env::var_os("GUARDIAN_HUB_SERVICE").is_some();

    // No argument means ask out loud — the secretary is voice-first, with the
    // CLI argument as the fallback for scripting.
    let goal = if service_mode {
        String::new()
    } else if arg.trim().is_empty() {
        voice::say("What do you need?", voice::Tone::Neutral).await;
        match voice::listen().await {
            Ok(heard) if !heard.is_empty() => {
                println!("heard: {heard}");
                heard
            }
            Ok(_) | Err(_) => {
                eprintln!("usage: guardian-hub <what you want done>   (or speak when prompted)");
                std::process::exit(2);
            }
        }
    } else {
        arg
    };

    let passphrase = std::env::var("GUARDIAN_KEY").context("GUARDIAN_KEY must be set")?;
    let key = gap::derive_key(&passphrase);
    let mut config = load_config()?;
    // Acquire the owner-local lock before any model/profile writes or network
    // requests. Offline management and a running Hub cannot race each other.
    let mut settings_store =
        settings::SettingsStore::open(local_settings::profile_path(), Some(&passphrase))?;
    local_settings::bootstrap_toml(&mut settings_store, &config.providers)?;
    config.providers = local_settings::runtime_providers(&config.providers, &settings_store)?;
    // Kept in this scope for the full Hub lifetime. Drop stops only this
    // Guardian-owned child; it never modifies system proxy settings.
    let proxy_url = config.proxy.as_ref().and_then(|proxy| {
        (proxy.mode == proxy::ProxyMode::Guardian && proxy.route == proxy::RouteMode::Proxy)
            .then_some(proxy.proxy_url.as_str())
    });
    let fallback_proxy_url = config.proxy.as_ref().and_then(|proxy| {
        (proxy.mode == proxy::ProxyMode::Guardian
            && proxy.route == proxy::RouteMode::DirectThenProxy)
            .then_some(proxy.proxy_url.as_str())
    });
    let managed_proxy = config
        .proxy
        .clone()
        .map(proxy::ManagedMihomo::start)
        .transpose()?
        .flatten()
        .map(|proxy| Arc::new(Mutex::new(proxy)));
    if let Some(proxy) = managed_proxy.clone() {
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(5)).await;
                let mut proxy = proxy.lock().await;
                match proxy.restart_if_needed() {
                    Ok(true) => eprintln!("[proxy] Guardian-managed mihomo restarted"),
                    Ok(false) => {}
                    Err(error) => eprintln!("[proxy] health/restart failed: {error}"),
                }
            }
        });
    }
    let model_path = std::env::var("GUARDIAN_MODEL_STATE")
        .map(Into::into)
        .unwrap_or_else(|_| {
            std::path::PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
                .join(".guardian/models.json")
        });
    let mut model_store = models::ModelStore::open(model_path)?;
    for provider in &mut config.providers {
        if provider.models.is_empty() {
            provider.models = model_store.discovered_for(
                &provider.id,
                &provider.base_url,
                provider.allow_insecure_loopback,
            );
        }
    }
    for provider in &config.providers {
        model_store.refresh(models::ProviderCatalog {
            provider_id: provider.id.clone(),
            display_name: provider.id.clone(),
            api_type: "openai_chat_completions".into(),
            endpoint: provider.base_url.clone(),
            discovered_models: provider.models.clone(),
            last_refresh_ms: 0,
        })?;
    }
    if std::env::var_os("GUARDIAN_REFRESH_MODELS").is_some() {
        for provider in &config.providers {
            match cascade::Cascade::discover_models(provider).await {
                Ok(discovered) => {
                    model_store.refresh(models::ProviderCatalog {
                        provider_id: provider.id.clone(),
                        display_name: provider.id.clone(),
                        api_type: "openai_chat_completions".into(),
                        endpoint: provider.base_url.clone(),
                        discovered_models: discovered,
                        last_refresh_ms: 0,
                    })?;
                }
                Err(error) => eprintln!("[models] refresh {} failed: {error}", provider.id),
            }
        }
    }
    // Existing TOML lists were explicit user choices before the catalog was
    // introduced; migrate them once into the persisted hierarchy.
    if model_store.hierarchy().is_empty() {
        for provider in &config.providers {
            for model in &provider.models {
                model_store.enable(models::ModelPreference {
                    provider_id: provider.id.clone(),
                    model_id: model.clone(),
                })?;
            }
        }
    }
    let model_store = Arc::new(Mutex::new(model_store));
    let settings_store = Arc::new(Mutex::new(settings_store));
    let hierarchy = model_store.lock().await.hierarchy().to_vec();
    let brain = Arc::new(
        cascade::Cascade::ranked(config.providers, &hierarchy)
            .with_proxy(proxy_url)
            .with_fallback_proxy(fallback_proxy_url)?,
    );
    let state_path = std::env::var("GUARDIAN_HUB_STATE")
        .map(Into::into)
        .unwrap_or_else(|_| {
            std::path::PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
                .join(".guardian/hub-state.json")
        });
    let state = Arc::new(Mutex::new(state::HubState::open(state_path)?));
    let hub_id = match std::env::var("GUARDIAN_DEVICE_ID") {
        Ok(id) => id,
        Err(_) => state.lock().await.device_id().0,
    };
    let conversation_id = std::env::var("GUARDIAN_CONVERSATION_ID")
        .map(ConversationId)
        .unwrap_or_default();
    state
        .lock()
        .await
        .ensure_conversation(conversation_id.clone())?;

    let servers = gap::servers_from_env();
    let (initial_tx, mut rx, server) = connect_subscribed(
        &servers,
        &hub_id,
        &key,
        &state,
        &conversation_id,
        service_mode,
    )
    .await?;
    let tx = lifecycle::Sender::new(hub_id.clone(), key, server.clone(), initial_tx);

    // Only registered outbound requests confer reply authority.
    let inbox = replies::Replies::default();
    let agents: Arc<Mutex<Vec<String>>> = Default::default();
    let device_info: Arc<Mutex<HashMap<String, serde_json::Value>>> = Default::default();
    let receiver = tokio::spawn({
        let (inbox, agents, device_info, state, brain, model_store, settings_store) = (
            inbox.clone(),
            agents.clone(),
            device_info.clone(),
            state.clone(),
            brain.clone(),
            model_store.clone(),
            settings_store.clone(),
        );
        let tx = tx.clone();
        let event_key = key;
        let event_sender = hub_id.clone();
        let mut relay_server = server.clone();
        let subscription = conversation_id.clone();
        async move {
            let mut jobs = lifecycle::Jobs::default();
            let mut connected_since = tokio::time::Instant::now();
            let mut reconnect_delay = Duration::from_millis(250);
            loop {
                loop {
                    let delivery = tokio::select! {
                        biased;
                        completed = jobs.next(), if !jobs.is_empty() => {
                            jobs.finish(completed?, &tx).await;
                            continue;
                        }
                        _ = tx.changed.notified() => {
                            if !tx.connected() { break; }
                            continue;
                        }
                        delivery = rx.next_with_cursor() => match delivery {
                            Some(delivery) => delivery,
                            None => break,
                        },
                    };
                    let (frame, body, relay_cursor) = match delivery {
                        Ok(delivery) => delivery,
                        Err(_) => {
                            eprintln!("[hub] rejected invalid GAP delivery");
                            continue;
                        }
                    };
                    let mut persist_ok = true;
                    let received = frame.clone();
                    let authority = inbox.authorize(&frame, &body);
                    let task_update = matches!(
                        frame.kind,
                        Kind::TaskAccept | Kind::TaskStatus | Kind::TaskProgress | Kind::TaskResult
                    );
                    // After a restart an assigned agent may still report task state. That is
                    // projection authority only: it can never satisfy an absent result waiter.
                    let assigned_update = if task_update && frame.to == event_sender {
                        let state = state.lock().await;
                        frame
                            .task_id
                            .as_ref()
                            .and_then(|id| state.task(id))
                            .is_some_and(|task| {
                                frame.conversation_id.as_ref() == Some(&task.conversation_id)
                                    && task.assigned_agent.as_deref() == Some(frame.from.as_str())
                            })
                    } else {
                        false
                    };
                    let reject = authority == replies::Authorization::Rejected
                        || (task_update && !assigned_update)
                        || (frame.reply_to.is_some()
                            && authority == replies::Authorization::Unknown
                            && !assigned_update)
                        || (matches!(
                            frame.kind,
                            Kind::Answer
                                | Kind::WorkspaceManifest
                                | Kind::WorkspaceChunk
                                | Kind::WorkspaceApplied
                                | Kind::ArtifactChunk
                        ) && authority != replies::Authorization::Matched);
                    if reject {
                        // Discard the payload but advance the transport cursor, so a forged
                        // archived response cannot pin replay forever.
                        if let Err(error) =
                            acknowledge_delivery(&tx, &state, &relay_server, &frame, relay_cursor)
                                .await
                        {
                            if error.is::<lifecycle::PersistenceFailure>() {
                                return Err(error);
                            }
                            eprintln!("[hub] rejected delivery acknowledgement failed: {error}");
                            break;
                        }
                        continue;
                    }
                    let mut list = agents.lock().await;
                    if !list.contains(&frame.from) && list.len() < 256 {
                        list.push(frame.from.clone());
                    }
                    drop(list);
                    {
                        let mut devices = device_info.lock().await;
                        if devices.contains_key(&frame.from) || devices.len() < 256 {
                            let device = devices.entry(frame.from.clone()).or_insert_with(|| {
                            json!({"device_id": frame.from.clone(), "last_seen_ms": now_ms(), "capabilities": []})
                        });
                            device["last_seen_ms"] = json!(now_ms());
                            if !frame.caps.is_empty() {
                                device["capabilities"] = json!(
                                    frame
                                        .caps
                                        .iter()
                                        .take(32)
                                        .map(|cap| cap.chars().take(128).collect::<String>())
                                        .collect::<Vec<_>>()
                                );
                            }
                            device["last_kind"] = json!(frame.kind);
                        }
                    }
                    if frame.reply_to.is_some()
                        && (settings::remote_settings_write(frame.kind)
                            || matches!(
                                frame.kind,
                                Kind::GetSettingsProfile
                                    | Kind::SyncSettingsProfile
                                    | Kind::ListProviders
                                    | Kind::ListModels
                                    | Kind::EnableModel
                                    | Kind::DisableModel
                                    | Kind::ReorderModel
                            ))
                    {
                        // Administrative replies are not new requests. In particular,
                        // two Hubs must not bounce local-only error replies forever.
                        let _ = tx.acknowledge(&frame).await;
                        continue;
                    }
                    if settings::remote_settings_write(frame.kind) {
                        let _ = tx.reply(&frame, frame.kind, json!({"error":"settings administration is local-only; use guardian-hub settings"})).await;
                        let _ = tx.acknowledge(&frame).await;
                        continue;
                    }
                    if lifecycle::deferred(frame.kind) {
                        match jobs.admit(&relay_server, &frame, relay_cursor)? {
                            lifecycle::Admission::Active => {} // Do not ACK unfinished replay.
                            lifecycle::Admission::Completed(index) => jobs.replay(index, &tx).await,
                            lifecycle::Admission::Busy => {
                                let kind = match frame.kind {
                                    Kind::ArtifactRequest => Kind::ArtifactChunk,
                                    Kind::SyncWorkspace => Kind::SyncWorkspace,
                                    _ => Kind::SideTaskResult,
                                };
                                let _ = tx
                                    .reply(
                                        &frame,
                                        kind,
                                        json!({"error":"Hub background work busy; retry later"}),
                                    )
                                    .await;
                                let _ = tx.acknowledge(&frame).await;
                            }
                            lifecycle::Admission::Accepted => {
                                let (work_tx, work_inbox, work_state, work_brain) =
                                    (tx.clone(), inbox.clone(), state.clone(), brain.clone());
                                let request = frame.clone();
                                let sender = event_sender.clone();
                                jobs.spawn(
                                    relay_server.clone(),
                                    frame,
                                    event_sender.clone(),
                                    event_key,
                                    async move {
                                        deferred_work(
                                            &work_tx,
                                            &work_inbox,
                                            &work_state,
                                            &work_brain,
                                            &sender,
                                            &event_key,
                                            request,
                                            body,
                                        )
                                        .await
                                    },
                                );
                            }
                        }
                        continue;
                    }
                    match frame.kind {
                        Kind::ListDevices => {
                            let devices = device_info
                                .lock()
                                .await
                                .values()
                                .cloned()
                                .collect::<Vec<_>>();
                            let _ = tx
                                .reply(&frame, Kind::ListDevices, json!({"devices": devices}))
                                .await;
                        }
                        Kind::ListModels => {
                            let snapshot = model_store.lock().await.public_metadata();
                            let _ = tx
                                .reply(
                                    &frame,
                                    Kind::ListModels,
                                    serde_json::to_value(snapshot).unwrap_or_else(
                                        |_| json!({"error":"model state unavailable"}),
                                    ),
                                )
                                .await;
                        }
                        Kind::GetSettingsProfile | Kind::SyncSettingsProfile => {
                            let metadata = settings_store.lock().await.public_metadata();
                            let _ = tx.reply(&frame, frame.kind, metadata).await;
                        }
                        Kind::ListProviders => {
                            let metadata = settings_store.lock().await.public_metadata();
                            let _ = tx.reply(&frame, Kind::ListProviders, metadata).await;
                        }
                        Kind::EnableModel | Kind::DisableModel | Kind::ReorderModel => {
                            let response = async {
                                let mut store = model_store.lock().await;
                                match frame.kind {
                                    Kind::EnableModel | Kind::DisableModel => {
                                        let preference = models::ModelPreference {
                                            provider_id: body
                                                .get("provider_id")
                                                .and_then(|value| value.as_str())
                                                .context("model operation requires provider_id")?
                                                .to_string(),
                                            model_id: body
                                                .get("model_id")
                                                .and_then(|value| value.as_str())
                                                .context("model operation requires model_id")?
                                                .to_string(),
                                        };
                                        if frame.kind == Kind::EnableModel {
                                            store.enable(preference)?;
                                        } else {
                                            store.disable(&preference)?;
                                        }
                                    }
                                    Kind::ReorderModel => {
                                        let from = body
                                            .get("from")
                                            .and_then(|value| value.as_u64())
                                            .context("reorder requires from")?
                                            as usize;
                                        let to = body
                                            .get("to")
                                            .and_then(|value| value.as_u64())
                                            .context("reorder requires to")?
                                            as usize;
                                        store.reorder(from, to)?;
                                    }
                                    _ => unreachable!(),
                                }
                                let hierarchy = store.hierarchy().to_vec();
                                brain.reconfigure(&hierarchy);
                                Ok::<_, anyhow::Error>(store.public_metadata())
                            }
                            .await;
                            let payload = response
                                .unwrap_or_else(|error| json!({"error": error.to_string()}));
                            let _ = tx.reply(&frame, frame.kind, payload).await;
                        }
                        Kind::InspectDevice => {
                            let device_id = body
                                .get("device_id")
                                .and_then(|value| value.as_str())
                                .or_else(|| frame.to.strip_prefix("device:"));
                            let device = if let Some(id) = device_id {
                                device_info.lock().await.get(id).cloned()
                            } else {
                                None
                            };
                            let payload = device
                                .map(|device| json!({"device": device}))
                                .unwrap_or_else(|| json!({"error": "device not found"}));
                            let _ = tx.reply(&frame, Kind::InspectDevice, payload).await;
                        }
                        Kind::ListConversations => {
                            let conversations = state.lock().await.conversations();
                            let summaries: Vec<_> = conversations
                                .into_iter()
                                .map(|conversation| {
                                    json!({
                                        "conversation_id": conversation.conversation_id,
                                        "cursor": conversation.next_sequence,
                                        "event_count": conversation.events.len(),
                                    })
                                })
                                .collect();
                            let _ = tx
                                .reply(
                                    &frame,
                                    Kind::ListConversations,
                                    json!({"conversations": summaries}),
                                )
                                .await;
                        }
                        Kind::ListTasks => {
                            let tasks = state.lock().await.tasks();
                            let _ = tx
                                .reply(&frame, Kind::ListTasks, json!({"tasks": tasks}))
                                .await;
                        }
                        Kind::InspectTask => {
                            let task_id = frame.task_id.clone().or_else(|| {
                                body.get("task_id")
                                    .and_then(|value| value.as_str())
                                    .map(|value| TaskId(value.to_string()))
                            });
                            let payload = match task_id {
                                Some(task_id) => state
                                    .lock()
                                    .await
                                    .task(&task_id)
                                    .cloned()
                                    .map(|task| json!({"task": task}))
                                    .unwrap_or_else(|| json!({"error":"task not found"})),
                                None => json!({"error":"task_id is required"}),
                            };
                            let _ = tx.reply(&frame, Kind::InspectTask, payload).await;
                        }
                        Kind::InspectDiagnostics => {
                            let response = async {
                                let task_id = frame
                                    .task_id
                                    .clone()
                                    .or_else(|| {
                                        body.get("task_id")
                                            .and_then(|value| value.as_str())
                                            .map(|value| TaskId(value.to_string()))
                                    })
                                    .context("diagnostics requires task_id")?;
                                let state = state.lock().await;
                                let task =
                                    state.task(&task_id).cloned().context("task not found")?;
                                let conversation = state
                                    .conversation(&task.conversation_id)
                                    .cloned()
                                    .context("conversation not found")?;
                                Ok::<_, anyhow::Error>(json!({
                                    "task": task,
                                    "lease": state.lease(&task_id),
                                    "conversation_cursor": conversation.next_sequence,
                                    "last_event": conversation.events.last(),
                                    "device_id": state.device_id(),
                                }))
                            }
                            .await;
                            let payload = response
                                .unwrap_or_else(|error| json!({"error": error.to_string()}));
                            let _ = tx.reply(&frame, Kind::InspectDiagnostics, payload).await;
                        }
                        Kind::ListArtifacts => {
                            let task_filter = frame.task_id.clone().or_else(|| {
                                body.get("task_id")
                                    .and_then(|value| value.as_str())
                                    .map(|value| TaskId(value.to_string()))
                            });
                            let artifacts: Vec<_> = state
                                .lock()
                                .await
                                .tasks()
                                .into_iter()
                                .filter(|task| {
                                    task_filter.as_ref().is_none_or(|id| &task.task_id == id)
                                })
                                .flat_map(|task| task.artifacts)
                                .collect();
                            let _ = tx
                                .reply(&frame, Kind::ListArtifacts, json!({"artifacts": artifacts}))
                                .await;
                        }
                        Kind::InspectArtifact => {
                            let artifact_id =
                                body.get("artifact_id").and_then(|value| value.as_str());
                            let artifact = state
                                .lock()
                                .await
                                .tasks()
                                .into_iter()
                                .flat_map(|task| task.artifacts)
                                .find(|artifact| {
                                    Some(artifact.artifact_id.0.as_str()) == artifact_id
                                });
                            let payload = artifact
                                .map(|artifact| json!({"artifact": artifact}))
                                .unwrap_or_else(|| json!({"error": "artifact not found"}));
                            let _ = tx.reply(&frame, Kind::InspectArtifact, payload).await;
                        }
                        Kind::SendMessage => {
                            let response = async {
                                let conversation_id = frame
                                    .conversation_id
                                    .clone()
                                    .context("message requires conversation_id")?;
                                let content = body.get("content").cloned().unwrap_or(body.clone());
                                let event = state.lock().await.append(
                                    conversation_id,
                                    event_sender.clone(),
                                    ConversationEventKind::Message,
                                    json!({"sender": frame.from, "content": content}),
                                    frame.task_id.clone(),
                                )?;
                                publish_event(&tx, &event_sender, &event_key, event.clone())
                                    .await?;
                                Ok::<_, anyhow::Error>(serde_json::to_value(event)?)
                            }
                            .await;
                            let payload = lifecycle::response_payload(response)?;
                            let _ = tx.reply(&frame, Kind::SendMessage, payload).await;
                        }
                        Kind::TaskCancel => {
                            let response = async {
                                let task_id = frame
                                    .task_id
                                    .clone()
                                    .or_else(|| {
                                        body.get("task_id")
                                            .and_then(|value| value.as_str())
                                            .map(|value| TaskId(value.to_string()))
                                    })
                                    .context("cancel requires task_id")?;
                                request_cancellation(
                                    &tx,
                                    &state,
                                    &inbox,
                                    &event_sender,
                                    &event_key,
                                    &task_id,
                                )
                                .await
                            }
                            .await;
                            let payload = lifecycle::response_payload(response)?;
                            let _ = tx.reply(&frame, Kind::TaskStatus, payload).await;
                        }
                        Kind::TaskContinue => {
                            let response = async {
                            let previous_id = frame
                                .task_id
                                .clone()
                                .or_else(|| {
                                    body.get("task_id")
                                        .and_then(|value| value.as_str())
                                        .map(|value| TaskId(value.to_string()))
                                })
                                .context("continue requires task_id")?;
                            let (_conversation_id, _agent, previous_session, previous_request) = {
                                let state = state.lock().await;
                                let task = state.task(&previous_id).cloned().context("task not found")?;
                                let agent = task.assigned_agent.clone().context("task has no assigned agent")?;
                                let session = task
                                    .result
                                    .as_ref()
                                    .and_then(|value| value.get("session"))
                                    .and_then(|value| value.as_str())
                                    .map(str::to_string);
                                (task.conversation_id, agent, session, task.request)
                            };
                            let project = body
                                .get("project")
                                .and_then(|value| value.as_str())
                                .or_else(|| previous_request.as_ref().and_then(|value| value.get("project")).and_then(|value| value.as_str()))
                                .context("continue requires project")?;
                            let prompt = body
                                .get("prompt")
                                .and_then(|value| value.as_str())
                                .context("continue requires prompt")?;
                            let tool = body
                                .get("tool")
                                .and_then(|value| value.as_str())
                                .or_else(|| previous_request.as_ref().and_then(|value| value.get("tool")).and_then(|value| value.as_str()))
                                .unwrap_or("claude");
                            let session = body
                                .get("session")
                                .and_then(|value| value.as_str())
                                .map(str::to_string)
                                .or(previous_session);
                            let mut task_body = json!({"project": project, "prompt": prompt, "tool": tool, "parent_task_id": previous_id});
                            if let Some(session) = session {
                                task_body["session"] = json!(session);
                            }
                            let (receipt, created) = state.lock().await.reserve_task_continue(
                                &frame.from, &frame.id, &previous_id, &body, task_body,
                                &event_sender, 60_000,
                            )?;
                            if !created && receipt.dispatched {
                                let current = state.lock().await.task(&receipt.task_id)
                                    .map(|task| task.state).unwrap_or(TaskState::Assigned);
                                return Ok(json!({"task_id": receipt.task_id, "state": current,
                                    "continued_from": previous_id, "duplicate": true}));
                            }
                            let new_task_id = receipt.task_id;
                            let conversation_id = receipt.conversation_id;
                            let agent = receipt.assigned_agent;
                            if created {
                                let event = state.lock().await.append(
                                    conversation_id.clone(),
                                    event_sender.clone(),
                                    ConversationEventKind::TaskState,
                                    json!({"state": TaskState::Assigned, "agent": agent, "continued_from": previous_id}),
                                    Some(new_task_id.clone()),
                                )?;
                                publish_event(&tx, &event_sender, &event_key, event).await?;
                            }
                            let mut draft = gap::Frame::draft(&event_sender, &agent, Kind::TaskSend, &receipt.request)
                                .with_conversation(conversation_id)
                                .with_task(new_task_id.clone());
                            draft.id = receipt.request_frame_id;
                            let task_frame = draft.seal(&event_key)?;
                            let pending = inbox.register(&task_frame, AGENT_TIMEOUT)?;
                            tx.send_frame(task_frame).await?;
                            pending.detach();
                            state.lock().await.mark_continue_dispatched(&frame.from, &frame.id)?;
                            Ok::<_, anyhow::Error>(json!({"task_id": new_task_id, "state": TaskState::Assigned, "continued_from": previous_id}))
                        }
                        .await;
                            let payload = lifecycle::response_payload(response)?;
                            // A continuation creates a child task; its response body and
                            // authenticated task header must identify that same child.
                            let mut reply = gap::Frame::draft(
                                &event_sender,
                                &frame.from,
                                Kind::TaskStatus,
                                &payload,
                            )
                            .with_reply_to(frame.id.clone());
                            reply.conversation_id = frame.conversation_id.clone();
                            reply.task_id = payload
                                .get("task_id")
                                .and_then(|id| id.as_str())
                                .map(|id| TaskId(id.to_string()))
                                .or_else(|| frame.task_id.clone());
                            if let Ok(reply) = reply.seal(&event_key) {
                                let _ = tx.send_frame(reply).await;
                            }
                        }
                        // Accept is just an ack; the Result is what we're waiting on.
                        Kind::Answer | Kind::TaskStatus | Kind::TaskProgress | Kind::TaskResult => {
                            let mut state = state.lock().await;
                            if let Err(e) = deliver_task_reply(&mut state, &inbox, &frame, body) {
                                eprintln!("[hub] apply task frame: {e}");
                                persist_ok = false;
                            }
                        }
                        Kind::WorkspaceManifest
                        | Kind::WorkspaceChunk
                        | Kind::WorkspaceApplied
                        | Kind::ArtifactChunk => {
                            inbox.deliver(&frame, body);
                        }
                        Kind::ConversationEvent => {
                            match serde_json::from_value::<ConversationEvent>(body) {
                                Ok(event) => {
                                    if let Err(e) = state.lock().await.apply(event, &frame.from) {
                                        eprintln!("[hub] apply conversation event: {e}");
                                        persist_ok = false;
                                    }
                                }
                                Err(e) => eprintln!("[hub] malformed conversation event: {e}"),
                            }
                        }
                        Kind::InspectSideTask => {
                            let side_task_id = body
                                .get("side_task_id")
                                .and_then(|value| value.as_str())
                                .map(|value| SideTaskId(value.to_string()));
                            let side_task = if let Some(id) = side_task_id {
                                state.lock().await.side_task(&id).cloned()
                            } else {
                                None
                            };
                            let payload = side_task
                                .map(|side_task| json!({"side_task": side_task}))
                                .unwrap_or_else(|| json!({"error": "side task not found"}));
                            let _ = tx.reply(&frame, Kind::SideTaskResult, payload).await;
                        }
                        Kind::ListSideTasks => {
                            let conversation_filter = frame.conversation_id.clone().or_else(|| {
                                body.get("conversation_id")
                                    .and_then(|value| value.as_str())
                                    .map(|value| ConversationId(value.to_string()))
                            });
                            let side_tasks: Vec<_> = state
                                .lock()
                                .await
                                .side_tasks()
                                .into_iter()
                                .filter(|side| {
                                    conversation_filter
                                        .as_ref()
                                        .is_none_or(|id| &side.conversation_id == id)
                                })
                                .collect();
                            let _ = tx
                                .reply(
                                    &frame,
                                    Kind::SideTaskResult,
                                    json!({"side_tasks": side_tasks}),
                                )
                                .await;
                        }
                        _ => {}
                    }
                    if !persist_ok {
                        anyhow::bail!(
                            "Hub receiver persistence failure; delivery not acknowledged"
                        );
                    }
                    if let Err(error) =
                        acknowledge_delivery(&tx, &state, &relay_server, &received, relay_cursor)
                            .await
                    {
                        if error.is::<lifecycle::PersistenceFailure>() {
                            return Err(error);
                        }
                        eprintln!("[hub] acknowledge {}: {error}", received.id);
                        break;
                    }
                }
                tx.disconnect();
                eprintln!("[hub] relay disconnected; reconnecting");
                // Also back off an authenticated relay that repeatedly closes
                // immediately after ready, not just failed connection attempts.
                if connected_since.elapsed() >= Duration::from_secs(30) {
                    reconnect_delay = Duration::from_millis(250);
                }
                let delay = reconnect_delay;
                reconnect_delay = (reconnect_delay * 2).min(Duration::from_secs(5));
                let connection = async {
                    tokio::time::sleep(delay).await;
                    connect_subscribed(
                        &servers,
                        &event_sender,
                        &event_key,
                        &state,
                        &subscription,
                        true,
                    )
                    .await
                };
                tokio::pin!(connection);
                loop {
                    tokio::select! {
                        biased;
                        completed = jobs.next(), if !jobs.is_empty() => {
                            jobs.finish(completed?, &tx).await;
                        }
                        connected = &mut connection => {
                            let (next_tx, next_rx, next_server) = connected?;
                            tx.install(next_server.clone(), next_tx);
                            rx = next_rx;
                            relay_server = next_server;
                            connected_since = tokio::time::Instant::now();
                            break;
                        }
                    }
                }
            }
        }
    });

    // Discover who's out there and what they hold.
    let discovery = gap::Frame::new(&hub_id, "all", Kind::Ask, &json!({"q": "projects"}), &key)?;
    let discovery_pending = inbox.register(&discovery, DISCOVERY_WAIT)?;
    if let Err(error) = tx.send_frame(discovery).await {
        if !service_mode {
            return Err(error);
        }
        eprintln!("[hub] initial discovery unavailable: {error}");
    }
    tokio::time::sleep(DISCOVERY_WAIT).await;
    let inventory = discovery_pending.discovery_answers();
    drop(discovery_pending);
    if service_mode {
        return receiver.await.context("Hub receiver supervisor panicked")?;
    }

    let mut context = state
        .lock()
        .await
        .conversation(&conversation_id)
        .map(|record| {
            record
                .events
                .iter()
                .map(|event| format!("{}: {}", event.source, event.content))
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();
    context.push_str(&format!("\nUser's goal: {goal}\n"));
    let event = state.lock().await.append(
        conversation_id.clone(),
        hub_id.clone(),
        ConversationEventKind::Message,
        json!({"text": goal}),
        None,
    )?;
    publish_event(&tx, &hub_id, &key, event).await?;
    // Per-project Claude session ids, so repeated work on one project is one
    // continuous conversation rather than a series of amnesiac calls.
    let mut sessions: HashMap<String, String> = HashMap::new();
    {
        let discovered = agents.lock().await;
        context.push_str(&format!("Agents online: {:?}\n", *discovered));
        for body in &inventory {
            if let Some(projects) = body.get("projects") {
                context.push_str(&format!("Projects: {}\n", compact_projects(projects)));
            }
            // Open terminal sessions the model can type into.
            if let Some(terms) = body.get("terminals").and_then(|t| t.as_array())
                && !terms.is_empty()
            {
                let names: Vec<&str> = terms.iter().filter_map(|t| t["name"].as_str()).collect();
                context.push_str(&format!("Open terminals: {}\n", names.join(", ")));
            }
        }
    }

    for step in 1..=MAX_STEPS {
        let decision_result = secretary::decide(&brain, &context).await;
        for attempt in brain.drain_attempts() {
            let _ = attempt.record(&mut *model_store.lock().await);
        }
        let decision = match decision_result {
            Ok(d) => d,
            Err(e) => {
                // Model unreachable or unparseable: say so out loud, don't die silently.
                voice::say("I can't reach a model right now.", voice::Tone::Concerned).await;
                return Err(e);
            }
        };
        println!("[{step}] {} — {}", decision.action, decision.say);

        let known = agents.lock().await.clone();
        let Some((agent, mut task)) = secretary::act(&decision, &known).await else {
            // report / ask / done all end the loop; the spoken line was the point.
            break;
        };

        // Resume the thread we already opened on this project, so step N knows
        // what step N-1 did instead of starting cold.
        if let Some(id) = sessions.get(&decision.project) {
            task["session"] = json!(id);
        }

        let task_id = TaskId::new();
        if !state
            .lock()
            .await
            .acquire_lease(task_id.clone(), hub_id.clone(), 60_000)?
        {
            anyhow::bail!("task {task_id} is coordinated by another active device");
        }
        state.lock().await.record_task(
            task_id.clone(),
            conversation_id.clone(),
            agent.clone(),
            TaskState::Assigned,
            None,
            None,
        )?;
        state
            .lock()
            .await
            .set_task_request(&task_id, task.clone())?;
        let event = state.lock().await.append(
            conversation_id.clone(),
            hub_id.clone(),
            ConversationEventKind::TaskState,
            json!({"state": TaskState::Assigned, "agent": agent}),
            Some(task_id.clone()),
        )?;
        publish_event(&tx, &hub_id, &key, event).await?;
        let frame = gap::Frame::draft(&hub_id, &agent, Kind::TaskSend, &task)
            .with_conversation(conversation_id.clone())
            .with_task(task_id.clone())
            .seal(&key)?;
        let pending = inbox.register(&frame, AGENT_TIMEOUT)?;
        tx.send_frame(frame).await?;
        context.push_str(&format!("\nDelegated to {agent}: {}\n", decision.prompt));

        let task_response = wait_for_task(pending, &state, &task_id, &hub_id, AGENT_TIMEOUT).await;
        let _ = state.lock().await.release_lease(&task_id, &hub_id);
        match task_response {
            Some(result) => {
                if let Some(sid) = result["session"].as_str() {
                    sessions.insert(decision.project.clone(), sid.to_string());
                }
                let shown = match result["output"].as_str() {
                    Some(s) => s.to_string(),
                    None => result.to_string(),
                };
                context.push_str(&format!("Result: {shown}\n"));
                let event = state.lock().await.append(
                    conversation_id.clone(),
                    hub_id.clone(),
                    ConversationEventKind::TaskResult,
                    result.clone(),
                    Some(task_id.clone()),
                )?;
                publish_event(&tx, &hub_id, &key, event).await?;
            }
            None => {
                context.push_str("Result: agent did not respond in time.\n");
                let event = state.lock().await.append(
                    conversation_id.clone(),
                    hub_id.clone(),
                    ConversationEventKind::TaskProgress,
                    json!({"status": "waiting_for_agent"}),
                    Some(task_id.clone()),
                )?;
                publish_event(&tx, &hub_id, &key, event).await?;
            }
        }
    }
    Ok(())
}

async fn connect_subscribed(
    servers: &[String],
    hub_id: &str,
    key: &gap::Key,
    state: &Mutex<state::HubState>,
    conversation: &ConversationId,
    retry: bool,
) -> Result<(gap::Tx, gap::Rx, String)> {
    let mut delay = Duration::from_millis(250);
    loop {
        let attempt = async {
            let (tx, rx, server) = gap::connect_best(servers, hub_id, key, &["hub"]).await?;
            let subscribe =
                gap::Frame::draft(hub_id, "bus", Kind::SubscribeConversation, &json!({}))
                    .with_conversation(conversation.clone())
                    .with_relay_cursor(state.lock().await.relay_cursor(&server, conversation))
                    .seal(key)?;
            tokio::time::timeout(lifecycle::SEND_TIMEOUT, tx.send_frame(subscribe))
                .await
                .context("Hub subscription send timed out")??;
            println!("[{hub_id}] via {server}");
            Ok::<_, anyhow::Error>((tx, rx, server))
        }
        .await;
        match attempt {
            Ok(connection) => return Ok(connection),
            Err(error) if !retry => return Err(error),
            Err(_) => eprintln!("[hub] relay unavailable; retry in {} ms", delay.as_millis()),
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_secs(5));
    }
}

#[allow(clippy::too_many_arguments)]
async fn deferred_work(
    tx: &lifecycle::Sender,
    inbox: &replies::Replies,
    state: &Mutex<state::HubState>,
    brain: &cascade::Cascade,
    event_sender: &str,
    event_key: &gap::Key,
    frame: gap::Frame,
    body: serde_json::Value,
) -> Result<lifecycle::WorkOutput> {
    let result = match frame.kind {
        Kind::ArtifactRequest => {
            let task_id = frame.task_id.clone().or_else(|| {
                body.get("task_id")
                    .and_then(|value| value.as_str())
                    .map(|value| TaskId(value.to_string()))
            });
            let target =
                if let Some(device) = body.get("device_id").and_then(|value| value.as_str()) {
                    device.to_string()
                } else {
                    let state = state.lock().await;
                    task_id
                        .as_ref()
                        .and_then(|id| state.task(id).and_then(|task| task.assigned_agent.clone()))
                        .context("artifact request requires task_id or device_id")?
                };
            let mut request =
                gap::Frame::draft(event_sender, &target, Kind::ArtifactRequest, &body);
            if let Some(task_id) = task_id {
                request = request.with_task(task_id);
            }
            request_frame(tx, inbox, request.seal(event_key)?).await
        }
        Kind::SyncWorkspace => sync_workspace(tx, inbox, event_key, event_sender, &body).await,
        Kind::SideTaskMessage => {
            let side_task_id = body
                .get("side_task_id")
                .and_then(|value| value.as_str())
                .map(|value| SideTaskId(value.to_string()))
                .context("side task message requires side_task_id")?;
            let message = body
                .get("message")
                .cloned()
                .context("side task message requires message")?;
            state
                .lock()
                .await
                .append_side_message(&side_task_id, message.clone())?;
            let side = state
                .lock()
                .await
                .side_task(&side_task_id)
                .cloned()
                .context("side task not found")?;
            let prompt = format!(
                "Inherited context:\n{}\n\nSide-task instruction: {}\n\nNew side-task message: {}",
                side.inherited_context, side.instruction, message
            );
            let answer = brain
            .chat(
                "You are a lightweight local side agent. Work only on this side task and do not discuss unrelated conversation state.",
                &prompt,
            )
            .await?;
            state.lock().await.append_side_message(
                &side_task_id,
                json!({"role": "assistant", "content": answer}),
            )?;
            Ok::<_, anyhow::Error>(json!({
                "side_task_id": side_task_id,
                "accepted": true,
                "response": answer,
            }))
        }
        Kind::SideTaskStart => {
            let conversation_id = frame
                .conversation_id
                .clone()
                .context("side task requires conversation_id")?;
            let instruction = body
                .get("instruction")
                .and_then(|value| value.as_str())
                .context("side task requires instruction")?
                .to_string();
            let side = state
                .lock()
                .await
                .start_side_task(conversation_id, instruction)?;
            let prompt = format!(
                "Inherited context:\n{}\n\nSide-task instruction: {}",
                side.inherited_context, side.instruction
            );
            state.lock().await.append_side_message(
                &side.side_task_id,
                json!({"role": "user", "content": side.instruction.clone()}),
            )?;
            let answer = brain
            .chat(
                "You are a lightweight local side agent. Work only on this side task and do not discuss unrelated conversation state.",
                &prompt,
            )
            .await?;
            state.lock().await.append_side_message(
                &side.side_task_id,
                json!({"role": "assistant", "content": answer.clone()}),
            )?;
            Ok::<_, anyhow::Error>(json!({
                "side_task_id": side.side_task_id,
                "state": side.state,
                "inherited_context": side.inherited_context,
                "response": answer,
            }))
        }
        Kind::SideTaskStop => {
            let side_task_id = body
                .get("side_task_id")
                .and_then(|value| value.as_str())
                .map(|value| SideTaskId(value.to_string()))
                .context("side task stop requires side_task_id")?;
            if let Some(event) = state
                .lock()
                .await
                .side_task_result(&side_task_id, event_sender)?
            {
                return Ok(lifecycle::WorkOutput::SideTaskResult(event));
            }
            let strings = |name: &str| -> Vec<String> {
                body.get(name)
                    .and_then(|value| value.as_array())
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| item.as_str().map(str::to_string))
                            .collect()
                    })
                    .unwrap_or_default()
            };
            let mut conclusions = strings("conclusions");
            let mut file_changes = strings("file_changes");
            let mut artifacts = strings("artifacts");
            let mut unresolved = strings("unresolved");
            if conclusions.is_empty()
                && file_changes.is_empty()
                && artifacts.is_empty()
                && unresolved.is_empty()
            {
                let side = state
                    .lock()
                    .await
                    .side_task(&side_task_id)
                    .cloned()
                    .context("side task not found")?;
                let prompt = format!(
                    "Instruction: {}\nSide-task messages: {}\nReturn JSON with arrays: conclusions, file_changes, artifacts, unresolved.",
                    side.instruction,
                    serde_json::to_string(&side.messages)?
                );
                let summary = brain
                    .chat(
                        "Compact only this side task's work. Do not summarize inherited context.",
                        &prompt,
                    )
                    .await?;
                let parsed: serde_json::Value = serde_json::from_str(&summary).or_else(|_| {
                    let start = summary.find('{').context("side summary has no JSON")?;
                    let end = summary.rfind('}').context("side summary is incomplete")?;
                    if start > end {
                        anyhow::bail!("side summary has malformed JSON braces");
                    }
                    Ok::<_, anyhow::Error>(serde_json::from_str(&summary[start..=end])?)
                })?;
                let read = |name: &str| -> Vec<String> {
                    parsed
                        .get(name)
                        .and_then(|value| value.as_array())
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(|item| item.as_str().map(str::to_string))
                                .collect()
                        })
                        .unwrap_or_default()
                };
                conclusions = read("conclusions");
                file_changes = read("file_changes");
                artifacts = read("artifacts");
                unresolved = read("unresolved");
            }
            let event = state.lock().await.compact_side_task(
                &side_task_id,
                event_sender,
                conclusions,
                file_changes,
                artifacts,
                unresolved,
            )?;
            return Ok(lifecycle::WorkOutput::SideTaskResult(event));
        }
        _ => unreachable!("non-deferred kind"),
    };
    result.map(lifecycle::WorkOutput::Reply)
}

/// Request acceptance is separate from the assigned agent's terminal outcome.
async fn request_cancellation(
    tx: &lifecycle::Sender,
    state: &Mutex<state::HubState>,
    inbox: &replies::Replies,
    hub_id: &str,
    key: &gap::Key,
    task_id: &TaskId,
) -> Result<serde_json::Value> {
    let task = state.lock().await.cancel_task(task_id)?;
    if task.state.is_terminal() {
        return Ok(json!({"task_id": task_id, "state": task.state, "cancellation_pending": false}));
    }
    let forwarded = async {
        let agent = task
            .assigned_agent
            .as_deref()
            .context("task has no assigned agent")?;
        let cancel =
            gap::Frame::draft(hub_id, agent, Kind::TaskCancel, &json!({"task_id":task_id}))
                .with_conversation(task.conversation_id.clone())
                .with_task(task_id.clone())
                .seal(key)?;
        let pending = inbox.register(&cancel, AGENT_TIMEOUT)?;
        tx.send_frame(cancel).await?;
        pending.detach();
        Ok::<_, anyhow::Error>(())
    }
    .await;
    let mut payload = json!({"task_id":task_id, "state":task.state,
        "cancellation_pending":true, "cancellation_requested_at_ms":task.cancellation_requested_at_ms,
        "retryable":true});
    if let Err(error) = forwarded {
        payload["error"] = json!(error.to_string());
    }
    Ok(payload)
}

async fn acknowledge_delivery(
    tx: &lifecycle::Sender,
    state: &Mutex<state::HubState>,
    server: &str,
    frame: &gap::Frame,
    relay_cursor: Option<u64>,
) -> Result<()> {
    if let (Some(conversation), Some(cursor)) = (&frame.conversation_id, relay_cursor) {
        state
            .lock()
            .await
            .record_relay_cursor(server, conversation, cursor)
            .map_err(lifecycle::PersistenceFailure::from)?;
    }
    if frame.kind != Kind::DeliveryAck {
        tx.acknowledge(frame).await?;
    }
    Ok(())
}

async fn publish_event(
    tx: &lifecycle::Sender,
    hub_id: &str,
    key: &gap::Key,
    event: ConversationEvent,
) -> Result<()> {
    tx.send_frame(lifecycle::event_frame(hub_id, key, &event)?)
        .await
}

/// A reply rejected by durable projection must never reach a result consumer.
fn deliver_task_reply(
    state: &mut state::HubState,
    inbox: &replies::Replies,
    frame: &gap::Frame,
    body: serde_json::Value,
) -> Result<()> {
    let kind = match frame.kind {
        Kind::TaskStatus => Some(ConversationEventKind::TaskState),
        Kind::TaskProgress => Some(ConversationEventKind::TaskProgress),
        Kind::TaskResult => Some(ConversationEventKind::TaskResult),
        _ => None,
    };
    if let Some(kind) = kind {
        let Some(conversation) = frame.conversation_id.clone() else {
            return Ok(());
        };
        if !state.apply_task_frame(
            frame.id.clone(),
            conversation,
            frame.task_id.clone(),
            frame.sequence.unwrap_or(0),
            frame.from.clone(),
            kind,
            body.clone(),
        )? {
            return Ok(());
        }
    }
    inbox.deliver(frame, body);
    Ok(())
}

async fn wait_for_task(
    mut pending: replies::PendingReply,
    state: &Arc<Mutex<state::HubState>>,
    task_id: &TaskId,
    owner_device_id: &str,
    timeout: Duration,
) -> Option<serde_json::Value> {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut next_renewal = tokio::time::Instant::now() + Duration::from_secs(20);
    while tokio::time::Instant::now() < deadline {
        if let Some(value) = pending.try_take() {
            return Some(value);
        }
        if tokio::time::Instant::now() >= next_renewal {
            match state
                .lock()
                .await
                .renew_lease(task_id, owner_device_id, 60_000)
            {
                Ok(true) => {}
                Ok(false) | Err(_) => return None,
            }
            next_renewal = tokio::time::Instant::now() + Duration::from_secs(20);
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    None
}

async fn sync_workspace(
    tx: &lifecycle::Sender,
    inbox: &replies::Replies,
    key: &gap::Key,
    hub_id: &str,
    body: &serde_json::Value,
) -> Result<serde_json::Value> {
    transfer_workspace(key, hub_id, body, |frame| request_frame(tx, inbox, frame)).await
}

async fn transfer_workspace<Reply: Future<Output = Result<serde_json::Value>>>(
    key: &gap::Key,
    hub_id: &str,
    body: &serde_json::Value,
    mut exchange: impl FnMut(gap::Frame) -> Reply,
) -> Result<serde_json::Value> {
    let source = body
        .get("source_device")
        .and_then(|value| value.as_str())
        .context("workspace sync requires source_device")?;
    let target = body
        .get("target_device")
        .and_then(|value| value.as_str())
        .context("workspace sync requires target_device")?;
    let project = body
        .get("project")
        .and_then(|value| value.as_str())
        .context("workspace sync requires project")?;
    let workspace_id = body
        .get("workspace_id")
        .and_then(|value| value.as_str())
        .context("workspace sync requires workspace_id")?;

    let manifest_body = json!({"workspace_id": workspace_id, "project": project});
    let manifest_frame =
        gap::Frame::new(hub_id, source, Kind::WorkspaceManifest, &manifest_body, key)?;
    let manifest_value = exchange(manifest_frame).await?;
    let manifest: WorkspaceManifest = serde_json::from_value(manifest_value)
        .context("source returned invalid workspace manifest")?;
    if manifest.workspace_id.0 != workspace_id {
        anyhow::bail!("source returned a different workspace manifest");
    }
    let base_hashes = body.get("base_hashes").and_then(|value| value.as_object());
    let mut transferred_files = 0u64;
    let mut transferred_bytes = 0u64;
    for file in &manifest.files {
        let mut offset = 0u64;
        // Even an empty file needs one verified chunk and target acknowledgement.
        loop {
            let request_body = json!({
                "workspace_id": workspace_id,
                "project": project,
                "path": file.path,
                "offset": offset,
                "chunk_size": 1024 * 1024,
            });
            let request =
                gap::Frame::new(hub_id, source, Kind::WorkspaceRequest, &request_body, key)?;
            let value = exchange(request).await?;
            let chunk: WorkspaceChunk =
                serde_json::from_value(value).context("source returned invalid workspace chunk")?;
            let bytes = B64
                .decode(&chunk.data_base64)
                .context("invalid workspace chunk encoding")?;
            let next = chunk
                .offset
                .checked_add(bytes.len() as u64)
                .context("workspace chunk offset overflow")?;
            if chunk.offset != offset || next > file.size || (file.size != 0 && next <= offset) {
                anyhow::bail!("source returned non-advancing workspace chunk");
            }
            use sha2::{Digest, Sha256};
            if chunk.workspace_id != manifest.workspace_id
                || chunk.path != file.path
                || chunk.total_size != file.size
                || chunk.content_sha256 != file.sha256
                || chunk.chunk_sha256 != format!("{:x}", Sha256::digest(&bytes))
                || (file.size == 0 && chunk.content_sha256 != chunk.chunk_sha256)
            {
                anyhow::bail!("source returned invalid or changed workspace chunk");
            }
            let expected_base_hash = base_hashes
                .and_then(|hashes| hashes.get(&file.path))
                .and_then(|value| value.as_str());
            let apply_body = json!({
                "project": project,
                "chunk": chunk,
                "expected_base_hash": expected_base_hash,
            });
            let apply = gap::Frame::new(hub_id, target, Kind::WorkspaceApplied, &apply_body, key)?;
            let receipt: gap::WorkspaceApplyReceipt = serde_json::from_value(
                exchange(apply).await?,
            )
            .context("target did not confirm workspace application; upgrade the target agent")?;
            if receipt.workspace_id != manifest.workspace_id
                || receipt.path != file.path
                || receipt.total_size != file.size
                || receipt.content_sha256 != file.sha256
            {
                anyhow::bail!("target workspace receipt does not match manifest");
            }
            offset = next;
            transferred_bytes = transferred_bytes.saturating_add(bytes.len() as u64);
            if receipt.committed {
                break;
            }
            if offset == file.size {
                anyhow::bail!("target staged but did not commit workspace file");
            }
        }
        transferred_files += 1;
    }
    for deleted_path in &manifest.deleted_paths {
        let expected_base_hash = base_hashes
            .and_then(|hashes| hashes.get(deleted_path))
            .and_then(|value| value.as_str());
        let apply_body = json!({
            "project": project,
            "deleted_path": deleted_path,
            "expected_base_hash": expected_base_hash,
        });
        let apply = gap::Frame::new(hub_id, target, Kind::WorkspaceApplied, &apply_body, key)?;
        exchange(apply).await?;
    }
    Ok(json!({
        "workspace_id": workspace_id,
        "source_device": source,
        "target_device": target,
        "files": transferred_files,
        "bytes": transferred_bytes,
        "deleted": manifest.deleted_paths.len(),
    }))
}

async fn request_frame(
    tx: &lifecycle::Sender,
    inbox: &replies::Replies,
    frame: gap::Frame,
) -> Result<serde_json::Value> {
    let pending = inbox.register(&frame, Duration::from_secs(120))?;
    tx.send_frame(frame).await?;
    let response = pending.receive().await.context("peer request timed out")?;
    if let Some(error) = response.get("error").and_then(|value| value.as_str()) {
        anyhow::bail!("workspace request failed: {error}");
    }
    Ok(response)
}

/// Keep the prompt small but useful: the model picks projects by what they *do*,
/// so include the summary and drop the timestamps.
fn compact_projects(projects: &serde_json::Value) -> String {
    projects
        .as_array()
        .map(|a| {
            a.iter()
                .filter(|p| p["exists"].as_bool().unwrap_or(false))
                .take(40)
                .map(|p| {
                    let name = p["name"].as_str().unwrap_or("?");
                    let tools = p["tools"].as_str().unwrap_or("");
                    match p["summary"].as_str().filter(|s| !s.is_empty()) {
                        Some(s) => format!("\n  {name} [{tools}] — {s}"),
                        None => format!("\n  {name} [{tools}]"),
                    }
                })
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default()
}

fn load_config() -> Result<Config> {
    let path = std::env::var("GUARDIAN_HUB_CONFIG")
        .map(Into::into)
        .unwrap_or_else(|_| {
            std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default())
                .join(".guardian/hub.toml")
        });
    let text = std::fs::read_to_string(&path)
        .with_context(|| format!("no config at {}", path.display()))?;
    let config: Config =
        toml::from_str(&text).map_err(|_| anyhow::anyhow!("invalid Hub configuration"))?;
    for provider in &config.providers {
        endpoint::provider_base(&provider.base_url, provider.allow_insecure_loopback)?;
    }
    Ok(config)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

#[cfg(test)]
mod workspace_tests;

#[cfg(test)]
mod reply_projection_tests {
    use super::*;

    #[tokio::test]
    async fn cancellation_forwarding_errors_preserve_pending_intent_and_actual_state() -> Result<()>
    {
        for full_registry in [false, true] {
            let root = std::env::temp_dir()
                .join(format!("guardian-cancel-forward-{}", uuid::Uuid::new_v4()));
            gap::ensure_private_dir(&root)?;
            let path = root.join("state.json");
            let mut store = state::HubState::open(&path)?;
            let task = TaskId::new();
            let conversation = ConversationId::new();
            store.record_task(
                task.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Running,
                None,
                None,
            )?;
            let state = Mutex::new(store);
            let inbox = replies::Replies::default();
            if full_registry {
                for _ in 0..128 {
                    let request =
                        gap::Frame::new("hub", "agent", Kind::TaskCancel, &json!({}), &[7; 32])?;
                    inbox.register(&request, AGENT_TIMEOUT)?.detach();
                }
            }
            let tx = lifecycle::Sender::disconnected_for_test("hub", [7; 32]);
            let response =
                request_cancellation(&tx, &state, &inbox, "hub", &[7; 32], &task).await?;
            assert_eq!(response["state"], "running");
            assert_eq!(response["cancellation_pending"], true);
            assert_eq!(response["retryable"], true);
            assert!(response["error"].is_string());
            let reopened = state::HubState::open(&path)?;
            let pending = reopened.task(&task).unwrap();
            assert_eq!(pending.state, TaskState::Running);
            assert!(pending.cancellation_requested_at_ms.is_some());
            // A genuine completion can win while cancellation delivery is uncertain.
            assert!(state.lock().await.apply_task_frame(
                "finished".into(),
                conversation,
                Some(task.clone()),
                1,
                "agent".into(),
                ConversationEventKind::TaskResult,
                json!({"ok":true})
            )?);
            let completed =
                request_cancellation(&tx, &state, &inbox, "hub", &[7; 32], &task).await?;
            assert_eq!(completed["state"], "completed");
            assert_eq!(completed["cancellation_pending"], false);
            assert!(completed.get("error").is_none());
            assert!(
                state
                    .lock()
                    .await
                    .task(&task)
                    .unwrap()
                    .cancellation_requested_at_ms
                    .is_none()
            );
            drop(state);
            std::fs::remove_dir_all(root)?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn rejected_result_never_consumes_waiter_and_late_assignment_still_projects() -> Result<()>
    {
        let root = std::env::temp_dir().join(format!(
            "guardian-reply-projection-{}",
            uuid::Uuid::new_v4()
        ));
        gap::ensure_private_dir(&root)?;
        let path = root.join("state.json");
        let mut state = state::HubState::open(&path)?;
        for cancelled in [false, true] {
            let conversation = ConversationId::new();
            let task = TaskId::new();
            state.record_task(
                task.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Running,
                None,
                None,
            )?;
            let request = gap::Frame::draft("hub", "agent", Kind::TaskSend, &json!({}))
                .with_conversation(conversation)
                .with_task(task.clone())
                .seal(&[7; 32])?;
            let inbox = replies::Replies::default();
            let mut pending = inbox.register(&request, Duration::from_secs(5))?;
            if cancelled {
                state.cancel_task(&task)?;
                assert!(state.apply_task_frame(
                    uuid::Uuid::new_v4().to_string(),
                    state.task(&task).unwrap().conversation_id.clone(),
                    Some(task.clone()),
                    1,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"cancelled"})
                )?);
            }
            let body = json!({"ok":true,"output":"honest"});
            let response = request.reply("agent", Kind::TaskResult, &body, &[7; 32])?;
            deliver_task_reply(&mut state, &inbox, &response, body.clone())?;
            if cancelled {
                assert!(pending.try_take().is_none());
                assert_eq!(state.task(&task).unwrap().state, TaskState::Cancelled);
                assert!(state.task(&task).unwrap().result.is_none());
            } else {
                assert_eq!(pending.try_take(), Some(body));
            }
        }
        // An expired detached continuation has no consumer authority but its
        // assigned agent can still update durable state.
        let conversation = ConversationId::new();
        let task = TaskId::new();
        state.record_task(
            task.clone(),
            conversation.clone(),
            "agent".into(),
            TaskState::Running,
            None,
            None,
        )?;
        let request = gap::Frame::draft("hub", "agent", Kind::TaskSend, &json!({}))
            .with_conversation(conversation)
            .with_task(task.clone())
            .seal(&[7; 32])?;
        let inbox = replies::Replies::default();
        inbox.register(&request, Duration::ZERO)?.detach();
        let body = json!({"ok":true,"output":"late"});
        let response = request.reply("agent", Kind::TaskResult, &body, &[7; 32])?;
        assert_eq!(
            inbox.authorize(&response, &body),
            replies::Authorization::Unknown
        );
        deliver_task_reply(&mut state, &inbox, &response, body.clone())?;
        assert_eq!(state.task(&task).unwrap().result.as_ref(), Some(&body));
        drop(state);
        std::fs::remove_dir_all(root)?;
        Ok(())
    }
}
