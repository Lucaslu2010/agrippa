use anyhow::{Context, Result, bail};
use gap::{Artifact, ArtifactId, ConversationId, TaskId, TaskState, WorkspaceId};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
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
            attempts: Vec::new(),
            result: None,
            error: None,
            created_at_ms: now,
            updated_at_ms: now,
        }
    }
}

#[derive(Debug)]
pub struct TaskStore {
    path: PathBuf,
    tasks: HashMap<String, DurableTask>,
}

impl TaskStore {
    pub fn open(path: impl Into<PathBuf>) -> Result<Self> {
        let path = path.into();
        let tasks = if path.exists() {
            let bytes = std::fs::read(&path)
                .with_context(|| format!("read task store {}", path.display()))?;
            serde_json::from_slice(&bytes)
                .with_context(|| format!("parse task store {}", path.display()))?
        } else {
            HashMap::new()
        };
        Ok(Self { path, tasks })
    }

    pub fn get(&self, task_id: &TaskId) -> Option<&DurableTask> {
        self.tasks.get(&task_id.0)
    }

    pub fn insert(&mut self, task: DurableTask) -> Result<()> {
        if self.tasks.contains_key(&task.task_id.0) {
            bail!("task {} already exists", task.task_id);
        }
        self.tasks.insert(task.task_id.0.clone(), task);
        self.flush()
    }

    pub fn transition(&mut self, task_id: &TaskId, next: TaskState) -> Result<()> {
        let task = self
            .tasks
            .get_mut(&task_id.0)
            .with_context(|| format!("unknown task {task_id}"))?;
        if task.state == next {
            return Ok(());
        }
        if !task.state.can_transition_to(next) {
            bail!(
                "invalid task transition for {task_id}: {:?} -> {:?}",
                task.state,
                next
            );
        }
        task.state = next;
        task.updated_at_ms = now_ms();
        self.flush()
    }

    pub fn complete(&mut self, task_id: &TaskId, result: Value) -> Result<()> {
        self.transition(task_id, TaskState::Completed)?;
        let task = self
            .tasks
            .get_mut(&task_id.0)
            .expect("task exists after transition");
        task.result = Some(result);
        task.session_id = task
            .result
            .as_ref()
            .and_then(|value| value.get("session"))
            .and_then(|value| value.as_str())
            .map(str::to_string)
            .or(task.session_id.clone());
        task.latest_progress = Some("completed".into());
        if let Some(artifacts) = task
            .result
            .as_ref()
            .and_then(|value| value.get("artifacts"))
            .and_then(|value| serde_json::from_value::<Vec<Artifact>>(value.clone()).ok())
        {
            task.artifacts = artifacts;
        }
        task.error = None;
        task.updated_at_ms = now_ms();
        self.flush()
    }

    pub fn fail(&mut self, task_id: &TaskId, error: String) -> Result<()> {
        self.transition(task_id, TaskState::Failed)?;
        let task = self
            .tasks
            .get_mut(&task_id.0)
            .expect("task exists after transition");
        task.error = Some(error);
        task.latest_progress = Some("failed".into());
        task.updated_at_ms = now_ms();
        self.flush()
    }

    pub fn progress(&mut self, task_id: &TaskId, progress: String) -> Result<()> {
        let task = self
            .tasks
            .get_mut(&task_id.0)
            .with_context(|| format!("unknown task {task_id}"))?;
        task.latest_progress = Some(progress);
        task.updated_at_ms = now_ms();
        self.flush()
    }

    pub fn begin_attempt(&mut self, task_id: &TaskId) -> Result<String> {
        let task = self.tasks.get_mut(&task_id.0).context("unknown task")?;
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
        self.flush()?;
        Ok(attempt_id)
    }

    pub fn finish_attempt(
        &mut self,
        task_id: &TaskId,
        attempt_id: &str,
        outcome: impl Into<String>,
    ) -> Result<()> {
        let task = self.tasks.get_mut(&task_id.0).context("unknown task")?;
        let attempt = task
            .attempts
            .iter_mut()
            .find(|attempt| attempt.attempt_id == attempt_id)
            .context("attempt not found")?;
        attempt.finished_at_ms = Some(now_ms());
        attempt.session_id = task.session_id.clone().or(attempt.session_id.clone());
        attempt.outcome = Some(outcome.into());
        task.updated_at_ms = now_ms();
        self.flush()
    }

    pub fn add_artifact(&mut self, task_id: &TaskId, artifact: Artifact) -> Result<()> {
        let task = self
            .tasks
            .get_mut(&task_id.0)
            .with_context(|| format!("unknown task {task_id}"))?;
        if !task
            .artifacts
            .iter()
            .any(|item| item.artifact_id == artifact.artifact_id)
        {
            task.artifacts.push(artifact);
        }
        task.updated_at_ms = now_ms();
        self.flush()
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
        const MAX_ARTIFACT_BYTES: u64 = 64 * 1024 * 1024;
        const MAX_TOTAL_BYTES: u64 = 256 * 1024 * 1024;
        let root = project_root
            .canonicalize()
            .with_context(|| format!("artifact project root {}", project_root.display()))?;
        let artifact_root = self
            .path
            .parent()
            .unwrap_or_else(|| Path::new("."))
            .join("artifacts")
            .join(&task_id.0);
        let mut total = 0u64;
        let mut captured = Vec::new();
        for relative in relative_paths {
            let rel = Path::new(relative);
            if rel.as_os_str().is_empty()
                || rel.is_absolute()
                || rel
                    .components()
                    .any(|c| !matches!(c, std::path::Component::Normal(_)))
            {
                bail!("unsafe artifact path `{relative}`");
            }
            let source = root.join(rel);
            let canonical = source
                .canonicalize()
                .with_context(|| format!("artifact path {relative}"))?;
            if !canonical.starts_with(&root) || !canonical.is_file() {
                bail!("artifact path is outside project or not a file: {relative}");
            }
            let size = std::fs::metadata(&canonical)?.len();
            if size > MAX_ARTIFACT_BYTES || total.saturating_add(size) > MAX_TOTAL_BYTES {
                bail!("artifact quota exceeded");
            }
            let bytes = std::fs::read(&canonical)?;
            let digest = Sha256::digest(&bytes);
            let sha256 = digest
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>();
            let artifact_id = ArtifactId::new();
            let destination = artifact_root.join(format!(
                "{}-{}",
                artifact_id.0,
                rel.file_name().unwrap().to_string_lossy()
            ));
            std::fs::create_dir_all(&artifact_root)?;
            std::fs::write(&destination, &bytes)?;
            let media_type = rel
                .extension()
                .and_then(|ext| ext.to_str())
                .map(|ext| match ext.to_ascii_lowercase().as_str() {
                    "json" => "application/json",
                    "txt" | "log" | "md" => "text/plain",
                    "html" => "text/html",
                    "png" => "image/png",
                    "jpg" | "jpeg" => "image/jpeg",
                    "pdf" => "application/pdf",
                    _ => "application/octet-stream",
                })
                .unwrap_or("application/octet-stream")
                .to_string();
            let artifact = Artifact {
                artifact_id,
                name: rel.to_string_lossy().replace('\\', "/"),
                media_type,
                size,
                sha256,
                task_id: Some(task_id.clone()),
                workspace_id: self
                    .tasks
                    .get(&task_id.0)
                    .and_then(|task| task.workspace_id.clone()),
                relative_path: Some(
                    destination
                        .strip_prefix(self.path.parent().unwrap_or_else(|| Path::new(".")))
                        .unwrap_or(&destination)
                        .to_string_lossy()
                        .replace('\\', "/"),
                ),
            };
            total += size;
            captured.push(artifact.clone());
            self.add_artifact(task_id, artifact)?;
        }
        Ok(captured)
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
        let bytes = std::fs::read(canonical)?;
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
        let mut changed = 0;
        for task in self.tasks.values_mut() {
            if matches!(
                task.state,
                TaskState::Assigned | TaskState::Accepted | TaskState::Running | TaskState::Waiting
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
        if changed > 0 {
            self.flush()?;
        }
        Ok(changed)
    }

    fn flush(&self) -> Result<()> {
        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("create task store directory {}", parent.display()))?;
        }
        let tmp = temporary_path(&self.path);
        let bytes = serde_json::to_vec_pretty(&self.tasks)?;
        std::fs::write(&tmp, bytes)
            .with_context(|| format!("write temporary task store {}", tmp.display()))?;
        std::fs::rename(&tmp, &self.path)
            .with_context(|| format!("replace task store {}", self.path.display()))?;
        Ok(())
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

fn temporary_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".{}.tmp", std::process::id()));
    path.with_file_name(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(name: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "guardian-task-store-{name}-{}-{}.json",
            std::process::id(),
            now_ms()
        ))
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
}
