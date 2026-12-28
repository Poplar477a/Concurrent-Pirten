import assert from 'node:assert/strict';
import test from 'node:test';

import { outsideCount, protectedPath } from './guard.mjs';

// Linux Git paths are intentionally exact. Malformed paths fail closed.
test('protectedPath 识别共享控制文件与受保护路径段', () => {
  const paths = [
    'AGENTS.md',
    'repo/AGENTS.md',
    'AGENTS.override.md',
    'repo/AGENTS.override.md',
    'HANDOFF.md',
    'HANDOFF-task1.md',
    'repo/HANDOFF-2026-12-27.md',
    'repo/HANDOFF.md/section',
    'codex-home',
    'repo/codex-home/config.toml',
    'id_rsa',
    'repo/keys/id_ed25519',
    'credentials',
    'repo/credentials.json',
    'repo/auth.json',
    'repo/certs/client.key',
    'repo/certs/server.pem',
    'repo/certs/bundle.pfx',
    'repo/certs/client.p12',
  ];

  for (const path of paths) {
    assert.equal(protectedPath(path), true, `应保护 ${JSON.stringify(path)}`);
  }
});

test('protectedPath 对受保护路径段大小写不敏感', () => {
  const paths = [
    'AGENTS.MD',
    'repo/AgEnTs.Override.Md',
    'HANDOFF-TASK1.MD',
    'repo/hAnDoFf.md',
    'repo/CODEX-HOME/runtime.json',
    'repo/ID_RSA',
    'repo/Id_Ed25519',
    'repo/CREDENTIALS',
    'repo/Credentials.JSON',
    'repo/AUTH.JSON',
    'repo/certs/CLIENT.KEY',
    'repo/certs/server.Pem',
    'repo/certs/bundle.PFX',
    'repo/certs/client.P12',
  ];

  for (const path of paths) {
    assert.equal(protectedPath(path), true, `应保护大小写变体 ${JSON.stringify(path)}`);
  }
});

test('protectedPath 允许普通文件路径', () => {
  const paths = [
    'src/app.mjs',
    'README.md',
    'docs/guide.md',
    'package.json',
    'config/settings.toml',
    'assets/logo.svg',
    'normal-file.txt',
    'guard.test.mjs',
    'AGENTS.mdx',
    'docs/prefix-AGENTS.md',
    'notes/handoff-notes.txt',
    'src/codex-home-backup/config.toml',
    'certs/oauth.json',
    'keys/id_rsa.pub',
  ];

  for (const path of paths) {
    assert.equal(protectedPath(path), false, `不应保护普通文件 ${JSON.stringify(path)}`);
  }
});

test('protectedPath 仅匹配完整路径段，不匹配子串或近似名称', () => {
  const paths = [
    'docs/AGENTS.md.bak',
    'docs/agents.override.mdx',
    'notes/handoff.md.bak',
    'notes/my-handoff-task1.md',
    'certs/credentials.txt',
    'certs/mycredentials',
    'certs/credentials.json.bak',
    'certs/auth.jsonl',
    'certs/auth.json.bak',
    'keys/my_id_rsa',
    'keys/id_ed25519_extra',
    'certs/client.key.bak',
    'certs/server.pem.old',
    'certs/bundle.pfx.txt',
    'certs/client.p12.tmp',
    'certs/mykey',
    'certs/keyring',
  ];

  for (const path of paths) {
    assert.equal(protectedPath(path), false, `不应按子串保护 ${JSON.stringify(path)}`);
  }
});

test('protectedPath 识别以 - 开头或以 . 结尾的路径段', () => {
  for (const path of ['-generated.mjs', 'src/-report.md', 'src/dir./file.txt', 'src/file.']) {
    assert.equal(protectedPath(path), true, `应保护边界路径 ${JSON.stringify(path)}`);
  }
});

test('protectedPath 处理空路径与冗余分隔符边界', () => {
  assert.equal(protectedPath(''), false);
  assert.equal(protectedPath('/'), false);
  assert.equal(protectedPath('/src/app.mjs'), false);
  assert.equal(protectedPath('src//app.mjs'), false);
  assert.equal(protectedPath('src/app.mjs/'), false);
});

test('outsideCount 统计普通文件与共享控制文件中的未授权精确路径', () => {
  const files = [
    'AGENTS.md',
    'HANDOFF-task1.md',
    'codex-home/config.toml',
    'credentials.json',
    'auth.json',
    'id_rsa',
    'src/app.mjs',
  ];

  assert.equal(outsideCount(files, ['src/app.mjs']), 6);
  assert.equal(outsideCount(files, ['AGENTS.md', 'src/app.mjs']), 5);
});

test('outsideCount 只排除完整且大小写一致的路径', () => {
  const files = [
    'src/app.mjs',
    'src/App.mjs',
    'src/app.MJS',
    'src/app.mjs.bak',
    'src/app.mjs/child.mjs',
    './src/app.mjs',
    'other/src/app.mjs',
  ];

  assert.equal(outsideCount(files, ['src/app.mjs']), 6);
});

test('outsideCount 按条目计数并保持输入数组不变', () => {
  const files = Object.freeze(['src/a.mjs', 'src/a.mjs', 'AGENTS.md', 'AGENTS.md']);
  const owned = Object.freeze(['src/a.mjs']);

  assert.equal(outsideCount(files, owned), 2);
  assert.equal(outsideCount(files, Object.freeze(['src/a.mjs', 'AGENTS.md'])), 0);
});

test('outsideCount 处理空集合边界', () => {
  assert.equal(outsideCount([], []), 0);
  assert.equal(outsideCount([], ['src/app.mjs']), 0);
  assert.equal(outsideCount(['src/app.mjs'], []), 1);
});

test('非法参数以 TypeError 失败', () => {
  assert.throws(() => protectedPath(), TypeError);
  assert.throws(() => protectedPath(null), TypeError);
  assert.throws(() => protectedPath(42), TypeError);
  assert.throws(() => outsideCount(), TypeError);
  assert.throws(() => outsideCount(null, []), TypeError);
  assert.throws(() => outsideCount(['src/app.mjs'], null), TypeError);
});
