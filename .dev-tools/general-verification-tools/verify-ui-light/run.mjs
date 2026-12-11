#!/usr/bin/env node
// verify-ui-light：轻量快检档界面自动化验收原子。
//
// 外层（默认）：可选用 --backend-exe；缺省时在系统临时目录现场编译 Go 侧车，
//   再以 eucli-inst run 托管 launch/eucli-inst.toml（动态端口 + 租约目录），
//   运行后核验 protect: clean、租约回收、截图与报告。
// 内层（--inner）：由 eucli-inst 注入 EUCLI_INST_* 环境变量后运行，负责：
//   开发桥接端点核验、真实本机 WebSocket 控制面持久化回环、无头 playwright-cli
//   主界面就绪 / reload / 异常与 console error 归零、截图与报告落盘。
//
// 纯 Node ESM，零第三方依赖；所有等待均为带超时上限的条件轮询。

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const TOOL_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-ui-light/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(TOOL_DIR, '..', '..', '..')
const MANIFEST = 'launch/eucli-inst.toml'
const REPORT_FILE = 'verify-ui-light.report.json'
const SCREENSHOT_FILE = 'ui-light-verified.png'
const INNER_MARKER = '[verify-ui-light] PASS'
const OUTER_RESULT_MARKER = '[verify-ui-light] OUTER PASS'
const REQUEST_TIMEOUT_MS = 15_000
const UI_READY_TIMEOUT_MS = 30_000
const POLL_INTERVAL_MS = 250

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
  '() => { window.__everythingVerifyErrors = []; ' +
  "window.addEventListener('error', event => { " +
  "window.__everythingVerifyErrors.push(String(event.message || event.error || 'error')) }); " +
  "window.addEventListener('unhandledrejection', event => { " +
  "window.__everythingVerifyErrors.push(String(event.reason && event.reason.message || event.reason || 'unhandledrejection')) }); " +
  'return true }'

const COLLECT_EXCEPTIONS_EXPR = '() => window.__everythingVerifyErrors || []'

class ToolError extends Error {}

function log(message) {
  process.stdout.write(`[verify-ui-light] ${message}\n`)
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
// 无头 playwright-cli 适配
// ---------------------------------------------------------------------------

function playwrightSessionName(leaseId) {
  const sanitized = leaseId.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80)
  return `ui-light-${sanitized || 'lease'}`
}

function runPlaywright(session, args, cwd, timeoutMs = 120_000) {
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
// 本机 WebSocket 控制面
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
      const timer = setTimeout(() => reject(new ToolError('连接 everything-backend 超时')), REQUEST_TIMEOUT_MS)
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
      const id = `verify-ui-light-${Date.now()}-${++this.seq}`
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new ToolError(`${method} 请求超时`))
      }, REQUEST_TIMEOUT_MS)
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

// ---------------------------------------------------------------------------
// 内层验收
// ---------------------------------------------------------------------------

async function verifyDevEndpoint(webPort, expectedDataDir) {
  const url = `http://127.0.0.1:${webPort}/__everything_dev_endpoint`
  const response = await fetch(url, { cache: 'no-store' })
  assertCheck(response.status === 200, `开发桥接端点状态码 = ${response.status}，期望 200`)
  const contentType = String(response.headers.get('content-type') || '')
  assertCheck(
    contentType === 'application/json; charset=utf-8',
    `开发桥接端点 Content-Type = ${contentType || '(empty)'}`
  )
  const cacheControl = String(response.headers.get('cache-control') || '')
  assertCheck(cacheControl.toLowerCase() === 'no-store', `开发桥接端点 Cache-Control = ${cacheControl || '(empty)'}`)
  const payload = await response.json()
  assertCheck(
    typeof payload?.url === 'string' && payload.url.startsWith('ws://127.0.0.1:'),
    `开发桥接端点 url 非法：${payload?.url}`
  )
  assertCheck(typeof payload?.token === 'string' && payload.token.length > 0, '开发桥接端点 token 为空')
  assertCheck(samePath(payload?.dataDir, expectedDataDir), `开发桥接端点 dataDir 与租约不一致：${payload?.dataDir}`)
  return payload
}

function accessKeyFiles(dataDir) {
  return fs
    .readdirSync(dataDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && /^everything-access-.*\.json$/.test(entry.name))
    .map(entry => path.join(dataDir, entry.name))
}

function accessKeysFromFiles(files) {
  const keys = []
  for (const file of files) {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (Array.isArray(doc.keys)) keys.push(...doc.keys)
  }
  return keys
}

async function verifyControlPlane(endpoint, dataDir, instance) {
  const client = new RpcClient(endpoint.url, endpoint.token)
  try {
    await client.open()

    const health = await client.request('everything.health')
    assertCheck(typeof health?.dataDir === 'string' && samePath(health.dataDir, dataDir), `health.dataDir 与租约不一致：${health?.dataDir}`)
    assertCheck(health?.channel === 'dev', `health.channel = ${health?.channel}，期望 dev`)
    assertCheck(health?.setup && typeof health.setup === 'object', 'health.setup 缺失')
    assertCheck(health?.runtime && typeof health.runtime === 'object', 'health.runtime 缺失')

    const setup = await client.request('everything.setup.get')
    assertCheck(setup?.configured === false, `setup.configured = ${setup?.configured}，期望 false`)
    const instanceName = String(setup?.state?.instanceName || '')
    assertCheck(instanceName.includes(instance), `setup.state.instanceName 未包含隔离实例：${instanceName}`)
    assertCheck(instanceName.startsWith('fast-window-everything-dev-'), `setup.state.instanceName 未派生隔离前缀：${instanceName}`)

    const created = await client.request('everything.access.createKey', { name: 'smoke-key-01' })
    const createdKey = Array.isArray(created?.keys) ? created.keys.find(entry => entry.name === 'smoke-key-01') : null
    assertCheck(Boolean(createdKey?.key), 'everything.access.createKey 未返回 smoke-key-01')

    const loaded = await client.request('everything.access.load')
    assertCheck(
      Array.isArray(loaded?.keys) && loaded.keys.some(entry => entry.key === createdKey.key),
      'everything.access.load 未读到 smoke-key-01'
    )
    const persisted = accessKeysFromFiles(accessKeyFiles(dataDir))
    assertCheck(
      persisted.some(entry => entry.key === createdKey.key && entry.name === 'smoke-key-01'),
      'smoke-key-01 未持久化到租约 data 目录'
    )

    const deleted = await client.request('everything.access.deleteKey', { key: createdKey.key })
    assertCheck(
      Array.isArray(deleted?.keys) && !deleted.keys.some(entry => entry.key === createdKey.key),
      'everything.access.deleteKey 未清理 smoke-key-01'
    )
    const reloaded = await client.request('everything.access.load')
    assertCheck(Array.isArray(reloaded?.keys) && reloaded.keys.length === 0, '删除后 access.load 仍然有密钥')
    const persistedAfter = accessKeysFromFiles(accessKeyFiles(dataDir))
    assertCheck(!persistedAfter.some(entry => entry.key === createdKey.key), '删除后租约 data 目录仍残留 smoke-key-01')
  } finally {
    client.close()
  }
}

async function verifyUi(session, evidenceDir, webPort) {
  const uiUrl = `http://127.0.0.1:${webPort}/`
  const openResult = runPlaywright(session, ['open', uiUrl], evidenceDir, 120_000)
  if (openResult.error) throw new ToolError(`playwright open 无法执行：${errorText(openResult.error)}`)
  if (openResult.status !== 0) {
    throw new ToolError(`playwright open 失败（exit=${openResult.status}）：\n${outputText(openResult)}`)
  }
  runCommandOrThrow('playwright resize', 'playwright-cli', [`-s=${session}`, 'resize', '1280', '800'], {
    cwd: evidenceDir,
  })

  playwrightEval(session, INSTALL_LISTENERS_EXPR, evidenceDir)
  await waitForCondition('主界面就绪', () => playwrightEval(session, UI_STATE_EXPR, evidenceDir))
  const initialConsole = playwrightConsoleErrorCount(session, evidenceDir)
  assertCheck(initialConsole.count === 0, `首次加载 console error = ${initialConsole.count}，期望 0：\n${initialConsole.text}`)
  const initialExceptions = playwrightEval(session, COLLECT_EXCEPTIONS_EXPR, evidenceDir)
  assertCheck(
    Array.isArray(initialExceptions) && initialExceptions.length === 0,
    `首次加载未捕获异常：${JSON.stringify(initialExceptions)}`
  )

  runCommandOrThrow('playwright reload', 'playwright-cli', [`-s=${session}`, 'reload'], { cwd: evidenceDir })
  playwrightEval(session, INSTALL_LISTENERS_EXPR, evidenceDir)
  const reloadedState = await waitForCondition('reload 后主界面就绪', () =>
    playwrightEval(session, UI_STATE_EXPR, evidenceDir)
  )
  const reloadedConsole = playwrightConsoleErrorCount(session, evidenceDir)
  assertCheck(reloadedConsole.count === 0, `reload 后 console error = ${reloadedConsole.count}，期望 0：\n${reloadedConsole.text}`)
  const reloadedExceptions = playwrightEval(session, COLLECT_EXCEPTIONS_EXPR, evidenceDir)
  assertCheck(
    Array.isArray(reloadedExceptions) && reloadedExceptions.length === 0,
    `reload 后未捕获异常：${JSON.stringify(reloadedExceptions)}`
  )

  const screenshotPath = path.join(evidenceDir, SCREENSHOT_FILE)
  runCommandOrThrow(
    'playwright screenshot',
    'playwright-cli',
    [`-s=${session}`, 'screenshot', '--filename', screenshotPath],
    { cwd: evidenceDir }
  )
  const screenshotBytes = fs.statSync(screenshotPath).size
  assertCheck(screenshotBytes > 1024, `截图 ${SCREENSHOT_FILE} 仅 ${screenshotBytes} 字节`)

  return {
    reloadedState,
    initialConsoleErrors: initialConsole.count,
    reloadedConsoleErrors: reloadedConsole.count,
    screenshotBytes,
    screenshot: SCREENSHOT_FILE,
  }
}

async function runInner() {
  const webPort = parsePort(requiredEnv('EUCLI_INST_PORT_WEB'), 'EUCLI_INST_PORT_WEB')
  const dataDir = requiredEnv('EUCLI_INST_DATA_DIR')
  const evidenceDir = requiredEnv('EUCLI_INST_EVIDENCE_DIR')
  const leaseId = requiredEnv('EUCLI_INST_LEASE_ID')
  const instance = requiredEnv('EUCLI_INST_INSTANCE')
  fs.mkdirSync(evidenceDir, { recursive: true })

  const session = playwrightSessionName(leaseId)
  const reportPath = path.join(evidenceDir, REPORT_FILE)
  const checks = []
  const record = (name, detail = '') => {
    checks.push(detail ? `${name}: ${detail}` : name)
    log(`PASS ${name}${detail ? `（${detail}）` : ''}`)
  }

  try {
    const endpoint = await verifyDevEndpoint(webPort, dataDir)
    record('开发桥接端点', `${endpoint.url}`)
    await verifyControlPlane(endpoint, dataDir, instance)
    record('控制面持久化回环', 'health / setup.get / access.createKey / load / deleteKey')
    const ui = await verifyUi(session, evidenceDir, webPort)
    record('主界面就绪与 reload', JSON.stringify(ui.reloadedState))
    record('console error 归零', `initial=${ui.initialConsoleErrors} reload=${ui.reloadedConsoleErrors}`)
    record('截图留证', `${ui.screenshot} (${ui.screenshotBytes} bytes)`)

    const report = {
      ok: true,
      tool: 'verify-ui-light',
      leaseId,
      instance,
      dataDir,
      evidenceDir,
      webPort,
      endpoint: { url: endpoint.url, dataDir: endpoint.dataDir },
      checks,
      screenshot: ui.screenshot,
      screenshotBytes: ui.screenshotBytes,
      consoleErrors: { initial: ui.initialConsoleErrors, reloaded: ui.reloadedConsoleErrors },
      exceptions: [],
      finishedAt: new Date().toISOString(),
    }
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    log(`${INNER_MARKER} report=${reportPath}`)
  } catch (error) {
    const report = {
      ok: false,
      tool: 'verify-ui-light',
      leaseId,
      instance,
      dataDir,
      evidenceDir,
      webPort,
      checks,
      error: errorText(error),
      finishedAt: new Date().toISOString(),
    }
    fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
    throw error
  } finally {
    const closeResult = runPlaywright(session, ['close'], evidenceDir, 30_000)
    if (closeResult.status !== 0) log(`playwright close 未成功（可能会话从未建立）：${outputText(closeResult)}`)
  }
}

// ---------------------------------------------------------------------------
// 外层编排
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const options = { inner: false, backendExe: '' }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--inner') {
      options.inner = true
      continue
    }
    if (arg === '--backend-exe') {
      const value = argv[++index]
      if (!value) throw new ToolError('--backend-exe 缺少取值')
      options.backendExe = value
      continue
    }
    throw new ToolError(`未知参数：${arg}\n用法：node .dev-tools/general-verification-tools/verify-ui-light/run.mjs [--backend-exe <path>] [--inner]`)
  }
  if (options.inner && options.backendExe) throw new ToolError('--backend-exe 只能用于外层模式')
  return options
}

function buildBackendInTempDir() {
  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'everything-ui-light-backend-'))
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

    const screenshotPath = path.join(evidenceDir, SCREENSHOT_FILE)
    assertCheck(fs.existsSync(screenshotPath), `缺少截图：${screenshotPath}`)
    assertCheck(fs.statSync(screenshotPath).size > 1024, `截图不足 1KB：${screenshotPath}`)
    const reportPath = path.join(evidenceDir, REPORT_FILE)
    assertCheck(fs.existsSync(reportPath), `缺少报告：${reportPath}`)
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
    assertCheck(report?.ok === true, `报告 ok 不为 true：${reportPath}`)

    log(`租约 ${leaseId} 已回收；evidence=${evidenceDir}`)
    log(`截图：${screenshotPath}（${fs.statSync(screenshotPath).size} bytes）`)
    log(`${OUTER_RESULT_MARKER} lease=${leaseId}`)
  } finally {
    if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true })
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.inner) await runInner()
  else runOuter(options)
}

main().catch(error => {
  process.stderr.write(`[verify-ui-light] 错误：${errorText(error)}\n`)
  process.exitCode = 1
})
