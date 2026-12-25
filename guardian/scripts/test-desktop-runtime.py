"""Standalone interpreter smoke test. Run only against trusted local build outputs."""
import gc
import logging
import os
from pathlib import Path
import runpy
import sys
import tempfile


def check(root):
    runpy.run_path(str(root / 'launch.py'))['prepare']()
    import sqlite3
    from guardian_harness.blocks import private_dir, atomic_private, read_private, BlockStore, Vault
    from guardian_harness.runtime_config import install_routing
    from guardian_harness.runtime_identity import runtime_fingerprint
    from guardian_harness.mcp_projection import MCPProjection
    from guardian_harness.repair_tickets import RepairTicketStore
    from guardian_harness.extension_advisory import _read_local
    from guardian_harness.project_files import Project, root_key
    from guardian_harness import bootstrap
    from guardian_harness.runtime_engine import prepare_engine

    print('Bundled Python',sys.version.split()[0],'SQLite',sqlite3.sqlite_version,sys.platform,flush=True)
    with tempfile.TemporaryDirectory(prefix='Agrippa 验收 ') as sandbox:
        home = private_dir(Path(sandbox) / 'home')
        os.environ.update(GUARDIAN_HARNESS='1',GUARDIAN_HARNESS_HOME=str(home),AGRIPPA_HOME=str(home),
                          HOME=str(home),USERPROFILE=str(home))
        target = home / 'probe'
        atomic_private(target,b'before')
        atomic_private(target,b'after\r\n\x1a\x00')
        assert read_private(target) == _read_local(home,'probe') == b'after\r\n\x1a\x00'
        project_dir = private_dir(home / 'project')
        document = project_dir / 'example.rtf'
        document.write_bytes(br'{\rtf1\ansi Packaged preview}')
        project = Project(project_dir, root_key(project_dir), home)
        assert [entry['name'] for entry in project.entries()['entries']] == [document.name]
        preview = project.read(document.name)
        assert preview['kind'] == 'document' and preview['text'] == 'Packaged preview'
        print('PASS workspace file listing and local document preview',flush=True)
        db = RepairTicketStore(home/'tickets.sqlite3')
        assert not db.list('fixture','fixture')
        sender = Vault(home/'sender', 'fixture', 'sender')
        receiver = Vault(home/'receiver', 'fixture', 'receiver')
        key_id, key = sender.create_key()
        grant = sender.share(key_id, 'receiver', receiver.public_key)
        assert grant['suite'] == 'XWing-HKDF-SHA256-AES256GCM'
        assert receiver.accept_share(grant, 'sender', sender.archive_signing_key) == key_id
        blocks = BlockStore(home/'blocks', key, 'fixture', 'local')
        other = BlockStore(home/'received', receiver.key(key_id), 'fixture', 'local')
        block = blocks.put(b'round trip')
        other.accept(block, blocks.wire(block))
        assert other.get(block) == b'round trip'
        print('PASS X-Wing archive grant and AES-256-GCM block transfer',flush=True)
        (home/'mcp').mkdir(mode=0o700)
        store = MCPProjection(home,home/'projection')
        with store._lock():
            pass
        print('PASS private files, locks, SQLite, encrypted blocks and UTF-8 paths',flush=True)
        atomic_private(home/'guardian-routing.yaml',b'model: {"provider":"auto","default":""}\napprovals: {"mode":"manual"}\n')
        assert install_routing(home) and not install_routing(home)
        print('PASS routing and fingerprint',runtime_fingerprint(),flush=True)
        bootstrap._hydrate_guardian_codex_account()
        out = sys.stdout
        engine = prepare_engine()
        try:
            for method in ('agrippa.conversation.open','agrippa.conversation.submit','agrippa.conversation.hatch',
                           'agrippa.conversation.chat','guardian.configure','agrippa.recovery.preview'):
                assert method in engine.methods, method
            print("PASS real Agrippa engine and desktop RPC surface", file=out,flush=True)
        finally:
            engine.close()
            logging.shutdown()
            gc.collect()
    print("PASS runtime shutdown and temporary profile cleanup",file=out,flush=True)


if __name__ == '__main__':
    check(Path(sys.argv[1]).absolute())
