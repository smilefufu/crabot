import { execFileSync } from 'node:child_process'
/**
 * Module Manager 入口文件
 */

import ModuleManager from './index.js'
import path from 'node:path'
import fs from 'node:fs'
import { homedir } from 'node:os'
import { buildCoreModules } from './core-modules.js'
import { ensureAgentVenv } from './agent-venv.js'
import { createOrphanTerminationConfirmer, createStaleManagedRecordConfirmer } from './orphan-recovery-prompt.js'
import { ExecutionAgentMcpRegistry } from './execution-agent-mcp-registry.js'
import { ExecutionAgentMcpBroker } from './execution-agent-mcp-broker.js'
import { ExecutionAgentScheduleBroker } from './execution-agent-schedule-broker.js'
import { ExecutionAgentBuiltinShellBroker } from './execution-agent-builtin-shell-broker.js'
import { ExecutionAgentBuiltinFileBroker } from './execution-agent-builtin-file-broker.js'
import { ExecutionAgentWorkerTerminalBroker } from './execution-agent-worker-terminal-broker.js'
import { ExecutionAgentManagedCodexBroker } from './execution-agent-managed-codex-broker.js'
import { beginAgentMcpDomain } from './execution-agent-mcp-factory.js'
import { connectExecutionControl } from './execution-control-client.js'
import { ExecutionDomainRetirementClient } from './execution-domain-retirement-client.js'
import { parseLinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import { unpreparedUserSandbox } from './user-sandbox-startup.js'

async function main(): Promise<void> {
  // 获取模块路径
  const CRABOT_ROOT = path.resolve(process.cwd(), '..')
  // A desktop removal fence blocks direct MM startup before any data/PID work.
  require('../../scripts/lib/desktop-installation.cjs').locateDesktopCore(CRABOT_ROOT)
  const managedSystem = await require('../../scripts/lib/system-execution-control.mjs').verifyManagedSystemCoreStartup(CRABOT_ROOT)
  const ADMIN_DIR = path.join(CRABOT_ROOT, 'crabot-admin')
  const AGENT_DIR = path.join(CRABOT_ROOT, 'crabot-agent')
  const PORT_OFF = parseInt(process.env.CRABOT_PORT_OFFSET || '0', 10)
  const DATA_DIR = process.env.DATA_DIR
    || path.join(homedir(), '.crabot', PORT_OFF > 0 ? `data-${PORT_OFF}` : 'data')
  const userSandbox = managedSystem ? undefined : unpreparedUserSandbox(CRABOT_ROOT, DATA_DIR)
  const managedStartup = Boolean(process.env.CRABOT_INSTANCE_GENERATION)
  const locks = require('../../scripts/lib/cli-lock.mjs')
  let startupLock: string | undefined
  if (managedStartup) {
    require('../../scripts/lib/mm-startup.cjs').verifyManagedMmStartup({
      root: CRABOT_ROOT, dataDir: DATA_DIR, generation: process.env.CRABOT_INSTANCE_GENERATION,
    })
    void userSandbox?.recoverOriginalVm?.()
  } else {
    // Direct/dev startup prepares data before publishing its own PID or ingress.
    fs.mkdirSync(DATA_DIR, { recursive: true })
    const inheritedLock = locks.inheritedCliLock(DATA_DIR)
    startupLock = inheritedLock ? undefined : await locks.acquireStartupLock(DATA_DIR, 'mm-start')
    process.on('exit', () => locks.releaseCliLock(startupLock))
    const { assertStopped } = require(path.join(CRABOT_ROOT, 'scripts/upgrade-lib/scoped-data.mjs'))
    await assertStopped(DATA_DIR)
    execFileSync(process.execPath, [path.join(CRABOT_ROOT, 'scripts/prepare-shared-requests.mjs'), `--data-dir=${DATA_DIR}`], {
      stdio: 'inherit', env: { ...process.env, CRABOT_CLI_LOCK_HELD: inheritedLock ? process.env.CRABOT_CLI_LOCK_HELD : locks.cliLockToken(startupLock) },
      windowsHide: true,
    })
    fs.writeFileSync(path.join(DATA_DIR, 'mm.pid'), String(process.pid))
    process.on('exit', () => {
      try {
        const file = path.join(DATA_DIR, 'mm.pid')
        if (fs.readFileSync(file, 'utf8').trim() === String(process.pid)) fs.unlinkSync(file)
      } catch { /* Never remove replacement ownership. */ }
    })
  }
  delete process.env.CRABOT_CLI_LOCK_HELD
  delete process.env.CRABOT_CLI_LOCK_OWNER
  // Agent worker tools 的工作目录（bash / read / write / edit / glob / grep 的 cwd）。
  // 默认 = 用户家目录：agent 一上来就能直接看到用户真实文件（~/code/ 等），而不是
  // Crabot 自身的安装根（既无用又混淆）。WORKSPACE_DIR env 显式设置则覆盖。
  //
  // 历史默认是 dirname(DATA_DIR)：dev mode 下碰巧等于 $REPO（合理），其他模式
  // 都是 ~/.crabot（agent 只能看到 Crabot 自己的 cli.mjs/data/ 等内脏，对用户工作
  // 毫无意义）。2026-06-08 改为统一 homedir()。
  const WORKSPACE_DIR = process.env.WORKSPACE_DIR || homedir()
  // 写回 process.env 确保子进程通过 process.env spread 时能继承此值
  process.env.WORKSPACE_DIR = WORKSPACE_DIR

  // Agent 专用 python 环境：确保 $DATA_DIR/agent-venv 存在（uv 懒创建），把其 bin
  // 前置到 PATH，让 agent shell 的 python3/pip3 落到实例 venv 而非系统 python。
  // uv 不可用或创建失败时返回 null，保持原 PATH（等价历史行为）。
  const { loadProductRuntime, productEnvironment } = require('../../scripts/lib/product-runtime.cjs')
  const { isDevelopmentTree } = require('../../scripts/lib/development-environment.mjs')
  const productRuntime = isDevelopmentTree(CRABOT_ROOT) ? null : loadProductRuntime(CRABOT_ROOT, { required: process.env.CRABOT_PRODUCT_REQUIRED === '1' })
  if (productRuntime) Object.assign(process.env, productEnvironment(productRuntime, DATA_DIR))
  const agentVenvPath = managedSystem || userSandbox ? null : ensureAgentVenv(DATA_DIR, undefined, productRuntime)
  if (agentVenvPath && !productRuntime) {
    process.env.PATH = agentVenvPath
  }

  // 加载环境变量文件（统一从根目录 .env 读取）
  const envFiles = managedSystem || userSandbox?.bindProtectedWork || isDevelopmentTree(CRABOT_ROOT) ? [] : [
    path.join(CRABOT_ROOT, '.env'),
  ]
  let envLoaded = false
  for (const envFile of envFiles) {
    if (fs.existsSync(envFile)) {
      console.log(`[ModuleManager] Loading env from: ${envFile}`)
      const content = fs.readFileSync(envFile, 'utf-8')
      for (const line of content.split('\n')) {
        const trimmed = line.trim()
        if (trimmed && !trimmed.startsWith('#')) {
          const [key, ...valueParts] = trimmed.split('=')
          const value = valueParts.join('=')
          if (key && value !== undefined && !process.env[key]) {
            process.env[key] = value
            envLoaded = true
          }
        }
      }
    }
  }
  if (envLoaded) {
    console.log('[ModuleManager] Environment variables loaded')
  }

  // 端口偏移：多实例部署时，每个实例设置不同的 CRABOT_PORT_OFFSET（如 0, 100, 200）
  const PORT_OFFSET = parseInt(process.env.CRABOT_PORT_OFFSET || '0', 10)

  const PORT = parseInt(process.env.PORT || String(19000 + PORT_OFFSET), 10)
  const PORT_RANGE_START = parseInt(process.env.PORT_RANGE_START || String(19002 + PORT_OFFSET), 10)
  // 子模块池尾部保留 19099+OFFSET 给 tmp-page server（见 scripts/start.mjs 的 TMP_PAGE_PORT）：
  // 池缩到 19098，让 tmp 端口落在 19000 系列段内、跟 OFFSET 走，避免固定 21000+OFFSET 在多租户时撞本段。
  const PORT_RANGE_END = parseInt(process.env.PORT_RANGE_END || String(19098 + PORT_OFFSET), 10)
  const HEALTH_CHECK_INTERVAL = parseInt(process.env.HEALTH_CHECK_INTERVAL || '30', 10)

  // 派生端口（基于偏移自动计算，也可通过各自环境变量显式覆盖）
  const ADMIN_RPC_PORT = process.env.CRABOT_ADMIN_PORT || String(19001 + PORT_OFFSET)
  const ADMIN_WEB_PORT = process.env.CRABOT_ADMIN_WEB_PORT || String(3000 + PORT_OFFSET)
  const MM_ENDPOINT = `http://localhost:${PORT}`
  const ADMIN_ENDPOINT = `http://localhost:${ADMIN_RPC_PORT}`

  const MEMORY_DIR = path.join(CRABOT_ROOT, 'crabot-memory')

  const isDev = process.env.CRABOT_DEV === 'true'
  const confirmOrphanTermination = createOrphanTerminationConfirmer()
  const confirmStaleManagedRecord = createStaleManagedRecordConfirmer()
  delete process.env.CRABOT_ORPHAN_RECOVERY_INTERACTIVE

  if (PORT_OFFSET !== 0) {
    console.log(`[ModuleManager] Port offset: ${PORT_OFFSET} (MM=${PORT}, Admin RPC=${ADMIN_RPC_PORT}, Admin Web=${ADMIN_WEB_PORT})`)
  }

  const { preparedMemoryPython } = require('../../scripts/lib/memory-deps.mjs')
  const memoryPython = productRuntime || userSandbox ? null : await preparedMemoryPython(MEMORY_DIR)

  // 核心模块定义（Admin 和 Agent 是核心层模块，需要预定义）
  const CORE_MODULES = buildCoreModules({
    crabotRoot: CRABOT_ROOT,
    adminDir: ADMIN_DIR,
    agentDir: AGENT_DIR,
    memoryDir: MEMORY_DIR,
    memoryPython,
    productRuntime: Boolean(productRuntime),
    agentPath: productRuntime ? agentVenvPath ?? undefined : undefined,
    dataDir: DATA_DIR,
    workspaceDir: WORKSPACE_DIR,
    isDev,
    port: PORT,
    adminRpcPort: ADMIN_RPC_PORT,
    adminWebPort: ADMIN_WEB_PORT,
    mmEndpoint: MM_ENDPOINT,
    adminEndpoint: ADMIN_ENDPOINT,
    newApiToken: process.env.CRABOT_NEW_API_ADMIN_TOKEN || '',
  })


  const readWorkProfile = () =>
    parseLinuxExecutionInstalledProfile(JSON.parse(fs.readFileSync(path.join(CRABOT_ROOT, 'execution-profile.json'), 'utf-8')))
  // Only the selected Mac owner can supply the original Virtio session. Management stays available if its source or profile is unavailable.
  const macWork = managedStartup && userSandbox?.bindMacProtectedWork
    ? await userSandbox.bindMacProtectedWork().then(work => work && { ...work, profile: readWorkProfile() }).catch(() => undefined)
    : undefined
  const openAgentDomain = macWork?.connectAgentDomain ?? (() => connectExecutionControl('/run/crabot-execution-control',
    require('../../scripts/lib/process-identity.cjs').inspectPeerCredentials,
    { inFlight: 4, frameBytes: 65536, pendingBytes: 131080, requestMs: 45000 }))
  // An unverified startup can still serve management, but never acquires work brokers.
  const protectedUser = macWork ?? (managedStartup ? await userSandbox?.bindProtectedWork?.().catch(() => undefined) : undefined)
  const workOwner = managedSystem?.owner ?? protectedUser?.owner
  const agentMcpDomains = workOwner ? new ExecutionAgentMcpRegistry(32) : undefined
  const installedExecutionProfile = macWork?.profile ?? (workOwner ? readWorkProfile() : undefined)
  const domainRetirement = workOwner && installedExecutionProfile && process.platform === 'linux'
    ? new ExecutionDomainRetirementClient(workOwner, 2 * installedExecutionProfile.work_slots_per_instance, openAgentDomain, !!protectedUser)
    : undefined
  const connectAgentDomain=domainRetirement?.connect??openAgentDomain
  const work = installedExecutionProfile?.workload.work
  const agentMcpBroker = work && agentMcpDomains ? new ExecutionAgentMcpBroker(agentMcpDomains, (request, signal, desktop) =>
    beginAgentMcpDomain(CRABOT_ROOT, connectAgentDomain, request, signal, workOwner, work, desktop), 32, 64) : undefined
  const agentScheduleBroker = workOwner ? new ExecutionAgentScheduleBroker(connectAgentDomain, workOwner) : undefined
  const agentBuiltinShellBroker = workOwner ? new ExecutionAgentBuiltinShellBroker(connectAgentDomain, workOwner) : undefined
  const agentBuiltinFileBroker = workOwner ? new ExecutionAgentBuiltinFileBroker(connectAgentDomain, workOwner) : undefined
  // system mode only admits builtin; retained external domains still use their original cleanup paths.
  const workerExecutors: readonly ('codex' | 'claude-code')[] = []
  const agentWorkerTerminalBroker = managedSystem
    ? new ExecutionAgentWorkerTerminalBroker(connectAgentDomain, managedSystem.owner, workerExecutors)
    : undefined
  const agentManagedCodexBroker = managedSystem
    ? new ExecutionAgentManagedCodexBroker(connectAgentDomain, managedSystem.owner, workerExecutors.includes('codex'))
    : undefined
  const manager = new ModuleManager({
    port: PORT,
    port_range: {
      range_start: PORT_RANGE_START,
      range_end: PORT_RANGE_END,
    },
    health_check_interval: HEALTH_CHECK_INTERVAL,
    health_check_timeout: 5,
    health_check_failure_threshold: 3,
    shutdown_timeout: 30,
    hotplug_allowed_types: ['channel', 'memory'],
    modules: CORE_MODULES,
  }, DATA_DIR, {
    confirmOrphanTermination,
    confirmStaleManagedRecord,
    transport: 'ipc',
    agentMcpDomains,
    agentMcpBroker,
    agentScheduleBroker,
    agentBuiltinShellBroker,
    agentBuiltinFileBroker,
    agentWorkerTerminalBroker,
    agentManagedCodexBroker,
    assertExecutionReady: managedSystem ? () => require('../../scripts/lib/system-execution-control.mjs')
      .assertManagedSystemExecutionReady(CRABOT_ROOT, managedSystem) : protectedUser?.assertReady ?? userSandbox?.assertReady,
    systemExecutionTurn: managedSystem && process.platform === 'linux'
      && require('../../scripts/lib/cli-location.cjs').assertSelectedCli(CRABOT_ROOT)?.scope === 'system'
      ? (params, current) => require('../../scripts/lib/system-execution-control.mjs')
        .requestManagedSystemExecutionTurn(CRABOT_ROOT, managedSystem, params, current) : undefined,
    allowDevelopmentAdminChat: !managedStartup && isDevelopmentTree(CRABOT_ROOT),
    observeExecutionProtection: managedSystem ? () => require('../../scripts/lib/system-execution-control.mjs')
      .observeManagedSystemExecutionProtection(CRABOT_ROOT, managedSystem) : undefined,
    observeUserSandboxProtection: protectedUser?.observe ?? userSandbox?.observe,
    createUserSandboxSettingAuthority: userSandbox?.createUserSandboxSettingAuthority,
  })

  // 优雅关闭
  async function shutdown() {
    console.log('Shutting down Module Manager...')
    try {
      try { await manager.stop() } catch (error) {
        await userSandbox?.closeMacUserVm?.().catch(() => {})
        throw error
      }
      await userSandbox?.closeMacUserVm?.()
      console.log('Module Manager stopped')
      process.exit(0)
    } catch (error) {
      console.error('Error during shutdown:', error)
      process.exit(1)
    }
  }

  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
  process.on('message', (message: unknown) => {
    const request = message as { type?: unknown; generation?: unknown } | null
    if (request?.type === 'crabot-shutdown' && typeof request.generation === 'string'
      && request.generation === process.env.CRABOT_INSTANCE_GENERATION) void shutdown()
  })
  process.channel?.unref()

  // 启动
  manager.start().then(() => locks.releaseCliLock(startupLock)).catch(async error => {
    console.error('Failed to start Module Manager:', error)
    await userSandbox?.closeMacUserVm?.().catch(() => console.error('私有虚拟机退出尚未核实，请保留原安装和原盘。'))
    process.exit(1)
  })

  console.log(`Module Manager starting with managed IPC...`)

}

main().catch(error => {
  console.error('Module Manager startup preparation failed:', error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
