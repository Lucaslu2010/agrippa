//! Hub-local connection generations and bounded direct-delivery workers.
//! Archive projection/cursors remain exclusively on the receive path.
use anyhow::{Context, Result, ensure};
use gap::{Frame, Key, Kind};
use std::{
    collections::{HashSet, VecDeque},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::Notify, task::JoinSet};

pub const SEND_TIMEOUT: Duration = Duration::from_secs(3);
pub const MAX_JOBS: usize = 8;
const CACHE_ENTRIES: usize = 128;
const CACHE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug)]
pub struct PersistenceFailure(anyhow::Error);
impl From<anyhow::Error> for PersistenceFailure {
    fn from(error: anyhow::Error) -> Self {
        Self(error)
    }
}
impl std::fmt::Display for PersistenceFailure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "Hub persistence failure: {}", self.0)
    }
}
impl std::error::Error for PersistenceFailure {}

/// Request-level errors may be returned to a peer; failed durable writes must
/// reach the supervisor before any response/ACK conversion, inline or deferred.
pub fn response_payload(result: Result<serde_json::Value>) -> Result<serde_json::Value> {
    match result {
        Ok(payload) => Ok(payload),
        Err(error) if error.is::<PersistenceFailure>() => Err(error),
        Err(error) => Ok(serde_json::json!({"error":error.to_string()})),
    }
}

/// Only side completion carries a publication that must precede its response/ACK.
pub enum WorkOutput {
    Reply(serde_json::Value),
    SideTaskResult(gap::ConversationEvent),
}
impl From<serde_json::Value> for WorkOutput {
    fn from(value: serde_json::Value) -> Self {
        Self::Reply(value)
    }
}

pub fn event_frame(hub_id: &str, key: &Key, event: &gap::ConversationEvent) -> Result<Frame> {
    let mut draft = Frame::draft(
        hub_id,
        "bus",
        Kind::ConversationEvent,
        &serde_json::to_value(event)?,
    )
    .with_conversation(event.conversation_id.clone())
    .as_event(event.event_id.clone(), event.sequence);
    draft.task_id = event.task_id.clone();
    draft.seal(key)
}

#[derive(Clone)]
pub struct Sender {
    inner: Arc<Mutex<Connection>>,
    pub changed: Arc<Notify>,
    id: String,
    key: Key,
}
struct Connection {
    generation: u64,
    live: Option<(String, gap::Tx)>,
}
impl Sender {
    #[cfg(test)]
    pub fn disconnected_for_test(id: &str, key: Key) -> Self {
        Self {
            inner: Arc::new(Mutex::new(Connection {
                generation: 0,
                live: None,
            })),
            changed: Arc::new(Notify::new()),
            id: id.to_owned(),
            key,
        }
    }

    pub fn new(id: String, key: Key, server: String, tx: gap::Tx) -> Self {
        Self {
            inner: Arc::new(Mutex::new(Connection {
                generation: 0,
                live: Some((server, tx)),
            })),
            changed: Arc::new(Notify::new()),
            id,
            key,
        }
    }
    pub fn install(&self, server: String, tx: gap::Tx) {
        let mut connection = self.inner.lock().unwrap();
        connection.generation += 1;
        connection.live = Some((server, tx));
    }
    pub fn disconnect(&self) {
        let generation = self.inner.lock().unwrap().generation;
        self.invalidate(generation);
    }
    fn invalidate(&self, generation: u64) {
        let mut connection = self.inner.lock().unwrap();
        if connection.generation == generation && connection.live.take().is_some() {
            self.changed.notify_one();
        }
    }
    pub fn connected(&self) -> bool {
        self.inner.lock().unwrap().live.is_some()
    }
    pub async fn send_frame(&self, frame: Frame) -> Result<()> {
        self.send_on(frame, None).await
    }
    // The domain check and connection snapshot are atomic. An old delivery's ACK
    // must not be sent to a different relay after failover.
    async fn send_on(&self, frame: Frame, server: Option<&str>) -> Result<()> {
        let (generation, tx) = {
            let connection = self.inner.lock().unwrap();
            let (url, tx) = connection.live.as_ref().context("Hub relay disconnected")?;
            ensure!(
                server.is_none_or(|server| server == url),
                "delivery belongs to another relay"
            );
            (connection.generation, tx.clone())
        };
        let result = tokio::time::timeout(SEND_TIMEOUT, tx.send_frame(frame))
            .await
            .context("Hub relay send timed out")
            .and_then(|result| result);
        if result.is_err() {
            self.invalidate(generation);
        }
        result
    }
    pub async fn reply(&self, request: &Frame, kind: Kind, body: serde_json::Value) -> Result<()> {
        self.send_frame(request.reply(&self.id, kind, &body, &self.key)?)
            .await
    }
    pub async fn acknowledge(&self, frame: &Frame) -> Result<()> {
        let ack = self.ack(frame)?;
        self.send_frame(ack).await
    }
    fn ack(&self, frame: &Frame) -> Result<Frame> {
        let mut ack = Frame::draft(&self.id, "bus", Kind::DeliveryAck, &serde_json::json!({}))
            .with_reply_to(&frame.id);
        ack.conversation_id = frame.conversation_id.clone();
        ack.task_id = frame.task_id.clone();
        ack.seal(&self.key)
    }
    pub async fn complete(&self, completion: &Completion) -> Result<()> {
        if let Some(publication) = &completion.publication {
            self.send_on(publication.clone(), Some(&completion.identity.0))
                .await?;
        }
        if let Some(response) = &completion.response {
            self.send_on(response.clone(), Some(&completion.identity.0))
                .await?;
        }
        self.send_on(self.ack(&completion.request)?, Some(&completion.identity.0))
            .await
    }
}

pub fn deferred(kind: Kind) -> bool {
    matches!(
        kind,
        Kind::ArtifactRequest
            | Kind::SyncWorkspace
            | Kind::SideTaskStart
            | Kind::SideTaskMessage
            | Kind::SideTaskStop
    )
}
fn side(kind: Kind) -> bool {
    matches!(
        kind,
        Kind::SideTaskStart | Kind::SideTaskMessage | Kind::SideTaskStop
    )
}
type Identity = (String, String, String);
pub struct Completion {
    identity: Identity,
    request: Frame,
    publication: Option<Frame>,
    response: Option<Frame>,
    bytes: usize,
}
pub enum Admission {
    Accepted,
    Active,
    Completed(usize),
    Busy,
}
#[derive(Default)]
pub struct Jobs {
    running: JoinSet<Result<Completion>>,
    active: HashSet<Identity>,
    side_busy: bool,
    completed: VecDeque<Completion>,
    cache_bytes: usize,
}
impl Jobs {
    pub fn is_empty(&self) -> bool {
        self.running.is_empty()
    }
    pub fn admit(&self, server: &str, request: &Frame, cursor: Option<u64>) -> Result<Admission> {
        // These five kinds are direct-only in relay_store's archive whitelist.
        // Do not accidentally introduce out-of-order subscription cursor commits.
        ensure!(
            cursor.is_none(),
            "deferred delivery unexpectedly has an archive cursor"
        );
        let identity = (server.to_string(), request.from.clone(), request.id.clone());
        if self.active.contains(&identity) {
            return Ok(Admission::Active);
        }
        if let Some(index) = self.completed.iter().position(|c| c.identity == identity) {
            return Ok(Admission::Completed(index));
        }
        if self.running.len() >= MAX_JOBS || (side(request.kind) && self.side_busy) {
            return Ok(Admission::Busy);
        }
        Ok(Admission::Accepted)
    }
    pub fn spawn<T: Into<WorkOutput> + Send + 'static>(
        &mut self,
        server: String,
        request: Frame,
        id: String,
        key: Key,
        work: impl Future<Output = Result<T>> + Send + 'static,
    ) {
        let identity = (server, request.from.clone(), request.id.clone());
        self.active.insert(identity.clone());
        self.side_busy |= side(request.kind);
        self.running.spawn(async move {
            let (payload, publication) = match work.await.map(Into::into) {
                Ok(WorkOutput::Reply(payload)) => (payload, None),
                Ok(WorkOutput::SideTaskResult(event)) => match event_frame(&id, &key, &event) {
                    Ok(publication) => (serde_json::to_value(event)?, Some(publication)),
                    Err(error) => (response_payload(Err(error))?, None),
                },
                Err(error) => (response_payload(Err(error))?, None),
            };
            let kind = match request.kind {
                Kind::ArtifactRequest => Kind::ArtifactChunk,
                Kind::SyncWorkspace => Kind::SyncWorkspace,
                _ => Kind::SideTaskResult,
            };
            // A handler/peer payload must not turn a local reply-binding error
            // into a receiver crash. Keep the original headers and return only
            // an error body; never relax GAP's identity validation.
            let response = request.reply(&id, kind, &payload, &key).or_else(|_| {
                request.reply(
                    &id,
                    kind,
                    &serde_json::json!({"error":"background response exceeds frame or identity limits"}),
                    &key,
                )
            }).ok();
            // Even a small error may not fit beside peer-controlled routing
            // metadata. This is not a persistence failure: reap the identity/lane
            // normally, retain a bounded completion, and attempt the origin ACK.
            if response.is_none() {
                eprintln!("[hub] background response cannot fit authenticated routing metadata");
            }
            let response_bytes = response.as_ref()
                .map(serde_json::to_vec).transpose()?.map_or(0, |bytes| bytes.len());
            let publication_bytes = publication.as_ref().map(serde_json::to_vec)
                .transpose()?.map_or(0, |bytes| bytes.len());
            let bytes = response_bytes + publication_bytes
                + serde_json::to_vec(&request)?.len()
                + identity.0.len()
                + identity.1.len()
                + identity.2.len();
            Ok(Completion {
                identity,
                request,
                publication,
                response,
                bytes,
            })
        });
    }
    pub async fn next(&mut self) -> Result<Completion> {
        let completion = self
            .running
            .join_next()
            .await
            .context("no deferred job")?
            .context("Hub deferred job panicked")??;
        self.active.remove(&completion.identity);
        if side(completion.request.kind) {
            self.side_busy = false;
        }
        Ok(completion)
    }
    pub async fn replay(&self, index: usize, tx: &Sender) {
        if let Err(error) = tx.complete(&self.completed[index]).await {
            eprintln!("[hub] deferred replay delivery failed: {error}");
        }
    }
    pub async fn finish(&mut self, completion: Completion, tx: &Sender) {
        if let Err(error) = tx.complete(&completion).await {
            eprintln!("[hub] deferred completion delivery failed: {error}");
        }
        // No proactive retry of a possibly-sent response. Only an incoming
        // duplicate reuses this exact sealed reply, including its original ID.
        self.remember(completion);
    }
    fn remember(&mut self, completion: Completion) {
        // Bound bytes as well as entries (artifact replies can be large).
        while !self.completed.is_empty()
            && (self.completed.len() >= CACHE_ENTRIES
                || self.cache_bytes + completion.bytes > CACHE_BYTES)
        {
            self.cache_bytes -= self.completed.pop_front().unwrap().bytes;
        }
        if completion.bytes <= CACHE_BYTES {
            self.cache_bytes += completion.bytes;
            self.completed.push_back(completion);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn side_publication_failure_retains_exact_bounded_completion_for_replay() -> Result<()> {
        let key = [1; 32];
        let request = Frame::new(
            "client",
            "hub",
            Kind::SideTaskStop,
            &serde_json::json!({}),
            &key,
        )?;
        let event = gap::ConversationEvent {
            event_id: gap::TaskEventId::new(),
            conversation_id: gap::ConversationId::new(),
            sequence: 1,
            timestamp_ms: 1,
            source: "hub".into(),
            kind: gap::ConversationEventKind::SideTaskResult,
            content: serde_json::json!({"conclusions":["done"]}),
            task_id: None,
            side_task_id: Some(gap::SideTaskId::new()),
        };
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let called = calls.clone();
        let mut jobs = Jobs::default();
        jobs.spawn(
            "origin".into(),
            request.clone(),
            "hub".into(),
            key,
            async move {
                called.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(WorkOutput::SideTaskResult(event))
            },
        );
        let completion = jobs.next().await?;
        let publication = completion
            .publication
            .clone()
            .context("publication frame")?;
        let response = completion.response.clone().context("success response")?;
        assert_eq!(publication.kind, Kind::ConversationEvent);
        assert_eq!(publication.from, "hub");
        assert_eq!(publication.open_body(&key)?, response.open_body(&key)?);
        assert_eq!(
            completion.bytes,
            serde_json::to_vec(&request)?.len()
                + serde_json::to_vec(&publication)?.len()
                + serde_json::to_vec(&response)?.len()
                + "origin".len()
                + request.from.len()
                + request.id.len()
        );
        let offline = Sender::disconnected_for_test("hub", key);
        jobs.finish(completion, &offline).await;
        assert!(jobs.active.is_empty() && !jobs.side_busy);
        assert!(matches!(
            jobs.admit("origin", &request, None)?,
            Admission::Completed(0)
        ));
        jobs.replay(0, &offline).await;
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert_eq!(
            serde_json::to_value(jobs.completed[0].publication.as_ref().unwrap())?,
            serde_json::to_value(publication)?
        );
        assert_eq!(
            serde_json::to_value(jobs.completed[0].response.as_ref().unwrap())?,
            serde_json::to_value(response)?
        );
        assert!(jobs.cache_bytes <= CACHE_BYTES);
        assert!(matches!(
            jobs.admit("other-origin", &request, None)?,
            Admission::Accepted
        ));
        Ok(())
    }

    #[tokio::test]
    async fn jobs_bound_admission_and_keep_replay_identity() -> Result<()> {
        let mut jobs = Jobs::default();
        for i in 0..MAX_JOBS {
            let request = Frame::new(
                "client",
                "hub",
                Kind::ArtifactRequest,
                &serde_json::json!({"i":i}),
                &[1; 32],
            )?;
            jobs.spawn(
                "relay".into(),
                request.clone(),
                "hub".into(),
                [1; 32],
                async { std::future::pending::<Result<serde_json::Value>>().await },
            );
            assert!(matches!(
                jobs.admit("relay", &request, None)?,
                Admission::Active
            ));
        }
        let extra = Frame::new(
            "client",
            "hub",
            Kind::ArtifactRequest,
            &serde_json::json!({}),
            &[1; 32],
        )?;
        assert!(matches!(
            jobs.admit("relay", &extra, None)?,
            Admission::Busy
        ));
        assert!(jobs.admit("relay", &extra, Some(1)).is_err());
        Ok(())
    }

    #[tokio::test]
    async fn side_lane_releases_and_completed_replies_are_bounded_and_domain_scoped() -> Result<()>
    {
        let mut jobs = Jobs::default();
        let request = Frame::new(
            "client",
            "hub",
            Kind::SideTaskStart,
            &serde_json::json!({}),
            &[1; 32],
        )?;
        jobs.spawn(
            "relay".into(),
            request.clone(),
            "hub".into(),
            [1; 32],
            async { Ok(serde_json::json!({"ok":true})) },
        );
        let other = Frame::new(
            "client",
            "hub",
            Kind::SideTaskStart,
            &serde_json::json!({}),
            &[1; 32],
        )?;
        assert!(matches!(
            jobs.admit("relay", &other, None)?,
            Admission::Busy
        ));
        let completion = jobs.next().await?;
        let response_id = completion
            .response
            .as_ref()
            .context("sealed response")?
            .id
            .clone();
        jobs.remember(completion);
        assert!(matches!(
            jobs.admit("relay", &other, None)?,
            Admission::Accepted
        ));
        assert!(matches!(
            jobs.admit("relay", &request, None)?,
            Admission::Completed(0)
        ));
        assert!(matches!(
            jobs.admit("other-relay", &request, None)?,
            Admission::Accepted
        ));
        assert_eq!(
            jobs.completed[0]
                .response
                .as_ref()
                .context("cached response")?
                .id,
            response_id
        );
        for i in 0..CACHE_ENTRIES + 1 {
            let request = Frame::new(
                "client",
                "hub",
                Kind::ArtifactRequest,
                &serde_json::json!({"i":i}),
                &[1; 32],
            )?;
            jobs.spawn("relay".into(), request, "hub".into(), [1; 32], async {
                Ok(serde_json::json!({}))
            });
            let completion = jobs.next().await?;
            jobs.remember(completion);
        }
        assert_eq!(jobs.completed.len(), CACHE_ENTRIES);
        // Artificial byte accounting isolates the admission/cache behavior from
        // expensive multi-megabyte encrypted fixtures.
        jobs.completed.clear();
        jobs.cache_bytes = 0;
        for i in 0..3 {
            let request = Frame::new(
                "client",
                "hub",
                Kind::ArtifactRequest,
                &serde_json::json!({"i":i}),
                &[1; 32],
            )?;
            jobs.spawn("relay".into(), request, "hub".into(), [1; 32], async {
                Ok(serde_json::json!({}))
            });
            let mut completion = jobs.next().await?;
            completion.bytes = CACHE_BYTES / 2;
            jobs.remember(completion);
        }
        assert_eq!(jobs.completed.len(), 2);
        assert_eq!(jobs.cache_bytes, CACHE_BYTES);
        Ok(())
    }

    #[tokio::test]
    async fn malformed_or_oversized_handler_reply_is_a_bound_error_not_worker_failure() -> Result<()>
    {
        for oversized in [false, true] {
            let mut jobs = Jobs::default();
            let request = Frame::draft(
                "client",
                "hub",
                Kind::ArtifactRequest,
                &serde_json::json!({}),
            )
            .with_task(gap::TaskId("bound-task".into()))
            .seal(&[1; 32])?;
            jobs.spawn(
                "relay".into(),
                request.clone(),
                "hub".into(),
                [1; 32],
                async move {
                    Ok(if oversized {
                        serde_json::json!({"content":"x".repeat(gap::MAX_FRAME_BYTES)})
                    } else {
                        serde_json::json!({"task_id":"wrong-task"})
                    })
                },
            );
            let completed = jobs.next().await?;
            let response = completed
                .response
                .as_ref()
                .context("bounded error response")?;
            assert_eq!(response.reply_to, Some(request.id));
            assert_eq!(response.task_id, request.task_id);
            assert!(response.open_body(&[1; 32])?["error"].is_string());
            assert!(serde_json::to_vec(response)?.len() <= gap::MAX_FRAME_BYTES);
        }
        Ok(())
    }

    #[tokio::test]
    async fn unreplyable_routing_metadata_releases_jobs_and_side_lane() -> Result<()> {
        for kind in [Kind::ArtifactRequest, Kind::SideTaskStart] {
            let base = Frame::draft("client", "hub", kind, &serde_json::json!({}))
                .with_conversation(gap::ConversationId(String::new()))
                .seal(&[1; 32])?;
            let size = gap::MAX_FRAME_BYTES - serde_json::to_vec(&base)?.len();
            let request = Frame::draft("client", "hub", kind, &serde_json::json!({}))
                .with_conversation(gap::ConversationId("x".repeat(size)))
                .seal(&[1; 32])?;
            assert_eq!(serde_json::to_vec(&request)?.len(), gap::MAX_FRAME_BYTES);
            assert!(
                request
                    .reply(
                        "hub",
                        Kind::SideTaskResult,
                        &serde_json::json!({"error":"fixture"}),
                        &[1; 32]
                    )
                    .is_err()
            );
            let mut jobs = Jobs::default();
            jobs.spawn(
                "relay".into(),
                request.clone(),
                "hub".into(),
                [1; 32],
                async {
                    Err::<serde_json::Value, _>(anyhow::anyhow!("fixture ordinary request error"))
                },
            );
            let completion = jobs.next().await?;
            assert!(completion.response.is_none());
            assert!(jobs.active.is_empty());
            assert!(!jobs.side_busy);
            jobs.remember(completion);
            assert!(matches!(
                jobs.admit("relay", &request, None)?,
                Admission::Completed(_)
            ));
            let valid = Frame::new(
                "client",
                "hub",
                Kind::SideTaskStart,
                &serde_json::json!({}),
                &[1; 32],
            )?;
            assert!(matches!(
                jobs.admit("relay", &valid, None)?,
                Admission::Accepted
            ));
            jobs.spawn("relay".into(), valid, "hub".into(), [1; 32], async {
                Ok(serde_json::json!({"ok":true}))
            });
            jobs.next().await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn persistence_failure_and_worker_panic_reach_supervisor() -> Result<()> {
        for panic in [false, true] {
            let mut jobs = Jobs::default();
            let request = Frame::new(
                "client",
                "hub",
                Kind::SideTaskMessage,
                &serde_json::json!({}),
                &[1; 32],
            )?;
            jobs.spawn("relay".into(), request, "hub".into(), [1; 32], async move {
                assert!(!panic, "synthetic worker panic");
                Err::<serde_json::Value, _>(
                    PersistenceFailure(anyhow::anyhow!("synthetic disk failure")).into(),
                )
            });
            let error = jobs.next().await.err().expect("fatal job completion");
            if !panic {
                assert!(error.is::<PersistenceFailure>());
            }
            assert!(jobs.completed.is_empty());
        }
        Ok(())
    }
}
