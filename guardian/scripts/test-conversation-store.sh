#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if ! command -v swiftc >/dev/null 2>&1; then
  printf '%s\n' 'swiftc is required for the conversation data tests.' >&2
  exit 1
fi
umask 077
OUT="$(mktemp -d "${TMPDIR:-/tmp}/guardian-conversation-tests.XXXXXX")"
trap 'rm -rf "$OUT"' EXIT
mkdir -p "$OUT/home" "$OUT/tmp" "$OUT/module-cache"
DATA=("$ROOT/native/macos/GuardianMode.swift" "$ROOT/native/macos/ConversationStore.swift" "$ROOT/native/macos/DesktopStore.swift" "$ROOT/native/macos/ManagedConversation.swift")
swiftc -parse-as-library -module-cache-path "$OUT/module-cache" "${DATA[@]}" \
  "$ROOT/native/macos/tests/ConversationStoreTests.swift" -o "$OUT/data-tests"
HOME="$OUT/home" TMPDIR="$OUT/tmp/" "$OUT/data-tests"
# Two genuinely separate processes share only a synthetic desktop file. Replay
# must return the same child and perform no write, even after acknowledgement loss.
first="$(HOME="$OUT/home" "$OUT/data-tests" --restart-write "$OUT/restart.json")"
second="$(HOME="$OUT/home" "$OUT/data-tests" --restart-replay "$OUT/restart.json")"
[[ "$first" == "$second" ]] || { printf '%s\n' 'Restart replay changed the child ID.' >&2; exit 1; }
printf '%s\n' 'PASS two-process durable hatch receipt replay'
swiftc -parse-as-library -module-cache-path "$OUT/module-cache" "${DATA[@]}" \
  "$ROOT/native/macos/tests/ManagedConversationTests.swift" -o "$OUT/managed-tests"
HOME="$OUT/home" TMPDIR="$OUT/tmp/" "$OUT/managed-tests"

if [[ "$(uname -s)" == Darwin ]]; then
  swiftc -parse-as-library -module-cache-path "$OUT/module-cache" "${DATA[@]}" "$ROOT/native/macos/CompanionProtocol.swift" "$ROOT/native/macos/CompanionHost.swift" "$ROOT/native/macos/tests/CompanionTests.swift" -o "$OUT/companion-tests"
  HOME="$OUT/home" TMPDIR="$OUT/tmp/" "$OUT/companion-tests"

  swiftc -parse-as-library -module-cache-path "$OUT/module-cache" -framework AppKit -framework WebKit "${DATA[@]}" \
    "$ROOT/native/macos/PastedFiles.swift" "$ROOT/native/macos/tests/PastedFilesTests.swift" -o "$OUT/paste-tests"
  HOME="$OUT/home" TMPDIR="$OUT/tmp/" "$OUT/paste-tests" "$ROOT/crates/agrippa-central/web/mark.png"
  swiftc -parse-as-library -module-cache-path "$OUT/module-cache" -framework AppKit -framework WebKit "${DATA[@]}" \
    "$ROOT/native/macos/PastedFiles.swift" "$ROOT/native/macos/tests/ConversationDropTests.swift" -o "$OUT/drop-tests"
  HOME="$OUT/home" TMPDIR="$OUT/tmp/" "$OUT/drop-tests" "$ROOT/native/desktop/GuardianUI.html"
  swiftc -parse-as-library -module-cache-path "$OUT/module-cache" "$ROOT/native/macos/ProjectTerminal.swift" \
    "$ROOT/native/macos/tests/ProjectTerminalTests.swift" -o "$OUT/terminal-tests"
  HOME="$OUT/home" TMPDIR="$OUT/tmp/" "$OUT/terminal-tests" "$(command -v python3)" "$ROOT/native/desktop/project-terminal.py"
  swiftc -parse-as-library -module-cache-path "$OUT/module-cache" -framework AppKit -framework WebKit \
    "$ROOT/native/macos/ProjectBrowser.swift" "$ROOT/native/macos/tests/ProjectBrowserTests.swift" -o "$OUT/browser-tests"
  HOME="$OUT/home" TMPDIR="$OUT/tmp/" "$OUT/browser-tests"
  APP=("${DATA[@]}" "$ROOT/native/macos/CredentialVault.swift" "$ROOT/native/macos/PastedFiles.swift" "$ROOT/native/macos/ProjectTerminal.swift" "$ROOT/native/macos/ProjectBrowser.swift" "$ROOT/native/macos/GuardianApp.swift" \
    "$ROOT/native/macos/AgrippaHarness.swift" "$ROOT/native/macos/AgrippaGateway.swift" "$ROOT/native/macos/AgrippaConnection.swift" "$ROOT/native/macos/CompanionProtocol.swift" "$ROOT/native/macos/CompanionHost.swift")
  for suite in ConversationAppTests GuardianModeTests GuardianVaultIntegrationTests AgrippaGatewayEventTests; do
    swiftc -parse-as-library -D GUARDIAN_MODE_TESTS -module-cache-path "$OUT/module-cache" \
      -framework AppKit -framework Security -framework WebKit -framework UserNotifications \
      "${APP[@]}" "$ROOT/native/macos/tests/$suite.swift" -o "$OUT/$suite"
    # The native suites inject credential/helper/network/storage boundaries and
    # never construct NSApplication/WKWebView or launch the user's runtime.
    if [[ "$suite" == AgrippaGatewayEventTests ]]; then
      printf '%s' '{"method":"event","params":{"type":"guardian.update","payload":{"status":"connected","sessions":[],"issues":[],"extensions":{}}}}' |
        HOME="$OUT/home" TMPDIR="$OUT/tmp/" "$OUT/$suite"
    else
      HOME="$OUT/home" TMPDIR="$OUT/tmp/" "$OUT/$suite"
    fi
  done
else
  printf '%s\n' 'Native AppKit integration skipped on non-macOS.'
fi
printf '%s\n' 'Conversation foundation checks passed.'
