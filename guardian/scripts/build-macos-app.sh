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

rm -rf "$OUT"
mkdir -p "$OUT/Contents/MacOS" "$OUT/Contents/Resources"

swiftc -O -framework AppKit -framework Security -framework WebKit "$ROOT/native/macos/GuardianApp.swift" "$ROOT/native/macos/HermesHarness.swift" "$ROOT/native/macos/HermesGateway.swift" "$ROOT/native/macos/main.swift" \
  -o "$OUT/Contents/MacOS/Guardian"

cp "$ROOT/native/macos/GuardianUI.html" "$OUT/Contents/Resources/"

# Ship Guardian's own harness snapshot. The runtime source is first on
# PYTHONPATH, so the venv's former editable-development metadata can never
# resolve to a separately installed or checkout-local Hermes instance.
HARNESS="$OUT/Contents/Resources/GuardianHarness"
mkdir -p "$HARNESS"
rsync -a \
  --exclude '.git' \
  --exclude 'node_modules' \
  --exclude 'tests' \
  --exclude 'tests-js' \
  --exclude 'website' \
  --exclude 'apps' \
  --exclude '.venv' \
  --exclude '__pycache__' \
  "$ROOT/hermes-agent/" "$HARNESS/source/"
cp -R "$ROOT/.venvs/hermes-harness" "$HARNESS/venv"
# The development venv was installed editable, which leaves a fallback pointer
# to this checkout.  The app always imports its bundled source, so remove that
# metadata from the copied runtime to make a missing checkout impossible to
# mask during testing or future changes.
find "$HARNESS/venv/lib" -type f \( \
  -name '__editable__.hermes_agent-*.pth' -o \
  -name '__editable___hermes_agent_*_finder.py' \
\) -delete
cp "$ROOT/native/macos/guardian-harness" "$HARNESS/guardian-harness"
chmod 755 "$HARNESS/guardian-harness"

cat > "$OUT/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>Guardian</string>
<key>CFBundleIdentifier</key><string>dev.guardian.desktop</string>
<key>CFBundleName</key><string>Guardian</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>0.1.0</string>
<key>CFBundleVersion</key><string>0.1.0</string>
<key>NSMicrophoneUsageDescription</key><string>Guardian uses the microphone for voice-first requests.</string>
<key>NSSpeechRecognitionUsageDescription</key><string>Guardian transcribes voice-first requests on this Mac.</string>
</dict></plist>
PLIST

ARCHIVE="$ROOT/build/Guardian-macos-$ARCH.zip"
rm -f "$ARCHIVE"
ditto -c -k --sequesterRsrc --keepParent "$OUT" "$ARCHIVE"
(cd "$ROOT/build" && shasum -a 256 "Guardian-macos-$ARCH.zip" > "Guardian-macos-$ARCH.zip.sha256")
"$ROOT/scripts/verify-macos-app.sh" "$OUT" "$ARCHIVE"
echo "built $OUT"
echo "archived $ARCHIVE"
echo "checksum $ARCHIVE.sha256"
