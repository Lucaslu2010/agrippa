from __future__ import annotations

import os
from contextlib import contextmanager
from dataclasses import dataclass


GUIDANCE = (
    "Choose planning mode yourself for complex work. Skip it for simple requests. "
    "Enter by writing a short, concrete todo_list of pending steps, in the user's language. "
    "While planning, inspect available sources without changing them. Ask a question only "
    "if a user decision is needed. To leave planning, set the next step in_progress "
    "via todo_list and immediately carry out the task, without asking for plan approval. "
    "Keep the list current, complete only verified steps and cancel obsolete ones. "
    "Update the plan when the user redirects you. For project tasks, finish briefly with "
    "what changed, links to relevant files, checks you actually ran and anything left unverified. "
    "Respect a request for a plan only. Existing tool permissions still apply."
)

_INSPECTION = frozenset({
    'todo_list', 'clarify', 'read_file', 'search_files', 'skills_list', 'skill_view',
    'session_search', 'session_inspect', 'work_note', 'web_search', 'web_extract', 'vision_analyze', 'tool_search',
})


def phase_for(snapshot):
    statuses = {item.get('status') for item in snapshot['todos'] if isinstance(item, dict)}
    if 'in_progress' in statuses:
        return 'executing'
    if 'pending' in statuses:
        return 'planning'
    return 'finished'


@dataclass
class TurnPlan:
    phase: str | None = None
    revision: int = -1

    def observe(self, snapshot):
        if snapshot['revision'] >= self.revision:
            self.phase = phase_for(snapshot)
            self.revision = snapshot['revision']

    def block_reason(self, tool):
        if self.phase == 'planning' and tool not in _INSPECTION:
            return ('Planning is read-only. If ready, mark the next todo_list step in_progress '
                    'and continue automatically. No plan confirmation is required.')
        return None


@contextmanager
def desktop_plan(session, agent):
    if not (os.getenv('GUARDIAN_HARNESS') == '1' or session.get('_agrippa_conversation') or session.get('_agrippa_operation')):
        yield None
        return
    previous = getattr(agent, 'ephemeral_system_prompt', None)
    plan = TurnPlan()
    agent._desktop_plan = plan
    session['_desktop_plan'] = plan
    guidance = session.pop('_agrippa_guidance', '')
    tools = getattr(agent, 'valid_tool_names', None)
    if (session.get('_agrippa_project') or session.get('_agrippa_watch')) and 'work_note' in (tools or ()):
        from tools.file_state import edit_recorder
        from .work_journal import guidance as journal_guidance
        if recorder := edit_recorder.get():
            guidance += '\n' + journal_guidance(recorder.history.store, recorder.history.project.key, recorder.note_id)
    instructions = GUIDANCE if tools is None or 'todo_list' in tools else ''
    agent.ephemeral_system_prompt = '\n\n'.join(filter(None, [previous, instructions, guidance]))
    from .nested_conversation import nested_turn
    from .lifecycle import begin_turn
    try:
        begin_turn(agent, session)
        with nested_turn(session):
            yield plan
    finally:
        agent.ephemeral_system_prompt = previous
        session.pop('_desktop_plan', None)
        agent._desktop_plan = None
