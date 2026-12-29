"""Offline tests of the Git listing and runner protocols."""
import hashlib
import importlib.util
from pathlib import Path
import unittest


SCRIPT = Path(__file__).resolve().parents[1] / 'plugins/pirten/scripts/acceptance.py'
spec = importlib.util.spec_from_file_location('acceptance', SCRIPT)
acceptance = importlib.util.module_from_spec(spec)
spec.loader.exec_module(acceptance)

OID = b'a' * 40


def entry(name=b'file', *, mode=b'100644', oid=OID, size=1):
    return b'%s blob %s %7d\t%s\0' % (mode, oid, size, name)


class ManifestTests(unittest.TestCase):
    def assert_rejected(self, meta, error='TREE_SCOPE', object_format='sha1'):
        with self.assertRaisesRegex(ValueError, '^' + error + '$'):
            acceptance.manifest(meta, object_format)

    def test_digest_and_order(self):
        special = '目录/ -[x]*?"雪🌲 '.encode('utf-8')
        for fmt, width in (('sha1', 40), ('sha256', 64)):
            with self.subTest(fmt=fmt):
                a, b = b'1' * width, b'f' * width
                records = [
                    entry(b'.gitignore', mode=b'100755', oid=a),
                    entry(b' leading space', oid=b, size=0),
                    entry(special, oid=a),
                ]
                # The driver sorts complete mode/oid/path rows and omits the size.
                expected = hashlib.sha256(
                    b'100644 ' + a + b'\t' + special + b'\0' +
                    b'100644 ' + b + b'\t leading space\0' +
                    b'100755 ' + a + b'\t.gitignore\0'
                ).hexdigest()
                self.assertEqual(acceptance.manifest(b''.join(records), fmt), expected)
                self.assertEqual(acceptance.manifest(b''.join(reversed(records)), fmt), expected)

    def test_incomplete_records(self):
        row = entry()
        for meta in (b'', b'\0', row[:-1], row + entry(b'other')[:-1],
                     b'\0' + row, row + b'\0', row + b'\0' + entry(b'other')):
            with self.subTest(meta=meta):
                self.assert_rejected(meta, 'TREE_INCOMPLETE')

    def test_format_and_input_types(self):
        for fmt in ('md5', 'SHA1', '', None, []):
            with self.subTest(fmt=fmt):
                self.assert_rejected(entry(), object_format=fmt)
        for meta in (None, 0, [], entry().decode('ascii')):
            with self.subTest(meta=meta):
                self.assert_rejected(meta)
        self.assert_rejected(entry(), object_format='sha256')
        self.assert_rejected(entry(oid=b'a' * 64))

    def test_bad_headers(self):
        prefix = b'100644 blob ' + OID
        for meta in (b'junk\0', prefix + b' 1\0', prefix + b'\tfile\0',
                     prefix + b' 1 extra\tfile\0', prefix + b'\n1\tfile\0',
                     prefix + b' -1\tfile\0', prefix + b' 1.0\tfile\0',
                     entry(mode=b'120000'), entry(mode=b'160000'),
                     entry().replace(b'blob', b'tree'), entry(oid=b'g' * 40),
                     entry(oid=OID.upper()), entry(oid=OID[:-1])):
            with self.subTest(meta=meta):
                self.assert_rejected(meta)

    def test_invalid_names(self):
        for name in (b'', b'/abs', b'tail/', b'a//b', b'.', b'a/./b', b'../x',
                     b'x/..', b'.git', b'x/.GiT/config', b'a\\b', b'a\tb',
                     b'a\nb', b'\r', b'\x7f', b'\xff', b'\xed\xa0\x80', b'x/\xe9\x9b'):
            with self.subTest(name=name):
                self.assert_rejected(entry(name))

    def test_path_collisions_in_either_order(self):
        self.assert_rejected(entry() + entry())
        for first, second in (('a', 'a'), ('a', 'a/b'), ('dir/a/b', 'dir/a'),
                              ('a', 'A'), ('A', 'a/b'), ('Dir/x', 'dir/y'),
                              ('a/Sub/x', 'a/sub/y'), ('Straße', 'STRASSE'),
                              ('Ä/x', 'ä/y')):
            with self.subTest(first=first, second=second):
                left = entry(first.encode())
                right = entry(second.encode(), mode=b'100755', oid=b'b' * 40)
                self.assert_rejected(left + right)
                self.assert_rejected(right + left)

    def test_file_limit_and_shared_directories(self):
        rows = b''.join(entry(b'dir/sub/%05d' % i) for i in range(10_000))
        self.assertEqual(len(acceptance.manifest(rows, 'sha1')), 64)
        self.assert_rejected(rows + entry(b'next'), 'TREE_LIMIT')

    def test_byte_limit(self):
        limit = 64 * 1024 * 1024
        full = entry(size=limit)
        self.assertEqual(len(acceptance.manifest(full, 'sha1')), 64)
        self.assertEqual(len(acceptance.manifest(full + entry(b'empty', size=0), 'sha1')), 64)
        self.assert_rejected(full + entry(b'extra'), 'TREE_LIMIT')
        self.assert_rejected(entry(size=limit + 1), 'TREE_LIMIT')
        self.assert_rejected(b'100644 blob ' + OID + b' ' + b'9' * 5000 + b'\tx\0', 'TREE_LIMIT')


class OutcomeTests(unittest.TestCase):
    def assert_rejected(self, row):
        with self.assertRaisesRegex(ValueError, '^INVALID_RESULT$'):
            acceptance.outcome(row)

    def test_counts_and_persisted_metadata(self):
        metadata = dict(cgroupLimits={'cpu': True}, runner='python-unittest',
                        base='placeholder', tree='placeholder', manifest='placeholder',
                        testedAt='placeholder', image='placeholder', output='placeholder')
        for passed, failed, skipped, code, ok in (
                (2, 0, 0, 0, True), (1, 1, 0, 1, False), (0, 1, 0, 1, False),
                (2, 0, 1, 0, False), (0, 0, 1, 0, False), (0, 1, 1, 1, False)):
            row = dict(exit=code, passed=passed, failed=failed, skipped=skipped)
            with self.subTest(row=row):
                self.assertEqual(acceptance.outcome(row), dict(row, ok=ok))
                stored = dict(row, **metadata, ok=not ok)
                self.assertEqual(acceptance.outcome(stored), dict(row, ok=ok))

    def test_error_results(self):
        for reason, codes in (('TREE_CHANGED', (None,)), ('TIMEOUT', (None,)),
                              ('NO_TESTS', (None, 0)),
                              ('RUNNER_ERROR', (None, -64, -9, 0, 1, 2, 255))):
            for code in codes:
                row = dict(reason=reason, exit=code)
                with self.subTest(row=row):
                    self.assertEqual(acceptance.outcome(row), dict(row, ok=False))
                    stored = dict(row, ok=True, runner='node-test', cgroupLimits={})
                    self.assertEqual(acceptance.outcome(stored), dict(row, ok=False))

    def test_reason_excludes_even_partial_counts(self):
        for reason in ('RUNNER_ERROR', 'TREE_CHANGED', 'NO_TESTS', 'TIMEOUT'):
            row = dict(exit=None, reason=reason)
            for key in ('passed', 'failed', 'skipped'):
                for value in (0, 1, None):
                    with self.subTest(reason=reason, key=key, value=value):
                        self.assert_rejected({**row, key: value})
        self.assert_rejected(dict(reason='NO_TESTS', exit=0, passed=1, failed=0, skipped=0))

    def test_invalid_errors_and_exit_codes(self):
        for row in (None, [], {}, {'reason': 'TIMEOUT'}, {'exit': 0}):
            self.assert_rejected(row)
        for reason in ('UNKNOWN', '', None, True, []):
            self.assert_rejected(dict(reason=reason, exit=None))
        for reason, codes in (('TREE_CHANGED', (0, 1)), ('TIMEOUT', (-9, 0, 1)),
                              ('NO_TESTS', (-1, 1, False, 0.0)),
                              ('RUNNER_ERROR', (-65, 256, True, '1', 1.0))):
            for code in codes:
                with self.subTest(reason=reason, code=code):
                    self.assert_rejected(dict(reason=reason, exit=code))

    def test_invalid_counts_and_exit_codes(self):
        row = dict(exit=0, passed=1, failed=0, skipped=0)
        for key in row:
            self.assert_rejected({k: v for k, v in row.items() if k != key})
            for value in (None, False, True, -1, 0.0, 1.0, '0', '1'):
                with self.subTest(key=key, value=value):
                    self.assert_rejected({**row, key: value})
        self.assert_rejected(dict(row, passed=0))
        self.assert_rejected(dict(row, exit=1))
        self.assert_rejected(dict(row, failed=1))
        self.assert_rejected(dict(row, failed=1, exit=2))

    def test_python_collection_files_are_preserved_and_validated(self):
        row=dict(exit=1,passed=1,failed=1,skipped=0,testFiles=['tests/a/test_ok.py','tests/b/test_bad.py'])
        self.assertEqual(acceptance.outcome(row),dict(row,ok=False))
        for files in ([],[1],[{}],['tests/../x.py'],['/tests/test.py'],['tests/test.py','tests/test.py']):
            with self.subTest(files=files):
                self.assert_rejected(dict(row,testFiles=files))


if __name__ == '__main__':
    unittest.main()
