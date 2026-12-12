//! Durable Hub-side state. The Hub is a cache and coordinator, never the sole
//! owner of a conversation: every mutation has a stable event id and can be
//! replayed safely after reconnecting on another device.

use anyhow::{Context, Result, ensure};
use gap::{
    Artifact, ConversationEvent, ConversationEventKind, ConversationId, DeviceId, SideTaskId,
    TaskEventId, TaskId, TaskState,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::io::Read;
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
    /// Cancellation intent is not an execution outcome. Cleared by an authorized terminal update.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cancellation_requested_at_ms: Option<u64>,
    /// Fixed agent/coordinator × conversation-event/direct-frame status domains.
    /// A synthesized local history sequence never advances these watermarks.
    #[serde(default)]
    status_watermarks: [u64; 4],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_progress: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assigned_agent: Option<String>,
    /// Authenticated coordinator permitted to synthesize task events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coordinator: Option<String>,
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
    /// One immutable publication receipt, independent of prunable conversation history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_event: Option<ConversationEvent>,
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
    /// Never evict execution receipts: exhaustion rejects new continuations.
    #[serde(default)]
    continue_receipts: BTreeMap<String, ContinueReceipt>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContinueReceipt {
    pub sender: String,
    pub incoming_frame_id: String,
    pub parent_task_id: TaskId,
    pub body_digest: String,
    pub task_id: TaskId,
    pub conversation_id: ConversationId,
    pub assigned_agent: String,
    pub request: Value,
    /// Assign this to FrameDraft.id BEFORE sealing the outbound TaskSend.
    pub request_frame_id: String,
    #[serde(default)]
    pub dispatched: bool,
}

// Bounded JSON snapshots, not an unbounded log or automatic identity eviction.
// Limit changes require an explicit operator migration once identity caps fill.
#[derive(Clone, Copy)]
struct Limits {
    snapshot_bytes: usize,
    conversations: usize,
    tasks: usize,
    side_tasks: usize,
    side_messages: usize,
    leases: usize,
    cursors: usize,
    receipts: usize,
    seen_ids: usize,
    events_per_conversation: usize,
    events_total: usize,
    event_bytes: usize,
    conversation_event_bytes: usize,
    total_event_bytes: usize,
    record_bytes: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            snapshot_bytes: 32 * 1024 * 1024,
            conversations: 1024,
            tasks: 4096,
            side_tasks: 256,
            side_messages: 128,
            leases: 4096,
            cursors: 4096,
            receipts: 4096,
            seen_ids: 131_072,
            events_per_conversation: 512,
            events_total: 8192,
            event_bytes: 256 * 1024,
            conversation_event_bytes: 1024 * 1024,
            total_event_bytes: 8 * 1024 * 1024,
            record_bytes: 512 * 1024,
        }
    }
}

/// Deterministic admission rejection, distinct from serialization/storage I/O.
/// Only untrusted event ingress converts this to Ok(false), after rollback.
#[derive(Debug)]
struct AdmissionRejected(&'static str);
impl std::fmt::Display for AdmissionRejected {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.0)
    }
}
impl std::error::Error for AdmissionRejected {}

#[derive(Clone, Copy)]
enum StatusOrder {
    Conversation(u64),
    Direct(u64),
}
impl StatusOrder {
    fn sequence(self) -> u64 {
        match self {
            Self::Conversation(sequence) | Self::Direct(sequence) => sequence,
        }
    }
    fn slot(self, task: &TaskRecord, source: &str) -> usize {
        let coordinator = usize::from(task.assigned_agent.as_deref() != Some(source));
        coordinator
            + if matches!(self, Self::Direct(_)) {
                2
            } else {
                0
            }
    }
}

/// A replica can miss intermediate states; the execution graph itself stays strict.
fn observed_state_allowed(current: TaskState, next: TaskState) -> bool {
    if current.is_terminal() {
        return false;
    }
    let states = [
        TaskState::Queued,
        TaskState::Assigned,
        TaskState::Accepted,
        TaskState::Running,
        TaskState::Waiting,
        TaskState::Completed,
        TaskState::Failed,
        TaskState::Cancelled,
    ];
    let mut pending = vec![current];
    let mut visited = Vec::new();
    while let Some(state) = pending.pop() {
        if state == next {
            return true;
        }
        if visited.contains(&state) {
            continue;
        }
        visited.push(state);
        pending.extend(
            states
                .into_iter()
                .filter(|candidate| state.can_transition_to(*candidate)),
        );
    }
    false
}

pub struct HubState {
    path: PathBuf,
    inner: StoredState,
    limits: Limits,
}

impl HubState {
    pub fn open(path: impl Into<PathBuf>) -> Result<Self> {
        Self::open_with_limits(path.into(), Limits::default())
    }

    fn open_with_limits(path: PathBuf, limits: Limits) -> Result<Self> {
        gap::check_private_parent(&path)?;
        let existed = gap::ensure_private_file(&path)?;
        let mut inner: StoredState = if existed {
            let file = std::fs::File::open(&path)?;
            ensure!(
                file.metadata()?.len() <= limits.snapshot_bytes as u64,
                "hub snapshot exceeds byte quota; preserve and repair explicitly"
            );
            let mut bytes = Vec::new();
            file.take(limits.snapshot_bytes as u64 + 1)
                .read_to_end(&mut bytes)?;
            ensure!(
                bytes.len() <= limits.snapshot_bytes,
                "hub snapshot exceeds byte quota"
            );
            serde_json::from_slice(&bytes)
                .with_context(|| format!("parse hub state {}", path.display()))?
        } else {
            StoredState::default()
        };
        let mut needs_flush = !existed;
        // Legacy retained bodies are also replay identities. Never discard an ID
        // merely because its body is no longer retained.
        for conversation in inner.conversations.values_mut() {
            for event in &conversation.events {
                needs_flush |= inner.seen_event_ids.insert(event.event_id.0.clone());
                needs_flush |= event.sequence > conversation.next_sequence;
                conversation.next_sequence = conversation.next_sequence.max(event.sequence);
            }
        }
        for (id, task) in &mut inner.tasks {
            let assignment = inner
                .conversations
                .get(&task.conversation_id.0)
                .and_then(|c| {
                    c.events.iter().find(|event| {
                        let agent = event.content.get("agent").and_then(Value::as_str);
                        event.task_id.as_ref() == Some(&task.task_id)
                            && event.kind == ConversationEventKind::TaskState
                            && event.content.get("state").and_then(Value::as_str)
                                == Some("assigned")
                            && agent.is_some_and(|a| !a.is_empty())
                            && task
                                .assigned_agent
                                .as_deref()
                                .is_none_or(|a| Some(a) == agent)
                    })
                });
            if task.assigned_agent.is_none() {
                task.assigned_agent = assignment
                    .and_then(|e| e.content.get("agent"))
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                needs_flush |= task.assigned_agent.is_some();
            }
            if task.coordinator.is_none() {
                task.coordinator = assignment
                    .map(|e| e.source.clone())
                    .or_else(|| inner.leases.get(id).map(|l| l.owner_device_id.clone()));
                needs_flush |= task.coordinator.is_some();
            }
        }
        let mut state = Self {
            path,
            inner,
            limits,
        };
        // Reject identity/count overflow, including old snapshots. Only retained
        // histories can be pruned; there is no automatic replay-guard eviction.
        state.validate()?;
        needs_flush |= state.prune_histories()?;
        ensure!(
            serde_json::to_vec(&state.inner)?.len() <= limits.snapshot_bytes,
            "hub snapshot byte quota exhausted; preserve and repair explicitly"
        );
        if needs_flush {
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
    pub fn tasks(&self) -> Vec<TaskRecord> {
        self.inner.tasks.values().cloned().collect()
    }
    pub fn lease(&self, id: &TaskId) -> Option<TaskLease> {
        self.inner.leases.get(&id.0).cloned()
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

    /// Mutations are acknowledged only after the entire bounded snapshot commits.
    /// Includes rollback for validation, serialization and filesystem failures.
    fn transaction<T>(&mut self, change: impl FnOnce(&mut Self) -> Result<T>) -> Result<T> {
        let previous = self.inner.clone();
        let result = (|| {
            let value = change(self)?;
            self.prune_histories()?;
            self.flush()?;
            Ok(value)
        })();
        if result.is_err() {
            self.inner = previous;
        }
        result
    }

    /// Admit durable intent only. Network sends and the agent's outcome happen later.
    pub fn cancel_task(&mut self, task_id: &TaskId) -> Result<TaskRecord> {
        let task = self.task(task_id).context("unknown task")?;
        if task.state.is_terminal() || task.cancellation_requested_at_ms.is_some() {
            return Ok(task.clone());
        }
        ensure!(task.assigned_agent.is_some(), "task has no assigned agent");
        self.transaction(|s| {
            let task = s.inner.tasks.get_mut(&task_id.0).context("unknown task")?;
            task.cancellation_requested_at_ms = Some(now_ms());
            task.updated_at_ms = now_ms();
            Ok(task.clone())
        })
    }

    pub fn ensure_conversation(&mut self, id: ConversationId) -> Result<()> {
        if self.inner.conversations.contains_key(&id.0) {
            return Ok(());
        }
        self.transaction(|s| {
            s.ensure_conversation_inner(id);
            Ok(())
        })
    }
    fn ensure_conversation_inner(&mut self, id: ConversationId) {
        self.inner
            .conversations
            .entry(id.0.clone())
            .or_insert_with(|| ConversationRecord {
                conversation_id: id,
                ..ConversationRecord::default()
            });
    }

    pub fn append(
        &mut self,
        conversation_id: ConversationId,
        source: impl Into<String>,
        kind: ConversationEventKind,
        content: Value,
        task_id: Option<TaskId>,
    ) -> Result<ConversationEvent> {
        let source = source.into();
        self.transaction(|s| {
            // Trusted local coordinator calls may initialize missing legacy
            // ownership, unlike incoming peer projections.
            if let Some(task) = task_id.as_ref().and_then(|id| s.inner.tasks.get_mut(&id.0))
                && task.coordinator.is_none()
            {
                task.coordinator = Some(source.clone());
            }
            s.append_inner(conversation_id, source, kind, content, task_id, None)
        })
    }

    fn append_inner(
        &mut self,
        conversation_id: ConversationId,
        source: String,
        kind: ConversationEventKind,
        content: Value,
        task_id: Option<TaskId>,
        side_task_id: Option<SideTaskId>,
    ) -> Result<ConversationEvent> {
        let sequence = self
            .conversation(&conversation_id)
            .map(|c| c.next_sequence)
            .unwrap_or(0)
            .checked_add(1)
            .context("conversation sequence exhausted")?;
        let event = ConversationEvent {
            event_id: TaskEventId::new(),
            conversation_id,
            sequence,
            timestamp_ms: now_ms(),
            source,
            kind,
            content,
            task_id,
            side_task_id,
        };
        ensure!(
            self.task_event_allowed(&event),
            "task event violates assignment policy"
        );
        self.insert_event(event.clone(), None)?;
        Ok(event)
    }

    /// Authenticated conversation-event ordering is distinct from direct task frames.
    pub fn apply(&mut self, event: ConversationEvent, authenticated_source: &str) -> Result<bool> {
        let order = (event.sequence > 0).then_some(StatusOrder::Conversation(event.sequence));
        self.apply_with_order(event, authenticated_source, order)
    }

    fn apply_with_order(
        &mut self,
        event: ConversationEvent,
        authenticated_source: &str,
        order: Option<StatusOrder>,
    ) -> Result<bool> {
        if (event.task_id.is_some() && event.source != authenticated_source)
            || self.inner.seen_event_ids.contains(&event.event_id.0)
            || !self.task_event_allowed(&event)
        {
            return Ok(false);
        }
        if event.kind == ConversationEventKind::TaskState
            && let (Some(task), Some(order)) =
                (event.task_id.as_ref().and_then(|id| self.task(id)), order)
            && order.sequence() <= task.status_watermarks[order.slot(task, &event.source)]
        {
            return Ok(false);
        }
        match self.transaction(|s| {
            s.insert_event(event, order)?;
            Ok(true)
        }) {
            Err(error) if error.is::<AdmissionRejected>() => Ok(false),
            result => result,
        }
    }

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
        let Some(task) = task_id.as_ref().and_then(|id| self.task(id)) else {
            return Ok(false);
        };
        if task.conversation_id != conversation_id
            || task.assigned_agent.as_deref() != Some(source.as_str())
        {
            return Ok(false);
        }
        let order = (sequence > 0).then_some(StatusOrder::Direct(sequence));
        let sequence = if sequence == 0 {
            let Some(next) = self
                .conversation(&conversation_id)
                .map(|c| c.next_sequence)
                .unwrap_or(0)
                .checked_add(1)
            else {
                return Ok(false);
            };
            next
        } else {
            sequence
        };
        let sender = source.clone();
        self.apply_with_order(
            ConversationEvent {
                event_id: TaskEventId(frame_id),
                conversation_id,
                sequence,
                timestamp_ms: now_ms(),
                source,
                kind,
                content,
                task_id,
                side_task_id: None,
            },
            &sender,
            order,
        )
    }

    fn insert_event(&mut self, event: ConversationEvent, order: Option<StatusOrder>) -> Result<()> {
        ensure!(
            serde_json::to_vec(&event)?.len() <= self.limits.event_bytes,
            AdmissionRejected("event byte quota exceeded")
        );
        ensure!(
            self.inner.seen_event_ids.len() < self.limits.seen_ids,
            AdmissionRejected("event identity quota exhausted; admission closed")
        );
        self.inner.seen_event_ids.insert(event.event_id.0.clone());
        self.ensure_conversation_inner(event.conversation_id.clone());
        let record = self
            .inner
            .conversations
            .get_mut(&event.conversation_id.0)
            .expect("ensured");
        record.next_sequence = record.next_sequence.max(event.sequence);
        record.events.push(event.clone());
        record.events.sort_by(|a, b| {
            (a.sequence, a.timestamp_ms, &a.event_id.0).cmp(&(
                b.sequence,
                b.timestamp_ms,
                &b.event_id.0,
            ))
        });
        self.apply_task_projection(&event, order);
        Ok(())
    }

    fn task_event_allowed(&self, event: &ConversationEvent) -> bool {
        let Some(task_id) = &event.task_id else {
            return !matches!(
                event.kind,
                ConversationEventKind::TaskState
                    | ConversationEventKind::TaskProgress
                    | ConversationEventKind::TaskResult
            );
        };
        let Some(task) = self.task(task_id) else {
            // A coordinator can establish a NEW assignment, never overwrite one.
            return event.kind == ConversationEventKind::TaskState
                && event.content.get("state").and_then(Value::as_str) == Some("assigned")
                && event
                    .content
                    .get("agent")
                    .and_then(Value::as_str)
                    .is_some_and(|a| !a.is_empty());
        };
        if task.conversation_id != event.conversation_id
            || (task.assigned_agent.as_deref() != Some(event.source.as_str())
                && task.coordinator.as_deref() != Some(event.source.as_str()))
        {
            return false;
        }
        // Even an authorized sender cannot rewrite established ownership.
        if event
            .content
            .get("agent")
            .and_then(Value::as_str)
            .is_some_and(|a| Some(a) != task.assigned_agent.as_deref())
        {
            return false;
        }
        if event.kind == ConversationEventKind::TaskState {
            let Some(next) = event
                .content
                .get("state")
                .and_then(|value| serde_json::from_value::<TaskState>(value.clone()).ok())
            else {
                return false;
            };
            if !observed_state_allowed(task.state, next) {
                return false;
            }
        }
        if task.state.is_terminal()
            && matches!(
                event.kind,
                ConversationEventKind::TaskProgress | ConversationEventKind::TaskState
            )
        {
            return false;
        }
        if task.state.is_terminal() && event.kind == ConversationEventKind::TaskResult {
            let outcome = if event.content.get("ok").and_then(Value::as_bool) == Some(false) {
                TaskState::Failed
            } else {
                TaskState::Completed
            };
            // A terminal TaskStatus can precede its detailed TaskResult. Accept
            // that missing payload, but never undo cancellation or replace an
            // already committed outcome with a conflicting late result.
            return task.state == outcome
                && task
                    .result
                    .as_ref()
                    .is_none_or(|result| result == &event.content);
        }
        true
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
        self.transaction(|s| {
            ensure!(
                !s.inner.tasks.contains_key(&task_id.0),
                "task identity already exists"
            );
            let coordinator = s
                .inner
                .leases
                .get(&task_id.0)
                .map(|l| l.owner_device_id.clone());
            let task = new_task(
                task_id,
                conversation_id,
                assigned_agent,
                coordinator,
                state,
                result,
                error,
            );
            s.inner.tasks.insert(task.task_id.0.clone(), task);
            Ok(())
        })
    }
    pub fn set_task_request(&mut self, task_id: &TaskId, request: Value) -> Result<()> {
        self.transaction(|s| {
            let task = s
                .inner
                .tasks
                .get_mut(&task_id.0)
                .context("task not found")?;
            ensure!(
                task.request.as_ref().is_none_or(|r| r == &request),
                "task request identity cannot change"
            );
            task.request = Some(request);
            task.updated_at_ms = now_ms();
            Ok(())
        })
    }

    /// Reserve BEFORE dispatch, under the state lock. `true` means newly reserved.
    /// Replay returns the original outbound identity/body, not freshly derived
    /// session state. To recover a lost send, reseal that same ID/body; the agent
    /// deduplicates it durably. Never mint a new TaskSend ID on retry.
    #[allow(clippy::too_many_arguments)]
    pub fn reserve_task_continue(
        &mut self,
        sender: &str,
        incoming_frame_id: &str,
        parent_task_id: &TaskId,
        incoming_body: &Value,
        child_request: Value,
        coordinator: &str,
        ttl_ms: u64,
    ) -> Result<(ContinueReceipt, bool)> {
        ensure!(
            !sender.is_empty() && !incoming_frame_id.is_empty(),
            "missing authenticated continuation identity"
        );
        let key = digest_json(&(sender, incoming_frame_id))?;
        let body_digest = digest_json(incoming_body)?;
        if let Some(receipt) = self.inner.continue_receipts.get(&key) {
            ensure!(
                receipt.sender == sender
                    && receipt.parent_task_id == *parent_task_id
                    && receipt.body_digest == body_digest,
                "continuation frame identity conflict"
            );
            return Ok((receipt.clone(), false));
        }
        let parent = self.task(parent_task_id).context("parent task not found")?;
        let receipt = ContinueReceipt {
            sender: sender.to_owned(),
            incoming_frame_id: incoming_frame_id.to_owned(),
            parent_task_id: parent_task_id.clone(),
            body_digest,
            task_id: TaskId::new(),
            conversation_id: parent.conversation_id.clone(),
            assigned_agent: parent
                .assigned_agent
                .clone()
                .context("parent has no assigned agent")?,
            request: child_request,
            request_frame_id: uuid::Uuid::new_v4().to_string(),
            dispatched: false,
        };
        self.transaction(|s| {
            let mut task = new_task(
                receipt.task_id.clone(),
                receipt.conversation_id.clone(),
                receipt.assigned_agent.clone(),
                Some(coordinator.to_owned()),
                TaskState::Assigned,
                None,
                None,
            );
            task.request = Some(receipt.request.clone());
            s.inner.tasks.insert(task.task_id.0.clone(), task);
            s.inner.leases.insert(
                receipt.task_id.0.clone(),
                TaskLease {
                    task_id: receipt.task_id.clone(),
                    owner_device_id: coordinator.to_owned(),
                    expires_at_ms: now_ms().saturating_add(ttl_ms),
                },
            );
            s.inner.continue_receipts.insert(key, receipt.clone());
            Ok((receipt, true))
        })
    }

    pub fn mark_continue_dispatched(
        &mut self,
        sender: &str,
        incoming_frame_id: &str,
    ) -> Result<()> {
        let key = digest_json(&(sender, incoming_frame_id))?;
        let receipt = self
            .inner
            .continue_receipts
            .get(&key)
            .context("continuation receipt not found")?;
        if receipt.dispatched {
            return Ok(());
        }
        self.transaction(|s| {
            s.inner
                .continue_receipts
                .get_mut(&key)
                .expect("checked")
                .dispatched = true;
            Ok(())
        })
    }

    pub fn start_side_task(
        &mut self,
        conversation_id: ConversationId,
        instruction: String,
    ) -> Result<SideTaskRecord> {
        let inherited_context = self
            .conversation(&conversation_id)
            .map(bounded_context)
            .unwrap_or_default();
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
            result_event: None,
            created_at_ms: now,
            updated_at_ms: now,
        };
        self.transaction(|s| {
            s.inner
                .side_tasks
                .insert(side.side_task_id.0.clone(), side.clone());
            Ok(side)
        })
    }
    pub fn append_side_message(&mut self, id: &SideTaskId, message: Value) -> Result<()> {
        self.transaction(|s| {
            let side = s
                .inner
                .side_tasks
                .get_mut(&id.0)
                .context("unknown side task")?;
            ensure!(
                side.state == SideTaskState::Running,
                "side task is not running"
            );
            side.messages.push(message);
            side.updated_at_ms = now_ms();
            Ok(())
        })
    }
    /// Check before calling a model: completed work is published from its receipt.
    pub fn side_task_result(
        &self,
        id: &SideTaskId,
        source: &str,
    ) -> Result<Option<ConversationEvent>> {
        let side = self.side_task(id).context("unknown side task")?;
        if side.state == SideTaskState::Running {
            return Ok(None);
        }
        ensure!(
            side.state == SideTaskState::Completed,
            "side task is not running"
        );
        let event = side.result_event.as_ref().context(
            "legacy side completion has no publication receipt; explicit recovery required",
        )?;
        ensure!(
            event.source == source,
            "side result belongs to another publishing identity"
        );
        Ok(Some(event.clone()))
    }

    pub fn compact_side_task(
        &mut self,
        id: &SideTaskId,
        source: &str,
        conclusions: Vec<String>,
        file_changes: Vec<String>,
        artifacts: Vec<String>,
        unresolved: Vec<String>,
    ) -> Result<ConversationEvent> {
        ensure!(
            !source.is_empty(),
            "missing side-result publishing identity"
        );
        if let Some(event) = self.side_task_result(id, source)? {
            return Ok(event);
        }
        self.transaction(|s| {
            let side = s
                .inner
                .side_tasks
                .get_mut(&id.0)
                .context("unknown side task")?;
            side.state = SideTaskState::Completed;
            side.conclusions = conclusions;
            side.file_changes = file_changes;
            side.artifacts = artifacts;
            side.unresolved = unresolved;
            side.updated_at_ms = now_ms();
            let conversation_id = side.conversation_id.clone();
            let content = side_result_content(side);
            let event = s.append_inner(
                conversation_id,
                source.to_owned(),
                ConversationEventKind::SideTaskResult,
                content,
                None,
                Some(id.clone()),
            )?;
            s.inner
                .side_tasks
                .get_mut(&id.0)
                .expect("checked")
                .result_event = Some(event.clone());
            Ok(event)
        })
    }

    pub fn acquire_lease(
        &mut self,
        task_id: TaskId,
        owner_device_id: impl Into<String>,
        ttl_ms: u64,
    ) -> Result<bool> {
        let now = now_ms();
        let owner_device_id = owner_device_id.into();
        if self
            .inner
            .leases
            .get(&task_id.0)
            .is_some_and(|l| l.expires_at_ms > now && l.owner_device_id != owner_device_id)
        {
            return Ok(false);
        }
        self.transaction(|s| {
            s.inner.leases.insert(
                task_id.0.clone(),
                TaskLease {
                    task_id,
                    owner_device_id,
                    expires_at_ms: now.saturating_add(ttl_ms),
                },
            );
            Ok(true)
        })
    }
    pub fn renew_lease(
        &mut self,
        task_id: &TaskId,
        owner_device_id: &str,
        ttl_ms: u64,
    ) -> Result<bool> {
        if !self
            .inner
            .leases
            .get(&task_id.0)
            .is_some_and(|l| l.owner_device_id == owner_device_id)
        {
            return Ok(false);
        }
        self.transaction(|s| {
            s.inner
                .leases
                .get_mut(&task_id.0)
                .expect("checked")
                .expires_at_ms = now_ms().saturating_add(ttl_ms);
            Ok(true)
        })
    }
    pub fn release_lease(&mut self, task_id: &TaskId, owner_device_id: &str) -> Result<bool> {
        if !self
            .inner
            .leases
            .get(&task_id.0)
            .is_some_and(|l| l.owner_device_id == owner_device_id)
        {
            return Ok(false);
        }
        self.transaction(|s| {
            s.inner.leases.remove(&task_id.0);
            Ok(true)
        })
    }
    pub fn relay_cursor(&self, relay: &str, id: &ConversationId) -> u64 {
        self.inner
            .relay_cursors
            .get(relay)
            .and_then(|c| c.get(&id.0))
            .copied()
            .unwrap_or(0)
    }
    pub fn record_relay_cursor(
        &mut self,
        relay: &str,
        id: &ConversationId,
        cursor: u64,
    ) -> Result<()> {
        if cursor <= self.relay_cursor(relay, id) {
            return Ok(());
        }
        self.transaction(|s| {
            s.inner
                .relay_cursors
                .entry(relay.to_owned())
                .or_default()
                .insert(id.0.clone(), cursor);
            Ok(())
        })
    }

    fn apply_task_projection(&mut self, event: &ConversationEvent, order: Option<StatusOrder>) {
        let Some(id) = &event.task_id else {
            return;
        };
        if !matches!(
            event.kind,
            ConversationEventKind::TaskProgress
                | ConversationEventKind::TaskState
                | ConversationEventKind::TaskResult
        ) {
            return;
        }
        let task = self.inner.tasks.entry(id.0.clone()).or_insert_with(|| {
            new_task(
                id.clone(),
                event.conversation_id.clone(),
                event.content["agent"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
                Some(event.source.clone()),
                TaskState::Assigned,
                None,
                None,
            )
        });
        match event.kind {
            ConversationEventKind::TaskProgress => {
                task.latest_progress = event
                    .content
                    .get("progress")
                    .and_then(Value::as_str)
                    .or_else(|| event.content.as_str())
                    .map(str::to_owned);
            }
            ConversationEventKind::TaskState => {
                if let Some(state) = event
                    .content
                    .get("state")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                {
                    task.state = state;
                    if let Some(order) = order {
                        let slot = order.slot(task, &event.source);
                        task.status_watermarks[slot] = order.sequence();
                    }
                }
            }
            ConversationEventKind::TaskResult => {
                task.state = if event.content.get("ok").and_then(Value::as_bool) == Some(false) {
                    TaskState::Failed
                } else {
                    TaskState::Completed
                };
                task.result = Some(event.content.clone());
                task.error = event
                    .content
                    .get("error")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                if let Some(artifacts) = event
                    .content
                    .get("artifacts")
                    .and_then(|v| serde_json::from_value(v.clone()).ok())
                {
                    task.artifacts = artifacts;
                }
            }
            _ => {}
        }
        if task.state.is_terminal() {
            task.cancellation_requested_at_ms = None;
        }
        if let Some(attempts) = event.content.get("attempts").and_then(Value::as_array) {
            task.attempts = attempts.clone();
        }
        task.updated_at_ms = event.timestamp_ms;
    }

    fn prune_histories(&mut self) -> Result<bool> {
        let mut changed = false;
        let mut global = Vec::new();
        let mut total_bytes = 0usize;
        for (id, c) in &mut self.inner.conversations {
            let sizes = c
                .events
                .iter()
                .map(serde_json::to_vec)
                .collect::<std::result::Result<Vec<_>, _>>()?
                .into_iter()
                .map(|b| b.len())
                .collect::<Vec<_>>();
            let mut bytes: usize = sizes.iter().sum();
            let mut start = 0;
            while start < sizes.len()
                && (sizes.len() - start > self.limits.events_per_conversation
                    || bytes > self.limits.conversation_event_bytes)
            {
                bytes -= sizes[start];
                start += 1;
            }
            for (event, size) in c.events.iter().zip(&sizes).skip(start) {
                global.push((
                    event.timestamp_ms,
                    event.sequence,
                    event.event_id.0.clone(),
                    id.clone(),
                    *size,
                ));
            }
            changed |= start > 0;
            c.events.drain(..start);
            total_bytes += bytes;
        }
        global.sort();
        let mut removed = HashSet::new();
        let mut remaining = global.len();
        for (_, _, event_id, conversation_id, size) in global {
            if remaining <= self.limits.events_total && total_bytes <= self.limits.total_event_bytes
            {
                break;
            }
            removed.insert((conversation_id, event_id));
            remaining -= 1;
            total_bytes -= size;
        }
        changed |= !removed.is_empty();
        for (id, c) in &mut self.inner.conversations {
            c.events
                .retain(|e| !removed.contains(&(id.clone(), e.event_id.0.clone())));
        }
        for side in self.inner.side_tasks.values_mut() {
            let excess = side
                .messages
                .len()
                .saturating_sub(self.limits.side_messages);
            changed |= excess > 0;
            side.messages.drain(..excess);
        }
        Ok(changed)
    }

    fn validate(&self) -> Result<()> {
        let l = self.limits;
        ensure!(
            self.inner.conversations.len() <= l.conversations,
            AdmissionRejected("conversation quota exhausted")
        );
        ensure!(
            self.inner.tasks.len() <= l.tasks,
            AdmissionRejected("task identity quota exhausted")
        );
        ensure!(
            self.inner.side_tasks.len() <= l.side_tasks,
            AdmissionRejected("side-task quota exhausted")
        );
        ensure!(
            self.inner.leases.len() <= l.leases,
            AdmissionRejected("lease quota exhausted")
        );
        ensure!(
            self.inner.continue_receipts.len() <= l.receipts,
            AdmissionRejected("continuation receipt quota exhausted")
        );
        ensure!(
            self.inner.seen_event_ids.len() <= l.seen_ids,
            AdmissionRejected("event identity quota exhausted; admission closed")
        );
        ensure!(
            self.inner.relay_cursors.len() <= l.cursors
                && self
                    .inner
                    .relay_cursors
                    .values()
                    .map(BTreeMap::len)
                    .sum::<usize>()
                    <= l.cursors,
            AdmissionRejected("relay cursor quota exhausted")
        );
        for (id, c) in &self.inner.conversations {
            ensure!(
                *id == c.conversation_id.0 && c.compact_context.len() <= l.record_bytes,
                AdmissionRejected("invalid/oversize conversation")
            );
            for event in &c.events {
                ensure!(
                    event.conversation_id == c.conversation_id
                        && !event.event_id.0.is_empty()
                        && serde_json::to_vec(event)?.len() <= l.event_bytes,
                    AdmissionRejected("invalid/oversize retained event")
                );
            }
        }
        for (id, task) in &self.inner.tasks {
            ensure!(
                *id == task.task_id.0
                    && task.artifacts.len() <= 128
                    && task.attempts.len() <= 128
                    && (!task.state.is_terminal() || task.cancellation_requested_at_ms.is_none())
                    && serde_json::to_vec(task)?.len() <= l.record_bytes,
                AdmissionRejected("invalid/oversize task record")
            );
        }
        for side in self.inner.side_tasks.values() {
            ensure!(
                side.conclusions.len() <= 128
                    && side.file_changes.len() <= 128
                    && side.artifacts.len() <= 128
                    && side.unresolved.len() <= 128
                    && serde_json::to_vec(side)?.len() <= l.record_bytes,
                AdmissionRejected("side-task record quota exceeded")
            );
            if let Some(event) = &side.result_event {
                ensure!(
                    side.state == SideTaskState::Completed
                        && event.kind == ConversationEventKind::SideTaskResult
                        && event.conversation_id == side.conversation_id
                        && event.side_task_id.as_ref() == Some(&side.side_task_id)
                        && event.task_id.is_none()
                        && !event.source.is_empty()
                        && !event.event_id.0.is_empty()
                        && event.sequence > 0
                        && self.inner.seen_event_ids.contains(&event.event_id.0)
                        && event.content == side_result_content(side)
                        && serde_json::to_vec(event)?.len() <= l.event_bytes,
                    AdmissionRejected("invalid/oversize side-result publication receipt")
                );
            }
        }
        for receipt in self.inner.continue_receipts.values() {
            ensure!(
                self.inner.tasks.contains_key(&receipt.task_id.0)
                    && serde_json::to_vec(receipt)?.len() <= l.record_bytes,
                AdmissionRejected("invalid/oversize continuation receipt")
            );
        }
        Ok(())
    }
    fn flush(&self) -> Result<()> {
        self.validate()?;
        let bytes = serde_json::to_vec(&self.inner)?;
        ensure!(
            bytes.len() <= self.limits.snapshot_bytes,
            AdmissionRejected("hub snapshot byte quota exhausted")
        );
        // Destination ownership/type validation is a persistence failure too.
        // Mark only the write boundary: AdmissionRejected quotas above must
        // retain their type and existing bounded-state rejection semantics.
        gap::write_private_atomic(&self.path, &bytes)
            .map_err(crate::lifecycle::PersistenceFailure::from)?;
        Ok(())
    }
}

fn side_result_content(side: &SideTaskRecord) -> Value {
    json!({"side_task_id": side.side_task_id, "conclusions": side.conclusions,
        "file_changes": side.file_changes, "artifacts": side.artifacts, "unresolved": side.unresolved})
}

fn new_task(
    task_id: TaskId,
    conversation_id: ConversationId,
    agent: String,
    coordinator: Option<String>,
    state: TaskState,
    result: Option<Value>,
    error: Option<String>,
) -> TaskRecord {
    let artifacts = result
        .as_ref()
        .and_then(|v| v.get("artifacts"))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    TaskRecord {
        task_id,
        conversation_id,
        assigned_agent: Some(agent),
        coordinator,
        state,
        cancellation_requested_at_ms: None,
        status_watermarks: [0; 4],
        latest_progress: None,
        request: None,
        result,
        error,
        artifacts,
        attempts: Vec::new(),
        updated_at_ms: now_ms(),
    }
}
fn digest_json(value: &impl Serialize) -> Result<String> {
    Ok(Sha256::digest(serde_json::to_vec(value)?)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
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
    impl HubState {
        fn apply_trusted(&mut self, event: ConversationEvent) -> Result<bool> {
            let source = event.source.clone();
            self.apply(event, &source)
        }
    }
    fn path() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("guardian-hub-state-{}", uuid::Uuid::new_v4()));
        gap::ensure_private_dir(&dir).unwrap();
        dir.join("state.json")
    }
    fn task_status_event(
        conversation: &ConversationId,
        id: &TaskId,
        source: &str,
        sequence: u64,
        state: TaskState,
    ) -> ConversationEvent {
        let mut status = event(conversation, sequence, "status");
        status.task_id = Some(id.clone());
        status.source = source.to_owned();
        status.kind = ConversationEventKind::TaskState;
        status.content = json!({"state":state});
        status
    }

    #[test]
    fn status_watermarks_are_durable_and_isolate_sources_domains_and_local_sequences() {
        let path = path();
        let limits = Limits {
            events_per_conversation: 0,
            events_total: 0,
            ..Limits::default()
        };
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        let conversation = ConversationId::new();
        let id = TaskId::new();
        state
            .acquire_lease(id.clone(), "coordinator", 60_000)
            .unwrap();
        state
            .record_task(
                id.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Assigned,
                None,
                None,
            )
            .unwrap();
        state
            .apply_trusted(event(&conversation, 1_000_000, "unrelated history"))
            .unwrap();
        assert!(
            state
                .apply_task_frame(
                    "unsequenced".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    0,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"running"})
                )
                .unwrap()
        );
        assert_eq!(state.task(&id).unwrap().status_watermarks, [0; 4]);
        assert!(
            state
                .apply_task_frame(
                    "direct-one".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    1,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"waiting"})
                )
                .unwrap()
        );
        assert!(
            state
                .apply_trusted(task_status_event(
                    &conversation,
                    &id,
                    "agent",
                    1,
                    TaskState::Running
                ))
                .unwrap()
        );
        assert!(
            state
                .apply_trusted(task_status_event(
                    &conversation,
                    &id,
                    "coordinator",
                    1,
                    TaskState::Waiting
                ))
                .unwrap()
        );
        assert!(
            state
                .apply_task_frame(
                    "direct-two".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    2,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"running"})
                )
                .unwrap()
        );
        let before = snapshot(&state);
        for (frame, source, sequence, content) in [
            ("forged", "stranger", 1000, json!({"state":"waiting"})),
            ("backwards", "agent", 1000, json!({"state":"assigned"})),
            ("malformed", "agent", 1000, json!({"state":"not-a-state"})),
            ("stale", "agent", 1, json!({"state":"waiting"})),
        ] {
            assert!(
                !state
                    .apply_task_frame(
                        frame.into(),
                        conversation.clone(),
                        Some(id.clone()),
                        sequence,
                        source.into(),
                        ConversationEventKind::TaskState,
                        content
                    )
                    .unwrap()
            );
            assert_eq!(snapshot(&state), before);
        }
        assert!(
            state
                .apply_task_frame(
                    "direct-three".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    3,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"waiting"})
                )
                .unwrap()
        );
        state
            .append(
                conversation.clone(),
                "coordinator",
                ConversationEventKind::TaskState,
                json!({"state":"running"}),
                Some(id.clone()),
            )
            .unwrap();
        assert_eq!(state.task(&id).unwrap().status_watermarks, [1, 1, 3, 0]);
        assert!(state.conversation(&conversation).unwrap().events.is_empty());
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        assert!(
            !state
                .apply_trusted(task_status_event(
                    &conversation,
                    &id,
                    "agent",
                    1,
                    TaskState::Waiting
                ))
                .unwrap()
        );
        assert!(
            !state
                .apply_trusted(task_status_event(
                    &conversation,
                    &id,
                    "coordinator",
                    1,
                    TaskState::Waiting
                ))
                .unwrap()
        );
        assert!(
            state
                .apply_trusted(task_status_event(
                    &conversation,
                    &id,
                    "coordinator",
                    2,
                    TaskState::Waiting
                ))
                .unwrap()
        );
        assert!(
            state
                .apply_task_frame(
                    "direct-four".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    4,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"completed"})
                )
                .unwrap()
        );
        assert!(
            state
                .apply_task_frame(
                    "older-detail".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    1,
                    "agent".into(),
                    ConversationEventKind::TaskResult,
                    json!({"ok":true,"output":"late detail"})
                )
                .unwrap()
        );
        assert_eq!(
            state.task(&id).unwrap().result.as_ref().unwrap()["output"],
            "late detail"
        );
        assert!(
            !state
                .apply_task_frame(
                    "conflict".into(),
                    conversation,
                    Some(id),
                    5,
                    "agent".into(),
                    ConversationEventKind::TaskResult,
                    json!({"ok":false})
                )
                .unwrap()
        );
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn legacy_task_snapshots_default_ordering_without_inventing_remote_watermarks() {
        let path = path();
        let conversation = ConversationId::new();
        let id = TaskId::new();
        let mut state = HubState::open(&path).unwrap();
        state
            .record_task(
                id.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Running,
                None,
                None,
            )
            .unwrap();
        assert!(
            state
                .apply_task_frame(
                    "old-unsequenced".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    0,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"running"})
                )
                .unwrap()
        );
        let mut legacy = snapshot(&state);
        legacy["tasks"][&id.0]
            .as_object_mut()
            .unwrap()
            .remove("status_watermarks");
        legacy["tasks"][&id.0]
            .as_object_mut()
            .unwrap()
            .remove("cancellation_requested_at_ms");
        gap::write_private_atomic(&path, &serde_json::to_vec(&legacy).unwrap()).unwrap();
        let mut reopened = HubState::open(&path).unwrap();
        assert_eq!(reopened.task(&id).unwrap().status_watermarks, [0; 4]);
        assert!(
            reopened
                .apply_task_frame(
                    "real-first".into(),
                    conversation,
                    Some(id),
                    1,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"waiting"})
                )
                .unwrap()
        );
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn side_result_receipt_is_immutable_and_survives_pruning_restart_and_legacy_detection() {
        let path = path();
        let limits = Limits {
            events_per_conversation: 0,
            events_total: 0,
            ..Limits::default()
        };
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        let side = state
            .start_side_task(ConversationId::new(), "side".into())
            .unwrap();
        let result = state
            .compact_side_task(
                &side.side_task_id,
                "hub",
                vec!["done".into()],
                vec![],
                vec![],
                vec![],
            )
            .unwrap();
        assert_eq!(result.source, "hub");
        assert!(
            state
                .conversation(&side.conversation_id)
                .unwrap()
                .events
                .is_empty()
        );
        let before = snapshot(&state);
        let repeated = state
            .compact_side_task(
                &side.side_task_id,
                "hub",
                vec!["must not replace".into()],
                vec![],
                vec![],
                vec![],
            )
            .unwrap();
        assert_eq!(
            serde_json::to_value(repeated).unwrap(),
            serde_json::to_value(&result).unwrap()
        );
        assert_eq!(snapshot(&state), before);
        assert!(
            state
                .side_task_result(&side.side_task_id, "another-hub")
                .is_err()
        );
        let mut reopened = HubState::open_with_limits(path.clone(), limits).unwrap();
        assert_eq!(
            serde_json::to_value(
                reopened
                    .side_task_result(&side.side_task_id, "hub")
                    .unwrap()
            )
            .unwrap(),
            serde_json::to_value(Some(&result)).unwrap()
        );
        // Missing receipts on old completed sides are not fabricated from history.
        reopened
            .transaction(|s| {
                s.inner
                    .side_tasks
                    .get_mut(&side.side_task_id.0)
                    .unwrap()
                    .result_event = None;
                Ok(())
            })
            .unwrap();
        let legacy = snapshot(&reopened);
        assert!(
            reopened
                .side_task_result(&side.side_task_id, "hub")
                .unwrap_err()
                .to_string()
                .contains("legacy")
        );
        assert!(
            reopened
                .compact_side_task(
                    &side.side_task_id,
                    "hub",
                    vec!["new".into()],
                    vec![],
                    vec![],
                    vec![]
                )
                .is_err()
        );
        assert_eq!(snapshot(&reopened), legacy);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn side_receipt_quota_and_write_failures_roll_back_every_compaction_effect() {
        let path = path();
        let mut state = HubState::open(&path).unwrap();
        let side = state
            .start_side_task(ConversationId::new(), "side".into())
            .unwrap();
        let before = snapshot(&state);
        let bytes = std::fs::read(&path).unwrap();
        state.limits.record_bytes = serde_json::to_vec(&side).unwrap().len() + 64;
        assert!(
            state
                .compact_side_task(
                    &side.side_task_id,
                    "hub",
                    vec!["done".into()],
                    vec![],
                    vec![],
                    vec![]
                )
                .is_err()
        );
        assert_eq!(snapshot(&state), before);
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        state.limits = Limits::default();
        let saved = path.with_extension("saved");
        std::fs::rename(&path, &saved).unwrap();
        std::fs::create_dir(&path).unwrap();
        let error = state
            .compact_side_task(
                &side.side_task_id,
                "hub",
                vec!["done".into()],
                vec![],
                vec![],
                vec![],
            )
            .unwrap_err();
        assert!(error.is::<crate::lifecycle::PersistenceFailure>());
        assert_eq!(snapshot(&state), before);
        assert_eq!(std::fs::read(&saved).unwrap(), bytes);
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(&saved, &path).unwrap();
        assert_eq!(snapshot(&HubState::open(&path).unwrap()), before);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn logic_review_cancellation_waits_for_agent_outcome() {
        let path = path();
        let conversation = ConversationId::new();
        let id = TaskId::new();
        let mut state = HubState::open(&path).unwrap();
        state
            .record_task(
                id.clone(),
                conversation,
                "agent".into(),
                TaskState::Running,
                None,
                None,
            )
            .unwrap();
        state.cancel_task(&id).unwrap();
        assert_eq!(
            state.task(&id).unwrap().state,
            TaskState::Running,
            "a cancellation request is not an assigned-agent outcome"
        );
        assert_eq!(
            HubState::open(&path).unwrap().task(&id).unwrap().state,
            TaskState::Running
        );
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn logic_review_side_result_authenticates_as_publishing_hub() {
        let path = path();
        let mut state = HubState::open(&path).unwrap();
        let side = state
            .start_side_task(ConversationId::new(), "inspect".into())
            .unwrap();
        let event = state
            .compact_side_task(
                &side.side_task_id,
                "hub",
                vec!["done".into()],
                vec![],
                vec![],
                vec![],
            )
            .unwrap();
        let frame = gap::Frame::draft(
            "hub",
            "bus",
            gap::Kind::ConversationEvent,
            &serde_json::to_value(&event).unwrap(),
        )
        .with_conversation(event.conversation_id.clone())
        .as_event(event.event_id.clone(), event.sequence)
        .seal(&[1; 32]);
        assert!(
            frame.is_ok(),
            "a committed side result must authenticate as its publishing Hub: {frame:?}"
        );
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn logic_review_status_cannot_regress_execution_phase() {
        let path = path();
        let conversation = ConversationId::new();
        let id = TaskId::new();
        let mut state = HubState::open(&path).unwrap();
        state
            .record_task(
                id.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Assigned,
                None,
                None,
            )
            .unwrap();
        assert!(
            state
                .apply_task_frame(
                    "running".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    10,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"running"})
                )
                .unwrap()
        );
        let before = snapshot(&state);
        assert!(
            !state
                .apply_task_frame(
                    "late-accepted".into(),
                    conversation,
                    Some(id),
                    11,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"accepted"})
                )
                .unwrap(),
            "a newer status sequence cannot justify a backwards execution stage"
        );
        assert_eq!(snapshot(&state), before);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn logic_review_stale_active_status_does_not_overwrite_newer_status() {
        let path = path();
        let conversation = ConversationId::new();
        let id = TaskId::new();
        let mut state = HubState::open(&path).unwrap();
        state
            .record_task(
                id.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Running,
                None,
                None,
            )
            .unwrap();
        assert!(
            state
                .apply_task_frame(
                    "waiting".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    20,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"waiting"})
                )
                .unwrap()
        );
        let before = snapshot(&state);
        assert!(
            !state
                .apply_task_frame(
                    "stale-running".into(),
                    conversation,
                    Some(id),
                    19,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"running"})
                )
                .unwrap(),
            "legal Running/Waiting cycles still require fresh authenticated ordering"
        );
        assert_eq!(snapshot(&state), before);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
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
        assert!(state.apply_trusted(newer.clone()).unwrap());
        assert!(state.apply_trusted(older).unwrap());
        assert!(!state.apply_trusted(newer).unwrap());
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
                "hub",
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
                json!({"state":"assigned", "agent":"windows-agent"}),
                Some(task.clone()),
            )
            .unwrap();
        // Phone opens while the originating Mac is gone and applies backlog.
        let mut phone = HubState::open(&phone_path).unwrap();
        assert!(phone.apply_trusted(dispatched).unwrap());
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
        assert!(phone.apply_trusted(completed.clone()).unwrap());
        // The original client reconnects, gets both events, and a duplicate
        // replay cannot produce a second result or execute anything again.
        assert!(mac.apply_trusted(completed.clone()).unwrap());
        assert!(!mac.apply_trusted(completed).unwrap());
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
            .apply_trusted(ConversationEvent {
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
            .apply_trusted(ConversationEvent {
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
        let requested = state.cancel_task(&task).unwrap();
        assert_eq!(requested.assigned_agent.as_deref(), Some("agent"));
        assert_eq!(requested.state, TaskState::Running);
        assert!(requested.cancellation_requested_at_ms.is_some());
        let before = snapshot(&state);
        state.cancel_task(&task).unwrap();
        assert_eq!(snapshot(&state), before);
        let mut reopened = HubState::open(&path).unwrap();
        assert_eq!(snapshot(&reopened), before);
        assert!(
            reopened
                .apply_task_frame(
                    "agent-cancelled".into(),
                    reopened.task(&task).unwrap().conversation_id.clone(),
                    Some(task.clone()),
                    1,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"cancelled"})
                )
                .unwrap()
        );
        assert_eq!(reopened.task(&task).unwrap().state, TaskState::Cancelled);
        assert!(
            reopened
                .task(&task)
                .unwrap()
                .cancellation_requested_at_ms
                .is_none()
        );
        let before = snapshot(&reopened);
        assert_eq!(
            reopened.cancel_task(&task).unwrap().state,
            TaskState::Cancelled
        );
        assert_eq!(snapshot(&reopened), before);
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
        let task = TaskId::new();
        state
            .record_task(
                task.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Assigned,
                None,
                None,
            )
            .unwrap();
        state
            .apply_task_frame(
                "authenticated-frame-id".into(),
                conversation.clone(),
                Some(task),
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
    fn event(conversation_id: &ConversationId, sequence: u64, text: &str) -> ConversationEvent {
        ConversationEvent {
            event_id: TaskEventId::new(),
            conversation_id: conversation_id.clone(),
            sequence,
            timestamp_ms: sequence,
            source: "peer".into(),
            kind: ConversationEventKind::Message,
            content: json!(text),
            task_id: None,
            side_task_id: None,
        }
    }
    fn snapshot(state: &HubState) -> Value {
        serde_json::to_value(&state.inner).unwrap()
    }

    #[test]
    fn retained_history_prunes_bodies_but_keeps_replay_guards_sequences_and_cursors() {
        let path = path();
        let limits = Limits {
            events_per_conversation: 2,
            events_total: 3,
            ..Limits::default()
        };
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        let a = ConversationId::new();
        let b = ConversationId::new();
        let oldest = event(&a, 1, "pruned");
        state.apply_trusted(oldest.clone()).unwrap();
        for sequence in 2..=5 {
            state.apply_trusted(event(&a, sequence, "a")).unwrap();
        }
        for sequence in 6..=7 {
            state.apply_trusted(event(&b, sequence, "b")).unwrap();
        }
        state.record_relay_cursor("relay", &a, 9000).unwrap();
        assert_eq!(
            state
                .conversations()
                .iter()
                .map(|c| c.events.len())
                .sum::<usize>(),
            3
        );
        assert!(
            state
                .conversation(&a)
                .unwrap()
                .events
                .iter()
                .all(|e| e.sequence >= 4)
        );
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        assert!(!state.apply_trusted(oldest).unwrap());
        assert_eq!(state.inner.seen_event_ids.len(), 7);
        assert_eq!(state.conversation(&a).unwrap().next_sequence, 5);
        assert_eq!(state.relay_cursor("relay", &a), 9000);
        let next = state
            .append(
                a.clone(),
                "local",
                ConversationEventKind::Message,
                json!("new"),
                None,
            )
            .unwrap();
        assert_eq!(next.sequence, 6);
        assert_eq!(state.relay_cursor("relay", &a), 9000);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn retained_event_byte_budgets_apply_per_conversation_and_globally() {
        let path = path();
        let a = ConversationId::new();
        let b = ConversationId::new();
        let first = event(&a, 1, &"x".repeat(300));
        let size = serde_json::to_vec(&first).unwrap().len();
        let limits = Limits {
            conversation_event_bytes: size + 20,
            total_event_bytes: size + 20,
            ..Limits::default()
        };
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        state.apply_trusted(first.clone()).unwrap();
        state.apply_trusted(event(&a, 2, &"x".repeat(300))).unwrap();
        assert_eq!(state.conversation(&a).unwrap().events.len(), 1);
        state.apply_trusted(event(&b, 3, &"x".repeat(300))).unwrap();
        assert!(state.conversation(&a).unwrap().events.is_empty());
        assert_eq!(state.conversation(&b).unwrap().events.len(), 1);
        assert_eq!(state.conversation(&a).unwrap().next_sequence, 2);
        assert!(!state.apply_trusted(first).unwrap());
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn identity_quota_fails_closed_without_eviction_or_partial_admission() {
        let path = path();
        let conversation = ConversationId::new();
        let limits = Limits {
            seen_ids: 2,
            events_per_conversation: 1,
            ..Limits::default()
        };
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        let first = event(&conversation, 1, "one");
        state.apply_trusted(first.clone()).unwrap();
        state.apply_trusted(event(&conversation, 2, "two")).unwrap();
        let before = snapshot(&state);
        let disk = std::fs::read(&path).unwrap();
        assert!(
            !state
                .apply_trusted(event(&ConversationId::new(), 500, "full"))
                .unwrap()
        );
        assert!(
            state
                .append(
                    conversation.clone(),
                    "hub",
                    ConversationEventKind::Message,
                    json!("full"),
                    None
                )
                .is_err()
        );
        assert_eq!(snapshot(&state), before);
        assert_eq!(std::fs::read(&path).unwrap(), disk);
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        assert!(!state.apply_trusted(first).unwrap());
        assert_eq!(state.conversation(&conversation).unwrap().next_sequence, 2);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn object_and_cursor_caps_roll_back_new_entries_without_losing_old_ones() {
        let path = path();
        let limits = Limits {
            conversations: 1,
            tasks: 1,
            side_tasks: 1,
            leases: 1,
            cursors: 1,
            ..Limits::default()
        };
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        let conversation = ConversationId::new();
        let task = TaskId::new();
        state.ensure_conversation(conversation.clone()).unwrap();
        state
            .record_task(
                task.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Assigned,
                None,
                None,
            )
            .unwrap();
        state
            .start_side_task(conversation.clone(), "side".into())
            .unwrap();
        state.acquire_lease(task.clone(), "hub", 1000).unwrap();
        state.record_relay_cursor("r1", &conversation, 10).unwrap();
        let before = snapshot(&state);
        assert!(state.ensure_conversation(ConversationId::new()).is_err());
        assert!(
            state
                .record_task(
                    TaskId::new(),
                    conversation.clone(),
                    "agent".into(),
                    TaskState::Assigned,
                    None,
                    None
                )
                .is_err()
        );
        assert!(
            state
                .start_side_task(conversation.clone(), "overflow".into())
                .is_err()
        );
        assert!(state.acquire_lease(TaskId::new(), "hub", 1000).is_err());
        assert!(state.record_relay_cursor("r2", &conversation, 20).is_err());
        assert!(
            state
                .record_relay_cursor("r1", &ConversationId::new(), 20)
                .is_err()
        );
        assert_eq!(snapshot(&state), before);
        state.record_relay_cursor("r1", &conversation, 11).unwrap();
        assert_eq!(state.relay_cursor("r1", &conversation), 11);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn side_messages_are_bounded_and_compaction_failure_is_atomic() {
        let path = path();
        let limits = Limits {
            side_messages: 2,
            seen_ids: 0,
            ..Limits::default()
        };
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        let side = state
            .start_side_task(ConversationId::new(), "side".into())
            .unwrap();
        for n in 0..5 {
            state
                .append_side_message(&side.side_task_id, json!(n))
                .unwrap();
        }
        assert_eq!(
            state.side_task(&side.side_task_id).unwrap().messages,
            vec![json!(3), json!(4)]
        );
        let before = snapshot(&state);
        assert!(
            state
                .compact_side_task(
                    &side.side_task_id,
                    "hub",
                    vec!["done".into()],
                    vec![],
                    vec![],
                    vec![]
                )
                .is_err()
        );
        assert_eq!(snapshot(&state), before);
        assert_eq!(
            HubState::open_with_limits(path.clone(), limits)
                .unwrap()
                .side_task(&side.side_task_id)
                .unwrap()
                .state,
            SideTaskState::Running
        );
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn snapshot_and_io_failures_rollback_and_existing_conversation_needs_no_flush() {
        let path = path();
        let conversation = ConversationId::new();
        let mut state = HubState::open(&path).unwrap();
        state.ensure_conversation(conversation.clone()).unwrap();
        let before = snapshot(&state);
        state.limits.snapshot_bytes = std::fs::metadata(&path).unwrap().len() as usize;
        assert!(
            state
                .append(
                    conversation.clone(),
                    "hub",
                    ConversationEventKind::Message,
                    json!("overflow"),
                    None
                )
                .is_err()
        );
        assert_eq!(snapshot(&state), before);
        state.limits = Limits::default();
        let actual_path = state.path.clone();
        state.path = actual_path.with_extension("blocked");
        std::fs::create_dir(&state.path).unwrap();
        state.ensure_conversation(conversation.clone()).unwrap(); // Already present: no I/O.
        assert!(state.ensure_conversation(ConversationId::new()).is_err());
        assert!(state.acquire_lease(TaskId::new(), "hub", 100).is_err());
        assert!(state.record_relay_cursor("new", &conversation, 1).is_err());
        assert_eq!(snapshot(&state), before);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn oversize_or_over_identity_cap_legacy_snapshot_is_preserved_not_reset() {
        let path = path();
        gap::write_private_atomic(&path, b"not json, but oversized").unwrap();
        let bytes = std::fs::read(&path).unwrap();
        let err = HubState::open_with_limits(
            path.clone(),
            Limits {
                snapshot_bytes: 8,
                ..Limits::default()
            },
        )
        .err()
        .unwrap();
        assert!(err.to_string().contains("byte quota"));
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        let mut legacy = StoredState::default();
        legacy.seen_event_ids.insert("old".into());
        gap::write_private_atomic(&path, &serde_json::to_vec(&legacy).unwrap()).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert!(
            HubState::open_with_limits(
                path.clone(),
                Limits {
                    seen_ids: 0,
                    ..Limits::default()
                }
            )
            .is_err()
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn task_projection_requires_known_assignment_conversation_and_authenticated_source() {
        let path = path();
        let conversation = ConversationId::new();
        let task_id = TaskId::new();
        let mut state = HubState::open(&path).unwrap();
        state.acquire_lease(task_id.clone(), "hub", 60_000).unwrap();
        state
            .record_task(
                task_id.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Assigned,
                None,
                None,
            )
            .unwrap();
        let before = snapshot(&state);
        for (id, conv, source) in [
            (None, conversation.clone(), "agent"),
            (Some(TaskId::new()), conversation.clone(), "agent"),
            (Some(task_id.clone()), ConversationId::new(), "agent"),
            (Some(task_id.clone()), conversation.clone(), "stranger"),
            (Some(task_id.clone()), conversation.clone(), "hub"),
        ] {
            assert!(
                !state
                    .apply_task_frame(
                        uuid::Uuid::new_v4().to_string(),
                        conv,
                        id,
                        0,
                        source.into(),
                        ConversationEventKind::TaskResult,
                        json!({"ok":true})
                    )
                    .unwrap()
            );
        }
        let mut forged = event(&conversation, 10, "bad");
        forged.task_id = Some(task_id.clone());
        forged.source = "hub".into();
        forged.kind = ConversationEventKind::TaskResult;
        forged.content = json!({"ok":true});
        assert!(!state.apply(forged.clone(), "stranger").unwrap());
        forged.source = "stranger".into();
        assert!(!state.apply(forged, "stranger").unwrap());
        assert_eq!(snapshot(&state), before);
        assert!(
            state
                .apply_task_frame(
                    "valid".into(),
                    conversation.clone(),
                    Some(task_id.clone()),
                    0,
                    "agent".into(),
                    ConversationEventKind::TaskProgress,
                    json!({"progress":"ok"})
                )
                .unwrap()
        );
        let mut coordinator = event(&conversation, 2, "");
        coordinator.source = "hub".into();
        coordinator.task_id = Some(task_id.clone());
        coordinator.kind = ConversationEventKind::TaskResult;
        coordinator.content = json!({"ok":true});
        assert!(state.apply(coordinator, "hub").unwrap());
        assert_eq!(state.task(&task_id).unwrap().state, TaskState::Completed);
        assert_eq!(
            state.task(&task_id).unwrap().assigned_agent.as_deref(),
            Some("agent")
        );
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn imported_task_ownership_survives_restart_and_cannot_be_overwritten_by_peer() {
        let path = path();
        let conversation = ConversationId::new();
        let id = TaskId::new();
        let mut state = HubState::open(&path).unwrap();
        let mut assignment = event(&conversation, 1, "");
        assignment.source = "coordinator".into();
        assignment.kind = ConversationEventKind::TaskState;
        assignment.content = json!({"state":"assigned", "agent":"agent"});
        assignment.task_id = Some(id.clone());
        state.apply(assignment.clone(), "coordinator").unwrap();
        let mut state = HubState::open(&path).unwrap();
        assert_eq!(
            state.task(&id).unwrap().coordinator.as_deref(),
            Some("coordinator")
        );
        let before = snapshot(&state);
        assignment.event_id = TaskEventId::new();
        assignment.source = "other".into();
        assignment.content = json!({"state":"assigned", "agent":"other"});
        assert!(!state.apply(assignment, "other").unwrap());
        assert_eq!(snapshot(&state), before);
        // Remove new metadata to model a compatible legacy snapshot; infer the
        // original coordinator from its retained assignment, not an arbitrary peer.
        state.inner.tasks.get_mut(&id.0).unwrap().coordinator = None;
        state.flush().unwrap();
        let restored = HubState::open(&path).unwrap();
        assert_eq!(
            restored.task(&id).unwrap().coordinator.as_deref(),
            Some("coordinator")
        );
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn continuation_receipt_reserves_identity_request_and_lease_atomically_across_restart() {
        let path = path();
        let parent = TaskId::new();
        let conversation = ConversationId::new();
        let mut state = HubState::open(&path).unwrap();
        state
            .record_task(
                parent.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Completed,
                None,
                None,
            )
            .unwrap();
        let body = json!({"prompt":"continue"});
        let request = json!({"prompt":"continue", "session":"original"});
        let (first, created) = state
            .reserve_task_continue(
                "client",
                "frame",
                &parent,
                &body,
                request.clone(),
                "hub",
                60_000,
            )
            .unwrap();
        assert!(created);
        assert!(!first.dispatched);
        assert_eq!(
            state.task(&first.task_id).unwrap().request.as_ref(),
            Some(&request)
        );
        assert_eq!(
            state.task(&first.task_id).unwrap().coordinator.as_deref(),
            Some("hub")
        );
        assert_eq!(state.lease(&first.task_id).unwrap().owner_device_id, "hub");
        let mut state = HubState::open(&path).unwrap();
        let (again, created) = state
            .reserve_task_continue(
                "client",
                "frame",
                &parent,
                &body,
                json!({"session":"changed"}),
                "hub",
                60_000,
            )
            .unwrap();
        assert!(!created);
        assert!(!again.dispatched);
        assert_eq!(again.task_id, first.task_id);
        assert_eq!(again.request_frame_id, first.request_frame_id);
        assert_eq!(again.request, request);
        assert_eq!(state.tasks().len(), 2);
        let before = snapshot(&state);
        assert!(
            state
                .reserve_task_continue(
                    "client",
                    "frame",
                    &parent,
                    &json!({"prompt":"changed"}),
                    json!({}),
                    "hub",
                    60_000
                )
                .is_err()
        );
        assert_eq!(snapshot(&state), before);
        state.mark_continue_dispatched("client", "frame").unwrap();
        let mut state = HubState::open(&path).unwrap();
        let (again, created) = state
            .reserve_task_continue("client", "frame", &parent, &body, json!({}), "hub", 60_000)
            .unwrap();
        assert!(!created);
        assert!(again.dispatched);
        assert_eq!(again.task_id, first.task_id);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn continuation_caps_and_failed_dispatch_mark_preserve_receipts_without_eviction() {
        let path = path();
        let parent = TaskId::new();
        let limits = Limits {
            receipts: 1,
            ..Limits::default()
        };
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        state
            .record_task(
                parent.clone(),
                ConversationId::new(),
                "agent".into(),
                TaskState::Completed,
                None,
                None,
            )
            .unwrap();
        let body = json!({"prompt":"next"});
        let (first, _) = state
            .reserve_task_continue("c", "f1", &parent, &body, body.clone(), "hub", 60_000)
            .unwrap();
        let before = snapshot(&state);
        assert!(
            state
                .reserve_task_continue("c", "f2", &parent, &body, body.clone(), "hub", 60_000)
                .is_err()
        );
        assert_eq!(snapshot(&state), before);
        state.path = path.with_extension("blocked");
        std::fs::create_dir(&state.path).unwrap();
        assert!(state.mark_continue_dispatched("c", "f1").is_err());
        assert_eq!(snapshot(&state), before);
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        let (again, created) = state
            .reserve_task_continue("c", "f1", &parent, &body, body.clone(), "hub", 60_000)
            .unwrap();
        assert!(!created);
        assert!(!again.dispatched);
        assert_eq!(again.task_id, first.task_id);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn terminal_status_can_receive_its_result_without_reopening_cancelled_tasks() {
        let path = path();
        let conversation = ConversationId::new();
        let id = TaskId::new();
        let mut state = HubState::open(&path).unwrap();
        state
            .record_task(
                id.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Running,
                None,
                None,
            )
            .unwrap();
        assert!(
            state
                .apply_task_frame(
                    "status".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    1,
                    "agent".into(),
                    ConversationEventKind::TaskState,
                    json!({"state":"completed"})
                )
                .unwrap()
        );
        assert!(
            state
                .apply_task_frame(
                    "result".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    2,
                    "agent".into(),
                    ConversationEventKind::TaskResult,
                    json!({"ok":true,"output":"done"})
                )
                .unwrap()
        );
        assert_eq!(
            state.task(&id).unwrap().result.as_ref().unwrap()["output"],
            "done"
        );
        let cancelled = TaskId::new();
        state
            .record_task(
                cancelled.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Cancelled,
                None,
                None,
            )
            .unwrap();
        let before = snapshot(&state);
        assert!(
            !state
                .apply_task_frame(
                    "late".into(),
                    conversation,
                    Some(cancelled),
                    3,
                    "agent".into(),
                    ConversationEventKind::TaskResult,
                    json!({"ok":true})
                )
                .unwrap()
        );
        assert_eq!(snapshot(&state), before);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn authenticated_side_result_can_replicate_through_its_publishing_hub() {
        let a = path();
        let b = path();
        let mut origin = HubState::open(&a).unwrap();
        let side = origin
            .start_side_task(ConversationId::new(), "inspect".into())
            .unwrap();
        let compact = origin
            .compact_side_task(
                &side.side_task_id,
                "origin-hub",
                vec!["done".into()],
                vec![],
                vec![],
                vec![],
            )
            .unwrap();
        let frame = crate::lifecycle::event_frame("origin-hub", &[1; 32], &compact).unwrap();
        assert!(crate::lifecycle::event_frame("wrong-hub", &[1; 32], &compact).is_err());
        let received: ConversationEvent =
            serde_json::from_value(frame.open_body(&[1; 32]).unwrap()).unwrap();
        let mut other = HubState::open(&b).unwrap();
        assert!(other.apply(received.clone(), &frame.from).unwrap());
        assert!(!other.apply(received, &frame.from).unwrap());
        std::fs::remove_dir_all(a.parent().unwrap()).unwrap();
        std::fs::remove_dir_all(b.parent().unwrap()).unwrap();
    }
    #[test]
    fn legacy_history_is_bounded_on_disk_at_open_without_discarding_event_identities() {
        let path = path();
        let conversation = ConversationId::new();
        let events = (1..=5)
            .map(|n| event(&conversation, n, "legacy"))
            .collect::<Vec<_>>();
        let first = events[0].clone();
        let mut legacy = StoredState::default();
        legacy.conversations.insert(
            conversation.0.clone(),
            ConversationRecord {
                conversation_id: conversation.clone(),
                compact_context: String::new(),
                events,
                next_sequence: 20,
            },
        );
        gap::write_private_atomic(&path, &serde_json::to_vec(&legacy).unwrap()).unwrap();
        let limits = Limits {
            events_per_conversation: 2,
            ..Limits::default()
        };
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        assert!(!state.apply_trusted(first).unwrap());
        let stored: StoredState = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(stored.conversations[&conversation.0].events.len(), 2);
        assert_eq!(stored.conversations[&conversation.0].next_sequence, 20);
        assert_eq!(stored.seen_event_ids.len(), 5);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn oversized_remote_task_result_is_nonfatal_but_disk_failure_is_not_swallowed() {
        let path = path();
        let conversation = ConversationId::new();
        let id = TaskId::new();
        let mut state = HubState::open(&path).unwrap();
        state
            .record_task(
                id.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Assigned,
                None,
                None,
            )
            .unwrap();
        let before = snapshot(&state);
        let disk = std::fs::read(&path).unwrap();
        assert!(
            !state
                .apply_task_frame(
                    "oversized".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    1,
                    "agent".into(),
                    ConversationEventKind::TaskResult,
                    json!({"ok":true,"output":"x".repeat(300 * 1024)})
                )
                .unwrap()
        );
        assert_eq!(snapshot(&state), before);
        assert_eq!(std::fs::read(&path).unwrap(), disk);
        assert!(
            state
                .apply_task_frame(
                    "valid-result".into(),
                    conversation.clone(),
                    Some(id.clone()),
                    2,
                    "agent".into(),
                    ConversationEventKind::TaskResult,
                    json!({"ok":true,"output":"done"})
                )
                .unwrap()
        );
        assert_eq!(state.task(&id).unwrap().state, TaskState::Completed);
        let before = snapshot(&state);
        state.path = path.with_extension("blocked");
        std::fs::create_dir(&state.path).unwrap();
        let error = state
            .apply_trusted(event(&conversation, 3, "valid body but storage failed"))
            .unwrap_err();
        assert!(!error.is::<AdmissionRejected>());
        assert_eq!(snapshot(&state), before);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn remote_count_identity_record_and_snapshot_quota_rejections_roll_back_and_allow_valid_processing()
     {
        let path = path();
        let conversation = ConversationId::new();
        let id = TaskId::new();
        let limits = Limits {
            conversations: 1,
            tasks: 1,
            ..Limits::default()
        };
        let mut state = HubState::open_with_limits(path.clone(), limits).unwrap();
        state.ensure_conversation(conversation.clone()).unwrap();
        state
            .record_task(
                id.clone(),
                conversation.clone(),
                "agent".into(),
                TaskState::Assigned,
                None,
                None,
            )
            .unwrap();
        let before = snapshot(&state);
        assert!(
            !state
                .apply_trusted(event(
                    &ConversationId::new(),
                    1,
                    "new conversation at capacity"
                ))
                .unwrap()
        );
        let mut assignment = event(&conversation, 2, "");
        assignment.task_id = Some(TaskId::new());
        assignment.kind = ConversationEventKind::TaskState;
        assignment.content = json!({"state":"assigned","agent":"other-agent"});
        assert!(!state.apply_trusted(assignment).unwrap());
        state.limits.record_bytes =
            serde_json::to_vec(state.task(&id).unwrap()).unwrap().len() + 32;
        assert!(
            !state
                .apply_task_frame(
                    "record-overflow".into(),
                    conversation.clone(),
                    Some(id),
                    3,
                    "agent".into(),
                    ConversationEventKind::TaskProgress,
                    json!({"progress":"x".repeat(1000)})
                )
                .unwrap()
        );
        state.limits = limits;
        state.limits.snapshot_bytes = std::fs::metadata(&path).unwrap().len() as usize + 128;
        assert!(
            !state
                .apply_trusted(event(&conversation, 4, &"x".repeat(1000)))
                .unwrap()
        );
        state.limits = limits;
        state.limits.seen_ids = 0;
        assert!(
            !state
                .apply_trusted(event(&conversation, 5, "identity cap"))
                .unwrap()
        );
        assert_eq!(snapshot(&state), before);
        // Identity saturation cannot admit another event, but must not prevent
        // unrelated receiver work such as persisting its existing relay cursor.
        state
            .record_relay_cursor("relay", &conversation, 50)
            .unwrap();
        assert_eq!(state.relay_cursor("relay", &conversation), 50);
        state.limits = limits;
        assert!(
            state
                .apply_trusted(event(&conversation, 6, "valid after rejection"))
                .unwrap()
        );
        assert_eq!(state.conversation(&conversation).unwrap().next_sequence, 6);
        assert_eq!(state.inner.seen_event_ids.len(), 1);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
}
