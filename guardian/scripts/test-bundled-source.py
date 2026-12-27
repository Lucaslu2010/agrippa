#!/usr/bin/env python3
"""Offline behavioral fixtures for the source copy used by build-macos-app.sh.

Run with python3 -I. The digest fixture uses the existing harness Python and
production digest implementation; all packaged inputs/outputs are synthetic temp
trees. No app build, runtime startup, dependency installation, user profile, or
network is involved.
"""
from __future__ import annotations

import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import unittest


HELPER = Path(__file__).with_name('bundle-harness-source.py')
POLICY = runpy.run_path(str(HELPER))


class BundledSourceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix='agrippa-source-fixture-')
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.source = self.root / 'checkout with spaces'
        self.source.mkdir()
        self.bundle = self.root / 'bundle with spaces'

    def put(self, relative, content='fixture\n', *, root=None):
        path = (self.source if root is None else root) / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        return path

    def invoke(self, operation):
        return subprocess.run(
            [sys.executable, '-I', str(HELPER), operation, str(self.source), str(self.bundle)],
            cwd=self.root, env={'HOME': str(self.root), 'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'},
            capture_output=True, text=True, timeout=30,
        )

    def test_real_copy_retains_execution_resources_and_excludes_only_scoped_trees(self):
        retained = (
            'run_agent.py', 'cli.py', 'batch_runner.py', 'mini_swe_runner.py', 'mcp_serve.py',
            'agrippa_state.py', 'model_tools.py', 'toolsets.py', 'SOUL.md', 'AGENTS.md', 'LICENSE',
            'guardian_harness/runtime.py', 'guardian_harness/runtime_engine.py',
            'guardian_harness/bootstrap.py', 'guardian_harness/runtime_identity.py',
            'guardian_harness/persona.py', 'agent/system_prompt.py', 'tui_gateway/agent_callbacks.py',
            'agent/conversation_loop.py', 'agent/memory_manager.py', 'providers/__init__.py',
            'tools/approval.py', 'tools/approval_smart.py', 'tools/mcp_tool.py',
            'tools/delegate_task_tool.py', 'tools/environments/docker.py',
            'tools/docs/usage.md', 'tools/browser_helper.js',
            'tui_gateway/server.py', 'tui_gateway/methods_hatch.py',
            'agrippa_cli/config.py', 'agrippa_cli/plugins.py', 'agrippa_cli/git_revision.py',
            'agrippa_cli/main.py', 'agrippa_cli/web_server.py', 'agrippa_cli/web_routers/config.py',
            'agrippa_cli/web_dist/index.html', 'agrippa_cli/tui_dist/entry.js',
            'gateway/session.py', 'gateway/assets/status_phrases.yaml', 'cron/scheduler.py',
            'acp_adapter/entry.py', 'plugins/model-providers/example/provider.py',
            'plugins/web/example/provider.py', 'plugins/memory/example/schema.json',
            'plugins/example/website/schema.json', 'plugins/example/apps/adapter.js',
            'plugins/example/tests-js/fixture.json', 'plugins/example/evals/model.json',
            'skills/example/SKILL.md', 'skills/example/references/usage.md',
            'skills/example/scripts/run.sh', 'skills/example/assets/apps/icon.svg',
            'skills/example/assets/website/example.html', 'skills/example/assets/web/example.html',
            'skills/example/templates/ui-tui/theme.json', 'skills/example/templates/.github/action.yml',
            'skills/example/.git/config', 'skills/example/node_modules/support/index.js',
            'skills/example/.venv/support.txt',
            'optional-skills/example/SKILL.md', 'optional-mcps/catalog.json',
            'plugin-catalog/example.json', 'locales/en.json', 'assets/mark.png',
            'scripts/lib/node-bootstrap.sh', 'scripts/whatsapp-bridge/index.js',
            'native/fts5_cjk/fts5_cjk.c', 'docker/entrypoint.sh', 'nix/python.nix',
            'pyproject.toml', 'uv.lock', 'setup.py', 'package.json', 'package-lock.json',
            'unknown-future-resource/data.json', 'reader.py',
        )
        excluded = (
            '.git/config', 'node_modules/package/index.js', '.venv/bin/python',
            '__pycache__/run_agent.pyc', 'agent/__pycache__/loop.pyc',
            'plugins/example/node_modules/pkg/index.js', 'skills/example/__pycache__/support.pyc',
            'tests/test_runtime.py', 'tests-js/runtime.test.js', 'apps/desktop/main.js',
            'website/docs/index.md', 'web/src/index.tsx', 'web/dist/index.html',
            'ui-tui/src/index.tsx', 'ui-tui/dist/entry.js', 'evals/probe.py',
            '.github/workflows/test.yml', 'contributors/emails/synthetic.invalid',
            '.pytest_cache/cache/nodeids', '.pytest-cache/gw-adapter-guard-fixture', 'test_durations.json',
            '.env', '.env.local', '.env.development.local', '.npmrc', '.DS_Store',
            'auth.json', 'state.sqlite3', 'profile.db', 'server.log', 'private.key',
            'skills/example/.env', 'plugins/example/.env', '.agrippa/preferences.json',
        )
        for relative in (*retained, *excluded):
            self.put(relative, relative + '\n')
        self.put('reader.py', 'from pathlib import Path\ndef read():\n'
                 '    return (Path(__file__).parent / "tools/docs/usage.md").read_text()\n')
        executable = self.source / 'skills/example/scripts/run.sh'
        executable.chmod(0o755)
        (self.source / 'tools/docs/current.md').symlink_to('usage.md')
        result = self.invoke('copy')
        self.assertEqual(result.returncode, 0, result.stderr)
        for relative in retained:
            with self.subTest(retained=relative):
                self.assertEqual((self.bundle / relative).read_bytes(), (self.source / relative).read_bytes())
        for relative in excluded:
            with self.subTest(excluded=relative):
                self.assertFalse((self.bundle / relative).exists())
                self.assertTrue((self.source / relative).is_file(), 'copy must not prune checkout')
        self.assertTrue(os.access(self.bundle / executable.relative_to(self.source), os.X_OK))
        self.assertEqual(os.readlink(self.bundle / 'tools/docs/current.md'), 'usage.md')
        result = self.invoke('check')
        self.assertEqual(result.returncode, 0, result.stderr)
        # Fixture modules can resolve a retained resource after the checkout is
        # moved away, without importing any actual execution engine or frontend.
        self.source.rename(self.root / 'unavailable checkout')
        result = subprocess.run(
            [sys.executable, '-I', '-c', 'import runpy,sys; '
             'assert runpy.run_path(sys.argv[1])["read"]() == "tools/docs/usage.md\\n"',
             str(self.bundle / 'reader.py')],
            cwd=self.root, env={'HOME': str(self.root), 'PATH': '/usr/bin:/bin'},
            capture_output=True, text=True, timeout=10,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_check_detects_missing_changed_extra_and_excluded_files_without_mutation(self):
        for change in ('missing', 'changed', 'extra', 'excluded', 'symlink'):
            with self.subTest(change=change):
                self.source = self.root / change / 'source'
                self.bundle = self.root / change / 'bundle'
                self.source.mkdir(parents=True)
                self.put('tools/docs/usage.md', 'original\n')
                (self.source / 'current.md').symlink_to('tools/docs/usage.md')
                POLICY['copy_source'](self.source, self.bundle)
                POLICY['check_source'](self.source, self.bundle)
                if change == 'missing':
                    (self.bundle / 'tools/docs/usage.md').unlink()
                elif change == 'changed':
                    # Same size and timestamp must still be detected (checksums).
                    stat = (self.bundle / 'tools/docs/usage.md').stat()
                    self.put('tools/docs/usage.md', 'modified\n', root=self.bundle)
                    os.utime(self.bundle / 'tools/docs/usage.md', ns=(stat.st_atime_ns, stat.st_mtime_ns))
                elif change == 'extra':
                    self.put('unexpected.json', root=self.bundle)
                elif change == 'excluded':
                    self.put('web/src/index.tsx', root=self.bundle)
                else:
                    (self.bundle / 'current.md').unlink()
                    (self.bundle / 'current.md').symlink_to('wrong.md')
                before = self.snapshot(self.bundle)
                result = self.invoke('check')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('differs from packaging projection', result.stderr)
                self.assertEqual(self.snapshot(self.bundle), before, 'check must be read-only')

    def test_production_source_digest_preserves_identity_executables_and_all_skill_files(self):
        guardian = HELPER.parent.parent
        # Import the actual digest with its existing dependencies, but never boot
        # the agent. Every file hashed/copied/mutated below is a temporary fixture.
        script = r'''
from pathlib import Path
import runpy
import sys
sys.path.insert(0, sys.argv[1])
from guardian_harness.runtime_identity import _TREES, source_digest
source, bundle = Path(sys.argv[2]), Path(sys.argv[3])
def put(relative):
    path = source / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('# synthetic packaging fixture\n')
for tree in _TREES:
    put(tree + '/future_executable.py')
critical = (
    'future_root.py', 'guardian_harness/persona.py', 'agent/system_prompt.py',
    'agrippa_cli/config.py', 'tui_gateway/agent_callbacks.py',
    'agrippa_cli/main.py', 'acp_adapter/entry.py', 'gateway/run.py',
    'skills/example/SKILL.md', 'skills/example/references/website/guide.md',
    'skills/example/assets/apps/icon.svg', 'skills/example/node_modules/support.js',
    'skills/example/.git/config', 'skills/example/.venv/support.txt',
)
for relative in critical:
    put(relative)
put('skills/example/__pycache__/ignored.pyc')
put('web/src/alternate_frontend.py')
put('ui-tui/src/alternate_frontend.py')
put('evals/offline_probe.py')
runpy.run_path(sys.argv[4])['copy_source'](source, bundle)
expected = source_digest(source)
assert expected == source_digest(bundle), 'packaging omitted fingerprint-bearing content'
assert not (bundle / 'web').exists()
assert not (bundle / 'ui-tui').exists()
assert not (bundle / 'evals').exists()
for relative in critical:
    path = bundle / relative
    original = path.read_bytes()
    path.write_bytes(original + b'# changed\n')
    assert expected != source_digest(bundle), 'digest stopped protecting ' + relative
    path.write_bytes(original)
assert expected == source_digest(bundle)
'''
        result = subprocess.run(
            [str(guardian / '.venvs/agrippa-harness/bin/python'), '-I', '-B', '-c', script,
             str(guardian / 'agrippa-runtime'), str(self.source), str(self.bundle), str(HELPER)],
            cwd=self.root,
            env={'HOME': str(self.root), 'AGRIPPA_HOME': str(self.root / 'profile'),
                 'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'},
            capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_runtime_checker_rejects_resource_loss_before_interpreter_start(self):
        self.put('tools/docs/usage.md')
        app = self.root / 'Fixture.app'
        self.bundle = app / 'Contents/Resources/AgrippaRuntime/source'
        self.bundle.parent.mkdir(parents=True)
        POLICY['copy_source'](self.source, self.bundle)
        (self.bundle / 'tools/docs/usage.md').unlink()
        result = subprocess.run(
            [sys.executable, '-I', str(HELPER.with_name('check-bundled-runtime.py')),
             str(app), str(self.source), str(self.root / 'unused-python')],
            cwd=self.root, env={'HOME': str(self.root), 'PATH': '/usr/bin:/bin'},
            capture_output=True, text=True, timeout=30,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('differs from packaging projection', result.stderr)
        self.assertIn('tools/docs/usage.md', result.stderr)
        self.assertNotIn('embedded interpreter missing', result.stderr)

    @staticmethod
    def snapshot(root):
        return {p.relative_to(root).as_posix(): ('link', os.readlink(p)) if p.is_symlink()
                else ('file', p.read_bytes()) if p.is_file() else ('directory',)
                for p in root.rglob('*')}

    def test_copy_rejects_existing_or_overlapping_destination_without_erasing_files(self):
        self.put('run_agent.py')
        self.bundle.mkdir()
        sentinel = self.put('keep.txt', root=self.bundle)
        with self.assertRaisesRegex(ValueError, 'already exists'):
            POLICY['copy_source'](self.source, self.bundle)
        self.assertEqual(sentinel.read_text(), 'fixture\n')
        for destination in (self.source / 'nested', self.root):
            with self.subTest(destination=destination), self.assertRaises(ValueError):
                POLICY['copy_source'](self.source, destination)
        link = self.root / 'existing-link'
        link.symlink_to('absent')
        with self.assertRaisesRegex(ValueError, 'already exists'):
            POLICY['copy_source'](self.source, link)
        self.assertEqual(os.readlink(link), 'absent')


if __name__ == '__main__':
    unittest.main()
