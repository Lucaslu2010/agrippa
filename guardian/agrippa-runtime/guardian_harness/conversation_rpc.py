"""Authenticated native edge for Agrippa's canonical conversation coordinator."""
import logging
import os


def install(server, sync_service):
    from .conversations import manager
    from .companion import chat
    from .project_rpc import install as install_workspace

    install_workspace(server)

    def handler(method):
        def invoke(rid, params):
            try:
                if os.environ.get('GUARDIAN_HARNESS') != '1':
                    raise ValueError('private native host required')
                if method == "chat":
                    return server._ok(rid, chat(params))
                coordinator = manager(server)
                function = getattr(coordinator, method)
                needs_sync = method in ('sync', 'rename') or (method == 'open' and params.get('sync'))
                result = function(params, sync_service()) if needs_sync else function(params)
                # A name edited offline rejoins its existing encrypted session
                # on the next ordinary open, without creating or claiming one.
                if method == 'open' and params.get('require_existing') and params.get('display_title'):
                    try:
                        coordinator.rename(params, sync_service())
                    except (KeyError, ValueError, OSError):
                        # A display issue must not turn a successful binding into
                        # a failed admission. The next open will retry locally.
                        logging.getLogger(__name__).warning('Could not stage conversation name for synchronization')
                return server._ok(rid, result)
            except Exception:
                # Do not publish provider diagnostics, paths, prompts or secrets.
                return server._err(rid, 4702, 'Agrippa conversation is blocked or unavailable. Reconcile its saved operation; do not resend automatically.')
        return server._profile_scoped(invoke)

    handlers = {
        'chat': 'chat', 'open': 'open', 'hatch': 'hatch', 'operation': 'operation',
        'submit': 'submit', 'route': 'route', 'cancel': 'cancel', 'revise': 'revise', 'steer': 'steer',
        'summary.attach': 'summary_attach', 'sync': 'sync', 'rename': 'rename',
    }
    # These handlers may wait on native requests (lease/key/credential) or this
    # coordinator's lock. Keep the WS reader free to deliver their responses.
    server._LONG_HANDLERS = server._LONG_HANDLERS | frozenset(
        'agrippa.conversation.' + wire for wire in handlers)
    for wire, implementation in handlers.items():
        server.register_method('agrippa.conversation.' + wire, handler(implementation))
