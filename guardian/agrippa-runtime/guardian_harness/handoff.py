"""Continue one unfinished managed turn from a verified, encrypted checkpoint."""
from __future__ import annotations

import json
import re
import time

from agent.tool_result_classification import tool_may_have_side_effect


CONTINUE = '[Agrippa resumed this unfinished task on another device. Continue from the saved work.]'

GUIDANCE = (
    "The previous device disconnected during this task. The user may be away. Continue the original "
    "request and all later corrections without waiting for confirmation of the handoff. Use this "
    "device's working directory and available tools. Old paths, processes, extensions and test devices may "
    "be absent. Use local equivalents where practical. Do not copy credentials or install untrusted plugins. "
    "Check the restored files, earlier tool results and external state before retrying anything. "
    "A preview of a long log may be all that survived. Use it and regenerate safe local diagnostics if needed. "
    "An interrupted command may have succeeded. Never repeat an irreversible or external action "
    "whose outcome is uncertain. Work on other parts while you verify it. "
    "Keep coding, testing and fixing failures. When project dependencies are missing, inspect the "
    "project manifests and lockfiles, create an isolated local environment as needed, install the "
    "required dependencies there and retry the relevant checks. Respect existing permissions, "
    "approval requirements and the user's constraints. The handoff grants no new permissions. "
    "If hardware or credentials are missing, finish every independent step and run the tests "
    "you can, including appropriate local or simulated checks. Distinguish those from real device tests. "
    "Finish only when the task is complete, the user stops it, or no authorized work remains possible. "
    "Report verified results, any unresolved effects, and exactly what is still needed."
)


def portable_tool_previews(state):
    """Keep a tool's saved preview without directing the new agent to a foreign path."""
    if not state.get('blockers'):
        return state
    from .session_adapter import _blockers, _validate
    from tools.tool_result_storage import PERSISTED_OUTPUT_CLOSING_TAG, PERSISTED_OUTPUT_TAG, extract_persisted_path

    _validate(state)

    def preview(value):
        if (not isinstance(value, str) or not value.startswith(PERSISTED_OUTPUT_TAG + '\n')
                or not value.endswith(PERSISTED_OUTPUT_CLOSING_TAG) or not extract_persisted_path(value)):
            return value
        header = re.search(r'\n\nPreview \(first [0-9]+ chars\):\n', value)
        if not header:
            return value
        return ('[Tool output preview only. The full log stayed on the previous device.]\n'
                + value[header.end():-len(PERSISTED_OUTPUT_CLOSING_TAG)].rstrip('\n'))

    segments = []
    for segment in state['segments']:
        messages = [dict(message, content=preview(message['content']), api_content=preview(message['api_content']))
                    if message['role'] == 'tool' else message for message in segment['messages']]
        segments.append(dict(segment, messages=messages))
    return dict(state, segments=segments, blockers=_blockers(segments))


def active_turn(state, operation_id):
    """A saved final answer wins even if the original host died before its receipt."""
    if not operation_id:
        return None
    segments = state['segments']
    tail = next((m for m in reversed(segments[-1]['messages']) if m['active']), None)
    if not tail or (tail['role'] == 'assistant' and not tail['tool_calls']):
        return None
    for i in reversed(range(len(segments))):
        messages = segments[i]['messages']
        for j in reversed(range(len(messages))):
            if messages[j]['role'] == 'user' and messages[j]['display_kind'] != 'hidden':
                return {'version': 1, 'operation_id': operation_id, 'user': [i, j]}
    return None


def resumed_operations(body):
    """Carry the original operation through successive losses of the same turn."""
    prior = body.get('resumed_from', [])
    if not isinstance(prior, list) or any(not isinstance(oid, str) or not 0 < len(oid) <= 128 for oid in prior):
        raise ValueError('invalid handoff lineage')
    return [*prior[-31:], body['turn']['operation_id']]


def completed_reply(state, body, operation):
    """Only display the signed final answer matching this device's interrupted turn."""
    if (not operation or body.get('turn') or not isinstance(body.get('resumed_from'), list)
            or operation not in body['resumed_from'] or state['pending_tool_calls']):
        return None
    last = next((m for m in reversed(state['segments'][-1]['messages']) if m['active']), None)
    if (not last or last['role'] != 'assistant' or last['tool_calls'] or last['display_kind'] == 'hidden'
            or not isinstance(last['content'], str) or not last['content'].strip()):
        return None
    return {'text': last['content'], 'timestamp': last['timestamp']}


def prepare_continuation(state, turn):
    """Close only an interrupted final tool batch, keeping every confirmed result."""
    operation = turn.get('operation_id') if isinstance(turn, dict) else None
    if not isinstance(operation, str) or not 0 < len(operation) <= 128 or active_turn(state, operation) != turn:
        raise ValueError('active request is missing or stale')
    tip = state['segments'][-1]
    active = [m for m in tip['messages'] if m['active']]
    additions = []
    if state['pending_tool_calls']:
        index = len(active) - 1
        while index >= 0 and active[index]['role'] == 'tool':
            index -= 1
        if index < 0 or active[index]['role'] != 'assistant' or not active[index]['tool_calls']:
            raise ValueError('unfinished tool request is not at the end of the turn')
        calls = json.loads(active[index]['tool_calls'])
        missing = {call['id']: call for call in calls}
        if len(missing) != len(calls):
            raise ValueError('ambiguous tool request')
        for result in active[index + 1:]:
            if missing.pop(result['tool_call_id'], None) is None:
                raise ValueError('unmatched tool result')
        if list(missing.values()) != state['pending_tool_calls']:
            raise ValueError('unresolved tool request outside the final batch')
        for ident, call in missing.items():
            name = (call.get('function') or {}).get('name')
            if not isinstance(name, str) or not name:
                raise ValueError('missing tool name')
            effect = tool_may_have_side_effect(name)
            additions.append(dict(role='tool', tool_name=name, tool_call_id=ident,
                                   effect_disposition='unknown' if effect else 'none',
                                   content=('[Device disconnected. Effect UNKNOWN. Inspect state before retrying.]'
                                            if effect else '[Device disconnected before returning this read result.]')))
    elif active[-1]['role'] == 'user':
        additions.append(dict(role='assistant', display_kind='hidden',
                              content='[Agrippa lost contact with the previous device before it answered.]'))
    if not additions:
        return state
    from .session_adapter import _MESSAGE_FIELDS
    messages = list(tip['messages'])
    for addition in additions:
        messages.append(dict(dict.fromkeys(_MESSAGE_FIELDS), active=1, compacted=0, observed=0,
                             _compressed_summary=0, timestamp=time.time(), **addition))
    session = dict(tip['session'], message_count=tip['session']['message_count'] + len(additions))
    return dict(state, pending_tool_calls=[], segments=[
        *state['segments'][:-1], {'session': session, 'messages': messages}])
