import {test} from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {errorView, projectProviderFailure, projectRetry} from './error-view.mjs'
import {servePanel} from './panel-http.mjs'

const retry = {attempts: 0, limit: 5, state: 'running', error: null, status: null, nextRetryAt: 0}
const waiting = {...retry, state: 'waiting', error: 'RATE_LIMIT', status: 429, nextRetryAt: 1700000000000}
const rejected = {code: 'UPSTREAM_CREDENTIAL_REJECTED', status: 400, source: 'task_complete', retryable: false}

test('only actual starts consume attempts, including the last successful retry', () => {
  assert.equal(errorView({}), '重试未记录')
  assert.equal(errorView({retry}), '重试 0/5 · 运行中')
  assert.equal(errorView({retry: {...retry, state: 'succeeded'}}), '重试 0/5 · 成功')
  assert.match(errorView({retry: waiting}), /0\/5.*等待重试.*2023-11-14 22:13:20 UTC.*限流.*RATE_LIMIT.*HTTP 429/)
  const last = {...waiting, state: 'retrying', attempts: 5, nextRetryAt: 0}
  assert.match(errorView({retry: last}), /5\/5.*正在重试/)
  assert.match(errorView({retry: {...last, state: 'recovered'}}), /5\/5.*已恢复.*此前失败.*HTTP 429/)
  assert.match(errorView({retry: {...last, state: 'exhausted'}}), /5\/5.*用尽.*HTTP 429/)
  assert.match(errorView({retry: {...retry, state: 'stopped'}, error: 'BUDGET_STOP'}), /0\/5.*已停止.*预算保护线/)
})

test('provider evidence distinguishes credential filtering from ordinary HTTP 400 and unknown failures', () => {
  const legacy = errorView({providerFailure: rejected, error: {code: 'upstream_credential_rejected', message: 'REDACTED'}})
  assert.match(legacy, /重试未记录.*凭据.*UPSTREAM_CREDENTIAL_REJECTED.*HTTP 400/)
  assert.doesNotMatch(legacy, /REDACTED|0\/5/)
  const badRequest = errorView({providerFailure: {...rejected, code: 'HTTP_400'}})
  assert.match(badRequest, /请求无效.*HTTP_400.*HTTP 400/)
  assert.doesNotMatch(badRequest, /凭据/)
  assert.match(errorView({providerDenied: 429}), /重试未记录.*限流.*HTTP 429/)
  assert.match(errorView({providerFailure: {...rejected, code: 'HTTP_503', status: 503, source: 'stderr'}}),
    /服务暂不可用.*HTTP_503.*HTTP 503/)
  assert.match(errorView({error: 'CODEX_EXIT_1'}), /异常退出.*CODEX_EXIT_1/)
  const unknown = errorView({retry: {...retry, state: 'stopped', error: 'REDACTED'}})
  assert.match(unknown, /0\/5.*已停止.*未知错误/)
  assert.doesNotMatch(unknown, /REDACTED/)
})

test('stopped slots explain the next action without guessing why a 403 occurred', () => {
  const message = (code, status) => errorView({
    providerFailure: {...rejected, code, status},
    retry: {...retry, state: 'stopped', error: code, status}
  })
  assert.match(message('AUTO_REVIEW_DENIED', 403), /已停止.*本人确认/)
  assert.doesNotMatch(message('AUTH_DENIED', 403), /自动审批/)
  assert.match(message('UPSTREAM_CREDENTIAL_REJECTED', 400), /隔离.*误撤回/)
  assert.match(message('RATE_LIMIT', 429), /等待额度恢复/)
  assert.match(message('REVIEW_REQUIRED', null), /先完成复核/)
  assert.match(message('SESSION_LIMIT', null), /交接到新会话/)
  assert.match(message('HISTORY_INVALID', null), /推理密文/)
  assert.match(message('MODEL_MISMATCH', null), /切换模型/)
})

test('a final worker stop and the earlier retry cause remain distinct', () => {
  const text = errorView({error: 'RULES_CHANGED', retry: {...waiting, state: 'stopped', nextRetryAt: 0}})
  assert.match(text, /已停止.*RULES_CHANGED.*此前失败.*RATE_LIMIT.*HTTP 429/)
  assert.doesNotMatch(text, /下次重试/)
  const exhausted = {...waiting, state: 'exhausted', attempts: 5, nextRetryAt: 0}
  const providerFailure = {...rejected, code: 'RATE_LIMIT', status: 429}
  const repeated = errorView({error: 'RATE_LIMIT', providerFailure, retry: exhausted})
  assert.equal(repeated.match(/RATE_LIMIT/g).length, 1)
  assert.equal(repeated.match(/HTTP 429/g).length, 1)
})

test('DSH status and generic fault do not duplicate or override a more specific retry cause', () => {
  const recovered = {...retry, attempts: 2, state: 'recovered', error: 'HTTP_503', status: 503}
  const text = errorView({retry: recovered, providerDenied: 503, error: {code: 'upstream_error', status: 503}})
  assert.match(text, /已恢复.*此前失败.*服务暂不可用.*HTTP_503/)
  assert.equal(text.match(/HTTP 503/g).length, 1)
  const stopped = {...retry, state: 'stopped', error: 'AUTH_DENIED', status: 401}
  const changed = errorView({retry: stopped, providerFailure: {...rejected, code: 'AUTH_DENIED', status: 403}})
  assert.match(changed, /HTTP 403.*此前失败.*HTTP 401/)
})

test('projection requires all and only safe retry fields, without coercion or clamping', () => {
  for (const change of [
    {attempts: -1}, {attempts: 6}, {attempts: 1.5}, {attempts: false}, {limit: '5'}, {limit: 4},
    {state: 'constructor'}, {state: ['waiting']}, {state: 'REDACTED'}, {error: ['RATE_LIMIT']},
    {error: 'REDACTED\n'}, {error: {}}, {status: '429'}, {status: 399}, {status: 600}, {status: 429.5},
    {nextRetryAt: -1}, {nextRetryAt: 8640000000000001}, {nextRetryAt: 1.5}, {message: 'REDACTED'}
  ]) {
    const value = {...waiting, ...change}
    assert.equal(projectRetry(value), null)
    assert.equal(errorView({retry: value}), '重试未记录')
  }
  const {status, ...missing} = waiting
  assert.equal(projectRetry(missing), null)
  assert.equal(projectRetry(Object.create(waiting)), null)
  assert.equal(projectRetry([waiting]), null)
  const boundary = {...waiting, attempts: 4, status: 599, error: 'HTTP_599', nextRetryAt: 8640000000000000}
  assert.deepEqual(projectRetry(boundary), boundary)
})

test('provider metadata accepts the classifier vocabulary and no raw extensions', () => {
  for (const code of ['RATE_LIMIT', 'AUTH_DENIED', 'STREAM_DECODE', 'STREAM_SEND', 'STREAM_DISCONNECTED',
    'NETWORK_DNS', 'NETWORK_TLS', 'NETWORK_CONNECT', 'HTTP_599']) {
    const entry = {...rejected, code, source: 'stderr', status: null}
    assert.deepEqual(projectProviderFailure(entry), entry)
    assert.ok(errorView({providerFailure: entry}).includes(code))
  }
  for (const change of [
    {code: 'REDACTED'}, {code: 'HTTP_600'}, {code: ['RATE_LIMIT']}, {code: 'constructor'},
    {status: '400'}, {status: 399}, {status: 600}, {source: 'REDACTED'}, {source: ['stderr']},
    {retryable: 0}, {retryable: true}, {details: 'REDACTED'}
  ]) {
    const value = {...rejected, ...change}
    assert.equal(projectProviderFailure(value), null)
    assert.equal(errorView({providerFailure: value}), '重试未记录')
  }
})

test('the panel serves only the exact same-origin module routes with script CSP intact', async t => {
  const panel = servePanel({listen: false, codexAccounts: true})
  t.after(() => panel.close())
  const [handle] = panel.listeners('request')
  const host = '127.0.0.1:18732'
  async function request(url, overrides = {}) {
    const headers = {}
    const res = Object.assign(new EventEmitter(), {
      setHeader(key, value) { headers[key] = value },
      writeHead(code) { this.status = code },
      end(body) { this.body = body; this.emit('finish') }
    })
    await handle({method: 'GET', url, headers: {host, origin: 'http://' + host, ...overrides}}, res)
    return {headers, status: res.status, body: res.body}
  }
  const html = await request('/')
  assert.match(html.body, /<script type="module" src="\/view\.js"><\/script>/)
  assert.match(html.body, /<main class="codex-accounts">/)
  assert.match(html.headers['Content-Security-Policy'], /script-src 'self';/)
  for (const path of ['/view.js', '/error-view.mjs']) {
    const {status, headers, body} = await request(path)
    assert.equal(status, 200)
    assert.match(headers['Content-Type'], /^text\/javascript/)
    assert.equal(headers['Cross-Origin-Resource-Policy'], 'same-origin')
    assert.equal(headers['X-Content-Type-Options'], 'nosniff')
    assert.match(body, path === '/view.js' ? /from '\.\/error-view\.mjs'/ : /export function errorView/)
    assert.equal((await request(path, {origin: 'null'})).status, 403)
    assert.equal((await request(path, {host: 'REDACTED'})).status, 403)
  }
  for (const path of ['/error-view.mjs?x', '/error-view.mjs/', '/codex-state.mjs', '/./error-view.mjs']) {
    assert.equal((await request(path)).status, 403)
  }
})

// Run the browser entry point against an in-memory DOM and offline API responses.
for (const codexAccounts of [false, true]) {
  test((codexAccounts ? 'Codex' : 'DSH') + ' renders sanitized retry details in the task rows', async t => {
    const elements = new Map()
    function element() {
      return {
        dataset: {}, options: [], addEventListener() {}, setAttribute() {},
        querySelector: element, querySelectorAll: () => [],
        replaceChildren(...children) { this.children = children }
      }
    }
    function get(id) {
      if (!elements.has(id)) elements.set(id, element())
      return elements.get(id)
    }
    const document = {
      getElementById: get, addEventListener() {},
      querySelector: selector => selector === '.codex-accounts' && !codexAccounts ? null : element(),
      createElement() {
        const node = element()
        node.content = {querySelectorAll: () => [], get html() { return node.innerHTML }}
        return node
      }
    }
    const fault = codexAccounts ? rejected.code :
      {stage: 'provider', code: 'upstream_credential_rejected', message: 'REDACTED', details: 'REDACTED'}
    const rows = [
      {slot: 'task1', state: 'running', retry: waiting},
      {slot: 'task2', state: 'blocked', error: fault, providerFailure: rejected, flags: ['upstream_credential_rejected']},
      {slot: 'task3', state: 'review', retry: {...waiting, state: 'recovered', attempts: 1, nextRetryAt: 0}},
      {slot: 'task4', state: 'held', notStarted: true}
    ]
    const responses = {
      '/batches': {codexAccounts, levels: [1], accounts: [{id: 'REDACTED', name: 'REDACTED'}],
        account: 'REDACTED', batches: [{id: 'batch', state: 'blocked', start: 0}]},
      '/batch/batch': {rows, measured: 0}, '/workspaces': {projects: []}, '/recent': {recent: []}, '/emergency-view': {}
    }
    const globals = {
      document, location: {hash: ''}, localStorage: {getItem: () => '0'},
      Option: class { constructor(text, value) { this.value = value } },
      fetch: async path => ({ok: Object.hasOwn(responses, path), json: async () => responses[path]})
    }
    for (const [key, value] of Object.entries(globals)) {
      const before = Object.getOwnPropertyDescriptor(globalThis, key)
      Object.defineProperty(globalThis, key, {value, configurable: true})
      t.after(() => before ? Object.defineProperty(globalThis, key, before) : delete globalThis[key])
    }
    await import('./view.js?codex=' + codexAccounts)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(get('error').textContent, '')
    const html = get('rows').children[0].html
    assert.match(html, /0\/5.*等待重试.*HTTP 429/)
    assert.match(html, /凭据.*UPSTREAM_CREDENTIAL_REJECTED.*HTTP 400/)
    assert.equal(html.match(/凭据/g).length, 1)
    assert.match(html, /1\/5.*已恢复/)
    assert.equal(html.match(/重试未记录/g).length, 2)
    assert.doesNotMatch(html, /REDACTED/)
  })
}
