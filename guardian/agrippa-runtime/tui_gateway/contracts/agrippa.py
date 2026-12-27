"""Native Agrippa canonical conversations and durable operation receipts."""
from typing import Annotated, Literal
from pydantic import Field
from .base import JsonValue, Params, Result
from .registry import method
from .guardian import GuardianSessionResult


class ConversationParams(Params):
    conversation_id: str = Field(min_length=1, max_length=128)


class SeedMessage(Params):
    role: Literal['user', 'assistant', 'system']
    content: str = Field(max_length=1048576)


class SyncedConversation(Params):
    logical_session_id: str = Field(min_length=1, max_length=128)
    workspace_id: str | None = Field(default=None, max_length=128)


class OpenParams(ConversationParams):
    watch_id: str | None = Field(default=None, min_length=36, max_length=36)
    title: str = Field(default='', max_length=200)
    display_title: str | None = Field(default=None, min_length=1, max_length=1000)
    cwd: str | None = None
    require_existing: bool = False
    messages: list[SeedMessage] = Field(default_factory=list, max_length=10000)
    sync: SyncedConversation | None = None


class OpenResult(Result):
    conversation_id: str
    session_id: str
    stored_session_id: str
    status: Literal['ready']
    turn_actions: bool = False
    parent_conversation_id: str | None = None
    pending_questions: list[dict[str, JsonValue]] | None = None
    todo_state: dict[str, JsonValue] | None = None


class OperationParams(Params):
    operation_id: str = Field(min_length=1, max_length=128)


class MissingBranch(Params):
    parent_id: str = Field(min_length=1, max_length=128)
    child_id: str = Field(min_length=1, max_length=128)


class OperationLookup(OperationParams):
    close_missing_branch: MissingBranch | None = None


class SteerReceipt(Result):
    item_id: str
    status: Literal['pending', 'accepted', 'missed', 'unknown']


class NestedConversationRequest(Result):
    operation_id: str
    title: str


class OperationResult(Result):
    operation_id: str
    kind: Literal['hatch', 'submit', 'summary.attach']
    conversation_id: str
    status: Literal['complete', 'running', 'unknown', 'failed', 'not_found', 'cancel_requested']
    text: str | None = None
    anchor_id: str | None = None
    purpose: Literal['normal', 'summary'] | None = None
    error: str | None = None
    can_revise: bool | None = None
    can_steer: bool | None = None
    steers: list[SteerReceipt] | None = None
    consumed_summary_ids: list[str] | None = None
    nested_conversation: NestedConversationRequest | None = None


class HatchParams(OperationParams):
    parent_conversation_id: str = Field(min_length=1, max_length=128)
    anchor_id: str = Field(min_length=1, max_length=128)
    child_conversation_id: str = Field(min_length=1, max_length=128)
    title: str = Field(default='', max_length=200)


class RevisionRestore(Params):
    preview_id: str = Field(min_length=1, max_length=128)
    paths: list[str] = Field(min_length=1, max_length=256)


class RevisionParams(OperationParams):
    parent_conversation_id: str = Field(min_length=1, max_length=128)
    child_conversation_id: str = Field(min_length=1, max_length=128)
    source_operation_id: str = Field(min_length=1, max_length=128)
    source_message_id: str = Field(min_length=1, max_length=128)
    mode: Literal['edit', 'regenerate', 'rewind']
    restore: RevisionRestore | None = None
    title: str = Field(default='', max_length=200)


class SteerParams(ConversationParams, OperationParams):
    item_id: str = Field(min_length=1, max_length=128)
    text: str = Field(min_length=1, max_length=65536)


class DesktopContext(Params):
    memory: list[str] = Field(default_factory=list, max_length=200)
    skills: list[str] = Field(default_factory=list, max_length=200)


class ConversationRoute(Params):
    revision: int = Field(default=0, ge=0, le=9007199254740991)
    model: str | None = Field(default=None, min_length=1, max_length=512)
    provider: Literal['openai-codex', 'custom'] | None = None
    base_url: str | None = Field(default=None, max_length=2048)
    api_mode: Literal['anthropic_messages', 'chat_completions'] | None = None
    api_key: str | None = Field(default=None, max_length=131072, repr=False)
    effort: Literal['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] = 'default'


class RouteParams(ConversationParams):
    route: ConversationRoute


class RouteResult(Result):
    conversation_id: str
    accepted: bool


class SubmitParams(ConversationParams, OperationParams):
    desktop_route: ConversationRoute | None = None
    message_id: str | None = Field(default=None, min_length=1, max_length=128)
    desktop_context: DesktopContext | None = None
    summary_ids: list[Annotated[str, Field(min_length=1, max_length=128)]] | None = Field(default=None, max_length=200)
    text: str = Field(min_length=1, max_length=1048576)
    purpose: Literal['normal', 'summary'] = 'normal'


class CancelParams(ConversationParams, OperationParams):
    pass


class SummaryAttachParams(OperationParams):
    parent_conversation_id: str = Field(min_length=1, max_length=128)
    child_conversation_id: str = Field(min_length=1, max_length=128)
    summary_operation_id: str = Field(min_length=1, max_length=128)


class SyncParams(ConversationParams):
    workspace_id: str | None = Field(default=None, max_length=128)
    display_title: str | None = Field(default=None, min_length=1, max_length=1000)
    devices: list[Annotated[str, Field(min_length=1, max_length=128)]] | None = Field(default=None, max_length=31)


class RenameParams(ConversationParams):
    display_title: str = Field(min_length=1, max_length=1000)


method('agrippa.conversation.open', params=OpenParams, result=OpenResult)
method('agrippa.conversation.hatch', params=HatchParams, result=OperationResult)
method('agrippa.conversation.revise', params=RevisionParams, result=OperationResult)
method('agrippa.conversation.steer', params=SteerParams, result=OperationResult)
method('agrippa.conversation.operation', params=OperationLookup, result=OperationResult)
method('agrippa.conversation.submit', params=SubmitParams, result=OperationResult)
method('agrippa.conversation.cancel', params=CancelParams, result=OperationResult)
method('agrippa.conversation.summary.attach', params=SummaryAttachParams, result=OperationResult)
method('agrippa.conversation.sync', params=SyncParams, result=GuardianSessionResult)
method('agrippa.conversation.rename', params=RenameParams, result=GuardianSessionResult)

class TextMessage(Params):
    role: Literal['user', 'assistant']
    content: str = Field(min_length=1, max_length=131072)


class TextTurn(Params):
    messages: list[TextMessage] = Field(min_length=1, max_length=41)


class TextReply(Result):
    text: str = Field(min_length=1, max_length=131072)


method('agrippa.conversation.chat', params=TextTurn, result=TextReply)

method('agrippa.conversation.route', params=RouteParams, result=RouteResult)


class WatchCheck(Params):
    watch: dict[str, str]
    previous: dict[str, JsonValue] | None = None
    route: ConversationRoute | None = None


class WatchResult(Result):
    state: dict[str, JsonValue]


method('agrippa.watch.check', params=WatchCheck, result=WatchResult)


class WatchRepair(Params):
    watch: dict[str, str]
    rule: dict[str, str]
    previous: dict[str, JsonValue]


class WatchPrepare(WatchRepair):
    route: ConversationRoute


class WatchTicket(Result):
    ticket: str


class WatchApply(WatchRepair):
    ticket: str


method('agrippa.watch.prepare', params=WatchPrepare, result=WatchTicket)
method('agrippa.watch.apply', params=WatchApply, result=WatchResult)
