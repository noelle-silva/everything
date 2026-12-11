import {
  accessFilePath,
  createPlaceholderAccessKey,
  mergeAccessKeys,
  readAccessDoc,
  writeAccessDoc,
} from '../engine/access-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { registerTopic } from '../engine/registry.mjs'

export const CURATED_KEY_COUNT = 3

// 密钥就绪态：写入确定性占位密钥，port 固定保留 0，绝不抢占宿主机端口。
export const accessKeysTopic = {
  name: 'access-keys',
  category: 'curated',
  description: '外部访问密钥就绪态：写入确定性占位密钥，端口保持 0',
  standaloneRaw: false,
  generate(context) {
    const contract = { accessVersion: context.accessVersion, maxAccessPort: context.maxAccessPort }
    const existing = readAccessDoc(context.outDir, context.identity, contract)
    if (existing === null) {
      throw new TestDataError(
        `access-keys 主题要求外部访问配置已存在：${accessFilePath(context.outDir, context.identity)}`,
      )
    }

    const taken = new Set(existing.keys.map((entry) => entry.key))
    const additions = []
    for (let index = 1; index <= CURATED_KEY_COUNT; index += 1) {
      const key = createPlaceholderAccessKey(context.rng, taken)
      taken.add(key)
      additions.push({
        name: `td-curated-${context.batchPrefix}-${String(index).padStart(2, '0')}`,
        key,
        createdAtMs: context.baseTimeMs + index,
      })
    }

    const merged = mergeAccessKeys(existing.keys, additions)
    writeAccessDoc(context.outDir, context.identity, { ...existing, keys: merged.keys }, contract)

    return {
      counts: { keys: merged.added },
      notes: [`批次 ${context.batchPrefix} 新增占位外部访问密钥 ${merged.added} 把`],
    }
  },
}

registerTopic(accessKeysTopic)
