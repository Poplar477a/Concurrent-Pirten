import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const driver = join(import.meta.dirname, 'project-check.py')

function check(files, runner = 'node-test') {
  const cwd = mkdtempSync(join(tmpdir(), 'project-check-'))
  try {
    mkdirSync(join(cwd, 'tests'))
    // Reproduce the manifest for regular, non-executable fixture files.
    const rows = Object.entries(files).map(([name, source]) => {
      mkdirSync(join(cwd, 'tests', name, '..'), { recursive: true })
      writeFileSync(join(cwd, 'tests', name), source)
      const blob = createHash('sha1').update('blob ' + Buffer.byteLength(source) + '\0')
        .update(source).digest('hex')
      return '100644 ' + blob + '\ttests/' + name + '\0'
    })
    const digest = createHash('sha256').update(rows.sort().join('')).digest('hex')
    const output = execFileSync(process.platform === 'win32' ? 'python.exe' : 'python3', ['-I', '-B', driver, runner, digest], { cwd, timeout: 15000 })
    return JSON.parse(output)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

test('nested suites count only the passing test and keep its output private', () => {
  const result = check({
    'nested.test.mjs': `
      import { describe, it } from 'node:test'
      describe('outer', () => describe('inner', () => {
        it('passes', () => console.log('[9,9,9]'))
      }))
    `
  })
  assert.deepEqual(result, { exit: 0, passed: 1, failed: 0, skipped: 0 })
})

test('a failed leaf counts once through nested suites', () => {
  const result = check({
    'nested.test.mjs': `
      import { describe, it } from 'node:test'
      describe('outer', () => describe('inner', () => {
        it('passes', () => {})
        it('fails', () => { throw Error('fixture') })
      }))
    `
  })
  assert.deepEqual(result, { exit: 1, passed: 1, failed: 1, skipped: 0 })
})

test('parent tests only reporting failed subtests add no failures', () => {
  const result = check({
    'parent.test.cjs': `
      const { test } = require('node:test')
      test('parent', async t => {
        await t.test('child', async t => {
          await t.test('leaf', () => { throw Error('fixture') })
        })
      })
    `
  })
  assert.deepEqual(result, { exit: 1, passed: 0, failed: 1, skipped: 0 })
})

test('empty files and empty suites provide no tests', () => {
  const result = check({
    'empty.test.js': '',
    'suite.test.mjs': "import { describe } from 'node:test'; describe('empty', () => {})"
  })
  assert.deepEqual(result, { exit: 0, reason: 'NO_TESTS' })
})

test('skip and failing todo count as skipped alongside a passing file', () => {
  const result = check({
    'marked.test.mjs': `
      import { describe, it } from 'node:test'
      describe('suite', () => {
        it.skip('skip', () => {})
        it.todo('todo', () => { throw Error('fixture') })
      })
    `,
    'pass.test.cjs': "require('node:test')('passes', () => {})"
  })
  assert.deepEqual(result, { exit: 0, passed: 1, failed: 0, skipped: 2 })
})

test('a file that fails to load counts as a failure', () => {
  const result = check({ 'load.test.mjs': "throw Error('fixture')" })
  assert.deepEqual(result, { exit: 1, passed: 0, failed: 1, skipped: 0 })
})

test('a suite hook failure survives even when all its tests pass', () => {
  const result = check({
    'hook.test.mjs': `
      import { after, describe, it } from 'node:test'
      describe('suite', () => {
        after(() => { throw Error('fixture') })
        it('passes', () => {})
      })
    `
  })
  assert.deepEqual(result, { exit: 1, passed: 1, failed: 1, skipped: 0 })
})

test('a parent throwing its own error counts separately from its child', () => {
  const result = check({
    'parent.test.mjs': `
      import { test } from 'node:test'
      test('parent', async t => {
        await t.test('child', () => { throw Error('child') })
        throw Error('parent')
      })
    `
  })
  assert.deepEqual(result, { exit: 1, passed: 0, failed: 2, skipped: 0 })
})

const pythonTest = fail => 'import unittest\nclass Case(unittest.TestCase):\n def test_value(self):\n  self.assertTrue(' + (fail ? 'False' : 'True') + ')\n'

test('Python traverses nested directories without package markers and keeps failing tests', () => {
  assert.deepEqual(check({ 'test_top.py': pythonTest(false), 'deep/nested/test_bad.py': pythonTest(true) }, 'python-unittest'),
    { exit: 1, passed: 1, failed: 1, skipped: 0, testFiles: ['tests/deep/nested/test_bad.py', 'tests/test_top.py'] })
})

test('Python rejects an explicit stop before a discovered nested failure runs', () => {
  const stop = 'import unittest\nclass Case(unittest.TestCase):\n def test_ok(self): pass\n def run(self, result):\n  super().run(result)\n  result.stop()\n  return result\n'
  assert.deepEqual(check({ 'test_a.py': stop, 'z/test_bad.py': pythonTest(true) }, 'python-unittest'),
    { exit: 1, reason: 'RUNNER_ERROR' })
})

test('Python rejects a custom suite stopping after a successful case', () => {
  const stop = 'import unittest\nclass Case(unittest.TestCase):\n def test_ok(self): pass\nclass StopSuite(unittest.TestSuite):\n def run(self, result, debug=False):\n  super().run(result, debug)\n  result.stop()\n  return result\ndef load_tests(loader, tests, pattern):\n return StopSuite([Case("test_ok")])\n'
  assert.deepEqual(check({ 'test_stop.py': stop }, 'python-unittest'),
    { exit: 1, reason: 'RUNNER_ERROR' })
})

test('Python module load_tests runs its suite and package hooks cannot hide child files', () => {
  const files = {
    'pkg/__init__.py': 'import unittest\ndef load_tests(loader, tests, pattern):\n return unittest.TestSuite()\n',
    'pkg/test_bad.py': pythonTest(true),
    'test_dynamic.py': 'import unittest\ndef load_tests(loader, tests, pattern):\n return unittest.TestSuite([unittest.FunctionTestCase(lambda: None)])\n'
  }
  assert.deepEqual(check(files, 'python-unittest'), { exit: 1, passed: 1, failed: 1, skipped: 0,
    testFiles: ['tests/pkg/test_bad.py', 'tests/test_dynamic.py'] })
})

test('Python counts a test with several failed subTests once and preserves other successes', () => {
  const source = 'import unittest\nclass Case(unittest.TestCase):\n def test_many(self):\n  for i in range(3):\n   with self.subTest(i=i): self.fail("fixture")\n def test_ok(self): pass\n'
  assert.deepEqual(check({ 'test_sub.py': source }, 'python-unittest'),
    { exit: 1, passed: 1, failed: 1, skipped: 0, testFiles: ['tests/test_sub.py'] })
})

test('Python handles duplicate file basenames in separate namespace directories', () => {
  assert.deepEqual(check({ 'left/test_same.py': pythonTest(false), 'right/test_same.py': pythonTest(true) }, 'python-unittest'),
    { exit: 1, passed: 1, failed: 1, skipped: 0, testFiles: ['tests/left/test_same.py', 'tests/right/test_same.py'] })
})

test('Python class setup errors remain failures beside passing modules', () => {
  const source = 'import unittest\nclass Case(unittest.TestCase):\n @classmethod\n def setUpClass(cls): raise RuntimeError("fixture")\n def test_no(self): pass\n'
  assert.deepEqual(check({ 'test_setup.py': source, 'test_ok.py': pythonTest(false) }, 'python-unittest'),
    { exit: 1, passed: 1, failed: 1, skipped: 0, testFiles: ['tests/test_ok.py', 'tests/test_setup.py'] })
})
