import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import '../topics/base.mjs'
import {
  accessFilePath,
  readAccessDoc,
  writeAccessDoc,
} from '../engine/access-io.mjs'
import { clean } from '../engine/lifecycle.mjs'
import { readManifest } from '../engine/manifest.mjs'
import { loadDataContract, resolveRepoRoot, resolveSafeOutDir } from '../engine/paths.mjs'
import { resolveIdentity } from '../engine/identity.mjs'
import { generate } from '../engine/runner.mjs'
import { REPO_ROOT, createTempDir, readJson } from './test-helpers.mjs'

const BATCH_ONE_BASE_TIME_MS = Date.UTC(2026, 0, 1) + 86400000
const BATCH_ONE_BASE_TIME_ISO = new Date(BATCH_ONE_BASE_TIME_MS).toISOString()

test('fresh → append → reset → clean 全生命周期', (t) => {
  const workspace = createTempDir(t, 'lifecycle')
  const outDir = path.join(workspace, 'out')
  const metaPath = path.join(outDir, '_meta.json')
  const accessPath = path.join(outDir, 'everything-access-dev.json')
  const contract = loadDataContract(REPO_ROOT)
  const identity = resolveIdentity({ channel: 'dev' })

  // fresh：在不存在目录中铺设必备基底。
  const fresh = generate({ outDir })
  assert.equal(fresh.ok, true)
  assert.equal(fresh.mode, 'fresh')
  assert.equal(fresh.batchIndex, 1)
  assert.equal(fresh.batchPrefix, 'b001')
  assert.equal(fresh.preset, 'fresh-empty')
  assert.deepEqual(fresh.topics, ['base'])
  assert.equal(fresh.reused, false)
  assert.equal(fresh.channel, 'dev')
  assert.equal(fresh.instance, '')
  assert.equal(fresh.accessFile, 'everything-access-dev.json')
  assert.deepEqual(fresh.counts, { base: { meta: 1, accessFile: 1, keys: 0 } })

  assert.deepEqual(readJson(metaPath), {
    schemaVersion: fresh.dataSchemaVersion,
    dataVersion: fresh.dataVersion,
    updatedAt: BATCH_ONE_BASE_TIME_ISO,
  })
  assert.deepEqual(readJson(accessPath), {
    version: fresh.accessVersion,
    port: 0,
    keys: [],
  })

  const freshManifest = readManifest(outDir)
  assert.equal(freshManifest.tool, 'everything-testdata')
  assert.equal(freshManifest.batches.length, 1)
  assert.equal(freshManifest.batches[0].mode, 'fresh')
  assert.deepEqual(freshManifest.batches[0].topics, ['base'])

  // append：批次顺延，且绝不复写既有元信息与外部访问配置。
  writeAccessDoc(
    outDir,
    identity,
    {
      version: contract.accessVersion,
      port: 0,
      keys: [{ name: 'td-keep', key: 'td-ev-key-keepme', createdAtMs: BATCH_ONE_BASE_TIME_MS }],
    },
    contract,
  )
  const accessBytesBeforeAppend = fs.readFileSync(accessPath)
  const metaBytesBeforeAppend = fs.readFileSync(metaPath)

  const append = generate({ outDir, mode: 'append' })
  assert.equal(append.ok, true)
  assert.equal(append.mode, 'append')
  assert.equal(append.batchIndex, 2)
  assert.equal(append.batchPrefix, 'b002')
  assert.equal(append.reused, true)
  assert.deepEqual(append.counts, { base: { meta: 0, accessFile: 0, keys: 0 } })
  assert.equal(append.notes.length, 1)
  assert.match(append.notes[0], /复用已有基底文件/u)

  assert.ok(fs.readFileSync(accessPath).equals(accessBytesBeforeAppend))
  assert.ok(fs.readFileSync(metaPath).equals(metaBytesBeforeAppend))
  const appendedAccess = readAccessDoc(outDir, identity, contract)
  assert.deepEqual(appendedAccess.keys.map((entry) => entry.key), ['td-ev-key-keepme'])

  const appendedManifest = readManifest(outDir)
  assert.equal(appendedManifest.batches.length, 2)
  assert.deepEqual(
    appendedManifest.batches.map((batch) => batch.batchIndex),
    [1, 2],
  )
  assert.deepEqual(
    appendedManifest.batches.map((batch) => batch.batchPrefix),
    ['b001', 'b002'],
  )

  // reset：清空重建，批次回到 1，外部访问配置回到规范化空文档。
  const reset = generate({ outDir, mode: 'reset' })
  assert.equal(reset.ok, true)
  assert.equal(reset.mode, 'reset')
  assert.equal(reset.batchIndex, 1)
  assert.equal(reset.batchPrefix, 'b001')

  assert.deepEqual(readJson(accessPath), {
    version: reset.accessVersion,
    port: 0,
    keys: [],
  })

  const resetManifest = readManifest(outDir)
  assert.equal(resetManifest.batches.length, 1)
  assert.equal(resetManifest.batches[0].mode, 'reset')
  assert.equal(resetManifest.batches[0].batchIndex, 1)

  // clean：仅凭本工具合法清单递归删除。
  const cleaned = clean({ outDir, root: REPO_ROOT })
  assert.deepEqual(cleaned, {
    ok: true,
    outDir: path.resolve(outDir),
    tool: 'everything-testdata',
    batches: 1,
  })
  assert.equal(fs.existsSync(outDir), false)
})

test('fresh 接受已存在的空目录', (t) => {
  const workspace = createTempDir(t, 'empty-fresh')
  const outDir = path.join(workspace, 'empty')
  fs.mkdirSync(outDir)
  const result = generate({ outDir })
  assert.equal(result.batchIndex, 1)
  assert.equal(fs.existsSync(path.join(outDir, '.testdata-manifest.json')), true)
})

test('channel 与 instance 按 identity.go 规则派生外部访问配置文件名', (t) => {
  const workspace = createTempDir(t, 'identity')
  const outDir = path.join(workspace, 'out')
  const result = generate({ outDir, channel: 'release', instance: 'td-demo.!!' })
  assert.equal(result.channel, 'release')
  assert.equal(result.instance, 'td-demo')
  assert.equal(result.accessFile, 'everything-access-release-td-demo.json')
  assert.equal(fs.existsSync(accessFilePath(outDir, resolveIdentity({ channel: 'release', instance: 'td-demo' }))), true)
})

test('append 的基准时间随批次序号推进且保持确定性', (t) => {
  const workspace = createTempDir(t, 'batch-time')
  const outDir = path.join(workspace, 'out')
  generate({ outDir })
  const append = generate({ outDir, mode: 'append' })
  assert.equal(append.batchIndex, 2)
  assert.equal(
    Number(readJson(path.join(outDir, '.testdata-manifest.json')).batches[1].batchIndex),
    2,
  )
  // append 不复写 _meta.json，基准时间只在 fresh/reset 产物中体现。
  assert.equal(
    readJson(path.join(outDir, '_meta.json')).updatedAt,
    BATCH_ONE_BASE_TIME_ISO,
  )
})

test('clean 在前置守卫上复用同一套仓库定位', (t) => {
  const workspace = createTempDir(t, 'clean-root')
  const outDir = path.join(workspace, 'out')
  generate({ outDir })
  assert.equal(resolveSafeOutDir(outDir, resolveRepoRoot(REPO_ROOT)), path.resolve(outDir))
  const cleaned = clean({ outDir, root: REPO_ROOT })
  assert.equal(cleaned.batches, 1)
})
