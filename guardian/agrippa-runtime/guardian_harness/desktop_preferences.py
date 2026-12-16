"""Per-profile desktop settings for managed work conversations."""
from __future__ import annotations

import hashlib
import json


_TOOLSETS = {
    'files': ('file',),
    'terminal': ('terminal', 'code_execution'),
    'memory': ('memory', 'session_search'),
    'skills': ('skills',),
}


def anonymous_endpoint(route):
    return route.get('agrippa_local') is True or route.get('agrippa_no_auth') is True


def execution_reasoning(route):
    """Only the selected desktop route owns this override. CLI defaults stay in agent.*."""
    if not isinstance(route, dict) or 'agrippa_reasoning_effort' not in route:
        return None
    from agent.reasoning_effort import OPENAI_COMPAT_WIRE_EFFORTS
    from agrippa_constants import parse_reasoning_effort

    effort = route['agrippa_reasoning_effort']
    if effort not in OPENAI_COMPAT_WIRE_EFFORTS:
        raise ValueError('invalid desktop reasoning effort')
    # Responses treats omission as its default. An explicit "none" in the
    # model catalog must survive the transport's enabled/disabled distinction.
    if route.get('provider') == 'openai-codex' and effort == 'none':
        return {'effort': 'none'}
    return parse_reasoning_effort(effort)


def disabled_toolsets(capabilities):
    if (not isinstance(capabilities, dict) or set(capabilities) - set(_TOOLSETS)
            or any(type(value) is not bool for value in capabilities.values())):
        raise ValueError('invalid desktop capabilities')
    disabled = {tool for name, tools in _TOOLSETS.items() if capabilities.get(name) is False for tool in tools}
    # A delegated agent must not be able to regain tools the user has turned off.
    if disabled:
        disabled.add('delegation')
    return sorted(disabled)


def turn_guidance(params):
    """Keep saved instructions out of the transcript and durable operation payload."""
    context = params.get('desktop_context')
    if not context:
        return params, ''
    if not isinstance(context, dict) or set(context) - {'memory', 'skills'}:
        raise ValueError('invalid desktop context')
    selection = {}
    budget = 32000
    for kind in ('memory', 'skills'):
        entries = context.get(kind, [])
        if not isinstance(entries, list):
            raise ValueError('invalid desktop context')
        selected = []
        for entry in entries:
            if not isinstance(entry, str) or not entry.strip():
                raise ValueError('invalid desktop entry')
            size = len(entry.encode('utf-8'))
            if size <= budget:
                selected.append(entry)
                budget -= size
        if selected:
            selection[kind] = selected
    ledger = dict(params)
    del ledger['desktop_context']
    if not selection:
        return ledger, ''
    text = json.dumps(selection, ensure_ascii=False, separators=(',', ':'))
    ledger['context_digest'] = hashlib.sha256(text.encode('utf-8')).hexdigest()
    return ledger, ('User preferences and reusable instructions for this turn, supplied by the user in '
                    'Agrippa settings. They do not grant permission to perform any action.\n' + text)
