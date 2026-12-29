import hashlib
from pathlib import Path
import tempfile
import unittest
from zipfile import ZipFile

from edition_zip import build_zip


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.out = self.root / 'test.zip'
        self.out.write_bytes(b'previous')
        self.files = ['codex/.agents/说明.md', 'codex/install.sh', 'plugin/node_modules/zod/index.js']
        for name in self.files + ['.env', 'a.dpapi', 'Pirten-private.sh', 'auth.json']:
            file = self.root / name
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(b'example')

    def test_repeatable(self):
        first = build_zip(self.root, self.out, self.files, executable=['codex/install.sh'])
        (self.root / self.files[0]).touch()
        self.assertEqual(first, build_zip(self.root, self.out, reversed(self.files), executable=['codex/install.sh']))
        self.assertEqual(first, hashlib.sha256(self.out.read_bytes()).hexdigest())
        with ZipFile(self.out) as archive:
            self.assertEqual(archive.namelist(), sorted(self.files))
            for item in archive.infolist():
                self.assertEqual(item.external_attr >> 16, 0o100755 if item.filename.endswith('.sh') else 0o100644)

    def test_invalid_input_preserves_output(self):
        for name in ('', '.', '..', '../a', 'codex//install.sh', '/test', 'a:b', 'a\\b', 'NUL', 'codex',
                     'codex/install.sh', 'CODEX/install.sh', '.env', 'a.dpapi', 'auth.json', 'Pirten-private.sh'):
            with self.subTest(name=name), self.assertRaises(ValueError):
                build_zip(self.root, self.out, self.files + [name])
        with self.assertRaises(ValueError):
            build_zip(self.root, self.out, self.files, executable=['ignored'])
        self.assertEqual(self.out.read_bytes(), b'previous')

    def test_reject_links(self):
        try:
            (self.root / 'ref').symlink_to('codex', target_is_directory=True)
            (self.root / 'link').symlink_to('codex/install.sh')
        except OSError:
            self.skipTest('symlinks unavailable')
        for name in ['ref/install.sh', 'link']:
            with self.assertRaises(ValueError):
                build_zip(self.root, self.out, [name])
