import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from './atomic-file.mjs'
import { TestDataError } from './errors.mjs'
import {
  assertNonNegativeInteger,
  assertPlainObject,
  isNonEmptyString,
} from './validation.mjs'

// 外部访问配置的字段与规范化语义对齐 backend-go/access.go：
// 文件只落 version / port / keys，listening 等运行态字段绝不写盘。
export const ACCESS_FILE_FIELDS = Object.freeze(['version', 'port', 'keys'])
export const ACCESS_KEY_FIELDS = Object.freeze(['name', 'key', 'createdAtMs'])

// 本工具生成的全部占位密钥统一使用 td- 前缀，避免命中真实凭据形态。
export const PLACEHOLDER_KEY_PATTERN = /^td-[A-Za-z0-9_-]+$/u

export function accessFilePath(outDir, identity) {
  if (!isNonEmptyString(outDir)) {
    throw new TestDataError('输出目录不能为空')
  }
  if (!identity || !isNonEmptyString(identity.accessFile)) {
    throw new TestDataError('身份配置缺少 accessFile')
  }
  return path.join(outDir, identity.accessFile)
}

export function emptyAccessDoc(accessVersion) {
  if (!Number.isSafeInteger(accessVersion) || accessVersion <= 0) {
    throw new TestDataError('accessVersion 必须是正整数')
  }
  return { version: accessVersion, port: 0, keys: [] }
}

function rejectUnknownFields(value, allowed, label) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) {
    throw new TestDataError(`${label} 含未知字段：${unknown.join('、')}；仅允许 ${allowed.join('、')}`)
  }
}

function normalizeAccessKey(raw, label) {
  assertPlainObject(raw, label)
  rejectUnknownFields(raw, ACCESS_KEY_FIELDS, label)
  if (!isNonEmptyString(raw.name)) {
    throw new TestDataError(`${label}.name 必须是非空字符串`)
  }
  if (!isNonEmptyString(raw.key)) {
    throw new TestDataError(`${label}.key 必须是非空字符串`)
  }
  assertNonNegativeInteger(raw.createdAtMs, `${label}.createdAtMs`)
  return {
    name: raw.name.trim(),
    key: raw.key.trim(),
    createdAtMs: raw.createdAtMs,
  }
}

// 规范化外部访问配置：版本必须与当前源码一致，端口必须在真实上限内。
export function normalizeAccessDoc(raw, contract, label = '外部访问配置') {
  if (!contract || !Number.isSafeInteger(contract.accessVersion) || !Number.isSafeInteger(contract.maxAccessPort)) {
    throw new TestDataError('normalizeAccessDoc 需要有效的访问配置契约')
  }
  assertPlainObject(raw, label)
  rejectUnknownFields(raw, ACCESS_FILE_FIELDS, label)

  if (!Number.isSafeInteger(raw.version) || raw.version <= 0) {
    throw new TestDataError(`${label}.version 必须是正整数`)
  }
  if (raw.version !== contract.accessVersion) {
    throw new TestDataError(
      `${label}.version 为 ${raw.version}，与当前源码期望的 ${contract.accessVersion} 不一致`,
    )
  }
  if (!Number.isSafeInteger(raw.port) || raw.port < 0 || raw.port > contract.maxAccessPort) {
    throw new TestDataError(`${label}.port 必须是 0-${contract.maxAccessPort} 的整数`)
  }
  if (!Array.isArray(raw.keys)) {
    throw new TestDataError(`${label}.keys 必须是数组`)
  }
  return {
    version: raw.version,
    port: raw.port,
    keys: raw.keys.map((entry, index) => normalizeAccessKey(entry, `${label}.keys[${index}]`)),
  }
}

// 读取并规范化配置；文件不存在时返回 null，交由调用方决定是否属于错误。
export function readAccessDoc(outDir, identity, contract) {
  const filePath = accessFilePath(outDir, identity)
  let payload
  try {
    payload = fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw new TestDataError(`读取外部访问配置失败：${filePath}`, { cause: error })
  }

  let parsed
  try {
    parsed = JSON.parse(payload)
  } catch (error) {
    throw new TestDataError(`外部访问配置不是合法 JSON：${filePath}`, { cause: error })
  }
  return normalizeAccessDoc(parsed, contract, `外部访问配置 ${filePath}`)
}

// 原子落盘：两空格缩进 + 尾换行，与 Go 侧 writeJSON 输出一致。
export function writeAccessDoc(outDir, identity, doc, contract) {
  const normalized = normalizeAccessDoc(doc, contract)
  writeJsonAtomic(accessFilePath(outDir, identity), normalized)
  return normalized
}

// 占位密钥统一采用 td-ev-key-<8 位十六进制>，由确定性随机源派生且绝不重复。
export function createPlaceholderAccessKey(rng, takenKeys) {
  if (!rng || typeof rng.int !== 'function') {
    throw new TestDataError('createPlaceholderAccessKey 需要确定性随机源')
  }
  if (!(takenKeys instanceof Set)) {
    throw new TestDataError('createPlaceholderAccessKey 需要已占用密钥集合')
  }
  for (let attempt = 0; attempt < 1024; attempt += 1) {
    const suffix = rng.int(0x100000000).toString(16).padStart(8, '0')
    const candidate = `td-ev-key-${suffix}`
    if (!takenKeys.has(candidate)) return candidate
  }
  throw new TestDataError('无法生成不冲突的占位外部访问密钥')
}

// 追加合并：按密钥本体去重，既有条目原样保留，返回实际新增数量。
export function mergeAccessKeys(existingKeys, additions) {
  if (!Array.isArray(existingKeys) || !Array.isArray(additions)) {
    throw new TestDataError('mergeAccessKeys 需要两个密钥数组')
  }
  const merged = existingKeys.map((entry) => ({ ...entry }))
  const seen = new Set(merged.map((entry) => entry.key))
  let added = 0
  for (const entry of additions) {
    if (seen.has(entry.key)) continue
    seen.add(entry.key)
    merged.push({ ...entry })
    added += 1
  }
  return { keys: merged, added }
}
