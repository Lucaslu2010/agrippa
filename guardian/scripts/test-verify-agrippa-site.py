#!/usr/bin/env python3
"""Check the public download verifier offline with a synthetic archive."""
import hashlib
import io
import runpy
import unittest
from contextlib import nullcontext, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

verify_archive = runpy.run_path(str(Path(__file__).with_name('verify-agrippa-site.py')))['verify_archive']
PACKAGE = {'file': 'Agrippa-test.zip', 'bytes': 6, 'sha256': hashlib.sha256(b'abcdef').hexdigest()}


class ReadbackTests(unittest.TestCase):
    def check(self, replies):
        def fetch(cmd, **kwargs):
            offset = int(cmd[cmd.index('--continue-at') + 1]) if '--continue-at' in cmd else 0
            data, code = replies.pop(0)(offset)
            return nullcontext(SimpleNamespace(stdout=io.BytesIO(data), wait=lambda: code))

        with patch('subprocess.Popen', side_effect=fetch), redirect_stdout(io.StringIO()):
            verify_archive(PACKAGE)

    def test_partial_transfer_resumes_at_next_byte(self):
        def remainder(offset):
            self.assertEqual(offset, 3)
            return b'def', 0

        replies = [lambda _: (b'abc', 18), remainder]
        self.check(replies)
        self.assertFalse(replies)

    def test_damaged_complete_response_retries_from_zero(self):
        self.check([lambda _: (b'broken', 0), lambda offset: (b'abcdef'[offset:], 0)])

    def test_never_accept_wrong_digest_wrong_length_or_transfer_failure(self):
        for body, code in [(b'fedcba', 0), (b'abc', 0), (b'abcdef', 18)]:
            with self.subTest(body=body, code=code), self.assertRaises(RuntimeError):
                self.check([lambda _: (body, code)] * 10)


if __name__ == '__main__':
    unittest.main()
