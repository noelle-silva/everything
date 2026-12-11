import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { loadDataContract } from '../engine/paths.mjs'
import { createRegistry } from '../engine/registry.mjs'
import { generate } from '../engine/runner.mjs'
import { registerBaseTopic } from '../topics/base.mjs'
import { REPO_ROOT, createTempDir } from './test-helpers.mjs'

const DAY_MS = 86400000
const BASE_TIME_EPOCH_MS = Date.UTC(2026, 0, 1, 0, 0, 0)

test('BatchContext 携带完整字段、共享 state 与确定性基准时间', (t) => {
  const registry = createRegistry()
  registerBaseTopic(registry)

  let captured = null
  let observedSharedState = null
  registry.registerTopic({
    name: 'capture',
    category: 'custom',
    description: '捕获批次上下文的测试主题',
    standaloneRaw: false,
    generate(context) {
      captured = context
      context.state.sharedMarker = 'from-capture'
      return { counts: { files: 1 }, notes: ['已捕获'] }
    },
  })
  registry.registerTopic({
    name: 'observer',
    category: 'custom',
    description: '核验共享状态的测试主题',
    standaloneRaw: false,
    generate(context) {
      observedSharedState = context.state
      return { counts: { files: 0 } }
    },
  })
  registry.registerPreset({
    name: 'capture-preset',
    description: '捕获预设',
    topics: ['capture', 'observer'],
    defaults: { demoFlag: true },
  })

  const workspace = createTempDir(t, 'context')
  const outDir = path.join(workspace, 'out')
  const result = generate(
    {
      outDir,
      seed: 99,
      scale: 3,
      preset: 'capture-preset',
      channel: 'release',
      instance: 'td-context',
      customSpecRaw: '{"demo":true}',
    },
    registry,
  )

  assert.ok(captured)
  assert.equal(observedSharedState, captured.state)
  assert.equal(captured.state.sharedMarker, 'from-capture')
  assert.deepEqual(captured.state.presetDefaults, { demoFlag: true })

  assert.equal(captured.outDir, outDir)
  assert.equal(captured.repoRoot, REPO_ROOT)
  assert.equal(captured.dataSchemaVersion, result.dataSchemaVersion)
  assert.equal(captured.dataVersion, result.dataVersion)
  assert.equal(captured.accessVersion, result.accessVersion)
  assert.equal(captured.maxAccessPort, loadDataContract(REPO_ROOT).maxAccessPort)
  assert.equal(captured.seed, 99)
  assert.equal(captured.batchIndex, 1)
  assert.equal(captured.batchPrefix, 'b001')
  assert.equal(captured.scale, 3)
  assert.equal(captured.mode, 'fresh')
  assert.equal(captured.baseTimeMs, BASE_TIME_EPOCH_MS + DAY_MS)
  assert.equal(captured.baseTimeISO, new Date(captured.baseTimeMs).toISOString())
  assert.equal(captured.channel, 'release')
  assert.equal(captured.instance, 'td-context')
  assert.equal(captured.identity.accessFile, 'everything-access-release-td-context.json')
  assert.equal(captured.identity.instanceName, 'fast-window-everything-release-td-context')
  assert.equal(captured.identity.serviceName, 'Everything (fast-window-everything-release-td-context)')
  assert.equal(typeof captured.rng.next, 'function')
  assert.equal(typeof captured.rng.int, 'function')
  assert.equal(typeof captured.rng.intRange, 'function')
  assert.equal(typeof captured.rng.pick, 'function')
  assert.equal(captured.customSpecRaw, '{"demo":true}')

  assert.equal(result.preset, 'capture-preset')
  assert.deepEqual(result.topics, ['base', 'capture', 'observer'])
  assert.deepEqual(result.counts, {
    base: { meta: 1, accessFile: 1, keys: 0 },
    capture: { files: 1 },
    observer: { files: 0 },
  })
  assert.deepEqual(result.notes, [
    '[base] 外部访问配置按渠道与实例落盘：everything-access-release-td-context.json',
    '[capture] 已捕获',
  ])
  assert.equal(result.channel, 'release')
  assert.equal(result.instance, 'td-context')
  assert.equal(result.accessFile, 'everything-access-release-td-context.json')

  const appended = generate(
    {
      outDir,
      mode: 'append',
      seed: 99,
      scale: 3,
      preset: 'capture-preset',
      channel: 'release',
      instance: 'td-context',
    },
    registry,
  )
  assert.equal(appended.batchIndex, 2)
  assert.equal(captured.batchIndex, 2)
  assert.equal(captured.baseTimeMs, BASE_TIME_EPOCH_MS + 2 * DAY_MS)
  assert.equal(captured.baseTimeISO, new Date(captured.baseTimeMs).toISOString())
  assert.equal(captured.mode, 'append')
  assert.deepEqual(appended.counts, {
    base: { meta: 0, accessFile: 0, keys: 0 },
    capture: { files: 1 },
    observer: { files: 0 },
  })
})
