import fs from 'node:fs'
import path from 'node:path'
import { writeJsonAtomic } from '../engine/atomic-file.mjs'
import {
  accessFilePath,
  emptyAccessDoc,
  readAccessDoc,
  writeAccessDoc,
} from '../engine/access-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { defaultRegistry } from '../engine/registry.mjs'
import { isPlainObject } from '../engine/validation.mjs'

export const META_FILE = '_meta.json'

function readJsonObject(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new TestDataError(`--append 要求${label}存在：${filePath}`)
  }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw new TestDataError(`${label}不是合法 JSON：${filePath}`, { cause: error })
  }
  if (!isPlainObject(parsed)) {
    throw new TestDataError(`${label}必须是对象：${filePath}`)
  }
  return parsed
}

function assertContractVersion(value, expected, label) {
  if (!Number.isSafeInteger(value)) {
    throw new TestDataError(`${label} 必须是整数`)
  }
  if (value !== expected) {
    throw new TestDataError(`${label} 为 ${value}，与当前仓库期望的 ${expected} 不一致，拒绝 --append`)
  }
}

// append 批次只核验既有基底，绝不覆盖任何已有文件内容。
function reuseExistingBase(context) {
  const meta = readJsonObject(path.join(context.outDir, META_FILE), '数据契约元信息')
  assertContractVersion(meta.schemaVersion, context.dataSchemaVersion, '数据契约元信息 schemaVersion')
  assertContractVersion(meta.dataVersion, context.dataVersion, '数据契约元信息 dataVersion')
  if (typeof meta.updatedAt !== 'string' || meta.updatedAt.trim() === '') {
    throw new TestDataError('数据契约元信息 updatedAt 必须是非空字符串')
  }

  const contract = { accessVersion: context.accessVersion, maxAccessPort: context.maxAccessPort }
  const accessDoc = readAccessDoc(context.outDir, context.identity, contract)
  if (accessDoc === null) {
    throw new TestDataError(
      `--append 要求外部访问配置存在：${accessFilePath(context.outDir, context.identity)}`,
    )
  }

  return {
    counts: { meta: 0, accessFile: 0, keys: 0 },
    notes: ['复用已有基底文件，未覆盖任何内容'],
  }
}

function writeFreshBase(context) {
  writeJsonAtomic(path.join(context.outDir, META_FILE), {
    schemaVersion: context.dataSchemaVersion,
    dataVersion: context.dataVersion,
    updatedAt: context.baseTimeISO,
  })
  const contract = { accessVersion: context.accessVersion, maxAccessPort: context.maxAccessPort }
  writeAccessDoc(context.outDir, context.identity, emptyAccessDoc(context.accessVersion), contract)

  return {
    counts: { meta: 1, accessFile: 1, keys: 0 },
    notes: [`外部访问配置按渠道与实例落盘：${context.identity.accessFile}`],
  }
}

export const baseTopic = {
  name: 'base',
  category: 'base',
  description: '必备基底：数据契约元信息与规范化空外部访问配置',
  standaloneRaw: false,
  generate(context) {
    if (context.mode === 'append') return reuseExistingBase(context)
    return writeFreshBase(context)
  },
}

export function registerBaseTopic(registry) {
  if (!registry || typeof registry.registerTopic !== 'function') {
    throw new TestDataError('registerBaseTopic 需要有效的主题注册表')
  }
  registry.registerTopic(baseTopic)
  return registry
}

registerBaseTopic(defaultRegistry)
