import {terminalText} from './terminal-input.mjs'
import {errorView} from './error-view.mjs'

const UNKNOWN = '未知'
const hostPath = /^(?:[A-Za-z]:[\\/]|\\\\|\/|~[\\/]|(?:file|ssh):\/\/)/i

const stateNames = {
  pending: '进行中',
  applied: '已完成',
  review: '待复核',
  blocked: '受阻',
  interrupted: '已中断'
}
const taskStateNames = {
  queued: '排队中',
  running: '运行中',
  held: '已暂停',
  blocked: '受阻',
  review: '待复核',
  unknown: '未知'
}
const stageNames = {
  normal: '正常',
  warn: '限制扩读',
  finish: '收尾',
  handoff: '交接',
  commit: '仅限提交',
  stop: '保护停止',
  invalid: '用量异常',
  offline: '离线'
}

function safeText(value, fallback = UNKNOWN) {
  if (typeof value !== 'string') return fallback
  const result = terminalText(value).replace(/[\n\u2028\u2029]/g, ' ').trim()
  return !result || hostPath.test(result) ? fallback : result
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function countText(value) {
  const number = count(value)
  return number === null ? UNKNOWN : String(number)
}

function flag(value, yes, no) {
  return value === true ? yes : value === false ? no : UNKNOWN
}

function state(value, names = stateNames) {
  return names[value] || UNKNOWN
}

function accountItems(snapshot) {
  return Array.isArray(snapshot?.accounts) ? snapshot.accounts : null
}

function currentAccount(snapshot, items) {
  if (!items || typeof snapshot?.account !== 'string') return null
  const index = items.findIndex(item => item && item.id === snapshot.account)
  return index < 0 ? null : {index, item: items[index]}
}

function provider(value) {
  return value === 'free' ? '免费' : value === 'ws' ? '开发者计划 WebSocket' : UNKNOWN
}

function pauseText(snapshot) {
  const reasons = []
  let known = false
  if (typeof snapshot?.transport?.paused === 'boolean') {
    known = true
    if (snapshot.transport.paused) reasons.push('传输保护')
  }
  if (typeof snapshot?.quotaPaused === 'boolean') {
    known = true
    if (snapshot.quotaPaused) reasons.push('额度')
  }
  if (typeof snapshot?.operatorPaused === 'boolean') {
    known = true
    if (snapshot.operatorPaused) reasons.push('手动')
  } else if (count(snapshot?.operatorUntil) !== null) {
    known = true
    if (snapshot.operatorUntil > 0) reasons.push('手动')
  }
  if (reasons.length) return `已暂停（${reasons.join('、')}）`
  return known ? '未暂停' : UNKNOWN
}

function projectName(value) {
  return safeText(value)
}

function batchLines(snapshot) {
  if (!Array.isArray(snapshot?.batches)) return ['可选择的批次：未知']
  if (!snapshot.batches.length) return ['可选择的批次：无']
  return [
    `可选择的批次（${snapshot.batches.length}）`,
    ...snapshot.batches.map((item, index) => {
      const running = countText(item?.running)
      const queued = countText(item?.queued)
      return `${index + 1}. ${projectName(item?.project)} · ${timeText(item?.start)} · 状态：${state(item?.state)} · 运行：${running} · 排队：${queued}`
    })
  ]
}

export function overview(snapshot) {
  const items = accountItems(snapshot)
  const current = currentAccount(snapshot, items)
  const currentName = current ? safeText(current.item?.name) : UNKNOWN
  const currentNumber = current ? String(current.index + 1) : UNKNOWN
  const concurrency = count(snapshot?.occupied) ?? count(snapshot?.running)
  return [
    'Pirten · Codex CLI '+(snapshot?.version||'')+'　终端面板',
    ...(snapshot?.incomplete ? ['部分记录不可读或超出显示范围，统计可能不完整。'] : []),
    `当前账号：第 ${currentNumber} 个 · ${currentName}`,
    `当前并发：${countText(concurrency)} · 排队：${countText(snapshot?.queued)}`,
    `并发配置：${countText(snapshot?.limit)}`,
    `暂停：${pauseText(snapshot)}`,
    ...(snapshot?.operatorUntil ? ['暂停截止　'+timeText(snapshot.operatorUntil)] : []),
    ...batchLines(snapshot)
  ].join('\n')
}

export function accounts(snapshot) {
  const items = accountItems(snapshot)
  if (items === null) return '账号配置：未知'
  if (!items.length) return '账号配置：无账号'
  const current = currentAccount(snapshot, items)
  return [
    `账号列表（${items.length}）`,
    ...items.map((item, index) => {
      const marker = current?.index === index ? '当前 · ' : ''
      const retention = item?.storage === 'permanent' ? '永久保存' : item?.storage === 'temporary' ?
        (item.expiresAt <= Date.now() ? '临时已过期' : '临时至 '+timeText(item.expiresAt)) : '旧版存储'
      return `${index + 1}. ${marker}名称：${safeText(item?.name)} · 类型：${provider(item?.provider)} · 并发配置：${countText(item?.limit)} · 已确认：${countText(item?.confirmed)} · ${retention}`
    })
  ].join('\n')
}

function modelName(value) {
  return value === 'gpt-6.3-astra' ? value : UNKNOWN
}

function effortName(value) {
  return value === 'high' ? '高' : value === 'ultra' ? '超高' : UNKNOWN
}

function taskLines(row, index) {
  const calls = countText(row?.calls)
  const peakInput = countText(row?.peakInput)
  const stageName = stage(row?.stage)
  const issues = [row?.short ? '短会话' : '', row?.usageHealthy===false ? '计量待核实' : ''].filter(Boolean)
  const pending = count(row?.pendingTools)
  const unmatched = count(row?.unmatchedTools)
  const tools = pending === null && unmatched === null
    ? '未知'
    : `待返回 ${countText(row?.pendingTools)} · 未配对 ${countText(row?.unmatchedTools)}`
  const changed = count(row?.changed)
  const saved = flag(row?.sessionRecorded, '会话 ID 已登记', '会话 ID 未登记')
  const expiry = row?.expiresAt ? (row.expiresAt > Date.now() ? ' · 封存至 ' + timeText(row.expiresAt) : ' · 封存期已过') : ''
  const patch = `${flag(row?.patch, '已记录', '未记录')} · 文件 ${changed === null ? UNKNOWN : changed + ' 个'}`
  return [
    `任务 ${index + 1}：${state(row?.state, taskStateNames)}`,
    '  原计划项　'+countText(row?.item),
    `  预算：调用 ${calls} 次 · 输入峰值 ${peakInput} · 阶段：${stageName}`,
    '  ' + errorView(row),
    `  工具配对：${tools}`,
    `  补丁：${patch} · 交接：${flag(row?.handoffExists, '已登记', '未确认')}`,
    '  ' + (saved === UNKNOWN ? '未记录会话状态' : saved) + expiry,
    ...(issues.length ? ['  提示　'+issues.join(' · ')] : [])
  ]
}

function stage(value) {
  return stageNames[value] || UNKNOWN
}

export function batch(info, detail) {
  const rows = Array.isArray(detail?.rows) ? detail.rows : null
  const lines = [
    '启动时间　'+timeText(info?.start),
    `项目：${projectName(info?.project)}`,
    `状态：${state(info?.state)}`,
    `并发配置：${countText(info?.parallel)} · 当前运行：${countText(info?.running)} · 排队：${countText(info?.queued)}`,
    '并发限制　计划 '+countText(info?.requestedParallel)+' · 账号 '+countText(info?.accountLimit)+' · 仓库 '+countText(info?.repoLimit)+' · 本批峰值 '+countText(info?.peakRunning),
    `预算配置：模型 ${modelName(info?.model)} · 强度 ${effortName(info?.effort)} · 剩余 ${countText(info?.remaining)}`,
    `任务数：${rows === null ? UNKNOWN : rows.length}`
  ]
  if (rows === null) {
    lines.push('任务详情：未知')
  } else if (!rows.length) {
    lines.push('任务详情：无任务')
  } else {
    for (const [index, row] of rows.entries()) lines.push(...taskLines(row, index))
  }
  return lines.join('\n')
}

function timeText(value) {
  if (!Number.isFinite(value) || value < 0) return UNKNOWN
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return UNKNOWN
  return date.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC')
}

export function history(recent) {
  if (!Array.isArray(recent)) return '历史：未知'
  if (!recent.length) return '历史：无记录'
  return [
    `历史记录（${recent.length}）`,
    ...recent.map((item, index) => `历史 ${index + 1}：时间 ${timeText(item?.at)} · 调用 ${countText(item?.calls)} 次 · 输入峰值 ${countText(item?.peakInput)}`)
  ].join('\n')
}

export function workspaces(projects) {
  if (!Array.isArray(projects)) return '工作区：未知'
  if (!projects.length) return '工作区：无记录'
  return [
    `工作区（${projects.length}）`,
    ...projects.map((item, index) => `工作区 ${index + 1}：${projectName(item?.project)} · 批次数 ${countText(item?.count)} · 并发配置 ${countText(item?.repoLimit)}`)
  ].join('\n')
}
