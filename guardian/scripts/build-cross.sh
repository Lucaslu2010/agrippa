#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
case "${1:-}" in
  windows) target=windows/amd64; helper=agrippa-device.exe ;;
  linux) target=linux/amd64; helper=agrippa-device ;;
  *) printf 'Usage: scripts/build-cross.sh linux|windows [output-directory]\n' >&2; exit 2 ;;
esac
out="${2:-build/cross/$1}"
python3 -B scripts/build-agrippa-go.py device --target "$target" --out "$out/$helper"
if [ "$1" = linux ]; then
  python3 -B scripts/build-agrippa-go.py central --target "$target" --out "$out/agrippa-central"
fi
