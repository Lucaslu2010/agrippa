"""Exact, single-use replacements authorized by the local desktop.

The model only evaluates a fixed change. A second host call is required after
rechecking the live grant. No model output can supply a path or new content.
"""
from __future__ import annotations

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import threading
import time
from uuid import UUID, uuid4

from .blocks import atomic_private, canonical, private_dir
from .native_files import create_private
from .project_files import Project, Snapshot, check_public, root_key
from .project_restore_files import write
from .watch import _LIMIT, _classify, evaluate

_lock = threading.Lock()
_tickets = {}


def _scope(params):
    from agrippa_constants import get_agrippa_home

    watch, rule, prior = params['watch'], params['rule'], params['previous']
    root, home = Path(watch['workspace']), Path(get_agrippa_home()).resolve()
    target = rule['target']
    before, after = rule['before'], rule['after']
    if (os.environ.get('GUARDIAN_HARNESS') != '1' or prior['status'] != 'running'
            or watch.get('enabled') != 'true' or watch.get('model') or watch.get('field')
            or watch.get('deadline') or not before or not after or before in after
            or watch['contains'] != before or not rule['prompt'].strip() or not rule['model']
            or not root.is_absolute() or root.is_relative_to(home)
            or Path(target).is_absolute() or str(root / target) != watch['source']
            or (root / target).is_relative_to(home)
            or any(part.startswith('.') for part in (root / target).parts)
            or datetime.fromisoformat(rule['expires']) <= datetime.now(timezone.utc)):
        raise ValueError('Outside repair grant')
    for identifier in [rule['id'],watch['id'],prior['issueID']]:
        UUID(identifier)
    project = Project(root, root_key(root), home)
    original = project.capture(target, limit=_LIMIT)
    source = original.data.decode('utf-8')
    if source.count(before) != 1 or '\x00' in source:
        raise ValueError('No unique match')
    sampled = evaluate(watch, {}, sample=lambda _: source)
    if sampled.get('status') != 'open' or sampled.get('digest') != prior.get('digest'):
        raise ValueError('Evidence changed')
    data = source.replace(before, after, 1).encode()
    if len(data) > _LIMIT or b'\x00' in data or before.encode() in data:
        raise ValueError('Cannot verify replacement')
    check_public(data)
    return project, original, Snapshot(data, original.mode, '')


def _binding(params, project, original):
    return canonical([str(project.home),project.key,original.version,params['watch'],params['rule'],params['previous']])


def prepare(params):
    project, original, _ = _scope(params)
    route, rule = params['route'], params['rule']
    if (route.get('model') != rule['model'].partition('/')[2]
            or route.get('effort', 'default') != rule['effort']):
        raise ValueError('Unexpected model')
    if params['previous'].get('calls',0)>min(288,int(params['watch'].get('budget') or '24')):
        raise ValueError('Daily limit reached')
    # Never forward the entire project to the reviewer.
    sample = json.dumps({key:rule[key] for key in ('target','before','after','notes')}, ensure_ascii=False)
    check_public(sample.encode())
    prompt = ('Return problem=true only if this precise replacement is appropriate. '
              'Reject on ambiguity or conflicting evidence. Criteria: ' + rule['prompt'])
    accepted, _ = _classify(route, prompt, sample)
    if accepted is not True:
        raise ValueError('Rejected')
    now, ticket = time.monotonic(), str(uuid4())
    with _lock:
        for key in list(_tickets):
            if _tickets[key][0] <= now:
                del _tickets[key]
        if len(_tickets) >= 64:
            raise ValueError('Too many outstanding reviews')
        _tickets[ticket] = (now+45, _binding(params, project, original))
    return {'ticket': ticket}


def apply(params):
    with _lock:
        deadline, binding = _tickets.pop(params['ticket'])
    project, original, desired = _scope(params)
    if deadline <= time.monotonic() or binding != _binding(params, project, original):
        raise ValueError('Stale review')
    state, rule = params['previous'], params['rule']
    directory = private_dir(project.home / 'watch-receipts')
    receipt = directory / str(UUID(state['issueID']))
    # Exclusive creation is the durable at-most-once barrier, including restarts.
    os.close(create_private(receipt))
    record = {'issue':state['issueID'], 'rule':rule['id'], 'project':project.key,
              'source':original.digest, 'expected':desired.digest}
    def persist(staging):
        atomic_private(receipt, canonical({**record,'status':'applying','staging':staging}))
    write(project, rule['target'], original.version, desired, persist)
    check = project.capture(rule['target'], limit=_LIMIT)
    verified = check.digest == desired.digest
    result = evaluate(params['watch'], state, sample=lambda _:check.data.decode('utf-8'))
    if not verified or result.get('status') != 'resolved' or result.get('error'):
        result = dict(state, status='blocked', seq=state['seq']+1, error='repair_unconfirmed')
    else:
        result['summary'] = 'Exact replacement verified. Problem text is absent.'
    atomic_private(receipt, canonical({**record,'status':result['status'],'actual':check.digest}))
    return {'state': result}
