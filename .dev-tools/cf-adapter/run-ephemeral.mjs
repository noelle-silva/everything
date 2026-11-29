import { spawn } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const PACKAGE_BRANCH_PREFIX = '000-ephemeral/pkg-'
const WAIT_TIMEOUT_SECONDS = 300
const MAX_WAIT_ROUNDS = 6

function cmdQuote(value) {
  const raw = String(value)
  if (!raw) return '""'
  if (!/[\s"^&|<>%]/.test(raw)) return raw
  return `"${raw.replaceAll('%', '%%').replace(/["^]/g, match => `^${match}`)}"`
}

function cfInvocation(args) {
  if (process.platform !== 'win32') return { command: 'eucli-cf', args }
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', ['eucli-cf.cmd', ...args].map(cmdQuote).join(' ')],
  }
}

// stderr 始终实时透传；stdout 仅在需要解析 JSON 时接管缓冲。
function runCf(args, { cwd, captureStdout = false }) {
  const spec = cfInvocation(args)
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd,
      stdio: ['ignore', captureStdout ? 'pipe' : 'inherit', 'inherit'],
      shell: false,
    })
    let stdout = ''
    if (captureStdout) {
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', chunk => { stdout += chunk })
    }
    child.on('error', reject)
    child.on('exit', code => resolve({ code: code ?? 0, stdout }))
  })
}

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

async function cfJson(args, cwd) {
  const { code, stdout } = await runCf(args, { cwd, captureStdout: true })
  const data = parseJson(stdout)
  if (code !== 0) {
    throw new Error(String(data?.reason || data?.error || stdout.trim() || `eucli-cf ${args.join(' ')} 退出码 ${code}`))
  }
  if (!data) throw new Error(`eucli-cf ${args.join(' ')} 未输出合法 JSON`)
  return data
}

async function waitJob(jobId, cwd) {
  for (let round = 0; round < MAX_WAIT_ROUNDS; round += 1) {
    const { code, stdout } = await runCf(
      ['wait', jobId, '--timeout', String(WAIT_TIMEOUT_SECONDS)],
      { cwd, captureStdout: true },
    )
    const job = parseJson(stdout)
    if (job?.state === 'running') continue
    if (job?.state === 'succeeded') return job
    const reason = job?.reason || (job?.state ? `作业 ${jobId} 状态 ${job.state}` : '')
    throw new Error(String(reason || stdout.trim() || `eucli-cf wait ${jobId} 退出码 ${code}`))
  }
  throw new Error(`作业 ${jobId} 等待超时`)
}

// `eucli-cf wait` 的作业载荷把命令结果嵌在 result 里，这里统一取出并校验工作树。
function requireBranchWorktree(job, branch) {
  const result = job.result || {}
  const worktree = String(result.worktree || '').trim()
  if (!worktree) throw new Error(`临时分支 ${branch} 未返回工作树`)
  if (result.depsStatus === 'failed') throw new Error(`临时分支 ${branch} 依赖准备失败`)
  return worktree
}

async function retireBranch(branch, cwd) {
  const job = await cfJson(['branch', 'retire', branch], cwd)
  if (!job?.id) throw new Error(`eucli-cf branch retire ${branch} 未返回作业号`)
  await waitJob(job.id, cwd)
  process.stderr.write(`[cf-ephemeral] retired ${branch}\n`)
}

async function openBranch(branch) {
  const job = await cfJson(['branch', 'new', branch], repoRoot)
  if (!job?.id) throw new Error(`eucli-cf branch new ${branch} 未返回作业号`)
  return job.id
}

async function cmdPackage() {
  const branch = `000-ephemeral/pkg-${Date.now().toString(36)}-${process.pid}`
  const jobId = await openBranch(branch)
  const job = await waitJob(jobId, repoRoot)

  try {
    const worktree = requireBranchWorktree(job, branch)
    const { code, stdout } = await runCf(
      ['exec', '--branch', branch, '--', 'node', '.dev-tools/cf-adapter/index.mjs', 'package'],
      { cwd: worktree, captureStdout: true },
    )
    if (code !== 0) throw new Error(`临时分支内打包失败（退出码 ${code}）`)
    const parsed = parseJson(stdout.trim())
    if (!parsed) throw new Error(`临时分支内打包输出不是合法 JSON: ${stdout.trim()}`)
    if (!parsed.zipPath) throw new Error('临时分支内打包输出缺少 zipPath')
    process.stdout.write(`${JSON.stringify({ ...parsed, branch })}\n`)
  } catch (error) {
    try {
      await retireBranch(branch, repoRoot)
    } catch (retireError) {
      process.stderr.write(`[cf-ephemeral] 退役临时分支失败 ${branch}: ${retireError.message}\n`)
    }
    throw error
  }
}

async function cmdPackageCleanup() {
  const targetBranch = String(process.argv[3] || '').trim()
  const retired = []
  if (targetBranch) {
    if (!targetBranch.startsWith(PACKAGE_BRANCH_PREFIX)) {
      throw new Error(`拒绝退役非临时打包分支: ${targetBranch}`)
    }
    await retireBranch(targetBranch, repoRoot)
    retired.push(targetBranch)
  } else {
    const status = await cfJson(['status'], repoRoot)
    for (const entry of status.branches || []) {
      const name = String(entry?.name || '').trim()
      if (!name.startsWith(PACKAGE_BRANCH_PREFIX)) continue
      await retireBranch(name, repoRoot)
      retired.push(name)
    }
  }
  process.stdout.write(`${JSON.stringify({ status: 'ok', retired })}\n`)
}

async function cmdTest() {
  const branch = `000-ephemeral/test-${Date.now().toString(36)}-${process.pid}`
  const jobId = await openBranch(branch)
  const job = await waitJob(jobId, repoRoot)

  try {
    const worktree = requireBranchWorktree(job, branch)
    const { code } = await runCf(['exec', '--branch', branch, '--', 'npm', 'run', 'test'], { cwd: worktree })
    process.exitCode = code
  } finally {
    await retireBranch(branch, repoRoot)
  }
}

async function main() {
  const sub = process.argv[2]
  switch (sub) {
    case 'package':
      await cmdPackage()
      break
    case 'package-cleanup':
      await cmdPackageCleanup()
      break
    case 'test':
      await cmdTest()
      break
    default:
      throw new Error(`未知子命令: ${sub || '(空)'}`)
  }
}

main().catch(error => {
  process.stderr.write(`[cf-ephemeral] ${error?.message || error}\n`)
  process.exitCode = 1
})
