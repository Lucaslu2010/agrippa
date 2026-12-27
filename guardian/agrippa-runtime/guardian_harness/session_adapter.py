"""Portable, session-scoped Agrippa state.  Never copy an entire state database.

External attachments and spill files are deliberately blockers until their bytes can
be captured and mapped without rewriting the frozen conversation prefix.
"""
from __future__ import annotations

import base64
import binascii
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit

from agrippa_state_compression import _CHAIN_STEP_SQL
from agrippa_state_ids import new_session_id

_VERSION = 1
_MAX_BYTES = 32 * 1024 * 1024
_MAX_SEGMENTS = 100
_MAX_MESSAGES = 100000
_SESSION_FIELDS = (
    "id", "parent_session_id", "source", "model", "model_config", "system_prompt",
    "started_at", "ended_at", "end_reason", "message_count", "tool_call_count",
    "input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens",
    "reasoning_tokens", "api_call_count", "tool_names", "title", "title_source",
    "billing_provider", "billing_mode", "compression_failure_cooldown_until",
    "compression_fallback_streak", "compression_ineffective_count", "rewind_count",
)
_MESSAGE_FIELDS = (
    "role", "content", "tool_call_id", "tool_calls", "tool_name", "effect_disposition",
    "timestamp", "token_count", "finish_reason", "reasoning", "reasoning_content",
    "reasoning_details", "codex_reasoning_items", "codex_message_items", "platform_message_id", "observed",
    "_compressed_summary", "active", "compacted", "api_content", "display_kind",
    "display_metadata", "display_identity", "display_order",
)
_CONFIG_FIELDS = frozenset({"model", "provider", "base_url", "api_mode", "reasoning_config", "service_tier", "_agrippa_fork"})
_CONTROL_FIELDS = {
    "goal": frozenset({"goal", "status", "turns_used", "max_turns", "created_at", "last_turn_at", "last_verdict", "last_reason", "paused_reason", "consecutive_parse_failures", "consecutive_transport_failures", "subgoals", "waiting_on_pid", "waiting_on_session", "waiting_until", "waiting_on_delegations", "waiting_reason", "waiting_since", "contract", "gates"}),
    "loop": frozenset({"prompt", "status", "mode", "interval_seconds", "current_delay", "times", "until", "max_ticks", "ticks_fired", "created_at", "last_fired_at", "next_due_at", "awaiting_response", "last_response_digest", "paused_reason", "last_stop_reason", "route"}),
    "work_note": frozenset({"version", "entries"}),
    "heartbeat": frozenset({"prompt", "interval_seconds", "status", "created_at", "last_fired_at", "fire_count"}),
}


def _model_config(raw):
    if not raw:
        return None
    value = json.loads(raw) if isinstance(raw, str) else raw
    if not isinstance(value, dict):
        raise ValueError("invalid model config")
    result = {key: value[key] for key in sorted(_CONFIG_FIELDS) if key in value}
    for key, item in result.items():
        if key == "_agrippa_fork":
            fields = {"conversation_id", "parent_conversation_id", "anchor_id"}
            if (not isinstance(item, dict) or set(item) != fields
                    or any(not isinstance(v, str) or not v or len(v) > 128 for v in item.values())):
                raise ValueError("invalid Agrippa fork provenance")
        elif key == "reasoning_config":
            if not isinstance(item, dict) or any(k not in {"effort", "enabled", "max_tokens", "exclude"} for k in item):
                raise ValueError("unsupported reasoning configuration")
            if any(type(v) not in (str, int, bool, type(None)) for v in item.values()):
                raise ValueError("invalid reasoning configuration")
        elif not isinstance(item, str):
            raise ValueError("invalid runtime configuration")
    url = result.get("base_url")
    if url:
        parsed = urlsplit(url)
        if parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError("runtime base_url contains credentials or query parameters")
    return json.dumps(result, ensure_ascii=False) if result else None


def persist_runtime_identity(agent) -> None:
    """Persist the actual route before a tracked session's first durable snapshot.

    Only route metadata is added; credentials and unrelated live agent state are
    never copied. Existing Agrippa-only row metadata is preserved locally.
    """
    db, sid = agent._session_db, agent.session_id
    row = db.get_session(sid)
    if row is None:
        raise ValueError("Agrippa session row is missing")
    raw = row.get("model_config")
    config = json.loads(raw) if isinstance(raw, str) and raw else (raw or {})
    if not isinstance(config, dict):
        raise ValueError("invalid model config")
    model = str(getattr(agent, "model", "") or "").strip()
    provider = str(getattr(agent, "provider", "") or "").strip()
    base_url = str(getattr(agent, "base_url", "") or "").strip()
    if not model or not provider or (provider.lower().startswith("custom") and not base_url):
        raise ValueError("Agrippa runtime identity is incomplete")
    if base_url:
        parsed = urlsplit(base_url)
        if not parsed.scheme or not parsed.netloc or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise ValueError("Agrippa runtime endpoint is unsafe")
    if provider.lower() == "custom":
        from agrippa_cli.runtime_provider import canonical_custom_identity
        provider = canonical_custom_identity(base_url=base_url, model=model) or provider
    live = {"model": model, "provider": provider, "base_url": base_url,
            "api_mode": str(getattr(agent, "api_mode", "") or "").strip()}
    for key, value in live.items():
        if value:
            config[key] = value
        else:
            config.pop(key, None)
    # Validate all portable fields before changing the row.
    _model_config(config)
    db.update_session_meta(sid, json.dumps(config, ensure_ascii=False), model)


def _is_fork(row):
    cfg = json.loads(row["model_config"] or "{}")
    return bool(cfg.get("_branched_from") or cfg.get("_delegate_from") or row["source"] == "tool")


def _get(conn, sid):
    return conn.execute("SELECT * FROM sessions WHERE id = ?", (sid,)).fetchone()


def _lineage(conn, sid):
    row = _get(conn, sid)
    if row is None:
        raise ValueError("session not found")
    seen = {sid}
    while row["parent_session_id"] and not _is_fork(row):
        parent = _get(conn, row["parent_session_id"])
        if parent is None or parent["end_reason"] != "compression":
            break
        if parent["id"] in seen:
            raise ValueError("cyclic compression lineage")
        seen.add(parent["id"])
        row = parent
    result = [row["id"]]
    while row["end_reason"] == "compression":
        child = conn.execute(_CHAIN_STEP_SQL, (row["id"],)).fetchone()
        if child is None:
            break
        if child["id"] in result or len(result) >= _MAX_SEGMENTS:
            raise ValueError("invalid compression lineage")
        result.append(child["id"])
        row = _get(conn, child["id"])
    if sid not in result:
        raise ValueError("ambiguous compression lineage")
    return result


def _pending(segments):
    pending = {}
    for segment in segments:
        for message in segment["messages"]:
            if message["active"] != 1:
                continue
            if message["role"] == "assistant" and message["tool_calls"]:
                calls = json.loads(message["tool_calls"])
                if not isinstance(calls, list):
                    raise ValueError("invalid tool calls")
                for call in calls:
                    if not isinstance(call, dict) or not isinstance(call.get("id"), str) or not call["id"]:
                        raise ValueError("tool call has no usable id")
                    pending[call["id"]] = call
            if message["role"] == "tool" and message["tool_call_id"]:
                pending.pop(message["tool_call_id"], None)
    return list(pending.values())


def _blockers(segments):
    blockers = []
    for segment_index, segment in enumerate(segments):
        for message_index, message in enumerate(segment["messages"]):
            content = " ".join(str(message.get(k) or "") for k in ("content", "api_content", "display_metadata", "tool_calls"))
            location = f"segment {segment_index} message {message_index}"
            if "<persisted-output>" in content or "cache/spillover/" in content or "Full output saved to:" in content:
                blockers.append(f"{location}: tool output spill file requires capture and path mapping")
            if any(token in content for token in ("[screenshot]", '"image_url"', '"input_image"', '"image"', '"input_audio"', '"audio"', '"input_file"', '"attachments"', '"image_paths"')):
                blockers.append(f"{location}: attachment requires capture and path mapping")
    return sorted(set(blockers))


def export_session(db_path: Path, session_id: str) -> dict:
    """Read a compression lineage and its controls from one SQLite snapshot."""
    uri = Path(db_path).resolve().as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, isolation_level=None)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("BEGIN")
        ids = _lineage(conn, session_id)
        segments = []
        controls = []
        for index, sid in enumerate(ids):
            row = _get(conn, sid)
            prompt = conn.execute("SELECT prompt FROM system_prompts WHERE hash = ?", (row["system_prompt_hash"],)).fetchone()
            session = {k: row[k] for k in _SESSION_FIELDS}
            session["system_prompt"] = prompt[0] if prompt else row["system_prompt"]
            session["model_config"] = _model_config(row["model_config"])
            session["parent_session_id"] = ids[index - 1] if index else None
            messages = []
            for msg in conn.execute("SELECT * FROM messages WHERE session_id = ? ORDER BY id", (sid,)):
                item = {k: msg[k] for k in _MESSAGE_FIELDS}
                if item["display_identity"] is not None:
                    item["display_identity"] = base64.b64encode(item["display_identity"]).decode("ascii")
                messages.append(item)
            segments.append({"session": session, "messages": messages})
            for kind in ("goal", "loop", "heartbeat", "work_note"):
                value = conn.execute("SELECT value FROM state_meta WHERE key = ?", (f"{kind}:{sid}",)).fetchone()
                if value:
                    controls.append({"kind": kind, "session_id": sid, "value": value[0]})
        result = {"version": _VERSION, "tip_id": ids[-1], "segments": segments,
                  "controls": controls, "pending_tool_calls": _pending(segments), "blockers": _blockers(segments)}
        _validate(result)
        return result


def _validate(payload):
    if not isinstance(payload, dict) or set(payload) != {"version", "tip_id", "segments", "controls", "pending_tool_calls", "blockers"}:
        raise ValueError("invalid snapshot keys")
    if type(payload["version"]) is not int or payload["version"] != _VERSION:
        raise ValueError("unsupported snapshot version")
    try:
        size = len(json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    except (TypeError, ValueError, RecursionError) as exc:
        raise ValueError("snapshot is not valid JSON") from exc
    if size > _MAX_BYTES:
        raise ValueError("snapshot exceeds size limit")
    segments = payload["segments"]
    if not isinstance(segments, list) or not segments or len(segments) > _MAX_SEGMENTS:
        raise ValueError("invalid segments")
    ids = []
    total = 0
    for segment in segments:
        if not isinstance(segment, dict) or set(segment) != {"session", "messages"}:
            raise ValueError("invalid segment")
        s, messages = segment["session"], segment["messages"]
        if not isinstance(s, dict) or set(s) != set(_SESSION_FIELDS):
            raise ValueError("invalid session fields")
        if any(type(v) not in (str, int, float, type(None)) for v in s.values()):
            raise ValueError("invalid session value")
        sid = s["id"]
        if not isinstance(sid, str) or not sid or len(sid) > 256 or sid in ids:
            raise ValueError("invalid session id")
        if s["parent_session_id"] != (ids[-1] if ids else None):
            raise ValueError("invalid lineage parent")
        if ids and segments[len(ids)-1]["session"]["end_reason"] != "compression":
            raise ValueError("invalid compression boundary")
        ids.append(sid)
        if not isinstance(messages, list):
            raise ValueError("invalid messages")
        total += len(messages)
        if total > _MAX_MESSAGES:
            raise ValueError("too many messages")
        for msg in messages:
            if not isinstance(msg, dict) or set(msg) != set(_MESSAGE_FIELDS):
                raise ValueError("invalid message fields")
            if msg["role"] not in ("user", "assistant", "system", "tool"):
                raise ValueError("invalid message role")
            if any(type(v) not in (str, int, float, type(None)) for v in msg.values()):
                raise ValueError("invalid message value")
            if msg["display_identity"] is not None:
                try:
                    base64.b64decode(msg["display_identity"], validate=True)
                except (ValueError, TypeError, binascii.Error) as exc:
                    raise ValueError("invalid display identity") from exc
        cfg = s["model_config"]
        if cfg is not None and (not isinstance(cfg, str) or json.loads(_model_config(cfg) or "{}") != json.loads(cfg)):
            raise ValueError("invalid or unsupported runtime config")
        if s["tool_names"] is not None:
            names = json.loads(s["tool_names"])
            if not isinstance(names, list) or any(not isinstance(n, str) for n in names):
                raise ValueError("invalid tool names")
    if payload["tip_id"] != ids[-1]:
        raise ValueError("invalid tip")
    controls = payload["controls"]
    if not isinstance(controls, list):
        raise ValueError("invalid controls")
    seen = set()
    for entry in controls:
        if not isinstance(entry, dict) or set(entry) != {"kind", "session_id", "value"}:
            raise ValueError("invalid control fields")
        if entry["kind"] not in ("goal", "loop", "heartbeat", "work_note") or entry["session_id"] not in ids:
            raise ValueError("invalid control")
        key = (entry["kind"], entry["session_id"])
        if key in seen or not isinstance(entry["value"], str):
            raise ValueError("duplicate or invalid control")
        seen.add(key)
        state = json.loads(entry["value"])
        if not isinstance(state, dict) or set(state) - _CONTROL_FIELDS[entry["kind"]]:
            raise ValueError("invalid control state")
        if entry["kind"] == "work_note":
            entries = state.get("entries")
            if (type(state.get("version")) is not int or not isinstance(entries, list) or len(entries) > 24
                    or any(not isinstance(item, dict) or set(item) != {"text","stage","time_ms","operation_id","call_id"}
                           or type(item["time_ms"]) is not int
                           or not all(isinstance(item[k], str) and len(item[k]) <= 2048
                                      for k in ("text","stage","operation_id","call_id")) for item in entries)):
                raise ValueError("invalid work notes")
        if entry["kind"] == "loop" and state.get("route"):
            route = state["route"]
            if not isinstance(route, dict) or set(route) - {"platform", "chat_id", "chat_type", "thread_id"} or any(not isinstance(v, str) for v in route.values()):
                raise ValueError("invalid control route")
        if state.get("waiting_on_pid") or state.get("waiting_on_session") or state.get("waiting_on_delegations"):
            raise ValueError("live process or delegation wait is not portable")
    if payload["pending_tool_calls"] != _pending(segments) or payload["blockers"] != _blockers(segments):
        raise ValueError("inconsistent snapshot inventory")


def validate_runtime(payload: dict, provider: str, model: str, base_url: str) -> None:
    """Reject a target route that cannot safely replay the frozen prompt."""
    _validate(payload)
    tip = payload["segments"][-1]["session"]
    cfg = json.loads(tip["model_config"] or "{}")
    expected_model = cfg.get("model") or tip.get("model")
    expected_provider = cfg.get("provider")
    if not expected_model or not expected_provider or not model or not provider:
        raise ValueError("Agrippa snapshot runtime identity is incomplete")
    if model != expected_model:
        raise ValueError("Agrippa snapshot model mismatch")
    # Agrippa uses 'custom' for named custom providers on the agent itself.
    # A named identity must still have its original endpoint for equivalence.
    same_provider = provider.lower() == expected_provider.lower()
    if not same_provider and expected_provider.lower().startswith("custom:") and provider.lower() == "custom":
        same_provider = bool(cfg.get("base_url"))
    if not same_provider:
        raise ValueError("Agrippa snapshot provider mismatch")
    expected_url = cfg.get("base_url")
    if expected_url:
        def normalized(value):
            parsed = urlsplit(value or "")
            if parsed.username or parsed.password or parsed.query or parsed.fragment or not parsed.scheme or not parsed.netloc:
                return None
            return (parsed.scheme.lower(), parsed.netloc.lower(), parsed.path.rstrip("/"))
        if normalized(expected_url) is None or normalized(expected_url) != normalized(base_url):
            raise ValueError("Agrippa snapshot provider endpoint mismatch")


def fork_origin(payload: dict) -> dict | None:
    """Recover immutable origin through compression rotations that omit tip metadata."""
    _validate(payload)
    origins = [json.loads(segment['session']['model_config'] or '{}').get('_agrippa_fork')
               for segment in payload['segments']]
    origins = [origin for origin in origins if origin is not None]
    if not origins:
        return None
    if any(origin != origins[0] for origin in origins[1:]):
        raise ValueError('fork lineage contains conflicting provenance')
    return dict(origins[0])


def import_session(db, payload: dict, cwd: Path, *, on_import=None) -> str:
    """Import atomically under fresh local IDs; never revive source locks or grants."""
    _validate(payload)
    if payload["blockers"]:
        raise ValueError("snapshot blocked: " + "; ".join(payload["blockers"]))
    cwd = Path(cwd)
    if not cwd.is_absolute() or not cwd.is_dir():
        raise ValueError("target cwd must be an existing absolute directory")
    ids = {seg["session"]["id"]: new_session_id(hex_len=24) for seg in payload["segments"]}

    def write(conn):
        for seg in payload["segments"]:
            source = seg["session"]
            row = dict(source)
            row["id"] = ids[source["id"]]
            row["parent_session_id"] = ids.get(source["parent_session_id"])
            row["cwd"] = str(cwd)
            row["system_prompt_hash"] = db._store_system_prompt(conn, row.pop("system_prompt"))
            # Titles are unique across the local profile; retain the original when free.
            if row["title"] and conn.execute("SELECT 1 FROM sessions WHERE title = ?", (row["title"],)).fetchone():
                row["title"] = None
            cols = tuple(row)
            conn.execute(f"INSERT INTO sessions ({','.join(cols)}) VALUES ({','.join('?' for _ in cols)})", tuple(row[c] for c in cols))
            for message in seg["messages"]:
                cols = ("session_id",) + _MESSAGE_FIELDS
                values = [message[c] for c in _MESSAGE_FIELDS]
                identity = _MESSAGE_FIELDS.index("display_identity")
                if values[identity] is not None:
                    values[identity] = base64.b64decode(values[identity], validate=True)
                conn.execute(f"INSERT INTO messages ({','.join(cols)}) VALUES ({','.join('?' for _ in cols)})",
                             (row["id"], *values))
        for entry in payload["controls"]:
            conn.execute("INSERT INTO state_meta (key, value) VALUES (?, ?)",
                         (f"{entry['kind']}:{ids[entry['session_id']]}", entry["value"]))
        tip = ids[payload["tip_id"]]
        if on_import is not None:
            # Agrippa canonical fork receipts share the imported rows' commit.
            on_import(conn, tip)
        return tip

    return db._execute_write(write)
