"""Text-only turns from a paired Agrippa client.

This path constructs a provider request. It never constructs an agent or a
tool dispatcher, resolves a slash command, or imports a workspace transcript.
"""
from __future__ import annotations

from .persona import DEFAULT_IDENTITY

_INSTRUCTIONS = DEFAULT_IDENTITY + (
    " This is a text-only Agrippa conversation. Answer using the supplied conversation. "
    "You have no access to devices, files or tools. Never claim you ran an action."
)


def _route(route, messages):
    from agent.auxiliary_client import resolve_provider_client
    from agent.secret_scope import get_secret

    provider = route.get('provider', '')
    model = route.get('default') or route.get('model')
    if not model or provider not in ('custom', 'openai-codex') and not provider.startswith('custom:'):
        raise ValueError("No configured chat route")
    kwargs = {}
    if provider == 'custom':
        key = route.get('key_env', '')
        if not key.startswith('GUARDIAN_HARNESS_') or not route.get('base_url'):
            raise ValueError("Missing device configuration")
        credential = get_secret(key)
        if not credential and route.get('agrippa_local') is True:
            # OpenAI-compatible local servers require a nonempty SDK key.
            # The explicit placeholder avoids consulting ambient credentials.
            credential = 'local-no-auth'
        if not credential:
            raise ValueError("Sign in to the configured provider")
        kwargs = dict(explicit_base_url=route['base_url'], explicit_api_key=credential)
        if route.get('api_mode') == 'anthropic_messages':
            kwargs['api_mode'] = 'anthropic_messages'
    client, resolved = resolve_provider_client(provider, model=model, **kwargs)
    if not client or not resolved:
        raise ValueError("Unavailable configured provider")
    try:
        response = client.chat.completions.create(model=resolved, messages=messages, timeout=45)
        reply = response.choices[0].message
        text = reply.content
        if (getattr(reply, 'tool_calls', None) or not isinstance(text, str)
                or not text.strip() or len(text.encode()) > 128 * 1024):
            raise ValueError("Expected a text response")
        return {'text': text}
    finally:
        close = getattr(client, 'close', None)
        if callable(close):
            close()


def chat(params):
    from hermes_cli.config import load_config_readonly

    history = params['messages']
    if not 1 <= len(history) <= 41 or len(history) % 2 != 1:
        raise ValueError('Expected complete pairs followed by one user message')
    size = 0
    for index, message in enumerate(history):
        if (set(message) != {'role', 'content'}
                or message['role'] != ('assistant' if index % 2 else 'user')
                or not isinstance(message['content'], str) or not message['content'].strip()):
            raise ValueError('Invalid text turn')
        size += len(message['content'].encode())
    if size > 128 * 1024:
        raise ValueError('Conversation too large')
    messages = [{'role': 'system', 'content': _INSTRUCTIONS}, *history]
    config = load_config_readonly()
    # Only use the user's selected routes, in their order. Never fall through
    # to ambient API keys or an automatically discovered provider.
    routes = [config['model'], *(config.get('fallback_providers') or [])]
    for route in routes:
        try:
            return _route(route, messages)
        except Exception as error:
            # Don't send a policy refusal or a malformed response to another
            # provider. Only availability and admission failures may fall back.
            status = getattr(error, 'status_code', None)
            if type(error).__name__ not in ('APIConnectionError', 'APITimeoutError') and status not in (408, 429, 500, 502, 503, 504):
                raise
    raise RuntimeError('No available chat route')
