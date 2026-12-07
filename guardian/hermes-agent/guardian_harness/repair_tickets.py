"""Private, account-bound immutable findings and idempotent repair session mapping."""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import stat
from pathlib import Path


_CODES = {"missing_environment", "install_script", "suspicious_source", "dependency_version", "missing_dependency",
          "os_mismatch", "cpu_mismatch", "missing_executable", "missing_reference", "invalid_manifest",
          "advisory_match", "advisory_unavailable", "agent_incomplete", "dependency_risk", "install_script_risk", "environment_risk",
          "unsupported_dependency_manifest", "unmanaged_reference"}


class RepairTicketStore:
    def __init__(self, path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._check_parent()
        try:
            fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_NOFOLLOW", 0), 0o600)
        except FileExistsError:
            self._check_file()
        else:
            os.close(fd)
        with self._connect() as db:
            db.execute("CREATE TABLE IF NOT EXISTS tickets (id TEXT PRIMARY KEY, account TEXT NOT NULL, device TEXT NOT NULL, revision TEXT NOT NULL, component TEXT NOT NULL, code TEXT NOT NULL, session_id TEXT)")

    def _check_parent(self):
        info = self.path.parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077:
            raise PermissionError("ticket directory must be private and owned by the current user")

    def _check_file(self):
        info = self.path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) & 0o077:
            raise PermissionError("ticket database must be a private, owned regular file")
        return info

    def _connect(self):
        self._check_parent()
        before = self._check_file()
        db = sqlite3.connect(self.path, timeout=30)
        try:
            after = self._check_file()
            if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
                raise PermissionError("ticket database changed during open")
        except Exception:
            db.close()
            raise
        return db

    def list(self, account_id, device_id):
        """Return only redacted metadata belonging to this account and device."""
        with self._connect() as db:
            rows = db.execute("SELECT id, revision, component, device, code, session_id FROM tickets WHERE account=? AND device=? ORDER BY id", (account_id, device_id)).fetchall()
        return [{"ticket_id": ticket, "title": "Extension dependency issue", "revision": revision,
                 "component": component, "device_id": device,
                 "status": "repair_started" if session_id else "open",
                 "summary": code.replace("_", " "), "repair_session_id": session_id}
                for ticket, revision, component, device, code, session_id in rows]

    def create(self, *, account_id, device_id, revision, component, finding):
        if not all(isinstance(s, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", s) for s in (account_id, device_id, component)) or not re.fullmatch(r"[0-9a-f]{64}", revision) or finding not in _CODES:
            raise ValueError("invalid ticket fields")
        payload = [account_id, device_id, revision, component, finding]
        ticket_id = hashlib.sha256(json.dumps(payload, separators=(",", ":")).encode()).hexdigest()
        with self._connect() as db:
            db.execute("INSERT OR IGNORE INTO tickets(id,account,device,revision,component,code) VALUES(?,?,?,?,?,?)", (ticket_id, *payload))
        return ticket_id

    def resolve(self, ticket_id, *, account_id, component_roots, open_session):
        """open_session(seed) must idempotently create/open seed['session_id'] with normal permissions."""
        with self._connect() as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT account,device,revision,component,code,session_id FROM tickets WHERE id=?", (ticket_id,)).fetchone()
            if row is None or row[0] != account_id:
                raise PermissionError("ticket unavailable for account")
            account, device, revision, component, code, session_id = row
            cwd = component_roots.get(component)
            if cwd is None or not Path(cwd).is_absolute() or not Path(cwd).is_dir():
                raise ValueError("component root unavailable")
            session_id = session_id or "guardian-repair-" + ticket_id
            seed = {"session_id": session_id, "account_id": account, "device_id": device,
                    "component": component, "cwd": str(Path(cwd).resolve()),
                    "prompt": f"Inspect the {component} extension revision {revision}. Finding: {code}. Review and repair using normal permissions; publish a new revision for a fresh scan.",
                    "skip_memory": True, "skip_context_files": True, "parent_session_id": None}
            open_session(seed)
            db.execute("UPDATE tickets SET session_id=? WHERE id=? AND session_id IS NULL", (session_id, ticket_id))
            return seed
