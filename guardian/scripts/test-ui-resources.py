#!/usr/bin/env python3
"""Local packaging regressions: exercise resource validation and collision refusal."""
import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('ui_resources', ROOT / 'scripts/check-ui-resources.py')
validator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validator)


class ResourceTests(unittest.TestCase):
    def fixture(self, root):
        (root / 'GuardianUI').mkdir()
        (root / 'GuardianUI/app.js').write_text('/* synthetic */')
        (root / 'GuardianUI/styles.css').write_text('body { color: black; }')
        (root / 'GuardianUI.html').write_text('<link rel="stylesheet" href="GuardianUI/styles.css"><script src="GuardianUI/app.js"></script>')

    def test_local_references_and_source_parity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.fixture(root)
            validator.check(root, root)
            (root / 'GuardianUI/app.js').unlink()
            with self.assertRaisesRegex(ValueError, 'missing'):
                validator.check(root)

    def test_runtime_loaded_assets_are_verified(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.fixture(root)
            for source, missing in [('flow.css', 'mark.png'), ('browser.js', 'inspect-page.js'), ('terminal.js', 'xterm.js')]:
                with self.subTest(asset=missing):
                    tag = ('<link rel="stylesheet" href="GuardianUI/{}">' if source.endswith('.css')
                           else '<script src="GuardianUI/{}"></script>')
                    (root / 'GuardianUI.html').write_text(tag.format(source))
                    (root / 'GuardianUI' / source).write_text('')
                    with self.assertRaisesRegex(ValueError, missing):
                        validator.check(root)

    def test_remote_escape_and_symlink_are_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.fixture(root)
            for value in ['https://example.invalid/app.js', '../app.js', '/app.js', 'GuardianUI/app.js?q=1']:
                with self.subTest(reference=value):
                    (root / 'GuardianUI.html').write_text(f'<script src="{value}"></script>')
                    with self.assertRaises(ValueError):
                        validator.check(root)
            (root / 'GuardianUI.html').write_text('<script src="GuardianUI/linked.js"></script>')
            (root / 'GuardianUI/linked.js').symlink_to(root / 'GuardianUI/app.js')
            with self.assertRaisesRegex(ValueError, 'unsafe'):
                validator.check(root)

    def test_mismatched_copy_is_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            source, bundle = Path(directory) / 'source', Path(directory) / 'bundle'
            source.mkdir(); bundle.mkdir()
            self.fixture(source); self.fixture(bundle)
            (bundle / 'GuardianUI/app.js').write_text('/* stale bundle */')
            with self.assertRaisesRegex(ValueError, 'differs'):
                validator.check(bundle, source)

    def test_build_refuses_existing_app_or_archive_before_building(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            app, archive = root / 'Guardian.app', root / 'Guardian.zip'
            app.mkdir()
            marker = app / 'keep'
            marker.write_text('prior artifact')
            result = subprocess.run(['sh', str(ROOT / 'scripts/build-macos-app.sh'), str(app), str(archive)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 2)
            self.assertIn('already exists', result.stderr)
            self.assertEqual(marker.read_text(), 'prior artifact')
            self.assertFalse(archive.exists())
            archive.write_bytes(b'prior archive')
            result = subprocess.run(['sh', str(ROOT / 'scripts/build-macos-app.sh'), str(root / 'fresh.app'), str(archive)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 2)
            self.assertFalse((root / 'fresh.app').exists())
            self.assertEqual(archive.read_bytes(), b'prior archive')


if __name__ == '__main__':
    unittest.main()
