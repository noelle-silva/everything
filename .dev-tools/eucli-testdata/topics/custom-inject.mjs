import {
  accessFilePath,
  mergeAccessKeys,
  PLACEHOLDER_KEY_PATTERN,
  readAccessDoc,
  writeAccessDoc,
} from '../engine/access-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'
import { isNonEmptyString, isPlainObject } from '../engine/validation.mjs'

const TOP_LEVEL_KEYS = ['port', 'keys']
const KEY_ENTRY_FIELDS = ['name', 'key', 'createdAtMs']

const SPEC_EXAMPLE = `{
  "port": 0,
  "keys": [
    { "name": "td-injected-demo", "key": "td-ev-key-demo" }
  ]
}`

function specError(message, cause) {
  return new TestDataError(`${message}\n示例：\n${SPEC_EXAMPLE}`, cause === undefined ? undefined : { cause })
}

function parseSpec(raw) {
  if (!isNonEmptyString(raw)) {
    throw specError('custom-inject 需要 JSON 规格：请通过 --custom-file 或 --custom-json 提供。')
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw specError(`custom-inject 规格不是合法 JSON：${detail}`, error)
  }
  if (!isPlainObject(parsed)) {
    throw specError('custom-inject 规格必须是 JSON 对象。')
  }

  const unknownKeys = Object.keys(parsed).filter((key) => !TOP_LEVEL_KEYS.includes(key))
  if (unknownKeys.length > 0) {
    throw specError(
      `custom-inject 规格含未知顶层键：${unknownKeys.join('、')}；仅允许 ${TOP_LEVEL_KEYS.join('、')}。`,
    )
  }

  const hasPort = parsed.port !== undefined
  const hasKeys = parsed.keys !== undefined
  if (!hasPort && !hasKeys) {
    throw specError(`custom-inject 规格为空：至少需要 ${TOP_LEVEL_KEYS.join('、')} 之一。`)
  }

  const spec = {}
  if (hasPort) {
    if (!Number.isSafeInteger(parsed.port) || parsed.port < 0) {
      throw specError('custom-inject 规格的 port 必须是非负整数。')
    }
    spec.port = parsed.port
  }

  if (hasKeys) {
    if (!Array.isArray(parsed.keys)) {
      throw specError('custom-inject 规格的 keys 必须是数组。')
    }
    const seenKeys = new Set()
    spec.keys = parsed.keys.map((entry, index) => {
      const label = `custom-inject 规格的 keys[${index}]`
      if (!isPlainObject(entry)) {
        throw specError(`${label} 必须是对象。`)
      }
      const unknownFields = Object.keys(entry).filter((field) => !KEY_ENTRY_FIELDS.includes(field))
      if (unknownFields.length > 0) {
        throw specError(
          `${label} 含未知字段：${unknownFields.join('、')}；仅允许 ${KEY_ENTRY_FIELDS.join('、')}。`,
        )
      }
      if (!isNonEmptyString(entry.name)) {
        throw specError(`${label}.name 必须是非空字符串。`)
      }
      if (typeof entry.key !== 'string' || !PLACEHOLDER_KEY_PATTERN.test(entry.key.trim())) {
        throw specError(
          `${label}.key 必须是 td- 前缀的占位密钥（匹配 ${PLACEHOLDER_KEY_PATTERN.source}），` +
            '避免注入真实凭据形态。',
        )
      }
      const key = entry.key.trim()
      if (seenKeys.has(key)) {
        throw specError(`${label}.key 与规格内其他条目重复：${key}`)
      }
      seenKeys.add(key)

      const normalized = { name: entry.name.trim(), key }
      if (entry.createdAtMs !== undefined) {
        if (!Number.isSafeInteger(entry.createdAtMs) || entry.createdAtMs < 0) {
          throw specError(`${label}.createdAtMs 必须是非负安全整数。`)
        }
        normalized.createdAtMs = entry.createdAtMs
      }
      return normalized
    })
  }

  return spec
}

// 定向注入：只改端口与密钥列表，未提供的字段维持既有值（端口默认保持 0）。
export const customInjectTopic = {
  name: 'custom-inject',
  category: 'custom',
  description: '参数化定向注入：按 JSON 规格追加密钥条目或设置端口',
  standaloneRaw: false,
  generate(context) {
    const spec = parseSpec(context.customSpecRaw)
    if (spec.port !== undefined && spec.port > context.maxAccessPort) {
      throw specError(
        `custom-inject 规格的 port 不能超过 ${context.maxAccessPort}，实际为 ${spec.port}。`,
      )
    }

    const contract = { accessVersion: context.accessVersion, maxAccessPort: context.maxAccessPort }
    const existing = readAccessDoc(context.outDir, context.identity, contract)
    if (existing === null) {
      throw new TestDataError(
        `custom-inject 主题要求外部访问配置已存在：${accessFilePath(context.outDir, context.identity)}`,
      )
    }

    const additions = (spec.keys ?? []).map((entry) => ({
      name: entry.name,
      key: entry.key,
      createdAtMs: entry.createdAtMs ?? context.baseTimeMs,
    }))
    const merged = mergeAccessKeys(existing.keys, additions)
    const port = spec.port === undefined ? existing.port : spec.port
    writeAccessDoc(
      context.outDir,
      context.identity,
      { version: existing.version, port, keys: merged.keys },
      contract,
    )

    const appliedSections = []
    if (spec.port !== undefined) appliedSections.push('port')
    if (additions.length > 0) appliedSections.push('keys')

    return {
      counts: {
        port: spec.port === undefined ? 0 : 1,
        keys: merged.added,
      },
      notes: [`已定向注入：${appliedSections.join('、')}`],
    }
  },
}

registerTopic(customInjectTopic)
