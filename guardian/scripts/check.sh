#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "== Go format =="
unformatted=$(gofmt -l go/cmd go/internal)
if [[ -n "$unformatted" ]]; then
  printf '%s\n' "$unformatted" >&2
  exit 1
fi

echo "== Go vet and tests =="
go -C go vet -mod=readonly ./...
go -C go test -mod=readonly ./...

if [[ ${1:-} == --rust-reference ]]; then
  echo "== Rust reference checks =="
  cargo fmt --all -- --check
  python3 -I scripts/check-security-baseline.py
  cargo clippy --locked --workspace --all-targets -- -D warnings
  cargo test --locked --workspace
fi

echo "== Download verification tests (offline) =="
python3 -I scripts/test-verify-agrippa-site.py

if command -v node >/dev/null 2>&1; then
  echo "== Agrippa desktop UI tests =="
  node scripts/test-guardian-ui.cjs
  if [ -d native/desktop/node_modules/ws ]; then
    npm test --prefix native/desktop
  else
    node --test native/desktop/tests/ui/user-journey-probes.cjs
    echo "Desktop host tests require npm ci --ignore-scripts --prefix native/desktop"
  fi
  python3 -I scripts/test-ui-resources.py
  python3 -I scripts/test-macos-signing.py
  python3 -I scripts/check-ui-resources.py native/desktop
fi

if command -v swiftc >/dev/null 2>&1 && [[ "$(uname -s)" == "Darwin" ]]; then
  echo "== macOS Swift typecheck =="
  swiftc -typecheck -framework AppKit -framework Security -framework WebKit -framework UserNotifications native/macos/GuardianMode.swift native/macos/ConversationStore.swift native/macos/DesktopStore.swift native/macos/ManagedConversation.swift native/macos/CredentialVault.swift native/macos/PastedFiles.swift native/macos/ProjectTerminal.swift native/macos/ProjectBrowser.swift native/macos/GuardianApp.swift native/macos/AgrippaHarness.swift native/macos/AgrippaGateway.swift native/macos/AgrippaConnection.swift native/macos/CompanionProtocol.swift native/macos/CompanionHost.swift native/macos/main.swift
  echo "== Conversation migrations and native regressions =="
  bash scripts/test-conversation-store.sh
else
  echo "== macOS Swift typecheck skipped (non-macOS or swiftc unavailable) =="
fi

echo "Agrippa checks passed."
