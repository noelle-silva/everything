import fs from 'node:fs'
import path from 'node:path'
import { writeFileAtomic } from '../engine/atomic-file.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'
import { isPlainObject } from '../engine/validation.mjs'

// 本主题的全部快照字节刻意冻结：严禁随当前契约演进修改，
// 也绝不允许改用当前时钟或随机源重新生成。
const FROZEN_TIMESTAMP = '2024-01-01T00:00:00Z'
const FROZEN_TIMESTAMP_MS = 1704067200000
const FROZEN_DATA_VERSION = 1
const FROZEN_INVALID_PORT = 70000
const ALL_VARIANTS_SELECTOR = 'all-variants'

const META_FILE = '_meta.json'

const VARIANT_NAMES = Object.freeze(['corrupt-access', 'invalid-port', 'corrupt-meta'])
const LEGAL_VARIANTS = Object.freeze([...VARIANT_NAMES, ALL_VARIANTS_SELECTOR])
const LEGAL_VARIANTS_TEXT = LEGAL_VARIANTS.join('、')

// 冻结样本之一：外部访问配置在写入过程中被截断，JSON 结构不完整。
// 命中 backend-go/access.go 的 loadExternalAccessFileLocked 解析失败路径：
// everything.access.load 显式报错，且绝不静默覆盖原损坏字节。
const CORRUPT_ACCESS_TEXT = `{
  "version": 1,
  "port": 0,
  "keys": [
    {
      "name": "td-frozen-corrupt",
      "key": "td-ev-key-frozen-sample",
      "createdAtMs": ${FROZEN_TIMESTAMP_MS}
    }
`

// 冻结样本之二：端口超出真实上限，读取时应被归一化回退为 0。
const INVALID_PORT_ACCESS_TEXT = `{
  "version": 1,
  "port": ${FROZEN_INVALID_PORT},
  "keys": []
}
`

// 冻结样本之三：数据契约元信息被截断，JSON 结构不完整。
const CORRUPT_META_TEXT = `{
  "schemaVersion": 1,
  "dataVersion": ${FROZEN_DATA_VERSION},
  "updatedAt":
`

// 合法基底：数据契约元信息自洽，与冻结快照互不依赖当前契约。
const LEGAL_META_TEXT = `{
  "schemaVersion": 1,
  "dataVersion": ${FROZEN_DATA_VERSION},
  "updatedAt": "${FROZEN_TIMESTAMP}"
}
`

const LEGAL_ACCESS_TEXT = `{
  "version": 1,
  "port": 0,
  "keys": []
}
`

// 每个变体都是完整的客户端数据目录，只在指定维度刻意破坏；
// 外部访问配置文件名按渠道与实例派生，保证真实侧车能命中同一路径。
function buildVariantFiles(accessFile) {
  return Object.freeze({
    'corrupt-access': Object.freeze({
      [META_FILE]: LEGAL_META_TEXT,
      [accessFile]: CORRUPT_ACCESS_TEXT,
    }),
    'invalid-port': Object.freeze({
      [META_FILE]: LEGAL_META_TEXT,
      [accessFile]: INVALID_PORT_ACCESS_TEXT,
    }),
    'corrupt-meta': Object.freeze({
      [META_FILE]: CORRUPT_META_TEXT,
      [accessFile]: LEGAL_ACCESS_TEXT,
    }),
  })
}

function variantError(reason) {
  return new TestDataError(`corrupt-and-legacy ${reason}；合法变体：${LEGAL_VARIANTS_TEXT}`)
}

// 变体选择：缺省或 variant 为空时生成全部隔离变体；
// 未知变体与非法规格立即抛错，绝不静默回退。
function selectVariants(customSpecRaw) {
  if (customSpecRaw === null || customSpecRaw === undefined) {
    return [...VARIANT_NAMES]
  }

  let spec
  try {
    spec = JSON.parse(customSpecRaw)
  } catch (error) {
    throw new TestDataError(
      `corrupt-and-legacy 的 customSpecRaw 不是合法 JSON；合法变体：${LEGAL_VARIANTS_TEXT}`,
      { cause: error },
    )
  }
  if (!isPlainObject(spec)) {
    throw variantError('的 customSpecRaw 必须是形如 {"variant":"corrupt-access"} 的 JSON 对象')
  }

  const rawVariant = spec.variant
  if (rawVariant === undefined || rawVariant === null) {
    return [...VARIANT_NAMES]
  }
  if (typeof rawVariant !== 'string') {
    throw variantError('的 customSpecRaw.variant 必须是字符串')
  }

  const variant = rawVariant.trim()
  if (variant === '' || variant === ALL_VARIANTS_SELECTOR) {
    return [...VARIANT_NAMES]
  }
  if (!VARIANT_NAMES.includes(variant)) {
    throw variantError(`的未知变体「${rawVariant}」`)
  }
  return [variant]
}

function writeVariant(outDir, variantName, files) {
  const variantDir = path.join(outDir, variantName)
  fs.mkdirSync(variantDir, { recursive: true })
  for (const [fileName, content] of Object.entries(files)) {
    writeFileAtomic(path.join(variantDir, fileName), content)
  }
  return Object.keys(files).length
}

export const corruptAndLegacyTopic = {
  name: 'corrupt-and-legacy',
  category: 'legacy',
  description: '冻结异常样本：截断的外部访问配置、非法端口与截断的数据契约元信息',
  standaloneRaw: true,
  generate(context) {
    const variants = selectVariants(context.customSpecRaw)
    const variantFiles = buildVariantFiles(context.identity.accessFile)
    let files = 0
    for (const variantName of variants) {
      files += writeVariant(context.outDir, variantName, variantFiles[variantName])
    }
    return {
      counts: { variants: variants.length, files },
      notes: [`已生成冻结变体：${variants.join('、')}`],
    }
  },
}

registerTopic(corruptAndLegacyTopic)
