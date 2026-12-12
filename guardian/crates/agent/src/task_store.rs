use anyhow::{Context, Result, bail};
use gap::{Artifact, ArtifactId, ConversationId, TaskId, TaskState, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DurableTask {
    pub task_id: TaskId,
    pub conversation_id: ConversationId,
    pub request_frame_id: String,
    pub requester: String,
    pub state: TaskState,
    pub request: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_identity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub execution_tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<WorkspaceId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_progress: Option<String>,
    #[serde(default)]
    pub artifacts: Vec<Artifact>,
    /// Lifetime capture accounting survives result metadata replacement.
    #[serde(default)]
    pub captured_artifact_bytes: u64,
    #[serde(default)]
    pub captured_artifact_count: usize,
    #[serde(default)]
    pub attempts: Vec<ExecutionAttempt>,
    pub result: Option<Value>,
    pub error: Option<String>,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExecutionAttempt {
    pub attempt_id: String,
    pub started_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<String>,
}

impl DurableTask {
    pub fn new(
        task_id: TaskId,
        conversation_id: ConversationId,
        request_frame_id: String,
        requester: String,
        request: Value,
    ) -> Self {
        let now = now_ms();
        let project_identity = request
            .get("project")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let execution_tool = request
            .get("tool")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let session_id = request
            .get("session")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let workspace_id = request
            .get("workspace_id")
            .and_then(|v| v.as_str())
            .map(|value| WorkspaceId(value.to_string()));
        Self {
            task_id,
            conversation_id,
            request_frame_id,
            requester,
            state: TaskState::Queued,
            request,
            project_identity,
            execution_tool,
            session_id,
            workspace_id,
            latest_progress: None,
            artifacts: Vec::new(),
            captured_artifact_bytes: 0,
            captured_artifact_count: 0,
            attempts: Vec::new(),
            result: None,
            error: None,
            created_at_ms: now,
            updated_at_ms: now,
        }
    }
}

// Identity records are never evicted: exhaustion fails admission closed.
#[derive(Debug, Clone, Copy)]
struct Limits {
    tasks: usize,
    snapshot_bytes: usize,
    task_bytes: usize,
    attempts: usize,
    artifacts: usize,
    artifact_bytes: u64,
    task_artifact_bytes: u64,
    total_artifact_bytes: u64,
    total_artifacts: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Self {
            tasks: 4096,
            snapshot_bytes: 32 * 1024 * 1024,
            task_bytes: 1024 * 1024,
            attempts: 128,
            artifacts: 128,
            artifact_bytes: 64 * 1024 * 1024,
            task_artifact_bytes: 256 * 1024 * 1024,
            total_artifact_bytes: 1024 * 1024 * 1024,
            total_artifacts: 4096,
        }
    }
}

#[derive(Debug)]
pub struct TaskStore {
    path: PathBuf,
    tasks: HashMap<String, DurableTask>,
    limits: Limits,
}

impl TaskStore {
    pub fn open(path: impl Into<PathBuf>) -> Result<Self> {
        Self::open_with_limits(path.into(), Limits::default())
    }

    fn open_with_limits(path: PathBuf, limits: Limits) -> Result<Self> {
        let mut tasks: HashMap<String, DurableTask> = if gap::ensure_private_file(&path)? {
            let file = std::fs::File::open(&path)?;
            anyhow::ensure!(
                file.metadata()?.len() <= limits.snapshot_bytes as u64,
                "task snapshot exceeds byte quota; preserve and repair explicitly"
            );
            let mut bytes = Vec::new();
            file.take(limits.snapshot_bytes as u64 + 1)
                .read_to_end(&mut bytes)?;
            anyhow::ensure!(
                bytes.len() <= limits.snapshot_bytes,
                "task snapshot exceeds byte quota"
            );
            serde_json::from_slice(&bytes)
                .with_context(|| format!("parse task store {}", path.display()))?
        } else {
            HashMap::new()
        };
        for task in tasks.values_mut() {
            // Legacy captures had metadata but no lifetime accounting. Infer a
            // conservative baseline; never reset counters when results change.
            task.captured_artifact_bytes = task.captured_artifact_bytes.max(
                task.artifacts
                    .iter()
                    .filter(|a| a.relative_path.is_some())
                    .try_fold(0u64, |n, a| n.checked_add(a.size))
                    .context("artifact accounting overflow")?,
            );
            task.captured_artifact_count = task.captured_artifact_count.max(
                task.artifacts
                    .iter()
                    .filter(|a| a.relative_path.is_some())
                    .count(),
            );
        }
        let store = Self {
            path,
            tasks,
            limits,
        };
        store.validate()?;
        anyhow::ensure!(
            serde_json::to_vec(&store.tasks)?.len() <= limits.snapshot_bytes,
            "task snapshot byte quota exhausted"
        );
        Ok(store)
    }

    pub fn get(&self, task_id: &TaskId) -> Option<&DurableTask> {
        self.tasks.get(&task_id.0)
    }

    /// Called under the same store lock as insert, BEFORE dispatch. A frame id
    /// can never claim another task, and a task id cannot replace its request.
    pub fn check_request(
        &self,
        task_id: &TaskId,
        conversation_id: &ConversationId,
        frame_id: &str,
        requester: &str,
        request: &Value,
    ) -> Result<Option<DurableTask>> {
        if let Some(prior) = self
            .tasks
            .values()
            .find(|task| task.request_frame_id == frame_id)
            && prior.task_id != *task_id
        {
            bail!("request frame id was already used for a different task");
        }
        if let Some(prior) = self.get(task_id) {
            if prior.request_frame_id != frame_id
                || prior.requester != requester
                || prior.conversation_id != *conversation_id
                || prior.request != *request
            {
                bail!("task id conflicts with its persisted request");
            }
            return Ok(Some(prior.clone()));
        }
        anyhow::ensure!(
            self.tasks.len() < self.limits.tasks,
            "task identity quota exhausted; admission closed"
        );
        Ok(None)
    }

    pub fn insert(&mut self, task: DurableTask) -> Result<()> {
        if task.request_frame_id.is_empty() {
            bail!("request frame id cannot be empty");
        }
        if self
            .check_request(
                &task.task_id,
                &task.conversation_id,
                &task.request_frame_id,
                &task.requester,
                &task.request,
            )?
            .is_some()
        {
            bail!("task {} already exists", task.task_id);
        }
        let id = task.task_id.0.clone();
        self.tasks.insert(id.clone(), task);
        if let Err(error) = self.flush() {
            // Failed persistence must not become an acknowledged in-memory
            // duplicate on the next delivery.
            self.tasks.remove(&id);
            return Err(error);
        }
        Ok(())
    }

    /// Roll back every mutation if quota validation or atomic persistence fails.
    fn update_task<T>(
        &mut self,
        id: &TaskId,
        change: impl FnOnce(&mut DurableTask) -> Result<T>,
    ) -> Result<T> {
        let previous = self
            .tasks
            .get(&id.0)
            .with_context(|| format!("unknown task {id}"))?
            .clone();
        let result = (|| {
            let value = change(self.tasks.get_mut(&id.0).expect("checked"))?;
            self.flush()?;
            Ok(value)
        })();
        if result.is_err() {
            self.tasks.insert(id.0.clone(), previous);
        }
        result
    }

    pub fn transition(&mut self, task_id: &TaskId, next: TaskState) -> Result<()> {
        if self.get(task_id).is_some_and(|task| task.state == next) {
            return Ok(());
        }
        self.update_task(task_id, |task| {
            transition_task(task, next)?;
            Ok(())
        })
    }

    pub fn complete(&mut self, task_id: &TaskId, result: Value) -> Result<()> {
        self.update_task(task_id, |task| {
            transition_task(task, TaskState::Completed)?;
            task.session_id = result
                .get("session")
                .and_then(Value::as_str)
                .map(str::to_owned)
                .or(task.session_id.clone());
            if let Some(artifacts) = result
                .get("artifacts")
                .and_then(|v| serde_json::from_value::<Vec<Artifact>>(v.clone()).ok())
            {
                // Captured objects remain discoverable and cumulatively charged,
                // even when a tool also supplies its own artifact metadata.
                for artifact in artifacts {
                    if !task
                        .artifacts
                        .iter()
                        .any(|a| a.artifact_id == artifact.artifact_id)
                    {
                        task.artifacts.push(artifact);
                    }
                }
            }
            task.result = Some(result);
            task.latest_progress = Some("completed".into());
            task.error = None;
            finish_open_attempts(task, "completed");
            Ok(())
        })
    }

    pub fn fail(&mut self, task_id: &TaskId, error: String) -> Result<()> {
        self.update_task(task_id, |task| {
            transition_task(task, TaskState::Failed)?;
            task.error = Some(error);
            task.latest_progress = Some("failed".into());
            finish_open_attempts(task, "failed");
            Ok(())
        })
    }
    pub fn progress(&mut self, task_id: &TaskId, progress: String) -> Result<()> {
        self.update_task(task_id, |task| {
            task.latest_progress = Some(progress);
            task.updated_at_ms = now_ms();
            Ok(())
        })
    }
    pub fn begin_attempt(&mut self, task_id: &TaskId) -> Result<String> {
        self.update_task(task_id, |task| {
            let attempt_id = uuid::Uuid::new_v4().to_string();
            task.attempts.push(ExecutionAttempt {
                attempt_id: attempt_id.clone(),
                started_at_ms: now_ms(),
                finished_at_ms: None,
                tool: task.execution_tool.clone(),
                session_id: task.session_id.clone(),
                outcome: None,
            });
            task.updated_at_ms = now_ms();
            Ok(attempt_id)
        })
    }
    pub fn finish_attempt(
        &mut self,
        task_id: &TaskId,
        attempt_id: &str,
        outcome: impl Into<String>,
    ) -> Result<()> {
        let outcome = outcome.into();
        self.update_task(task_id, |task| {
            let attempt = task
                .attempts
                .iter_mut()
                .find(|a| a.attempt_id == attempt_id)
                .context("attempt not found")?;
            attempt.finished_at_ms = Some(now_ms());
            attempt.session_id = task.session_id.clone().or(attempt.session_id.clone());
            attempt.outcome = Some(outcome);
            task.updated_at_ms = now_ms();
            Ok(())
        })
    }
    #[cfg(test)]
    fn add_artifact(&mut self, task_id: &TaskId, artifact: Artifact) -> Result<()> {
        self.update_task(task_id, |task| {
            if let Some(prior) = task
                .artifacts
                .iter()
                .find(|a| a.artifact_id == artifact.artifact_id)
            {
                anyhow::ensure!(prior == &artifact, "artifact identity conflict");
            } else {
                task.artifacts.push(artifact);
            }
            task.updated_at_ms = now_ms();
            Ok(())
        })
    }

    /// Copy explicitly requested task outputs into agent-owned durable storage.
    /// Paths are relative to the indexed project root and never accepted as
    /// arbitrary absolute destinations. This keeps artifact metadata useful to
    /// another Hub after reconnecting while bounding disk usage.
    pub fn capture_artifacts(
        &mut self,
        task_id: &TaskId,
        project_root: &Path,
        relative_paths: &[String],
    ) -> Result<Vec<Artifact>> {
        let task = self.get(task_id).context("unknown task")?;
        let id_path = Path::new(&task_id.0);
        let mut components = id_path.components();
        anyhow::ensure!(
            !task_id.0.is_empty()
                && !task_id.0.contains(['\0', '/', '\\'])
                && matches!(components.next(), Some(std::path::Component::Normal(_)))
                && components.next().is_none(),
            "unsafe task_id for artifact storage"
        );
        anyhow::ensure!(
            relative_paths.len() <= self.limits.artifacts,
            "artifact count quota exceeded"
        );
        let root = project_root
            .canonicalize()
            .context("artifact project root")?;
        let base = self
            .path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .to_path_buf();
        let artifacts_root = base.join("artifacts");
        let artifact_root = artifacts_root.join(&task_id.0);
        // Include orphan objects from a crash between file and metadata commit,
        // rather than silently reopening the disk budget on each restart.
        let disk = self.artifact_disk_usage()?;
        let (disk_task_bytes, disk_task_count) = disk.get(&task_id.0).copied().unwrap_or_default();
        let mut task_bytes = task.captured_artifact_bytes.max(disk_task_bytes);
        let mut task_count = task.captured_artifact_count.max(disk_task_count);
        anyhow::ensure!(
            disk.contains_key(&task_id.0) || disk.len() < self.limits.tasks,
            "artifact directory quota exhausted"
        );
        let mut charged = disk.clone();
        for task in self.tasks.values() {
            let usage = charged.entry(task.task_id.0.clone()).or_default();
            usage.0 = usage.0.max(task.captured_artifact_bytes);
            usage.1 = usage.1.max(task.captured_artifact_count);
        }
        let mut total_bytes = charged
            .values()
            .try_fold(0u64, |n, (b, _)| n.checked_add(*b))
            .context("artifact accounting overflow")?;
        let mut total_count = charged
            .values()
            .try_fold(0usize, |n, (_, c)| n.checked_add(*c))
            .context("artifact accounting overflow")?;
        let mut written = Vec::new();
        let result = (|| {
            let mut captured = Vec::new();
            for relative in relative_paths {
                let rel = Path::new(relative);
                anyhow::ensure!(
                    !rel.as_os_str().is_empty()
                        && !rel.is_absolute()
                        && rel
                            .components()
                            .all(|c| matches!(c, std::path::Component::Normal(_))),
                    "unsafe artifact path `{relative}`"
                );
                let canonical = root
                    .join(rel)
                    .canonicalize()
                    .with_context(|| format!("artifact path {relative}"))?;
                anyhow::ensure!(
                    canonical.starts_with(&root) && canonical.is_file(),
                    "artifact path outside project or not a file"
                );
                let file = std::fs::File::open(&canonical)?;
                let size = file.metadata()?.len();
                anyhow::ensure!(
                    size <= self.limits.artifact_bytes
                        && task_bytes.saturating_add(size) <= self.limits.task_artifact_bytes
                        && total_bytes.saturating_add(size) <= self.limits.total_artifact_bytes
                        && task_count < self.limits.artifacts
                        && total_count < self.limits.total_artifacts,
                    "cumulative artifact quota exceeded"
                );
                let mut bytes = Vec::new();
                file.take(self.limits.artifact_bytes + 1)
                    .read_to_end(&mut bytes)?;
                anyhow::ensure!(
                    bytes.len() as u64 == size,
                    "artifact changed during capture"
                );
                let sha256 = Sha256::digest(&bytes)
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>();
                let artifact_id = ArtifactId::new();
                let destination = artifact_root.join(format!(
                    "{}-{}",
                    artifact_id.0,
                    rel.file_name().unwrap().to_string_lossy()
                ));
                gap::ensure_private_dir(&artifacts_root)?;
                gap::ensure_private_dir(&artifact_root)?;
                written.push(destination.clone());
                gap::write_private_atomic(&destination, &bytes)?;
                let media_type = match rel
                    .extension()
                    .and_then(|e| e.to_str())
                    .unwrap_or("")
                    .to_ascii_lowercase()
                    .as_str()
                {
                    "json" => "application/json",
                    "txt" | "log" | "md" => "text/plain",
                    "html" => "text/html",
                    "png" => "image/png",
                    "jpg" | "jpeg" => "image/jpeg",
                    "pdf" => "application/pdf",
                    _ => "application/octet-stream",
                }
                .to_owned();
                captured.push(Artifact {
                    artifact_id,
                    name: rel.to_string_lossy().replace('\\', "/"),
                    media_type,
                    size,
                    sha256,
                    task_id: Some(task_id.clone()),
                    workspace_id: self.get(task_id).and_then(|t| t.workspace_id.clone()),
                    relative_path: Some(
                        destination
                            .strip_prefix(&base)?
                            .to_string_lossy()
                            .replace('\\', "/"),
                    ),
                });
                task_bytes += size;
                total_bytes += size;
                task_count += 1;
                total_count += 1;
            }
            self.update_task(task_id, |task| {
                task.artifacts.extend(captured.iter().cloned());
                task.captured_artifact_bytes = task_bytes;
                task.captured_artifact_count = task_count;
                task.updated_at_ms = now_ms();
                Ok(())
            })?;
            Ok(captured)
        })();
        if result.is_err() {
            for file in written {
                let _ = std::fs::remove_file(file);
            }
        }
        result
    }

    fn artifact_disk_usage(&self) -> Result<HashMap<String, (u64, usize)>> {
        let root = self
            .path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("artifacts");
        let mut usage = HashMap::new();
        match std::fs::symlink_metadata(&root) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(usage),
            Err(e) => return Err(e.into()),
            Ok(m) => anyhow::ensure!(
                m.is_dir() && !m.file_type().is_symlink(),
                "unsafe artifacts directory"
            ),
        }
        let mut total = 0u64;
        let mut count = 0usize;
        for entry in std::fs::read_dir(root)? {
            let entry = entry?;
            anyhow::ensure!(
                entry.file_type()?.is_dir() && usage.len() < self.limits.tasks,
                "unsafe/oversize artifact inventory"
            );
            let mut bytes = 0u64;
            let mut files = 0usize;
            for file in std::fs::read_dir(entry.path())? {
                let file = file?;
                anyhow::ensure!(file.file_type()?.is_file(), "unsafe artifact object");
                let size = file.metadata()?.len();
                total = total
                    .checked_add(size)
                    .context("artifact accounting overflow")?;
                count += 1;
                bytes = bytes
                    .checked_add(size)
                    .context("artifact accounting overflow")?;
                files += 1;
                anyhow::ensure!(
                    total <= self.limits.total_artifact_bytes
                        && count <= self.limits.total_artifacts,
                    "artifact disk quota exhausted; preserve and repair explicitly"
                );
            }
            usage.insert(
                entry.file_name().to_string_lossy().into_owned(),
                (bytes, files),
            );
        }
        Ok(usage)
    }

    pub fn artifact_chunk(
        &self,
        artifact_id: &ArtifactId,
        offset: u64,
        requested_size: usize,
    ) -> Result<(Artifact, Vec<u8>)> {
        const MAX_CHUNK_SIZE: usize = 1024 * 1024;
        let artifact = self
            .tasks
            .values()
            .flat_map(|task| task.artifacts.iter())
            .find(|artifact| artifact.artifact_id == *artifact_id)
            .cloned()
            .context("artifact not found")?;
        let relative = artifact
            .relative_path
            .as_deref()
            .context("artifact has no storage path")?;
        let base = self.path.parent().unwrap_or_else(|| Path::new("."));
        let file = base.join(relative);
        let canonical_base = base.canonicalize()?;
        let canonical = file.canonicalize()?;
        if !canonical.starts_with(&canonical_base) {
            bail!("artifact storage path escaped store");
        }
        anyhow::ensure!(
            artifact.size <= self.limits.artifact_bytes,
            "artifact exceeds read quota"
        );
        let file = std::fs::File::open(canonical)?;
        anyhow::ensure!(
            file.metadata()?.len() == artifact.size,
            "artifact size changed"
        );
        let mut bytes = Vec::new();
        file.take(self.limits.artifact_bytes + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 != artifact.size {
            bail!("artifact size changed");
        }
        let start = usize::try_from(offset).context("artifact offset too large")?;
        if start > bytes.len() {
            bail!("artifact offset beyond end");
        }
        let end = start
            .saturating_add(requested_size.min(MAX_CHUNK_SIZE))
            .min(bytes.len());
        Ok((artifact, bytes[start..end].to_vec()))
    }

    pub fn reconcile_after_restart(&mut self) -> Result<usize> {
        let previous = self.tasks.clone();
        let mut changed = 0;
        for task in self.tasks.values_mut() {
            if matches!(
                task.state,
                TaskState::Queued
                    | TaskState::Assigned
                    | TaskState::Accepted
                    | TaskState::Running
                    | TaskState::Waiting
            ) {
                task.state = TaskState::Failed;
                task.error = Some(
                    "agent restarted while execution was in progress; task was not rerun automatically"
                        .into(),
                );
                for attempt in &mut task.attempts {
                    if attempt.finished_at_ms.is_none() {
                        attempt.finished_at_ms = Some(now_ms());
                        attempt.outcome = Some("agent_restart_recovery_failure".into());
                    }
                }
                task.updated_at_ms = now_ms();
                changed += 1;
            }
        }
        if changed > 0
            && let Err(error) = self.flush()
        {
            self.tasks = previous;
            return Err(error);
        }
        Ok(changed)
    }

    fn validate(&self) -> Result<()> {
        anyhow::ensure!(
            self.tasks.len() <= self.limits.tasks,
            "task identity quota exhausted; admission closed"
        );
        let mut frames = std::collections::HashSet::new();
        let mut bytes = 0u64;
        let mut objects = 0usize;
        for (id, task) in &self.tasks {
            anyhow::ensure!(
                id == &task.task_id.0
                    && !task.request_frame_id.is_empty()
                    && frames.insert(&task.request_frame_id),
                "task store has conflicting request_frame_id/task identity; preserve and repair explicitly"
            );
            anyhow::ensure!(
                task.artifacts.len() <= self.limits.artifacts
                    && task.attempts.len() <= self.limits.attempts
                    && serde_json::to_vec(task)?.len() <= self.limits.task_bytes,
                "task record quota exceeded"
            );
            anyhow::ensure!(
                task.captured_artifact_bytes <= self.limits.task_artifact_bytes
                    && task.captured_artifact_count <= self.limits.artifacts
                    && task
                        .artifacts
                        .iter()
                        .all(|a| a.size <= self.limits.artifact_bytes),
                "artifact quota exceeded"
            );
            bytes = bytes
                .checked_add(task.captured_artifact_bytes)
                .context("artifact accounting overflow")?;
            objects = objects
                .checked_add(task.captured_artifact_count)
                .context("artifact accounting overflow")?;
        }
        anyhow::ensure!(
            bytes <= self.limits.total_artifact_bytes && objects <= self.limits.total_artifacts,
            "cumulative artifact quota exceeded"
        );
        Ok(())
    }
    fn flush(&self) -> Result<()> {
        self.validate()?;
        let bytes = serde_json::to_vec(&self.tasks)?;
        anyhow::ensure!(
            bytes.len() <= self.limits.snapshot_bytes,
            "task snapshot byte quota exhausted"
        );
        gap::write_private_atomic(&self.path, &bytes)
            .with_context(|| format!("persist task store {}", self.path.display()))
    }
}

fn transition_task(task: &mut DurableTask, next: TaskState) -> Result<()> {
    anyhow::ensure!(
        task.state == next || task.state.can_transition_to(next),
        "invalid task transition: {:?} -> {:?}",
        task.state,
        next
    );
    task.state = next;
    task.updated_at_ms = now_ms();
    Ok(())
}
fn finish_open_attempts(task: &mut DurableTask, outcome: &str) {
    for attempt in &mut task.attempts {
        if attempt.finished_at_ms.is_none() {
            attempt.finished_at_ms = Some(now_ms());
            attempt.session_id = task.session_id.clone().or(attempt.session_id.clone());
            attempt.outcome = Some(outcome.to_owned());
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    fn path(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().canonicalize().unwrap().join(format!(
            "guardian-task-store-{name}-{}",
            uuid::Uuid::new_v4()
        ));
        gap::ensure_private_dir(&dir).unwrap();
        dir.join("tasks.json")
    }

    #[test]
    fn persists_transitions_and_results() {
        let path = path("persist");
        let task_id = TaskId::new();
        let mut store = TaskStore::open(&path).unwrap();
        store
            .insert(DurableTask::new(
                task_id.clone(),
                ConversationId::new(),
                "frame".into(),
                "hub".into(),
                serde_json::json!({"prompt": "test"}),
            ))
            .unwrap();
        store.transition(&task_id, TaskState::Assigned).unwrap();
        store.transition(&task_id, TaskState::Accepted).unwrap();
        store.transition(&task_id, TaskState::Running).unwrap();
        let attempt = store.begin_attempt(&task_id).unwrap();
        store
            .finish_attempt(&task_id, &attempt, "completed")
            .unwrap();
        store
            .complete(&task_id, serde_json::json!({"ok": true}))
            .unwrap();

        let reopened = TaskStore::open(&path).unwrap();
        let task = reopened.get(&task_id).unwrap();
        assert_eq!(task.state, TaskState::Completed);
        assert_eq!(task.result.as_ref().unwrap()["ok"], true);
        assert_eq!(task.attempts.len(), 1);
        assert_eq!(task.attempts[0].outcome.as_deref(), Some("completed"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn restart_fails_active_task_without_rerunning_it() {
        let path = path("reconcile");
        let task_id = TaskId::new();
        let mut store = TaskStore::open(&path).unwrap();
        store
            .insert(DurableTask::new(
                task_id.clone(),
                ConversationId::new(),
                "frame".into(),
                "hub".into(),
                serde_json::json!({}),
            ))
            .unwrap();
        store.transition(&task_id, TaskState::Assigned).unwrap();
        store.transition(&task_id, TaskState::Accepted).unwrap();
        store.transition(&task_id, TaskState::Running).unwrap();
        store.begin_attempt(&task_id).unwrap();

        let mut reopened = TaskStore::open(&path).unwrap();
        assert_eq!(reopened.reconcile_after_restart().unwrap(), 1);
        let task = reopened.get(&task_id).unwrap();
        assert_eq!(task.state, TaskState::Failed);
        assert!(task.error.as_deref().unwrap().contains("not rerun"));
        assert_eq!(
            task.attempts[0].outcome.as_deref(),
            Some("agent_restart_recovery_failure")
        );
        assert!(task.attempts[0].finished_at_ms.is_some());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn persists_execution_recovery_metadata() {
        let path = path("metadata");
        let task_id = TaskId::new();
        let mut store = TaskStore::open(&path).unwrap();
        store.insert(DurableTask::new(task_id.clone(), ConversationId::new(), "frame".into(), "hub".into(), serde_json::json!({"project":"demo","tool":"codex","session":"old","workspace_id":"workspace"}))).unwrap();
        store.progress(&task_id, "running tests".into()).unwrap();
        store.transition(&task_id, TaskState::Assigned).unwrap();
        store.transition(&task_id, TaskState::Accepted).unwrap();
        store.transition(&task_id, TaskState::Running).unwrap();
        store
            .complete(&task_id, serde_json::json!({"session":"new"}))
            .unwrap();
        drop(store);
        let task = TaskStore::open(&path)
            .unwrap()
            .get(&task_id)
            .unwrap()
            .clone();
        assert_eq!(task.project_identity.as_deref(), Some("demo"));
        assert_eq!(task.execution_tool.as_deref(), Some("codex"));
        assert_eq!(task.session_id.as_deref(), Some("new"));
        assert_eq!(task.workspace_id.unwrap().0, "workspace");
        assert_eq!(task.latest_progress.as_deref(), Some("completed"));
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn captures_requested_artifact_with_hash_and_quota_boundary() {
        let path = path("artifact");
        let root =
            std::env::temp_dir().join(format!("guardian-artifact-root-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join("reports")).unwrap();
        std::fs::write(root.join("reports/result.json"), br#"{"ok":true}"#).unwrap();
        let task_id = TaskId::new();
        let mut store = TaskStore::open(&path).unwrap();
        store
            .insert(DurableTask::new(
                task_id.clone(),
                ConversationId::new(),
                "frame".into(),
                "hub".into(),
                serde_json::json!({}),
            ))
            .unwrap();
        let artifacts = store
            .capture_artifacts(&task_id, &root, &["reports/result.json".into()])
            .unwrap();
        assert_eq!(artifacts.len(), 1);
        assert_eq!(artifacts[0].media_type, "application/json");
        assert_eq!(artifacts[0].size, 11);
        assert!(
            store
                .capture_artifacts(&task_id, &root, &["../outside".into()])
                .is_err()
        );
        assert_eq!(store.get(&task_id).unwrap().artifacts.len(), 1);
        let _ = std::fs::remove_file(path);
        let _ = std::fs::remove_dir_all(root);
    }
    #[test]
    fn request_frame_identity_is_persistent_and_replay_never_claims_another_task() {
        let path = path("request-id");
        let task_id = TaskId::new();
        let conversation = ConversationId::new();
        let body = serde_json::json!({"prompt":"execute once"});
        let mut store = TaskStore::open(&path).unwrap();
        assert!(
            store
                .check_request(&task_id, &conversation, "frame-a", "hub", &body)
                .unwrap()
                .is_none()
        );
        store
            .insert(DurableTask::new(
                task_id.clone(),
                conversation.clone(),
                "frame-a".into(),
                "hub".into(),
                body.clone(),
            ))
            .unwrap();
        // Reopening is the dispatch boundary: a crash cannot erase the claim.
        drop(store);
        let mut store = TaskStore::open(&path).unwrap();
        store.reconcile_after_restart().unwrap();
        let replay = store
            .check_request(&task_id, &conversation, "frame-a", "hub", &body)
            .unwrap()
            .unwrap();
        assert_eq!(replay.state, TaskState::Failed);
        assert!(replay.error.unwrap().contains("not rerun"));
        assert!(
            store
                .check_request(&TaskId::new(), &conversation, "frame-a", "hub", &body)
                .is_err()
        );
        assert!(
            store
                .check_request(&task_id, &conversation, "frame-b", "hub", &body)
                .is_err()
        );
        assert!(
            store
                .check_request(&task_id, &conversation, "frame-a", "other-hub", &body)
                .is_err()
        );
        assert!(
            store
                .check_request(&task_id, &ConversationId::new(), "frame-a", "hub", &body)
                .is_err()
        );
        assert!(
            store
                .check_request(
                    &task_id,
                    &conversation,
                    "frame-a",
                    "hub",
                    &serde_json::json!({"prompt":"different"})
                )
                .is_err()
        );
        assert!(
            store
                .insert(DurableTask::new(
                    TaskId::new(),
                    conversation,
                    "frame-a".into(),
                    "hub".into(),
                    body
                ))
                .is_err()
        );
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn failed_request_commit_is_not_an_in_memory_duplicate() {
        let path = path("commit-failure");
        let mut store = TaskStore::open(&path).unwrap();
        std::fs::create_dir(&path).unwrap();
        let task_id = TaskId::new();
        assert!(
            store
                .insert(DurableTask::new(
                    task_id.clone(),
                    ConversationId::new(),
                    "frame".into(),
                    "hub".into(),
                    serde_json::json!({})
                ))
                .is_err()
        );
        assert!(store.get(&task_id).is_none());
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn startup_refuses_duplicate_request_ids_instead_of_forgetting_history() {
        let path = path("conflicting-old-state");
        let mut tasks = HashMap::new();
        for _ in 0..2 {
            let task = DurableTask::new(
                TaskId::new(),
                ConversationId::new(),
                "same-frame".into(),
                "hub".into(),
                serde_json::json!({}),
            );
            tasks.insert(task.task_id.0.clone(), task);
        }
        gap::write_private_atomic(&path, &serde_json::to_vec(&tasks).unwrap()).unwrap();
        assert!(TaskStore::open(&path).is_err());
        assert!(path.exists());
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    fn new_task(frame: &str) -> DurableTask {
        DurableTask::new(
            TaskId::new(),
            ConversationId::new(),
            frame.into(),
            "hub".into(),
            serde_json::json!({"prompt":"once"}),
        )
    }
    fn snapshot(store: &TaskStore) -> Value {
        serde_json::to_value(&store.tasks).unwrap()
    }
    fn running(store: &mut TaskStore, id: &TaskId) {
        store.transition(id, TaskState::Assigned).unwrap();
        store.transition(id, TaskState::Accepted).unwrap();
        store.transition(id, TaskState::Running).unwrap();
    }

    #[test]
    fn identity_cap_preserves_terminal_tasks_and_request_replay_guards_after_restart() {
        let path = path("identity-cap");
        let limits = Limits {
            tasks: 1,
            ..Limits::default()
        };
        let mut store = TaskStore::open_with_limits(path.clone(), limits).unwrap();
        let task = new_task("original");
        store.insert(task.clone()).unwrap();
        running(&mut store, &task.task_id);
        store
            .complete(&task.task_id, serde_json::json!({"ok":true}))
            .unwrap();
        let before = snapshot(&store);
        assert!(store.insert(new_task("overflow")).is_err());
        assert_eq!(snapshot(&store), before);
        let mut store = TaskStore::open_with_limits(path.clone(), limits).unwrap();
        assert_eq!(
            store
                .check_request(
                    &task.task_id,
                    &task.conversation_id,
                    &task.request_frame_id,
                    &task.requester,
                    &task.request
                )
                .unwrap()
                .unwrap()
                .state,
            TaskState::Completed
        );
        assert!(
            store
                .check_request(
                    &TaskId::new(),
                    &task.conversation_id,
                    "new",
                    "hub",
                    &task.request
                )
                .is_err()
        );
        assert!(
            store
                .check_request(
                    &TaskId::new(),
                    &task.conversation_id,
                    "original",
                    "hub",
                    &task.request
                )
                .is_err()
        );
        assert!(store.insert(new_task("overflow")).is_err());
        assert_eq!(snapshot(&store), before);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn oversize_result_and_failed_outcome_do_not_leave_a_partial_terminal_transition() {
        let path = path("atomic-outcome");
        let mut store = TaskStore::open(&path).unwrap();
        let task = new_task("f");
        store.insert(task.clone()).unwrap();
        running(&mut store, &task.task_id);
        store.begin_attempt(&task.task_id).unwrap();
        let before = snapshot(&store);
        let disk = std::fs::read(&path).unwrap();
        store.limits.task_bytes = serde_json::to_vec(store.get(&task.task_id).unwrap())
            .unwrap()
            .len()
            + 100;
        assert!(
            store
                .complete(
                    &task.task_id,
                    serde_json::json!({"output":"x".repeat(1000)})
                )
                .is_err()
        );
        assert!(store.fail(&task.task_id, "error".repeat(1000)).is_err());
        assert_eq!(snapshot(&store), before);
        assert_eq!(std::fs::read(&path).unwrap(), disk);
        store.limits = Limits::default();
        store
            .complete(&task.task_id, serde_json::json!({"ok":true}))
            .unwrap();
        let reopened = TaskStore::open(&path).unwrap();
        let done = reopened.get(&task.task_id).unwrap();
        assert_eq!(done.state, TaskState::Completed);
        assert_eq!(done.result.as_ref().unwrap()["ok"], true);
        assert_eq!(done.attempts[0].outcome.as_deref(), Some("completed"));
        assert!(done.attempts[0].finished_at_ms.is_some());
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn fail_persists_error_and_attempt_outcome_in_same_snapshot() {
        let path = path("atomic-fail");
        let mut store = TaskStore::open(&path).unwrap();
        let task = new_task("f");
        store.insert(task.clone()).unwrap();
        running(&mut store, &task.task_id);
        store.begin_attempt(&task.task_id).unwrap();
        store
            .fail(&task.task_id, "execution failed".into())
            .unwrap();
        let reopened = TaskStore::open(&path).unwrap();
        let done = reopened.get(&task.task_id).unwrap();
        assert_eq!(done.state, TaskState::Failed);
        assert_eq!(done.error.as_deref(), Some("execution failed"));
        assert_eq!(done.attempts[0].outcome.as_deref(), Some("failed"));
        assert!(done.attempts[0].finished_at_ms.is_some());
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn metadata_snapshot_and_attempt_quota_failures_are_rolled_back() {
        let path = path("metadata-cap");
        let limits = Limits {
            attempts: 1,
            ..Limits::default()
        };
        let mut store = TaskStore::open_with_limits(path.clone(), limits).unwrap();
        let task = new_task("f");
        store.insert(task.clone()).unwrap();
        store.begin_attempt(&task.task_id).unwrap();
        let before = snapshot(&store);
        assert!(store.begin_attempt(&task.task_id).is_err());
        assert_eq!(snapshot(&store), before);
        store.limits.snapshot_bytes = std::fs::metadata(&path).unwrap().len() as usize;
        assert!(
            store
                .progress(&task.task_id, "new progress".into())
                .is_err()
        );
        assert_eq!(snapshot(&store), before);
        store.limits = limits;
        store.path = path.with_extension("blocked");
        std::fs::create_dir(&store.path).unwrap();
        assert!(
            store
                .transition(&task.task_id, TaskState::Assigned)
                .is_err()
        );
        assert!(
            store
                .finish_attempt(
                    &task.task_id,
                    &store.get(&task.task_id).unwrap().attempts[0]
                        .attempt_id
                        .clone(),
                    "done"
                )
                .is_err()
        );
        assert!(store.reconcile_after_restart().is_err());
        assert_eq!(snapshot(&store), before);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn oversize_legacy_input_is_rejected_before_parse_and_never_reset() {
        let path = path("legacy-bytes");
        gap::write_private_atomic(&path, b"invalid oversized legacy state").unwrap();
        let bytes = std::fs::read(&path).unwrap();
        let error = TaskStore::open_with_limits(
            path.clone(),
            Limits {
                snapshot_bytes: 8,
                ..Limits::default()
            },
        )
        .unwrap_err();
        assert!(error.to_string().contains("byte quota"));
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        let tasks = [("one", new_task("f1")), ("two", new_task("f2"))]
            .into_iter()
            .map(|(_, t)| (t.task_id.0.clone(), t))
            .collect::<HashMap<_, _>>();
        gap::write_private_atomic(&path, &serde_json::to_vec(&tasks).unwrap()).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert!(
            TaskStore::open_with_limits(
                path.clone(),
                Limits {
                    tasks: 1,
                    ..Limits::default()
                }
            )
            .is_err()
        );
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn artifact_quota_is_cumulative_across_calls_tasks_results_and_restart() {
        let path = path("cumulative-artifacts");
        let root = path.parent().unwrap().join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("result.txt"), b"1234567").unwrap();
        let limits = Limits {
            artifact_bytes: 8,
            task_artifact_bytes: 12,
            total_artifact_bytes: 12,
            ..Limits::default()
        };
        let mut store = TaskStore::open_with_limits(path.clone(), limits).unwrap();
        let a = new_task("a");
        let b = new_task("b");
        store.insert(a.clone()).unwrap();
        store.insert(b.clone()).unwrap();
        store
            .capture_artifacts(&a.task_id, &root, &["result.txt".into()])
            .unwrap();
        running(&mut store, &a.task_id);
        store
            .complete(&a.task_id, serde_json::json!({"artifacts":[]}))
            .unwrap();
        assert_eq!(store.get(&a.task_id).unwrap().captured_artifact_bytes, 7);
        assert_eq!(store.get(&a.task_id).unwrap().artifacts.len(), 1);
        let mut store = TaskStore::open_with_limits(path.clone(), limits).unwrap();
        let before = snapshot(&store);
        assert!(
            store
                .capture_artifacts(&a.task_id, &root, &["result.txt".into()])
                .is_err()
        );
        assert!(
            store
                .capture_artifacts(&b.task_id, &root, &["result.txt".into()])
                .is_err()
        );
        assert_eq!(snapshot(&store), before);
        assert_eq!(
            store
                .artifact_disk_usage()
                .unwrap()
                .values()
                .map(|(b, _)| *b)
                .sum::<u64>(),
            7
        );
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn artifact_batch_failure_removes_files_and_keeps_metadata_and_identity_unchanged() {
        let path = path("artifact-rollback");
        let root = path.parent().unwrap().join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("result.txt"), b"output").unwrap();
        let mut store = TaskStore::open(&path).unwrap();
        let task = new_task("f");
        store.insert(task.clone()).unwrap();
        let before = snapshot(&store);
        assert!(
            store
                .capture_artifacts(
                    &task.task_id,
                    &root,
                    &["result.txt".into(), "../outside".into()]
                )
                .is_err()
        );
        assert_eq!(snapshot(&store), before);
        assert!(
            store
                .artifact_disk_usage()
                .unwrap()
                .values()
                .all(|(bytes, files)| *bytes == 0 && *files == 0)
        );
        store.path = path.with_extension("blocked");
        std::fs::create_dir(&store.path).unwrap();
        assert!(
            store
                .capture_artifacts(&task.task_id, &root, &["result.txt".into()])
                .is_err()
        );
        assert_eq!(snapshot(&store), before);
        assert!(
            store
                .artifact_disk_usage()
                .unwrap()
                .values()
                .all(|(bytes, files)| *bytes == 0 && *files == 0)
        );
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn zero_byte_artifacts_and_crash_orphans_cannot_reopen_capture_budget() {
        let path = path("orphan-artifact-cap");
        let root = path.parent().unwrap().join("project");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("empty"), b"").unwrap();
        let limits = Limits {
            artifacts: 1,
            total_artifacts: 1,
            ..Limits::default()
        };
        let mut store = TaskStore::open_with_limits(path.clone(), limits).unwrap();
        let task = new_task("f");
        store.insert(task.clone()).unwrap();
        // Simulate a crash after a captured object was written but before its
        // metadata transaction committed. The empty file still consumes an ID.
        let objects = path
            .parent()
            .unwrap()
            .join("artifacts")
            .join(&task.task_id.0);
        gap::ensure_private_dir(objects.parent().unwrap()).unwrap();
        gap::ensure_private_dir(&objects).unwrap();
        gap::write_private_atomic(&objects.join("orphan"), b"").unwrap();
        let mut store = TaskStore::open_with_limits(path.clone(), limits).unwrap();
        let before = snapshot(&store);
        assert!(
            store
                .capture_artifacts(&task.task_id, &root, &["empty".into()])
                .is_err()
        );
        assert_eq!(snapshot(&store), before);
        assert_eq!(std::fs::read_dir(&objects).unwrap().count(), 1);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
    #[test]
    fn artifact_metadata_cap_and_identity_conflict_are_rollback_safe() {
        let path = path("artifact-metadata-cap");
        let limits = Limits {
            artifacts: 1,
            ..Limits::default()
        };
        let mut store = TaskStore::open_with_limits(path.clone(), limits).unwrap();
        let task = new_task("f");
        store.insert(task.clone()).unwrap();
        let artifact = Artifact {
            artifact_id: ArtifactId::new(),
            name: "a.txt".into(),
            media_type: "text/plain".into(),
            size: 1,
            sha256: "test".into(),
            task_id: Some(task.task_id.clone()),
            workspace_id: None,
            relative_path: None,
        };
        store.add_artifact(&task.task_id, artifact.clone()).unwrap();
        let before = snapshot(&store);
        let mut conflict = artifact.clone();
        conflict.name = "other".into();
        assert!(store.add_artifact(&task.task_id, conflict).is_err());
        let mut overflow = artifact;
        overflow.artifact_id = ArtifactId::new();
        assert!(store.add_artifact(&task.task_id, overflow).is_err());
        assert_eq!(snapshot(&store), before);
        std::fs::remove_dir_all(path.parent().unwrap()).unwrap();
    }
}
