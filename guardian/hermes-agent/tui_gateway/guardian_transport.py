"""The declared Guardian wire edge; replication stays outside the gateway core."""
from . import server_requests


def request(operation, payload, account, device):
    return server_requests.send("guardian.sync", '', {'operation': operation, 'payload': payload,
                                 'account_id': account, 'device_id': device}, timeout=20)


def update(payload):
    from .server import _emit
    _emit("guardian.update", '', payload)
