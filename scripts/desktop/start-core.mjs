import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { acquireStartupLock, releaseCliLock, cliLockToken } from '../lib/cli-lock.mjs'
import { inspectInstance } from '../lib/instance-runtime.mjs'
import { prepareCoreEnvironment, applyStartupMigrations } from '../lib/core-preparation.mjs'
import { launchBackgroundCore } from '../lib/background-core.mjs'
import management from '../lib/desktop-management.cjs'
import { detectMode } from '../lib/mode.mjs'
import { assertVersionMaintenanceAllowsStart } from '../lib/version-maintenance.mjs'
import { runCorePreflight } from '../lib/core-preflight.mjs'
import { resolveWebPort, isLoopbackListenHost } from '../lib/web-port.mjs'

function sanitizePreflightText(text) {
  if (typeof text !== 'string' || !text) return ''
  return text
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .trim()
}

function recordPreflightFailure(dataDir, preflight) {
  const raw = sanitizePreflightText(preflight.stderr) || sanitizePreflightText(preflight.stdout)
  const bounded = raw.length > 4096 ? raw.slice(-4096) : raw
  try {
    const logsDir = join(dataDir, 'logs')
    mkdirSync(logsDir, { recursive: true })
    writeFileSync(
      join(logsDir, 'preflight-last-error.log'),
      `[${new Date().toISOString()}]\n${bounded || '(no stderr output)'}\n`,
      { encoding: 'utf8', mode: 0o600 },
    )
  } catch { /* Best-effort diagnostics cannot mask CRABOT_PREFLIGHT_FAILED. */ }
  const singleLine = bounded.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim()
  return singleLine.length > 512 ? singleLine.slice(-512) : singleLine
}

// Desktop presentation adapter. Shared preparation/migration/controller layers have
// no TTY, password, task source, session, delivery or recovery-task semantics.
export async function startDesktopCore({ root, dataDir, source = process.env, onStage }) {
  const stage = value => { try { onStage?.(value) } catch {} }
  stage('check_binding')
  if (detectMode() === 'system' || source.CRABOT_DEV === 'true' || Number(source.CRABOT_PORT_OFFSET ?? 0) !== 0) {
    throw Object.assign(new Error('此部署需要使用原管理方式；桌面不会自动接管 system/dev 实例。'), { code: 'CRABOT_DESKTOP_TAKEOVER_REQUIRED' })
  }
  management.requireExistingDataRoot(dataDir)
  const personal = process.platform === 'linux' && existsSync(join(root, 'core-release.json'))
    ? await (await import('../lib/linux-user-lifecycle.mjs')).installedLinuxUserLifecycle(root, dataDir) : null
  const inherited = cliLockToken(join(dataDir, 'cli.lock'))
  if (personal && inherited) throw Object.assign(new Error('请先完成当前实例维护，再从桌面启动。'), { code: 'CRABOT_MAINTENANCE_PENDING' })
  const operation = await personal?.lock('desktop-start')
  let lock
  try {
    if (!inherited) lock = await acquireStartupLock(dataDir, 'desktop-start')
    assertVersionMaintenanceAllowsStart(dataDir)
    const current = inspectInstance(dataDir)
    if (current.state !== 'stopped') throw Object.assign(new Error('请先核对已有实例。'), { code: 'CRABOT_DESKTOP_TAKEOVER_REQUIRED' })
    management.initializeDesktopManagement(dataDir)
    if (personal) {
      releaseCliLock(lock)
      lock = undefined
      stage('launch_controller')
      const { record } = await personal.start()
      return { record, ready: true }
    }
    stage('prepare_environment')
    const { env, runtime, managed } = prepareCoreEnvironment({ root, dataDir, source: { ...source, CRABOT_PRODUCT_REQUIRED: '1', CRABOT_ORPHAN_RECOVERY_INTERACTIVE: '0' } })
    if (!runtime) throw new Error('内置运行环境缺失，请修复安装。')
    const mmPort = 19000
    env.CRABOT_TMP_PAGE_PORT = '19099'
    const entry = join(root, 'crabot-core/dist/orphan-recovery-preflight.js')
    if (!existsSync(entry) || !existsSync(join(root, 'crabot-core/dist/main.js'))) throw new Error('核心文件缺失，请修复安装。')
    const listenHost = env.CRABOT_ADMIN_WEB_HOST || '127.0.0.1'
    const resolvedWeb = await resolveWebPort({
      host: listenHost,
      explicitPort: env.CRABOT_ADMIN_WEB_PORT,
      defaultPort: 3000,
      allowFallback: Boolean(managed) && isLoopbackListenHost(listenHost),
    })
    const webPort = resolvedWeb.port
    env.CRABOT_ADMIN_WEB_PORT = String(webPort)
    stage('orphan_preflight')
    const preflight = await runCorePreflight({ root, dataDir, node: runtime.executables.node, env, timeoutMs: 120_000 })
    if (preflight.exitCode !== 0) {
      const detail = recordPreflightFailure(dataDir, preflight)
      throw Object.assign(new Error('启动前的孤儿进程检查未通过，原数据已保留。'), {
        code: 'CRABOT_PREFLIGHT_FAILED',
        ...(detail ? { detail } : {}),
      })
    }
    stage('migrations')
    await applyStartupMigrations(root, dataDir, env)
    stage('launch_controller')
    return await launchBackgroundCore({ root, dataDir, env, mmPort, webPort })
  } finally {
    if (lock) releaseCliLock(lock)
    if (operation) releaseCliLock(operation)
  }
}
