import { TestDataError } from './errors.mjs'

// 渠道与实例标识规则对齐 backend-go/identity.go 的 identityForChannelWithInstance：
// 渠道只接受 dev / release；实例只保留 [a-zA-Z0-9_-]，清洗后为空表示未要求隔离。
export const IDENTITY_CHANNELS = Object.freeze(['dev', 'release'])
const INSTANCE_CHAR_PATTERN = /^[A-Za-z0-9_-]$/u
const INSTANCE_PREFIX = 'fast-window-everything'

export function sanitizeInstanceName(value) {
  if (value === undefined || value === null) return ''
  const raw = String(value).trim()
  let sanitized = ''
  for (const character of raw) {
    if (INSTANCE_CHAR_PATTERN.test(character)) sanitized += character
  }
  return sanitized
}

function normalizeChannel(value) {
  const channel = value === undefined || value === null ? '' : String(value).trim().toLowerCase()
  if (channel === '') return 'dev'
  if (!IDENTITY_CHANNELS.includes(channel)) {
    throw new TestDataError(
      `不支持的 Everything 渠道：${String(value)}；合法渠道：${IDENTITY_CHANNELS.join('、')}`,
    )
  }
  return channel
}

// 由渠道与可选实例派生数据文件名、实例名与服务名，绝不命中宿主机默认实例。
export function resolveIdentity(options = {}) {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TestDataError('渠道与实例配置必须是对象')
  }
  const channel = normalizeChannel(options.channel)

  const rawInstance = options.instance
  if (rawInstance !== undefined && rawInstance !== null && typeof rawInstance !== 'string') {
    throw new TestDataError('--instance 必须是字符串')
  }
  const instance = sanitizeInstanceName(rawInstance)
  if (typeof rawInstance === 'string' && rawInstance.trim() !== '' && instance === '') {
    throw new TestDataError(
      `--instance「${rawInstance}」清洗后为空：实例名必须至少包含一个 [a-zA-Z0-9_-] 字符`,
    )
  }

  const suffix = instance === '' ? '' : `-${instance}`
  const instanceName = `${INSTANCE_PREFIX}-${channel}${suffix}`
  return Object.freeze({
    channel,
    instance,
    instanceName,
    serviceName: `Everything (${instanceName})`,
    accessFile: `everything-access-${channel}${suffix}.json`,
  })
}
