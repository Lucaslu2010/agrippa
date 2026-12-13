#!/bin/sh
# Optional cross-build of the device CLI/helper and Linux service. Native builders use cargo directly.
# Requires the corresponding rustup target and Zig 0.14.1 (ZIG=/absolute/path).
set -eu
cd "$(dirname "$0")/.."
tools="${AGRIPPA_CROSS_TOOLS:-$PWD/build/cross-tools}"
export ZIG=${ZIG:-$(command -v zig || true)}
if [ ! -x "$ZIG" ]; then printf '%s\n' 'Set ZIG to the path of Zig 0.14.1.' >&2; exit 2; fi
export ZIG_GLOBAL_CACHE_DIR="$tools/zig-cache"
mkdir -p "$tools"
cat > "$tools/zig-ar" <<'EOF'
#!/bin/sh
exec "$ZIG" ar "$@"
EOF
cat > "$tools/linux-cc" <<'EOF'
#!/bin/sh
for arg in "$@"; do
    shift
    case "$arg" in --target=*) ;; *) set -- "$@" "$arg";; esac
done
exec "$ZIG" cc -target x86_64-linux-musl "$@"
EOF
cat > "$tools/windows-cc" <<'EOF'
#!/usr/bin/env python3
# Zig supplies its CRT. Rust's Windows import archives are bundled by Cargo.
import os
from pathlib import Path
import sys
args = sys.argv[1:]
roots = [Path(value[2:]) for value in args if value.startswith("-L")]
roots.extend(Path(args[i+1]) for i, value in enumerate(args[:-1]) if value == "-L")
filtered = []
for arg in args:
    if arg.startswith("--target=") or arg in ("-lmsvcrt", "-lgcc", "-lgcc_eh", "-l:libpthread.a"):
        continue
    if arg.startswith(("-lwinapi_", "-lwindows.")):
        archive = "lib" + arg[2:] + ".a"
        arg = next((str(root / archive) for root in roots if (root / archive).is_file()), arg)
    filtered.append(arg)
if "-c" not in filtered:
    filtered += ["-lunwind"]
zig = os.environ["ZIG"]
os.execv(zig, [zig, "cc", "-target", "x86_64-windows-gnu", *filtered])
EOF
chmod +x "$tools/zig-ar" "$tools/linux-cc" "$tools/windows-cc"
export CARGO_PROFILE_RELEASE_STRIP=symbols
# Keep local paths out of panic locations and build metadata in public binaries.
export RUSTFLAGS="${RUSTFLAGS:-} --remap-path-prefix=$HOME=/build"
export CFLAGS_x86_64_unknown_linux_musl="-ffile-prefix-map=$HOME=/build"
export CFLAGS_x86_64_pc_windows_gnu="-ffile-prefix-map=$HOME=/build"
case "$1" in
  linux)
    export CC_x86_64_unknown_linux_musl="$tools/linux-cc"
    export AR_x86_64_unknown_linux_musl="$tools/zig-ar"
    export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
    set -- --target x86_64-unknown-linux-musl -p agrippa-central -p agrippa-device
    ;;
  windows)
    cat > "$tools/x86_64-w64-mingw32-dlltool" <<'EOF'
#!/bin/sh
exec "$ZIG" dlltool "$@"
EOF
    chmod +x "$tools/x86_64-w64-mingw32-dlltool"
    export PATH="$tools:$PATH"
    export CC_x86_64_pc_windows_gnu="$tools/windows-cc"
    export AR_x86_64_pc_windows_gnu="$tools/zig-ar"
    export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER="$tools/windows-cc"
    set -- --target x86_64-pc-windows-gnu -p agrippa-device
    ;;
  *) echo 'Usage: scripts/build-cross.sh linux|windows' >&2; exit 2;;
esac
if [ "${CROSS_TESTS:-0}" = 1 ]; then
    exec cargo test --no-run --release --locked --jobs 4 "$@"
fi
exec cargo build --release --locked --jobs 4 "$@"
