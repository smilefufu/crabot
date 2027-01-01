import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { DurableReadCorruptionEvent } from 'crabot-shared'
import { AgentHandler } from '../../src/agent/agent-handler.js'
import { BgEntityRegistry } from '../../src/engine/bg-entities/registry.js'
import { ManagerSessionStore } from '../../src/manager/session-store.js'
import { ManagerWorkboardStore } from '../../src/manager/workboard-store.js'
import { executionObservation, readObservation } from '../../src/permissions/execution-observation.js'
import { UnifiedAgent } from '../../src/unified-agent.js'
import { LedgerStore, managerKeyToFilename } from '../../src/workers/harness/ledger-store.js'
import { NativeActivityStore } from '../../src/workers/harness/native-activity-store.js'
import { TraceCursorStore } from '../../src/workers/trace/cursor-store.js'
import { makeAgentConfig, useTmpDataDir, type DataDirGuard } from '../inbound/harness.js'

async function collectTsFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(full)))
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      files.push(full)
    }
  }
  return files
}

describe('crabot-agent power-loss durable storage, A/B corruption recovery, D2 containment, and guard', () => {
  const tempRoots: string[] = []
  const dataGuards: DataDirGuard[] = []

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const guard of dataGuards.splice(0)) {
      await guard.restore().catch(() => {})
    }
    for (const root of tempRoots.splice(0)) {
      await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    }
  })

  async function makeTempDir(prefix: string): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
    tempRoots.push(dir)
    return dir
  }

  describe('B-class auto-quarantine and empty fallback', () => {
    it('quarantines zero-filled bg-entities/registry.json, returns empty list, and recovers subsequent writes', async () => {
      const dir = await makeTempDir('crabot-bg-corrupt-')
      const regPath = path.join(dir, 'bg-entities', 'registry.json')
      await fs.mkdir(path.dirname(regPath), { recursive: true })
      await fs.writeFile(regPath, Buffer.alloc(64, 0))

      const warnings: DurableReadCorruptionEvent[] = []
      const registry = new BgEntityRegistry(regPath)
      registry.setStorageWarningHandler((event) => warnings.push(event))

      expect(await registry.list()).toEqual([])
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatchObject({
        filePath: regPath,
        kind: 'corrupt_zero_filled',
        action: 'quarantined',
      })

      const files = await fs.readdir(path.dirname(regPath))
      expect(files.some((f) => f.startsWith('registry.json.corrupt.'))).toBe(true)

      await registry.register({
        entity_id: 'shell-1',
        type: 'shell',
        status: 'running',
        command: 'echo ok',
        log_file: path.join(dir, 'shell-1.log'),
        pid: 12345,
        process_started_at: '2027-01-01T00:00:00.000Z',
        owner: { friend_id: 'friend-1' },
        spawned_by_task_id: 'task-1',
        spawned_at: '2027-01-01T00:00:00.000Z',
        exit_code: null,
        ended_at: null,
        last_activity_at: '2027-01-01T00:00:00.000Z',
      })
      expect((await registry.list()).map((r) => r.entity_id)).toEqual(['shell-1'])
    })

    it('quarantines zero-filled managers/*/running.json checkpoint, returns undefined, and recovers saveCheckpoint', async () => {
      const managersDir = await makeTempDir('crabot-checkpoint-corrupt-')
      const warnings: DurableReadCorruptionEvent[] = []
      const store = new ManagerSessionStore(managersDir, {
        onWarning: (event) => warnings.push(event),
      })

      const key = 'telegram::chat-1' as const
      const runningPath = path.join(managersDir, encodeURIComponent(key).replace(/:/g, '%3A'), 'running.json')
      await fs.mkdir(path.dirname(runningPath), { recursive: true })
      await fs.writeFile(runningPath, Buffer.alloc(48, 0))

      expect(await store.loadCheckpoint(key)).toBeUndefined()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatchObject({ kind: 'corrupt_zero_filled', action: 'quarantined' })

      const entries = await fs.readdir(path.dirname(runningPath))
      expect(entries.some((f) => f.startsWith('running.json.corrupt.'))).toBe(true)

      store.saveCheckpoint({
        episodeId: 'ep-1',
        state: { key, recent: [], foldedCount: 0 },
        envelopes: [],
        wakeIndex: -1,
        pending: [],
        hasEngineMessages: false,
        turns: [],
        responses: [],
        tools: [],
        pendingToolCallIds: [],
        adminChatClaims: [],
        transientMessageIds: [],
        spawnedWorkerIds: [],
        execution: {
          needsSpawnRecheck: false,
          spawnRecheckInjected: false,
          spawnRecheckOutcomeRecorded: false,
          postSendRecheckSequence: 0,
          successfulSendMessageTargets: [],
          continuedWorkers: [],
        },
      })
      const recovered = await store.loadCheckpoint(key)
      expect(recovered?.episodeId).toBe('ep-1')
    })

    it('quarantines zero-filled workers/*/native-activity.json, returns 0 cursor, and recovers subsequent writes', async () => {
      const workersDir = await makeTempDir('crabot-native-activity-corrupt-')
      const workerDir = path.join(workersDir, 'w-1')
      await fs.mkdir(workerDir, { recursive: true })
      const activityPath = path.join(workerDir, 'native-activity.json')
      await fs.writeFile(activityPath, Buffer.alloc(32, 0))

      const warnings: DurableReadCorruptionEvent[] = []
      const store = new NativeActivityStore(workersDir)
      store.setStorageWarningHandler((event) => warnings.push(event))

      expect(await store.cursor('w-1', 'inc-1')).toBe(0)
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatchObject({ kind: 'corrupt_zero_filled', action: 'quarantined' })
      expect((await fs.readdir(workerDir)).some((f) => f.startsWith('native-activity.json.corrupt.'))).toBe(true)

      await store.commitObservation({
        worker_id: 'w-1',
        cursor: { incarnation_id: 'inc-1', impl: 'codex', seq: 1, offset: 42 },
      })
      expect(await store.cursor('w-1', 'inc-1')).toBe(42)
    })

    it('quarantines zero-filled trace-cursors/*.json on load and mints new cursors cleanly', async () => {
      const cursorsDir = await makeTempDir('crabot-trace-cursors-corrupt-')
      const badCursor = path.join(cursorsDir, 'corrupt-token.json')
      await fs.writeFile(badCursor, Buffer.alloc(64, 0))

      const warnings: DurableReadCorruptionEvent[] = []
      const store = new TraceCursorStore(cursorsDir)
      store.setStorageWarningHandler((event) => warnings.push(event))

      const token = await store.mintDurable('w-1', 'fp-1', { harness: 0, native: 10, legacy: 0 })
      expect(token).toBeTruthy()
      expect(warnings).toHaveLength(1)
      expect(warnings[0]).toMatchObject({ kind: 'corrupt_zero_filled', action: 'quarantined' })

      const resolved = await store.resolve(token, 'w-1', 'fp-1')
      expect(resolved.positions.native).toBe(10)
      expect((await fs.readdir(cursorsDir)).some((f) => f.startsWith('corrupt-token.json.corrupt.'))).toBe(true)
    })
  })

  describe('A-class fail-closed with preserved bytes and warnings', () => {
    it('fails closed on zero-filled state.json, workboard.json, worker ledger, and execution observation', async () => {
      const root = await makeTempDir('crabot-aclass-corrupt-')
      const zero = Buffer.alloc(64, 0)
      const key = 'telegram::aclass-1' as const
      const encoded = managerKeyToFilename(key).replace(/\.json$/, '')

      // 1. ManagerSessionStore state.json
      const managersDir = path.join(root, 'managers')
      const statePath = path.join(managersDir, encoded, 'state.json')
      await fs.mkdir(path.dirname(statePath), { recursive: true })
      await fs.writeFile(statePath, zero)
      const sessionWarnings: DurableReadCorruptionEvent[] = []
      const sessionStore = new ManagerSessionStore(managersDir, { onWarning: (e) => sessionWarnings.push(e) })
      await expect(sessionStore.load(key)).rejects.toThrow('[ManagerSessionStore] state.json 损坏')
      expect((await fs.readFile(statePath)).equals(zero)).toBe(true)
      expect(sessionWarnings[0]).toMatchObject({ kind: 'corrupt_zero_filled', action: 'failed_closed' })

      // 2. ManagerWorkboardStore workboard.json
      const workboardPath = path.join(managersDir, encoded, 'workboard.json')
      await fs.writeFile(workboardPath, zero)
      const workboardWarnings: DurableReadCorruptionEvent[] = []
      const workboardStore = new ManagerWorkboardStore(managersDir)
      workboardStore.setStorageWarningHandler((e) => workboardWarnings.push(e))
      await expect(workboardStore.load(key)).rejects.toThrow('[ManagerWorkboardStore] workboard.json 损坏')
      expect((await fs.readFile(workboardPath)).equals(zero)).toBe(true)
      expect(workboardWarnings[0]).toMatchObject({ kind: 'corrupt_zero_filled', action: 'failed_closed' })

      // 3. LedgerStore worker-ledgers/<key>.json
      const ledgersDir = path.join(root, 'worker-ledgers')
      const ledgerPath = path.join(ledgersDir, managerKeyToFilename(key))
      await fs.mkdir(ledgersDir, { recursive: true })
      await fs.writeFile(ledgerPath, zero)
      const ledgerWarnings: DurableReadCorruptionEvent[] = []
      const ledgerStore = new LedgerStore(ledgersDir)
      ledgerStore.setStorageWarningHandler((e) => ledgerWarnings.push(e))
      await expect(ledgerStore.getLedger(key)).rejects.toThrow('[LedgerStore] invalid ledger')
      expect((await fs.readFile(ledgerPath)).equals(zero)).toBe(true)
      expect(ledgerWarnings[0]).toMatchObject({ kind: 'corrupt_zero_filled', action: 'failed_closed' })

      // 4. ExecutionObservation
      const obsPath = path.join(root, 'workers', 'w-1', 'observations', 'inc-1.json')
      await fs.mkdir(path.dirname(obsPath), { recursive: true })
      await fs.writeFile(obsPath, zero)
      const obsWarnings: DurableReadCorruptionEvent[] = []
      const fallback = executionObservation({
        role: 'worker',
        impl: 'builtin',
        source: 'legacy',
        state: 'legacy_unknown',
        worker_id: 'w-1',
        incarnation_id: 'inc-1',
      })
      await expect(readObservation(obsPath, fallback, { onWarning: (e) => obsWarnings.push(e) })).rejects.toThrow('Corrupt execution observation')
      expect((await fs.readFile(obsPath)).equals(zero)).toBe(true)
      expect(obsWarnings[0]).toMatchObject({ kind: 'corrupt_zero_filled', action: 'failed_closed' })
    })
  })

  describe('D2 startup post-reconciliation containment', () => {
    it('opens AgentHandler routing gate even when bgRegistry.list throws', async () => {
      const handler = Object.create(AgentHandler.prototype) as any
      handler.workerEntityExitRoutingReady = false
      handler.queuedWorkerEntityExits = []
      handler.workerEntityExitRetryTimers = new Map()
      handler.workerEntityExitSettlementTimers = new Map()
      handler.workerEntityExitQueues = new Map()
      handler.drainingWorkerEntityExitQueues = new Set()
      handler.bgRegistry = {
        list: vi.fn().mockRejectedValue(new Error('corrupt registry')),
      }
      vi.spyOn(console, 'error').mockImplementation(() => {})

      await expect(handler.releaseRecoveredWorkerEntityExits()).resolves.toBeUndefined()
      expect(handler.workerEntityExitRoutingReady).toBe(true)
    })

    it('prevents unhandledRejection and still starts liveness sweep when post-reconciliation throws', async () => {
      const dataDir = await makeTempDir('crabot-reconcile-containment-')
      const unhandled: unknown[] = []
      const onUnhandled = (err: unknown) => { unhandled.push(err) }
      process.on('unhandledRejection', onUnhandled)
      vi.spyOn(console, 'error').mockImplementation(() => {})
      vi.spyOn(console, 'warn').mockImplementation(() => {})

      try {
        const startLivenessSweep = vi.fn()
        const startObservabilityRetention = vi.fn()
        const agent = Object.create(UnifiedAgent.prototype) as any
        agent.config = { moduleId: 'crabot-agent' }
        agent.runtimeClosing = false
        agent.managerReconciliationSettled = false
        agent.voiceInbox = { pending: () => [] }
        agent.agentHandler = {
          releaseRecoveredWorkerEntityExits: vi.fn().mockRejectedValue(new Error('release failed')),
        }
        agent.recoverTerminalCliSubagentTraces = vi.fn().mockResolvedValue(undefined)
        agent.replayPendingWorkboardNotices = vi.fn().mockResolvedValue(undefined)
        agent.startObservabilityRetention = startObservabilityRetention
        agent.managerStack = {
          builtinDataDir: path.join(dataDir, 'builtin'),
          adapters: new Map(),
          principals: { init: vi.fn().mockResolvedValue(undefined) },
          store: { listManagerKeys: vi.fn().mockResolvedValue([]) },
          dailyReflectionFor: () => ({ recover: vi.fn().mockResolvedValue(undefined) }),
          registry: { resumeInterruptedEpisodes: vi.fn().mockResolvedValue(undefined) },
          startContinuationReconciliation: vi.fn().mockResolvedValue(undefined),
          harness: {
            reconcileNativeActivityOnStartup: vi.fn().mockResolvedValue(undefined),
            reconcileOnStartup: vi.fn().mockResolvedValue({ revived: [], failed: [], unchanged: [] }),
            reconcileInputDeliveriesOnStartup: vi.fn().mockResolvedValue(undefined),
            reconcileQueryReceiptsOnStartup: vi.fn().mockResolvedValue(undefined),
            reconcileControlOperationsOnStartup: vi.fn().mockResolvedValue(undefined),
            reconcileRecoveryNoticesOnStartup: vi.fn().mockResolvedValue(undefined),
            startLivenessSweep,
          },
        }

        agent.startManagerStackReconciliation()
        await vi.waitFor(() => {
          expect(agent.managerReconciliationSettled).toBe(true)
          expect(startLivenessSweep).toHaveBeenCalledOnce()
        })
        await new Promise((resolve) => setTimeout(resolve, 25))
        expect(unhandled).toEqual([])
        expect(startObservabilityRetention).toHaveBeenCalledOnce()
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })
  })

  describe('D5 UnifiedAgent health details storage_warnings & static guard', () => {
    it('omits storage_warnings when clean and reports sanitized relative paths when corruption occurs', async () => {
      const guard = await useTmpDataDir('crabot-agent-health-')
      dataGuards.push(guard)
      const agent = new UnifiedAgent(makeAgentConfig({ configured: false, moduleId: 'crabot-agent', port: 0 }))

      const cleanDetails = await (agent as any).getHealthDetails()
      expect(Object.prototype.hasOwnProperty.call(cleanDetails, 'storage_warnings')).toBe(false)

      const regPath = path.join(guard.root, 'data', 'agent', 'bg-entities', 'registry.json')
      await fs.mkdir(path.dirname(regPath), { recursive: true })
      await fs.writeFile(regPath, Buffer.alloc(48, 0))

      expect(await (agent as any).builtinBgRegistry.list()).toEqual([])
      const warnedDetails = await (agent as any).getHealthDetails()
      expect(warnedDetails.storage_warnings).toHaveLength(1)
      expect(warnedDetails.storage_warnings[0]).toMatchObject({
        module_id: 'crabot-agent',
        path: 'agent/bg-entities/registry.json',
        kind: 'corrupt_zero_filled',
        action: 'quarantined',
      })
      expect(warnedDetails.storage_warnings[0].quarantine_path).toMatch(/^agent\/bg-entities\/registry\.json\.corrupt\./)
      expect(path.isAbsolute(warnedDetails.storage_warnings[0].path)).toBe(false)
    })

    it('guards against bare writeFile + rename without durable sync in crabot-agent/src', async () => {
      const agentSrcDir = path.resolve(__dirname, '../../src')
      const srcFiles = await collectTsFiles(agentSrcDir)
      const violations: string[] = []
      const bareWriteRenamePattern = /(?:fs|fsp)\.writeFile(?:Sync)?\([^)]*\)[\s\S]{0,260}(?:fs|fsp)\.rename(?:Sync)?\(/g
      for (const file of srcFiles) {
        const content = await fs.readFile(file, 'utf8')
        const matches = content.match(bareWriteRenamePattern) ?? []
        const hasViolation = matches.some(
          (snippet) => !snippet.includes('fsyncSync')
            && !snippet.includes('.sync(')
            && !snippet.includes('writeFileDurable')
            && !snippet.includes('writeJsonDurable')
            && !snippet.includes('durableRename')
            && !snippet.includes('renameWithRetry')
            && !snippet.includes('writeFileDurableSync')
            && !snippet.includes('writeJsonDurableSync'),
        )
        if (hasViolation) violations.push(path.relative(agentSrcDir, file))
      }
      expect(violations).toEqual([])
    })
  })
})
