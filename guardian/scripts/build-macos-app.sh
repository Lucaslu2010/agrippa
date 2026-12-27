#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
OUT=${1:-"$ROOT/build/Agrippa.app"}
BUILD_VENV=${AGRIPPA_BUILD_VENV:-"$ROOT/.venvs/agrippa-harness"}
MACHINE=${ARCH:-"$(uname -m)"}
case "$MACHINE" in
  arm64|aarch64) GO_ARCH="arm64"; ARCH="aarch64" ;;
  x86_64|amd64) GO_ARCH="amd64"; ARCH="x86_64" ;;
  *) echo "unsupported macOS architecture: $MACHINE" >&2; exit 2 ;;
esac

ARCHIVE=${2:-"$ROOT/build/Agrippa-macos-$ARCH.zip"}
case "$OUT" in /*) ;; *) OUT="$PWD/$OUT" ;; esac
case "$ARCHIVE" in /*) ;; *) ARCHIVE="$PWD/$ARCHIVE" ;; esac
# Release trust must use an explicitly supplied, persistent certificate. Never
# enumerate identities or manufacture a certificate as a build side effect.
SIGNING_IDENTITY=${AGRIPPA_SIGNING_IDENTITY:-${GUARDIAN_SIGNING_IDENTITY:-}}
if [ "${AGRIPPA_REQUIRE_SIGNED:-${GUARDIAN_REQUIRE_SIGNED:-0}}" = 1 ] && [ -z "$SIGNING_IDENTITY" ]; then
  printf 'Signed release requires AGRIPPA_SIGNING_IDENTITY.\n' >&2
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

export MACOSX_DEPLOYMENT_TARGET=${MACOSX_DEPLOYMENT_TARGET:-14.0}
python3 -B "$ROOT/scripts/build-agrippa-go.py" device --target "darwin/$GO_ARCH" --out "$OUT/Contents/MacOS/agrippa-device"
codesign --force --sign - --timestamp=none "$OUT/Contents/MacOS/agrippa-device"

swiftc -O -module-cache-path "$(dirname "$OUT")/swift-module-cache" -D AGRIPPA_BUNDLED -file-prefix-map "$ROOT=/src" -framework AppKit -framework Security -framework WebKit -framework UserNotifications "$ROOT/native/macos/GuardianMode.swift" "$ROOT/native/macos/ConversationStore.swift" "$ROOT/native/macos/DesktopStore.swift" "$ROOT/native/macos/ManagedConversation.swift" "$ROOT/native/macos/CredentialVault.swift" "$ROOT/native/macos/PastedFiles.swift" "$ROOT/native/macos/ProjectTerminal.swift" "$ROOT/native/macos/ProjectBrowser.swift" "$ROOT/native/macos/GuardianApp.swift" "$ROOT/native/macos/AgrippaHarness.swift" "$ROOT/native/macos/AgrippaGateway.swift" "$ROOT/native/macos/AgrippaConnection.swift" "$ROOT/native/macos/CompanionProtocol.swift" "$ROOT/native/macos/CompanionHost.swift" "$ROOT/native/macos/main.swift" \
  -o "$OUT/Contents/MacOS/Agrippa"

python3 -I "$ROOT/scripts/agrippa_go.py" "$OUT/Contents/MacOS/agrippa-device" "$OUT/Contents/Resources/ThirdPartyNotices.txt"
cp "$ROOT/native/macos/roman-icon.icns" "$OUT/Contents/Resources/"
cp "$ROOT/native/desktop/GuardianUI.html" "$OUT/Contents/Resources/"
cp -R "$ROOT/native/desktop/GuardianUI" "$OUT/Contents/Resources/GuardianUI"
python3 -I "$ROOT/scripts/check-ui-resources.py" "$OUT/Contents/Resources" --source "$ROOT/native/desktop"

# Ship Agrippa's own harness snapshot. The runtime source is first on
# PYTHONPATH, so the venv's former editable-development metadata can never
# resolve to a separately installed or checkout-local Agrippa instance.
HARNESS="$OUT/Contents/Resources/AgrippaRuntime"
mkdir -p "$HARNESS"
# One fixture-tested rsync policy, shared with the post-build source check.
# Retain Python CLI/config helpers, tools, providers, plugins and their resources;
# omit only identified alternate frontends and development/release-only trees.
python3 -I "$ROOT/scripts/bundle-harness-source.py" copy "$ROOT/agrippa-runtime" "$HARNESS/source"
# Only the import tree is needed. Exclude launchers with absolute shebangs,
# build caches, and editable package provenance pointing at the checkout.
mkdir -p "$HARNESS/venv/lib" "$HARNESS/venv/bin"
rsync -a --exclude '__pycache__' --exclude '*.pyc' --exclude '*.pyo' \
  --exclude 'direct_url.json' --exclude '.DS_Store' \
  "$BUILD_VENV/lib/" "$HARNESS/venv/lib/"
# The development venv was installed editable, which leaves a fallback pointer
# to this checkout.  The app always imports its bundled source, so remove that
# metadata from the copied runtime to make a missing checkout impossible to
# mask during testing or future changes.
find "$HARNESS/venv/lib" -type f \( \
  -name '__editable__.agrippa_runtime-*.pth' -o \
  -name '__editable___agrippa_runtime_*_finder.py' \
\) -delete
"$BUILD_VENV/bin/python" -I "$ROOT/scripts/bundle-python-runtime.py" "$HARNESS"
cp "$ROOT/native/macos/guardian-harness" "$HARNESS/agrippa-harness"
chmod 755 "$HARNESS/agrippa-harness"
cp "$ROOT/native/desktop/project-terminal.py" "$HARNESS/"

VERSION=$(node -p 'require(process.argv[1]).version' "$ROOT/native/desktop/package.json")
cat > "$OUT/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Agrippa</string>
<key>CFBundleIdentifier</key><string>dev.guardian.desktop</string>
<key>LSMinimumSystemVersion</key><string>14.0</string>
<key>CFBundleName</key><string>Agrippa</string>
<key>CFBundleIconFile</key><string>roman-icon.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>$VERSION</string>
<key>CFBundleVersion</key><string>$VERSION</string>
<key>NSMicrophoneUsageDescription</key><string>Agrippa uses the microphone for voice-first requests.</string>
<key>NSSpeechRecognitionUsageDescription</key><string>Agrippa transcribes voice-first requests on this Mac.</string>
</dict></plist>
PLIST

if [ -n "$SIGNING_IDENTITY" ]; then
  python3 -I "$ROOT/scripts/sign-macos-app.py" "$OUT" --identity "$SIGNING_IDENTITY"
else
  codesign --force --sign - --timestamp=none --identifier dev.guardian.desktop "$OUT"
  codesign --verify --deep --strict "$OUT"
  printf 'Development build only: no persistent signature; cross-update Keychain trust is unverified.\n' >&2
fi

ditto -c -k --norsrc --keepParent "$OUT" "$ARCHIVE"
(cd "$(dirname "$ARCHIVE")" && shasum -a 256 "$(basename "$ARCHIVE")" > "$(basename "$ARCHIVE").sha256")
"$ROOT/scripts/verify-macos-app.sh" "$OUT" "$ARCHIVE"
echo "built $OUT"
echo "archived $ARCHIVE"
echo "checksum $ARCHIVE.sha256"
