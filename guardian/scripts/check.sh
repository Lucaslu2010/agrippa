#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

echo "== Rust format =="
cargo fmt --all -- --check

echo "== Investigated security patch floors (offline, not a full advisory scan) =="
python3 -I scripts/check-security-baseline.py

echo "== Rust Clippy =="
cargo clippy --locked --workspace --all-targets -- -D warnings

echo "== Rust tests =="
cargo test --locked --workspace

if command -v node >/dev/null 2>&1; then
  echo "== Guardian UI tests =="
  node scripts/test-guardian-ui.cjs
  python3 -I scripts/test-ui-resources.py
  python3 -I scripts/check-ui-resources.py native/macos
fi

if command -v swiftc >/dev/null 2>&1 && [[ "$(uname -s)" == "Darwin" ]]; then
  echo "== macOS Swift typecheck =="
  swiftc -typecheck -framework AppKit -framework Security -framework WebKit -framework UserNotifications native/macos/GuardianMode.swift native/macos/GuardianApp.swift native/macos/HermesHarness.swift native/macos/HermesGateway.swift native/macos/AgrippaConnection.swift native/macos/main.swift
else
  echo "== macOS Swift typecheck skipped (non-macOS or swiftc unavailable) =="
fi

echo "Guardian checks passed."
