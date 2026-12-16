"""Account revision reconciliation, distinct from local content and activation state."""
from __future__ import annotations

import json
from pathlib import Path, PurePosixPath
import threading

from .blocks import atomic_private, canonical, identifier, private_dir, read_private
from .extensions import ExtensionError, ExtensionRegistry


def _recapture_unchanged_files(registry, baseline, store):
    current = registry.capture(store=store)

    def inventory(descriptor):
        return [(row['path'], row['size'], row['sha256'], row['mode']) for row in descriptor['files']]

    if inventory(current) != inventory(baseline):
        raise ExtensionError('managed roots changed during archive key rotation')
    return current


class ExtensionSync:
    def __init__(self, service, roots, route=None, advisory=None):
        self.service, self.roots = service, roots
        from functools import partial
        from .extension_advisory import local_advisory
        self.route = route
        self.advisory = advisory if advisory is not None else partial(local_advisory, service.home)
        self.lock = threading.RLock()
        self.path = service.root / 'extension-sync.json'
        self.state = json.loads(read_private(self.path)) if self.path.exists() else {}
        self.registry = None
        from .mcp_projection import MCPProjection
        self.projection = MCPProjection(service.home, private_dir(service.root / 'mcp-projection'))
        if self.state.get('pending_application'):
            self._application_status('incomplete')

    def _save(self):
        if self.registry is not None:
            self.state['key_id'] = self.registry.store.key_id
        atomic_private(self.path, canonical(self.state))

    def _registry(self):
        if self.registry is None:
            replica = self.service.replica
            key_id = self.state.get('key_id')
            if not key_id and 'local_revision' in self.state:
                key_id = max(filter(replica.vault.is_legacy, replica.vault.key_ids()), default=None)
            self.registry = ExtensionRegistry(self.roots, replica.store(key_id),
                                             self.service.root / 'extensions',
                                             self.service.device, self.service.account,
                                             baseline_roots={'skills': Path(__file__).resolve().parent.parent / 'skills'})
            self.service.extension_registry = self.registry
            installed = self.registry.active_revision()
            if self.state.get('pending_application'):
                self._application_status('incomplete')
            elif installed and installed == self.state.get('applied_revision'):
                self.service.extension_status = {'status': 'active', 'revision': installed}
        return self.registry

    def _applied_revision(self):
        # A roots marker alone does not mean Agrippa config was applied. While a
        # deployment is pending, even the previous revision may be a mixed tree.
        if self.state.get('pending_application'):
            return None
        applied = self.state.get('applied_revision')
        return applied if applied == self._registry().active_revision() else None

    def _application_status(self, status):
        self.service.extension_status = {'status': status, 'revision': None,
                                        'pending_revision': self.state['pending_application']['revision']}

    def _finish_application(self):
        pending = self.state['pending_application']
        revision = pending['revision']
        registry = self._registry()
        self._application_status('incomplete')
        try:
            # A rescan can revoke approval after roots were installed. The raw
            # roots marker must not bypass the same scan gate on MCP retries.
            scan = registry.state(revision)
            report_status = (scan.get('report') or {}).get('status')
            if scan.get('status') not in {'passed', 'active'} or report_status != 'passed':
                self._application_status(report_status if report_status in {'blocked', 'incomplete'} else 'incomplete')
                return False
            # Re-persist before touching roots, including an in-process retry of
            # a failed intent write. Never export local config over this intent.
            self._save()
            if registry.active_revision() != revision:
                registry.activate(revision, expected_local_revision=pending['expected_local_revision'])
            if registry.capture()['revision'] != revision:
                raise ExtensionError('managed roots changed during pending application')
            self.projection.apply()
            previous = self.state
            self.state = {**previous, 'local_revision': revision, 'applied_revision': revision}
            del self.state['pending_application']
            try:
                self._save()
            except Exception:
                # Config may already be written. Keep the durable intent in
                # memory too; retrying apply is idempotent in that case.
                self.state = previous
                raise
        except ExtensionError:
            self._application_status('conflict')
            raise
        except Exception:
            self._application_status('incomplete')
            raise
        self.service.extension_status = {'status': 'active', 'revision': revision}
        return True

    def _publish(self, registry, descriptor, expected):
        service = self.service
        store = registry.store
        if store.read_only:
            store = service.replica.store()
            descriptor = _recapture_unchanged_files(registry, descriptor, store)
        body = {'version': 1, 'account_id': service.account, 'scope': 'account-extensions',
                'extension': descriptor, 'content_blocks': descriptor['blocks']}
        encoded = service.replica.encode(body, 'account-extensions', store.key_id)
        return service.backend('extension.publish', {'expected_revision': expected, **encoded})

    def _descriptor(self, revision):
        registry = self._registry()
        registry._state_path(revision)
        root = registry.dir / 'revisions' / revision
        descriptor = json.loads((root / '.descriptor.json').read_bytes())
        if descriptor.get('revision') != revision:
            raise ValueError('candidate revision mismatch')
        registry._verify(root, descriptor)
        return root, descriptor

    def _scan_candidate(self, revision, *, retry_incomplete=False):
        from .dependency_agent import DependencyAgentRunner
        from .extension_advisory import LIMITATIONS, profile_environment, profile_id
        from .extension_scan import inspect_extension, scan_extension
        from .extensions import _hash, _json
        registry = self._registry()
        root, descriptor = self._descriptor(revision)
        if all(PurePosixPath(f['path']).parts[0] == 'skills' for f in descriptor['files']):
            report = {'status': 'passed', 'revision': revision, 'findings': [],
                      'inventory_digest': None, 'advisory_status': 'not_required',
                      'advisory_timestamp': None, 'limitations': LIMITATIONS}
            key = _hash(_json({'policy': 2, 'revision': revision, 'skills_only': True}))
            scanner = lambda *_: report
        else:
            try:
                environment = profile_environment(self.service.home)
                prepared = inspect_extension(root, descriptor, environment=environment)
                advisory, advisory_status, advisory_digest = self.advisory(revision, prepared['inventory_digest'])
            except (OSError, ValueError, TypeError):
                prepared, advisory = None, None
                advisory_status, advisory_digest = 'unavailable', 'unavailable'
            route = self.route or {}
            key = _hash(_json({'policy': 2, 'revision': revision,
                              'inventory': prepared['inventory_digest'] if prepared else None,
                              'advisory': advisory_digest,
                              'route': {k: route.get(k) for k in ('provider', 'model', 'base_url', 'api_mode')},
                              'credential_available': bool(route.get('api_key'))}))
            def scanner(path, desc):
                if prepared is None:
                    return {'status': 'incomplete', 'revision': revision,
                            'findings': [{'code': 'advisory_unavailable', 'blocker': False}],
                            'advisory_status': advisory_status, 'advisory_timestamp': None,
                            'inventory_digest': None, 'limitations': LIMITATIONS}
                report = scan_extension(path, desc, DependencyAgentRunner(self.route),
                                        advisory=advisory, prepared=prepared)
                report['advisory_status'] = advisory_status
                return report
        before = registry.state(revision)
        # A retry button is not permission to repeatedly call the reviewer while
        # the exact same local advisory is unavailable/stale. Only transient
        # reviewer incompleteness with otherwise valid inputs needs an override.
        prior_report = before.get('report') or {}
        retry_incomplete = bool(retry_incomplete and prior_report.get('advisory_status') == 'valid'
                                and any(f.get('code') == 'agent_incomplete' for f in prior_report.get('findings', [])))
        result = registry.scan(revision, scanner, scan_key=key, retry_incomplete=retry_incomplete)
        deduplicated = (before.get('scan_key') == key and before.get('status') in {'active', 'passed', 'blocked', 'incomplete'}
                        and not (retry_incomplete and before.get('status') == 'incomplete'))
        result = {**result, 'deduplicated': deduplicated, 'profile_id': profile_id(self.service.home)}
        self._issues(descriptor, result)
        return result

    def rescan(self, revision, *, retry_incomplete=False):
        """Read-only screening of the current candidate, never deployment/tool refresh."""
        with self.lock:
            service = self.service
            service._ensure_open()
            head = service.backend('extension.get', {})
            if self.state.get('candidate') != revision or not head.get('revision') or self.state.get('head') != head['revision']:
                raise ValueError('scan candidate has been superseded')
            result = self._scan_candidate(revision, retry_incomplete=retry_incomplete)
            report = result['report']
            active = self._applied_revision()
            status = 'active' if active == revision and report['status'] == 'passed' else report['status']
            if self.state.get('pending_application'):
                status = 'incomplete' if report['status'] == 'passed' else report['status']
            service.extension_status = {'revision': active, 'pending_revision': revision, 'status': status}
            service.notify(service.status())
            return {'revision': revision, 'active_revision': active, 'status': report['status'],
                    'deduplicated': result['deduplicated'], 'profile_id': result['profile_id'],
                    'inventory_digest': report.get('inventory_digest'),
                    'advisory_status': report.get('advisory_status', 'unavailable'),
                    'advisory_timestamp': report.get('advisory_timestamp'),
                    'findings': report['findings'], 'limitations': report.get('limitations', '')}

    def _issues(self, descriptor, result):
        from .repair_tickets import RepairTicketStore
        service = self.service
        tickets = RepairTicketStore(service.root / 'tickets.sqlite3')
        report = result.get('report', result)
        for issue in report.get('findings', []):
            tickets.create(account_id=service.account, device_id=service.device,
                           revision=descriptor['revision'], component='extensions', finding=issue['code'])

    def tick(self):
        with self.lock:
            service = self.service
            service._ensure_open()
            if not service.replica.vault.key_ids():
                service.extension_status = {'status': 'enrollment_required', 'revision': None}
                return
            registry = self._registry()
            if self.state.get('pending_application') and not self._finish_application():
                service.notify(service.status())
                return
            self.projection.export()
            local = registry.capture()
            first = 'local_revision' not in self.state
            if first:
                self.state['local_revision'] = local['revision']
                self._save()
            head = service.backend('extension.get', {})
            if self._repair_changes(head, local):
                return
            dirty = local['revision'] != self.state['local_revision']
            new_head = head.get('revision') and head['revision'] != self.state.get('head')
            # Even an unchanged candidate must observe new local dependency/env/advisory
            # evidence. Active roots are not unloaded or re-imported by this screening.
            reevaluate = (head.get('revision') and not dirty and self.state.get('candidate')
                          and head['revision'] == self.state.get('head'))
            if new_head or reevaluate:
                if new_head:
                    body, store = service.replica.decode(head, 'account-extensions')
                    descriptor = body['extension']
                    registry.stage(descriptor, store=store)
                    if store.key_id != registry.store.key_id:
                        local = _recapture_unchanged_files(registry, local, store)
                else:
                    _, descriptor = self._descriptor(self.state['candidate'])
                # A first connection with nonempty local roots is not consent to
                # discard those roots. Concurrent writers require reconciliation.
                if local['revision'] != descriptor['revision'] and (dirty or (first and local['files'])):
                    service.extension_status = {'status': 'conflict',
                                                'revision': self._applied_revision(),
                                                'pending_revision': descriptor['revision']}
                    service.notify(service.status())
                    return
                if new_head and store.key_id != registry.store.key_id:
                    registry.store = store
                    self.state['local_revision'] = local['revision']
                result = self._scan_candidate(descriptor['revision'])
                service.extension_status = {'revision': self._applied_revision(),
                                            'pending_revision': descriptor['revision'],
                                            'status': result['status']}
                self.state['head'] = head['revision']
                self.state['candidate'] = descriptor['revision']
                if result['status'] in {'passed', 'active'}:
                    if self._applied_revision() != descriptor['revision'] or local['revision'] != descriptor['revision']:
                        self.state['pending_application'] = {'revision': descriptor['revision'],
                                                            'expected_local_revision': local['revision']}
                        self._finish_application()
                    else:
                        self._save()
                        service.extension_status = {'revision': descriptor['revision'], 'status': 'active'}
                else:
                    self._save()
                service.notify(service.status())
                return
            if not dirty and (head.get('revision') or not local['files']):
                return
            if service.extension_status.get('pending_revision'):
                service.extension_status['status'] = 'conflict'
                service.notify(service.status())
                return
            self._publish(registry, local, head.get('revision'))
            # Remember the local baseline, NEVER a merely received candidate.
            # The next tick scans the writer's own revision just like any receiver.
            self.state['local_revision'] = local['revision']
            self._save()

    def repair_workspace(self, ticket):
        """An editable candidate copy, not the live roots or immutable registry."""
        with self.lock:
            registry = self._registry()
            ticket_id, revision = identifier(ticket['ticket_id']), identifier(ticket['revision'])
            if ticket['device_id'] != self.service.device or ticket['component'] != 'extensions':
                raise ValueError('repair ticket is not local to this component')
            head = self.service.backend('extension.get', {})
            if self.state.get('candidate') != revision or self.state.get('head') != head.get('revision'):
                raise ValueError('repair candidate has been superseded')
            report = registry.state(revision).get('report') or {}
            if report.get('status') not in {'blocked', 'incomplete'} or not any(
                    f['code'].replace('_', ' ') == ticket.get('summary') for f in report.get('findings', [])):
                raise ValueError('repair finding is no longer current')
            base = private_dir(private_dir(self.service.root / 'repair-workspaces') / ticket_id)
            roots = {name: base / name for name in self.roots}
            repairs = self.state.setdefault('repairs', {})
            if ticket_id not in repairs:
                candidate = registry.dir / 'revisions' / revision
                descriptor = json.loads((candidate / '.descriptor.json').read_bytes())
                registry._verify(candidate, descriptor)
                for root in roots.values():
                    private_dir(root)
                for f in descriptor['files']:
                    rel = PurePosixPath(f['path'])
                    target = base.joinpath(*rel.parts)
                    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                    with target.open('xb') as output:
                        output.write(candidate.joinpath(*rel.parts).read_bytes())
                    target.chmod(f['mode'])
                repair = ExtensionRegistry(roots, registry.store,
                                            self.service.root / ('repair-state-' + ticket_id),
                                            self.service.device, self.service.account)
                repairs[ticket_id] = {'baseline': repair.capture()['revision'], 'head': head['revision'],
                                      'key_id': registry.store.key_id}
                self._save()
            return base

    def _repair_changes(self, head, local):
        registry = self.registry
        for ticket_id, state in self.state.get('repairs', {}).items():
            base = self.service.root / 'repair-workspaces' / identifier(ticket_id)
            roots = {name: base / name for name in self.roots}
            store = self.service.replica.store(state.setdefault('key_id', registry.store.key_id))
            repair = ExtensionRegistry(roots, store,
                                        self.service.root / ('repair-state-' + ticket_id),
                                        self.service.device, self.service.account)
            descriptor = repair.capture()
            if descriptor['revision'] == state['baseline']:
                continue
            if head.get('revision') != state['head'] or local['revision'] != self.state['local_revision']:
                self.service.extension_status['status'] = 'conflict'
                self.service.notify(self.service.status())
                return True
            published = self._publish(repair, descriptor, state['head'])
            state.update({'baseline': descriptor['revision'], 'head': published['revision']})
            self._save()
            return True
        return False
