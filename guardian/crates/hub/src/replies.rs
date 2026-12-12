//! Application-level reply authority. Knowing a request id is not permission to answer it.
use anyhow::{Result, bail, ensure};
use gap::{ConversationId, Frame, Kind, TaskId};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::oneshot, time::Instant};

const MAX_PENDING: usize = 128;
const MAX_REPLY_BYTES: usize = 2 * 1024 * 1024;
const MAX_DISCOVERY_PEERS: usize = 128;
const MAX_DISCOVERY_BYTES: usize = 2 * 1024 * 1024;

#[derive(Clone, Default)]
pub struct Replies(Arc<Mutex<HashMap<String, Expectation>>>);

struct Expectation {
    peer: String,
    recipient: String,
    conversation: Option<ConversationId>,
    task: Option<TaskId>,
    kind: Kind,
    deadline: Instant,
    delivery: Delivery,
}
enum Delivery {
    Single(Option<oneshot::Sender<Value>>),
    Discovery {
        answers: HashMap<String, Value>,
        bytes: usize,
    },
}

#[derive(Debug, PartialEq, Eq)]
pub enum Authorization {
    Matched,
    Rejected,
    Unknown,
}

pub struct PendingReply {
    registry: Replies,
    id: String,
    deadline: Instant,
    receiver: Option<oneshot::Receiver<Value>>,
}
impl Drop for PendingReply {
    fn drop(&mut self) {
        self.registry.0.lock().unwrap().remove(&self.id);
    }
}
impl PendingReply {
    pub fn try_take(&mut self) -> Option<Value> {
        self.receiver.as_mut()?.try_recv().ok()
    }
    pub async fn receive(mut self) -> Option<Value> {
        let receiver = self.receiver.take()?;
        tokio::time::timeout_at(self.deadline, receiver)
            .await
            .ok()?
            .ok()
    }
    pub fn discovery_answers(&self) -> Vec<Value> {
        let entries = self.registry.0.lock().unwrap();
        match entries.get(&self.id).map(|entry| &entry.delivery) {
            Some(Delivery::Discovery { answers, .. }) => answers.values().cloned().collect(),
            _ => Vec::new(),
        }
    }
    /// Detached task results still pass through authorization and persistence, but retain no body.
    pub fn detach(mut self) {
        self.receiver.take();
        // Keep the bounded, expiring expectation. Do not leak a registration guard.
        self.id.clear();
    }
}

impl Replies {
    pub fn register(&self, request: &Frame, timeout: Duration) -> Result<PendingReply> {
        let kind = match request.kind {
            Kind::TaskSend => Kind::TaskResult,
            Kind::TaskCancel | Kind::TaskStatus => Kind::TaskStatus,
            Kind::WorkspaceManifest => Kind::WorkspaceManifest,
            Kind::WorkspaceRequest => Kind::WorkspaceChunk,
            Kind::WorkspaceApplied => Kind::WorkspaceApplied,
            Kind::ArtifactRequest => Kind::ArtifactChunk,
            Kind::Ask => Kind::Answer,
            _ => bail!("unsupported request reply policy"),
        };
        ensure!(
            request.to != "all" || request.kind == Kind::Ask,
            "only discovery may broadcast"
        );
        let (sender, receiver) = oneshot::channel();
        let delivery = if request.kind == Kind::Ask && request.to == "all" {
            Delivery::Discovery {
                answers: HashMap::new(),
                bytes: 0,
            }
        } else {
            Delivery::Single(Some(sender))
        };
        let deadline = Instant::now() + timeout;
        let mut entries = self.0.lock().unwrap();
        entries.retain(|_, entry| entry.deadline > Instant::now());
        ensure!(
            entries.len() < MAX_PENDING,
            "outstanding request capacity exhausted"
        );
        ensure!(
            !entries.contains_key(&request.id),
            "request already outstanding"
        );
        entries.insert(
            request.id.clone(),
            Expectation {
                peer: request.to.clone(),
                recipient: request.from.clone(),
                conversation: request.conversation_id.clone(),
                task: request.task_id.clone(),
                kind,
                deadline,
                delivery,
            },
        );
        Ok(PendingReply {
            registry: self.clone(),
            id: request.id.clone(),
            deadline,
            receiver: Some(receiver),
        })
    }

    /// Authorization must precede *all* task projection and result consumption.
    pub fn authorize(&self, frame: &Frame, body: &Value) -> Authorization {
        let Some(id) = &frame.reply_to else {
            return Authorization::Unknown;
        };
        let mut entries = self.0.lock().unwrap();
        // Expiration revokes waiter authority, not the durable assignment. Treat
        // expired slots exactly like absent ones so late assigned-agent updates
        // may still project without satisfying a waiter. Keep collected discovery
        // answers readable until their guard is dropped.
        entries.retain(|_, entry| {
            entry.deadline > Instant::now() || matches!(entry.delivery, Delivery::Discovery { .. })
        });
        let Some(entry) = entries.get(id) else {
            return Authorization::Unknown;
        };
        if entry.deadline <= Instant::now() {
            return Authorization::Unknown;
        }
        let discovery = matches!(entry.delivery, Delivery::Discovery { .. });
        let kind_matches = frame.kind == entry.kind
            || (entry.kind == Kind::TaskResult
                && matches!(
                    frame.kind,
                    Kind::TaskAccept | Kind::TaskStatus | Kind::TaskProgress
                ));
        if entry.deadline <= Instant::now()
            || (!discovery && frame.from != entry.peer)
            || frame.to != entry.recipient
            || frame.conversation_id != entry.conversation
            || frame.task_id != entry.task
            || !kind_matches
            || serde_json::to_vec(body).map_or(true, |bytes| bytes.len() > MAX_REPLY_BYTES)
        {
            return Authorization::Rejected;
        }
        Authorization::Matched
    }

    /// Call only after durable processing succeeds. Nonterminal task updates do not consume a waiter.
    pub fn deliver(&self, frame: &Frame, body: Value) {
        if self.authorize(frame, &body) != Authorization::Matched {
            return;
        }
        let mut entries = self.0.lock().unwrap();
        let Some(id) = &frame.reply_to else {
            return;
        };
        let Some(entry) = entries.get_mut(id) else {
            return;
        };
        match &mut entry.delivery {
            Delivery::Discovery { answers, bytes } => {
                let size = serde_json::to_vec(&body).map_or(MAX_DISCOVERY_BYTES + 1, |b| b.len());
                if !answers.contains_key(&frame.from)
                    && answers.len() < MAX_DISCOVERY_PEERS
                    && bytes.saturating_add(size) <= MAX_DISCOVERY_BYTES
                {
                    *bytes += size;
                    answers.insert(frame.from.clone(), body);
                }
            }
            Delivery::Single(sender) if frame.kind == entry.kind => {
                if let Some(sender) = sender.take() {
                    let _ = sender.send(body);
                }
                entries.remove(id);
            }
            Delivery::Single(_) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn request(kind: Kind, peer: &str) -> Frame {
        Frame::draft("hub", peer, kind, &json!({}))
            .with_conversation(ConversationId("conversation".into()))
            .with_task(TaskId("task".into()))
            .seal(&[7; 32])
            .unwrap()
    }
    #[tokio::test]
    async fn wrong_peer_kind_and_context_cannot_steal_a_result() {
        let replies = Replies::default();
        let request = request(Kind::TaskSend, "victim");
        let mut pending = replies.register(&request, Duration::from_secs(5)).unwrap();
        let mut frame = request
            .reply("evil", Kind::TaskResult, &json!({}), &[7; 32])
            .unwrap();
        assert_eq!(
            replies.authorize(&frame, &json!({})),
            Authorization::Rejected
        );
        replies.deliver(&frame, json!({"forged":true}));
        assert!(pending.try_take().is_none());
        frame.from = "victim".into();
        frame.kind = Kind::WorkspaceChunk;
        assert_eq!(
            replies.authorize(&frame, &json!({})),
            Authorization::Rejected
        );
        frame.kind = Kind::TaskResult;
        frame.conversation_id = None;
        assert_eq!(
            replies.authorize(&frame, &json!({})),
            Authorization::Rejected
        );
        frame.conversation_id = request.conversation_id.clone();
        frame.task_id = None;
        assert_eq!(
            replies.authorize(&frame, &json!({})),
            Authorization::Rejected
        );
        frame.task_id = request.task_id.clone();
        frame.to = "someone-else".into();
        assert_eq!(
            replies.authorize(&frame, &json!({})),
            Authorization::Rejected
        );
        frame.to = "hub".into();
        frame.kind = Kind::TaskProgress;
        replies.deliver(&frame, json!({"progress":true}));
        assert!(pending.try_take().is_none());
        frame.kind = Kind::TaskResult;
        replies.deliver(&frame, json!({"honest":true}));
        replies.deliver(&frame, json!({"overwrite":true}));
        assert_eq!(pending.receive().await, Some(json!({"honest":true})));
        assert!(replies.0.lock().unwrap().is_empty());
    }
    #[tokio::test]
    async fn cleanup_unknown_expiry_cancellation_and_detachment() {
        let replies = Replies::default();
        let request = request(Kind::ArtifactRequest, "victim");
        let frame = request
            .reply("victim", Kind::ArtifactChunk, &json!({}), &[7; 32])
            .unwrap();
        assert_eq!(
            replies.authorize(&frame, &json!({})),
            Authorization::Unknown
        );
        let pending = replies.register(&request, Duration::ZERO).unwrap();
        assert_eq!(
            replies.authorize(&frame, &json!({})),
            Authorization::Unknown
        );
        assert!(pending.receive().await.is_none());
        assert!(replies.0.lock().unwrap().is_empty());
        let pending = replies.register(&request, Duration::from_secs(5)).unwrap();
        drop(pending); // includes send failure / caller cancellation
        assert!(replies.0.lock().unwrap().is_empty());
        replies
            .register(&request, Duration::from_secs(5))
            .unwrap()
            .detach();
        replies.deliver(&frame, json!({}));
        assert!(replies.0.lock().unwrap().is_empty());
    }
    #[tokio::test]
    async fn bounded_discovery_is_not_unicast_authority() {
        let replies = Replies::default();
        let request = request(Kind::Ask, "all");
        let pending = replies.register(&request, Duration::from_secs(5)).unwrap();
        for i in 0..MAX_DISCOVERY_PEERS + 5 {
            let frame = request
                .reply(&format!("peer-{i}"), Kind::Answer, &json!({}), &[7; 32])
                .unwrap();
            replies.deliver(&frame, json!({"peer":i}));
            replies.deliver(&frame, json!({"duplicate":true}));
        }
        let answers = pending.discovery_answers();
        assert_eq!(answers.len(), MAX_DISCOVERY_PEERS);
        assert!(answers.iter().all(|v| v.get("duplicate").is_none()));
        replies
            .0
            .lock()
            .unwrap()
            .get_mut(&request.id)
            .unwrap()
            .deadline = Instant::now();
        let late = request
            .reply("late-peer", Kind::Answer, &json!({}), &[7; 32])
            .unwrap();
        assert_eq!(replies.authorize(&late, &json!({})), Authorization::Unknown);
        replies.deliver(&late, json!({"late":true}));
        // Expiry closes admission, but must not erase the already collected
        // inventory before its owner wakes to read it.
        assert_eq!(pending.discovery_answers(), answers);
        drop(pending);
        assert!(replies.0.lock().unwrap().is_empty());
    }
    #[tokio::test]
    async fn all_transfer_policies_bind_sender_and_bound_capacity() {
        let replies = Replies::default();
        for (kind, response) in [
            (Kind::WorkspaceManifest, Kind::WorkspaceManifest),
            (Kind::WorkspaceRequest, Kind::WorkspaceChunk),
            (Kind::WorkspaceApplied, Kind::WorkspaceApplied),
            (Kind::ArtifactRequest, Kind::ArtifactChunk),
        ] {
            let request = request(kind, "source");
            let pending = replies.register(&request, Duration::from_secs(5)).unwrap();
            let evil = request
                .reply("evil", response, &json!({}), &[7; 32])
                .unwrap();
            replies.deliver(&evil, json!({"evil":true}));
            let honest = request
                .reply("source", response, &json!({}), &[7; 32])
                .unwrap();
            replies.deliver(&honest, json!({"ok":true}));
            assert_eq!(pending.receive().await, Some(json!({"ok":true})));
        }
        let guards: Vec<_> = (0..MAX_PENDING)
            .map(|_| {
                replies
                    .register(&request(Kind::TaskSend, "victim"), Duration::from_secs(5))
                    .unwrap()
            })
            .collect();
        assert!(
            replies
                .register(&request(Kind::TaskSend, "victim"), Duration::from_secs(5))
                .is_err()
        );
        drop(guards);
        assert!(replies.0.lock().unwrap().is_empty());
    }
}
