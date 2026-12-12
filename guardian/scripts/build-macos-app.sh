#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
OUT=${1:-"$ROOT/build/Guardian.app"}
MACHINE=${ARCH:-"$(uname -m)"}
case "$MACHINE" in
  arm64|aarch64) TARGET="aarch64-apple-darwin"; ARCH="aarch64" ;;
  x86_64|amd64) TARGET="x86_64-apple-darwin"; ARCH="x86_64" ;;
  *) echo "unsupported macOS architecture: $MACHINE" >&2; exit 2 ;;
esac

ARCHIVE=${2:-"$ROOT/build/Guardian-macos-$ARCH.zip"}
# Release trust must use an explicitly supplied, persistent certificate. Never
# enumerate identities or manufacture a certificate as a build side effect.
SIGNING_IDENTITY=${GUARDIAN_SIGNING_IDENTITY:-}
if [ "${GUARDIAN_REQUIRE_SIGNED:-0}" = 1 ] && [ -z "$SIGNING_IDENTITY" ]; then
  printf 'Signed release requires GUARDIAN_SIGNING_IDENTITY.\n' >&2
  exit 2
fi
if [ "$SIGNING_IDENTITY" = '-' ]; then
  printf 'A persistent certificate identity is required, not ad-hoc signing.\n' >&2
  exit 2
fi
# A new build must never erase a previous app or archive.
for destination in "$OUT" "$ARCHIVE" "$ARCHIVE.sha256"; do
  if [ -e "$destination" ] || [ -L "$destination" ]; then
    printf 'Build destination already exists; choose a new output: %s\n' "$destination" >&2
    exit 2
  fi
done
mkdir -p "$OUT/Contents/MacOS" "$OUT/Contents/Resources" "$(dirname "$ARCHIVE")"

cargo build --manifest-path "$ROOT/Cargo.toml" --release --locked -p agrippa-device
cp "$ROOT/target/release/agrippa-device" "$OUT/Contents/MacOS/agrippa-device"

swiftc -O -framework AppKit -framework Security -framework WebKit -framework UserNotifications "$ROOT/native/macos/GuardianMode.swift" "$ROOT/native/macos/ConversationStore.swift" "$ROOT/native/macos/DesktopStore.swift" "$ROOT/native/macos/ManagedConversation.swift" "$ROOT/native/macos/CredentialVault.swift" "$ROOT/native/macos/GuardianApp.swift" "$ROOT/native/macos/HermesHarness.swift" "$ROOT/native/macos/HermesGateway.swift" "$ROOT/native/macos/AgrippaConnection.swift" "$ROOT/native/macos/main.swift" \
  -o "$OUT/Contents/MacOS/Guardian"

cp "$ROOT/native/macos/roman-icon.icns" "$OUT/Contents/Resources/"
cp "$ROOT/native/macos/GuardianUI.html" "$OUT/Contents/Resources/"
cp -R "$ROOT/native/macos/GuardianUI" "$OUT/Contents/Resources/GuardianUI"
python3 -I "$ROOT/scripts/check-ui-resources.py" "$OUT/Contents/Resources" --source "$ROOT/native/macos"

# Ship Guardian's own harness snapshot. The runtime source is first on
# PYTHONPATH, so the venv's former editable-development metadata can never
# resolve to a separately installed or checkout-local Hermes instance.
HARNESS="$OUT/Contents/Resources/GuardianHarness"
mkdir -p "$HARNESS"
# One fixture-tested rsync policy, shared with the post-build source check.
# Retain Python CLI/config helpers, tools, providers, plugins and their resources;
# omit only identified alternate frontends and development/release-only trees.
python3 -I "$ROOT/scripts/bundle-harness-source.py" copy "$ROOT/hermes-agent" "$HARNESS/source"
cp -R "$ROOT/.venvs/hermes-harness" "$HARNESS/venv"
# The development venv was installed editable, which leaves a fallback pointer
# to this checkout.  The app always imports its bundled source, so remove that
# metadata from the copied runtime to make a missing checkout impossible to
# mask during testing or future changes.
find "$HARNESS/venv/lib" -type f \( \
  -name '__editable__.hermes_agent-*.pth' -o \
  -name '__editable___hermes_agent_*_finder.py' \
\) -delete
"$ROOT/.venvs/hermes-harness/bin/python" -I "$ROOT/scripts/bundle-python-runtime.py" "$HARNESS"
cp "$ROOT/native/macos/guardian-harness" "$HARNESS/guardian-harness"
chmod 755 "$HARNESS/guardian-harness"

cat > "$OUT/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Guardian</string>
<key>CFBundleIdentifier</key><string>dev.guardian.desktop</string>
<key>CFBundleName</key><string>Guardian</string>
<key>CFBundleIconFile</key><string>roman-icon.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>CFBundleVersion</key><string>0.1.0</string>
<key>NSMicrophoneUsageDescription</key><string>Guardian uses the microphone for voice-first requests.</string>
<key>NSSpeechRecognitionUsageDescription</key><string>Guardian transcribes voice-first requests on this Mac.</string>
</dict></plist>
PLIST

if [ -n "$SIGNING_IDENTITY" ]; then
  python3 -I "$ROOT/scripts/sign-macos-app.py" "$OUT" --identity "$SIGNING_IDENTITY"
else
  printf 'Development build only: no persistent signature; cross-update Keychain trust is unverified.\n' >&2
fi

ditto -c -k --sequesterRsrc --keepParent "$OUT" "$ARCHIVE"
(cd "$(dirname "$ARCHIVE")" && shasum -a 256 "$(basename "$ARCHIVE")" > "$(basename "$ARCHIVE").sha256")
"$ROOT/scripts/verify-macos-app.sh" "$OUT" "$ARCHIVE"
echo "built $OUT"
echo "archived $ARCHIVE"
echo "checksum $ARCHIVE.sha256"
