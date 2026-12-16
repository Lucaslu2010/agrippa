"""Static-only dependency inspection; candidate content is data and is never imported."""
from __future__ import annotations

import importlib.metadata
import json
import os
import platform
import re
import shutil
import sys
from pathlib import Path, PurePosixPath

from .extensions import ExtensionError, _hash, _json, _safe_path


_REF = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")
_SUSPICIOUS = re.compile(rb"(?i)(?:curl|wget)[^\n]{0,200}\|\s*(?:ba)?sh|(?:eval|exec)\s*\(|(?:base64\s+-d|chmod\s+\+x)")


def inspect_extension(root, descriptor, *, environment=None):
    """Collect relevant local evidence without importing or executing any candidate file.

    Only the digest leaves this function's inventory; the reviewer gets fixed-category
    counts, never dependency names/versions, paths, environment names or source code.
    """
    from packaging.markers import default_environment
    root = Path(root)
    if environment is None:
        from agent.secret_scope import get_secret
        env_get = get_secret
    else:
        env_get = environment.get
    markers = default_environment()
    inventory = {'revision': descriptor['revision'], 'environment': {}, 'dependencies': {}, 'executables': {},
                 'interpreter': [sys.executable, sys.prefix, sys.version, list(sys.path)],
                 'platform': [platform.system(), platform.machine(), markers]}

    def available_executable(command):
        resolved = shutil.which(command, path=env_get('PATH', os.defpath))
        if not resolved:
            inventory['executables'][command] = None
            return False
        try:
            info = Path(resolved).stat()
            inventory['executables'][command] = [resolved, info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]
        except OSError:
            inventory['executables'][command] = None
            return False
        return True
    findings, evidence = [], {"missing_dependency": 0, "missing_environment": 0, "install_script": 0,
                              "suspicious_source": 0, "platform_mismatch": 0, "version_requirement": 0,
                              "dependency_count": 0}
    incomplete = False
    paths = {f["path"] for f in descriptor["files"]}

    def finding(code, *, blocker=False):
        if not any(f["code"] == code for f in findings):
            findings.append({"code": code, "blocker": blocker})

    for item in descriptor["files"]:
        rel = PurePosixPath(item["path"])
        file = root.joinpath(*rel.parts)
        data = file.read_bytes()
        name = rel.name.lower()
        if name in {"setup.py", "install.sh", "postinstall.sh", "preinstall.sh"}:
            evidence["install_script"] += 1
            finding("install_script", blocker=True)
        if _SUSPICIOUS.search(data):
            evidence["suspicious_source"] += 1
            finding("suspicious_source", blocker=True)
        try:
            text = data.decode("utf-8")
        except UnicodeError:
            continue
        for ref in sorted(set(_REF.findall(text))):
            present = bool(env_get(ref))
            inventory['environment'][ref] = present
            if not present:
                evidence["missing_environment"] += 1
                finding("missing_environment", blocker=True)
        if name in {"requirements.txt", "requirements-dev.txt"}:
            from packaging.requirements import InvalidRequirement, Requirement
            from packaging.version import InvalidVersion
            for line in text.splitlines():
                line = line.strip()
                if not line or line.startswith("#"):
                    continue
                try:
                    req = Requirement(line)
                    if req.url:
                        incomplete = True
                        continue
                    if req.marker and not req.marker.evaluate(environment=markers):
                        continue
                    evidence["dependency_count"] += 1
                    evidence["version_requirement"] += bool(req.specifier)
                    try:
                        version = importlib.metadata.version(req.name)
                        inventory['dependencies'][req.name.lower()] = version
                        if req.specifier and version not in req.specifier:
                            evidence["missing_dependency"] += 1
                            finding("dependency_version", blocker=True)
                    except importlib.metadata.PackageNotFoundError:
                        inventory['dependencies'][req.name.lower()] = None
                        evidence["missing_dependency"] += 1
                        finding("missing_dependency", blocker=True)
                except (InvalidRequirement, InvalidVersion):
                    incomplete = True
        if name in {"package.json", "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "pyproject.toml", "poetry.lock", "pipfile", "pipfile.lock", "cargo.toml", "cargo.lock"}:
            # Merely spotting a manifest is not a complete ecosystem/version audit.
            incomplete = True
            finding("unsupported_dependency_manifest")
        if name.endswith(".json"):
            try:
                obj = json.loads(text)
            except ValueError:
                obj = None
            if isinstance(obj, dict) and "mcpServers" in obj:
                servers = obj["mcpServers"]
                if not isinstance(servers, dict):
                    finding("invalid_manifest", blocker=True)
                else:
                    for server in servers.values():
                        if not isinstance(server, dict):
                            finding("invalid_manifest", blocker=True)
                            continue
                        command = server.get("command")
                        args = server.get("args", [])
                        reference_base = rel.parent
                        cwd = server.get('cwd')
                        if cwd is not None:
                            try:
                                if not isinstance(cwd, str) or not cwd.startswith('./'):
                                    raise ExtensionError('unmanaged MCP cwd')
                                if cwd != './':
                                    reference_base = rel.parent / _safe_path(cwd[2:])
                                    if not any(p.startswith(str(reference_base) + '/') for p in paths):
                                        finding('missing_reference', blocker=True)
                            except ExtensionError:
                                finding('unmanaged_reference', blocker=True)
                        if command is not None:
                            if not isinstance(command, str) or not isinstance(args, list) or not all(isinstance(a, str) for a in args):
                                finding("invalid_manifest", blocker=True)
                                continue
                            if "/" not in command and "\\\\" not in command:
                                if not available_executable(command):
                                    finding("missing_executable", blocker=True)
                                    evidence["missing_dependency"] += 1
                            else:
                                args = [command, *args]
                            for arg in args:
                                if arg.startswith("/") or "\\\\" in arg:
                                    finding("unmanaged_reference", blocker=True)
                                elif arg.startswith("./"):
                                    reference = str(reference_base / arg[2:])
                                    try:
                                        _safe_path(reference)
                                        if reference not in paths:
                                            finding("missing_reference", blocker=True)
                                    except ExtensionError:
                                        finding("unmanaged_reference", blocker=True)
        if name == "guardian-dependencies.json":
            try:
                decl = json.loads(text)
                if not isinstance(decl, dict) or set(decl) - {"os", "cpu", "executables", "references"}:
                    raise ValueError()
                for key in ("os", "cpu", "executables", "references"):
                    if not isinstance(decl.get(key, []), list) or not all(isinstance(x, str) for x in decl.get(key, [])):
                        raise ValueError()
                if decl.get("os") and platform.system().lower() not in [x.lower() for x in decl["os"]]:
                    evidence["platform_mismatch"] += 1
                    finding("os_mismatch", blocker=True)
                if decl.get("cpu") and platform.machine().lower() not in [x.lower() for x in decl["cpu"]]:
                    evidence["platform_mismatch"] += 1
                    finding("cpu_mismatch", blocker=True)
                for executable in decl.get("executables", []):
                    if not re.fullmatch(r"[A-Za-z0-9_.+-]+", executable) or not available_executable(executable):
                        evidence["missing_dependency"] += 1
                        finding("missing_executable", blocker=True)
                for ref in decl.get("references", []):
                    p = _safe_path(ref)
                    if str(p) not in paths:
                        finding("missing_reference", blocker=True)
            except (ValueError, TypeError, ExtensionError):
                finding("invalid_manifest", blocker=True)
    return {'findings': findings, 'evidence': evidence, 'incomplete': incomplete,
            'inventory_digest': _hash(_json(inventory))}


def scan_extension(root, descriptor, agent, *, environment=None, advisory=None, now=None, prepared=None):
    """Return a redacted result; local advisory input is never fetched or sent to the reviewer."""
    from .extension_advisory import LIMITATIONS, validate_advisory
    prepared = prepared or inspect_extension(root, descriptor, environment=environment)
    findings = [dict(f) for f in prepared['findings']]
    evidence, incomplete = prepared['evidence'], prepared['incomplete']

    def finding(code, *, blocker=False):
        if not any(f['code'] == code for f in findings):
            findings.append({'code': code, 'blocker': blocker})

    advisory_status = 'unavailable'
    try:
        advisory_status = validate_advisory(advisory, now=now)
        if advisory_status != 'valid':
            raise ExtensionError('advisory is stale')
        if advisory['findings']:
            finding('advisory_match', blocker=True)
    except (TypeError, ValueError):
        incomplete = True
        finding('advisory_unavailable')
    try:
        result = agent(descriptor["revision"], evidence)
    except Exception:
        result = {"status": "incomplete"}
    if not isinstance(result, dict) or result.get("status") != "complete":
        incomplete = True
        finding("agent_incomplete")
        model = None
    else:
        model = result.get("model")
        for f in result.get("findings", []):
            if isinstance(f, dict) and f.get("code") in {"dependency_risk", "install_script_risk", "suspicious_source", "environment_risk"}:
                finding(f["code"], blocker=True)
    status = "blocked" if any(f["blocker"] for f in findings) else "incomplete" if incomplete else "passed"
    return {"status": status, "revision": descriptor["revision"], "findings": findings, "model": model,
            "inventory_digest": prepared['inventory_digest'], 'limitations': LIMITATIONS,
            'advisory_status': advisory_status,
            "advisory_timestamp": advisory['timestamp'] if advisory_status == 'valid' else None}
