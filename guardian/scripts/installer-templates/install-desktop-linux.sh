#!/bin/sh
# Self-contained installer. The release builder appends the verified archive.
set -eu
umask 077
case "$(uname -s)/$(uname -m)" in
  Linux/x86_64) ;;
  *) printf '%s\n' 'This installer requires Linux x64.' >&2; exit 1 ;;
esac
data=${XDG_DATA_HOME:-"$HOME/.local/share"}
case $data in
  /*) ;;
  *) printf '%s\n' 'XDG_DATA_HOME must be an absolute path.' >&2; exit 1 ;;
esac
root="$data/agrippa-desktop"
mkdir -p -- "$root/releases" "$data/applications"
stage=$(mktemp -d "$root/.install.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
line=$(awk '/^__AGRIPPA_PAYLOAD__$/{print NR+1;exit}' "$0")
test -n "$line"
tail -n "+$line" "$0" > "$stage/payload.tar.gz"
printf '%s  %s\n' '@PAYLOAD_SHA256@' "$stage/payload.tar.gz" | sha256sum -c --status
tar -xzf "$stage/payload.tar.gz" --no-same-owner -C "$stage"
test -x "$stage/Agrippa/agrippa"
test -x "$stage/Agrippa/agrippa-cli"
test -f "$stage/Agrippa/resources/app/host/heartbeat.cjs"
# Each install gets its own path. A failed extraction cannot replace 'current'.
release=$(mktemp -d "$root/releases/@VERSION@.XXXXXXXX")
mv -- "$stage/Agrippa" "$release/app"
ln -s -- "$release/app" "$stage/current"
mv -Tf -- "$stage/current" "$root/current"
escaped=$(printf '%s\n' "$root/current/agrippa" | sed 's/[%]/%%/g; s/["\\`$]/\\&/g')
cat > "$stage/agrippa.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=Agrippa
Exec="$escaped"
Terminal=false
Categories=Utility;
EOF
mv -f -- "$stage/agrippa.desktop" "$data/applications/agrippa.desktop"
printf 'Installed Agrippa @VERSION@. Open Agrippa from your applications menu or run "%s".\n' "$root/current/agrippa"
exit 0
__AGRIPPA_PAYLOAD__
