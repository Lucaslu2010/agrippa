"""Start the Agrippa-vendored harness with Agrippa-owned runtime state.

The native encrypted vault owns persistence. Its selected Codex grant is passed
once through the launch environment, used only in memory, and returned (including
rotations) on the private native stdout pipe, never the public event transport.

Keep product-specific startup work here. Do not add fallbacks to ``~/.codex``,
``~/.agrippa``, PATH, or an external Agrippa checkout: the desktop must remain
operable when those installations do not exist.
"""

import json
import os
import sys
import threading


_PRIVATE_CREDENTIAL_PREFIX = "GUARDIAN_PRIVATE_CREDENTIAL_UPDATE "


def _credential_sink(stream, provider_id, credential_epoch):
    # Capture stdout BEFORE tui_gateway.server redirects it to stderr. Never use
    # _emit/write_json: those can fan out to sockets and enter session replay.
    lock = threading.Lock()
    last_tokens = None

    def save(store):
        nonlocal last_tokens
        tokens = store.get("providers", {}).get("openai-codex", {}).get("tokens")
        if not isinstance(tokens, dict) or tokens == last_tokens:
            return
        if not provider_id or not credential_epoch:
            raise SystemExit("Agrippa Codex credential binding is missing")
        try:
            frame = _PRIVATE_CREDENTIAL_PREFIX + json.dumps({
                "provider_id": provider_id,
                "credential_epoch": credential_epoch,
                "tokens": tokens,
            }, ensure_ascii=True, separators=(",", ":")) + "\n"
            with lock:
                # Share the gateway's wire lock once loaded, without importing
                # the server (and its provider probes) before hydration.
                server = sys.modules.get("tui_gateway.server")
                wire_lock = getattr(server, "_stdout_lock", None)
                if wire_lock is None:
                    stream.write(frame)
                    stream.flush()
                else:
                    with wire_lock:
                        stream.write(frame)
                        stream.flush()
            last_tokens = dict(tokens)
        except Exception:
            # Do not let pool refresh's best-effort Exception handlers continue
            # with a grant that could not even be delivered to the native vault.
            # This one-way pipe cannot acknowledge native durable storage.
            raise SystemExit("Agrippa credential update pipe unavailable") from None

    return save


def _hydrate_guardian_codex_account() -> None:
    if os.environ.get("GUARDIAN_HARNESS") != "1":
        raise SystemExit("Agrippa harness bootstrap must be launched by the Agrippa desktop")

    native_stdout = sys.stdout
    raw_tokens = os.environ.pop("GUARDIAN_HARNESS_CODEX_TOKENS", None)
    provider_id = os.environ.get("GUARDIAN_HARNESS_CODEX_PROVIDER_ID", "").strip()
    credential_epoch = os.environ.get("GUARDIAN_HARNESS_CODEX_CREDENTIAL_EPOCH", "").strip()
    tokens = None
    if raw_tokens:
        try:
            tokens = json.loads(raw_tokens)
        except (ValueError, TypeError):
            raise SystemExit("Agrippa supplied invalid Codex account state") from None
        if (not isinstance(tokens, dict)
                or not all(isinstance(tokens.get(key), str) and tokens[key].strip()
                           for key in ("access_token", "refresh_token"))):
            raise SystemExit("Agrippa supplied invalid Codex account state")
        if not provider_id or not credential_epoch:
            raise SystemExit("Agrippa Codex credential binding is missing")

    from agrippa_constants import get_agrippa_home
    from agrippa_cli.auth import _enable_memory_auth_store
    from agrippa_cli.auth_codex import _save_codex_tokens

    # Enable even without a Codex grant: provider pool saves must never create
    # a plaintext secondary store in a Agrippa runtime home.
    _enable_memory_auth_store(
        get_agrippa_home(), _credential_sink(native_stdout, provider_id, credential_epoch))
    if tokens is not None:
        _save_codex_tokens(tokens, write_through=True)


def main() -> None:
    if os.environ.get("GUARDIAN_HARNESS") != "1":
        raise SystemExit("Agrippa harness bootstrap must be launched by the Agrippa desktop")

    # Parse/validate native ownership before hydration, configuration or imports
    # with runtime side effects. --help never starts a service or touches state.
    from guardian_harness.runtime import parse_launch, run
    launch = parse_launch()

    # Install the private store before config resolution or provider imports.
    _hydrate_guardian_codex_account()

    # The desktop owns routing, not the MCP/plugin configuration managed by the
    # account synchronizer. Merge its private proposal before config resolution.
    from guardian_harness.runtime_config import install_routing
    from agrippa_constants import get_agrippa_home
    install_routing(get_agrippa_home())

    # Validate the model and reviewer hierarchy after the harness has loaded
    # its real merged config, before any provider client or tool can start.
    from guardian_harness.routing import GuardianRoutingError, validate_runtime_config

    try:
        validate_runtime_config()
    except GuardianRoutingError as exc:
        raise SystemExit(f"Agrippa routing configuration is invalid: {exc}") from exc

    # Agrippa owns the host/API assembly. Never route through the Agrippa CLI,
    # dashboard server, UI build gate, PTY service or their argument dispatch.
    run(launch)


if __name__ == "__main__":
    main()
