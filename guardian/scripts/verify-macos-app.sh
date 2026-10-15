#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
APP=${1:-"$ROOT/build/Guardian.app"}
ARCHIVE=${2:-"$ROOT/build/Guardian-macos-aarch64.zip"}

test -x "$APP/Contents/MacOS/Guardian"
for resource in GuardianUI.html; do
  test -f "$APP/Contents/Resources/$resource"
done
plutil -lint "$APP/Contents/Info.plist" >/dev/null
file "$APP/Contents/MacOS/Guardian" | grep -q 'Mach-O'
unzip -t "$ARCHIVE" >/dev/null
echo "macOS app verified: $APP"
echo "macOS archive verified: $ARCHIVE"
