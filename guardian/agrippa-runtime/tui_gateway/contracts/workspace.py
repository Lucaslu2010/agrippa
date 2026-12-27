from typing import Literal

from pydantic import Field

from .agrippa import ConversationParams
from .base import Result
from .registry import method


class WorkspaceResult(Result):
    conversation_id: str


class WorkspaceListParams(ConversationParams):
    path: str = Field(default='', max_length=1024)


class WorkspaceSearchParams(ConversationParams):
    query: str = Field(max_length=256)


class WorkspaceEntry(Result):
    path: str
    name: str
    kind: Literal['file', 'directory']
    size: int


class WorkspaceEntries(WorkspaceResult):
    entries: list[WorkspaceEntry]
    truncated: bool


class WorkspaceReadParams(ConversationParams):
    path: str = Field(min_length=1, max_length=1024)
    start_line: int = Field(default=1, ge=1, le=100000000)
    limit: int = Field(default=300, ge=1, le=2000)
    version: str | None = Field(default=None, max_length=128)


class WorkspaceReadResult(WorkspaceResult):
    path: str
    size: int
    version: str | None = None
    kind: Literal['text', 'image', 'binary']
    text: str | None = None
    start_line: int | None = None
    next_line: int | None = None
    data_url: str | None = None
    truncated: bool = False


class WorkspaceOutputsParams(ConversationParams):
    operation_id: str | None = Field(default=None, min_length=1, max_length=128)


class WorkspaceOutput(Result):
    path: str
    operation_id: str
    conversation_id: str
    updated_at: int
    version: str | None = None
    available: bool


class WorkspaceOutputsResult(WorkspaceResult):
    files: list[WorkspaceOutput]
    truncated: bool
    partial: bool


class WorkspaceLocateParams(ConversationParams):
    operation_id: str = Field(min_length=1, max_length=128)
    path: str = Field(min_length=1, max_length=1024)


class WorkspaceMatch(Result):
    path: str
    version: str


class WorkspaceLocateResult(WorkspaceResult):
    files: list[WorkspaceMatch]
    truncated: bool


class WorkspaceChangesParams(WorkspaceOutputsParams):
    scope: Literal['project', 'turn', 'compare']
    path: str | None = Field(default=None, min_length=1, max_length=1024)


class WorkspaceChange(Result):
    path: str
    status: Literal['added', 'modified', 'deleted', 'renamed']
    old_path: str | None = None
    source: Literal['agent', 'project']
    restorable: bool
    overlap: bool | None = None
    uncommitted: bool | None = None
    reason: str | None = None
    version: str | None = None
    diff: str | None = None
    truncated: bool = False


class WorkspaceChangesResult(WorkspaceResult):
    root: str
    scope: Literal['project', 'turn', 'compare']
    operation_id: str | None = None
    git: bool
    branch: str | None = None
    commit: str | None = None
    dirty: bool | None = None
    source_path: str | None = None
    source_branch: str | None = None
    source_commit: str | None = None
    source_dirty: bool | None = None
    base_commit: str | None = None
    partial: bool
    files: list[WorkspaceChange]
    truncated: bool
    diff: str | None = None
    undo_id: str | None = None


class WorkspacePreviewParams(ConversationParams):
    operation_id: str = Field(min_length=1, max_length=128)


class WorkspacePreviewResult(WorkspaceResult):
    operation_id: str
    preview_id: str
    files: list[WorkspaceChange]
    partial: bool
    undo_id: str | None = None


class WorkspaceApplyParams(ConversationParams):
    preview_id: str = Field(min_length=1, max_length=128)
    paths: list[str] = Field(min_length=1, max_length=256)


class WorkspaceUndoParams(ConversationParams):
    undo_id: str = Field(min_length=1, max_length=128)


class WorkspaceRestoreResult(WorkspaceResult):
    status: Literal['complete', 'partial', 'conflict']
    paths: list[str]
    conflicts: list[str]
    undo_id: str | None = None


class WorkspaceWorktreeResult(WorkspaceResult):
    path: str
    branch: str
    commit: str
    source_path: str
    source_branch: str
    dirty: bool
    comparison_unavailable: bool = False


class WorkspaceRecovery(Result):
    status: Literal['applying', 'partial', 'undoing']
    paths: list[str]
    pending: list[str]
    uncertain: list[str]


class WorkspaceHistoryResult(WorkspaceResult):
    recovery: WorkspaceRecovery | None = None
    used_bytes: int
    max_bytes: int
    max_file_bytes: int
    retention: Literal['until_cleared']
    undo_id: str | None = None


class WorkspaceClearParams(ConversationParams):
    confirm: Literal[True]


method('agrippa.workspace.list', params=WorkspaceListParams, result=WorkspaceEntries)
method('agrippa.workspace.search', params=WorkspaceSearchParams, result=WorkspaceEntries)
method('agrippa.workspace.read', params=WorkspaceReadParams, result=WorkspaceReadResult)
method('agrippa.workspace.changes', params=WorkspaceChangesParams, result=WorkspaceChangesResult)
method('agrippa.workspace.outputs', params=WorkspaceOutputsParams, result=WorkspaceOutputsResult)
method('agrippa.workspace.locate', params=WorkspaceLocateParams, result=WorkspaceLocateResult)
method('agrippa.workspace.restore.preview', params=WorkspacePreviewParams, result=WorkspacePreviewResult)
method('agrippa.workspace.restore.apply', params=WorkspaceApplyParams, result=WorkspaceRestoreResult)
method('agrippa.workspace.restore.undo', params=WorkspaceUndoParams, result=WorkspaceRestoreResult)
method('agrippa.workspace.worktree', params=ConversationParams, result=WorkspaceWorktreeResult)
method('agrippa.workspace.history', params=ConversationParams, result=WorkspaceHistoryResult)
method('agrippa.workspace.history.clear', params=WorkspaceClearParams, result=WorkspaceHistoryResult)


class SubagentTranscriptParams(ConversationParams):
    subagent_id: str | None = Field(default=None, min_length=1, max_length=128)


class SubagentRow(Result):
    id: str
    parent_id: str | None
    model: str | None
    title: str
    status: Literal['running', 'finished', 'stopped']


class SubagentMessage(Result):
    role: Literal['user', 'assistant']
    text: str


class SubagentTranscripts(WorkspaceResult):
    subagents: list[SubagentRow]
    messages: list[SubagentMessage]
    truncated: bool


method('agrippa.workspace.home.list', params=WorkspaceListParams, result=WorkspaceEntries)
method('agrippa.workspace.home.search', params=WorkspaceSearchParams, result=WorkspaceEntries)
method('agrippa.workspace.home.read', params=WorkspaceReadParams, result=WorkspaceReadResult)
method('agrippa.workspace.subagents', params=SubagentTranscriptParams, result=SubagentTranscripts)

class WorkspaceStageParams(ConversationParams):
    path: str = Field(min_length=1, max_length=1024)
    version: str | None = Field(default=None, max_length=128)


class WorkspaceStaged(WorkspaceResult):
    path: str
    staged_file: str
    size: int


method('agrippa.workspace.stage', params=WorkspaceStageParams, result=WorkspaceStaged)
method('agrippa.workspace.home.stage', params=WorkspaceStageParams, result=WorkspaceStaged)

method('agrippa.workspace.artifact.read', params=WorkspaceReadParams, result=WorkspaceReadResult)
method('agrippa.workspace.artifact.stage', params=WorkspaceStageParams, result=WorkspaceStaged)


class ExperienceParams(ConversationParams):
    action: Literal['list', 'edit', 'disable', 'delete']
    session_id: str | None = Field(default=None, max_length=256)
    version: int | None = Field(default=None, ge=1)
    text: str | None = Field(default=None, max_length=1600)


class ExperienceItem(Result):
    session_id: str
    title: str
    version: int
    enabled: bool
    verified: bool
    text: str
    verified_at_ms: int
    operation_id: str
    tool_call_id: str


class ExperienceResult(WorkspaceResult):
    items: list[ExperienceItem]
    proposal: dict[str, str] | None = None


method('agrippa.workspace.experience', params=ExperienceParams, result=ExperienceResult)
