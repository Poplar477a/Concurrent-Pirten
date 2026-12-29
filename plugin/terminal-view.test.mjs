import {test} from 'node:test'
import assert from 'node:assert/strict'
import {accounts,batch,history,overview,workspaces} from './terminal-view.mjs'

const accountId = 'ACCOUNT_ID_PLACEHOLDER'
const batchId = 'BATCH_ID_PLACEHOLDER'
const hostPath = 'HOST_PATH_PLACEHOLDER'

function snapshot(overrides = {}) {
  return {
    account: accountId,
    accounts: [{id: accountId, name: '开发账号', provider: 'ws', limit: 2, confirmed: 4}],
    limit: 2,
    running: 1,
    occupied: 1,
    queued: 2,
    quotaPaused: false,
    transport: {paused: false},
    batches: [{id: batchId, project: '仓库 alpha', state: 'pending', running: 1, queued: 2}],
    ...overrides
  }
}

test('overview shows account, concurrency, pause and selectable batch numbers', () => {
  const text = overview(snapshot())
  assert.match(text, /第 1 个/)
  assert.match(text, /开发账号/)
  assert.match(text, /当前并发：1/)
  assert.match(text, /暂停：未暂停/)
  assert.match(text, /1\. 仓库 alpha/)
})

test('accounts lists sequence and name without exposing account identifiers', () => {
  const text = accounts(snapshot({accounts: [
    {id: accountId, name: '开发账号', provider: 'ws', limit: 2, confirmed: 4},
    {id: 'SECOND_ACCOUNT_ID_PLACEHOLDER', name: '备用账号', provider: 'free', limit: 1, confirmed: 1}
  ]}))
  assert.match(text, /1\. 当前 · 名称：开发账号/)
  assert.match(text, /2\. 名称：备用账号/)
  assert.doesNotMatch(text, /ACCOUNT_ID_PLACEHOLDER|SECOND_ACCOUNT_ID_PLACEHOLDER/)
})

test('batch combines summary and task detail flags', () => {
  const text = batch(
    {id: batchId, project: '仓库 alpha', path: hostPath, credential: 'REDACTED', state: 'review', parallel: 2, running: 1, queued: 0, model: 'gpt-6.3-astra', effort: 'high', remaining: 3},
    {rows: [{state: 'running', calls: 18, peakInput: 42, stage: 'handoff', pendingTools: 1, unmatchedTools: 0, changed: 2, patch: true, handoffExists: true}]}
  )
  assert.match(text, /状态：待复核/)
  assert.match(text, /任务 1：运行中/)
  assert.match(text, /原计划项/)
  assert.match(text, /预算：调用 18 次/)
  assert.match(text, /工具配对：待返回 1 · 未配对 0/)
  assert.match(text, /补丁：已记录 · 文件 2 个 · 交接：已登记/)
  assert.doesNotMatch(text, /BATCH_ID_PLACEHOLDER|HOST_PATH_PLACEHOLDER|REDACTED/)
})

test('batch distinguishes a rejected request, recovery, exhaustion and missing evidence', () => {
  const retry = {attempts: 2, limit: 5, state: 'recovered', error: 'HTTP_503', status: 503, nextRetryAt: 0}
  const providerFailure = {code: 'UPSTREAM_CREDENTIAL_REJECTED', status: 400, source: 'stderr', retryable: false}
  const text = batch({}, {rows: [
    {state: 'blocked', providerFailure, error: providerFailure.code},
    {state: 'review', retry},
    {state: 'blocked', retry: {...retry, attempts: 5, state: 'exhausted', error: 'RATE_LIMIT', status: 429}},
    {state: 'review'},
    {state: 'blocked', error: ['REDACTED'], retry: {...retry, error: 'REDACTED'}, providerFailure: {...providerFailure, source: 'REDACTED'}}
  ]})
  const tasks = text.split(/任务 \d+：/).slice(1)
  assert.match(tasks[0], /重试未记录.*凭据.*UPSTREAM_CREDENTIAL_REJECTED.*HTTP 400/)
  assert.match(tasks[1], /重试 2\/5.*已恢复.*服务暂不可用.*HTTP_503.*HTTP 503/)
  assert.match(tasks[2], /重试 5\/5.*用尽.*限流.*RATE_LIMIT.*HTTP 429/)
  assert.match(tasks[3], /重试未记录/)
  assert.doesNotMatch(tasks[4], /凭据|HTTP 400/)
  assert.doesNotMatch(text, /0\/5|REDACTED/)
})

test('history shows records while omitting references', () => {
  const text = history([{ref: `${batchId}/task1`, at: 0, calls: 18, peakInput: 7}])
  assert.match(text, /历史记录（1）/)
  assert.match(text, /调用 18 次/)
  assert.doesNotMatch(text, /BATCH_ID_PLACEHOLDER|task1/)
})

test('empty history and workspaces have explicit empty states', () => {
  assert.equal(history([]), '历史：无记录')
  assert.equal(workspaces([]), '工作区：无记录')
})

test('pause reasons are visible and combined', () => {
  const text = overview(snapshot({quotaPaused: true, transport: {paused: true}, operatorUntil: 123}))
  assert.match(text, /暂停：已暂停（传输保护、额度、手动）/)
})

test('missing and invalid values are shown as unknown', () => {
  const text = [
    overview({}),
    accounts({}),
    batch({}, {rows: [{state: 'new', calls: 'many', patch: null, handoffExists: null}]}),
    history([{at: 'later', calls: -1, peakInput: null}]),
    workspaces([{project: null, count: -1, repoLimit: 'auto'}])
  ].join('\n')
  assert.match(text, /未知/)
  assert.doesNotMatch(text, /new|many|auto/)
})

test('terminal control characters are filtered from user supplied text', () => {
  const text = [
    overview(snapshot({accounts: [{id: accountId, name: '\u001b[31m红色\u001b[0m\n账号', provider: 'ws', limit: 2, confirmed: 2}]})),
    workspaces([{project: '\u001b]0;title\u0007安全项目\t', count: 1, repoLimit: 2}])
  ].join('\n')
  assert.match(text, /红色 账号/)
  assert.match(text, /安全项目/)
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/)
  assert.doesNotMatch(text, /\u001b|\[31m|\]0;title/)
  assert.doesNotMatch(workspaces([{project: 'C:\\Users\\PLACEHOLDER', count: 1, repoLimit: 2}]), /C:\\Users\\PLACEHOLDER/)
})
