"""Run a fixed suite as an unprivileged user inside the disposable offline container."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys


# Keep runner protocol output separate from the project's stdout and stderr.
PYTHON = r"""
import fnmatch, json, os, sys, unittest
from pathlib import Path
report = os.fdopen(os.dup(1), 'w')
os.dup2(2, 1)
sys.path.insert(0, os.getcwd())

class Loader(unittest.TestLoader):
    def __init__(self):
        super().__init__()
        self.files = set()

    def _find_test_path(self, full_path, pattern, *args, **kwargs):
        path = Path(full_path)
        if path.is_dir() and not (path/'__init__.py').is_file():
            return None, True
        selected = path.is_file() and fnmatch.fnmatch(path.name, pattern)
        if selected and not path.stem.isidentifier():
            raise ValueError('INVALID_TEST_MODULE')
        tests, recurse = super()._find_test_path(full_path, pattern, *args, **kwargs)
        if selected and tests is not None:
            self.files.add(path.relative_to(Path.cwd()).as_posix())
        if path.is_dir():
            module = sys.modules.get(self._get_name_from_path(full_path))
            # Package hooks may add tests, but cannot hide other matching files.
            if module is not None and callable(getattr(module, 'load_tests', None)):
                recurse = True
        return tests, recurse

class Result(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.counts = [0, 0, 0]
        self.current = None
        self.status = 0

    def startTest(self, test):
        super().startTest(test)
        self.current, self.status = test, 0

    def mark(self, test, status):
        if self.current is test:
            self.status = 1 if status == 1 or self.status == 1 else status
        else:
            self.counts[status] += 1

    def stopTest(self, test):
        self.counts[self.status] += 1
        self.current = None
        super().stopTest(test)

    def addFailure(self, test, err):
        self.mark(test, 1)
        super().addFailure(test, err)

    def addError(self, test, err):
        self.mark(test, 1)
        super().addError(test, err)

    def addSubTest(self, test, subtest, err):
        if err is not None:
            self.mark(test, 1)
        super().addSubTest(test, subtest, err)

    def addUnexpectedSuccess(self, test):
        self.mark(test, 1)
        super().addUnexpectedSuccess(test)

    def addSkip(self, test, reason):
        self.mark(self.current if self.current is not None else test, 2)
        super().addSkip(test, reason)

    def addExpectedFailure(self, test, err):
        self.mark(test, 2)
        super().addExpectedFailure(test, err)

loader = Loader()
suite = loader.discover(str(Path('tests').resolve()))
expected = sorted(p.as_posix() for p in Path('tests').rglob('test*.py'))
if sorted(loader.files) != expected:
    raise ValueError('INCOMPLETE_TEST_DISCOVERY')
r = unittest.TextTestRunner(stream=sys.stderr, resultclass=Result).run(suite)
if r.shouldStop:
    raise ValueError('INCOMPLETE_TEST_RUN')
print(json.dumps(dict(counts=r.counts, testFiles=expected)), file=report)
report.close()
sys.exit(1 if r.counts[1] else 0)
"""
NODE = r"""
const files = process.argv.slice(2)
const stream = require('node:test').run({files, concurrency: 2})
let passed = 0, failed = 0, skipped = 0
stream.on('data', ({type, data}) => {
  if (type !== 'test:pass' && type !== 'test:fail') return
  // Suites and parent tests repeat child failures. Their own errors (e.g. hooks) still count.
  if (type === 'test:fail' && data.details?.error?.failureType === 'subtestsFailed') return
  if (data.skip || data.todo) skipped++
  else if (type === 'test:fail') failed++
  // Node also emits a synthetic success for an empty file.
  else if (data.details?.type !== 'suite' && data.name !== data.file) passed++
})
stream.on('end', () => {
  console.log(JSON.stringify([passed, failed, skipped]))
  process.exitCode = failed ? 1 : 0
})
"""


def snapshot(object_format):
    # git archive may omit or rewrite tracked files through export attributes.
    rows, tests = [], []
    for path in Path('.').rglob('*'):
        if path.is_symlink():
            raise ValueError('unexpected link')
        if path.is_dir():
            continue
        data = path.read_bytes()
        blob = hashlib.new(object_format, b'blob %d\0' % len(data) + data).hexdigest()
        name = path.as_posix()
        mode = '100755' if path.stat().st_mode & 0o100 else '100644'
        rows.append((mode + ' ' + blob + '\t' + name + '\0').encode('utf-8'))
        if name.startswith('tests/'):
            tests.append(path)
    return hashlib.sha256(b''.join(sorted(rows))).hexdigest(), sorted(tests)


def check(runner, expected, object_format='sha1'):
    if object_format not in ('sha1', 'sha256'):
        return {'reason': 'RUNNER_ERROR', 'exit': None}
    digest, tests = snapshot(object_format)
    if digest != expected:
        return {'reason': 'TREE_CHANGED', 'exit': None}
    if runner == 'python-unittest':
        if not any(p.match('test*.py') for p in tests):
            return {'reason': 'NO_TESTS', 'exit': None}
        command, program = [sys.executable, '-I', '-B', '-'], PYTHON
    elif runner == 'node-test':
        files = [str(p.resolve()) for p in tests if p.name.endswith(('.test.js', '.test.cjs', '.test.mjs'))]
        if not files:
            return {'reason': 'NO_TESTS', 'exit': None}
        command, program = ['node', '-', *files], NODE
    else:
        return {'reason': 'RUNNER_ERROR', 'exit': None}
    code = None
    try:
        child_env = {'PATH': os.environ['PATH'], 'HOME': '/tmp', 'TMPDIR': '/tmp'}
        # Windows Node needs SystemRoot to initialize. Do not inherit the host environment.
        if os.name == 'nt':
            child_env['SystemRoot'] = os.environ['SystemRoot']
        result = subprocess.run(command, input=program.encode(), timeout=80,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                env=child_env)
        code = result.returncode
        counts = json.loads(result.stdout)
        scope = {}
        if runner == 'python-unittest':
            files = sorted(p.as_posix() for p in tests if p.match('test*.py'))
            if not isinstance(counts, dict) or counts.get('testFiles') != files:
                return {'reason': 'RUNNER_ERROR', 'exit': code}
            scope = {'testFiles': files}
            counts = counts.get('counts')
        if (isinstance(counts, list) and len(counts) == 3 and all(type(n) is int and n >= 0 for n in counts)
                and code == int(counts[1] > 0)):
            if not any(counts):
                return {'reason': 'NO_TESTS', 'exit': code}
            return dict(exit=code, passed=counts[0], failed=counts[1], skipped=counts[2], **scope)
    except subprocess.TimeoutExpired:
        return {'reason': 'TIMEOUT', 'exit': None}
    except (OSError, ValueError):
        pass
    return {'reason': 'RUNNER_ERROR', 'exit': code}


if __name__ == '__main__':
    print(json.dumps(check(*sys.argv[1:])))
