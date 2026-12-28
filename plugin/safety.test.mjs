import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import { clearRedactionCache, fault, redact, redactionConfig } from './safety.mjs';

const LOCAL_PATH = '[local path]';
const PROTECTED = '[protected]';
const REDACTED = '[redacted]';
const MANUAL_NEXT = '检查绑定、输入及审计，不要向用户索要内部参数';
const RETRY_NEXT = '稍后仅重查状态，不能重投';
const RATE_LIMIT_NEXT = '暂停新请求，尊重服务端等待时间，保留现有结果';

describe('redact', () => {
  test('redacts supported local POSIX and Windows paths', () => {
    const input = [
      'root=/root/placeholder/file.txt',
      'home=/home/placeholder/file.txt',
      'workspace=/workspace/placeholder/file.txt',
      'workspaceWt=/workspace-wt/placeholder/file.txt',
      'tmp=/tmp/placeholder/file.txt',
      'windows=C:\\example\\placeholder.txt',
      'windowsSlash=D:/example/placeholder.txt',
    ].join('\n');
    const expected = [
      `root=${LOCAL_PATH}`,
      `home=${LOCAL_PATH}`,
      `workspace=${LOCAL_PATH}`,
      `workspaceWt=${LOCAL_PATH}`,
      `tmp=${LOCAL_PATH}`,
      `windows=${LOCAL_PATH}`,
      `windowsSlash=${LOCAL_PATH}`,
    ].join('\n');

    assert.equal(redact(input), expected);

  });

  test('redacts protected fields, contact placeholders, and long sample tokens', () => {
    const protectedInputs = [
      'authorization: placeholder',
      'password=placeholder',
      'secret: placeholder',
      'token=placeholder',
      'api-key: placeholder',
      'cookie: placeholder',
      'bearer placeholder',
      'private key: placeholder',
      'credential: placeholder',
      '密钥: placeholder',
      '凭据: placeholder',
    ];

    for (const input of protectedInputs) {
      assert.equal(redact(input), PROTECTED, input);
    }

    assert.equal(redact('notice password=placeholder\nretained'), `notice ${PROTECTED}\nretained`);
    assert.equal(redact('contact placeholder@example.invalid'), `contact ${REDACTED}`);
    assert.equal(redact('call 100-000-0000'), `call ${REDACTED}`);
    assert.equal(redact(`id ${'placeholder'.repeat(4)}`), `id ${REDACTED}`);
  });

  test('caps output at 1600 characters without changing shorter input', () => {
    const withinLimit = 'note '.repeat(319);
    const exactLimit = 'note '.repeat(320);
    const overLimit = 'note '.repeat(400);
    const clamped = redact(overLimit);

    assert.equal(withinLimit.length, 1595);
    assert.equal(redact(withinLimit), withinLimit);
    assert.equal(exactLimit.length, 1600);
    assert.equal(redact(exactLimit), exactLimit);
    assert.equal(clamped.length, 1600);
    assert.equal(clamped, overLimit.slice(0, 1600));

  });
});

describe('fault', () => {
  test('returns the normalized failure structure with safe defaults', () => {
    const result = fault(new Error('placeholder failure'));

    assert.deepEqual(Object.keys(result), [
      'stage',
      'code',
      'type',
      'message',
      'status',
      'exit',
      'signal',
      'retryable',
      'retryAfter',
      'details',
      'issues',
      'cause',
      'next',
    ]);
    assert.equal(result.stage, 'dispatch');
    assert.equal(result.code, 'Error');
    assert.equal(result.type, 'Error');
    assert.equal(result.message, 'placeholder failure');
    assert.equal(result.status, null);
    assert.equal(result.exit, null);
    assert.equal(result.signal, null);
    assert.equal(result.retryable, false);
    assert.equal(result.retryAfter, null);
    assert.equal(result.details, '');
    assert.equal(result.issues, undefined);
    assert.equal(result.cause, null);
    assert.equal(result.next, MANUAL_NEXT);
  });

  test('resolves status codes from status, statusCode, and stderr in priority order', () => {
    assert.equal(
      fault({ status: 401, statusCode: 503, stderr: 'gateway returned 502', message: 'placeholder' }).status,
      401,
    );
    assert.equal(fault({ statusCode: '403', stderr: '500', message: 'placeholder' }).status, 403);
    assert.equal(fault({ stderr: 'upstream returned 429; later 503', message: 'placeholder' }).status, 429);
    assert.equal(fault({ stderr: 'no numeric status here', message: 'placeholder' }).status, null);
  });

  test('honors explicit retryability and infers retry flags from status and code', () => {
    assert.equal(fault({ status: 400, retryable: true, message: 'placeholder' }).retryable, true);
    assert.equal(fault({ status: 503, retryable: false, message: 'placeholder' }).retryable, false);
    assert.equal(fault({ status: 500, message: 'placeholder' }).retryable, true);
    assert.equal(fault({ statusCode: 503, message: 'placeholder' }).retryable, true);
    assert.equal(fault({ status: 429, message: 'placeholder' }).retryable, false);

    for (const code of ['EAGAIN', 'ETIMEDOUT', 'ECONNRESET', 'LOCKED']) {
      assert.equal(fault({ code, message: 'placeholder' }).retryable, true, code);
    }

    assert.equal(fault({ code: 'ECONNREFUSED', message: 'placeholder' }).retryable, false);
    assert.equal(fault({ message: 'placeholder' }).retryable, false);
  });

  test('maps retry guidance and preserves explicit retry timing', () => {
    assert.equal(fault({ status: 429, retryAfter: 30, message: 'placeholder' }).next, RATE_LIMIT_NEXT);
    assert.equal(fault({ status: 429, retryAfter: 30, message: 'placeholder' }).retryAfter, 30);
    assert.equal(fault({ status: 503, message: 'placeholder' }).next, RETRY_NEXT);
    assert.equal(fault({ status: 400, message: 'placeholder' }).next, MANUAL_NEXT);
    assert.equal(fault({ message: 'placeholder', next: 'custom placeholder' }).next, 'custom placeholder');

  });

  test('redacts and preserves the immediate error cause', () => {
    const result = fault({
      name: 'Error',
      message: 'outer placeholder',
      cause: {
        code: 'ECONNRESET',
        message: 'inner failure at /home/placeholder/cache.db',
        cause: { code: 'EIO', message: 'deeper placeholder' },
      },
    });

    assert.deepEqual(result.cause, {
      code: 'ECONNRESET',
      message: `inner failure at ${LOCAL_PATH}`,
      cause: { code: 'EIO', message: 'deeper placeholder' },
    });

  });

  test('redacts output fields and enforces the message length limit', () => {
    const longMessage = 'note '.repeat(400);
    const result = fault({
      name: 'Error',
      code: 12,
      message: 'failed at /tmp/placeholder/trace.txt\nsecond line ignored',
      status: 500,
      stderr: 'details at /home/placeholder/error.log',
      signal: 'SIGTERM',
      exit: 7,
      issues: [{ path: 'field', code: 'invalid', message: 'bad value at /root/placeholder/file' }],
    });

    assert.equal(result.status, 500);
    assert.equal(result.code, '12');
    assert.equal(result.exit, 7);
    assert.equal(result.signal, 'SIGTERM');
    assert.equal(result.message, `failed at ${LOCAL_PATH}`);
    assert.equal(result.details, `details at ${LOCAL_PATH}`);
    assert.equal(result.retryable, true);
    assert.deepEqual(result.issues, [
      { path: 'field', code: 'invalid', message: `bad value at ${LOCAL_PATH}` },
    ]);

    const longResult = fault({ name: 'Error', message: longMessage });
    assert.equal(longResult.message.length, 1600);
    assert.equal(longResult.message, longMessage.slice(0, 1600));

  });

  test('normalizes command failures before redaction', () => {
    const result = fault({
      name: 'Error',
      message: 'Command failed: placeholder-command /home/placeholder/file.txt\nsecondary output',
      detail: 'placeholder detail at /tmp/placeholder/output.txt',
    });

    assert.equal(result.message, 'External operation failed');
    assert.equal(result.details, `placeholder detail at ${LOCAL_PATH}`);
  });
});

test('preserve labelled non-contact formats, redact dotted phone and unknown numbers',()=>{
 for(const s of ['日期 2026-12-27 与时间 07:00。','订单号 12345678 已创建。','数值 3.14159265 结束。'])assert.equal(redact(s),s)
 assert.equal(redact('电话 555.010.0199，备用。'),'电话 [redacted]，备用。')
 assert.equal(redact('电话 12345678 分机'),'电话 [redacted] 分机')
})

describe('redaction hardening', () => {
  test('detects tokens hidden by zero-width characters, fullwidth forms, and JSON escapes', () => {
    const zeroWidth = `key sk-\u200B${'a'.repeat(24)} end`;
    assert.equal(redact(zeroWidth), 'key [protected] end');

    assert.equal(redact('令牌：ｐａｓｓｗｏｒｄ＝placeholder'), '令牌：[protected]');
    assert.equal(redact('ａｕｔｈｏｒｉｚａｔｉｏｎ：placeholder'), '[protected]');
    assert.equal(redact('电话 １３８００１３８０００ 结束'), '电话 [redacted] 结束');

    assert.equal(redact(`prefix \\u0073\\u006b-${'a'.repeat(20)}`), 'prefix [protected]');
    assert.equal(redact(`prefix \\\\u0073k-${'a'.repeat(20)}`), 'prefix [protected]');

    const encode = (value) => [...value]
      .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
      .join('');
    const triple = encode(encode(encode('sk-abcdef')));
    assert.equal(redact(`前缀 ${triple} 后缀`), '前缀 [protected] 后缀');
  });

  test('redacts complete private key blocks and literal credential forms', () => {
    const body = `MIIEowIBAAKCAQEA${'x'.repeat(24)}`;
    const pem = `before\n-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----\nafter`;
    const redactedPem = redact(pem);
    assert.equal(redactedPem, 'before\n[protected]\nafter');
    assert(!redactedPem.includes(body));

    assert.equal(redact('Authorization: Bearer abcdef1234567890'), '[protected]');
    assert.equal(redact('Set-Cookie: sessionid=abcdef1234567890; Path=/'), '[protected]');
    assert.equal(redact('path?sig=abcdef1234567890abcdef&x=1'), 'path[redacted]&x=1');
    assert.equal(redact('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop'), 'jwt [protected]');
    assert.equal(redact('passwd=s3cr3tValue123456'), '[protected]');
  });

  test('redacts PII and keeps sentinel secrets out of output and fault objects', () => {
    assert.equal(redact('身份证 11010519491231002X 请勿外传'), '身份证 [redacted] 请勿外传');
    assert.equal(redact('host 192.168.1.100 user@example.invalid'), 'host [redacted] [redacted]');

    const sentinel = 'S3NT1NEL-7f3a9c2d-never-echo';
    const samples = [
      `sk-${sentinel}`,
      `-----BEGIN PRIVATE KEY-----\n${sentinel}\n-----END PRIVATE KEY-----`,
      `Authorization: Bearer ${sentinel}`,
      `Set-Cookie: sid=${sentinel}; Path=/`,
      `https://example.invalid/file?token=${sentinel}`,
      `path?sig=${sentinel}&x=1`,
      `eyJhbGciOiJIUzI1NiJ9.${sentinel}.${sentinel}`,
      `user-${sentinel}@example.invalid`,
      `1101051949${sentinel.replace(/\D/g, '').padEnd(9, '0').slice(0, 9)}`,
    ];
    for (const sample of samples) {
      const cleaned = redact(sample);
      assert(!cleaned.includes(sentinel), sample);
    }
    const failure = fault({
      name: 'Error',
      message: `failed with ${samples[0]} at /tmp/placeholder/file`,
      stderr: samples[4],
      issues: [{ path: ['task'], code: 'invalid', message: samples[2] }],
      cause: { code: 'EIO', message: samples[6] },
    });
    assert(!JSON.stringify(failure).includes(sentinel));
  });

  test('loads optional redaction.json terms and patterns without blocking on bad entries', () => {
    const home = fs.mkdtempSync(join(os.tmpdir(), 'pirten-redact-'));
    const dir = join(home, '.dsh', 'state', 'pirten');
    fs.mkdirSync(dir, { recursive: true });
    const original = os.homedir;
    os.homedir = () => home;
    try {
      clearRedactionCache();
      assert.equal(redact('note ProjectX'), 'note ProjectX');

      fs.writeFileSync(join(dir, 'redaction.json'), JSON.stringify({
        terms: ['ProjectX', 'internal.example', '', 123, 'x'.repeat(200)],
        patterns: ['\\bEMP-[0-9]{6}\\b', '[', '(?<bad>', 'x'.repeat(300)],
      }));
      clearRedactionCache();
      assert.equal(
        redact('note projectx / EMP-123456 / ok'),
        'note [protected] / [redacted] / ok',
      );
      assert.equal(redact('visit internal.example now'), 'visit [protected] now');
      assert.deepEqual(redactionConfig(), { terms: 2, patterns: 1, ignored: 6 });

      fs.writeFileSync(join(dir, 'redaction.json'), '{broken');
      clearRedactionCache();
      assert.equal(redact('note ProjectX'), 'note ProjectX');
      assert.deepEqual(redactionConfig(), { terms: 0, patterns: 0, ignored: 1 });

      fs.rmSync(join(dir, 'redaction.json'));
      clearRedactionCache();
      assert.deepEqual(redactionConfig(), { terms: 0, patterns: 0, ignored: 0 });
    } finally {
      os.homedir = original;
      clearRedactionCache();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test('caps redaction.json lists and ignores extras instead of throwing', () => {
    const home = fs.mkdtempSync(join(os.tmpdir(), 'pirten-redact-'));
    const dir = join(home, '.dsh', 'state', 'pirten');
    fs.mkdirSync(dir, { recursive: true });
    const original = os.homedir;
    os.homedir = () => home;
    try {
      const terms = Array.from({ length: 70 }, (_, index) => `term${index}zz`);
      const patterns = Array.from({ length: 40 }, (_, index) => `zq${index}-[0-9]{4}`);
      fs.writeFileSync(join(dir, 'redaction.json'), JSON.stringify({ terms, patterns }));
      clearRedactionCache();
      assert.deepEqual(redactionConfig(), { terms: 64, patterns: 32, ignored: 14 });
      assert.equal(redact('term0zz and term65zz'), '[protected] and term65zz');
      assert.equal(redact('zq0-1234 and zq35-1234'), '[redacted] and zq35-1234');
    } finally {
      os.homedir = original;
      clearRedactionCache();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
