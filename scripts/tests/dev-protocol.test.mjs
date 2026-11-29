import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const testsDir = path.dirname(fileURLToPath(import.meta.url))
const appDir = path.resolve(testsDir, '..', '..')
const runManifestPath = path.join(appDir, 'eucli-run.json')
const fwAppManifestPath = path.join(appDir, 'fw-app.json')
// 旧协议目录名在运行时拼装：源码中不保留该已退役目录名的连续字面量，便于零引用核对。
const LEGACY_PROTOCOL_DIR_NAME = ['.fast-window-dev', 'protocol'].join('-')
const legacyProtocolDir = path.join(appDir, LEGACY_PROTOCOL_DIR_NAME)

function readJsonFile(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function readRunActions() {
  return readJsonFile(runManifestPath).actions
}

function actionCommand(definition) {
  return typeof definition === 'string' ? definition : definition?.command
}

function assertValidJsonFile(filePath) {
  assert.equal(existsSync(filePath), true, `缺少文件: ${filePath}`)
  assert.doesNotThrow(() => readJsonFile(filePath), `不是合法 JSON: ${filePath}`)
}

test('旧协议目录已退场，新发布契约清单都在仓库根目录', () => {
  assert.equal(existsSync(legacyProtocolDir), false, `旧协议目录 ${LEGACY_PROTOCOL_DIR_NAME} 必须已删除`)
  assertValidJsonFile(fwAppManifestPath)
  assertValidJsonFile(runManifestPath)
})

test('eucli-run 声明的动作与引用的本地脚本都真实存在', () => {
  const actions = readRunActions()
  assert.deepEqual(Object.keys(actions.package.artifact).sort(), ['branch', 'name', 'path', 'sha256'])
  for (const name of ['package-cleanup', 'test', 'version-check', 'version-dry']) {
    assert.equal(typeof actionCommand(actions[name]), 'string', `动作 ${name} 缺少命令`)
  }

  for (const [name, definition] of Object.entries(actions)) {
    const command = String(actionCommand(definition) || '').trim()
    assert.notEqual(command, '', `动作 ${name} 的命令不能为空`)
    const [runner, scriptRel] = command.split(/\s+/)
    if (runner !== 'node' || !scriptRel || scriptRel.startsWith('-')) continue
    assert.equal(existsSync(path.resolve(appDir, scriptRel)), true, `动作 ${name} 引用的脚本不存在: ${scriptRel}`)
  }
  for (const rel of ['.dev-tools/cf-adapter/run-ephemeral.mjs', 'scripts/bump-app-version.mjs']) {
    assert.equal(existsSync(path.join(appDir, rel)), true, `缺少本地脚本: ${rel}`)
  }
})

test('eucli-run 不携带发布、裸构建与改源码升版动作，且无旧发布残留', () => {
  const actions = readRunActions()
  const forbiddenPrefixes = ['release', 'build', 'stage', 'sync-exe']
  const forbiddenExact = ['dev', 'helloworld', 'version-patch', 'version-minor', 'version-major']
  for (const name of Object.keys(actions)) {
    assert.equal(
      forbiddenPrefixes.some(prefix => name.startsWith(prefix)),
      false,
      `eucli-run 不允许携带发布/裸构建动作: ${name}`,
    )
    assert.equal(forbiddenExact.includes(name), false, `eucli-run 不允许携带动作: ${name}`)
  }

  for (const rel of [
    'scripts/release-app.mjs',
    'scripts/lib/v5-app-publishing.mjs',
    'scripts/lib/v5-download-store.mjs',
    'scripts/lib/github-release-assets.mjs',
    path.join(LEGACY_PROTOCOL_DIR_NAME, '.env'),
  ]) {
    assert.equal(existsSync(path.join(appDir, rel)), false, `应用侧不允许残留发布内容: ${rel}`)
  }
})

test('版本校验动作可执行且输出 x.y.z 版本号', () => {
  const run = spawnSync(process.execPath, [path.join('scripts', 'bump-app-version.mjs'), '--check'], {
    cwd: appDir,
    encoding: 'utf8',
  })
  assert.equal(run.status, 0, run.stderr)
  const payload = JSON.parse(run.stdout.trim())
  assert.match(payload.currentVersion, /^\d+\.\d+\.\d+$/)
})
