import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { REPO_ROOT, createTempDir, readJson } from './test-helpers.mjs'

const CLI_PATH = path.join(REPO_ROOT, '.dev-tools', 'eucli-testdata', 'cli.mjs')

function runCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
}

test('list --json 输出稳定结构', () => {
  const result = runCli(['list', '--json'])
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.ok, true)
  assert.deepEqual(
    payload.presets.map((preset) => preset.name),
    ['access-ready', 'fresh-empty', 'stress-keys'],
  )
  assert.deepEqual(
    payload.topics.map((topic) => topic.name),
    ['access-keys', 'base', 'bulk-keys', 'corrupt-and-legacy', 'custom-inject'],
  )
  const base = payload.topics.find((topic) => topic.name === 'base')
  assert.equal(base.category, 'base')
  assert.equal(base.standaloneRaw, false)
  const legacy = payload.topics.find((topic) => topic.name === 'corrupt-and-legacy')
  assert.equal(legacy.category, 'legacy')
  assert.equal(legacy.standaloneRaw, true)
})

test('CLI 实跑 generate → append → clean 并在结束后彻底删除目录', (t) => {
  const workspace = createTempDir(t, 'cli-roundtrip')
  const outDir = path.join(workspace, 'out')

  const generated = runCli([
    'generate',
    '--out',
    outDir,
    '--channel',
    'dev',
    '--instance',
    'td-cli',
    '--json',
  ])
  assert.equal(generated.status, 0, generated.stderr)
  const generatedPayload = JSON.parse(generated.stdout)
  assert.equal(generatedPayload.ok, true)
  assert.equal(generatedPayload.mode, 'fresh')
  assert.equal(generatedPayload.batchIndex, 1)
  assert.equal(generatedPayload.preset, 'fresh-empty')
  assert.equal(generatedPayload.channel, 'dev')
  assert.equal(generatedPayload.instance, 'td-cli')
  assert.equal(generatedPayload.accessFile, 'everything-access-dev-td-cli.json')
  assert.ok(fs.existsSync(path.join(outDir, '.testdata-manifest.json')))
  assert.ok(fs.existsSync(path.join(outDir, 'everything-access-dev-td-cli.json')))

  const appended = runCli(['generate', '--out', outDir, '--append', '--channel', 'dev', '--instance', 'td-cli', '--json'])
  assert.equal(appended.status, 0, appended.stderr)
  const appendedPayload = JSON.parse(appended.stdout)
  assert.equal(appendedPayload.ok, true)
  assert.equal(appendedPayload.batchIndex, 2)
  assert.equal(appendedPayload.reused, true)

  const cleaned = runCli(['clean', '--out', outDir, '--json'])
  assert.equal(cleaned.status, 0, cleaned.stderr)
  const cleanedPayload = JSON.parse(cleaned.stdout)
  assert.equal(cleanedPayload.ok, true)
  assert.equal(cleanedPayload.outDir, path.resolve(outDir))
  assert.equal(cleanedPayload.removed, true)
  assert.equal(cleanedPayload.batches, 2)
  assert.equal(fs.existsSync(outDir), false)
})

test('CLI 支持 --root / --preset / --topics / --seed / --scale / --channel / --instance', (t) => {
  const workspace = createTempDir(t, 'cli-options')
  const outDir = path.join(workspace, 'out')
  const result = runCli([
    'generate',
    '--out',
    outDir,
    '--root',
    REPO_ROOT,
    '--preset',
    'access-ready',
    '--topics',
    'base',
    '--seed',
    '7',
    '--scale',
    '2',
    '--channel',
    'release',
    '--instance',
    'td-cli',
    '--json',
  ])
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.preset, 'access-ready')
  assert.deepEqual(payload.topics, ['base', 'access-keys'])
  assert.equal(payload.seed, 7)
  assert.equal(payload.scale, 2)
  assert.equal(payload.channel, 'release')
  assert.equal(payload.instance, 'td-cli')
  assert.equal(payload.accessFile, 'everything-access-release-td-cli.json')
})

test('CLI 支持 --custom-file 读取自定义规格', (t) => {
  const workspace = createTempDir(t, 'cli-custom-file')
  const outDir = path.join(workspace, 'out')
  const specPath = path.join(workspace, 'spec.json')
  fs.writeFileSync(specPath, JSON.stringify({ keys: [{ name: 'td-file-demo', key: 'td-ev-key-file-demo' }] }))

  const result = runCli([
    'generate',
    '--out',
    outDir,
    '--topics',
    'custom-inject',
    '--custom-file',
    specPath,
    '--json',
  ])
  assert.equal(result.status, 0, result.stderr)
  const payload = JSON.parse(result.stdout)
  assert.equal(payload.counts['custom-inject'].keys, 1)
  const access = readJson(path.join(outDir, 'everything-access-dev.json'))
  assert.deepEqual(access.keys, [
    { name: 'td-file-demo', key: 'td-ev-key-file-demo', createdAtMs: Date.UTC(2026, 0, 2) },
  ])
})

test('参数错误退出码为 2', () => {
  const cases = [
    [],
    ['unknown-command'],
    ['generate'],
    ['generate', '--out'],
    ['generate', '--out', 'x', '--seed', 'abc'],
    ['generate', '--out', 'x', '--scale', '0'],
    ['generate', '--out', 'x', '--reset', '--append'],
    ['generate', '--out', 'x', '--custom-file', 'a', '--custom-json', '{}'],
    ['generate', '--out', 'x', '--unknown'],
    ['generate', '--out', 'x', '--channel'],
    ['list', '--unknown'],
    ['clean'],
  ]
  for (const args of cases) {
    const result = runCli(args)
    assert.equal(result.status, 2, `参数 ${args.join(' ') || '(无)'} 应返回退出码 2`)
    assert.match(result.stderr, /参数错误|用法/u)
  }
})

test('help 退出码为 0 且打印用法', () => {
  for (const args of [['help'], ['-h'], ['--help']]) {
    const result = runCli(args)
    assert.equal(result.status, 0)
    assert.match(result.stdout, /eucli-testdata/u)
    assert.match(result.stdout, /退出码/u)
    assert.match(result.stdout, /--channel/u)
    assert.match(result.stdout, /--instance/u)
  }
})

test('运行期失败退出码为 1，--json 时输出结构化错误', (t) => {
  const protectedRun = runCli(['generate', '--out', REPO_ROOT, '--json'])
  assert.equal(protectedRun.status, 1)
  const protectedPayload = JSON.parse(protectedRun.stderr)
  assert.equal(protectedPayload.ok, false)
  assert.match(protectedPayload.error, /输出目录/u)

  const badChannel = runCli(['generate', '--out', path.join(createTempDir(t, 'cli-channel'), 'out'), '--channel', 'staging', '--json'])
  assert.equal(badChannel.status, 1)
  assert.match(JSON.parse(badChannel.stderr).error, /渠道/u)

  const workspace = createTempDir(t, 'cli-failure')
  const plainDir = path.join(workspace, 'plain')
  const keepPath = path.join(plainDir, 'keep.txt')
  fs.mkdirSync(plainDir)
  fs.writeFileSync(keepPath, 'keep')

  const generateFailure = runCli(['generate', '--out', plainDir])
  assert.equal(generateFailure.status, 1)
  assert.match(generateFailure.stderr, /运行失败：.*非空/u)
  assert.equal(fs.readFileSync(keepPath, 'utf8'), 'keep')

  const cleanFailure = runCli(['clean', '--out', plainDir])
  assert.equal(cleanFailure.status, 1)
  assert.match(cleanFailure.stderr, /缺少本工具清单/u)
  assert.equal(fs.readFileSync(keepPath, 'utf8'), 'keep')
})
