"""Guardian's account-aware gateway edge; runtime/approval loops remain Agrippa-owned."""
from __future__ import annotations

import atexit
import os
from pathlib import Path
import threading

from guardian_harness.blocks import canonical, private_dir
from guardian_harness.lifecycle import RecoveryBlocked, SyncService

_SERVICES = {}
_GENERATIONS = {}
_LOCK = threading.RLock()


def install(server):
    from agrippa_constants import get_agrippa_home
    from tui_gateway.guardian_transport import request, update
    from tui_gateway.transport import current_transport

    def context_key():
        transport = current_transport()
        if transport is None:
            raise ValueError('Agrippa sync requires its authenticated client transport')
        return (str(get_agrippa_home()), id(transport))

    def current():
        with _LOCK:
            service = _SERVICES.get(context_key())
        if service is None or service.closed:
            raise ValueError('Sign in and configure Agrippa account synchronization first')
        return service

    def local_rpc(method, params):
        if method == 'guardian.runtime.validate':
            from guardian_harness.session_adapter import validate_runtime
            provider, model, base_url, _ = server._current_model_runtime(None, '')
            validate_runtime(params['state'], provider, model, base_url)
            return {}
        frame = server.handle_request({'jsonrpc': '2.0', 'id': -901, 'method': method, 'params': params})
        if not isinstance(frame, dict) or 'error' in frame:
            raise ValueError('Agrippa could not create or resume the local runtime')
        return frame['result']

    def backend(operation, payload, account, device):
        if len(canonical(payload)) > 48 * 1024:
            raise ValueError('sync request exceeds bounded control frame')
        result = request(operation, payload, account, device)
        if not result or not result.get('ok') or not isinstance(result.get('result'), dict):
            raise ValueError('Agrippa synchronization unavailable; no operation was assumed successful')
        return result['result']

    def configure(params):
        if os.environ.get('GUARDIAN_HARNESS') != '1':
            raise ValueError('Agrippa account sync is available only in the bundled Agrippa harness')
        key = context_key()
        with _LOCK:
            generation = _GENERATIONS.get(key, 0) + 1
            _GENERATIONS[key] = generation
            previous = _SERVICES.pop(key, None)
        if previous:
            previous.close()
        home = Path(get_agrippa_home())
        def scoped_backend(operation, payload):
            with _LOCK:
                if _GENERATIONS.get(key) != generation:
                    raise ValueError('account configuration superseded')
            return backend(operation, payload, params['account_id'], params['device_id'])
        service = SyncService(home, params['account_id'], params['device_id'], scoped_backend, local_rpc,
                              update)
        with _LOCK:
            if _GENERATIONS.get(key) != generation:
                service.close()
                raise ValueError('account configuration superseded')
            _SERVICES[key] = service
        # Only Guardian-managed nonsecret extension directories are eligible;
        # arbitrary host MCP path references are not silently followed.
        roots = {name: home / name for name in ('skills', 'plugins', 'mcp')}
        for root in roots.values():
            root.mkdir(mode=0o700, exist_ok=True)
            if root.is_symlink() or not root.is_dir():
                raise ValueError('extension root must be a real managed directory')
        route = None
        try:
            provider, model, base_url, api_key = server._current_model_runtime(None, '')
            if isinstance(api_key, str):
                route = {'provider': provider, 'model': model, 'base_url': base_url, 'api_key': api_key}
        except Exception:
            # No configured model is a visible incomplete scan, not permission to fallback.
            route = None
        from functools import partial
        from guardian_harness.extension_advisory import local_advisory
        from guardian_harness.conversations import manager
        from guardian_harness.standby import Standby
        service.configure_extensions(roots, route=route, advisory=partial(local_advisory, home))
        service.standby = Standby(service, lambda: manager(server))
        service.start()
        return {'status': 'connected',
                'account_id': service.account, 'device_id': service.device}

    def disconnect(params):
        key = context_key()
        with _LOCK:
            _GENERATIONS[key] = _GENERATIONS.get(key, 0) + 1
            service = _SERVICES.pop(key, None)
        if service:
            service.close()
        return {'status': 'disconnected'}

    def create(params):
        service = current()
        return service.create(params['logical_session_id'], params['cwd'], params.get('title', ''),
                              params.get('messages', []), params.get('workspace_id'))

    def sessions(params):
        return {'sessions': current().standby.rows(refresh=True)}

    def preview(params):
        return current().recovery_preview(params['logical_session_id'], params['expected_revision'])

    def takeover(params):
        service = current()
        from guardian_harness.conversations import manager
        from guardian_harness.standby import recovery_directory
        logical = params['logical_session_id']
        coordinator = manager(server)
        cwd = params.get('cwd')
        if not cwd:
            if not service.backend('session.get', {'session_id': logical}).get('members'):
                raise RecoveryBlocked('destination')
            coordinator.check_recovery(logical, service)
            cwd = recovery_directory(logical)
        result = service.takeover(logical, cwd, params.get('expected_revision'))
        parent = coordinator.adopt_recovered(logical, service)
        if service.records[logical].get('members'):
            result.update(cwd=cwd, stored_session_id=service.records[logical]['stored_session_id'])
        if parent:
            result['parent_conversation_id'] = parent
        return result

    def status(params):
        service = current()
        result = service.status()
        result['sessions'] = sessions({})['sessions']
        return result

    def enroll(params):
        service = current()
        return service.replica.authorize_device(params['device_id'])

    def rescan(params):
        service = current()
        with service.lock:
            service._ensure_open()
            if service.extension_sync is None:
                raise ValueError('managed extensions are unavailable')
            retry = params.get('retry_incomplete', False)
            if type(retry) is not bool:
                raise ValueError('retry_incomplete must be a boolean')
            return service.extension_sync.rescan(params['revision'], retry_incomplete=retry)

    def repair(params):
        service = current()
        # SQLite's ticket transaction cannot serialize the mapping read or the
        # non-idempotent session.create RPC. Cover all three with the service lock,
        # and exclude the extension ticker through validation/creation/resume.
        with service.lock:
            service._ensure_open()
            if service.extension_sync is None:
                raise ValueError('managed extensions are unavailable')
            with service.extension_sync.lock:
                return repair_locked(service, params)

    def repair_locked(service, params):
        from guardian_harness.repair_tickets import RepairTicketStore
        if service.extension_registry is None:
            raise ValueError('no managed extension issue is available')
        tickets = RepairTicketStore(service.root / 'tickets.sqlite3')
        # This durable deterministic mapping is separate from parent side-task
        # creation; the only seed is the redacted immutable issue ticket.
        mapping_path = service.root / 'repairs.json'
        from guardian_harness.blocks import atomic_private, read_private
        import json
        mapping = json.loads(read_private(mapping_path)) if mapping_path.exists() else {}
        ticket = params['ticket_id']
        metadata = next((row for row in tickets.list(service.account, service.device)
                         if row['ticket_id'] == ticket), None)
        if metadata is None:
            raise ValueError('repair ticket is not available for this account/device')
        # Existing mappings are not authority: the head and finding may have been
        # superseded since the first click, even within the same code revision.
        workspace = service.extension_sync.repair_workspace(metadata)
        existing = mapping.get(ticket)
        if existing:
            if existing.get('status') == 'creating':
                raise ValueError('interrupted repair creation requires local recovery')
            resumed = local_rpc('session.resume', {'session_id': existing['stored_session_id'],
                                                   'source': 'guardian_repair', 'eager_build': True})
            return {'session_id': resumed['session_id'], 'logical_session_id': existing['logical_session_id'],
                    'title': 'Repair extension dependencies', 'status': 'ready', 'revision': None}
        created = {}
        def open_session(seed):
            runtime = local_rpc('session.create', {'source': 'guardian_repair', 'cwd': seed['cwd'],
                                'title': 'Repair extension dependencies',
                                'messages': [{'role': 'user', 'content': seed['prompt']}]})
            created.update(runtime)
            created['logical_session_id'] = seed['session_id']
        # A crash between session.create and mapping persistence must not silently
        # create a second session on the next click. An ambiguous attempt stays fenced.
        mapping[ticket] = {'status': 'creating'}
        atomic_private(mapping_path, canonical(mapping))
        tickets.resolve(ticket, account_id=service.account,
                        component_roots={'extensions': workspace}, open_session=open_session)
        mapping[ticket] = {'stored_session_id': created['stored_session_id'],
                           'logical_session_id': created['logical_session_id']}
        atomic_private(mapping_path, canonical(mapping))
        return {'session_id': created['session_id'], 'logical_session_id': created['logical_session_id'],
                'title': 'Repair extension dependencies', 'status': 'ready', 'revision': None}

    from .watch import check as check_watch
    from . import watch_repair
    handlers = {'agrippa.watch.check': check_watch, 'guardian.configure': configure, 'guardian.disconnect': disconnect,
                'agrippa.watch.prepare': watch_repair.prepare, 'agrippa.watch.apply': watch_repair.apply,
                'guardian.session.create': create, 'guardian.sessions': sessions,
                'agrippa.recovery.preview': preview, 'guardian.takeover': takeover, 'guardian.status': status,
                'guardian.repair': repair, 'guardian.enroll': enroll,
                'guardian.extensions.rescan': rescan}
    def wrapper(handler):
        def invoke(rid, params):
            try:
                return server._ok(rid, handler(params))
            except RecoveryBlocked as exc:
                return server._err(rid, 4703, 'Agrippa recovery could not finish.', {'recovery_reason': exc.reason})
            except Exception:
                # Never return raw provider, helper, or file errors to the UI.
                return server._err(rid, 4701, 'Agrippa sync is unavailable. Check the account and device status.')
        return invoke
    # Every sync handler may need to await the native transport. Register the
    # same set as blocking work so incoming bridge replies can always drain.
    server._LONG_HANDLERS = server._LONG_HANDLERS | frozenset(handlers)
    for name, handler in handlers.items():
        server.register_method(name, server._profile_scoped(wrapper(handler)))
    from guardian_harness.conversation_rpc import install as install_conversations
    install_conversations(server, current)


def shutdown():
    with _LOCK:
        services = list(_SERVICES.values())
        _SERVICES.clear()
    for service in services:
        service.close()


atexit.register(shutdown)
