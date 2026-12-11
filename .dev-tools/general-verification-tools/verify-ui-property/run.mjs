#!/usr/bin/env node
// verify-ui-property：界面级随机属性探索原子。
//
// 外层（默认）：解析 --seed / --steps / --backend-exe；缺省侧车时在系统临时目录
//   现场编译最新 Go 侧车，再以 eucli-inst run 托管 launch/eucli-inst.toml
//   （动态端口 + 租约目录），运行后核验 protect: clean、租约回收、报告与截图。
// 内层（--inner）：由 eucli-inst 注入 EUCLI_INST_* 环境变量后运行，负责：
//   以 mulberry32(seed) 驱动确定性加权动作序列，用无头 playwright-cli 连续操作
//   真实页面，并在每一步后校验硬不变量；失败时留存最小复现种子、动作轨迹、
//   故障截图与复现命令。
//
// 动作空间全部为安全交互：只聚焦授权按钮，绝不点击触发
// everything.setup.enableGlobal，也不触碰宿主机生产 Everything 服务。
//
// 纯 Node ESM，零第三方依赖；所有等待均为带超时上限的条件轮询。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const TOOL_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-ui-property/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(TOOL_DIR, '..', '..', '..')
const MANIFEST = 'launch/eucli-inst.toml'
const REPORT_FILE = 'verify-ui-property.report.json'
const FAILURE_SCREENSHOT_FILE = 'ui-property-failure.png'
const FINAL_SCREENSHOT_FILE = 'ui-property-final.png'
const INNER_MARKER = '[verify-ui-property] PASS'
const OUTER_RESULT_MARKER = '[verify-ui-property] OUTER PASS'

const DEFAULT_SEED = 20261210
const DEFAULT_STEPS = 24
const MIN_STEPS = 1
const MAX_STEPS = 500
const RPC_TIMEOUT_MS = 15_000
const UI_READY_TIMEOUT_MS = 30_000
const POLL_INTERVAL_MS = 250
const PLAYWRIGHT_TIMEOUT_MS = 120_000

// 加权动作空间：reload 权重最低，避免频繁打断页面时序；
// 所有动作都不改变应用的持久状态，更不会触发全局索引授权。
const ACTIONS = [
  { name: 'focus_consent_button', weight: 5 },
  { name: 'press_tab_or_escape', weight: 4 },
  { name: 'resize_viewport', weight: 3 },
  { name: 'check_ws_health_or_access_roundtrip', weight: 2 },
  { name: 'reload_page', weight: 1 },
]

const ACTION_NAMES = new Set(ACTIONS.map(action => action.name))
const RESIZE_VIEWPORTS = [
  [960, 640],
  [1180, 760],
  [1280, 800],
  [1440, 900],
]

const UI_STATE_EXPR =
  "() => { const app = document.querySelector('.everything-app'); " +
  "const topbar = document.querySelector('.everything-topbar'); " +
  "const dialog = document.querySelector('[role=dialog]'); " +
  "const primary = document.querySelector('.everything-consent-primary'); " +
  "const errorCard = document.querySelector('.everything-error-card'); " +
  'return { ok: Boolean(app && topbar && dialog && primary && !primary.disabled && !errorCard), ' +
  'app: Boolean(app), topbar: Boolean(topbar), dialog: Boolean(dialog), ' +
  'primaryEnabled: Boolean(primary && !primary.disabled), errorCard: Boolean(errorCard) } }'

const INSTALL_LISTENERS_EXPR =
  '() => { window.__everythingPropertyErrors = []; ' +
  "window.addEventListener('error', event => { " +
  "window.__everythingPropertyErrors.push(String(event.message || event.error || 'error')) }); " +
  "window.addEventListener('unhandledrejection', event => { " +
  "window.__everythingPropertyErrors.push(String(event.reason && event.reason.message || event.reason || 'unhandledrejection')) }); " +
  'return true }'

const COLLECT_EXCEPTIONS_EXPR = '() => window.__everythingPropertyErrors || []'

class ToolError extends Error {}

function log(message) {
  process.stdout.write(`[verify-ui-property] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function assertCheck(condition, message) {
  if (!condition) throw new ToolError(message)
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function requiredEnv(name) {
  const value = String(process.env[name] || '').trim()
  if (!value) throw new ToolError(`缺少必需环境变量 ${name}`)
  return value
}

function parsePort(raw, name) {
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ToolError(`${name} 必须是 1..65535 的整数：${raw}`)
  }
  return port
}

function normalizedPath(value) {
  const resolved = path.resolve(String(value || ''))
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

function samePath(left, right) {
  return normalizedPath(left) === normalizedPath(right)
}

function outputText(result) {
  return `${result.stdout || ''}${result.stderr || ''}`.trim()
}

// Windows 上 playwright-cli 是 .cmd shim，必须经 cmd.exe 解析；
// 参数在此统一做保守引用，遇到无法安全传递的字符直接快速失败。
function quoteCmdArgument(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (raw.includes('"') || raw.includes('%')) {
    throw new ToolError(`命令参数包含不支持的字符：${raw}`)
  }
  if (!/[\s&|<>^()]/.test(raw)) return raw
  return `"${raw}"`
}

function runCliCommand(command, args, options = {}) {
  const cwd = options.cwd || REPO_ROOT
  const timeout = options.timeoutMs || 180_000
  const common = {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    timeout,
    maxBuffer: 32 * 1024 * 1024,
  }
  if (process.platform === 'win32') {
    const line = [command, ...args].map(quoteCmdArgument).join(' ')
    return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], {
      ...common,
      windowsVerbatimArguments: true,
    })
  }
  return spawnSync(command, args, common)
}

function runCommandOrThrow(label, command, args, options = {}) {
  const result = runCliCommand(command, args, options)
  if (result.error) throw new ToolError(`「${label}」无法执行：${errorText(result.error)}`)
  if (result.status !== 0) {
    throw new ToolError(`「${label}」失败（exit=${result.status}）：\n${outputText(result)}`)
  }
  return result
}

async function waitForCondition(label, probe, timeoutMs = UI_READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  let lastState = null
  let lastError = null
  while (Date.now() < deadline) {
    try {
      lastState = await probe()
      if (lastState?.ok) return lastState
    } catch (error) {
      lastError = error
    }
    await delay(POLL_INTERVAL_MS)
  }
  const detail = lastError
    ? `最后错误：${errorText(lastError)}`
    : `最后状态：${JSON.stringify(lastState)}`
  throw new ToolError(`等待「${label}」超时（${timeoutMs}ms）；${detail}`)
}

// ---------------------------------------------------------------------------
// 确定性伪随机
// ---------------------------------------------------------------------------

// Mulberry32：只依赖 32 位整数运算与种子，绝不读取时钟或 Math.random()。
function mulberry32(seed) {
  let state = seed >>> 0
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}

function chooseAction(random) {
  const totalWeight = ACTIONS.reduce((total, action) => total + action.weight, 0)
  let ticket = random() * totalWeight
  for (const action of ACTIONS) {
    ticket -= action.weight
    if (ticket < 0) return action.name
  }
  return ACTIONS[ACTIONS.length - 1].name
}

function buildActionParams(action, random) {
  if (action === 'press_tab_or_escape') {
    return { key: random() < 0.5 ? 'Tab' : 'Escape' }
  }
  if (action === 'resize_viewport') {
    const [width, height] = RESIZE_VIEWPORTS[Math.floor(random() * RESIZE_VIEWPORTS.length)]
    return { width, height }
  }
  return {}
}

// ---------------------------------------------------------------------------
// 无头 playwright-cli 适配
// ---------------------------------------------------------------------------

function playwrightSessionName(leaseId) {
  const sanitized = leaseId.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80)
  return `ui-property-${sanitized || 'lease'}`
}

function runPlaywright(session, args, cwd, timeoutMs = PLAYWRIGHT_TIMEOUT_MS) {
  return runCliCommand('playwright-cli', [`-s=${session}`, ...args], { cwd, timeoutMs })
}

function playwrightEval(session, expression, cwd) {
  const result = runPlaywright(session, ['eval', expression, '--json'], cwd)
  if (result.error) throw new ToolError(`playwright eval 无法执行：${errorText(result.error)}`)
  if (result.status !== 0) {
    throw new ToolError(`playwright eval 失败（exit=${result.status}）：\n${outputText(result)}`)
  }
  let payload = null
  try {
    payload = JSON.parse(result.stdout)
  } catch {
    throw new ToolError(`playwright eval 输出不是 JSON：${String(result.stdout).trim()}`)
  }
  if (payload?.isError) throw new ToolError(`页面脚本执行失败：${payload.error || '未知错误'}`)
  if (!Object.hasOwn(payload || {}, 'result')) return undefined
  const raw = payload.result
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

function playwrightConsoleErrorCount(session, cwd) {
  const result = runPlaywright(session, ['console', 'error', '--json'], cwd)
  if (result.error) throw new ToolError(`playwright console 无法执行：${errorText(result.error)}`)
  if (result.status !== 0) {
    throw new ToolError(`playwright console 失败（exit=${result.status}）：\n${outputText(result)}`)
  }
  let payload = null
  try {
    payload = JSON.parse(result.stdout)
  } catch {
    throw new ToolError(`playwright console 输出不是 JSON：${String(result.stdout).trim()}`)
  }
  const text = String(payload?.result || '')
  const match = text.match(/Errors:\s*(\d+)/)
  if (!match) throw new ToolError(`无法解析 console error 统计：${text.trim()}`)
  return { count: Number(match[1]), text }
}

// ---------------------------------------------------------------------------
// 本机 WebSocket 控制面往返
// ---------------------------------------------------------------------------

class RpcClient {
  constructor(url, token) {
    this.url = url
    this.token = token
    this.ws = null
    this.seq = 0
    this.pending = new Map()
  }

  async open() {
    const wsUrl = new URL(this.url)
    wsUrl.searchParams.set('token', this.token)
    const ws = new WebSocket(wsUrl.toString())
    this.ws = ws
    ws.addEventListener('message', event => this.handleMessage(event))
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new ToolError('连接 everything-backend 超时')), RPC_TIMEOUT_MS)
      ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolve()
      }, { once: true })
      ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new ToolError('连接 everything-backend 失败'))
      }, { once: true })
    })
  }

  handleMessage(event) {
    let frame = null
    try {
      frame = JSON.parse(String(event.data))
    } catch {
      return
    }
    if (!frame || frame.type !== 'response') return
    const entry = this.pending.get(String(frame.id || ''))
    if (!entry) return
    this.pending.delete(frame.id)
    clearTimeout(entry.timer)
    if (frame.ok) entry.resolve(frame.result)
    else entry.reject(new ToolError(String(frame.error?.message || '后台请求失败')))
  }

  request(method, params = {}) {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new ToolError('后台未连接'))
    return new Promise((resolve, reject) => {
      const id = `verify-ui-property-${Date.now()}-${++this.seq}`
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new ToolError(`${method} 请求超时`))
      }, RPC_TIMEOUT_MS)
      this.pending.set(id, { resolve, reject, timer })
      ws.send(JSON.stringify({ id, type: 'request', method, params }))
    })
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close()
      } catch {
        // 关闭路径不掩盖原始错误。
      }
    }
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new ToolError('后台连接已关闭'))
    }
    this.pending.clear()
  }
}

// 每次都用独立连接读取端点：开发服务器的 keep-alive 空闲回收会与连接池复用
// 产生偶发竞态，这里显式关闭复用，换取确定性。
function httpGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = http.get(url, { agent: false, timeout: timeoutMs }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        const status = response.statusCode || 0
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          resolve({ status, payload: JSON.parse(text) })
        } catch {
          reject(new ToolError(`开发桥接端点输出不是 JSON：${text.trim()}`))
        }
      })
    })
    request.on('timeout', () => request.destroy(new ToolError(`开发桥接端点请求超时（${timeoutMs}ms）`)))
    request.on('error', error => reject(new ToolError(`开发桥接端点请求失败：${errorText(error)}`)))
  })
}

async function checkControlPlaneRoundtrip(webPort, dataDir) {
  const endpointUrl = `http://127.0.0.1:${webPort}/__everything_dev_endpoint`
  const response = await httpGetJson(endpointUrl, RPC_TIMEOUT_MS)
  assertCheck(response.status === 200, `开发桥接端点状态码 = ${response.status}，期望 200`)
  const endpoint = response.payload
  assertCheck(
    typeof endpoint?.url === 'string' && endpoint.url.startsWith('ws://127.0.0.1:'),
    `开发桥接端点 url 非法：${endpoint?.url}`
  )
  assertCheck(typeof endpoint?.token === 'string' && endpoint.token.length > 0, '开发桥接端点 token 为空')

  const client = new RpcClient(endpoint.url, endpoint.token)
  try {
    await client.open()
    const health = await client.request('everything.health')
    assertCheck(
      typeof health?.dataDir === 'string' && samePath(health.dataDir, dataDir),
      `health.dataDir 与租约不一致：${health?.dataDir}`
    )
    assertCheck(health?.channel === 'dev', `health.channel = ${health?.channel}，期望 dev`)
    assertCheck(health?.setup && typeof health.setup === 'object', 'health.setup 缺失')
    return { endpointUrl: endpoint.url, channel: health.channel }
  } finally {
    client.close()
  }
}

// ---------------------------------------------------------------------------
// 内层：逐步随机探索
// ---------------------------------------------------------------------------

async function verifyInvariants(session, evidenceDir, label) {
  const state = await waitForCondition(`${label} 后主界面就绪`, () =>
    playwrightEval(session, UI_STATE_EXPR, evidenceDir)
  )
  const consoleStats = playwrightConsoleErrorCount(session, evidenceDir)
  assertCheck(
    consoleStats.count === 0,
    `${label} 后 console error = ${consoleStats.count}，期望 0：\n${consoleStats.text}`
  )
  const exceptions = playwrightEval(session, COLLECT_EXCEPTIONS_EXPR, evidenceDir)
  assertCheck(
    Array.isArray(exceptions) && exceptions.length === 0,
    `${label} 后未捕获异常：${JSON.stringify(exceptions)}`
  )
  return { state, consoleErrors: consoleStats.count }
}

async function performAction(action, params, session, evidenceDir, webPort, dataDir) {
  if (action === 'focus_consent_button') {
    // 只聚焦，不点击：绝不触发 everything.setup.enableGlobal。
    const result = playwrightEval(
      session,
      "() => { const button = document.querySelector('.everything-consent-primary'); " +
        'if (!button) return { focused: false }; button.focus(); ' +
        'return { focused: document.activeElement === button } }',
      evidenceDir
    )
    assertCheck(result?.focused === true, '授权按钮聚焦失败')
    return {}
  }
  if (action === 'press_tab_or_escape') {
    runCommandOrThrow('playwright press', 'playwright-cli', [`-s=${session}`, 'press', params.key], {
      cwd: evidenceDir,
    })
    return {}
  }
  if (action === 'resize_viewport') {
    runCommandOrThrow(
      'playwright resize',
      'playwright-cli',
      [`-s=${session}`, 'resize', String(params.width), String(params.height)],
      { cwd: evidenceDir }
    )
    const viewport = playwrightEval(
      session,
      '() => ({ width: window.innerWidth, height: window.innerHeight })',
      evidenceDir
    )
    assertCheck(
      Number.isFinite(viewport?.width) && viewport.width > 0 && Number.isFinite(viewport?.height) && viewport.height > 0,
      `resize 后视口非法：${JSON.stringify(viewport)}`
    )
    return { viewport }
  }
  if (action === 'check_ws_health_or_access_roundtrip') {
    const roundtrip = await checkControlPlaneRoundtrip(webPort, dataDir)
    return { endpoint: roundtrip.endpointUrl, channel: roundtrip.channel }
  }
  if (action === 'reload_page') {
    runCommandOrThrow('playwright reload', 'playwright-cli', [`-s=${session}`, 'reload'], {
      cwd: evidenceDir,
    })
    // reload 会重建页面上下文，必须重新安装异常监听再校验。
    playwrightEval(session, INSTALL_LISTENERS_EXPR, evidenceDir)
    return {}
  }
  throw new ToolError(`未知动作：${action}`)
}

async function runInner(options) {
  const webPort = parsePort(requiredEnv('EUCLI_INST_PORT_WEB'), 'EUCLI_INST_PORT_WEB')
  const dataDir = requiredEnv('EUCLI_INST_DATA_DIR')
  const evidenceDir = requiredEnv('EUCLI_INST_EVIDENCE_DIR')
  const leaseId = requiredEnv('EUCLI_INST_LEASE_ID')
  fs.mkdirSync(evidenceDir, { recursive: true })

  const session = playwrightSessionName(leaseId)
  const reportPath = path.join(evidenceDir, REPORT_FILE)
  const reproduceCommand =
    `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs ` +
    `--seed ${options.seed} --steps ${options.steps}`
  const trace = []
  let failedStep = 0

  try {
    runCommandOrThrow('playwright open', 'playwright-cli', [`-s=${session}`, 'open', `http://127.0.0.1:${webPort}/`], {
      cwd: evidenceDir,
    })
    runCommandOrThrow(
      'playwright resize',
      'playwright-cli',
      [`-s=${session}`, 'resize', String(RESIZE_VIEWPORTS[2][0]), String(RESIZE_VIEWPORTS[2][1])],
      { cwd: evidenceDir }
    )
    playwrightEval(session, INSTALL_LISTENERS_EXPR, evidenceDir)
    await verifyInvariants(session, evidenceDir, '初始加载')
    log(`初始主界面就绪；seed=${options.seed} steps=${options.steps}`)

    const random = mulberry32(options.seed)
    for (let step = 1; step <= options.steps; step += 1) {
      failedStep = step
      const action = chooseAction(random)
      const params = buildActionParams(action, random)
      const entry = { step, action, params, ok: false }
      trace.push(entry)
      try {
        const detail = await performAction(action, params, session, evidenceDir, webPort, dataDir)
        const invariants = await verifyInvariants(session, evidenceDir, `第 ${step} 步 ${action}`)
        entry.ok = true
        entry.consoleErrors = invariants.consoleErrors
        entry.uiState = invariants.state
        entry.detail = detail
        log(`PASS step=${step} action=${action}${Object.keys(params).length ? ` params=${JSON.stringify(params)}` : ''}`)
      } catch (error) {
        entry.error = errorText(error)
        throw error
      }
    }

    await verifyInvariants(session, evidenceDir, '终态')
    const screenshotPath = path.join(evidenceDir, FINAL_SCREENSHOT_FILE)
    runCommandOrThrow(
      'playwright screenshot',
      'playwright-cli',
      [`-s=${session}`, 'screenshot', '--filename', screenshotPath],
      { cwd: evidenceDir }
    )
    const screenshotBytes = fs.statSync(screenshotPath).size
    assertCheck(screenshotBytes > 1024, `终态截图 ${FINAL_SCREENSHOT_FILE} 仅 ${screenshotBytes} 字节`)

    const report = {
      ok: true,
      tool: 'verify-ui-property',
      seed: options.seed,
      steps: options.steps,
      leaseId,
      webPort,
      dataDir,
      evidenceDir,
      actions: ACTIONS,
      trace,
      reproduceCommand,
      screenshot: FINAL_SCREENSHOT_FILE,
      screenshotBytes,
      finishedAt: new Date().toISOString(),
    }
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    log(`终态截图：${FINAL_SCREENSHOT_FILE}（${screenshotBytes} bytes）`)
    log(`${INNER_MARKER} report=${reportPath}`)
  } catch (error) {
    let failureScreenshot = ''
    try {
      const screenshotPath = path.join(evidenceDir, FAILURE_SCREENSHOT_FILE)
      const screenshotResult = runPlaywright(
        session,
        ['screenshot', '--filename', screenshotPath],
        evidenceDir,
        30_000
      )
      if (screenshotResult.status === 0 && fs.existsSync(screenshotPath)) {
        failureScreenshot = FAILURE_SCREENSHOT_FILE
      } else {
        log(`故障截图未能留证：${outputText(screenshotResult)}`)
      }
    } catch (screenshotError) {
      log(`故障截图异常：${errorText(screenshotError)}`)
    }
    const report = {
      ok: false,
      tool: 'verify-ui-property',
      seed: options.seed,
      steps: options.steps,
      leaseId,
      webPort,
      dataDir,
      evidenceDir,
      failedStep,
      trace,
      reproduceCommand,
      failureScreenshot,
      error: errorText(error),
      finishedAt: new Date().toISOString(),
    }
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    process.stderr.write(`[verify-ui-property] 复现命令：${reproduceCommand}\n`)
    throw error
  } finally {
    const closeResult = runPlaywright(session, ['close'], evidenceDir, 30_000)
    if (closeResult.status !== 0) log(`playwright close 未成功（可能会话从未建立）：${outputText(closeResult)}`)
  }
}

// ---------------------------------------------------------------------------
// 外层编排
// ---------------------------------------------------------------------------

function usageText() {
  return [
    '用法：node .dev-tools/general-verification-tools/verify-ui-property/run.mjs [options]',
    '',
    '选项：',
    `  --seed <safeInt>    确定性伪随机种子（默认 ${DEFAULT_SEED}）`,
    `  --steps <1..${MAX_STEPS}>  随机交互步数（默认 ${DEFAULT_STEPS}）`,
    '  --backend-exe <path>  复用已有 Go 侧车（缺省时现场编译到系统临时目录）',
    '  -h, --help          显示本帮助',
    '',
    '内层模式：--inner（由外层经 eucli-inst 注入 EUCLI_INST_* 后调用，不手工直调）',
    '复现失败：以报告中的 seed 与 steps 重新执行同一条外层命令即可。',
  ].join('\n')
}

function parseSafeInteger(raw, name) {
  const text = String(raw).trim()
  if (!/^-?\d+$/.test(text)) throw new ToolError(`${name} 必须是十进制安全整数：${raw}`)
  const value = Number(text)
  if (!Number.isSafeInteger(value)) throw new ToolError(`${name} 超出安全整数范围：${raw}`)
  return value
}

function parseSteps(raw) {
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) throw new ToolError(`--steps 必须是整数：${raw}`)
  const value = Number(text)
  if (value < MIN_STEPS || value > MAX_STEPS) {
    throw new ToolError(`--steps 必须在 ${MIN_STEPS}..${MAX_STEPS} 之间：${raw}`)
  }
  return value
}

function parseArgs(argv) {
  const options = { inner: false, backendExe: '', seed: DEFAULT_SEED, steps: DEFAULT_STEPS, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '-h' || arg === '--help') {
      options.help = true
      continue
    }
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--seed' || arg === '--steps' || arg === '--backend-exe') {
      const value = argv[++index]
      if (value === undefined) throw new ToolError(`${arg} 缺少取值\n\n${usageText()}`)
      if (arg === '--seed') options.seed = parseSafeInteger(value, '--seed')
      else if (arg === '--steps') options.steps = parseSteps(value)
      else options.backendExe = value
      continue
    }
    throw new ToolError(`未知参数：${arg}\n\n${usageText()}`)
  }
  if (options.inner && options.backendExe) throw new ToolError('--backend-exe 只能用于外层模式')
  return options
}

function buildBackendInTempDir() {
  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'everything-ui-property-backend-'))
  const backendExe = path.join(buildDir, 'everything-backend.exe')
  log(`编译最新 everything-backend.exe：${backendExe}`)
  const result = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    windowsHide: true,
    timeout: 10 * 60 * 1000,
  })
  if (result.error) {
    fs.rmSync(buildDir, { recursive: true, force: true })
    throw new ToolError(`go build 无法执行：${errorText(result.error)}`)
  }
  if (result.status !== 0) {
    fs.rmSync(buildDir, { recursive: true, force: true })
    throw new ToolError(`go build 失败（exit=${result.status}）`)
  }
  return { buildDir, backendExe }
}

function verifyLeaseReleased(leaseId) {
  const leaseResult = runCommandOrThrow('eucli-inst ls --json', 'eucli-inst', ['ls', '--json'])
  let leasePayload = null
  try {
    leasePayload = JSON.parse(leaseResult.stdout)
  } catch {
    throw new ToolError(`eucli-inst ls --json 输出不是 JSON：${String(leaseResult.stdout).trim()}`)
  }
  assertCheck(leasePayload?.ok === true, 'eucli-inst ls --json 返回非 ok')
  const leases = Array.isArray(leasePayload.data) ? leasePayload.data : []
  assertCheck(
    !leases.some(lease => lease?.leaseId === leaseId),
    `租约 ${leaseId} 未彻底回收，仍出现在 eucli-inst ls 中`
  )
}

function verifyEvidence(evidenceDir, options) {
  const reportPath = path.join(evidenceDir, REPORT_FILE)
  assertCheck(fs.existsSync(reportPath), `缺少报告：${reportPath}`)
  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
  assertCheck(report?.ok === true, `报告 ok 不为 true：${reportPath}`)
  assertCheck(report?.seed === options.seed, `报告 seed = ${report?.seed}，期望 ${options.seed}`)
  assertCheck(report?.steps === options.steps, `报告 steps = ${report?.steps}，期望 ${options.steps}`)
  assertCheck(Array.isArray(report?.trace), '报告缺少 trace 数组')
  assertCheck(report.trace.length === options.steps, `报告 trace 长度 = ${report.trace.length}，期望 ${options.steps}`)
  for (const [index, entry] of report.trace.entries()) {
    assertCheck(entry?.step === index + 1, `报告 trace 第 ${index + 1} 项 step 不连续：${entry?.step}`)
    assertCheck(ACTION_NAMES.has(entry?.action), `报告 trace 第 ${index + 1} 项动作未知：${entry?.action}`)
    assertCheck(entry?.ok === true, `报告 trace 第 ${index + 1} 项未通过：${JSON.stringify(entry)}`)
  }
  const screenshotPath = path.join(evidenceDir, FINAL_SCREENSHOT_FILE)
  assertCheck(fs.existsSync(screenshotPath), `缺少终态截图：${screenshotPath}`)
  const screenshotBytes = fs.statSync(screenshotPath).size
  assertCheck(screenshotBytes > 1024, `终态截图不足 1KB：${screenshotPath}`)
  return { report, reportPath, screenshotPath, screenshotBytes }
}

function runOuter(options) {
  let buildDir = ''
  let backendExe = ''
  try {
    if (options.backendExe) {
      backendExe = path.resolve(options.backendExe)
      if (!fs.existsSync(backendExe)) throw new ToolError(`--backend-exe 不存在：${backendExe}`)
      log(`使用外部侧车：${backendExe}`)
    } else {
      const built = buildBackendInTempDir()
      buildDir = built.buildDir
      backendExe = built.backendExe
    }

    const args = [
      'run',
      '--repo',
      REPO_ROOT,
      '--manifest',
      MANIFEST,
      '--var',
      `backend_exe=${backendExe}`,
      '--',
      'node',
      SCRIPT_PATH,
      '--inner',
      '--seed',
      String(options.seed),
      '--steps',
      String(options.steps),
    ]
    log(`eucli-inst run ${args.join(' ')}`)
    const result = spawnSync('eucli-inst', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 20 * 60 * 1000,
      maxBuffer: 32 * 1024 * 1024,
    })
    const output = `${result.stdout || ''}${result.stderr || ''}`
    process.stdout.write(output)
    if (result.error) throw new ToolError(`eucli-inst run 无法执行：${errorText(result.error)}`)
    if (result.status !== 0) throw new ToolError(`eucli-inst run 失败（exit=${result.status}）`)

    assertCheck(output.includes('protect: clean'), 'eucli-inst 输出缺少 protect: clean')
    assertCheck(output.includes(INNER_MARKER), 'eucli-inst 输出缺少内层 PASS 标记')

    const leaseMatch = output.match(/run finished: lease\s+(\S+)/)
    assertCheck(Boolean(leaseMatch), '无法从 eucli-inst 输出解析租约 ID')
    const evidenceMatch = output.match(/^\s*evidence:\s*(.+)$/m)
    assertCheck(Boolean(evidenceMatch), '无法从 eucli-inst 输出解析 evidence 目录')
    const leaseId = leaseMatch[1]
    const evidenceDir = evidenceMatch[1].trim()

    verifyLeaseReleased(leaseId)
    const evidence = verifyEvidence(evidenceDir, options)

    log(`租约 ${leaseId} 已回收；evidence=${evidenceDir}`)
    log(`终态截图：${evidence.screenshotPath}（${evidence.screenshotBytes} bytes）`)
    log(
      `随机探索通过：seed=${options.seed} steps=${options.steps} trace=${evidence.report.trace.length}`
    )
    log(`${OUTER_RESULT_MARKER} lease=${leaseId}`)
  } finally {
    if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true })
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(`${usageText()}\n`)
    return
  }
  if (options.inner) await runInner(options)
  else runOuter(options)
}

main().catch(error => {
  process.stderr.write(`[verify-ui-property] 错误：${errorText(error)}\n`)
  process.exitCode = 1
})
