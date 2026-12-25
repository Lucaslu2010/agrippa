"""Composer routing, resolved on the private native bridge and applied by the turn thread."""
from dataclasses import dataclass, field
import logging
from urllib.parse import urlsplit

from tui_gateway.contracts.agrippa import ConversationRoute

from .desktop_preferences import execution_reasoning

_log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Route:
    model: str
    provider: str
    base_url: str
    api_mode: str
    reasoning: dict | None
    api_key: object = field(repr=False)


def _resolve(server, selection):
    model = selection.get('model')
    provider = selection.get('provider')
    effort = selection.get('effort', 'default')
    if not model:
        model, runtime = server._resolve_agent_model_runtime(None, None)
        reasoning = execution_reasoning(server._load_cfg().get('model'))
    elif provider == 'openai-codex':
        from agrippa_cli.runtime_provider import resolve_runtime_provider
        runtime = resolve_runtime_provider(requested=provider, target_model=model)
        if runtime.get('provider') != provider or not runtime.get('api_key'):
            raise ValueError('Codex account unavailable')
        reasoning = execution_reasoning({'provider': provider, 'agrippa_reasoning_effort': effort}) if effort != 'default' else None
    elif provider == 'custom':
        base = selection.get('base_url') or ''
        url = urlsplit(base)
        if (not url.hostname or url.username is not None or url.password is not None or url.query or url.fragment
                or url.scheme != 'https' and (url.scheme != 'http' or url.hostname not in ('localhost', '127.0.0.1', '::1'))):
            raise ValueError('invalid desktop endpoint')
        runtime = {'provider': provider, 'base_url': base, 'api_mode': selection.get('api_mode'),
                   'api_key': selection.get('api_key') or 'no-key-required'}
        reasoning = execution_reasoning({'agrippa_reasoning_effort': effort}) if effort != 'default' else None
    else:
        raise ValueError('invalid desktop route')
    if reasoning is None and effort == 'default':
        reasoning = server._load_reasoning_config(model)
    return Route(model, runtime['provider'], runtime.get('base_url') or '',
                 runtime.get('api_mode') or 'chat_completions', reasoning, runtime.get('api_key') or '')


def queue_selection(server, session, selection):
    selection = ConversationRoute.model_validate(selection, strict=True).model_dump(exclude_none=True)
    revision = selection['revision']
    with session['history_lock']:
        if revision < session.get('_agrippa_route_revision', 0):
            return
    route = _resolve(server, selection)
    with session['history_lock']:
        if revision >= session.get('_agrippa_route_revision', 0):
            session['_agrippa_route_revision'] = revision
            session['_agrippa_pending_route'] = route


def apply_pending(session, agent):
    with session['history_lock']:
        route = session.pop('_agrippa_pending_route', None)
    if route is None:
        return
    identity = ('model', 'provider', 'base_url', 'api_mode', 'api_key')
    if any(getattr(agent, attr, '') != getattr(route, attr) for attr in identity):
        cached_prompt = getattr(agent, '_cached_system_prompt', None)
        try:
            agent.switch_model(new_model=route.model, new_provider=route.provider, api_key=route.api_key,
                               base_url=route.base_url, api_mode=route.api_mode)
        except Exception as exc:
            _log.warning('Desktop model switch failed (%s)', type(exc).__name__)
            raise ValueError('Desktop model switch failed') from None
        finally:
            agent._cached_system_prompt = cached_prompt
        if route.provider == 'custom':
            # The generic custom pool is not an authority for a specific vault endpoint.
            agent._credential_pool = agent._credential_pool_entry_id = None
    agent.reasoning_config = route.reasoning
    if getattr(agent, '_primary_runtime', None) is not None:
        agent._primary_runtime['reasoning_config'] = route.reasoning
