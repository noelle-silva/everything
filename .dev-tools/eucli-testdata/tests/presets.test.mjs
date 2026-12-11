import test from 'node:test'
import assert from 'node:assert/strict'
import '../topics/base.mjs'
import '../topics/access-keys.mjs'
import '../topics/bulk-keys.mjs'
import '../topics/corrupt-and-legacy.mjs'
import '../topics/custom-inject.mjs'
import '../presets.mjs'
import { defaultRegistry } from '../engine/registry.mjs'

const EXPECTED_PRESET_NAMES = ['access-ready', 'fresh-empty', 'stress-keys']

const EXPECTED_TOPIC_NAMES = [
  'access-keys',
  'base',
  'bulk-keys',
  'corrupt-and-legacy',
  'custom-inject',
]

function presetByName(name) {
  const preset = defaultRegistry.listPresets().find((item) => item.name === name)
  assert.ok(preset, `缺少预设：${name}`)
  return preset
}

test('默认注册表挂载 3 套自由叠层封装与 5 颗主题原子', () => {
  assert.deepEqual(
    defaultRegistry.listPresets().map((preset) => preset.name),
    EXPECTED_PRESET_NAMES,
  )
  assert.deepEqual(
    defaultRegistry.listTopics().map((topic) => topic.name),
    EXPECTED_TOPIC_NAMES,
  )
})

test('三套封装的 topics 完全符合约定', () => {
  assert.deepEqual(presetByName('fresh-empty').topics, [])
  assert.equal(presetByName('fresh-empty').defaults, null)

  assert.deepEqual(presetByName('access-ready').topics, ['access-keys'])
  assert.equal(presetByName('access-ready').defaults, null)

  assert.deepEqual(presetByName('stress-keys').topics, ['access-keys', 'bulk-keys'])
  assert.equal(presetByName('stress-keys').defaults, null)
})

test('preset 解析始终前置 base', () => {
  const plans = {
    'fresh-empty': ['base'],
    'access-ready': ['base', 'access-keys'],
    'stress-keys': ['base', 'access-keys', 'bulk-keys'],
  }

  for (const [presetName, expectedTopics] of Object.entries(plans)) {
    const plan = defaultRegistry.resolvePlan({ preset: presetName })
    assert.equal(plan.preset.name, presetName)
    assert.deepEqual(plan.topicNames, expectedTopics, `预设 ${presetName} 的主题展开不符合约定`)
  }
})

test('封装与显式 topics 叠加时先预设后显式并整体去重', () => {
  const plan = defaultRegistry.resolvePlan({
    preset: 'access-ready',
    topics: ['access-keys', 'custom-inject', 'base', 'custom-inject'],
  })

  assert.deepEqual(plan.topicNames, ['base', 'access-keys', 'custom-inject'])
  assert.equal(plan.topics.filter((topic) => topic.name === 'base').length, 1)
  assert.equal(plan.topics.filter((topic) => topic.name === 'custom-inject').length, 1)
})
