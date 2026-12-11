import {
  accessFilePath,
  createPlaceholderAccessKey,
  mergeAccessKeys,
  readAccessDoc,
  writeAccessDoc,
} from '../engine/access-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'

const KEYS_PER_SCALE = 16

// 大规模密钥列表压力态：数量随 --scale 线性放缩，批次前缀保证追加批次不冲突。
export const bulkKeysTopic = {
  name: 'bulk-keys',
  category: 'synthetic',
  description: '确定性大规模外部访问密钥列表：数量随 --scale 线性放缩',
  standaloneRaw: false,
  generate(context) {
    const contract = { accessVersion: context.accessVersion, maxAccessPort: context.maxAccessPort }
    const existing = readAccessDoc(context.outDir, context.identity, contract)
    if (existing === null) {
      throw new TestDataError(
        `bulk-keys 主题要求外部访问配置已存在：${accessFilePath(context.outDir, context.identity)}`,
      )
    }

    const total = Math.max(1, context.scale) * KEYS_PER_SCALE
    const taken = new Set(existing.keys.map((entry) => entry.key))
    const additions = []
    for (let index = 1; index <= total; index += 1) {
      const key = createPlaceholderAccessKey(context.rng, taken)
      taken.add(key)
      additions.push({
        name: `td-bulk-${context.batchPrefix}-${String(index).padStart(4, '0')}`,
        key,
        createdAtMs: context.baseTimeMs + 1000 + index,
      })
    }

    const merged = mergeAccessKeys(existing.keys, additions)
    writeAccessDoc(context.outDir, context.identity, { ...existing, keys: merged.keys }, contract)

    return {
      counts: { keys: merged.added },
      notes: [`按 scale=${Math.max(1, context.scale)} 生成确定性密钥批次 ${context.batchPrefix}`],
    }
  },
}

registerTopic(bulkKeysTopic)
