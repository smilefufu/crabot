import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WorkerHarness, type HarnessDeps } from '../../../src/workers/harness/harness.js'
import { LedgerStore } from '../../../src/workers/harness/ledger-store.js'
import { WorkspaceManager } from '../../../src/workers/harness/workspace-manager.js'
import { BUILTIN_WORKER_PERMISSIONS } from '../../../src/workers/builtin/runtime.js'
import { BuiltinWorkerAdapter } from '../../../src/workers/builtin/adapter.js'
import type { IncarnationHandle, SpawnSpec, WorkerAdapter } from '../../../src/workers/types.js'
import { chunksFromContent } from '../../engine/helpers/mock-stream.js'
import { buildWorkerTools } from '../../../src/manager/tools/worker-tools.js'
import { UnifiedAgent } from '../../../src/unified-agent.js'
import { relocationAgentConfig } from '../../core/fixtures/relocation-agent-config.js'
import { PersonalTaskAdmission, memoryPressure } from '../../../src/workers/harness/personal-task-admission.js'

const key = 'fixture::capacity'
const busy = /未启动.*稍后重试/
let dir: string, deps: HarnessDeps, harness: WorkerHarness, tasks: PersonalTaskAdmission
let adapters: Map<'builtin' | 'codex', WorkerAdapter>
const sample = vi.fn((): 'normal' | 'pressure' | 'unknown' => 'normal')

beforeEach(async () => {
  sample.mockReset().mockReturnValue('normal')
  dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'personal-task-')))
  await fs.mkdir(join(dir, 'workspaces'))
  adapters = new Map()
  tasks = new PersonalTaskAdmission(() => 5, sample)
  deps = { adapters, defaultImpl: 'builtin', ledger: new LedgerStore(join(dir, 'ledgers')), personalTasks: tasks,
    workspaces: new WorkspaceManager(join(dir, 'workspaces')), workersDir: join(dir, 'workers'),
    now: () => new Date().toISOString(), onOperationNotification: async () => {} }
  harness = new WorkerHarness(deps)
})
afterEach(async () => {
  await waitForStateChanges()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  await fs.rm(dir, { recursive: true, force: true })
})

async function waitForStateChanges() {
  await Promise.all((harness as unknown as { stateChangeTails: Map<string, Promise<void>> }).stateChangeTails.values())
}

function spawn(impl: 'builtin' | 'codex' = 'builtin') {
  return harness.spawnWorker({ managerKey: key, impl, title: 'capacity', prompt: 'work',
    principal_permissions: BUILTIN_WORKER_PERMISSIONS, origin: { trigger_type: 'message' },
    report_to: { channel_id: 'fixture', session_id: 'capacity' } })
}

function adapter(impl: 'builtin' | 'codex' = 'builtin') {
  const stub = {
    implId: impl, provision: vi.fn(async () => {}), sendInput: vi.fn(async () => {}),
    capabilities: () => ({ fork: true, revive: true, goalMode: false, subagent: false, structuredTrace: true }),
    spawn: vi.fn(async (spec: SpawnSpec) => ({ worker_id: spec.worker_id, seq: 1, impl, session_ref: 'main', incarnation_id: spec.incarnation_id })),
    state: vi.fn(async () => 'running'), readTrace: async () => ({ events: [], nextCursor: { offset: 0 } }),
  }
  adapters.set(impl, stub as unknown as WorkerAdapter)
  return stub
}

describe('personal task admission', () => {
  it.each(['source', 'installed', 'system'])('uses the same live count in %s dispatch, status and health', async mode => {
    const host = require('../../../../scripts/lib/system-host-execution.cjs')
    vi.spyOn(host, 'requiresManagedWork').mockReturnValue(mode === 'system')
    vi.spyOn(host, 'selectedHostInstallation').mockReturnValue(mode === 'installed' ? { scope: 'user' } : null)
    vi.stubEnv('DATA_DIR', dir)
    vi.stubEnv('CRABOT_AGENT_DATA_DIR', join(dir, 'agent'))
    const agent = new UnifiedAgent(relocationAgentConfig) as any
    try {
      const actual = agent.managerStack.harness.deps.personalTasks
      if (mode !== 'installed') {
        expect(actual).toBeUndefined()
        return
      }
      actual.observe('first', true)
      expect(await agent.handleGetStatus()).toMatchObject({ current_task_count: 1, available_capacity: 4 })
      expect(await agent.getHealthDetails()).toMatchObject({ current_task_count: 1 })
      agent.agentConfig = { ...agent.agentConfig, max_concurrent_tasks: 1 }
      await expect(actual.run('next', async () => {})).rejects.toThrow(busy)
      actual.observe('first', false)
      expect(await agent.handleGetStatus()).toMatchObject({ current_task_count: 0, available_capacity: 1 })
    } finally { await agent.managerStack.dispose() }
  })

  it('reports a new mainline as not started without ordering a replay or creating a task', async () => {
    const tools = buildWorkerTools({ harness, context: () => ({ managerKey: key, episodeId: 'episode',
      creatorFriendId: 'owner', reportTo: { channel_id: 'fixture', session_id: 'capacity' },
      principalPermissions: BUILTIN_WORKER_PERMISSIONS }) })
    const run = tools.find(t => t.name === 'spawn_worker')!
    const builtin = adapter()
    sample.mockReturnValue('pressure')
    const result = await run.call({ title: 'capacity', prompt: 'work', impl: 'builtin' }, {})
    expect(result).toMatchObject({ isError: true, output: '当前电脑内存紧张，本次工作尚未启动，请稍后重试。' })
    expect(builtin.provision).not.toHaveBeenCalled()
    expect(await harness.listWorkers(key)).toHaveLength(0)
  })

  it('charges the mainline while its own background shell runs, not for child or fork activity', async () => {
    const ownShell = vi.fn(async () => true)
    tasks = new PersonalTaskAdmission(() => 1, sample, ownShell)
    harness = new WorkerHarness({ ...deps, personalTasks: tasks, hasRunningBg: async () => true })
    const builtin = adapter()
    const worker = await spawn()
    const handle = { worker_id: worker.worker_id, ...worker.incarnations[0] } as IncarnationHandle
    harness.handleStateChange(handle, 'idle')
    await waitForStateChanges()
    expect(tasks.count).toBe(1)
    await expect(spawn()).rejects.toThrow(busy)
    builtin.state.mockResolvedValue('idle')
    await harness.reconcileOnStartup()
    expect(tasks.count).toBe(1)
    ownShell.mockResolvedValue(false)
    harness.handleStateChange(handle, 'idle')
    await waitForStateChanges()
    expect(tasks.count).toBe(0)
    expect((await harness.listWorkers(key))[0].task.status).toBe('running')
  })

  it('holds a handoff once and releases a verified old stop if the replacement fails', async () => {
    tasks = new PersonalTaskAdmission(() => 1, sample)
    harness = new WorkerHarness({ ...deps, personalTasks: tasks })
    const builtin = adapter(), cli = adapter('codex')
    Object.assign(builtin, { kill: vi.fn(async () => {}) })
    const worker = await spawn()
    builtin.state.mockResolvedValue('exited')
    sample.mockClear().mockReturnValue('pressure')
    cli.spawn.mockRejectedValueOnce(Error('launch failed'))
    await expect(harness.switchWorkerImpl(worker.worker_id, 'codex')).rejects.toThrow('launch failed')
    expect(sample).not.toHaveBeenCalled()
    expect(tasks.count).toBe(0)
  })

  it('admits only one final mainline, permits active input, and treats independent questions separately', async () => {
    let unlock!: () => void
    const held = new Promise<void>(resolve => { unlock = resolve })
    let entered = 0
    const runtime = { adapter: { async *stream() {
      ++entered
      await held
      yield* chunksFromContent([{ type: 'text', text: 'done' }], 'end_turn')
    } }, model: 'test', systemPrompt: '', tools: [] }
    harness = new WorkerHarness({ ...deps, builtinSpawnDefaults: async () => runtime })
    const builtin = new BuiltinWorkerAdapter({ dataDir: join(dir, 'builtin'), onStateChange: harness.handleStateChange, resolveRuntime: async () => runtime })
    adapters.set('builtin', builtin)
    const first = await spawn()
    try {
      for (let i = 1; i < 4; i++) await spawn()
      const contenders = await Promise.allSettled([spawn(), spawn()])
      expect(contenders.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      expect(contenders.find(r => r.status === 'rejected')).toMatchObject({ reason: { message: expect.stringMatching(busy) } })
      await vi.waitFor(() => expect(entered).toBe(5))
      expect(tasks.count).toBe(5)
      expect(await harness.listWorkers(key)).toHaveLength(5)
      sample.mockReturnValue('pressure')
      await harness.sendToWorker(first.worker_id, 'append')
      expect(entered).toBe(5)
      await expect(harness.queryWorker(first.worker_id, 'new branch')).rejects.toThrow(busy)
      sample.mockReturnValue('normal')
      await harness.queryWorker(first.worker_id, 'new branch')
      await vi.waitFor(() => expect(entered).toBe(6))
      expect(tasks.count).toBe(5)
    } finally {
      unlock()
      await vi.waitFor(async () => expect((await harness.listWorkers(key)).every(w => w.task.status === 'halted')).toBe(true))
    }
    await vi.waitFor(() => expect(tasks.count).toBe(0))
    sample.mockReturnValue('pressure')
    await expect(harness.sendToWorker(first.worker_id, 'from idle')).rejects.toThrow(busy)
    sample.mockReturnValue('normal')
    const before = entered
    await harness.sendToWorker(first.worker_id, 'continue')
    await vi.waitFor(() => {
      expect(entered).toBe(before + 1)
      expect(tasks.count).toBe(0)
    })
  })

  it('checks before provision, returns failed starts and preserves the cap if memory is unknown', async () => {
    const builtin = adapter(), cli = adapter('codex')
    tasks = new PersonalTaskAdmission(() => 1, sample)
    harness = new WorkerHarness({ ...deps, personalTasks: tasks })
    sample.mockReturnValue('pressure')
    await expect(spawn()).rejects.toThrow(/内存.*未启动.*稍后重试/)
    expect(builtin.provision).not.toHaveBeenCalled()
    expect(await harness.listWorkers(key)).toHaveLength(0)
    sample.mockReturnValue('unknown')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    builtin.provision.mockRejectedValueOnce(new Error('provision failed'))
    await expect(spawn()).rejects.toThrow('provision failed')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('内存'))
    expect(tasks.count).toBe(0)
    await spawn('codex')
    expect(cli.spawn).toHaveBeenCalledOnce()
    await expect(spawn()).rejects.toThrow(busy)
    expect(tasks.count).toBe(1)
    harness = new WorkerHarness({ ...deps, personalTasks: undefined })
    await spawn()
    expect(builtin.spawn).toHaveBeenCalledOnce()
  })

  it('keeps uncertain dispatch charged until the original worker settles', async () => {
    const unknown = Object.assign(Error('outcome unknown'), { code: 'OUTCOME_UNKNOWN' })
    await expect(tasks.run('first', async () => { throw unknown })).rejects.toBe(unknown)
    expect(tasks.count).toBe(1)
    await tasks.run('first', async () => {})
    expect(sample).toHaveBeenCalledOnce()
    tasks.observe('first', false)
    expect(tasks.count).toBe(0)
  })

  it('keeps an unconfirmed stop charged and allows stopping and reuse under pressure', async () => {
    const cli = adapter('codex')
    Object.assign(cli, { kill: vi.fn(async () => {}) })
    const original = await spawn('codex')
    sample.mockClear().mockReturnValue('pressure')
    expect((await harness.requestWorkerStop(original.worker_id)).status).toBe('verifying')
    expect(tasks.count).toBe(1)
    cli.state.mockResolvedValue('exited')
    harness.handleStateChange({ ...original.incarnations[0], worker_id: original.worker_id } as IncarnationHandle,
      'exited', { endReason: 'killed' })
    await waitForStateChanges()
    expect(tasks.count).toBe(0)
    expect(sample).not.toHaveBeenCalled()
    await expect(spawn('codex')).rejects.toThrow(busy)
    sample.mockReturnValue('normal')
    await spawn('codex')
    expect(tasks.count).toBe(1)
  })

  it('recognizes a recovered mainline without replay or pressure checks, and releases only on its own state change', async () => {
    const cli = adapter('codex')
    const original = await spawn('codex')
    tasks = new PersonalTaskAdmission(() => 1, sample)
    harness = new WorkerHarness({ ...deps, personalTasks: tasks })
    sample.mockClear().mockReturnValue('pressure')
    await harness.reconcileOnStartup()
    expect(tasks.count).toBe(1)
    const handle = { worker_id: original.worker_id, ...original.incarnations[0] } as IncarnationHandle
    harness.handleStateChange({ ...handle, seq: 55 }, 'exited')
    await harness.sendToWorker(original.worker_id, 'append')
    expect(cli.sendInput).toHaveBeenCalledOnce()
    expect(tasks.count).toBe(1)
    expect(sample).not.toHaveBeenCalled()
    harness.handleStateChange(handle, 'idle')
    await vi.waitFor(() => expect(tasks.count).toBe(0))
    await expect(harness.sendToWorker(original.worker_id, 'new')).rejects.toThrow(busy)
    expect(cli.sendInput).toHaveBeenCalledOnce()
    sample.mockReturnValue('normal')
    await harness.sendToWorker(original.worker_id, 'new')
    expect(tasks.count).toBe(1)
    harness.handleStateChange(handle, 'exited', { endReason: 'completed' })
    await vi.waitFor(() => expect(tasks.count).toBe(0))
    expect(cli.spawn).toHaveBeenCalledOnce()
  })
})

it.each([
  ['darwin', '1', 'normal'], ['darwin', '2', 'pressure'], ['darwin', '4', 'pressure'], ['darwin', '0', 'unknown'],
  ['win32', 2 ** 30 - 1, 'pressure'], ['win32', 2 ** 30, 'normal'], ['win32', NaN, 'unknown'], ['win32', 0, 'unknown'],
  ['linux', 'MemFree: 1 kB\nMemAvailable: 1048576 kB', 'normal'], ['linux', 'MemAvailable: 1048575 kB', 'pressure'],
  ['linux', 'MemFree: 3 kB', 'unknown'], ['linux', 'MemAvailable: 1 kB\nMemAvailable: 3 kB', 'unknown'],
] as const)('classifies one %s sample %s as %s', (platform, value, expected) => {
  const read = vi.fn(() => value)
  expect(memoryPressure(platform, read)).toBe(expected)
  expect(read).toHaveBeenCalledOnce()
  expect(memoryPressure(platform, () => { throw Error('not available') })).toBe('unknown')
})
