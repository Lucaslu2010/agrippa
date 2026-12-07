//! Durable Hub-side state. The Hub is a cache and coordinator, never the sole
//! owner of a conversation: every mutation has a stable event id and can be
//! replayed safely after reconnecting on another device.

use anyhow::{Context, Result};
use gap::{
    Artifact, ConversationEvent, ConversationEventKind, ConversationId, DeviceId, SideTaskId,
    TaskEventId, TaskId, TaskState,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ConversationRecord {
    pub conversation_id: ConversationId,
    #[serde(default)]
    pub compact_context: String,
    #[serde(default)]
    pub events: Vec<ConversationEvent>,
    #[serde(default)]
    pub next_sequence: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskRecord {
    pub task_id: TaskId,
    pub conversation_id: ConversationId,
    pub state: TaskState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_progress: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assigned_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default)]
    pub artifacts: Vec<Artifact>,
    #[serde(default)]
    pub attempts: Vec<Value>,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TaskLease {
    pub task_id: TaskId,
    pub owner_device_id: String,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SideTaskState {
    Running,
    Stopped,
    Completed,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SideTaskRecord {
    pub side_task_id: SideTaskId,
    pub conversation_id: ConversationId,
    pub state: SideTaskState,
    /// Bounded inherited context, kept separate from side work history.
    pub inherited_context: String,
    pub instruction: String,
    #[serde(default)]
    pub messages: Vec<Value>,
    #[serde(default)]
    pub conclusions: Vec<String>,
    #[serde(default)]
    pub file_changes: Vec<String>,
    #[serde(default)]
    pub artifacts: Vec<String>,
    #[serde(default)]
    pub unresolved: Vec<String>,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StoredState {
    #[serde(default)]
    device_id: DeviceId,
    #[serde(default)]
    conversations: BTreeMap<String, ConversationRecord>,
    #[serde(default)]
    tasks: BTreeMap<String, TaskRecord>,
    #[serde(default)]
    leases: BTreeMap<String, TaskLease>,
    #[serde(default)]
    side_tasks: BTreeMap<String, SideTaskRecord>,
    #[serde(default)]
    seen_event_ids: HashSet<String>,
    /// Untrusted transport resume positions, scoped to relay and conversation.
    /// Never use these values for event ordering or execution identity.
    #[serde(default)]
    relay_cursors: BTreeMap<String, BTreeMap<String, u64>>,
}

pub struct HubState {
    path: PathBuf,
    inner: StoredState,
}

impl HubState {
    pub fn open(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        gap::check_private_parent(&path)?;
        let existed = gap::ensure_private_file(&path)?;
        let inner = if existed {
            let bytes = std::fs::read(&path)
                .with_context(|| format!("read hub state {}", path.display()))?;
            serde_json::from_slice(&bytes)
                .with_context(|| format!("parse hub state {}", path.display()))?
        } else {
            StoredState::default()
        };
        let state = Self { path, inner };
        // Device identity is needed before the first conversation mutation,
        // so create the state file immediately on a fresh installation.
        if !existed {
            state.flush()?;
        }
        Ok(state)
    }

    pub fn conversation(&self, id: &ConversationId) -> Option<&ConversationRecord> {
        self.inner.conversations.get(&id.0)
    }
    pub fn conversations(&self) -> Vec<ConversationRecord> {
        self.inner.conversations.values().cloned().collect()
    }

    pub fn task(&self, id: &TaskId) -> Option<&TaskRecord> {
        self.inner.tasks.get(&id.0)
    }
    pub fn lease(&self, id: &TaskId) -> Option<TaskLease> {
        self.inner.leases.get(&id.0).cloned()
    }
    pub fn tasks(&self) -> Vec<TaskRecord> {
        self.inner.tasks.values().cloned().collect()
    }

    pub fn cancel_task(&mut self, task_id: &TaskId) -> Result<Option<String>> {
        let task = self
            .inner
            .tasks
            .get_mut(&task_id.0)
            .context("unknown task")?;
        let assigned_agent = task.assigned_agent.clone();
        if !task.state.is_terminal() {
            if !task.state.can_transition_to(TaskState::Cancelled) {
                anyhow::bail!("task cannot be cancelled from {:?}", task.state);
            }
            task.state = TaskState::Cancelled;
            task.error = Some("cancelled by client".into());
            task.updated_at_ms = now_ms();
            self.flush()?;
        }
        Ok(assigned_agent)
    }
    pub fn device_id(&self) -> DeviceId {
        self.inner.device_id.clone()
    }
    pub fn side_task(&self, id: &SideTaskId) -> Option<&SideTaskRecord> {
        self.inner.side_tasks.get(&id.0)
    }

    pub fn side_tasks(&self) -> Vec<SideTaskRecord> {
        self.inner.side_tasks.values().cloned().collect()
    }

    pub fn ensure_conversation(&mut self, id: ConversationId) -> Result<()> {
        self.inner
            .conversations
            .entry(id.0.clone())
            .or_insert_with(|| ConversationRecord {
                conversation_id: id,
                compact_context: String::new(),
                events: Vec::new(),
                next_sequence: 0,
            });
        self.flush()
    }

    pub fn append(
        &mut self,
        conversation_id: ConversationId,
        source: impl Into<String>,
        kind: ConversationEventKind,
        content: Value,
        task_id: Option<TaskId>,
    ) -> Result<ConversationEvent> {
        self.ensure_conversation(conversation_id.clone())?;
        let record = self
            .inner
            .conversations
            .get_mut(&conversation_id.0)
            .expect("ensured");
        record.next_sequence += 1;
        let event = ConversationEvent {
            event_id: TaskEventId::new(),
            conversation_id,
            sequence: record.next_sequence,
            timestamp_ms: now_ms(),
            source: source.into(),
            kind,
            content,
            task_id,
            side_task_id: None,
        };
        record.events.push(event.clone());
        self.inner.seen_event_ids.insert(event.event_id.0.clone());
        self.flush()?;
        Ok(event)
    }

    /// Applies an event once. The sequence is authoritative for ordering; an
    /// event arriving late is inserted into its proper position rather than
    /// relying on WebSocket arrival order.
    pub fn apply(&mut self, event: ConversationEvent) -> Result<bool> {
        if self.inner.seen_event_ids.contains(&event.event_id.0) {
            return Ok(false);
        }
        let previous = self.inner.clone();
        self.inner.seen_event_ids.insert(event.event_id.0.clone());
        let record = self
            .inner
            .conversations
            .entry(event.conversation_id.0.clone())
            .or_insert_with(|| ConversationRecord {
                conversation_id: event.conversation_id.clone(),
                compact_context: String::new(),
                events: Vec::new(),
                next_sequence: 0,
            });
        record.next_sequence = record.next_sequence.max(event.sequence);
        record.events.push(event.clone());
        record
            .events
            .sort_by_key(|item| (item.sequence, item.timestamp_ms, item.event_id.0.clone()));
        self.apply_task_projection(&event);
        if let Err(error) = self.flush() {
            self.inner = previous;
            return Err(error);
        }
        Ok(true)
    }

    /// Projects a replayed task frame once using its authenticated frame ID.
    /// Sequence is authenticated sender order; absent/zero sequence receives a
    /// local projection position, never the relay delivery cursor.
    #[allow(clippy::too_many_arguments)]
    pub fn apply_task_frame(
        &mut self,
        frame_id: String,
        conversation_id: ConversationId,
        task_id: Option<TaskId>,
        sequence: u64,
        source: String,
        kind: ConversationEventKind,
        content: Value,
    ) -> Result<bool> {
        let sequence = if sequence == 0 {
            self.conversation(&conversation_id)
                .map(|c| c.next_sequence)
                .unwrap_or(0)
                .saturating_add(1)
        } else {
            sequence
        };
        self.apply(ConversationEvent {
            event_id: TaskEventId(frame_id),
            conversation_id,
            sequence,
            timestamp_ms: now_ms(),
            source,
            kind,
            content,
            task_id,
            side_task_id: None,
        })
    }

    pub fn record_task(
        &mut self,
        task_id: TaskId,
        conversation_id: ConversationId,
        assigned_agent: String,
        state: TaskState,
        result: Option<Value>,
        error: Option<String>,
    ) -> Result<()> {
        let artifacts = result
            .as_ref()
            .and_then(|value| value.get("artifacts"))
            .and_then(|value| serde_json::from_value(value.clone()).ok())
            .unwrap_or_default();
        self.inner.tasks.insert(
            task_id.0.clone(),
            TaskRecord {
                task_id,
                conversation_id,
                state,
                latest_progress: None,
                request: None,
                assigned_agent: Some(assigned_agent),
                result,
                error,
                artifacts,
                attempts: Vec::new(),
                updated_at_ms: now_ms(),
            },
        );
        self.flush()
    }

    pub fn set_task_request(&mut self, task_id: &TaskId, request: Value) -> Result<()> {
        let task = self
            .inner
            .tasks
            .get_mut(&task_id.0)
            .context("task not found")?;
        task.request = Some(request);
        task.updated_at_ms = now_ms();
        self.flush()
    }

    /// Creates an isolated side task from a deliberately bounded context
    /// package. The main transcript is never copied wholesale.
    pub fn start_side_task(
        &mut self,
        conversation_id: ConversationId,
        instruction: String,
    ) -> Result<SideTaskRecord> {
        let record = self
            .conversation(&conversation_id)
            .cloned()
            .unwrap_or_default();
        let inherited_context = bounded_context(&record);
        let now = now_ms();
        let side = SideTaskRecord {
            side_task_id: SideTaskId::new(),
            conversation_id,
            state: SideTaskState::Running,
            inherited_context,
            instruction,
            messages: Vec::new(),
            conclusions: Vec::new(),
            file_changes: Vec::new(),
            artifacts: Vec::new(),
            unresolved: Vec::new(),
            created_at_ms: now,
            updated_at_ms: now,
        };
        self.inner
            .side_tasks
            .insert(side.side_task_id.0.clone(), side.clone());
        self.flush()?;
        Ok(side)
    }

    pub fn append_side_message(&mut self, side_task_id: &SideTaskId, message: Value) -> Result<()> {
        let side = self
            .inner
            .side_tasks
            .get_mut(&side_task_id.0)
            .context("unknown side task")?;
        if side.state != SideTaskState::Running {
            anyhow::bail!("side task is not running");
        }
        side.messages.push(message);
        side.updated_at_ms = now_ms();
        self.flush()
    }

    /// Stops/completes a side task and returns exactly one main-stream event.
    /// Its payload is derived solely from the side task's own contribution.
    pub fn compact_side_task(
        &mut self,
        side_task_id: &SideTaskId,
        conclusions: Vec<String>,
        file_changes: Vec<String>,
        artifacts: Vec<String>,
        unresolved: Vec<String>,
    ) -> Result<ConversationEvent> {
        let side = self
            .inner
            .side_tasks
            .get_mut(&side_task_id.0)
            .context("unknown side task")?;
        if side.state != SideTaskState::Running {
            anyhow::bail!("side task was already compacted");
        }
        side.state = SideTaskState::Completed;
        side.conclusions = conclusions;
        side.file_changes = file_changes;
        side.artifacts = artifacts;
        side.unresolved = unresolved;
        side.updated_at_ms = now_ms();
        let conversation_id = side.conversation_id.clone();
        let content = json!({"side_task_id": side.side_task_id, "conclusions": side.conclusions, "file_changes": side.file_changes, "artifacts": side.artifacts, "unresolved": side.unresolved});
        self.append_side_event(conversation_id, side_task_id.clone(), content)
    }

    fn append_side_event(
        &mut self,
        conversation_id: ConversationId,
        side_task_id: SideTaskId,
        content: Value,
    ) -> Result<ConversationEvent> {
        self.ensure_conversation(conversation_id.clone())?;
        let record = self
            .inner
            .conversations
            .get_mut(&conversation_id.0)
            .expect("ensured");
        record.next_sequence += 1;
        let event = ConversationEvent {
            event_id: TaskEventId::new(),
            conversation_id,
            sequence: record.next_sequence,
            timestamp_ms: now_ms(),
            source: "local-side-agent".into(),
            kind: ConversationEventKind::SideTaskResult,
            content,
            task_id: None,
            side_task_id: Some(side_task_id),
        };
        record.events.push(event.clone());
        self.inner.seen_event_ids.insert(event.event_id.0.clone());
        self.flush()?;
        Ok(event)
    }

    /// A lease prevents two recovered Hubs from advancing one task at once.
    /// Expired leases are intentionally reclaimable.
    pub fn acquire_lease(
        &mut self,
        task_id: TaskId,
        owner_device_id: impl Into<String>,
        ttl_ms: u64,
    ) -> Result<bool> {
        let now = now_ms();
        let owner_device_id = owner_device_id.into();
        if let Some(existing) = self.inner.leases.get(&task_id.0)
            && existing.expires_at_ms > now
            && existing.owner_device_id != owner_device_id
        {
            return Ok(false);
        }
        self.inner.leases.insert(
            task_id.0.clone(),
            TaskLease {
                task_id,
                owner_device_id,
                expires_at_ms: now.saturating_add(ttl_ms),
            },
        );
        self.flush()?;
        Ok(true)
    }

    pub fn renew_lease(
        &mut self,
        task_id: &TaskId,
        owner_device_id: &str,
        ttl_ms: u64,
    ) -> Result<bool> {
        let now = now_ms();
        let Some(lease) = self.inner.leases.get_mut(&task_id.0) else {
            return Ok(false);
        };
        if lease.owner_device_id != owner_device_id {
            return Ok(false);
        }
        lease.expires_at_ms = now.saturating_add(ttl_ms);
        self.flush()?;
        Ok(true)
    }

    pub fn release_lease(&mut self, task_id: &TaskId, owner_device_id: &str) -> Result<bool> {
        let owned = self
            .inner
            .leases
            .get(&task_id.0)
            .map(|lease| lease.owner_device_id == owner_device_id)
            .unwrap_or(false);
        if owned {
            self.inner.leases.remove(&task_id.0);
            self.flush()?;
        }
        Ok(owned)
    }

    pub fn relay_cursor(&self, relay: &str, conversation_id: &ConversationId) -> u64 {
        self.inner
            .relay_cursors
            .get(relay)
            .and_then(|c| c.get(&conversation_id.0))
            .copied()
            .unwrap_or(0)
    }

    pub fn record_relay_cursor(
        &mut self,
        relay: &str,
        conversation_id: &ConversationId,
        cursor: u64,
    ) -> Result<()> {
        let position = self
            .inner
            .relay_cursors
            .entry(relay.to_owned())
            .or_default()
            .entry(conversation_id.0.clone())
            .or_default();
        let previous = *position;
        if cursor > previous {
            *position = cursor;
            if let Err(error) = self.flush() {
                *self
                    .inner
                    .relay_cursors
                    .get_mut(relay)
                    .unwrap()
                    .get_mut(&conversation_id.0)
                    .unwrap() = previous;
                return Err(error);
            }
        }
        Ok(())
    }

    fn apply_task_projection(&mut self, event: &ConversationEvent) {
        let Some(task_id) = event.task_id.clone() else {
            return;
        };
        if event.kind == ConversationEventKind::TaskProgress {
            let mut task = self.inner.tasks.remove(&task_id.0).unwrap_or(TaskRecord {
                task_id: task_id.clone(),
                conversation_id: event.conversation_id.clone(),
                state: TaskState::Running,
                latest_progress: None,
                request: None,
                assigned_agent: None,
                result: None,
                error: None,
                artifacts: Vec::new(),
                attempts: Vec::new(),
                updated_at_ms: event.timestamp_ms,
            });
            task.latest_progress = event
                .content
                .get("progress")
                .and_then(|value| value.as_str())
                .map(str::to_string)
                .or_else(|| event.content.as_str().map(str::to_string));
            task.updated_at_ms = event.timestamp_ms;
            self.inner.tasks.insert(task_id.0, task);
            return;
        }
        let state = match event.kind {
            ConversationEventKind::TaskResult => {
                if event.content.get("ok").and_then(|v| v.as_bool()) == Some(false) {
                    TaskState::Failed
                } else {
                    TaskState::Completed
                }
            }
            ConversationEventKind::TaskState => event
                .content
                .get("state")
                .and_then(|v| serde_json::from_value(v.clone()).ok())
                .unwrap_or(TaskState::Running),
            _ => return,
        };
        let mut task = self.inner.tasks.remove(&task_id.0).unwrap_or(TaskRecord {
            task_id: task_id.clone(),
            conversation_id: event.conversation_id.clone(),
            state,
            latest_progress: None,
            request: None,
            assigned_agent: None,
            result: None,
            error: None,
            artifacts: Vec::new(),
            attempts: Vec::new(),
            updated_at_ms: event.timestamp_ms,
        });
        task.conversation_id = event.conversation_id.clone();
        task.state = state;
        if event.kind == ConversationEventKind::TaskResult {
            task.result = Some(event.content.clone());
            task.error = event
                .content
                .get("error")
                .and_then(|value| value.as_str())
                .map(str::to_string);
            if let Some(artifacts) = event
                .content
                .get("artifacts")
                .and_then(|value| serde_json::from_value(value.clone()).ok())
            {
                task.artifacts = artifacts;
            }
        }
        if let Some(attempts) = event
            .content
            .get("attempts")
            .and_then(|value| value.as_array())
        {
            task.attempts = attempts.clone();
        }
        task.updated_at_ms = event.timestamp_ms;
        self.inner.tasks.insert(task_id.0.clone(), task);
    }

    fn flush(&self) -> Result<()> {
        gap::write_private_atomic(&self.path, &serde_json::to_vec_pretty(&self.inner)?)
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}
fn bounded_context(record: &ConversationRecord) -> String {
    const MAX_EVENTS: usize = 12;
    const MAX_BYTES: usize = 8 * 1024;
    let mut text = record.compact_context.clone();
    for event in record.events.iter().rev().take(MAX_EVENTS).rev() {
        text.push_str(&format!("\n{}: {}", event.source, event.content));
    }
    let mut end = MAX_BYTES.min(text.len());
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    text.truncate(end);
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    fn path() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("guardian-hub-state-{}", uuid::Uuid::new_v4()));
        gap::ensure_private_dir(&dir).unwrap();
        dir.join("state.json")
    }
    #[test]
    fn replay_is_deduplicated_and_ordered_after_restart() {
        let path = path();
        let conversation_id = ConversationId::new();
        let mut state = HubState::open(&path).unwrap();
        let newer = ConversationEvent {
            event_id: TaskEventId::new(),
            conversation_id: conversation_id.clone(),
            sequence: 2,
            timestamp_ms: 2,
            source: "b".into(),
            kind: ConversationEventKind::Message,
            content: json!("second"),
            task_id: None,
            side_task_id: None,
        };
        let older = ConversationEvent {
            event_id: TaskEventId::new(),
            conversation_id: conversation_id.clone(),
            sequence: 1,
            timestamp_ms: 1,
            source: "a".into(),
            kind: ConversationEventKind::Message,
            content: json!("first"),
            task_id: None,
            side_task_id: None,
        };
        assert!(state.apply(newer.clone()).unwrap());
        assert!(state.apply(older).unwrap());
        assert!(!state.apply(newer).unwrap());
        drop(state);
        let state = HubState::open(&path).unwrap();
        assert_eq!(
            state.conversation(&conversation_id).unwrap().events[0].content,
            json!("first")
        );
        let _ = std::fs::remove_file(path);
    }
    #[test]
    fn lease_excludes_another_live_coordinator() {
        let path = path();
        let mut state = HubState::open(&path).unwrap();
        let task = TaskId::new();
        assert!(state.acquire_lease(task.clone(), "mac", 60_000).unwrap());
        assert!(!state.acquire_lease(task, "phone", 60_000).unwrap());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn lease_renewal_is_owner_only_and_persistent() {
        let path = path();
        let mut state = HubState::open(&path).unwrap();
        let task = TaskId::new();
        assert!(state.acquire_lease(task.clone(), "mac", 1).unwrap());
        assert!(!state.renew_lease(&task, "phone", 60_000).unwrap());
        assert!(state.renew_lease(&task, "mac", 60_000).unwrap());
        assert!(!state.release_lease(&task, "phone").unwrap());
        assert!(state.release_lease(&task, "mac").unwrap());
        drop(state);
        let mut reopened = HubState::open(&path).unwrap();
        assert!(reopened.acquire_lease(task, "phone", 60_000).unwrap());
        let _ = std::fs::remove_file(path);
    }
    #[test]
    fn device_identity_survives_restart() {
        let path = path();
        let initial = HubState::open(&path).unwrap().device_id();
        // Persist through an ordinary state mutation, as happens at startup.
        let mut state = HubState::open(&path).unwrap();
        state.ensure_conversation(ConversationId::new()).unwrap();
        assert_eq!(HubState::open(&path).unwrap().device_id(), initial);
        let _ = std::fs::remove_file(path);
    }
    #[test]
    fn side_task_is_isolated_then_compacts_only_its_contribution() {
        let path = path();
        let conversation = ConversationId::new();
        let mut state = HubState::open(&path).unwrap();
        state
            .append(
                conversation.clone(),
                "user",
                ConversationEventKind::Message,
                json!({"text":"main context"}),
                None,
            )
            .unwrap();
        let side = state
            .start_side_task(conversation.clone(), "inspect tests".into())
            .unwrap();
        state
            .append_side_message(&side.side_task_id, json!({"internal":"detail"}))
            .unwrap();
        let compact = state
            .compact_side_task(
                &side.side_task_id,
                vec!["tests need fixture".into()],
                vec!["tests/a.rs".into()],
                vec![],
                vec![],
            )
            .unwrap();
        assert_eq!(compact.kind, ConversationEventKind::SideTaskResult);
        assert!(compact.content.to_string().contains("fixture"));
        assert!(!compact.content.to_string().contains("main context"));
        assert_eq!(
            state.side_task(&side.side_task_id).unwrap().messages.len(),
            1
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn bounded_context_handles_multibyte_utf8_without_panicking() {
        let path = path();
        let conversation = ConversationId::new();
        let mut state = HubState::open(&path).unwrap();
        let long_cjk = "中文测试内容".repeat(4000);
        state
            .append(
                conversation.clone(),
                "user",
                ConversationEventKind::Message,
                json!({"text": long_cjk}),
                None,
            )
            .unwrap();
        let ctx = bounded_context(state.conversation(&conversation).unwrap());
        assert!(ctx.len() <= 8 * 1024);
        assert!(ctx.contains("中文"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn multi_device_recovery_replays_task_once_after_origin_disconnects() {
        let mac_path = path();
        let phone_path = path();
        let conversation = ConversationId::new();
        let task = TaskId::new();
        let mut mac = HubState::open(&mac_path).unwrap();
        let dispatched = mac
            .append(
                conversation.clone(),
                "mac",
                ConversationEventKind::TaskState,
                json!({"state":"assigned"}),
                Some(task.clone()),
            )
            .unwrap();
        // Phone opens while the originating Mac is gone and applies backlog.
        let mut phone = HubState::open(&phone_path).unwrap();
        assert!(phone.apply(dispatched).unwrap());
        let completed = ConversationEvent {
            event_id: TaskEventId::new(),
            conversation_id: conversation.clone(),
            sequence: 2,
            timestamp_ms: 2,
            source: "windows-agent".into(),
            kind: ConversationEventKind::TaskResult,
            content: json!({"ok":true,"output":"done"}),
            task_id: Some(task.clone()),
            side_task_id: None,
        };
        assert!(phone.apply(completed.clone()).unwrap());
        // The original client reconnects, gets both events, and a duplicate
        // replay cannot produce a second result or execute anything again.
        assert!(mac.apply(completed.clone()).unwrap());
        assert!(!mac.apply(completed).unwrap());
        let restored = mac.conversation(&conversation).unwrap();
        assert_eq!(restored.events.len(), 2);
        assert_eq!(mac.task(&task).unwrap().state, TaskState::Completed);
        let _ = std::fs::remove_file(mac_path);
        let _ = std::fs::remove_file(phone_path);
    }

    #[test]
    fn task_result_projection_preserves_assignment_and_request_metadata() {
        let path = path();
        let conversation = ConversationId::new();
        let task = TaskId::new();
        let mut state = HubState::open(&path).unwrap();
        state
            .record_task(
                task.clone(),
                conversation.clone(),
                "agent-1".into(),
                TaskState::Assigned,
                None,
                None,
            )
            .unwrap();
        state
            .set_task_request(&task, json!({"project":"demo","tool":"claude"}))
            .unwrap();
        state
            .apply(ConversationEvent {
                event_id: TaskEventId::new(),
                conversation_id: conversation.clone(),
                sequence: 1,
                timestamp_ms: 1,
                source: "agent-1".into(),
                kind: ConversationEventKind::TaskProgress,
                content: json!({"progress":"running tests"}),
                task_id: Some(task.clone()),
                side_task_id: None,
            })
            .unwrap();
        assert_eq!(
            state.task(&task).unwrap().latest_progress.as_deref(),
            Some("running tests")
        );
        state
            .apply(ConversationEvent {
                event_id: TaskEventId::new(),
                conversation_id: conversation,
                sequence: 2,
                timestamp_ms: 2,
                source: "agent-1".into(),
                kind: ConversationEventKind::TaskResult,
                content: json!({"ok":true,"output":"done"}),
                task_id: Some(task.clone()),
                side_task_id: None,
            })
            .unwrap();
        let task = state.task(&task).unwrap();
        assert_eq!(task.assigned_agent.as_deref(), Some("agent-1"));
        assert_eq!(task.request.as_ref().unwrap()["project"], "demo");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn cancellation_is_durable_and_idempotent() {
        let path = path();
        let task = TaskId::new();
        let conversation = ConversationId::new();
        let mut state = HubState::open(&path).unwrap();
        state
            .record_task(
                task.clone(),
                conversation,
                "agent".into(),
                TaskState::Running,
                None,
                None,
            )
            .unwrap();
        assert_eq!(state.cancel_task(&task).unwrap().as_deref(), Some("agent"));
        assert_eq!(state.task(&task).unwrap().state, TaskState::Cancelled);
        assert_eq!(state.cancel_task(&task).unwrap().as_deref(), Some("agent"));
        assert_eq!(
            HubState::open(&path).unwrap().task(&task).unwrap().state,
            TaskState::Cancelled
        );
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn relay_cursors_are_not_event_order_and_are_scoped_to_each_server() {
        let path = path();
        let mut state = HubState::open(&path).unwrap();
        let conversation = ConversationId::new();
        state.ensure_conversation(conversation.clone()).unwrap();
        state
            .record_relay_cursor("relay-a", &conversation, 1_000_000)
            .unwrap();
        assert_eq!(state.relay_cursor("relay-a", &conversation), 1_000_000);
        assert_eq!(state.relay_cursor("relay-b", &conversation), 0);
        assert_eq!(state.conversation(&conversation).unwrap().next_sequence, 0);
        state
            .apply_task_frame(
                "authenticated-frame-id".into(),
                conversation.clone(),
                Some(TaskId::new()),
                0,
                "agent".into(),
                ConversationEventKind::TaskProgress,
                json!({"progress":"ok"}),
            )
            .unwrap();
        assert_eq!(
            state.conversation(&conversation).unwrap().events[0].sequence,
            1
        );
        let reopened = HubState::open(&path).unwrap();
        assert_eq!(reopened.relay_cursor("relay-a", &conversation), 1_000_000);
        assert_eq!(
            reopened.conversation(&conversation).unwrap().events[0].sequence,
            1
        );
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
