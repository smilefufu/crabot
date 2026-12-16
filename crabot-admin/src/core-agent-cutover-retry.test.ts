import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import AdminModule from './index.js'

function createSubject(options: { completionError?: unknown; existingMarker?: boolean } = {}): any {
  const subject = Object.create(AdminModule.prototype) as any
  subject.managementOnly = true
  subject.cutoverActivated = false
  subject.configInvalidationPublicationEnabled = false
  subject.cutoverAttempt = null
  subject.cutoverRecoveryReason = null
  subject.cutoverBearer = 'cutover-secret'
  subject.config = { moduleId: 'admin-web' }
  subject.adminConfig = { data_dir: '/nonexistent-p6d-test' }
  // P6-D：cutover inventory 改直读原始文件；测试用 spy 替换为固定空源（语义同旧 mock）。
  subject.readLegacyAgentInventorySources = vi.fn().mockResolvedValue([])
  subject.legacyArchiveStore = { deletedArchiveIds: vi.fn().mockResolvedValue(new Set()) }
  subject.readLegacyAgentPackageEntries = vi.fn().mockResolvedValue([])
  subject.readLegacyFrontWorkerConfigSources = vi.fn().mockResolvedValue([])
  subject.cutoverStore = {
    archive: vi.fn().mockResolvedValue({ fingerprint: 'archive', record_count: 0 }),
    loadMarker: vi.fn().mockResolvedValue(options.existingMarker === false ? null : {
      schema_version: 1,
      completed: true,
      archive_fingerprint: 'archive',
      archive_record_count: 0,
    }),
    saveMarker: vi.fn(),
  }
  const completion = options.completionError === undefined
    ? vi.fn().mockResolvedValue({ record: { admin_archive_fingerprint: 'archive', admin_archived_record_count: 0 } })
    : vi.fn().mockRejectedValue(options.completionError)
  subject.rpcClient = {
    callModuleManagerSensitive: completion,
    callModuleManager: vi.fn().mockResolvedValue({ record: { admin_archive_fingerprint: 'archive', admin_archived_record_count: 0 } }),
  }
  subject.waitForCoreAgentReady = vi.fn().mockResolvedValue(undefined)
  subject.configMutationCoordinator = { drainPendingInvalidation: vi.fn() }
  subject.channelManager = { reRegisterInstances: vi.fn(), registerBuiltinInstanceDefinitions: vi.fn(async () => []) }
  subject.ensureBuiltinSchedules = vi.fn()
  subject.scheduleEngine = { startAll: vi.fn(), stop: vi.fn() }
  subject.systemChannelBindings = new Map()
  subject.scheduleAdmissions = new Map()
  subject.startAgentDependentMaintenance = vi.fn()
  subject.schedules = new Map()
  subject.publishCurrentAgentConfigInvalidation = vi.fn()
  // P6-B：cutover 路径现挂 worker bootstrap（本测试不验收它；独立覆盖在 bootstrap 测试）。
  subject.runWorkerImplementationBootstrap = vi.fn().mockResolvedValue(undefined)
  subject.webServer = null
  subject.friends = new Map()
  subject.pendingMessages = new Map()
  subject.modelProviderManager = { listProviders: () => [] }
  return subject
}

describe('core Agent cutover marker handshake', () => {
  it('handshakes with the committed marker fingerprint after post-cutover inventory growth', async () => {
    const subject = createSubject()
    // marker 已提交 fingerprint 'committed'；本次 inventory 合并后 archive fingerprint 变成 'grown'
    //（cutover 后新出现的 legacy 条目）。握手必须用已提交值，而不是重新严格相等判断。
    subject.cutoverStore.loadMarker = vi.fn().mockResolvedValue({
      schema_version: 1, completed: true, archive_fingerprint: 'committed', archive_record_count: 2,
    })
    subject.cutoverStore.archive = vi.fn().mockResolvedValue({ fingerprint: 'grown', record_count: 3 })
    await expect(subject.completeCoreAgentCutover()).resolves.toBeUndefined()
    expect(subject.rpcClient.callModuleManagerSensitive).toHaveBeenCalledWith(
      'complete_core_agent_cutover',
      expect.objectContaining({ admin_archive_fingerprint: 'committed', admin_archived_record_count: 2 }),
      'admin-web',
      expect.objectContaining({ authorizationBearer: 'cutover-secret' }),
    )
    expect(subject.cutoverActivated).toBe(true)
  })
})

describe('legacy Agent package inventory scope', () => {
  async function makeDataDir(): Promise<{ dir: string; subject: any }> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-installed-modules-'))
    const subject = Object.create(AdminModule.prototype) as any
    subject.adminConfig = { data_dir: dir }
    return { dir, subject }
  }

  it('only archives agent-type packages, skipping determinable non-agent modules', async () => {
    const { dir, subject } = await makeDataDir()
    try {
      const modulesDir = path.join(dir, 'installed-modules')
      const write = async (name: string, manifest?: string) => {
        await fs.mkdir(path.join(modulesDir, name), { recursive: true })
        if (manifest !== undefined) await fs.writeFile(path.join(modulesDir, name, 'crabot-module.yaml'), manifest)
      }
      await write('legacy-agent-pkg', 'module_id: legacy-agent-pkg\nmodule_type: agent\n')
      await write('channel-pkg', 'module_id: channel-pkg\nmodule_type: channel\n')
      await write('memory-pkg', 'module_id: memory-pkg\nmodule_type: memory\n')
      await write('unmanifested-pkg')
      await write('crabot-agent', 'module_id: crabot-agent\nmodule_type: agent\n')
      const entries = await subject.readLegacyAgentPackageEntries()
      expect(entries.map((entry: { source_id: string }) => entry.source_id)).toEqual(['legacy-agent-pkg', 'unmanifested-pkg'])
    } finally { await fs.rm(dir, { recursive: true, force: true }) }
  })
})

describe('core Agent cutover activation retry', () => {
  it('retains workspace startup suspension after topology handshake and does not activate business when the fence later disappears', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-cold-admin-startup-')))
    const subject = createSubject()
    subject.adminConfig = { data_dir: path.join(root, 'admin') }
    await fs.mkdir(path.join(root, 'workspace-control'))
    const fence = path.join(root, 'workspace-control/relocation-finalizing.json')
    await fs.writeFile(fence, 'maintenance exists; not execution authority')
    try {
      await expect(subject.completeCoreAgentCutover()).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
      expect(subject.rpcClient.callModuleManagerSensitive).toHaveBeenCalledTimes(1)
      expect(subject.channelManager.registerBuiltinInstanceDefinitions).toHaveBeenCalledOnce()
      expect(subject.waitForCoreAgentReady).not.toHaveBeenCalled()
      expect(subject.channelManager.reRegisterInstances).not.toHaveBeenCalled()
      expect(subject.scheduleEngine.startAll).not.toHaveBeenCalled()
      expect(subject.configMutationCoordinator.drainPendingInvalidation).not.toHaveBeenCalled()
      expect(subject.cutoverActivated).toBe(false)
      await expect(subject.getHealthStatus()).resolves.toBe('degraded')
      await expect(subject.getHealthDetails()).resolves.toMatchObject({ recovery_reason: 'workspace maintenance is waiting for authenticated recovery' })
      await fs.unlink(fence)
      await expect(subject.completeCoreAgentCutover()).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
      expect(subject.cutoverActivated).toBe(false)
      expect(subject.scheduleEngine.startAll).not.toHaveBeenCalled()
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })

  it('activates the suspended current startup once without replaying topology or channel auto_start', async () => {
    const subject = createSubject(), verify = vi.fn(async () => {})
    subject.workspaceStartupSuspended = true
    const first = subject.resumeWorkspaceStartup(verify), second = subject.resumeWorkspaceStartup(verify)
    expect(second).toBe(first)
    await first
    expect(subject.cutoverActivated).toBe(true)
    expect(subject.workspaceStartupSuspended).toBe(false)
    expect(subject.rpcClient.callModuleManagerSensitive).not.toHaveBeenCalled()
    expect(subject.channelManager.reRegisterInstances).not.toHaveBeenCalled()
    expect(subject.waitForCoreAgentReady).toHaveBeenCalledOnce()
    expect(subject.scheduleEngine.startAll).toHaveBeenCalledOnce()
    expect(subject.startAgentDependentMaintenance).toHaveBeenCalledOnce()
    expect(verify.mock.calls.length).toBeGreaterThan(2)
  })

  for (const result of ['success', 'failure']) it('a late ordinary topology retry cannot undo an owned workspace activation: ' + result, async () => {
    const subject = createSubject()
    subject.workspaceStartupSuspended = true
    let release!: () => void, entered!: () => void
    const waiting = new Promise<void>(resolve => { entered = resolve })
    subject.rpcClient.callModuleManagerSensitive.mockImplementation(() => new Promise((resolve, reject) => {
      release = () => result === 'success' ? resolve({ record: {} }) : reject(new Error('late ordinary topology failure'))
      entered()
    }))
    subject.rpcClient.callModuleManager.mockRejectedValue(new Error('late observation unavailable'))
    const ordinary = subject.completeCoreAgentCutover().then(() => undefined, () => undefined)
    await waiting
    await subject.resumeWorkspaceStartup(async () => {})
    expect(subject.cutoverActivated).toBe(true)
    release(); await ordinary
    expect(subject.channelManager.reRegisterInstances).not.toHaveBeenCalled()
    expect(subject.waitForCoreAgentReady).toHaveBeenCalledTimes(1)
    expect(subject.scheduleEngine.startAll).toHaveBeenCalledTimes(1)
    expect(subject.configInvalidationPublicationEnabled).toBe(true)
    expect(subject.cutoverRecoveryReason).toBe(null)
  })

  it('a late ordinary success observes the pending owned activation without starting a second readiness sequence', async () => {
    const subject = createSubject()
    subject.workspaceStartupSuspended = true
    let topology!: () => void, ready!: () => void, enteredTopology!: () => void, enteredReady!: () => void
    const topologyWaiting = new Promise<void>(resolve => { enteredTopology = resolve })
    const readinessWaiting = new Promise<void>(resolve => { enteredReady = resolve })
    subject.rpcClient.callModuleManagerSensitive.mockImplementation(() => new Promise(resolve => {
      topology = () => resolve({ record: {} }); enteredTopology()
    }))
    subject.waitForCoreAgentReady.mockImplementation(() => new Promise<void>(resolve => { ready = resolve; enteredReady() }))
    let ordinaryDone = false
    const ordinary = subject.completeCoreAgentCutover().then(() => { ordinaryDone = true })
    await topologyWaiting
    const recovery = subject.resumeWorkspaceStartup(async () => {})
    await readinessWaiting; topology()
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(ordinaryDone).toBe(false)
    expect(subject.waitForCoreAgentReady).toHaveBeenCalledTimes(1)
    expect(subject.channelManager.reRegisterInstances).not.toHaveBeenCalled()
    expect(subject.scheduleEngine.startAll).not.toHaveBeenCalled()
    ready(); await Promise.all([ordinary, recovery])
    expect(subject.cutoverActivated).toBe(true)
    expect(subject.scheduleEngine.startAll).toHaveBeenCalledTimes(1)
    expect(subject.channelManager.reRegisterInstances).not.toHaveBeenCalled()
  })

  it('keeps failed startup activation suspended and never retries an unknown stage', async () => {
    const subject = createSubject()
    subject.workspaceStartupSuspended = true
    const verify = vi.fn(async () => { if (subject.waitForCoreAgentReady.mock.calls.length) throw new Error('Current recovery role revoked') })
    await expect(subject.resumeWorkspaceStartup(verify)).rejects.toThrow('Current recovery role revoked')
    await expect(subject.resumeWorkspaceStartup(verify)).rejects.toThrow('Current recovery role revoked')
    expect(subject.waitForCoreAgentReady).toHaveBeenCalledOnce()
    expect(subject.workspaceStartupSuspended).toBe(true)
    expect(subject.cutoverActivated).toBe(false)
    expect(subject.configInvalidationPublicationEnabled).toBe(false)
    expect(subject.channelManager.reRegisterInstances).not.toHaveBeenCalled()
    expect(subject.scheduleEngine.startAll).not.toHaveBeenCalled()
  })

  it('repeats the MM handshake and retries readiness in the same process after a durable marker', async () => {
    const subject = createSubject()
    subject.waitForCoreAgentReady
      .mockRejectedValueOnce(Object.assign(new Error('legacy stop failed'), { code: 'MODULE_MANAGER_CUTOVER_STOP_FAILED' }))
      .mockResolvedValueOnce(undefined)

    await expect(subject.completeCoreAgentCutover()).rejects.toThrow('legacy stop failed')
    expect(subject.cutoverActivated).toBe(false)
    expect(subject.configInvalidationPublicationEnabled).toBe(false)
    expect(subject.cutoverRecoveryReason).toBe('legacy Agent process tree could not be stopped; retry after recovery')
    // 恢复期只报 degraded、绝不报 unhealthy：unhealthy 会让 MM 强杀并限流 auto_restart，
    // 快失败模式下 admin-web 几分钟内永久下线。恢复原因留在 details.recovery_reason。
    await expect(subject.getHealthStatus()).resolves.toBe('degraded')
    await expect(subject.getHealthDetails()).resolves.toMatchObject({
      cutover_ready: false,
      recovery_reason: 'legacy Agent process tree could not be stopped; retry after recovery',
    })

    await expect(subject.completeCoreAgentCutover()).resolves.toBeUndefined()
    expect(subject.cutoverActivated).toBe(true)
    expect(subject.configInvalidationPublicationEnabled).toBe(true)
    expect(subject.cutoverRecoveryReason).toBeNull()
    await expect(subject.getHealthStatus()).resolves.toBe('healthy')
    expect(subject.waitForCoreAgentReady).toHaveBeenCalledTimes(2)
    expect(subject.rpcClient.callModuleManagerSensitive).toHaveBeenCalledTimes(2)
    expect(subject.publishCurrentAgentConfigInvalidation).toHaveBeenCalledTimes(1)
    expect(subject.startAgentDependentMaintenance).toHaveBeenCalledTimes(1)
    expect(subject.scheduleEngine.startAll).toHaveBeenCalledTimes(1)
    expect(subject.cutoverStore.saveMarker).not.toHaveBeenCalled()
    expect(subject.channelManager.reRegisterInstances).toHaveBeenCalledTimes(1)
  })

  it('reconciles an ambiguous lost completion response against the MM durable record', async () => {
    const subject = createSubject({ completionError: new Error('socket reset'), existingMarker: false })

    await expect(subject.completeCoreAgentCutover()).resolves.toBeUndefined()

    expect(subject.rpcClient.callModuleManager).toHaveBeenCalledWith(
      'get_core_agent_cutover_record', {}, 'admin-web',
    )
    expect(subject.cutoverStore.saveMarker).toHaveBeenCalledWith(expect.objectContaining({
      archive_fingerprint: 'archive',
      archive_record_count: 0,
    }))
    expect(subject.cutoverActivated).toBe(true)
  })
})

describe('P6-D R2: tombstone 防止 inventory 复活已删 archive', () => {
  it('deletedArchiveIds 中的来源不进入 archive() 调用', async () => {
    const subject = createSubject()
    subject.readLegacyAgentInventorySources = vi.fn().mockResolvedValue([
      { source_kind: 'agent_instance', source_id: 'front-agent', raw: { id: 'front-agent' } },
      { source_kind: 'agent_instance', source_id: 'worker-general', raw: { id: 'worker-general' } },
    ])
    subject.legacyArchiveStore = { deletedArchiveIds: vi.fn().mockResolvedValue(new Set(['agent_instance:front-agent'])) }
    await subject.completeCoreAgentCutover()
    const archived = subject.cutoverStore.archive.mock.calls[0][0] as Array<{ source_kind: string; source_id: string }>
    expect(archived.map((s) => `${s.source_kind}:${s.source_id}`)).toEqual(['agent_instance:worker-general'])
  })
})
