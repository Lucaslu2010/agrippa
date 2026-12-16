"""Private native-host conversation capability, not a general delegation tool."""
import os

from guardian_harness.nested_conversation import queue_nested
from tools.registry import registry

registry.register(
    name='start_nested_conversation', toolset='agrippa_conversations',
    schema={
        'name': 'start_nested_conversation',
        'description': 'Request a nested conversation (Hatch/branch) in the Agrippa desktop when the user asks '
                       'to start a nested conversation. It inherits frozen context through your completed reply, '
                       'shares workspace files, and opens with an empty draft. This queues creation AFTER the current '
                       'turn successfully finishes; it does not create it immediately or send a child prompt. '
                       'Call once, then finish your reply. Not a background subagent or side task.',
        'parameters': {'type': 'object', 'properties': {
            'title': {'type': 'string', 'minLength': 1, 'maxLength': 200,
                      'description': 'Short title for the nested conversation.'}},
            'required': ['title'], 'additionalProperties': False}},
    handler=queue_nested,
    check_fn=lambda: os.environ.get('GUARDIAN_HARNESS') == '1',
)
