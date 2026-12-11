import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { readAccessDoc } from '../engine/access-io.mjs'
import { TestDataError } from '../engine/errors.mjs'
import { resolveIdentity } from '../engine/identity.mjs'
import { loadDataContract } from '../engine/paths.mjs'
import { createRegistry } from '../engine/registry.mjs'
import { generate } from '../engine/runner.mjs'
import { registerBaseTopic } from '../topics/base.mjs'
import { accessKeysTopic, CURATED_KEY_COUNT } from '../topics/access-keys.mjs'
import { bulkKeysTopic } from '../topics/bulk-keys.mjs'
import { customInjectTopic } from '../topics/custom-inject.mjs'
import { REPO_ROOT, createTempDir, readJson } from './test-helpers.mjs'

const IDENTITY = resolveIdentity({ channel: 'dev' })
const CONTRACT = loadDataContract(REPO_ROOT)
const ACCESS_FILE = 'everything-access-dev.json'
const BASE_TIME_EPOCH_MS = Date.UTC(2026, 0, 1)
const DAY_MS = 86400000
const PLACEHOLDER_KEY_PATTERN = /^td-ev-key-[0-9a-f]{8}$/u

function createRegistryWith(...topics) {
  const registry = createRegistry()
  registerBaseTopic(registry)
  for (const topic of topics) registry.registerTopic(topic)
  return registry
}

function makeOutDir(t, prefix) {
  return path.join(createTempDir(t, prefix), 'out')
}

function readDoc(outDir) {
  return readJson(path.join(outDir, ACCESS_FILE))
}

function batchBaseTime(batchIndex) {
  return BASE_TIME_EPOCH_MS + batchIndex * DAY_MS
}

test('base：写入动态契约版本与规范化空外部访问配置', (t) => {
  const outDir = makeOutDir(t, 'base')
  const result = generate({ outDir })

  assert.deepEqual(readJson(path.join(outDir, '_meta.json')), {
    schemaVersion: CONTRACT.dataSchemaVersion,
    dataVersion: CONTRACT.dataVersion,
    updatedAt: new Date(batchBaseTime(1)).toISOString(),
  })
  assert.deepEqual(readDoc(outDir), {
    version: CONTRACT.accessVersion,
    port: 0,
    keys: [],
  })
  assert.deepEqual(result.counts.base, { meta: 1, accessFile: 1, keys: 0 })
  assert.deepEqual(result.topics, ['base'])
})

test('access-keys：确定性占位密钥、批次隔离与追加共存', (t) => {
  const outDir = makeOutDir(t, 'access-keys')
  const registry = createRegistryWith(accessKeysTopic)

  const first = generate({ outDir, topics: ['access-keys'], seed: 20261211 }, registry)
  const firstDoc = readDoc(outDir)
  assert.equal(first.counts['access-keys'].keys, CURATED_KEY_COUNT)
  assert.equal(firstDoc.port, 0)
  assert.equal(firstDoc.keys.length, CURATED_KEY_COUNT)
  for (const [index, entry] of firstDoc.keys.entries()) {
    assert.equal(entry.name, `td-curated-b001-${String(index + 1).padStart(2, '0')}`)
    assert.match(entry.key, PLACEHOLDER_KEY_PATTERN)
    assert.equal(entry.createdAtMs, batchBaseTime(1) + index + 1)
  }

  const second = generate({ outDir, mode: 'append', topics: ['access-keys'], seed: 20261211 }, registry)
  const secondDoc = readDoc(outDir)
  assert.equal(second.counts['access-keys'].keys, CURATED_KEY_COUNT)
  assert.equal(secondDoc.keys.length, CURATED_KEY_COUNT * 2)
  assert.deepEqual(secondDoc.keys.slice(0, CURATED_KEY_COUNT), firstDoc.keys)
  assert.ok(secondDoc.keys.slice(CURATED_KEY_COUNT).every((entry) => entry.name.includes('b002')))
  assert.equal(new Set(secondDoc.keys.map((entry) => entry.key)).size, secondDoc.keys.length)
  assert.equal(firstDoc.version, CONTRACT.accessVersion)
})

test('bulk-keys：scale 线性放缩、确定性一致并支持追加共存', (t) => {
  const workspace = createTempDir(t, 'bulk')
  const outOne = path.join(workspace, 'one')
  const outTwo = path.join(workspace, 'two')
  const registry = createRegistryWith(bulkKeysTopic)

  const one = generate({ outDir: outOne, topics: ['bulk-keys'], seed: 7, scale: 1 }, registry)
  const two = generate({ outDir: outTwo, topics: ['bulk-keys'], seed: 7, scale: 2 }, registry)
  assert.equal(one.counts['bulk-keys'].keys, 16)
  assert.equal(two.counts['bulk-keys'].keys, 32)
  assert.equal(readDoc(outOne).keys.length, 16)
  assert.equal(readDoc(outTwo).keys.length, 32)
  for (const entry of readDoc(outOne).keys) {
    assert.equal(entry.name.startsWith('td-bulk-b001-'), true)
    assert.match(entry.key, PLACEHOLDER_KEY_PATTERN)
  }

  const appended = generate(
    { outDir: outOne, mode: 'append', topics: ['bulk-keys'], seed: 7, scale: 1 },
    registry,
  )
  assert.equal(appended.counts['bulk-keys'].keys, 16)
  assert.equal(readDoc(outOne).keys.length, 32)
  assert.ok(readDoc(outOne).keys.some((entry) => entry.name.startsWith('td-bulk-b002-')))
  assert.equal(new Set(readDoc(outOne).keys.map((entry) => entry.key)).size, 32)
})

test('custom-inject：定向追加密钥、设置端口并对重复密钥去重', (t) => {
  const outDir = makeOutDir(t, 'custom-inject')
  const registry = createRegistryWith(customInjectTopic)

  const spec = {
    keys: [{ name: 'td-injected-demo', key: 'td-ev-key-demo' }],
  }
  const first = generate(
    { outDir, topics: ['custom-inject'], customSpecRaw: JSON.stringify(spec) },
    registry,
  )
  const firstDoc = readDoc(outDir)
  assert.equal(first.counts['custom-inject'].port, 0)
  assert.equal(first.counts['custom-inject'].keys, 1)
  assert.deepEqual(firstDoc.keys, [
    { name: 'td-injected-demo', key: 'td-ev-key-demo', createdAtMs: batchBaseTime(1) },
  ])
  assert.equal(firstDoc.port, 0)

  const duplicate = generate(
    { outDir, mode: 'append', topics: ['custom-inject'], customSpecRaw: JSON.stringify(spec) },
    registry,
  )
  assert.equal(duplicate.counts['custom-inject'].keys, 0)
  assert.equal(readDoc(outDir).keys.length, 1)

  const port = generate(
    {
      outDir,
      mode: 'append',
      topics: ['custom-inject'],
      customSpecRaw: JSON.stringify({ port: 18080 }),
    },
    registry,
  )
  assert.equal(port.counts['custom-inject'].port, 1)
  assert.equal(readDoc(outDir).port, 18080)

  // access-keys 追加批次保留既有端口，不抢占也不重置。
  generate({ outDir, mode: 'append', topics: ['access-keys'] }, createRegistryWith(accessKeysTopic))
  const afterKeys = readDoc(outDir)
  assert.equal(afterKeys.port, 18080)
  assert.equal(afterKeys.keys.length, 1 + CURATED_KEY_COUNT)
})

test('custom-inject：非法规格全部显式报错并回滚新目录', (t) => {
  const workspace = createTempDir(t, 'custom-inject-errors')
  const registry = createRegistryWith(customInjectTopic)
  const cases = [
    { name: 'missing-raw', raw: null, pattern: /custom-inject 需要/u },
    { name: 'empty-object', raw: '{}', pattern: /规格为空/u },
    { name: 'invalid-json', raw: '{invalid', pattern: /不是合法 JSON/u },
    { name: 'unknown-top', raw: JSON.stringify({ extra: {} }), pattern: /未知顶层键/u },
    {
      name: 'bad-key',
      raw: JSON.stringify({ keys: [{ name: 'demo', key: 'real-secret-value' }] }),
      pattern: /占位密钥/u,
    },
    {
      name: 'duplicate-key',
      raw: JSON.stringify({
        keys: [
          { name: 'a', key: 'td-ev-key-demo' },
          { name: 'b', key: 'td-ev-key-demo' },
        ],
      }),
      pattern: /重复/u,
    },
    {
      name: 'unknown-entry-field',
      raw: JSON.stringify({ keys: [{ name: 'a', key: 'td-ev-key-demo', extra: 1 }] }),
      pattern: /未知字段/u,
    },
    { name: 'port-too-large', raw: JSON.stringify({ port: CONTRACT.maxAccessPort + 1 }), pattern: /不能超过/u },
    { name: 'port-negative', raw: JSON.stringify({ port: -1 }), pattern: /非负整数/u },
  ]

  for (const item of cases) {
    const outDir = path.join(workspace, item.name)
    assert.throws(
      () => generate({ outDir, topics: ['custom-inject'], customSpecRaw: item.raw }, registry),
      (error) => error instanceof TestDataError && item.pattern.test(error.message) && error.message.includes('示例'),
      `${item.name} 未按其语义显式报错`,
    )
    assert.equal(fs.existsSync(outDir), false, `${item.name} 失败后应回滚输出目录`)
  }
})
