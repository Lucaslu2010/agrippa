//! Minimal reference client for the persistent Guardian API.
//!
//! Usage: guardian-client <operation> [JSON body]
//!
//! The same operations are intentionally usable by a phone or another
//! desktop client without embedding the Hub implementation.

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use gap::{ConversationId, Frame, Kind, TaskId, connect_best, derive_key, servers_from_env};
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
    reject_remote_settings_operation(&operation)?;
    // Never consume/parse secret JSON arguments for a disabled operation.
    let body = args
        .next()
        .map(|value| serde_json::from_str(&value).context("body must be valid JSON"))
        .transpose()?
        .unwrap_or_else(|| json!({}));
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
        "list-providers" => (Kind::ListProviders, Kind::ListProviders),
        "get-settings-profile" => (Kind::GetSettingsProfile, Kind::GetSettingsProfile),
        "sync-conversation" => (Kind::SyncConversation, Kind::ConversationEvent),
        "inspect-device" => (Kind::InspectDevice, Kind::InspectDevice),
        "send-message" => (Kind::SendMessage, Kind::SendMessage),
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
            .unwrap_or(load_cursor(&server, conversation_id))
    } else {
        0
    };
    let mut request = Frame::draft(&id, target, kind, &body);
    if let Some(value) = body.get("conversation_id").and_then(Value::as_str) {
        request.conversation_id = Some(ConversationId(value.to_string()));
    }
    if let Some(value) = body.get("task_id").and_then(Value::as_str) {
        request.task_id = Some(TaskId(value.to_string()));
    }
    if sync_conversation {
        request = request.with_relay_cursor(conversation_cursor);
    }
    let request = request.seal(&key)?;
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
            let mut chunk_request = Frame::draft(&id, "cap:hub", kind, &chunk_body);
            if let Some(value) = chunk_body.get("task_id").and_then(Value::as_str) {
                chunk_request.task_id = Some(TaskId(value.to_string()));
            }
            let chunk_request = chunk_request.seal(&key)?;
            let chunk_request_id = chunk_request.id.clone();
            tx.send_frame(chunk_request).await?;
            let payload = tokio::time::timeout(Duration::from_secs(120), async {
                while let Some(message) = rx.next().await {
                    let (frame, body) = message?;
                    if frame.kind != Kind::DeliveryAck {
                        let _ = tx.acknowledge(&frame).await;
                    }
                    if frame.reply_to.as_deref() == Some(chunk_request_id.as_str())
                        && frame.kind == reply_kind
                    {
                        return Ok::<_, anyhow::Error>(body);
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
            let message = match tokio::time::timeout(remaining, rx.next_with_cursor()).await {
                Ok(Some(message)) => message?,
                Ok(None) | Err(_) => break,
            };
            let (frame, body, relay_cursor) = message;
            if frame.conversation_id == synced_conversation_id {
                if frame.kind == Kind::ConversationEvent {
                    events.push(body);
                }
                // This only resumes transport; never use it as sender event ordering.
                if let Some(cursor) = relay_cursor {
                    next_cursor = next_cursor.max(cursor);
                }
            }
            if frame.kind != Kind::DeliveryAck {
                let _ = tx.acknowledge(&frame).await;
            }
        }
        let conversation_id = synced_conversation_id
            .as_ref()
            .context("sync-conversation requires conversation_id")?;
        save_cursor(&server, &conversation_id.0, next_cursor)?;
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
            if frame.kind != Kind::DeliveryAck {
                let _ = tx.acknowledge(&frame).await;
            }
            if frame.reply_to.as_deref() == Some(request_id.as_str()) && frame.kind == reply_kind {
                return Ok::<_, anyhow::Error>(body);
            }
        }
        bail!("relay closed before response")
    })
    .await
    .context("client request timed out")??;
    println!("{}", serde_json::to_string_pretty(&response)?);
    Ok(())
}

fn reject_remote_settings_operation(operation: &str) -> Result<()> {
    if matches!(
        operation,
        "put-settings-profile"
            | "pull-settings-profile"
            | "sync-settings-profile"
            | "refresh-models"
            | "create-provider"
            | "update-provider"
            | "pause-provider"
            | "delete-provider"
            | "test-provider"
            | "provider-auth-start"
            | "provider-auth-poll"
            | "provider-auth-disconnect"
    ) {
        bail!(
            "settings mutations and credentials are local-settings-only; use guardian-hub settings show/import/refresh on the Hub host (import reads stdin)"
        );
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

fn cursor_key(server: &str, conversation_id: &str) -> String {
    // Versioned, unambiguous namespace. Legacy unscoped v1 sender-sequence
    // entries deliberately cannot suppress v2 archive replay on any relay.
    json!(["relay-v2", server, conversation_id]).to_string()
}
fn load_cursor(server: &str, conversation_id: &str) -> u64 {
    load_cursor_at(&cursor_path(), server, conversation_id)
}
fn load_cursor_at(path: &Path, server: &str, conversation_id: &str) -> u64 {
    if !matches!(gap::ensure_private_file(path), Ok(true)) {
        return 0;
    }
    let Ok(bytes) = std::fs::read(path) else {
        return 0;
    };
    serde_json::from_slice::<BTreeMap<String, u64>>(&bytes)
        .ok()
        .and_then(|cursors| cursors.get(&cursor_key(server, conversation_id)).copied())
        .unwrap_or(0)
}
fn save_cursor(server: &str, conversation_id: &str, cursor: u64) -> Result<()> {
    save_cursor_at(&cursor_path(), server, conversation_id, cursor)
}
fn save_cursor_at(path: &Path, server: &str, conversation_id: &str, cursor: u64) -> Result<()> {
    let mut cursors: BTreeMap<String, u64> = if gap::ensure_private_file(path)? {
        serde_json::from_slice(&std::fs::read(path)?)
            .context("parse client relay cursors (preserve malformed state for explicit repair)")?
    } else {
        BTreeMap::new()
    };
    cursors
        .entry(cursor_key(server, conversation_id))
        .and_modify(|old| *old = (*old).max(cursor))
        .or_insert(cursor);
    gap::write_private_atomic(path, &serde_json::to_vec_pretty(&cursors)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_persists_and_never_moves_backwards() {
        let directory = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("guardian-client-{}", uuid::Uuid::new_v4()));
        gap::ensure_private_dir(&directory).unwrap();
        let path = directory.join("cursors.json");
        assert_eq!(load_cursor_at(&path, "wss://relay-a", "conversation-a"), 0);
        save_cursor_at(&path, "wss://relay-a", "conversation-a", 12).unwrap();
        save_cursor_at(&path, "wss://relay-a", "conversation-b", 4).unwrap();
        save_cursor_at(&path, "wss://relay-a", "conversation-a", 7).unwrap();
        assert_eq!(load_cursor_at(&path, "wss://relay-a", "conversation-a"), 12);
        assert_eq!(load_cursor_at(&path, "wss://relay-a", "conversation-b"), 4);
        let _ = std::fs::remove_file(path);
    }
    #[test]
    fn relay_cursors_are_independent_per_server_and_ignore_unscoped_v1_state() {
        let directory = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("guardian-client-{}", uuid::Uuid::new_v4()));
        gap::ensure_private_dir(&directory).unwrap();
        let path = directory.join("cursors.json");
        gap::write_private_atomic(&path, br#"{"conversation":999999}"#).unwrap();
        assert_eq!(load_cursor_at(&path, "wss://relay-a", "conversation"), 0);
        assert_eq!(load_cursor_at(&path, "wss://relay-b", "conversation"), 0);
        save_cursor_at(&path, "wss://relay-a", "conversation", 90).unwrap();
        assert_eq!(load_cursor_at(&path, "wss://relay-b", "conversation"), 0);
        save_cursor_at(&path, "wss://relay-b", "conversation", 3).unwrap();
        assert_eq!(load_cursor_at(&path, "wss://relay-a", "conversation"), 90);
        assert_eq!(load_cursor_at(&path, "wss://relay-b", "conversation"), 3);
        assert_ne!(cursor_key("a:b", "c"), cursor_key("a", "b:c"));
        std::fs::remove_dir_all(directory).unwrap();
    }
}
