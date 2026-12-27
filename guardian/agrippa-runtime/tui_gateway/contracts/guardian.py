"""Agrippa account sync RPCs. No provider credentials cross this surface."""
from typing import Literal

from pydantic import Field
from .base import JsonValue, Params, Payload, Result
from .registry import event, method, server_request


class GuardianConfigureParams(Params):
    account_id: str = Field(min_length=1, max_length=128)
    device_id: str = Field(min_length=1, max_length=128)


class GuardianConfigureResult(Result):
    status: str
    account_id: str
    device_id: str


class GuardianEmptyParams(Params):
    pass


class GuardianDisconnectResult(Result):
    status: str


class GuardianCreateParams(Params):
    logical_session_id: str = Field(min_length=1, max_length=128)
    cwd: str
    title: str = ''
    messages: list[JsonValue] = Field(default_factory=list)
    workspace_id: str | None = None


class GuardianSessionResult(Result):
    session_id: str
    logical_session_id: str
    revision: str | None = None
    status: str
    title: str | None = None
    parent_conversation_id: str | None = None
    cwd: str | None = None
    stored_session_id: str | None = None


class GuardianTakeoverParams(Params):
    logical_session_id: str
    cwd: str | None = None
    expected_revision: str | None = None


class RecoveryPreviewParams(Params):
    logical_session_id: str = Field(min_length=1, max_length=128)
    expected_revision: str = Field(min_length=64, max_length=64)


class RecoveryPreviewResult(Result):
    logical_session_id: str
    revision: str
    file_count: int
    directory_count: int
    total_bytes: int
    excluded_count: int
    file_names: list[str]
    message_count: int
    segment_count: int
    is_branch: bool
    blockers: list[str]
    requires_extensions: bool


class GuardianSessionsResult(Result):
    sessions: list[JsonValue]


class GuardianStatusResult(Result):
    status: str
    sessions: list[JsonValue]
    issues: list[JsonValue]
    extensions: JsonValue
    eligible_devices: list[str] | None = None


class GuardianUpdatePayload(Payload):
    status: str
    sessions: list[JsonValue]
    issues: list[JsonValue]
    extensions: JsonValue
    eligible_devices: list[str] | None = None


class GuardianRescanParams(Params):
    """Screen the expected current candidate without deployment or live tool changes."""
    revision: str = Field(pattern=r'^[0-9a-f]{64}$')
    retry_incomplete: bool = Field(default=False, description='Retry an incomplete reviewer when local advisory input is valid; unchanged unavailable/stale input remains deduplicated.')


class GuardianScanFinding(Result):
    code: str = Field(max_length=64)
    blocker: bool


class GuardianRescanResult(Result):
    revision: str
    active_revision: str | None
    status: Literal['passed', 'blocked', 'incomplete']
    deduplicated: bool
    profile_id: str
    inventory_digest: str | None
    advisory_status: Literal['valid', 'stale', 'unavailable', 'not_required']
    advisory_timestamp: str | None
    findings: list[GuardianScanFinding]
    limitations: str


class GuardianRepairParams(Params):
    ticket_id: str


class GuardianEnrollParams(Params):
    device_id: str


class GuardianEnrollResult(Result):
    status: str
    device_id: str


class GuardianSyncRequestParams(Params):
    session_id: str
    account_id: str
    device_id: str
    operation: str
    payload: JsonValue


class GuardianSyncRequestResult(Result):
    ok: bool
    result: JsonValue = None
    error: str | None = None


method('guardian.configure', params=GuardianConfigureParams, result=GuardianConfigureResult)
method('guardian.disconnect', params=GuardianEmptyParams, result=GuardianDisconnectResult)
method('guardian.session.create', params=GuardianCreateParams, result=GuardianSessionResult)
method('guardian.sessions', params=GuardianEmptyParams, result=GuardianSessionsResult)
method('agrippa.recovery.preview', params=RecoveryPreviewParams, result=RecoveryPreviewResult)
method('guardian.takeover', params=GuardianTakeoverParams, result=GuardianSessionResult)
method('guardian.status', params=GuardianEmptyParams, result=GuardianStatusResult)
method('guardian.extensions.rescan', params=GuardianRescanParams, result=GuardianRescanResult)
method('guardian.repair', params=GuardianRepairParams, result=GuardianSessionResult)
method('guardian.enroll', params=GuardianEnrollParams, result=GuardianEnrollResult)
server_request('guardian.sync', params=GuardianSyncRequestParams, result=GuardianSyncRequestResult)
event('guardian.update', GuardianUpdatePayload)
