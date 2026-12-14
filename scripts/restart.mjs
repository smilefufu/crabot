#!/usr/bin/env node


import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { resolveCliDataDir } from './lib/instance.mjs'
import { acquireCliLock, releaseCliLock, cliLockToken } from './lib/cli-lock.mjs'
import { preflightRestart } from './upgrade-lib/preflight.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CRABOT_HOME = resolve(__dirname, '..')
const CLI = join(CRABOT_HOME, 'cli.mjs')
const DATA_DIR = resolveCliDataDir({ homeDir: resolve(homedir(), '.crabot') })
const STATUS_DIR = join(DATA_DIR, 'admin')
const STATUS_FILE = join(STATUS_DIR, 'restart-status.json')

function writeStatus(patch) {
  mkdirSync(STATUS_DIR, { recursive: true })
  let prev = {}
  if (existsSync(STATUS_FILE)) {
    try { prev = JSON.parse(readFileSync(STATUS_FILE, 'utf-8')) } catch {}
  }
  writeFileSync(STATUS_FILE, JSON.stringify({ ...prev, ...patch }, null, 2))
}

function node(args, lock) {
  execFileSync(process.execPath, [CLI, ...args], {
    cwd: CRABOT_HOME,
    stdio: 'inherit',
    // 锁由本 restart 外层持有全程；子 stop/start 见此 env 跳过抢锁（防自死锁）
    env: { ...process.env, CRABOT_CLI_LOCK_HELD: cliLockToken(lock) },
  })
}

function stamp() {
  return new Date().toISOString()
}

async function main() {
  const reason = process.env.CRABOT_RESTART_REASON || undefined
  console.log(`[restart] start reason=${reason ?? '-'} at=${stamp()}`)
  writeStatus({ phase: 'restarting', started_at: stamp(), reason, finished_at: undefined, error: undefined })

  // 锁持有全程（stop+start 可能 1 分钟级）；被其它 CLI 操作占有时明确报错而非互踩。
  // process.exit 路径由 exit handler 释放；SIGKILL 残留由陈旧检测接管。
  let cliLockPath
  try {
    const personal = process.platform === 'linux' && existsSync(join(CRABOT_HOME, 'core-release.json'))
      ? await (await import('./lib/linux-user-lifecycle.mjs')).installedLinuxUserLifecycle(CRABOT_HOME, DATA_DIR) : null
    cliLockPath = personal ? await personal.lock('restart') : await acquireCliLock(DATA_DIR, 'restart')
    if (!cliLockPath) throw new Error('当前已有重启操作，请稍后核实实例状态。')
    process.on('exit', () => releaseCliLock(cliLockPath))

    const preflight = personal ? await acquireCliLock(DATA_DIR, 'restart-preflight') : undefined
    try { await preflightRestart(CRABOT_HOME, DATA_DIR, { linuxUserBase: Boolean(personal) }) }
    finally { releaseCliLock(preflight) }
    console.log('[restart] stop')
    node(['stop'], cliLockPath)
    console.log('[restart] start -d')
    node(['start', '-d'], cliLockPath)
    writeStatus({ phase: 'done', finished_at: stamp() })
    console.log(`[restart] done at=${stamp()}`)
  } catch (err) {
    const msg = err?.message || String(err)
    console.error('[restart] FAILED:', msg)
    writeStatus({ phase: 'failed', error: msg, finished_at: stamp() })
    process.exit(1)
  }
}

main().catch((err) => {
  const msg = err?.message || String(err)
  writeStatus({ phase: 'failed', error: msg, finished_at: stamp() })
  process.exit(1)
})
