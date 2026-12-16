#!/usr/bin/env bash
# Recreate the 0.3.1 Apple silicon Python dependency set without changing the
# developer's existing environment. An optional directory supplies offline wheels.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
target="${AGRIPPA_BUILD_VENV:-$root/.venvs/agrippa-harness}"
python="${AGRIPPA_FRAMEWORK_PYTHON:-python3.13}"
lock="$root/native/macos/requirements-0.3.1.lock"
if [[ -e "$target" || -L "$target" ]]; then
    echo "Keep the existing environment. Set AGRIPPA_BUILD_VENV to a fresh path to rebuild." >&2
    exit 2
fi
if (( $# > 1 )) || { (( $# == 1 )) && [[ ! -d "${1:-}" ]]; }; then
    echo "Usage: scripts/setup-macos-runtime.sh [offline-wheel-directory]" >&2
    exit 2
fi
"$python" -I - <<'PY'
from pathlib import Path
import platform, sqlite3, sys
if platform.system() != "Darwin" or platform.machine() != "arm64" or not (Path(sys.base_prefix) / "Python").is_file():
    raise SystemExit("The 0.3.1 Mac release uses a Python.org framework on Apple silicon.")
if platform.python_version() != "3.13.3" or sqlite3.sqlite_version != "3.49.1":
    raise SystemExit("Use CPython 3.13.3 with SQLite 3.49.1 for the 0.3.1 snapshot fingerprint.")
PY
source_args=(--index-url https://pypi.org/simple)
if (( $# == 1 )); then source_args=(--no-index --find-links "$1"); fi
"$python" -I -m venv --without-pip "$target"
"$python" -I -m pip --isolated --disable-pip-version-check --no-cache-dir --python "$target" \
    install "${source_args[@]}" --only-binary=:all: --require-hashes -r "$lock"
"$target/bin/python" -I -m pip --no-cache-dir check
printf 'Ready: %s\n' "$target"
