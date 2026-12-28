import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { fault, redact } from './safety.mjs';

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
