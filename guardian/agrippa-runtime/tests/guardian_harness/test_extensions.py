import json
from pathlib import Path

import pytest

from guardian_harness.extensions import ExtensionError, ExtensionRegistry, _hash, _json
from guardian_harness.repair_tickets import RepairTicketStore


class Blocks:
    def __init__(self):
        self.data = {}

    def put(self, data):
        key = _hash(data)
        self.data[key] = data
        return key

    def get(self, key):
        return self.data[key]


def test_capture_stage_activation_and_old_version(tmp_path):
    root = tmp_path / "source"
    root.mkdir()
    p = root / "SKILL.md"
    p.write_text("first")
    p.chmod(0o755)
    registry = ExtensionRegistry({"skills": root}, Blocks(), tmp_path / "state", "dev", "acct")
    one = registry.capture()
    staged = registry.stage(one)
    assert (staged / "skills" / "SKILL.md").read_text() == "first"
    assert registry.scan(one["revision"], lambda *_: {"status": "passed"})["status"] == "passed"
    registry.activate(one["revision"], expected_local_revision=one["revision"])
    p.write_text("second")
    two = registry.capture()
    registry.stage(two)
    assert registry.scan(two["revision"], lambda *_: {"status": "incomplete"})["status"] == "incomplete"
    with pytest.raises(ExtensionError):
        registry.activate(two["revision"], expected_local_revision=two["revision"])
    assert json.loads((tmp_path / "state" / "active.json").read_text())["revision"] == one["revision"]
    assert (staged / "skills" / "SKILL.md").read_text() == "first"


def test_apply_passed_revision_conflict_and_idempotence(tmp_path):
    store = Blocks()
    source = tmp_path / "source"; source.mkdir()
    remote_skills = source / "skills"; remote_skills.mkdir()
    remote_plugins = source / "plugins"; remote_plugins.mkdir()
    (remote_skills / "SKILL.md").write_bytes(b"new skill")
    (remote_plugins / "entry.py").write_bytes(b"new plugin")
    (remote_plugins / "entry.py").chmod(0o751)
    sender = ExtensionRegistry({"skills": remote_skills, "plugins": remote_plugins}, store, tmp_path / "sender", "a", "account")
    descriptor = sender.capture()
    local = tmp_path / "local"; local.mkdir()
    skills = local / "skills"; skills.mkdir(mode=0o755)
    plugins = local / "plugins"; plugins.mkdir(mode=0o755)
    (skills / "old.md").write_text("old skill")
    (plugins / "old.py").write_text("old plugin")
    receiver = ExtensionRegistry({"skills": skills, "plugins": plugins}, store, tmp_path / "receiver", "b", "account")
    old = receiver.capture()["revision"]
    receiver.stage(descriptor)
    with pytest.raises(ExtensionError):
        receiver.activate(descriptor["revision"], expected_local_revision=old)
    assert (skills / "old.md").read_text() == "old skill"
    receiver.scan(descriptor["revision"], lambda *_: {"status": "passed"})
    (skills / "old.md").write_text("local edit")
    with pytest.raises(ExtensionError):
        receiver.activate(descriptor["revision"], expected_local_revision=old)
    assert (skills / "old.md").read_text() == "local edit"
    assert receiver.active_revision() is None
    current = receiver.capture()["revision"]
    receiver.activate(descriptor["revision"], expected_local_revision=current)
    assert (skills / "SKILL.md").read_bytes() == b"new skill"
    assert not (skills / "old.md").exists() and not (plugins / "old.py").exists()
    assert (plugins / "entry.py").read_bytes() == b"new plugin"
    assert (plugins / "entry.py").stat().st_mode & 0o777 == 0o751
    assert receiver.capture()["revision"] == descriptor["revision"]
    assert receiver.active_revision() == descriptor["revision"]
    assert any((p / "root" / "old.md").exists() for p in local.glob(".guardian-backup-*"))
    receiver.activate(descriptor["revision"], expected_local_revision=descriptor["revision"])
    restarted = ExtensionRegistry({"skills": skills, "plugins": plugins}, store, tmp_path / "receiver", "b", "account")
    assert restarted.active_revision() == descriptor["revision"]


def test_interrupted_deployment_fails_closed(tmp_path, monkeypatch):
    import os
    store = Blocks()
    source = tmp_path / "source"; source.mkdir(); (source / "x").write_text("new")
    target = tmp_path / "target"; target.mkdir(); (target / "x").write_text("old")
    sender = ExtensionRegistry({"skills": source}, store, tmp_path / "s1", "a", "acct")
    receiver = ExtensionRegistry({"skills": target}, store, tmp_path / "s2", "b", "acct")
    descriptor = sender.capture(); previous = receiver.capture()["revision"]
    receiver.stage(descriptor); receiver.scan(descriptor["revision"], lambda *_: {"status": "passed"})
    real_rename = os.rename
    def broken(src, dest):
        if Path(dest) == target:
            raise OSError("simulated interruption")
        return real_rename(src, dest)
    monkeypatch.setattr(os, "rename", broken)
    with pytest.raises(OSError):
        receiver.activate(descriptor["revision"], expected_local_revision=previous)
    assert (tmp_path / "s2" / "deployment.json").exists()
    assert any((p / "root" / "x").read_text() == "old" for p in tmp_path.glob(".guardian-backup-*"))
    with pytest.raises(ExtensionError):
        receiver.active_revision()
    with pytest.raises(ExtensionError):
        receiver.capture()
    with pytest.raises(ExtensionError):
        ExtensionRegistry({"skills": target}, store, tmp_path / "s2", "b", "acct")


def test_secret_and_path_guards(tmp_path):
    root = tmp_path / "source"
    root.mkdir()
    file = root / "mcp.json"
    file.write_text('{"env":{"TOKEN":"secret-literal"}}')
    store = Blocks()
    r = ExtensionRegistry({"mcp": root}, store, tmp_path / "state", "d", "a")
    with pytest.raises(ExtensionError):
        r.capture()
    file.write_text('{"env":{"TOKEN":"${TOKEN}"}}')
    descriptor = r.capture()
    descriptor["files"][0]["path"] = "mcp/../../escape"
    body = {k: descriptor[k] for k in ("version", "files", "blocks")}
    descriptor["revision"] = _hash(_json(body))
    with pytest.raises(ExtensionError):
        r.stage(descriptor)
    file.unlink()
    (root / "escape").symlink_to(tmp_path)
    with pytest.raises(ExtensionError):
        r.capture()


def test_tickets_account_binding_and_dedup(tmp_path):
    store = RepairTicketStore(tmp_path / "tickets.db")
    args = dict(account_id="a", device_id="d", revision="f" * 64, component="plugin", finding="missing_dependency")
    ticket = store.create(**args)
    assert ticket == store.create(**args)
    listed = store.list("a", "d")
    assert len(listed) == 1 and listed[0]["ticket_id"] == ticket and listed[0]["status"] == "open"
    assert store.list("other", "d") == [] and store.list("a", "other") == []
    calls = []
    kw = dict(account_id="a", component_roots={"plugin": tmp_path}, open_session=calls.append)
    a = store.resolve(ticket, **kw)
    b = store.resolve(ticket, **kw)
    assert a == b and len(calls) == 2
    assert store.list("a", "d")[0]["repair_session_id"] == a["session_id"]
    assert store.list("a", "d")[0]["status"] == "repair_started"
    assert a["parent_session_id"] is None and a["skip_memory"] and a["skip_context_files"]
    assert set(a) == {"session_id", "account_id", "device_id", "component", "cwd", "prompt", "skip_memory", "skip_context_files", "parent_session_id"}
    with pytest.raises(PermissionError):
        store.resolve(ticket, **{**kw, "account_id": "b"})


def test_ticket_store_rejects_symlink_and_nonprivate_parent(tmp_path):
    target = tmp_path / "target"
    target.write_text("untouched")
    link = tmp_path / "tickets.db"
    link.symlink_to(target)
    with pytest.raises(PermissionError):
        RepairTicketStore(link)
    assert target.read_text() == "untouched"
    directory = tmp_path / "public"
    directory.mkdir(mode=0o755)
    directory.chmod(0o755)
    with pytest.raises(PermissionError):
        RepairTicketStore(directory / "tickets.db")
