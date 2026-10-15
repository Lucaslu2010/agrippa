//! Minimal reference client for the persistent Guardian API.
//!
//! Usage: guardian-client <operation> [JSON body]
//!
//! The same operations are intentionally usable by a phone or another
//! desktop client without embedding the Hub implementation.

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use gap::{
    ConversationId, Frame, Kind, TaskId, connect_best, derive_key, derive_settings_key, seal,
    servers_from_env,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[tokio::main]
async fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let operation = args
        .next()
        .context("usage: guardian-client <operation> [JSON]")?;
    let mut body = args
        .next()
        .map(|value| serde_json::from_str(&value).context("body must be valid JSON"))
        .transpose()?
        .unwrap_or_else(|| json!({}));
    if operation == "put-settings-profile" {
        let secrets = body.get("secrets").cloned().or_else(|| {
            std::env::var("GUARDIAN_SETTINGS_SECRETS")
                .ok()
                .and_then(|value| serde_json::from_str(&value).ok())
        });
        if let Some(secrets) = secrets {
            let passphrase = std::env::var("GUARDIAN_KEY")
                .context("GUARDIAN_KEY is required to encrypt settings secrets")?;
            let bytes = serde_json::to_vec(&secrets)?;
            body["encrypted_secrets"] = json!(seal(&derive_settings_key(&passphrase), &bytes)?);
            body.as_object_mut()
                .context("settings profile must be a JSON object")?
                .remove("secrets");
        }
    }
    let sync_conversation = operation == "sync-conversation";
    let (kind, reply_kind) = match operation.as_str() {
        "list-conversations" => (Kind::ListConversations, Kind::ListConversations),
        "list-tasks" => (Kind::ListTasks, Kind::ListTasks),
        "inspect-task" => (Kind::InspectTask, Kind::InspectTask),
        "inspect-diagnostics" => (Kind::InspectDiagnostics, Kind::InspectDiagnostics),
        "list-artifacts" => (Kind::ListArtifacts, Kind::ListArtifacts),
        "inspect-artifact" => (Kind::InspectArtifact, Kind::InspectArtifact),
        "get-artifact" => (Kind::ArtifactRequest, Kind::ArtifactChunk),
        "list-devices" => (Kind::ListDevices, Kind::ListDevices),
        "list-models" => (Kind::ListModels, Kind::ListModels),
        "enable-model" => (Kind::EnableModel, Kind::EnableModel),
        "disable-model" => (Kind::DisableModel, Kind::DisableModel),
        "reorder-model" => (Kind::ReorderModel, Kind::ReorderModel),
        "refresh-models" => (Kind::RefreshModels, Kind::RefreshModels),
        "list-providers" => (Kind::ListProviders, Kind::ListProviders),
        "create-provider" => (Kind::CreateProvider, Kind::CreateProvider),
        "update-provider" => (Kind::UpdateProvider, Kind::UpdateProvider),
        "pause-provider" => (Kind::PauseProvider, Kind::PauseProvider),
        "delete-provider" => (Kind::DeleteProvider, Kind::DeleteProvider),
        "test-provider" => (Kind::TestProvider, Kind::TestProvider),
        "provider-auth-start" => (Kind::ProviderAuthStart, Kind::ProviderAuthStart),
        "provider-auth-poll" => (Kind::ProviderAuthPoll, Kind::ProviderAuthPoll),
        "provider-auth-disconnect" => (Kind::ProviderAuthDisconnect, Kind::ProviderAuthDisconnect),
        "get-settings-profile" | "pull-settings-profile" => {
            (Kind::GetSettingsProfile, Kind::GetSettingsProfile)
        }
        "put-settings-profile" => (Kind::PutSettingsProfile, Kind::PutSettingsProfile),
        "sync-settings-profile" => (Kind::SyncSettingsProfile, Kind::SyncSettingsProfile),
        "sync-conversation" => (Kind::SyncConversation, Kind::ConversationEvent),
        "inspect-device" => (Kind::InspectDevice, Kind::InspectDevice),
        "send-message" => (Kind::SendMessage, Kind::ConversationEvent),
        "cancel-task" => (Kind::TaskCancel, Kind::TaskStatus),
        "continue-task" => (Kind::TaskContinue, Kind::TaskStatus),
        "sync-workspace" => (Kind::SyncWorkspace, Kind::SyncWorkspace),
        "start-side-task" => (Kind::SideTaskStart, Kind::SideTaskResult),
        "message-side-task" => (Kind::SideTaskMessage, Kind::SideTaskResult),
        "inspect-side-task" => (Kind::InspectSideTask, Kind::SideTaskResult),
        "list-side-tasks" => (Kind::ListSideTasks, Kind::SideTaskResult),
        "stop-side-task" => (Kind::SideTaskStop, Kind::SideTaskResult),
        other => bail!("unknown operation `{other}`"),
    };
    let key = derive_key(&std::env::var("GUARDIAN_KEY").context("GUARDIAN_KEY is required")?);
    let id = std::env::var("GUARDIAN_CLIENT_ID")
        .unwrap_or_else(|_| format!("client-{}", uuid::Uuid::new_v4()));
    let (tx, mut rx, server) = connect_best(&servers_from_env(), &id, &key, &["client"]).await?;
    eprintln!("connected to {server}");
    let target = if sync_conversation { "bus" } else { "cap:hub" };
    let conversation_cursor = if sync_conversation {
        let conversation_id = body
            .get("conversation_id")
            .and_then(Value::as_str)
            .context("sync-conversation requires conversation_id")?;
        body.get("cursor")
            .and_then(Value::as_u64)
            .unwrap_or(load_cursor(conversation_id))
    } else {
        0
    };
    let mut request = Frame::new(&id, target, kind, &body, &key)?;
    if let Some(value) = body.get("conversation_id").and_then(Value::as_str) {
        request.conversation_id = Some(ConversationId(value.to_string()));
    }
    if let Some(value) = body.get("task_id").and_then(Value::as_str) {
        request.task_id = Some(TaskId(value.to_string()));
    }
    if sync_conversation {
        request.sequence = Some(conversation_cursor);
    }
    let request_id = request.id.clone();
    let synced_conversation_id = request.conversation_id.clone();
    if operation == "get-artifact" {
        let mut offset = body.get("offset").and_then(Value::as_u64).unwrap_or(0);
        let mut assembled = Vec::new();
        let metadata;
        loop {
            let mut chunk_body = body.clone();
            chunk_body["offset"] = json!(offset);
            chunk_body["chunk_size"] = json!(1024 * 1024u64);
            let mut chunk_request = Frame::new(&id, "cap:hub", kind, &chunk_body, &key)?;
            if let Some(value) = chunk_body.get("task_id").and_then(Value::as_str) {
                chunk_request.task_id = Some(TaskId(value.to_string()));
            }
            let chunk_request_id = chunk_request.id.clone();
            tx.send_frame(chunk_request).await?;
            let payload = tokio::time::timeout(Duration::from_secs(120), async {
                while let Some(message) = rx.next().await {
                    let (frame, body) = message?;
                    if frame.reply_to.as_deref() == Some(chunk_request_id.as_str())
                        && frame.kind == reply_kind
                    {
                        return Ok::<_, anyhow::Error>(body);
                    }
                    if frame.kind != Kind::DeliveryAck {
                        let _ = tx.acknowledge(&frame).await;
                    }
                }
                bail!("relay closed before artifact chunk response")
            })
            .await
            .context("artifact chunk request timed out")??;
            if let Some(error) = payload.get("error").and_then(Value::as_str) {
                bail!("artifact download failed: {error}");
            }
            let artifact = payload
                .get("artifact")
                .cloned()
                .context("artifact chunk omitted metadata")?;
            let total_size = artifact
                .get("size")
                .and_then(Value::as_u64)
                .context("artifact metadata omitted size")?;
            let returned_offset = payload
                .get("offset")
                .and_then(Value::as_u64)
                .context("artifact chunk omitted offset")?;
            if returned_offset != offset {
                bail!("artifact chunk offset mismatch: requested {offset}, got {returned_offset}");
            }
            let encoded = payload
                .get("data_base64")
                .and_then(Value::as_str)
                .context("artifact chunk omitted data")?;
            let bytes = B64.decode(encoded).context("artifact chunk base64")?;
            if bytes.is_empty() && offset < total_size {
                bail!("artifact chunk made no progress");
            }
            if offset.saturating_add(bytes.len() as u64) > total_size {
                bail!("artifact chunk exceeds advertised size");
            }
            assembled.extend_from_slice(&bytes);
            offset = offset.saturating_add(bytes.len() as u64);
            if offset >= total_size {
                metadata = artifact;
                break;
            }
        }
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "artifact": metadata,
                "offset": 0,
                "data_base64": B64.encode(assembled),
            }))?
        );
        return Ok(());
    }
    tx.send_frame(request).await?;
    if sync_conversation {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut events = Vec::new();
        let mut next_cursor = conversation_cursor;
        while tokio::time::Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            let message = match tokio::time::timeout(remaining, rx.next()).await {
                Ok(Some(message)) => message?,
                Ok(None) | Err(_) => break,
            };
            let (frame, body) = message;
            if frame.kind == Kind::ConversationEvent {
                events.push(body);
                if let Some(sequence) = frame.sequence {
                    next_cursor = next_cursor.max(sequence);
                }
            }
            if frame.kind != Kind::DeliveryAck {
                let _ = tx.acknowledge(&frame).await;
            }
        }
        let conversation_id = synced_conversation_id
            .as_ref()
            .context("sync-conversation requires conversation_id")?;
        save_cursor(&conversation_id.0, next_cursor)?;
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "events": events,
                "cursor": next_cursor,
            }))?
        );
        return Ok(());
    }
    let response = tokio::time::timeout(Duration::from_secs(120), async {
        while let Some(message) = rx.next().await {
            let (frame, body) = message?;
            if frame.reply_to.as_deref() == Some(request_id.as_str()) && frame.kind == reply_kind {
                return Ok::<_, anyhow::Error>(body);
            }
            if frame.kind != Kind::DeliveryAck {
                let _ = tx.acknowledge(&frame).await;
            }
        }
        bail!("relay closed before response")
    })
    .await
    .context("client request timed out")??;
    // `pull-settings-profile` is deliberately for the native client only:
    // it decrypts into the child process pipe so the app can restore its
    // Keychain. Normal inspection continues to expose ciphertext only.
    if operation == "pull-settings-profile" {
        let mut profile = response;
        if let Some(envelope) = profile.get("encrypted_secrets").and_then(Value::as_str) {
            let passphrase = std::env::var("GUARDIAN_KEY")
                .context("GUARDIAN_KEY is required to open settings secrets")?;
            let plaintext = gap::open(&derive_settings_key(&passphrase), envelope)
                .context("open settings secret envelope")?;
            profile["secrets"] =
                serde_json::from_slice(&plaintext).context("parse settings secret envelope")?;
        }
        println!("{}", serde_json::to_string_pretty(&profile)?);
    } else {
        println!("{}", serde_json::to_string_pretty(&response)?);
    }
    Ok(())
}

fn cursor_path() -> PathBuf {
    std::env::var("GUARDIAN_CLIENT_STATE")
        .map(PathBuf::from)
        .unwrap_or_else(|_| {
            PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
                .join(".guardian/client-cursors.json")
        })
}

fn load_cursor(conversation_id: &str) -> u64 {
    load_cursor_at(&cursor_path(), conversation_id)
}

fn load_cursor_at(path: &Path, conversation_id: &str) -> u64 {
    let Ok(bytes) = std::fs::read(path) else {
        return 0;
    };
    serde_json::from_slice::<BTreeMap<String, u64>>(&bytes)
        .ok()
        .and_then(|cursors| cursors.get(conversation_id).copied())
        .unwrap_or(0)
}

fn save_cursor(conversation_id: &str, cursor: u64) -> Result<()> {
    save_cursor_at(&cursor_path(), conversation_id, cursor)
}

fn save_cursor_at(path: &Path, conversation_id: &str, cursor: u64) -> Result<()> {
    let mut cursors = std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<BTreeMap<String, u64>>(&bytes).ok())
        .unwrap_or_default();
    cursors
        .entry(conversation_id.to_string())
        .and_modify(|existing| *existing = (*existing).max(cursor))
        .or_insert(cursor);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let temporary = path.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&temporary, serde_json::to_vec_pretty(&cursors)?)?;
    std::fs::rename(temporary, path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_persists_and_never_moves_backwards() {
        let path = std::env::temp_dir().join(format!(
            "guardian-client-cursors-{}-{}.json",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        assert_eq!(load_cursor_at(&path, "conversation-a"), 0);
        save_cursor_at(&path, "conversation-a", 12).unwrap();
        save_cursor_at(&path, "conversation-b", 4).unwrap();
        save_cursor_at(&path, "conversation-a", 7).unwrap();
        assert_eq!(load_cursor_at(&path, "conversation-a"), 12);
        assert_eq!(load_cursor_at(&path, "conversation-b"), 4);
        let _ = std::fs::remove_file(path);
    }
}
