#!/usr/bin/env node
// verify-testdata：everything 测试数据生成器端到端验收原子。
//
// 场景 A：在 eucli-inst 命名租约内用 eucli-testdata 灌入 access-ready 预设，
// 再以 --append --topics custom-inject 追加密钥；通过 eucli-inst up 拉起真实
// dev-web 轻量托管实例（真实编译的 backend-go 本地侧车），经真实 WebSocket IPC
// 逐项核验隔离实例名、外部访问密钥与 setup 状态，最后断言 down 的
// protectReport.clean 与租约释放。
//
// 场景 B：用冻结异常样本对真实侧车做反证：corrupt-access 下
// everything.access.load 必须显式报错且不静默覆盖原损坏字节；
// invalid-port 的非法端口必须被归一化回退为 0；corrupt-meta 保持截断；
// 最后验证 eucli-testdata clean 的安全回收与非生成器目录拒绝。
//
// 协议对齐 backend-go/protocol.go 与 backend-go/main.go：
//   - WebSocket 地址来自侧车 stdout 的 ready 帧或开发桥接端点；
//   - 请求帧 { id, type: "request", method, params }；
//   - 响应帧 { id, type: "response", ok, result?, error? }。
//
// 全程零源码工作区污染：侧车编译到系统临时目录，所有租约在 finally 中回收。

import { spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const SCRIPT_DIR = path.dirname(SCRIPT_PATH)
// 从 .dev-tools/general-verification-tools/verify-testdata/ 上溯 3 级即仓库根。
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..', '..')
const TESTDATA_CLI = path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'cli.mjs')
const MANIFEST = 'launch/eucli-inst.toml'

const IS_WINDOWS = process.platform === 'win32'
const CHANNEL = 'dev'
const E2E_KEY_NAME = 'td-injected-e2e'
const E2E_KEY_VALUE = 'td-ev-key-injected-e2e'
const LEGACY_VARIANTS = Object.freeze(['corrupt-access', 'invalid-port', 'corrupt-meta'])

const BACKEND_BUILD_TIMEOUT_MS = 180000
const INST_UP_TIMEOUT_MS = 180000
const INST_DOWN_TIMEOUT_MS = 60000
const INST_COMMAND_TIMEOUT_MS = 60000
const SIDECAR_READY_TIMEOUT_MS = 20000
const DEV_ENDPOINT_TIMEOUT_MS = 15000
const DEV_ENDPOINT_REQUEST_TIMEOUT_MS = 5000
const RPC_CONNECT_TIMEOUT_MS = 10000
const RPC_REQUEST_TIMEOUT_MS = 10000
const POLL_INTERVAL_MS = 250
const STOP_CHILD_TIMEOUT_MS = 5000

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function log(message) {
  process.stdout.write(`[verify-testdata] ${message}\n`)
}

function warn(message) {
  process.stderr.write(`[verify-testdata] ${message}\n`)
}

function errorText(error) {
  return String(error?.message || error || '未知错误')
}

function compactOutput(text, limit = 3000) {
  const value = String(text || '').trim()
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function pollUntil(description, probe, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  let lastObservation = null
  while (Date.now() <= deadline) {
    try {
      const value = await probe()
      if (value !== undefined) return value
      lastObservation = value
    } catch (error) {
      lastObservation = { error: errorText(error) }
    }
    await delay(POLL_INTERVAL_MS)
  }
  throw new Error(
    `等待「${description}」超时（${timeoutMs}ms）；最后一次观测：${compactOutput(JSON.stringify(lastObservation))}`,
  )
}

function normalizedPathForCompare(value) {
  const resolved = path.resolve(String(value || ''))
  try {
    return fs.realpathSync.native(resolved)
  } catch {
    return resolved
  }
}

function samePath(left, right) {
  const leftPath = normalizedPathForCompare(left)
  const rightPath = normalizedPathForCompare(right)
  return IS_WINDOWS ? leftPath.toLowerCase() === rightPath.toLowerCase() : leftPath === rightPath
}

function runProcess(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS,
    maxBuffer: 32 * 1024 * 1024,
    env: options.env ?? process.env,
  })
  if (result.error) throw new Error(`无法执行 ${command}：${errorText(result.error)}`)
  return result
}

export function parseJsonOutput(stdout, label = '命令输出') {
  const text = String(stdout ?? '').trim()
  assert(text !== '', `${label}为空，无法解析 JSON`)
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}不是合法 JSON：${errorText(error)}\n原文：${compactOutput(text)}`)
  }
}

function parseOptionalJson(stdout) {
  const text = String(stdout ?? '').trim()
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function runTestdata(args, label) {
  const result = runProcess(process.execPath, [TESTDATA_CLI, ...args], { timeoutMs: 120000 })
  if (result.status !== 0) {
    throw new Error(
      `${label}失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr || result.stdout)}`,
    )
  }
  return parseJsonOutput(result.stdout, label)
}

function runInst(args, label, options = {}) {
  const result = runProcess('eucli-inst', args, { timeoutMs: options.timeoutMs ?? INST_COMMAND_TIMEOUT_MS })
  const payload = parseOptionalJson(result.stdout)
  if (result.status !== 0 && !options.allowFailure) {
    const detail = isPlainObject(payload?.error)
      ? `${payload.error.code || 'UNKNOWN'} ${payload.error.message || ''}`.trim()
      : compactOutput(result.stderr || result.stdout)
    throw new Error(`${label}失败（退出码 ${result.status ?? 'null'}）：${detail}`)
  }
  return {
    status: result.status,
    payload,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  }
}

function expectInstSuccess(args, label, options = {}) {
  const run = runInst(args, label, options)
  assert(run.payload?.ok === true, `${label}未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  return run.payload.data
}

// ---------------------------------------------------------------------------
// 可独立测试的断言与解析
// ---------------------------------------------------------------------------

// everything.health 的 setup 字段是 setupState，承载隔离实例名与服务名。
export function assertHealthPayload(result, expected) {
  assert(isPlainObject(result), 'everything.health 结果不是对象')
  assert(
    result.channel === expected.channel,
    `everything.health channel 应为 ${expected.channel}，实际 ${String(result.channel)}`,
  )
  assert(isPlainObject(result.setup), 'everything.health 缺少 setup 对象')
  const instanceName = String(result.setup.instanceName || '')
  assert(
    instanceName === expected.instanceName,
    `everything.health 隔离实例名应为 ${expected.instanceName}，实际 ${instanceName || '(空)'}`,
  )
  assert(
    instanceName !== 'fast-window-everything-release' && instanceName !== 'fast-window-everything-dev',
    `everything.health 命中了宿主机默认实例名：${instanceName}`,
  )
  const serviceName = String(result.setup.serviceName || '')
  assert(
    serviceName === expected.serviceName,
    `everything.health 隔离服务名应为 ${expected.serviceName}，实际 ${serviceName || '(空)'}`,
  )
  assert(
    typeof result.dataDir === 'string' && samePath(result.dataDir, expected.dataDir),
    `everything.health dataDir 与租约目录不一致：${String(result.dataDir)} ≠ ${expected.dataDir}`,
  )
  return {
    channel: result.channel,
    instanceName,
    serviceName,
    dataDir: result.dataDir,
    ok: result.ok === true,
  }
}

function canonicalKeyEntries(keys) {
  return [...keys]
    .map((entry) => ({
      name: String(entry?.name ?? ''),
      key: String(entry?.key ?? ''),
      createdAtMs: Number(entry?.createdAtMs),
    }))
    .sort((left, right) => left.key.localeCompare(right.key))
}

// everything.access.load 必须完整读出生成的全部密钥，且端口 0 意味着不监听。
export function assertAccessPayload(result, expected) {
  assert(isPlainObject(result), 'everything.access.load 结果不是对象')
  assert(
    result.version === expected.accessVersion,
    `everything.access.load version 应为 ${expected.accessVersion}，实际 ${String(result.version)}`,
  )
  assert(result.port === 0, `everything.access.load port 应为 0，实际 ${String(result.port)}`)
  assert(result.listening === false, 'everything.access.load listening 应为 false')
  assert(result.listeningPort === 0, `everything.access.load listeningPort 应为 0，实际 ${String(result.listeningPort)}`)
  assert(Array.isArray(result.keys), 'everything.access.load keys 不是数组')

  const actual = canonicalKeyEntries(result.keys)
  const wanted = canonicalKeyEntries(expected.keys)
  assert(
    actual.length === wanted.length,
    `everything.access.load 密钥数量应为 ${wanted.length}，实际 ${actual.length}`,
  )
  assert(
    JSON.stringify(actual) === JSON.stringify(wanted),
    `everything.access.load 密钥内容与生成结果不一致：${JSON.stringify(actual)} ≠ ${JSON.stringify(wanted)}`,
  )
  return {
    version: result.version,
    port: result.port,
    listening: result.listening,
    keyCount: actual.length,
    names: actual.map((entry) => entry.name),
  }
}

// everything.setup.get 是严格只读调用，不得触发任何安装或宿主服务操作。
export function assertSetupPayload(result, expected) {
  assert(isPlainObject(result), 'everything.setup.get 结果不是对象')
  assert(result.configured === false, 'everything.setup.get configured 应为 false（隔离实例尚未授权）')
  assert(isPlainObject(result.state), 'everything.setup.get 缺少 state 对象')
  const state = result.state
  assert(
    state.instanceName === expected.instanceName,
    `everything.setup.get 隔离实例名应为 ${expected.instanceName}，实际 ${String(state.instanceName)}`,
  )
  assert(
    state.serviceName === expected.serviceName,
    `everything.setup.get 隔离服务名应为 ${expected.serviceName}，实际 ${String(state.serviceName)}`,
  )
  assert(state.mode === 'global', `everything.setup.get state.mode 应为 global，实际 ${String(state.mode)}`)
  return {
    configured: result.configured,
    instanceName: state.instanceName,
    serviceName: state.serviceName,
    mode: state.mode,
  }
}

// corrupt-access 必须让侧车显式返回读取外部访问配置失败，绝不静默吞错。
export function assertCorruptAccessError(frame) {
  assert(isPlainObject(frame), 'everything.access.load 响应帧不是对象')
  assert(frame.ok === false, 'corrupt-access 下 everything.access.load 必须显式返回错误')
  const message = String(frame?.error?.message || '').trim()
  assert(message !== '', 'corrupt-access 下 everything.access.load 错误缺少 message')
  assert(
    message.includes('读取外部访问配置失败'),
    `corrupt-access 错误文案未指向外部访问配置读取失败：${message}`,
  )
  return { message }
}

// invalid-port 的非法端口必须被真实侧车归一化回退为 0，且不监听。
export function assertInvalidPortNormalized(result, expectedVersion) {
  assert(isPlainObject(result), 'invalid-port 下 everything.access.load 结果不是对象')
  assert(
    result.version === expectedVersion,
    `invalid-port 下 version 应为 ${expectedVersion}，实际 ${String(result.version)}`,
  )
  assert(result.port === 0, `invalid-port 下 port 应归一化为 0，实际 ${String(result.port)}`)
  assert(result.listening === false, 'invalid-port 下 listening 应为 false')
  assert(Array.isArray(result.keys) && result.keys.length === 0, 'invalid-port 下 keys 应为空数组')
  return { version: result.version, port: result.port, listening: result.listening }
}

// ---------------------------------------------------------------------------
// 真实 WebSocket 帧客户端
// ---------------------------------------------------------------------------

class SidecarRpcClient {
  constructor(ws, timeoutMs) {
    this.ws = ws
    this.timeoutMs = timeoutMs
    this.pending = new Map()
    this.nextId = 1
    this.closed = false
    ws.addEventListener('message', (event) => this.handleMessage(event))
    ws.addEventListener('close', () => this.handleClose())
  }

  static connect(url, token, timeoutMs = RPC_CONNECT_TIMEOUT_MS) {
    return new Promise((resolve, reject) => {
      const target = `${url}?token=${encodeURIComponent(token)}`
      const ws = new WebSocket(target)
      let settled = false
      let timer = null

      const onOpen = () => settle(null)
      const onError = () => settle(new Error(`无法连接侧车 WebSocket：${url}`))
      const settle = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('error', onError)
        if (error) {
          try {
            ws.close()
          } catch {
            // 连接尚未建立时 close 可能失败，这里无需处理。
          }
          reject(error)
          return
        }
        resolve(new SidecarRpcClient(ws, RPC_REQUEST_TIMEOUT_MS))
      }

      timer = setTimeout(() => settle(new Error(`连接侧车 WebSocket 超时（${timeoutMs}ms）：${url}`)), timeoutMs)
      ws.addEventListener('open', onOpen)
      ws.addEventListener('error', onError)
    })
  }

  handleMessage(event) {
    const raw = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')
    let frame = null
    try {
      frame = JSON.parse(raw)
    } catch {
      return
    }
    if (!isPlainObject(frame) || frame.type !== 'response' || typeof frame.id !== 'string') return
    const entry = this.pending.get(frame.id)
    if (!entry) return
    this.pending.delete(frame.id)
    clearTimeout(entry.timer)
    entry.resolve(frame)
  }

  handleClose() {
    this.closed = true
    const error = new Error('侧车 WebSocket 已关闭')
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    this.pending.clear()
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('侧车 WebSocket 已关闭'))
    const id = `verify-testdata-${this.nextId}`
    this.nextId += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return
        reject(new Error(`RPC 超时（${this.timeoutMs}ms）：${method}`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.ws.send(JSON.stringify({ id, type: 'request', method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new Error(`发送 RPC 失败：${errorText(error)}`))
      }
    })
  }

  close() {
    if (this.closed) return
    this.closed = true
    try {
      this.ws.close()
    } catch {
      // 已关闭的连接再次 close 可能失败，这里无需处理。
    }
    this.handleClose()
  }
}

async function requestOk(rpc, method, params, label) {
  const frame = await rpc.request(method, params)
  if (frame.ok !== true) {
    const code = frame.error?.code || 'UNKNOWN'
    const message = frame.error?.message || '(无错误信息)'
    throw new Error(`${label} 返回错误：${code} ${message}`)
  }
  return frame.result
}

// ---------------------------------------------------------------------------
// 记录与报告
// ---------------------------------------------------------------------------

const checks = []

function recordCheck(name, detail) {
  checks.push({ name, detail })
  log(`PASS ${name}：${JSON.stringify(detail)}`)
}

// ---------------------------------------------------------------------------
// 场景 A：命名租约 + dev-web 托管 + 真实本地侧车 IPC
// ---------------------------------------------------------------------------

function acquireLease(leaseName, backendExe) {
  const data = expectInstSuccess(
    [
      'lease',
      'acquire',
      '--repo',
      REPO_ROOT,
      '--manifest',
      MANIFEST,
      '--name',
      leaseName,
      '--var',
      `backend_exe=${backendExe}`,
      '--json',
    ],
    '租约申请',
  )
  assert(typeof data?.leaseId === 'string' && data.leaseId !== '', '租约申请结果缺少 leaseId')
  assert(typeof data?.dirs?.data === 'string' && data.dirs.data !== '', '租约申请结果缺少 dirs.data')
  assert(typeof data?.instance === 'string' && data.instance !== '', '租约申请结果缺少 instance')
  assert(Number.isInteger(data?.ports?.web), '租约申请结果缺少 ports.web')
  return data
}

function releaseLease(leaseName) {
  const data = expectInstSuccess(['lease', 'release', leaseName, '--json'], '租约释放')
  assert(typeof data?.leaseId === 'string', '租约释放结果缺少 leaseId')
  return data
}

function startInstance(leaseName, backendExe) {
  const data = expectInstSuccess(
    [
      'up',
      '--repo',
      REPO_ROOT,
      '--manifest',
      MANIFEST,
      '--name',
      leaseName,
      '--var',
      `backend_exe=${backendExe}`,
      '--json',
    ],
    '实例启动',
    { timeoutMs: INST_UP_TIMEOUT_MS },
  )
  assert(data?.state === 'running', `实例启动后 state 应为 running，实际 ${String(data?.state)}`)
  assert(Number.isInteger(data?.ports?.web), '实例启动结果缺少 ports.web')
  const processes = Array.isArray(data.processes) ? data.processes : []
  const devWeb = processes.find((item) => item?.name === 'dev-web')
  assert(devWeb !== undefined, '实例启动结果缺少 dev-web 进程记录')
  assert(devWeb.ready === true, 'dev-web 进程未就绪')
  assert(devWeb.running === true, 'dev-web 进程未运行')
  return data
}

function stopInstance(leaseName) {
  const run = runInst(['down', leaseName, '--json'], '实例停止', {
    allowFailure: true,
    timeoutMs: INST_DOWN_TIMEOUT_MS,
  })
  const data = run.payload?.data
  const report = data?.protectReport
  assert(
    run.status === 0,
    `实例停止失败（退出码 ${run.status ?? 'null'}）：${compactOutput(run.stderr || run.stdout)}`,
  )
  assert(run.payload?.ok === true, `实例停止未返回 ok: true：${compactOutput(run.stdout || run.stderr)}`)
  assert(isPlainObject(report), '实例停止结果缺少 protectReport')
  assert(report.clean === true, `实例停止后 protectReport.clean 不为 true：${compactOutput(JSON.stringify(report))}`)
  return {
    clean: report.clean,
    gitChanged: report.git?.changed === true,
    directoryCount: Array.isArray(report.directories) ? report.directories.length : 0,
  }
}

function assertLeaseAbsent(leaseName, leaseId) {
  const data = expectInstSuccess(['ls', '--json'], '租约列表查询')
  const leases = Array.isArray(data) ? data : []
  const stillActive = leases.some(
    (lease) => String(lease?.leaseId || '') === leaseId || String(lease?.name || '') === leaseName,
  )
  assert(!stillActive, `本次租约仍残留在活跃列表中：${leaseName}（${leaseId}）`)
  return { activeLeases: leases.length }
}

function readGeneratedAccessDoc(dataDir, instance) {
  const accessFile = `everything-access-${CHANNEL}-${instance}.json`
  const accessPath = path.join(dataDir, accessFile)
  assert(fs.existsSync(accessPath), `生成器未落盘外部访问配置：${accessPath}`)
  return { accessFile, accessPath, doc: parseJsonOutput(fs.readFileSync(accessPath, 'utf8'), '生成的外部访问配置') }
}

function generateManagedFixtures(dataDir, instance) {
  const preset = runTestdata(
    [
      'generate',
      '--out',
      dataDir,
      '--channel',
      CHANNEL,
      '--instance',
      instance,
      '--preset',
      'access-ready',
      '--json',
    ],
    'access-ready 批次生成',
  )
  assert(preset.ok === true, 'access-ready 批次未返回 ok: true')
  assert(Array.isArray(preset.topics), 'access-ready 批次缺少 topics')
  assert(preset.topics.includes('access-keys'), 'access-ready 未展开 access-keys 主题')

  const customSpec = { keys: [{ name: E2E_KEY_NAME, key: E2E_KEY_VALUE }] }
  const append = runTestdata(
    [
      'generate',
      '--out',
      dataDir,
      '--append',
      '--channel',
      CHANNEL,
      '--instance',
      instance,
      '--topics',
      'custom-inject',
      '--custom-json',
      JSON.stringify(customSpec),
      '--json',
    ],
    'custom-inject 追加批次生成',
  )
  assert(append.ok === true, 'custom-inject 追加批次未返回 ok: true')
  assert(append.reused === true, 'custom-inject 追加批次未复用已有基底')
  assert(append.topics.includes('custom-inject'), 'custom-inject 追加批次缺少 custom-inject 主题')

  const generated = readGeneratedAccessDoc(dataDir, instance)
  assert(Array.isArray(generated.doc.keys), '生成的外部访问配置 keys 不是数组')
  assert(
    generated.doc.keys.some((entry) => entry.key === E2E_KEY_VALUE),
    '生成的外部访问配置缺少 custom-inject 注入的密钥',
  )
  return {
    presetTopics: preset.topics,
    appendTopics: append.topics,
    accessFile: generated.accessFile,
    accessVersion: generated.doc.version,
    keys: generated.doc.keys,
  }
}

function httpGetJson(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    // 每次用独立连接读取端点：开发服务器的 keep-alive 空闲回收会与连接池复用
    // 产生偶发竞态，这里显式关闭复用，换取确定性。
    const request = http.get(url, { agent: false, timeout: timeoutMs }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('end', () => {
        const status = response.statusCode || 0
        const text = Buffer.concat(chunks).toString('utf8')
        try {
          resolve({ status, headers: response.headers, payload: JSON.parse(text) })
        } catch {
          reject(new Error(`开发桥接端点输出不是 JSON：${text.trim()}`))
        }
      })
    })
    request.on('timeout', () => request.destroy(new Error(`开发桥接端点请求超时（${timeoutMs}ms）`)))
    request.on('error', (error) => reject(new Error(`开发桥接端点请求失败：${errorText(error)}`)))
  })
}

async function waitForDevEndpoint(port, expectedDataDir) {
  const endpointUrl = `http://127.0.0.1:${port}/__everything_dev_endpoint`
  return pollUntil(
    'dev-web 开发桥接端点',
    async () => {
      let response
      try {
        response = await httpGetJson(endpointUrl, DEV_ENDPOINT_REQUEST_TIMEOUT_MS)
      } catch {
        return undefined
      }
      if (response.status !== 200) {
        throw new Error(`开发桥接端点状态码应为 200，实际 ${response.status}`)
      }
      const cacheControl = String(response.headers['cache-control'] || '')
      assert(
        cacheControl.toLowerCase().includes('no-store'),
        `开发桥接端点 Cache-Control 缺少 no-store：${cacheControl || '(空)'}`,
      )
      const url = String(response.payload?.url || '').trim()
      const token = String(response.payload?.token || '').trim()
      const dataDir = String(response.payload?.dataDir || '').trim()
      assert(url.startsWith('ws://127.0.0.1:'), `开发桥接端点 url 不是本机 WebSocket 地址：${url || '(空)'}`)
      assert(token !== '', '开发桥接端点 token 为空')
      assert(dataDir !== '', '开发桥接端点 dataDir 为空')
      assert(samePath(dataDir, expectedDataDir), `开发桥接端点 dataDir 与租约目录不一致：${dataDir} ≠ ${expectedDataDir}`)
      return { url, token, dataDir, endpointUrl, cacheControl }
    },
    DEV_ENDPOINT_TIMEOUT_MS,
  )
}

async function verifySidecarRpc(endpoint, expected) {
  const rpc = await SidecarRpcClient.connect(endpoint.url, endpoint.token)
  try {
    const health = await requestOk(rpc, 'everything.health', {}, 'everything.health')
    recordCheck('health', assertHealthPayload(health, expected))

    const access = await requestOk(rpc, 'everything.access.load', {}, 'everything.access.load')
    recordCheck('access-load', assertAccessPayload(access, expected.access))

    // 严格只读：只调用 everything.setup.get，绝不触发 enableGlobal 或 runtime.restart。
    const setup = await requestOk(rpc, 'everything.setup.get', {}, 'everything.setup.get')
    recordCheck('setup-get', assertSetupPayload(setup, expected))
  } finally {
    rpc.close()
  }
}

async function runManagedScenario(backendExe) {
  const leaseName = `verify-testdata-${process.pid}-${Date.now().toString(36)}`
  let lease = null
  let running = false
  try {
    lease = acquireLease(leaseName, backendExe)
    const identity = {
      channel: CHANNEL,
      instance: lease.instance,
      instanceName: `fast-window-everything-${CHANNEL}-${lease.instance}`,
      serviceName: `Everything (fast-window-everything-${CHANNEL}-${lease.instance})`,
      dataDir: lease.dirs.data,
    }
    recordCheck('lease-acquire', {
      leaseId: lease.leaseId,
      leaseName,
      instance: lease.instance,
      dataDir: lease.dirs.data,
    })

    const fixtures = generateManagedFixtures(lease.dirs.data, lease.instance)
    recordCheck('generate-fixtures', {
      presetTopics: fixtures.presetTopics,
      appendTopics: fixtures.appendTopics,
      accessFile: fixtures.accessFile,
      keyCount: fixtures.keys.length,
    })

    const up = startInstance(leaseName, backendExe)
    running = true
    assert(up.leaseId === lease.leaseId, `up 复用的租约与申请不一致：${up.leaseId} ≠ ${lease.leaseId}`)
    recordCheck('instance-up', { leaseId: up.leaseId, webPort: up.ports.web })

    const endpoint = await waitForDevEndpoint(up.ports.web, lease.dirs.data)
    recordCheck('dev-endpoint', {
      url: endpoint.url,
      dataDir: endpoint.dataDir,
      cacheControl: endpoint.cacheControl,
    })

    await verifySidecarRpc(endpoint, {
      ...identity,
      access: { accessVersion: fixtures.accessVersion, keys: fixtures.keys },
    })

    const protect = stopInstance(leaseName)
    running = false
    recordCheck('protect-clean', protect)

    const released = releaseLease(leaseName)
    assert(released.leaseId === lease.leaseId, '租约释放返回的 leaseId 与申请不一致')
    lease = null
    recordCheck('lease-release', { leaseId: released.leaseId })

    const remaining = assertLeaseAbsent(leaseName, released.leaseId)
    recordCheck('lease-list', remaining)
  } finally {
    if (lease) {
      if (running) {
        try {
          stopInstance(leaseName)
        } catch (error) {
          warn(`清理时停止实例失败：${errorText(error)}`)
        }
      }
      try {
        releaseLease(leaseName)
      } catch (error) {
        warn(`清理时释放租约失败：${errorText(error)}`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 场景 B：冻结异常样本反证与 clean 安全回收
// ---------------------------------------------------------------------------

function sidecarEnvironment(dataDir, instance, token) {
  return {
    ...process.env,
    FW_APP_SESSION_TOKEN: token,
    FW_APP_DATA_DIR: dataDir,
    FW_APP_PACKAGE_DIR: REPO_ROOT,
    FW_EVERYTHING_CHANNEL: CHANNEL,
    FW_EVERYTHING_INSTANCE: instance,
  }
}

function waitForSidecarReady(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = ''
    let settled = false
    const timer = setTimeout(() => settle(new Error(`等待侧车 ready 帧超时（${timeoutMs}ms）`)), timeoutMs)

    function settle(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.stdout.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
      if (error) reject(error)
      else resolve(value)
    }

    function onData(chunk) {
      buffer += chunk.toString('utf8')
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (line === '') continue
        let frame = null
        try {
          frame = JSON.parse(line)
        } catch {
          continue
        }
        if (frame?.type !== 'ready') continue
        const url = String(frame?.ipc?.url || '').trim()
        if (!url.startsWith('ws://127.0.0.1:')) {
          settle(new Error(`侧车 ready 帧的 ipc.url 不合法：${url || '(空)'}`))
          return
        }
        settle(null, { url })
      }
    }

    function onExit(code, signal) {
      settle(new Error(`侧车在就绪前退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`))
    }

    function onError(error) {
      settle(new Error(`侧车启动失败：${errorText(error)}`))
    }

    child.stdout.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
  })
}

function stopSidecar(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      resolve()
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // 进程可能已经退出，这里无需处理。
      }
    }, STOP_CHILD_TIMEOUT_MS)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    try {
      child.kill()
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

async function withBackendProbe(backendExe, dataDir, instance, probe) {
  const token = crypto.randomBytes(32).toString('hex')
  const child = spawn(backendExe, [], {
    cwd: REPO_ROOT,
    env: sidecarEnvironment(dataDir, instance, token),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })

  let rpc = null
  try {
    const ready = await waitForSidecarReady(child, SIDECAR_READY_TIMEOUT_MS)
    rpc = await SidecarRpcClient.connect(ready.url, token)
    return await probe(rpc)
  } catch (error) {
    throw new Error(`${errorText(error)}${stderr ? `\n侧车 stderr：${compactOutput(stderr)}` : ''}`)
  } finally {
    if (rpc) rpc.close()
    await stopSidecar(child)
  }
}

async function assertCorruptAccessRejected(backendExe, dataDir, instance) {
  const accessFile = `everything-access-${CHANNEL}-${instance}.json`
  const accessPath = path.join(dataDir, accessFile)
  assert(fs.existsSync(accessPath), `corrupt-access 缺少外部访问配置：${accessPath}`)
  const originalBytes = fs.readFileSync(accessPath)

  const frame = await withBackendProbe(backendExe, dataDir, instance, (rpc) =>
    rpc.request('everything.access.load', {}),
  )
  const summary = assertCorruptAccessError(frame)

  const afterBytes = fs.readFileSync(accessPath)
  assert(afterBytes.equals(originalBytes), 'corrupt-access 的损坏字节被侧车静默覆盖')
  return { ...summary, bytes: originalBytes.length, unchanged: true }
}

async function assertInvalidPortNormalizedOnBackend(backendExe, dataDir, instance, accessVersion) {
  const result = await withBackendProbe(backendExe, dataDir, instance, (rpc) =>
    requestOk(rpc, 'everything.access.load', {}, 'everything.access.load（invalid-port）'),
  )
  return assertInvalidPortNormalized(result, accessVersion)
}

function assertNonGeneratorDirRejected(plainDir) {
  const keepPath = path.join(plainDir, 'keep.txt')
  assert(fs.readFileSync(keepPath, 'utf8') === 'keep', '非生成器目录内的普通文件被改写')
  const result = runProcess(process.execPath, [TESTDATA_CLI, 'clean', '--out', plainDir, '--json'], {
    timeoutMs: 60000,
  })
  assert(result.status === 1, `非生成器目录 clean 应以退出码 1 拒绝，实际 ${result.status ?? 'null'}`)
  const payload = parseJsonOutput(result.stderr, '非生成器目录拒绝输出')
  assert(payload.ok === false, '非生成器目录拒绝输出缺少 ok: false')
  assert(/清单/u.test(String(payload.error || '')), `非生成器目录拒绝文案未指向清单：${payload.error}`)
  assert(fs.existsSync(keepPath), '非生成器目录被误删')
  assert(fs.readFileSync(keepPath, 'utf8') === 'keep', '非生成器目录内的普通文件内容被改写')
  return { status: result.status, error: payload.error }
}

async function runLegacyScenario(backendExe, tempRoot) {
  const instance = `td-corrupt-${process.pid}`
  const outDir = path.join(tempRoot, 'legacy')
  const generated = runTestdata(
    [
      'generate',
      '--out',
      outDir,
      '--channel',
      CHANNEL,
      '--instance',
      instance,
      '--topics',
      'corrupt-and-legacy',
      '--json',
    ],
    'corrupt-and-legacy 生成',
  )
  assert(generated.ok === true, 'corrupt-and-legacy 生成未返回 ok: true')
  for (const variant of LEGACY_VARIANTS) {
    assert(fs.existsSync(path.join(outDir, variant)), `缺少冻结变体目录：${variant}`)
  }
  const counts = generated.counts?.['corrupt-and-legacy']
  assert(counts?.variants === LEGACY_VARIANTS.length, `冻结变体数量应为 ${LEGACY_VARIANTS.length}，实际 ${String(counts?.variants)}`)
  recordCheck('legacy-generate', {
    topics: generated.topics,
    variants: counts.variants,
    files: counts.files,
    accessFile: generated.accessFile,
  })

  const corrupt = await assertCorruptAccessRejected(
    backendExe,
    path.join(outDir, 'corrupt-access'),
    instance,
  )
  recordCheck('corrupt-access-rejected', corrupt)

  const invalidPortPath = path.join(outDir, 'invalid-port', `everything-access-${CHANNEL}-${instance}.json`)
  const invalidPortDoc = parseJsonOutput(fs.readFileSync(invalidPortPath, 'utf8'), 'invalid-port 样本')
  assert(invalidPortDoc.port === 70000, `invalid-port 样本端口应为 70000，实际 ${String(invalidPortDoc.port)}`)
  const normalized = await assertInvalidPortNormalizedOnBackend(
    backendExe,
    path.join(outDir, 'invalid-port'),
    instance,
    generated.accessVersion,
  )
  recordCheck('invalid-port-normalized', { samplePort: invalidPortDoc.port, ...normalized })

  const corruptMetaPath = path.join(outDir, 'corrupt-meta', '_meta.json')
  let corruptMetaThrew = false
  try {
    JSON.parse(fs.readFileSync(corruptMetaPath, 'utf8'))
  } catch {
    corruptMetaThrew = true
  }
  assert(corruptMetaThrew, 'corrupt-meta 样本的 _meta.json 应为截断的非法 JSON')
  recordCheck('corrupt-meta-frozen', { truncated: true })

  const cleaned = runTestdata(['clean', '--out', outDir, '--json'], '测试数据清理')
  assert(cleaned.ok === true, 'eucli-testdata clean 未返回 ok: true')
  assert(cleaned.removed === true, 'eucli-testdata clean 未返回 removed: true')
  assert(!fs.existsSync(outDir), `eucli-testdata clean 后目录仍然存在：${outDir}`)
  recordCheck('clean-removed', { outDir, removed: cleaned.removed })

  const plainDir = path.join(tempRoot, 'plain-dir')
  fs.mkdirSync(plainDir, { recursive: true })
  fs.writeFileSync(path.join(plainDir, 'keep.txt'), 'keep')
  const rejection = assertNonGeneratorDirRejected(plainDir)
  recordCheck('non-generator-rejected', rejection)
}

// ---------------------------------------------------------------------------
// 源码零污染与入口
// ---------------------------------------------------------------------------

function readGitStatus() {
  const result = runProcess('git', ['status', '--porcelain=v1', '--untracked-files=all'], { timeoutMs: 30000 })
  if (result.status !== 0) {
    throw new Error(`git status 失败（退出码 ${result.status ?? 'null'}）：${compactOutput(result.stderr)}`)
  }
  return String(result.stdout || '')
}

async function main() {
  const startedAt = Date.now()
  let tempRoot = ''
  const beforeStatus = readGitStatus()

  try {
    tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'everything-verify-testdata-'))
    log(`临时目录：${tempRoot}`)

    const exeName = IS_WINDOWS ? 'everything-backend.exe' : 'everything-backend'
    const backendExe = path.join(tempRoot, exeName)
    log('现场编译最新 backend-go 侧车到临时目录…')
    const build = spawnSync('go', ['-C', 'backend-go', 'build', '-o', backendExe, '.'], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      windowsHide: true,
      timeout: BACKEND_BUILD_TIMEOUT_MS,
      env: process.env,
    })
    if (build.error) throw new Error(`无法执行 go 编译：${errorText(build.error)}`)
    if (build.status !== 0) throw new Error(`go build 失败（退出码 ${build.status ?? 'null'}）`)
    assert(fs.existsSync(backendExe) && fs.statSync(backendExe).size > 0, `go build 未产出有效侧车：${backendExe}`)
    recordCheck('backend-build', { backendExe })

    await runManagedScenario(backendExe)
    await runLegacyScenario(backendExe, tempRoot)

    const afterStatus = readGitStatus()
    assert(
      afterStatus === beforeStatus,
      `源码工作区 git status 前后不一致：\n变更前：\n${compactOutput(beforeStatus)}\n变更后：\n${compactOutput(afterStatus)}`,
    )
    recordCheck('git-status-unchanged', { entries: beforeStatus === '' ? 0 : beforeStatus.split('\n').length })

    log(`PASS：verify-testdata 全部 ${checks.length} 项检查通过（总耗时 ${Date.now() - startedAt}ms）`)
    return 0
  } catch (error) {
    warn(`失败：${errorText(error)}`)
    return 1
  } finally {
    if (tempRoot) {
      fs.rmSync(tempRoot, { recursive: true, force: true })
      log(`已清理临时目录：${tempRoot}`)
    }
  }
}

const invokedUrl = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : ''
const isMain = IS_WINDOWS
  ? invokedUrl.toLowerCase() === import.meta.url.toLowerCase()
  : invokedUrl === import.meta.url

if (isMain) {
  main().then((code) => {
    process.exitCode = code
  })
}
