"""Build a self-contained Agrippa runtime on any desktop, without a target interpreter."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[1]
DESKTOP = ROOT / "native/desktop"
LOCKS = DESKTOP / "locks"
INPUTS = json.loads((LOCKS / "artifacts.json").read_text())
PLATFORMS = ("windows", "linux")


def digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def artifact(cache, prefix, platform, offline):
    matches = [f for f in INPUTS if f.startswith(prefix) and platform in f]
    if len(matches) != 1:
        raise ValueError("Expected exactly one locked artifact")
    name, = matches
    url, expected = INPUTS[name]
    cache.mkdir(parents=True, exist_ok=True)
    file = cache / name
    if not file.is_file() and not offline:
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            partial = Path(tmp) / name
            subprocess.run(["curl", "--proto", "=https", "--proto-redir", "=https", "-fLSs", "--retry", "3",
                            "--connect-timeout", "30", "--max-time", "1200", "-o", str(partial), url], check=True)
            if digest(partial) != expected:
                raise ValueError("Unexpected download hash for " + name)
            partial.replace(file)
    if not file.is_file() or file.is_symlink() or digest(file) != expected:
        raise ValueError("Missing or mismatched build input: " + name)
    return file


def wheels(cache, platform, output, offline):
    folder = cache / platform
    folder.mkdir(parents=True, exist_ok=True)
    tags = (["win_amd64"] if platform == "windows" else
            [f"manylinux_2_{n}_x86_64" for n in range(28, 4, -1)] +
            ["manylinux2014_x86_64", "manylinux2010_x86_64", "manylinux1_x86_64"])
    pip = [sys.executable, "-I", "-m", "pip", "--isolated", "--disable-pip-version-check", "--no-cache-dir"]
    options = ["--only-binary=:all:", "--no-deps", "--require-hashes", "--implementation", "cp",
               "--abi", "cp313", "--python-version", "3.13.18", "-r", LOCKS / f"{platform}-x64.lock"]
    for tag in tags:
        options.extend(["--platform", tag])
    if not offline:
        subprocess.run([*pip, "download", "--index-url", "https://pypi.org/simple", "--dest", folder,
                        "--timeout", "90", "--retries", "5", *options], check=True)
    subprocess.run([*pip, "install", "--no-index", "--no-compile", "--find-links", folder,
                    "--target", output, *options], check=True)
    # pip's entry points contain the build interpreter path. Only module imports
    # are shipped. Applications and tools are started by the bundled interpreter.
    for directory in ("bin", "Scripts"):
        path = output / directory
        if path.is_dir():
            shutil.rmtree(path)
    for path in output.rglob("direct_url.json"):
        path.unlink()
    for rel in ("certifi/cacert.pem", "openai/__init__.py", "anthropic/__init__.py",
                "docstring_parser/__init__.py", "starlette/applications.py"):
        if not (output / rel).is_file():
            raise ValueError(f"Missing dependency {rel}")


def source(output):
    subprocess.run([sys.executable, "-I", ROOT / "scripts/bundle-harness-source.py",
                    "copy", ROOT / "agrippa-runtime", output], check=True)
    for path in output.rglob('*'):
        if path.is_symlink() or (not path.is_file() and not path.is_dir()):
            raise ValueError("Runtime sources must be portable regular files: " + str(path))
    for script in ("launch.py", "project-terminal.py"):
        shutil.copyfile(DESKTOP / script, output.parent / script)


def build(output, platform, cache, offline=False):
    target = "pc-windows" if platform == "windows" else "unknown-linux"
    archive = artifact(cache, "cpython-", target, offline)
    output.mkdir(parents=True)
    with tarfile.open(archive, "r:gz") as bundle:
        # The optional terminal database contains case-only aliases (on a
        # case-insensitive build volume they turn into self links). A desktop
        # uses the OS terminal database and never imports it as Python code.
        entries = (m for m in bundle if not m.name.startswith("python/share/terminfo"))
        bundle.extractall(output, members=entries, filter="data")
    python = output / "python" / ("python.exe" if platform == "windows" else "bin/python3.13")
    if not python.is_file():
        raise ValueError("Missing standalone Python")
    for cache_dir in list((output / 'python').rglob('__pycache__')):
        shutil.rmtree(cache_dir)
    for provenance in (output / 'python').rglob('direct_url.json'):
        provenance.unlink()
    wheels(cache, platform, output / 'packages', offline)
    source(output / 'source')
    print(f"Prepared {platform} x64 Python and Agrippa runtime in {output}")


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("platform", choices=PLATFORMS)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--cache", type=Path, default=ROOT / 'build/downloads-cache')
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    build(args.out.resolve(), args.platform, args.cache.resolve(), args.offline)
