#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
APP=${1:-"$ROOT/build/Agrippa.app"}
ARCHIVE=${2:-"$ROOT/build/Agrippa-macos-aarch64.zip"}

test -x "$APP/Contents/MacOS/Agrippa"
test -x "$APP/Contents/MacOS/agrippa-device"
file "$APP/Contents/MacOS/agrippa-device" | grep -q 'Mach-O'
for resource in GuardianUI.html; do
  test -f "$APP/Contents/Resources/$resource"
done
python3 -I "$ROOT/scripts/check-ui-resources.py" "$APP/Contents/Resources"
if [ -f "$APP/Contents/Resources/GuardianUI/terminal.js" ]; then
  HELPER=Contents/Resources/AgrippaRuntime/project-terminal.py
  test -s "$APP/$HELPER" && test ! -L "$APP/$HELPER" || exit 1
  test -x "$APP/Contents/Resources/AgrippaRuntime/python-runtime/bin/python3"
  unzip -p "$ARCHIVE" "$(basename "$APP")/$HELPER" | cmp "$APP/$HELPER" -
fi
plutil -lint "$APP/Contents/Info.plist" >/dev/null
file "$APP/Contents/MacOS/Agrippa" | grep -q 'Mach-O'
unzip -t "$ARCHIVE" >/dev/null
if [ "${AGRIPPA_REQUIRE_SIGNED:-${GUARDIAN_REQUIRE_SIGNED:-0}}" = 1 ] || [ -n "${AGRIPPA_SIGNING_IDENTITY:-${GUARDIAN_SIGNING_IDENTITY:-}}" ]; then
  python3 -I "$ROOT/scripts/sign-macos-app.py" "$APP" --verify --archive "$ARCHIVE"
else
  printf 'Development artifact: persistent application trust not verified.\n' >&2
fi
echo "macOS app verified: $APP"
echo "macOS archive verified: $ARCHIVE"
