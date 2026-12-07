#!/usr/bin/env python3
"""Offline check of the explicitly investigated Rust security patch baselines.

This is not a comprehensive advisory scanner. Reads only Cargo.lock; no network,
project metadata upload, source, credentials, or private package publication.
"""
import argparse
import json
from pathlib import Path
import re
import tomllib

BASELINES = {
    "rustls": {"minimum": (0, 23, 46), "advisories": ["RUSTSEC-2026-0285", "RUSTSEC-2026-0346", "RUSTSEC-2026-0348", "RUSTSEC-2026-0349"]},
    "rustls-webpki": {"minimum": (0, 103, 16), "advisories": ["RUSTSEC-2026-0382"]},
    "webpki-roots": {"minimum": (1, 0, 10), "advisories": ["RUSTSEC-2026-0381"]},
    "tokio": {"minimum": (1, 53, 3), "advisories": ["RUSTSEC-2026-0386"]},
    "url": {"minimum": (2, 5, 9), "advisories": ["RUSTSEC-2026-0592"]},
    "libsqlite3-sys": {"minimum": (0, 39, 0), "advisories": ["RUSTSEC-2026-0459"]},
    "crypto-bigint": {"minimum": (0, 7, 9), "advisories": ["RUSTSEC-2026-0387"]},
}


def version(value):
    match = re.fullmatch(r"(\d+)\.(\d+)\.(\d+)(?:\+[^ ]+)?", value)
    if not match:
        return None
    return tuple(map(int, match.groups()))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--lock", type=Path, default=Path(__file__).resolve().parents[1] / "Cargo.lock")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    packages = tomllib.loads(args.lock.read_text())["package"]
    checks = []
    for name, policy in BASELINES.items():
        entries = [p for p in packages if p["name"] == name and p.get("source", "").startswith("registry+")]
        if not entries:
            checks.append({"package": name, "passed": False, "reason": "expected dependency missing"})
        for p in entries:
            actual = version(p["version"])
            minimum = policy["minimum"]
            # The maintained 0.26 compatibility wrapper has its own fixed floor.
            if name == "webpki-roots" and actual and actual[:2] == (0, 26):
                minimum = (0, 26, 11)
            checks.append({"package": name, "version": p["version"], "minimum": ".".join(map(str, minimum)),
                           "passed": actual is not None and actual >= minimum, "advisories": policy["advisories"]})
    result = {"scope": "investigated registry-package patch floors, not a complete vulnerability scan",
              "passed": all(c["passed"] for c in checks), "checks": checks}
    text = json.dumps(result, indent=2) + "\n"
    if args.output:
        args.output.write_text(text)
    print(text, end="")
    raise SystemExit(0 if result["passed"] else 1)


if __name__ == "__main__":
    main()
