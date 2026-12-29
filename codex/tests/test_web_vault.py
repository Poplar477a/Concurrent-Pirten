import contextlib
import importlib.util
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock


SCRIPT = Path(__file__).parents[1] / "plugins" / "pirten" / "scripts" / "web_vault.py"
SPEC = importlib.util.spec_from_file_location("web_vault_test_module", SCRIPT)
web_vault = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(web_vault)


ACCOUNT = "p" + "a" * 32
OTHER_ACCOUNT = "p" + "b" * 32
KEY = "fake-key-123"
ACTOR = "fake-actor"


def fake_dpapi(raw, protect):
    if protect:
        return b"fake-protected:" + raw
    prefix = b"fake-protected:"
    if not raw.startswith(prefix):
        raise ValueError("bad fake ciphertext")
    return raw[len(prefix):]


class WebVaultTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.root = Path(self.directory.name) / "web"
        self.dpapi = mock.patch.object(web_vault, "_dpapi", side_effect=fake_dpapi)
        self.dpapi.start()
        self.addCleanup(self.dpapi.stop)
        self.addCleanup(self.directory.cleanup)

    def test_save_load_and_present_use_bound_encrypted_record(self):
        web_vault.save(self.root, ACCOUNT, "free", KEY, "")

        path = self.root / (ACCOUNT + ".dpapi")
        self.assertTrue(path.is_file())
        self.assertTrue(web_vault.present(self.root, ACCOUNT))
        self.assertEqual(web_vault.load(self.root, ACCOUNT, "free"), (KEY, ""))
        self.assertTrue(path.read_bytes().startswith(b"fake-protected:"))

    def test_duplicate_import_is_rejected_without_replacing_original(self):
        web_vault.save(self.root, ACCOUNT, "free", KEY, "")
        path = self.root / (ACCOUNT + ".dpapi")
        original = path.read_bytes()

        with self.assertRaises(FileExistsError):
            web_vault.save(self.root, ACCOUNT, "free", "other-key-12", "")

        self.assertEqual(path.read_bytes(), original)
        self.assertEqual(web_vault.load(self.root, ACCOUNT, "free"), (KEY, ""))

    def test_account_and_provider_bindings_are_checked_on_load(self):
        web_vault.save(self.root, ACCOUNT, "ws", KEY, ACTOR)
        source = self.root / (ACCOUNT + ".dpapi")
        other = self.root / (OTHER_ACCOUNT + ".dpapi")
        other.write_bytes(source.read_bytes())

        with self.assertRaises(ValueError):
            web_vault.load(self.root, ACCOUNT, "free")
        with self.assertRaises(ValueError):
            web_vault.load(self.root, OTHER_ACCOUNT, "ws")

    def test_accounts_mjs_input_constraints_are_enforced(self):
        invalid_records = [
            ("original", "free", KEY, ""),
            ("p" + "A" * 32, "free", KEY, ""),
            (ACCOUNT, "other", KEY, ""),
            (ACCOUNT, "free", "short", ""),
            (ACCOUNT, "free", "bad key value", ""),
            (ACCOUNT, "free", KEY, ACTOR),
            (ACCOUNT, "ws", KEY, "   "),
            (ACCOUNT, "ws", KEY, "bad,actor"),
        ]
        for record in invalid_records:
            with self.subTest(record=record):
                with self.assertRaises(ValueError):
                    web_vault.save(self.root, *record)

        with self.assertRaises(ValueError):
            web_vault.present(self.root, "../unsafe")
        self.assertFalse(web_vault.present(self.root, OTHER_ACCOUNT))

    def test_helper_success_is_silent_and_uses_fixed_home_relative_root(self):
        request = json.dumps(
            {"account": ACCOUNT, "provider": "ws", "key": KEY, "actor": ACTOR}
        ).encode("utf-8")
        home = Path(self.directory.name) / "home"
        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch.object(web_vault, "_is_windows", return_value=True), \
                mock.patch.object(web_vault.Path, "home", return_value=home), \
                mock.patch.object(web_vault.sys, "stdin", io.BytesIO(request)), \
                contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            result = web_vault.main()

        self.assertEqual(result, 0)
        self.assertEqual(stdout.getvalue(), "")
        self.assertEqual(stderr.getvalue(), "")
        self.assertEqual(
            web_vault.load(home / ".pirten-codex" / "web", ACCOUNT, "ws"),
            (KEY, ACTOR),
        )

    def test_helper_rejects_large_or_malformed_input_without_output(self):
        cases = [
            b"{}",
            b"{" + b"x" * web_vault._MAX_INPUT_BYTES + b"}",
            b'{"account":"' + ACCOUNT.encode() + b'","account":"' + ACCOUNT.encode() + b'"}',
        ]
        for request in cases:
            with self.subTest(length=len(request)):
                stdout = io.StringIO()
                stderr = io.StringIO()
                with mock.patch.object(web_vault, "_is_windows", return_value=True), \
                        mock.patch.object(web_vault.sys, "stdin", io.BytesIO(request)), \
                        contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    result = web_vault.main()
                self.assertNotEqual(result, 0)
                self.assertEqual(stdout.getvalue(), "")
                self.assertEqual(stderr.getvalue(), "")

    def test_helper_is_unavailable_off_windows(self):
        result = subprocess.run(
            [sys.executable, "-B", str(SCRIPT)],
            input=b"{}",
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr, b"")


if __name__ == "__main__":
    unittest.main()
