// Both the dashboard and the terminal consume snapshots, never provider messages.
const states = {
  running: '运行中', waiting: '等待重试', retrying: '正在重试', succeeded: '成功',
  recovered: '已恢复', exhausted: '重试次数已用尽', stopped: '已停止'
}

const providerReasons = {
  UPSTREAM_CREDENTIAL_REJECTED: '疑似凭据被拦截，请先隔离敏感内容，勿重复提交或误撤回',
  RATE_LIMIT: '服务端限流，请等待额度恢复',
  AUTO_REVIEW_DENIED: 'Codex 自动审批被拒，请关闭自动审批并由本人确认',
  REVIEW_REQUIRED: '暂挂或待核实，请先完成复核',
  SESSION_LIMIT: '会话接近或达到上限，请交接到新会话',
  HISTORY_INVALID: '请核对完整会话历史与推理密文',
  MODEL_MISMATCH: '会话模型不一致，切换模型请新开会话',
  AUTH_DENIED: '认证或权限被拒绝',
  STREAM_DECODE: '响应体解码失败',
  STREAM_SEND: '请求发送失败，受理状态未知',
  STREAM_DISCONNECTED: '响应流提前断开',
  NETWORK_DNS: '域名解析失败',
  NETWORK_TLS: '安全连接验证失败',
  NETWORK_CONNECT: '网络连接失败'
}
const reasons = {
  ...providerReasons,
  PROGRESS_TIMEOUT: '等待模型响应超时',
  USAGE_TIMEOUT: '600 秒没有新增用量记录',
  TELEMETRY_UNAVAILABLE: '用量异常或旧版超时，需核对检查点',
  WORKER_TIMEOUT: '工作进程超时',
  BUDGET_STOP: '达到预算保护线',
  TOOL_RESULT_PENDING: '工具调用与结果未配对',
  NO_NEW_USAGE: '没有新增用量记录',
  SESSION_COUNT: '会话数量异常',
  SESSION_FILE: '会话文件异常',
  SESSION_METADATA: '会话元数据异常',
  SESSION_MISMATCH: '会话不匹配',
  SESSION_USAGE_CHANGED: '会话用量已改变',
  SESSION_ID_MISSING: '缺少会话记录',
  BAD_STAGE: '预算阶段无效',
  BAD_USAGE: '用量记录无效',
  BAD_PROVIDER_FAILURE: '服务端错误记录无效',
  BAD_RETRY: '重试记录无效',
  CODEX_START_FAILED: '无法启动 Codex CLI 进程',
  CODEX_NOT_FOUND: '找不到 Codex CLI',
  CODEX_VERSION: '无法识别 Codex CLI 版本',
  BASE_CHANGED: '仓库基线已改变',
  MISSING_FILE_OR_TOOL: '缺少文件或工具',
  RULES_CHANGED: '工作槽规则已改变',
  HANDOFF_INCOMPLETE: '交接记录不完整',
  SENSITIVE_HANDOFF: '交接内容需安全复核',
  SENSITIVE_PATCH: '补丁内容需安全复核',
  OUTSIDE_OWNERSHIP: '改动超出独占范围',
  NO_PATCH: '未收到补丁',
  EMPTY_PATCH: '补丁为空',
  PATCH_TOO_LARGE: '补丁超出大小限制',
  ORCHESTRATOR_INTERRUPTED: '派发进程中断',
  WORKER_TRANSPORT: '工作进程通信异常',
  STREAM_INTERRUPTED: '模型响应流中断',
  AUDIT_REVIEW: '执行或 Git 审计需复核',
  SECOND_PASS_INCOMPLETE: '追加复核未完成',
  CONTENT_REVIEW: '改动内容需安全复核',
  STARTUP_ERROR: '启动失败',
  PROVIDER_DENIED: '服务端拒绝请求',
  UPSTREAM_ERROR: '上游响应异常',
  CODEX_EXIT_UNKNOWN: '命令行异常退出，原因未知'
}
const httpCode = /^HTTP_[45][0-9]{2}$/
const exitCode = /^CODEX_EXIT_[0-9]{1,3}$/
const isStatus = n => Number.isInteger(n) && n >= 400 && n <= 599
const isCode = value => typeof value === 'string' && /^[A-Z][A-Z_0-9]{1,63}$/.test(value)

// A syntactically valid but unrecognized code is not safe to echo verbatim.
export function projectErrorCode(code) {
  if (!isCode(code)) return null
  return Object.hasOwn(reasons, code) || httpCode.test(code) || exitCode.test(code) ? code : 'UNKNOWN'
}

function exactFields(value, fields) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key))
}

// Match the JSON contracts in provider_error.py. Never spread untrusted objects.
export function projectProviderFailure(value) {
  if (!exactFields(value, ['code', 'status', 'source', 'retryable'])) return null
  const {code, status, source, retryable} = value
  if (typeof code !== 'string' || !(Object.hasOwn(providerReasons, code) || httpCode.test(code)) ||
      !(status === null || isStatus(status)) || !['stderr', 'task_complete'].includes(source) ||
      retryable !== false) return null
  return {code, status, source, retryable}
}

export function projectRetry(value) {
  if (!exactFields(value, ['attempts', 'limit', 'state', 'error', 'status', 'nextRetryAt'])) return null
  const {attempts, limit, state, error, status, nextRetryAt} = value
  if (limit !== 5 || !Number.isInteger(attempts) || attempts < 0 || attempts > limit ||
      typeof state !== 'string' || !Object.hasOwn(states, state) ||
      !(error === null || isCode(error)) || !(status === null || isStatus(status)) ||
      !Number.isSafeInteger(nextRetryAt) || nextRetryAt < 0 || nextRetryAt > 8640000000000000) return null
  return {attempts, limit, state, error: projectErrorCode(error), status, nextRetryAt}
}

function httpReason(status) {
  switch (status) {
    case 400: return '请求无效'
    case 401: case 403: return providerReasons.AUTH_DENIED
    case 408: case 504: return '请求超时'
    case 429: return providerReasons.RATE_LIMIT
    case 503: return '服务暂不可用'
    default: return status >= 500 ? '上游服务异常' : status >= 400 ? '服务端拒绝请求' : '未知错误'
  }
}

function describe(code, status) {
  if (httpCode.test(code)) status ??= Number(code.slice(5))
  const reason = reasons[code] ?? (exitCode.test(code) ? '命令行异常退出' : httpReason(status))
  return [reason, code, status && 'HTTP ' + status].filter(Boolean).join(' · ')
}

// DSH stores a fault object and legacy providerDenied status. Codex stores a code.
const aliases = new Map([
  ['upstream_credential_rejected', 'UPSTREAM_CREDENTIAL_REJECTED'], ['rate_limited', 'RATE_LIMIT'],
  ['auth_failed', 'AUTH_DENIED'], ['upstream_error', 'UPSTREAM_ERROR'],
  ['provider_denied', 'PROVIDER_DENIED'], ['startup_error', 'STARTUP_ERROR']
])

export function errorView(row) {
  const retry = projectRetry(row?.retry)
  const provider = projectProviderFailure(row?.providerFailure)
  const fault = row?.error
  const raw = typeof fault === 'string' ? fault : fault?.code
  const taskCode = aliases.get(raw) ?? projectErrorCode(raw)
  const legacyStatus = isStatus(row?.providerDenied) ? row.providerDenied : isStatus(fault?.status) ? fault.status : null
  const parts = [retry ? `重试 ${retry.attempts}/${retry.limit} · ${states[retry.state]}` : '重试未记录']
  if (retry?.state === 'waiting' && retry.nextRetryAt) {
    const time = new Date(retry.nextRetryAt).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
    parts.push('下次重试 ' + time)
  }

  // DSH can report the same HTTP failure through a generic fault and the retry snapshot.
  const generic = !taskCode || raw === 'upstream_error' || raw === 'provider_denied'
  const matchingCode = generic && legacyStatus && legacyStatus === retry?.status ? retry.error : null
  const current = provider?.code ?? matchingCode ?? taskCode
  const status = provider?.status ?? legacyStatus
  const same = retry && current === retry.error && (!status || !retry.status || status === retry.status)
  const currentStatus = status ?? (same ? retry.status : null)
  if (current || currentStatus || fault) {
    const prefix = same && retry.state === 'recovered' ? '此前失败　' : ''
    parts.push(prefix + describe(current, currentStatus))
  }
  // A local stop may have a different cause from the last failed request.
  if (provider && taskCode && taskCode !== current && !aliases.has(raw)) parts.push(describe(taskCode, null))
  if (retry && !same && (retry.error || retry.status && retry.status !== currentStatus)) {
    parts.push('此前失败　' + describe(retry.error, retry.status))
  }
  return parts.join(' · ')
}
