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
mod models;
mod proxy;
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
    let arg: String = std::env::args().skip(1).collect::<Vec<_>>().join(" ");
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
    let config = load_config()?;
    let providers = config.providers.clone();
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
    let settings_path = std::env::var("GUARDIAN_SETTINGS_PROFILE")
        .map(Into::into)
        .unwrap_or_else(|_| {
            std::path::PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
                .join(".guardian/settings-profile.json")
        });
    let mut settings_store = settings::SettingsStore::open(settings_path)?;
    // Import legacy TOML entries once so the settings UI immediately reflects
    // the provider configuration already used by the Hub.
    if settings_store.snapshot().providers.is_empty() {
        for provider in &config.providers {
            let _ = settings_store.create_provider(settings::ProviderRecord {
                id: provider.id.clone(),
                kind: settings::ProviderKind::Api,
                adapter: "openai_compatible".into(),
                display_name: provider.id.clone(),
                endpoint: provider.base_url.clone(),
                paused: false,
                credential_ref: provider.api_key_env.clone().unwrap_or_default(),
                last_refresh_ms: 0,
            });
        }
    }
    let settings_store = Arc::new(Mutex::new(settings_store));
    let hierarchy = model_store.lock().await.hierarchy().to_vec();
    let brain = Arc::new(
        cascade::Cascade::ranked(config.providers, &hierarchy)
            .with_proxy(proxy_url)
            .with_fallback_proxy(fallback_proxy_url),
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

    let (tx, mut rx, server) =
        gap::connect_best(&gap::servers_from_env(), &hub_id, &key, &["hub"]).await?;
    println!("[{hub_id}] via {server}");
    let subscribe = gap::Frame::new(
        &hub_id,
        "bus",
        Kind::SubscribeConversation,
        &json!({}),
        &key,
    )?
    .with_conversation(conversation_id.clone())
    .with_sequence(state.lock().await.cursor(&conversation_id));
    tx.send_frame(subscribe).await?;

    // Inbound frames land here; the main loop waits on them by reply_to id.
    let inbox: Arc<Mutex<HashMap<String, serde_json::Value>>> = Default::default();
    let agents: Arc<Mutex<Vec<String>>> = Default::default();
    let device_info: Arc<Mutex<HashMap<String, serde_json::Value>>> = Default::default();
    tokio::spawn({
        let (
            inbox,
            agents,
            device_info,
            state,
            brain,
            model_store,
            providers,
            settings_store,
            passphrase,
        ) = (
            inbox.clone(),
            agents.clone(),
            device_info.clone(),
            state.clone(),
            brain.clone(),
            model_store.clone(),
            providers.clone(),
            settings_store.clone(),
            passphrase.clone(),
        );
        let tx = tx.clone();
        let event_key = key;
        let event_sender = hub_id.clone();
        async move {
            while let Some(Ok((frame, body))) = rx.next().await {
                let received = frame.clone();
                let mut list = agents.lock().await;
                if !list.contains(&frame.from) {
                    list.push(frame.from.clone());
                }
                drop(list);
                {
                    let mut devices = device_info.lock().await;
                    let device = devices.entry(frame.from.clone()).or_insert_with(|| {
                        json!({"device_id": frame.from.clone(), "last_seen_ms": now_ms(), "capabilities": []})
                    });
                    device["last_seen_ms"] = json!(now_ms());
                    if !frame.caps.is_empty() {
                        device["capabilities"] = json!(frame.caps.clone());
                    }
                    device["last_kind"] = json!(frame.kind);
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
                        let snapshot = model_store.lock().await.snapshot();
                        let _ = tx
                            .reply(
                                &frame,
                                Kind::ListModels,
                                serde_json::to_value(snapshot)
                                    .unwrap_or_else(|_| json!({"error":"model state unavailable"})),
                            )
                            .await;
                    }
                    Kind::GetSettingsProfile | Kind::SyncSettingsProfile => {
                        let profile = settings_store.lock().await.snapshot();
                        let _ = tx
                            .reply(
                                &frame,
                                frame.kind,
                                serde_json::to_value(profile).unwrap_or_else(
                                    |_| json!({"error":"settings profile unavailable"}),
                                ),
                            )
                            .await;
                    }
                    Kind::PutSettingsProfile => {
                        let result =
                            match serde_json::from_value::<settings::SettingsProfile>(body.clone())
                                .context("settings profile must be valid JSON")
                            {
                                Ok(profile) => settings_store.lock().await.replace(profile),
                                Err(error) => Err(error),
                            };
                        let payload = result
                            .map(|profile| {
                                serde_json::to_value(profile).unwrap_or_else(|_| json!({}))
                            })
                            .unwrap_or_else(|error| json!({"error": error.to_string()}));
                        let _ = tx.reply(&frame, Kind::PutSettingsProfile, payload).await;
                    }
                    Kind::ListProviders => {
                        let profile = settings_store.lock().await.snapshot();
                        let _ = tx.reply(&frame, Kind::ListProviders, json!({"providers": profile.providers, "revision": profile.revision})).await;
                    }
                    Kind::CreateProvider | Kind::UpdateProvider => {
                        let result =
                            match serde_json::from_value::<settings::ProviderRecord>(body.clone())
                                .context("provider must be valid JSON")
                            {
                                Ok(provider) => {
                                    let mut store = settings_store.lock().await;
                                    if frame.kind == Kind::CreateProvider {
                                        store.create_provider(provider)
                                    } else {
                                        store.update_provider(provider)
                                    }
                                }
                                Err(error) => Err(error),
                            };
                        let payload = result
                            .map(|profile| {
                                serde_json::to_value(profile).unwrap_or_else(|_| json!({}))
                            })
                            .unwrap_or_else(|error| json!({"error": error.to_string()}));
                        let _ = tx.reply(&frame, frame.kind, payload).await;
                    }
                    Kind::PauseProvider => {
                        let result = async {
                            let id = body
                                .get("id")
                                .and_then(|value| value.as_str())
                                .context("pause provider requires id")?;
                            let paused = body
                                .get("paused")
                                .and_then(|value| value.as_bool())
                                .unwrap_or(true);
                            settings_store.lock().await.pause_provider(id, paused)
                        }
                        .await;
                        let payload = result
                            .map(|profile| {
                                serde_json::to_value(profile).unwrap_or_else(|_| json!({}))
                            })
                            .unwrap_or_else(|error| json!({"error": error.to_string()}));
                        let _ = tx.reply(&frame, Kind::PauseProvider, payload).await;
                    }
                    Kind::DeleteProvider => {
                        let result = async {
                            let id = body
                                .get("id")
                                .and_then(|value| value.as_str())
                                .context("delete provider requires id")?;
                            settings_store.lock().await.delete_provider(id)
                        }
                        .await;
                        let payload = result
                            .map(|profile| {
                                serde_json::to_value(profile).unwrap_or_else(|_| json!({}))
                            })
                            .unwrap_or_else(|error| json!({"error": error.to_string()}));
                        let _ = tx.reply(&frame, Kind::DeleteProvider, payload).await;
                    }
                    Kind::TestProvider => {
                        let endpoint = body
                            .get("endpoint")
                            .and_then(|value| value.as_str())
                            .unwrap_or_default();
                        let payload = if endpoint.starts_with("https://")
                            || endpoint.starts_with("http://")
                        {
                            json!({"ok":true,"message":"endpoint syntax accepted; authenticate before model refresh"})
                        } else {
                            json!({"ok":false,"error":"provider endpoint must be http(s)"})
                        };
                        let _ = tx.reply(&frame, Kind::TestProvider, payload).await;
                    }
                    Kind::ProviderAuthStart
                    | Kind::ProviderAuthPoll
                    | Kind::ProviderAuthDisconnect => {
                        let _ = tx.reply(&frame, frame.kind, json!({"error":"subscription adapter not configured on this hub","adapter":body.get("adapter")})).await;
                    }
                    Kind::RefreshModels => {
                        let response = async {
                            let mut refreshed = Vec::new();
                            let mut failures = Vec::new();
                            let profile = settings_store.lock().await.snapshot();
                            let secrets = settings::decrypt_secrets(&profile, &passphrase)
                                .unwrap_or_else(|error| {
                                    eprintln!("[settings] could not decrypt credentials: {error}");
                                    Default::default()
                                });
                            let configured: Vec<cascade::Provider> = profile
                                .providers
                                .iter()
                                .filter(|provider| !provider.paused && !provider.endpoint.trim().is_empty())
                                .map(|provider| cascade::Provider {
                                    id: provider.id.clone(),
                                    base_url: provider.endpoint.clone(),
                                    models: Vec::new(),
                                    api_key_env: None,
                                    api_key: secrets.get(&provider.id).cloned(),
                                })
                                .collect();
                            let discovery_providers = if configured.is_empty() { &providers } else { &configured };
                            let mut store = model_store.lock().await;
                            for provider in discovery_providers {
                                match cascade::Cascade::discover_models(provider).await {
                                    Ok(models) => {
                                        let timestamp = now_ms();
                                        store.refresh(models::ProviderCatalog {
                                            provider_id: provider.id.clone(),
                                            display_name: provider.id.clone(),
                                            api_type: "openai_chat_completions".into(),
                                            endpoint: provider.base_url.clone(),
                                            discovered_models: models.clone(),
                                            last_refresh_ms: timestamp,
                                        })?;
                                        if configured.iter().any(|configured| configured.id == provider.id) {
                                            settings_store.lock().await.mark_refreshed(&provider.id, timestamp)?;
                                        }
                                        refreshed.push(provider.id.clone());
                                    }
                                    Err(error) => failures.push(json!({"provider": provider.id, "error": error.to_string()})),
                                }
                            }
                            Ok::<_, anyhow::Error>(json!({
                                "refreshed": refreshed,
                                "failures": failures,
                                "models": store.snapshot(),
                            }))
                        }
                        .await;
                        let payload =
                            response.unwrap_or_else(|error| json!({"error": error.to_string()}));
                        let _ = tx.reply(&frame, Kind::RefreshModels, payload).await;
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
                            Ok::<_, anyhow::Error>(serde_json::to_value(store.snapshot())?)
                        }
                        .await;
                        let payload =
                            response.unwrap_or_else(|error| json!({"error": error.to_string()}));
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
                            let task = state.task(&task_id).cloned().context("task not found")?;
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
                        let payload =
                            response.unwrap_or_else(|error| json!({"error": error.to_string()}));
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
                        let artifact_id = body.get("artifact_id").and_then(|value| value.as_str());
                        let artifact = state
                            .lock()
                            .await
                            .tasks()
                            .into_iter()
                            .flat_map(|task| task.artifacts)
                            .find(|artifact| Some(artifact.artifact_id.0.as_str()) == artifact_id);
                        let payload = artifact
                            .map(|artifact| json!({"artifact": artifact}))
                            .unwrap_or_else(|| json!({"error": "artifact not found"}));
                        let _ = tx.reply(&frame, Kind::InspectArtifact, payload).await;
                    }
                    Kind::ArtifactRequest => {
                        let response = async {
                            let task_id = frame.task_id.clone().or_else(|| {
                                body.get("task_id")
                                    .and_then(|value| value.as_str())
                                    .map(|value| TaskId(value.to_string()))
                            });
                            let target = if let Some(device) =
                                body.get("device_id").and_then(|value| value.as_str())
                            {
                                device.to_string()
                            } else {
                                let assigned = if let Some(id) = task_id.as_ref() {
                                    state
                                        .lock()
                                        .await
                                        .task(id)
                                        .and_then(|task| task.assigned_agent.clone())
                                } else {
                                    None
                                };
                                assigned
                                    .context("artifact request requires task_id or device_id")?
                            };
                            let mut request = gap::Frame::new(
                                &event_sender,
                                &target,
                                Kind::ArtifactRequest,
                                &body,
                                &event_key,
                            )?;
                            if let Some(task_id) = task_id {
                                request = request.with_task(task_id);
                            }
                            request_frame(&tx, &inbox, request).await
                        }
                        .await;
                        let payload =
                            response.unwrap_or_else(|error| json!({"error": error.to_string()}));
                        let _ = tx.reply(&frame, Kind::ArtifactChunk, payload).await;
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
                                frame.from.clone(),
                                ConversationEventKind::Message,
                                content,
                                frame.task_id.clone(),
                            )?;
                            publish_event(&tx, &event_sender, &event_key, event.clone()).await?;
                            Ok::<_, anyhow::Error>(serde_json::to_value(event)?)
                        }
                        .await;
                        match response {
                            Ok(payload) => {
                                let _ = tx.reply(&frame, Kind::ConversationEvent, payload).await;
                            }
                            Err(error) => {
                                let _ = tx
                                    .reply(
                                        &frame,
                                        Kind::ConversationEvent,
                                        json!({"error": error.to_string()}),
                                    )
                                    .await;
                            }
                        }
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
                            let agent = state.lock().await.cancel_task(&task_id)?;
                            if let Some(agent) = agent {
                                let cancel = gap::Frame::new(
                                    &event_sender,
                                    &agent,
                                    Kind::TaskCancel,
                                    &json!({"task_id": task_id}),
                                    &event_key,
                                )?
                                .with_task(task_id.clone());
                                tx.send_frame(cancel).await?;
                            }
                            Ok::<_, anyhow::Error>(
                                json!({"task_id": task_id, "state": TaskState::Cancelled}),
                            )
                        }
                        .await;
                        match response {
                            Ok(payload) => {
                                let _ = tx.reply(&frame, Kind::TaskStatus, payload).await;
                            }
                            Err(error) => {
                                let _ = tx
                                    .reply(
                                        &frame,
                                        Kind::TaskStatus,
                                        json!({"error": error.to_string()}),
                                    )
                                    .await;
                            }
                        }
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
                            let (conversation_id, agent, previous_session, previous_request) = {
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
                            let new_task_id = TaskId::new();
                            state
                                .lock()
                                .await
                                .acquire_lease(new_task_id.clone(), event_sender.clone(), 60_000)?;
                            let mut task_body = json!({"project": project, "prompt": prompt, "tool": tool, "parent_task_id": previous_id});
                            if let Some(session) = session {
                                task_body["session"] = json!(session);
                            }
                            state.lock().await.record_task(
                                new_task_id.clone(),
                                conversation_id.clone(),
                                agent.clone(),
                                TaskState::Assigned,
                                None,
                                None,
                            )?;
                            state
                                .lock()
                                .await
                                .set_task_request(&new_task_id, task_body.clone())?;
                            let event = state.lock().await.append(
                                conversation_id.clone(),
                                event_sender.clone(),
                                ConversationEventKind::TaskState,
                                json!({"state": TaskState::Assigned, "agent": agent, "continued_from": previous_id}),
                                Some(new_task_id.clone()),
                            )?;
                            publish_event(&tx, &event_sender, &event_key, event).await?;
                            let task_frame = gap::Frame::new(&event_sender, &agent, Kind::TaskSend, &task_body, &event_key)?
                                .with_conversation(conversation_id)
                                .with_task(new_task_id.clone());
                            tx.send_frame(task_frame).await?;
                            Ok::<_, anyhow::Error>(json!({"task_id": new_task_id, "state": TaskState::Assigned, "continued_from": previous_id}))
                        }
                        .await;
                        let payload =
                            response.unwrap_or_else(|error| json!({"error": error.to_string()}));
                        let _ = tx.reply(&frame, Kind::TaskStatus, payload).await;
                    }
                    // Accept is just an ack; the Result is what we're waiting on.
                    Kind::Answer | Kind::TaskStatus | Kind::TaskProgress | Kind::TaskResult => {
                        if let (Some(conversation_id), Some(kind)) = (
                            frame.conversation_id.clone(),
                            match frame.kind {
                                Kind::TaskStatus => Some(ConversationEventKind::TaskState),
                                Kind::TaskProgress => Some(ConversationEventKind::TaskProgress),
                                Kind::TaskResult => Some(ConversationEventKind::TaskResult),
                                _ => None,
                            },
                        ) && let Err(e) = state.lock().await.apply_task_frame(
                            frame.id.clone(),
                            conversation_id,
                            frame.task_id.clone(),
                            frame.sequence.unwrap_or(0),
                            frame.from.clone(),
                            kind,
                            body.clone(),
                        ) {
                            eprintln!("[hub] apply task frame: {e}");
                        }
                        if let Some(id) = frame.reply_to {
                            inbox.lock().await.insert(id, body);
                        }
                    }
                    Kind::WorkspaceManifest
                    | Kind::WorkspaceChunk
                    | Kind::WorkspaceApplied
                    | Kind::ArtifactChunk => {
                        if let Some(id) = frame.reply_to {
                            inbox.lock().await.insert(id, body);
                        }
                    }
                    Kind::SyncWorkspace => {
                        let request = frame.clone();
                        let body = body.clone();
                        let tx = tx.clone();
                        let inbox = inbox.clone();
                        let key = event_key;
                        let hub_id = event_sender.clone();
                        tokio::spawn(async move {
                            let result = sync_workspace(&tx, &inbox, &key, &hub_id, &body).await;
                            let payload =
                                result.unwrap_or_else(|error| json!({"error": error.to_string()}));
                            let _ = tx.reply(&request, Kind::SyncWorkspace, payload).await;
                        });
                    }
                    Kind::ConversationEvent => {
                        match serde_json::from_value::<ConversationEvent>(body) {
                            Ok(event) => {
                                if let Err(e) = state.lock().await.apply(event) {
                                    eprintln!("[hub] apply conversation event: {e}");
                                }
                            }
                            Err(e) => eprintln!("[hub] malformed conversation event: {e}"),
                        }
                    }
                    Kind::SideTaskMessage => {
                        let response = async {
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
                        .await;
                        let payload =
                            response.unwrap_or_else(|error| json!({"error": error.to_string()}));
                        let _ = tx.reply(&frame, Kind::SideTaskResult, payload).await;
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
                    Kind::SideTaskStart => {
                        let response = async {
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
                        .await;
                        match response {
                            Ok(payload) => {
                                let _ = tx.reply(&frame, Kind::SideTaskResult, payload).await;
                            }
                            Err(error) => {
                                let _ = tx
                                    .reply(
                                        &frame,
                                        Kind::SideTaskResult,
                                        json!({"error": error.to_string()}),
                                    )
                                    .await;
                            }
                        }
                    }
                    Kind::SideTaskStop => {
                        let response = async {
                            let side_task_id = body
                                .get("side_task_id")
                                .and_then(|value| value.as_str())
                                .map(|value| SideTaskId(value.to_string()))
                                .context("side task stop requires side_task_id")?;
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
                                let parsed: serde_json::Value = serde_json::from_str(&summary)
                                    .or_else(|_| {
                                        let start = summary.find('{').context("side summary has no JSON")?;
                                        let end = summary.rfind('}').context("side summary is incomplete")?;
                                        Ok::<_, anyhow::Error>(serde_json::from_str(&summary[start..=end])?)
                                    })?;
                                let read = |name: &str| -> Vec<String> {
                                    parsed
                                        .get(name)
                                        .and_then(|value| value.as_array())
                                        .map(|items| items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect())
                                        .unwrap_or_default()
                                };
                                conclusions = read("conclusions");
                                file_changes = read("file_changes");
                                artifacts = read("artifacts");
                                unresolved = read("unresolved");
                            }
                            let event = state.lock().await.compact_side_task(
                                &side_task_id,
                                conclusions,
                                file_changes,
                                artifacts,
                                unresolved,
                            )?;
                            publish_event(&tx, &event_sender, &event_key, event.clone()).await?;
                            Ok::<_, anyhow::Error>(serde_json::to_value(event)?)
                        }
                        .await;
                        match response {
                            Ok(payload) => {
                                let _ = tx.reply(&frame, Kind::SideTaskResult, payload).await;
                            }
                            Err(error) => {
                                let _ = tx
                                    .reply(
                                        &frame,
                                        Kind::SideTaskResult,
                                        json!({"error": error.to_string()}),
                                    )
                                    .await;
                            }
                        }
                    }
                    _ => {}
                }
                if received.kind != Kind::DeliveryAck
                    && let Err(e) = tx.acknowledge(&received).await
                {
                    eprintln!("[hub] acknowledge {}: {e}", received.id);
                }
            }
        }
    });

    // Discover who's out there and what they hold.
    tx.send("all", Kind::Ask, json!({"q": "projects"})).await?;
    tokio::time::sleep(DISCOVERY_WAIT).await;
    if service_mode {
        loop {
            tokio::time::sleep(Duration::from_secs(3600)).await;
        }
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
        let inv = inbox.lock().await;
        context.push_str(&format!("Agents online: {:?}\n", *discovered));
        for body in inv.values() {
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
            let _ = model_store.lock().await.record(
                &models::ModelPreference {
                    provider_id: attempt.provider_id,
                    model_id: attempt.model_id,
                },
                attempt.success,
                attempt.latency_ms,
                attempt.known_tokens,
                attempt.fallback,
            );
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
        let frame = gap::Frame::new(&hub_id, &agent, Kind::TaskSend, &task, &key)?
            .with_conversation(conversation_id.clone())
            .with_task(task_id.clone());
        let id = frame.id.clone();
        tx.send_frame(frame).await?;
        context.push_str(&format!("\nDelegated to {agent}: {}\n", decision.prompt));

        let task_response =
            wait_for_task(&inbox, &state, &task_id, &hub_id, &id, AGENT_TIMEOUT).await;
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
                    agent.clone(),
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

async fn publish_event(
    tx: &gap::Tx,
    hub_id: &str,
    key: &gap::Key,
    event: ConversationEvent,
) -> Result<()> {
    let frame = gap::Frame::new(
        hub_id,
        "bus",
        Kind::ConversationEvent,
        &serde_json::to_value(&event)?,
        key,
    )?
    .with_conversation(event.conversation_id.clone())
    .as_event(event.event_id, event.sequence);
    let frame = match event.task_id {
        Some(task_id) => frame.with_task(task_id),
        None => frame,
    };
    tx.send_frame(frame).await
}

async fn wait_for_task(
    inbox: &Mutex<HashMap<String, serde_json::Value>>,
    state: &Arc<Mutex<state::HubState>>,
    task_id: &TaskId,
    owner_device_id: &str,
    id: &str,
    timeout: Duration,
) -> Option<serde_json::Value> {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut next_renewal = tokio::time::Instant::now() + Duration::from_secs(20);
    while tokio::time::Instant::now() < deadline {
        if let Some(value) = inbox.lock().await.remove(id) {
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
    tx: &gap::Tx,
    inbox: &Mutex<HashMap<String, serde_json::Value>>,
    key: &gap::Key,
    hub_id: &str,
    body: &serde_json::Value,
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
    let manifest_value = request_frame(tx, inbox, manifest_frame).await?;
    let manifest: WorkspaceManifest = serde_json::from_value(manifest_value)
        .context("source returned invalid workspace manifest")?;
    let base_hashes = body.get("base_hashes").and_then(|value| value.as_object());
    let mut transferred_files = 0u64;
    let mut transferred_bytes = 0u64;
    for file in &manifest.files {
        let mut offset = 0u64;
        while offset < file.size {
            let request_body = json!({
                "workspace_id": workspace_id,
                "project": project,
                "path": file.path,
                "offset": offset,
                "chunk_size": 1024 * 1024,
            });
            let request =
                gap::Frame::new(hub_id, source, Kind::WorkspaceRequest, &request_body, key)?;
            let value = request_frame(tx, inbox, request).await?;
            let chunk: WorkspaceChunk =
                serde_json::from_value(value).context("source returned invalid workspace chunk")?;
            let bytes = B64
                .decode(&chunk.data_base64)
                .context("invalid workspace chunk encoding")?;
            let next = chunk.offset.saturating_add(bytes.len() as u64);
            if chunk.offset != offset || next <= offset || next > file.size {
                anyhow::bail!("source returned non-advancing workspace chunk");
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
            request_frame(tx, inbox, apply).await?;
            offset = next;
            transferred_bytes = transferred_bytes.saturating_add(bytes.len() as u64);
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
        request_frame(tx, inbox, apply).await?;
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
    tx: &gap::Tx,
    inbox: &Mutex<HashMap<String, serde_json::Value>>,
    frame: gap::Frame,
) -> Result<serde_json::Value> {
    let request_id = frame.id.clone();
    tx.send_frame(frame).await?;
    let response = wait_for_response(inbox, &request_id, Duration::from_secs(120))
        .await
        .context("workspace request timed out")?;
    if let Some(error) = response.get("error").and_then(|value| value.as_str()) {
        anyhow::bail!("workspace request failed: {error}");
    }
    Ok(response)
}

async fn wait_for_response(
    inbox: &Mutex<HashMap<String, serde_json::Value>>,
    id: &str,
    timeout: Duration,
) -> Option<serde_json::Value> {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if let Some(value) = inbox.lock().await.remove(id) {
            return Some(value);
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    None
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
    Ok(toml::from_str(&text)?)
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}
