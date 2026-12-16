"""The explicit capability-preserving assembly behind Agrippa's native API."""
from __future__ import annotations

import logging
import os
import threading

_log = logging.getLogger(__name__)


class Engine:
    def __init__(self, server, handle_ws):
        self.server = server
        self.handle_ws = handle_ws
        self.methods = tuple(server._methods)
        self._closed = False
        self._lock = threading.Lock()

    def start_discovery(self):
        # Only after READY: an SDK import or unavailable MCP endpoint cannot
        # hold the socket bind hostage. The core retains its first-build wait.
        from agrippa_cli.mcp_startup import start_background_mcp_discovery
        with self._lock:
            if not self._closed:
                start_background_mcp_discovery(logger=_log, thread_name="agrippa-mcp-discovery")

    def close(self):
        with self._lock:
            if self._closed:
                return
            self._closed = True
        # Preserve durable-first flush, per-session teardown and sync ownership
        # fencing rather than implementing another execution/cancellation loop.
        try:
            self.server._shutdown_sessions()
        finally:
            try:
                from guardian_harness.gateway import shutdown
                shutdown()
            finally:
                from tools.mcp_tool_lifecycle import shutdown_mcp_servers
                shutdown_mcp_servers()


def prepare_engine() -> Engine:
    from agrippa_constants import get_agrippa_home, apply_ipv4_preference
    from agrippa_cli.config_effective import load_user_config_effective
    from agrippa_cli.env_loader import load_agrippa_dotenv

    home = get_agrippa_home()
    load_agrippa_dotenv(agrippa_home=home)  # deliberately no checkout .env fallback
    cfg = load_user_config_effective(home / "config.yaml")
    security = cfg.get("security", {})
    if "AGRIPPA_REDACT_SECRETS" not in os.environ and isinstance(security, dict):
        if security.get("redact_secrets") is not None:
            os.environ["AGRIPPA_REDACT_SECRETS"] = str(security["redact_secrets"]).lower()
    if isinstance(cfg.get("network"), dict) and cfg["network"].get("force_ipv4"):
        apply_ipv4_preference()

    from agrippa_logging import setup_logging
    from agrippa_cli.resource_limits import apply_nofile_soft_limit
    from agrippa_cli.config import apply_terminal_config_to_env
    from tools.skills_sync import sync_skills
    from agrippa_cli.plugins import discover_plugins

    setup_logging(mode="gui")
    apply_nofile_soft_limit()
    apply_terminal_config_to_env()
    sync_skills(quiet=True)
    discover_plugins()

    from gateway.code_skew import record_boot_fingerprint
    record_boot_fingerprint()
    from tui_gateway import server
    from tui_gateway.ws import handle_ws
    server.install_exit_flush_signal_handlers()
    return Engine(server, handle_ws)
