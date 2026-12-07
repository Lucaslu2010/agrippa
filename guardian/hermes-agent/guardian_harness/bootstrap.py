"""Start the Guardian-vendored harness with Guardian-owned runtime state.

The macOS app owns account selection and secrets in its Keychain.  At launch it
passes only the selected Codex device-auth token blob in a process-local
environment variable.  This module writes it to the isolated harness home so
the upstream-compatible provider can use it, then starts the harness normally.

Keep product-specific startup work here.  Do not add fallbacks to ``~/.codex``,
``~/.hermes``, PATH, or an external Hermes checkout: Guardian.app must remain
operable when those installations do not exist.
"""

import json
import os


def _hydrate_guardian_codex_account() -> None:
    raw_tokens = os.environ.get("GUARDIAN_HARNESS_CODEX_TOKENS")
    if not raw_tokens:
        return

    try:
        tokens = json.loads(raw_tokens)
    except json.JSONDecodeError as exc:
        raise SystemExit("Guardian supplied invalid Codex account state") from exc

    if not isinstance(tokens, dict):
        raise SystemExit("Guardian supplied invalid Codex account state")

    # This writes under the wrapper's isolated Guardian harness home, never a
    # user-wide Codex/Hermes store.  The variable remains process-local.
    from hermes_cli.auth_codex import _save_codex_tokens

    _save_codex_tokens(tokens, write_through=True)


def main() -> None:
    if os.environ.get("GUARDIAN_HARNESS") != "1":
        raise SystemExit("Guardian harness bootstrap must be launched by Guardian.app")

    # The desktop owns routing, not the MCP/plugin configuration managed by the
    # account synchronizer. Merge its private proposal before config resolution.
    from guardian_harness.runtime_config import install_routing
    from hermes_constants import get_hermes_home
    install_routing(get_hermes_home())

    # Validate the model and reviewer hierarchy after the harness has loaded
    # its real merged config, before any provider client or tool can start.
    from guardian_harness.routing import GuardianRoutingError, validate_runtime_config

    try:
        validate_runtime_config()
    except GuardianRoutingError as exc:
        raise SystemExit(f"Guardian routing configuration is invalid: {exc}") from exc

    _hydrate_guardian_codex_account()

    # Import only after the Guardian account bridge has populated the private
    # runtime store.  This leaves provider initialization deterministic.
    from hermes_cli.main import main as harness_main

    harness_main()


if __name__ == "__main__":
    main()
