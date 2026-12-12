#!/usr/bin/env python3
"""Exercise signing orchestration with synthetic bundles, never Keychain identities."""
import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('sign_macos_app', ROOT / 'scripts/sign-macos-app.py')
signer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(signer)


class SigningTests(unittest.TestCase):
    def test_inside_out_signature_then_verified_identity(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp) / 'Guardian.app'
            helper = app / 'Contents/MacOS/helper'
            embedded = app / 'Contents/Frameworks/Fixture.framework'
            helper.parent.mkdir(parents=True)
            (embedded / 'Resources').mkdir(parents=True)
            helper.write_bytes(b'\xcf\xfa\xed\xfe' + b'fixture')
            binary = embedded / 'Fixture'
            binary.write_bytes(b'\xcf\xfa\xed\xfe' + b'fixture')
            (embedded / 'Resources/Info.plist').write_bytes(b'fixture')
            calls = []
            def command(*args):
                calls.append(args)
                if '--requirements' in args:
                    return 'designated => identifier "dev.guardian.desktop" and anchor apple generic\n'
                if '--display' in args:
                    return 'Identifier=dev.guardian.desktop\nAuthority=Synthetic identity\nCDHash=fixture\n'
                return ''
            with patch.object(signer, 'command', command):
                signer.sign(app, 'Synthetic identity')
            signing = [c for c in calls if '--sign' in c]
            paths = [c[-1] for c in signing]
            self.assertLess(paths.index(str(binary)), paths.index(str(embedded)))
            self.assertLess(paths.index(str(embedded)), paths.index(str(app)))
            self.assertLess(paths.index(str(helper)), paths.index(str(app)))
            self.assertTrue(all('--deep' not in c for c in signing))
            self.assertTrue(all('--timestamp=none' in c for c in signing))
            self.assertTrue(any('--test-requirement' in c for c in calls))

    def test_unsigned_identity_and_external_links_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            app = Path(tmp) / 'Guardian.app'; app.mkdir()
            for identity in (None, '', '-'):
                with self.assertRaises(RuntimeError):
                    signer.sign(app, identity)
            (app / 'outside').symlink_to(Path(tmp) / 'outside')
            with self.assertRaises(RuntimeError), patch.object(signer, 'command') as command:
                signer.sign(app, 'Synthetic identity')
            command.assert_not_called()
            with patch.object(signer, 'command', return_value='Signature=adhoc\n'):
                with self.assertRaises(RuntimeError):
                    signer.verify(app)

    def test_release_preflight_has_no_build_side_effects(self):
        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / 'Guardian.app'
            result = subprocess.run([
                '/bin/sh', str(ROOT / 'scripts/build-macos-app.sh'), str(output), str(Path(tmp) / 'build.zip'),
            ], env={'PATH': '/usr/bin:/bin', 'GUARDIAN_REQUIRE_SIGNED': '1'}, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn('GUARDIAN_SIGNING_IDENTITY', result.stderr)
            self.assertFalse(output.exists())


if __name__ == '__main__':
    unittest.main()
