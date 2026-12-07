import { existsSync } from 'node:fs'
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

// Desktop presentation adapter. Shared preparation/migration/controller layers have
// no TTY, password, task source, session, delivery or recovery-task semantics.
export async function startDesktopCore({ root, dataDir, source = process.env, onStage }) {
  const stage = value => { try { onStage?.(value) } catch {} }
  stage('check_binding')
  if (detectMode() === 'system' || source.CRABOT_DEV === 'true' || Number(source.CRABOT_PORT_OFFSET ?? 0) !== 0) {
    throw Object.assign(new Error('此部署需要使用原管理方式；桌面不会自动接管 system/dev 实例。'), { code: 'CRABOT_DESKTOP_TAKEOVER_REQUIRED' })
  }
  management.requireExistingDataRoot(dataDir)
  const lock = cliLockToken(join(dataDir, 'cli.lock')) ? undefined : await acquireStartupLock(dataDir, 'desktop-start')
  try {
    assertVersionMaintenanceAllowsStart(dataDir)
    const current = inspectInstance(dataDir)
    if (current.state !== 'stopped') throw Object.assign(new Error('请先核对已有实例。'), { code: 'CRABOT_DESKTOP_TAKEOVER_REQUIRED' })
    management.initializeDesktopManagement(dataDir)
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
    if (preflight.exitCode !== 0) throw Object.assign(new Error('启动前的孤儿进程检查未通过，原数据已保留。'), { code: 'CRABOT_PREFLIGHT_FAILED' })
    stage('migrations')
    await applyStartupMigrations(root, dataDir, env)
    stage('launch_controller')
    return await launchBackgroundCore({ root, dataDir, env, mmPort, webPort })
  } finally { if (lock) releaseCliLock(lock) }
}
