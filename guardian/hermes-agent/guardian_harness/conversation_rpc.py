"""Authenticated native edge for Agrippa's canonical conversation coordinator."""
import os


def install(server, sync_service):
    from .conversations import manager
    from .companion import chat

    def handler(method):
        def invoke(rid, params):
            try:
                if os.environ.get('GUARDIAN_HARNESS') != '1':
                    raise ValueError('private native host required')
                if method == "chat":
                    return server._ok(rid, chat(params))
                coordinator = manager(server)
                function = getattr(coordinator, method)
                result = function(params, sync_service()) if method == 'sync' else function(params)
                return server._ok(rid, result)
            except Exception:
                # Do not publish provider diagnostics, paths, prompts or secrets.
                return server._err(rid, 4702, 'Agrippa conversation is blocked or unavailable. Reconcile its saved operation; do not resend automatically.')
        return server._profile_scoped(invoke)

    handlers = {
        'chat': 'chat', 'open': 'open', 'hatch': 'hatch', 'operation': 'operation',
        'submit': 'submit', 'cancel': 'cancel',
        'summary.attach': 'summary_attach', 'sync': 'sync',
    }
    # These handlers may wait on native requests (lease/key/credential) or this
    # coordinator's lock. Keep the WS reader free to deliver their responses.
    server._LONG_HANDLERS = server._LONG_HANDLERS | frozenset(
        'agrippa.conversation.' + wire for wire in handlers)
    for wire, implementation in handlers.items():
        server.register_method('agrippa.conversation.' + wire, handler(implementation))
