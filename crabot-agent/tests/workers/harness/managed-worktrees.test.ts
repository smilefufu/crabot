import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'

import { createBashTool, type BashBgContext } from '../../../src/engine/tools/bash-tool.js'
import { AgentHandler } from '../../../src/agent/agent-handler.js'
import { BgEntityRegistry } from '../../../src/engine/bg-entities/registry.js'
import type { ToolCallContext } from '../../../src/engine/types.js'
import { LedgerStore } from '../../../src/workers/harness/ledger-store.js'
import type { LedgerWorker, ManagerKey } from '../../../src/workers/harness/ledger-types.js'
import { WorkspaceManager } from '../../../src/workers/harness/workspace-manager.js'
import { WorkerHarness } from '../../../src/workers/harness/harness.js'
import {
  isGitWorktreeAddCommand,
  capturePreCommandWorktrees,
  reconcilePostCommandWorktrees,
  sweepStaleManagedWorktrees,
  markDirtyWorktreesNotified,
  formatStaleDirtyWorktreesInquiry,
} from '../../../src/workers/harness/managed-worktrees.js'
import { BUILTIN_WORKER_PERMISSIONS } from '../../../src/workers/builtin/runtime.js'
import type { WorkerAdapter, WorkerImplId, IncarnationHandle, IncarnationRef, Workspace, CapabilityBundle, SpawnSpec } from '../../../src/workers/types.js'
import type { ManagerWorkboard } from '../../../src/manager/workboard-store.js'

const MANAGER_KEY: ManagerKey = 'admin-web::admin-chat'

function runGit(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

function makeWorkerRecord(params: {
  workerId: string
  workspace: string
  status?: LedgerWorker['task']['status']
  updatedAt?: string
  haltedAt?: string
  closedAt?: string
}): LedgerWorker {
  const created = params.updatedAt ?? '2026-12-10T00:00:00.000Z'
  const status = params.status ?? 'running'
  return {
    worker_id: params.workerId,
    manager_key: MANAGER_KEY,
    task: {
      id: params.workerId,
      title: `Worker ${params.workerId}`,
      status,
      created_at: created,
      ...(status === 'halted'
        ? { halt: { halted_at: params.haltedAt ?? created, halt_reason: 'turn_end' as const } }
        : {}),
      ...(status === 'closed'
        ? { closed: { at: params.closedAt ?? created, by: 'manager_stop' as const } }
        : {}),
    },
    origin: { trigger_type: 'message' },
    report_to: { channel_id: 'admin-web', session_id: 'admin-chat' },
    incarnations: [
      {
        incarnation_id: `inc-${params.workerId}`,
        seq: 1,
        impl: 'builtin',
        state: status === 'closed' ? 'exited' : status === 'halted' ? 'idle' : 'running',
        workspace: params.workspace,
        session_ref: `sess-${params.workerId}`,
        started_at: created,
        ...(status === 'closed' ? { ended_at: params.closedAt ?? created, ended_reason: 'killed' as const } : {}),
      },
    ],
    updated_at: params.updatedAt ?? created,
  }
}

class MinimalFakeBuiltinAdapter implements WorkerAdapter {
  readonly implId: WorkerImplId = 'builtin'
  private seqCounter = 0
  private readonly exited = new Set<string>()

  constructor(private readonly onState: WorkerHarness['handleStateChange']) {}

  capabilities() {
    return { supportsFork: false, supportsTerminalRead: false, supportsInterrupt: true }
  }
  async provision(ws: Workspace, caps: CapabilityBundle) {
    return { workspace: ws.root, caps }
  }
  async spawn(spec: SpawnSpec): Promise<IncarnationHandle> {
    this.seqCounter += 1
    return {
      worker_id: spec.worker_id,
      incarnation_id: spec.incarnation_id,
      seq: this.seqCounter,
      impl: 'builtin',
      session_ref: `builtin-${spec.worker_id}-${this.seqCounter}`,
    }
  }
  async sendInput(): Promise<void> {}
  async interrupt(): Promise<void> {}
  async kill(handle: IncarnationHandle): Promise<void> {
    this.exited.add(`${handle.worker_id}#${handle.seq}`)
    await this.onState(handle, 'exited', { exited_reason: 'killed' })
  }
  async fork(prev: IncarnationRef): Promise<IncarnationHandle> {
    return { worker_id: prev.worker_id, seq: prev.seq + 1, impl: 'builtin', session_ref: 'fork' }
  }
  async state(handle: IncarnationHandle): Promise<'running' | 'idle' | 'exited'> {
    return this.exited.has(`${handle.worker_id}#${handle.seq}`) ? 'exited' : 'idle'
  }
}

describe('managed-worktrees', () => {
  let rootDir: string
  let repoDir: string
  let commonDir: string
  let dataDir: string
  let ledger: LedgerStore

  beforeEach(async () => {
    rootDir = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'managed-wt-test-')))
    dataDir = path.join(rootDir, 'data')
    repoDir = path.join(rootDir, 'repo')
    await fs.mkdir(repoDir, { recursive: true })
    runGit(repoDir, 'init', '-b', 'main')
    runGit(repoDir, 'config', 'user.name', 'Test User')
    runGit(repoDir, 'config', 'user.email', 'test@example.com')
    await fs.writeFile(path.join(repoDir, '.gitignore'), 'node_modules/\ndist/\n', 'utf8')
    await fs.writeFile(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8')
    runGit(repoDir, 'add', '.gitignore', 'README.md')
    runGit(repoDir, 'commit', '-m', 'init')
    commonDir = await fs.realpath(runGit(repoDir, 'rev-parse', '--path-format=absolute', '--git-common-dir'))

    ledger = new LedgerStore(path.join(dataDir, 'ledgers'))
    await ledger.init()
  })

  afterEach(async () => {
    await fs.rm(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function makeBashObserver(workerId: string): BashBgContext['onWorktreeCommand'] {
    return async (command, cwd) => {
      if (!isGitWorktreeAddCommand(command)) return undefined
      const found = await ledger.findWorker(workerId)
      if (!found) return undefined
      const snapshot = await capturePreCommandWorktrees(command, cwd)
      if (!snapshot) return undefined
      return async () => {
        await reconcilePostCommandWorktrees(snapshot, { workerId, managerKey: found.managerKey }, ledger)
      }
    }
  }

  it('attributes foreground and -C Bash git worktree add commands while excluding concurrent human worktrees', async () => {
    await ledger.upsertWorker(MANAGER_KEY, 'w-fg', () => makeWorkerRecord({ workerId: 'w-fg', workspace: repoDir }))
    const bgRegistry = new BgEntityRegistry(path.join(dataDir, 'bg-entities'))
    const humanWt = path.join(repoDir, '.worktree', 'human-wt')

    // Pre-existing or concurrently added human worktree outside Bash hook
    runGit(repoDir, 'worktree', 'add', '-b', 'feat/human', humanWt)

    const bash = createBashTool(
      () => rootDir,
      undefined,
      {
        registry: bgRegistry,
        owner: { friend_id: '__system_w-fg', worker_id: 'w-fg' },
        taskId: 'w-fg',
        onWorktreeCommand: makeBashObserver('w-fg'),
      },
      2_000,
    )

    const wtA = path.join(repoDir, '.worktree', 'feat-a')
    const result = await bash.call(
      { command: `git -C "${repoDir}" worktree add -b feat/a "${wtA}"` },
      {} as ToolCallContext,
    )
    expect(result.isError).toBe(false)
    expect(result.output).toContain('exit_code: 0')

    const updated = (await ledger.findWorker('w-fg'))!.worker
    expect(updated.managed_worktrees?.map((r) => r.path)).toEqual([await fs.realpath(wtA)])
    expect(updated.managed_worktrees?.every((r) => r.common_dir === commonDir)).toBe(true)

    // Verify dual-written owner marker in commonDir/worktrees/<entry>/crabot-owner.json
    const dotGit = await fs.readFile(path.join(wtA, '.git'), 'utf8')
    const gitDir = dotGit.match(/^gitdir:\s*(.+)$/m)![1]!.trim()
    const marker = JSON.parse(await fs.readFile(path.join(gitDir, 'crabot-owner.json'), 'utf8'))
    expect(marker).toMatchObject({
      version: 1,
      worker_id: 'w-fg',
      manager_key: MANAGER_KEY,
      worktree_path: await fs.realpath(wtA),
    })

    // Human worktree must NOT have crabot-owner.json or appear in ledger
    const humanDotGit = await fs.readFile(path.join(humanWt, '.git'), 'utf8')
    const humanGitDir = humanDotGit.match(/^gitdir:\s*(.+)$/m)![1]!.trim()
    await expect(fs.stat(path.join(humanGitDir, 'crabot-owner.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('attributes worktrees when Bash promotes a long command past the foreground grace period', async () => {
    await ledger.upsertWorker(MANAGER_KEY, 'w-bg', () => makeWorkerRecord({ workerId: 'w-bg', workspace: repoDir }))
    const bgRegistry = new BgEntityRegistry(path.join(dataDir, 'bg-entities'))

    const bash = createBashTool(
      () => repoDir,
      undefined,
      {
        registry: bgRegistry,
        owner: { friend_id: '__system_w-bg', worker_id: 'w-bg' },
        taskId: 'w-bg',
        onWorktreeCommand: makeBashObserver('w-bg'),
      },
      50, // promote quickly into background
    )

    const wtBg = path.join(repoDir, '.worktree', 'feat-bg')
    const result = await bash.call(
      { command: `sleep 0.2 && git worktree add -b feat/bg "${wtBg}"` },
      {} as ToolCallContext,
    )
    expect(result.isError).toBe(false)
    expect(result.output).toContain('命令已转后台')

    await vi.waitFor(async () => {
      const worker = (await ledger.findWorker('w-bg'))?.worker
      expect(worker?.managed_worktrees?.map((r) => r.path)).toEqual([await fs.realpath(wtBg)])
    }, { timeout: 5_000 })
  })

  it('never touches a directory recreated by a human at the exact same .worktree path', async () => {
    const oldTime = '2026-12-01T00:00:00.000Z'
    await ledger.upsertWorker(MANAGER_KEY, 'w-recreated', () =>
      makeWorkerRecord({ workerId: 'w-recreated', workspace: repoDir, status: 'halted', haltedAt: oldTime, updatedAt: oldTime }),
    )
    const wtPath = path.join(repoDir, '.worktree', 'reused-name')
    const snapshot = await capturePreCommandWorktrees(`git worktree add -b feat/old "${wtPath}"`, repoDir)
    runGit(repoDir, 'worktree', 'add', '-b', 'feat/old', wtPath)
    await reconcilePostCommandWorktrees(snapshot!, { workerId: 'w-recreated', managerKey: MANAGER_KEY }, ledger)

    // Human manually removes Crabot's worktree, prunes, and recreates the exact same path
    runGit(repoDir, 'worktree', 'remove', wtPath)
    runGit(repoDir, 'worktree', 'add', '-b', 'feat/human-new', wtPath)
    await fs.writeFile(path.join(wtPath, 'human-notes.txt'), 'keep me\n', 'utf8')

    const sweep = await sweepStaleManagedWorktrees(ledger, new Date('2026-12-10T00:00:00.000Z'))
    expect(sweep.cleanedPaths).toEqual([])
    expect(sweep.dirtyToNotify).toEqual([])
    expect(await fs.readFile(path.join(wtPath, 'human-notes.txt'), 'utf8')).toBe('keep me\n')
  })

  it('automatically removes clean worktrees (even with gitignored node_modules) on stop and continuation eviction while preserving branch commits', async () => {
    let nowValue = '2026-12-18T00:00:00.000Z'
    const workspacesRoot = path.join(dataDir, 'workspaces')
    const workersDir = path.join(dataDir, 'workers')
    const profileDir = path.join(dataDir, 'profile')
    await fs.mkdir(workspacesRoot, { recursive: true })
    await fs.mkdir(profileDir, { recursive: true })

    const adapters = new Map<WorkerImplId, WorkerAdapter>()
    const harness = new WorkerHarness({
      adapters,
      defaultImpl: 'builtin',
      ledger,
      workspaces: new WorkspaceManager(workspacesRoot, profileDir),
      workersDir,
      now: () => nowValue,
      listWorkerBackground: async () => [],
      onOperationNotification: async () => 'delivered',
    })
    const adapter = new MinimalFakeBuiltinAdapter(harness.handleStateChange)
    adapters.set('builtin', adapter)

    const spawned = await harness.spawnWorker({
      managerKey: MANAGER_KEY,
      title: 'Feature Stop Cleanup',
      prompt: 'implement feature',
      origin: { trigger_type: 'message' },
      report_to: { channel_id: 'admin-web', session_id: 'admin-chat' },
      workspace: repoDir,
      principal_permissions: { ...BUILTIN_WORKER_PERMISSIONS, storage: { workspace_path: repoDir, access: 'readwrite' } },
    })

    const wtClean = path.join(repoDir, '.worktree', 'feat-clean')
    const snapshot = await capturePreCommandWorktrees(`git worktree add -b feat/clean "${wtClean}"`, repoDir)
    runGit(repoDir, 'worktree', 'add', '-b', 'feat/clean', wtClean)
    await fs.writeFile(path.join(wtClean, 'feature.ts'), 'export const ok = true\n', 'utf8')
    runGit(wtClean, 'add', 'feature.ts')
    runGit(wtClean, 'commit', '-m', 'feat: add feature.ts')
    const expectedCommit = runGit(wtClean, 'rev-parse', 'HEAD')
    // Simulate ignored heavy deps inside worktree
    await fs.mkdir(path.join(wtClean, 'node_modules', 'pkg'), { recursive: true })
    await fs.writeFile(path.join(wtClean, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n', 'utf8')
    await reconcilePostCommandWorktrees(snapshot!, { workerId: spawned.worker_id, managerKey: MANAGER_KEY }, ledger)

    await harness.requestWorkerStop(spawned.worker_id)

    await expect(fs.stat(wtClean)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(runGit(repoDir, 'rev-parse', 'refs/heads/feat/clean')).toBe(expectedCommit)
    expect(runGit(repoDir, 'worktree', 'list', '--porcelain')).not.toContain('feat-clean')
    const stoppedWorker = (await ledger.findWorker(spawned.worker_id))!.worker
    expect(stoppedWorker.managed_worktrees?.[0]?.cleaned_at).toBeTruthy()

    // Now test 4th-candidate eviction via retireWorkerForContinuation
    const board: ManagerWorkboard = {
      manager_key: MANAGER_KEY,
      objectives: [{
        objective_id: 'obj-1',
        title: 'Work',
        completion_criteria: ['done'],
        updated_at: nowValue,
        work_items: [{ work_item_id: 'item-1', title: 'Repo', status: 'in_progress', project_root: repoDir, next_action: 'work', updated_at: nowValue }],
      }],
      archive: [],
    }
    const mkIdle = async (idx: number, ts: string) => {
      nowValue = ts
      const res = await harness.spawnWorker({
        managerKey: MANAGER_KEY,
        title: `Candidate ${idx}`,
        prompt: `task ${idx}`,
        origin: { trigger_type: 'message' },
        report_to: { channel_id: 'admin-web', session_id: 'admin-chat' },
        workspace: repoDir,
        principal_permissions: { ...BUILTIN_WORKER_PERMISSIONS, storage: { workspace_path: repoDir, access: 'readwrite' } },
      })
      const inc = res.incarnations[0]!
      await harness.handleStateChange(
        {
          worker_id: res.worker_id,
          incarnation_id: inc.incarnation_id!,
          seq: 1,
          impl: 'builtin',
          session_ref: 'session_ref' in inc ? inc.session_ref : `sess-${res.worker_id}`,
        },
        'idle',
      )
      await vi.waitFor(async () => {
        expect((await ledger.findWorker(res.worker_id))?.worker.task.status).toBe('halted')
      })
      return res.worker_id
    }
    const c1 = await mkIdle(1, '2026-12-18T00:01:00.000Z')
    await mkIdle(2, '2026-12-18T00:02:00.000Z')
    await mkIdle(3, '2026-12-18T00:03:00.000Z')
    await mkIdle(4, '2026-12-18T00:04:00.000Z')

    const wtEvicted = path.join(repoDir, '.worktree', 'feat-evict')
    const snapEvict = await capturePreCommandWorktrees(`git worktree add -b feat/evict "${wtEvicted}"`, repoDir)
    runGit(repoDir, 'worktree', 'add', '-b', 'feat/evict', wtEvicted)
    await reconcilePostCommandWorktrees(snapEvict!, { workerId: c1, managerKey: MANAGER_KEY }, ledger)

    await harness.retireWorkerForContinuation(c1, board)
    await expect(fs.stat(wtEvicted)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await ledger.findWorker(c1))!.worker.managed_worktrees?.[0]?.cleaned_at).toBeTruthy()
  })

  it('protects worktrees still used by an active or recent worker', async () => {
    const oldTime = '2026-12-01T00:00:00.000Z'
    const recentTime = '2026-12-18T00:00:00.000Z'
    const wtShared = path.join(repoDir, '.worktree', 'shared-wt')

    await ledger.upsertWorker(MANAGER_KEY, 'w-old', () =>
      makeWorkerRecord({ workerId: 'w-old', workspace: repoDir, status: 'closed', closedAt: oldTime, updatedAt: oldTime }),
    )
    const snap = await capturePreCommandWorktrees(`git worktree add -b feat/shared "${wtShared}"`, repoDir)
    runGit(repoDir, 'worktree', 'add', '-b', 'feat/shared', wtShared)
    await reconcilePostCommandWorktrees(snap!, { workerId: 'w-old', managerKey: MANAGER_KEY }, ledger)

    // Another active running worker's workspace points into wtShared
    const wtSharedReal = await fs.realpath(wtShared)
    await ledger.upsertWorker(MANAGER_KEY, 'w-active', () =>
      makeWorkerRecord({ workerId: 'w-active', workspace: wtSharedReal, status: 'running', updatedAt: recentTime }),
    )

    const sweep = await sweepStaleManagedWorktrees(ledger, new Date('2026-12-18T08:00:00.000Z'))
    expect(sweep.cleanedPaths).toEqual([])
    expect(sweep.dirtyToNotify).toEqual([])
    expect((await fs.stat(wtShared)).isDirectory()).toBe(true)
  })

  it('keeps >48h dirty and unreferenced detached-HEAD worktrees, cleans >48h clean ones, and deduplicates notifications by dirty fingerprint', async () => {
    const oldTime = '2026-12-15T00:00:00.000Z'
    const sweepNow = new Date('2026-12-18T08:00:00.000Z') // +80h idle

    await ledger.upsertWorker(MANAGER_KEY, 'w-dirty', () =>
      makeWorkerRecord({ workerId: 'w-dirty', workspace: repoDir, status: 'halted', haltedAt: oldTime, updatedAt: oldTime }),
    )
    await ledger.upsertWorker(MANAGER_KEY, 'w-clean-old', () =>
      makeWorkerRecord({ workerId: 'w-clean-old', workspace: repoDir, status: 'halted', haltedAt: oldTime, updatedAt: oldTime }),
    )
    await ledger.upsertWorker(MANAGER_KEY, 'w-detached', () =>
      makeWorkerRecord({ workerId: 'w-detached', workspace: repoDir, status: 'halted', haltedAt: oldTime, updatedAt: oldTime }),
    )

    const wtDirty = path.join(repoDir, '.worktree', 'feat-dirty')
    const wtCleanOld = path.join(repoDir, '.worktree', 'feat-clean-old')
    const wtDetached = path.join(repoDir, '.worktree', 'feat-detached')

    const s1 = await capturePreCommandWorktrees(`git worktree add -b feat/dirty "${wtDirty}"`, repoDir)
    runGit(repoDir, 'worktree', 'add', '-b', 'feat/dirty', wtDirty)
    await fs.writeFile(path.join(wtDirty, 'wip.txt'), 'uncommitted work\n', 'utf8')
    await reconcilePostCommandWorktrees(s1!, { workerId: 'w-dirty', managerKey: MANAGER_KEY }, ledger)

    const s2 = await capturePreCommandWorktrees(`git worktree add -b feat/clean-old "${wtCleanOld}"`, repoDir)
    runGit(repoDir, 'worktree', 'add', '-b', 'feat/clean-old', wtCleanOld)
    const wtCleanOldReal = await fs.realpath(wtCleanOld)
    await reconcilePostCommandWorktrees(s2!, { workerId: 'w-clean-old', managerKey: MANAGER_KEY }, ledger)

    const s3 = await capturePreCommandWorktrees(`git worktree add --detach "${wtDetached}" HEAD`, repoDir)
    runGit(repoDir, 'worktree', 'add', '--detach', wtDetached, 'HEAD')
    await fs.writeFile(path.join(wtDetached, 'orphan.txt'), 'orphan commit\n', 'utf8')
    runGit(wtDetached, 'add', 'orphan.txt')
    runGit(wtDetached, 'commit', '-m', 'orphan detached commit')
    await reconcilePostCommandWorktrees(s3!, { workerId: 'w-detached', managerKey: MANAGER_KEY }, ledger)

    const first = await sweepStaleManagedWorktrees(ledger, sweepNow)
    expect(first.cleanedPaths).toEqual([wtCleanOldReal])
    await expect(fs.stat(wtCleanOld)).rejects.toMatchObject({ code: 'ENOENT' })

    // Dirty and unreferenced-detached worktrees remain untouched and appear once in dirtyToNotify
    expect((await fs.stat(wtDirty)).isDirectory()).toBe(true)
    expect((await fs.stat(wtDetached)).isDirectory()).toBe(true)
    expect(first.dirtyToNotify.map((item) => item.workerId).sort()).toEqual(['w-detached', 'w-dirty'])

    const inquiry = formatStaleDirtyWorktreesInquiry(first.dirtyToNotify)
    expect(inquiry).toContain(await fs.realpath(wtDirty))
    expect(inquiry).toContain('未提交/未跟踪文件 1 个')
    expect(inquiry).toContain(await fs.realpath(wtDetached))
    expect(inquiry).toContain('游离 HEAD 提交')

    await markDirtyWorktreesNotified(ledger, first.dirtyToNotify, sweepNow.toISOString())

    // Second sweep with identical dirty state must be silent (deduped)
    const second = await sweepStaleManagedWorktrees(ledger, new Date('2026-12-19T08:00:00.000Z'))
    expect(second.cleanedPaths).toEqual([])
    expect(second.dirtyToNotify).toEqual([])

    // Changing dirty state invalidates fingerprint and triggers notification again
    await fs.writeFile(path.join(wtDirty, 'wip2.txt'), 'more wip\n', 'utf8')
    const third = await sweepStaleManagedWorktrees(ledger, new Date('2026-12-19T09:00:00.000Z'))
    expect(third.dirtyToNotify.map((item) => item.workerId)).toEqual(['w-dirty'])
  })

  it('wires AgentHandler.setWorktreeCommandObserver into builtin Bash tool options', async () => {
    await ledger.upsertWorker(MANAGER_KEY, 'w-handler', () => makeWorkerRecord({ workerId: 'w-handler', workspace: repoDir }))
    const bgRegistry = new BgEntityRegistry(path.join(dataDir, 'bg-entities'))
    const handler = new AgentHandler(
      { modelId: 'test-model', format: 'anthropic', env: { ANTHROPIC_API_KEY: 'test', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } },
      {},
      { bgRegistry },
    )
    try {
      handler.setWorktreeCommandObserver(async (workerId, command, cwd) => {
        if (!isGitWorktreeAddCommand(command)) return undefined
        const found = await ledger.findWorker(workerId)
        if (!found) return undefined
        const snapshot = await capturePreCommandWorktrees(command, cwd)
        if (!snapshot) return undefined
        return async () => {
          await reconcilePostCommandWorktrees(snapshot, { workerId, managerKey: found.managerKey }, ledger)
        }
      })
      const { bgEntityCtx } = handler.createBuiltinBgToolOptions('w-handler', 'inc-1')
      const bash = createBashTool(() => repoDir, undefined, bgEntityCtx, 2_000)
      const wtHandler = path.join(repoDir, '.worktree', 'feat-handler')
      const res = await bash.call({ command: `git worktree add -b feat/handler "${wtHandler}"` }, {} as ToolCallContext)
      expect(res.isError).toBe(false)
      const updated = (await ledger.findWorker('w-handler'))!.worker
      expect(updated.managed_worktrees?.map((r) => r.path)).toEqual([await fs.realpath(wtHandler)])
    } finally {
      handler.dispose()
    }
  })
})
