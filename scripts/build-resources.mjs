import fs from 'node:fs/promises'
import path from 'node:path'
import { LAUNCH_CONFIG_FILE, launchConfigPath } from './lib/launch-config.mjs'
import { resolveBuildLocations, rootDir } from './lib/build-locations.mjs'

async function copyAssets(target) {
  await fs.rm(path.join(target, 'assets'), { recursive: true, force: true })
  await fs.mkdir(target, { recursive: true })
  await fs.cp(path.join(rootDir, 'assets'), path.join(target, 'assets'), { recursive: true })
}

async function copyVendor(target) {
  await fs.rm(path.join(target, 'vendor'), { recursive: true, force: true })
  await fs.mkdir(target, { recursive: true })
  await fs.cp(path.join(rootDir, 'vendor'), path.join(target, 'vendor'), { recursive: true })
}

const targetDir = resolveBuildLocations().rustTargetDir

await copyAssets(path.join(targetDir, 'debug'))
await copyAssets(path.join(targetDir, 'resources'))
await copyVendor(path.join(targetDir, 'debug'))
await copyVendor(path.join(targetDir, 'resources'))

// 启动配置只进开发产物：有本地启动配置就复制到开发程序本体旁边，没有就清掉旧副本。
async function syncLaunchConfig(target) {
  const dest = path.join(target, LAUNCH_CONFIG_FILE)
  try {
    await fs.copyFile(launchConfigPath, dest)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    await fs.rm(dest, { force: true })
  }
}

await syncLaunchConfig(path.join(targetDir, 'debug'))
