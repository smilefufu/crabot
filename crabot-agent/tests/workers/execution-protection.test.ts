import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { WorkerHarness, type HarnessDeps } from '../../src/workers/harness/harness.js'
import { LedgerStore } from '../../src/workers/harness/ledger-store.js'
import { WorkspaceManager } from '../../src/workers/harness/workspace-manager.js'
import type { LedgerWorker } from '../../src/workers/harness/ledger-types.js'
import { BuiltinWorkerAdapter } from '../../src/workers/builtin/adapter.js'
import { BUILTIN_WORKER_PERMISSIONS, type BuiltinRuntimeFactory } from '../../src/workers/builtin/runtime.js'
import type { IncarnationHandle, WorkerAdapter, WorkerImplId } from '../../src/workers/types.js'
import type { LLMAdapter } from '../../src/engine/llm-adapter.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'

function policy() {
  let ready = true
  return { fail() { ready = false }, recover() { ready = true },
    verify: vi.fn(async () => { if (!ready) throw new Error('backend unavailable') }),
  }
}
function firstHandle(worker: LedgerWorker): IncarnationHandle {
  const incarnation = worker.incarnations[0]
  if (incarnation.impl !== 'builtin' || typeof incarnation.session_ref !== 'string') throw new Error('Expected a builtin incarnation')
  return { worker_id: worker.worker_id, impl: 'builtin', seq: incarnation.seq, session_ref: incarnation.session_ref }
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('Worker execution protection', () => {
  let dir: string
  const stacks: Array<{ harness: WorkerHarness; adapter: BuiltinWorkerAdapter }> = []
  beforeEach(async () => { dir = await fs.mkdtemp(join(tmpdir(), 'worker-execution-protection-')) })
  afterEach(async () => {
    for (const stack of stacks.splice(0)) {
      await stack.adapter.dispose(); await stack.harness.quiesceExecutionAdmissions()
      const pending = (stack.harness as unknown as { stateChangeTails: Map<string, Promise<void>> }).stateChangeTails
      await Promise.all([...pending.values()])
    }
    vi.restoreAllMocks(); await fs.rm(dir, { recursive: true, force: true })
  })

  async function fixture(overrides: Partial<HarnessDeps> = {}) {
    const protection = policy(), stream = vi.fn(async function* () {
      yield* chunksFromContent([{ type: 'text', text: 'original worker result' }], 'end_turn')
    })
    const llm: LLMAdapter = { updateConfig() {}, stream }
    const factory = vi.fn<Parameters<BuiltinRuntimeFactory>, ReturnType<BuiltinRuntimeFactory>>(async () => ({
      adapter: llm, model: 'fixture', systemPrompt: 'original worker prompt', tools: [],
      assertExecutionProtectionReady: protection.verify,
    }))
    const adapters = new Map<WorkerImplId, WorkerAdapter>()
    const ledger = new LedgerStore(join(dir, 'ledger'))
    const harness = new WorkerHarness({ adapters, ledger, defaultImpl: 'builtin',
      workspaces: new WorkspaceManager(join(dir, 'workspaces')), workersDir: join(dir, 'workers'),
      now: () => new Date().toISOString(), builtinSpawnDefaults: factory,
      assertExecutionProtectionReady: protection.verify, ...overrides,
    })
    const adapter = new BuiltinWorkerAdapter({ dataDir: join(dir, 'adapter'), resolveRuntime: factory,
      onStateChange: harness.handleStateChange })
    adapters.set('builtin', adapter); stacks.push({ harness, adapter })
    const spawn = () => harness.spawnWorker({ managerKey: 'wechat::original', title: 'original task', prompt: 'original input',
      principal_permissions: BUILTIN_WORKER_PERMISSIONS,
      origin: { spawned_by_episode: 'original-episode', trigger_type: 'message', creator_friend_id: 'original-human' },
      report_to: { channel_id: 'wechat', session_id: 'original' },
    })
    return { protection, stream, factory, harness, adapter, ledger, spawn }
  }
  async function idle(adapter: BuiltinWorkerAdapter, handle: IncarnationHandle) {
    await vi.waitFor(async () => expect(await adapter.state(handle)).toBe('idle'), { timeout: 3000 })
  }
  async function exited(adapter: BuiltinWorkerAdapter, handle: IncarnationHandle) {
    await vi.waitFor(async () => expect(await adapter.state(handle)).toBe('exited'), { timeout: 3000 })
  }

  it('refuses initial admission before workspace, provision or a worker record is created', async () => {
    const f = await fixture(); f.protection.fail()
    const provision = vi.spyOn(f.adapter, 'provision'), spawn = vi.spyOn(f.adapter, 'spawn')
    await expect(f.spawn()).rejects.toThrow('执行保护不可用')
    expect(provision).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled()
    expect(await f.ledger.listAllWorkers()).toHaveLength(0); expect(f.stream).not.toHaveBeenCalled()
  })

  it('preserves the original stale-config refusal before requesting a protection proof', async () => {
    const f = await fixture({ assertExecutionAdmission: () => { throw new Error('AGENT_RUNTIME_CONFIG_STALE') } })
    await expect(f.spawn()).rejects.toThrow('AGENT_RUNTIME_CONFIG_STALE')
    expect(f.protection.verify).not.toHaveBeenCalled(); expect(f.stream).not.toHaveBeenCalled()
    expect(await f.ledger.listAllWorkers()).toHaveLength(0)
  })

  it('rechecks after capability preparation and refuses provision without implementation fallback', async () => {
    let fail = () => {}
    const select = vi.fn(() => 'builtin' as const), report = vi.fn()
    const f = await fixture({ selectWorkerImpl: select, reportWorkerOutcome: report,
      capabilityBundle: async () => { fail(); return { skills: [], mcp_servers: [] } } })
    fail = f.protection.fail
    const provision = vi.spyOn(f.adapter, 'provision'), spawn = vi.spyOn(f.adapter, 'spawn')
    await expect(f.spawn()).rejects.toThrow('执行保护不可用')
    expect(provision).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled()
    expect(f.stream).not.toHaveBeenCalled()
    expect(select).toHaveBeenCalledOnce(); expect(report).not.toHaveBeenCalled()
  })

  it('does not spawn after provision completes but protection has failed', async () => {
    const f = await fixture()
    vi.spyOn(f.adapter, 'provision').mockImplementation(async () => f.protection.fail())
    const spawn = vi.spyOn(f.adapter, 'spawn')
    await expect(f.spawn()).rejects.toThrow('执行保护不可用')
    expect(spawn).not.toHaveBeenCalled(); expect(f.stream).not.toHaveBeenCalled()
  })

  it('rechecks after the asynchronous runtime factory before starting the incarnation', async () => {
    const f = await fixture(), original = f.factory.getMockImplementation()!
    f.factory.mockImplementation(async context => { const runtime = await original(context); f.protection.fail(); return runtime })
    const spawn = vi.spyOn(f.adapter, 'spawn')
    await expect(f.spawn()).rejects.toThrow('执行保护不可用')
    expect(spawn).not.toHaveBeenCalled(); expect(f.stream).not.toHaveBeenCalled()
  })

  it('does not dispatch after maintenance closes admission during the last awaited protection check', async () => {
    const entered = deferred(), release = deferred(); let provisioned = false
    const f = await fixture({ assertExecutionProtectionReady: async () => {
      if (provisioned) { entered.resolve(); await release.promise }
    } })
    vi.spyOn(f.adapter, 'provision').mockImplementation(async () => { provisioned = true })
    const dispatch = vi.spyOn(f.adapter, 'spawn'), spawning = f.spawn()
    const rejected = expect(spawning).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    await entered.promise
    const closing = f.harness.quiesceExecutionAdmissions()
    release.resolve(); await rejected; await closing
    expect(dispatch).not.toHaveBeenCalled(); expect(f.stream).not.toHaveBeenCalled()
  })

  it('rechecks inside the actual builtin Engine after asynchronous tool preparation', async () => {
    const f = await fixture(), original = f.factory.getMockImplementation()!
    f.factory.mockImplementation(async context => {
      const runtime = await original(context)
      if (!runtime) throw new Error('Expected fixture runtime')
      return { ...runtime, prepareTools: async () => f.protection.fail() }
    })
    const worker = await f.spawn(), handle = firstHandle(worker)
    await exited(f.adapter, handle)
    expect(f.stream).not.toHaveBeenCalled()
    expect(worker.origin).toEqual({ spawned_by_episode: 'original-episode', trigger_type: 'message', creator_friend_id: 'original-human' })
  })

  it('does not run a continuation burst after protection fails and does not replay when it recovers', async () => {
    const f = await fixture(), worker = await f.spawn(), handle = firstHandle(worker)
    await idle(f.adapter, handle); expect(f.stream).toHaveBeenCalledOnce()
    f.protection.fail(); await f.adapter.sendInput(handle, 'original supplement'); await exited(f.adapter, handle)
    expect(f.stream).toHaveBeenCalledOnce()
    f.protection.recover(); await new Promise<void>(resolve => setImmediate(resolve))
    expect(f.stream).toHaveBeenCalledOnce()
  })

  it('refreshes the trusted runtime on explicit resume without persisting the callback', async () => {
    const f = await fixture(), worker = await f.spawn(), handle = firstHandle(worker)
    await idle(f.adapter, handle); await f.adapter.kill(handle)
    f.protection.fail()
    const refused = await f.adapter.resume(handle, 'resume while unavailable')
    await exited(f.adapter, refused); expect(f.stream).toHaveBeenCalledOnce()
    f.protection.recover()
    const recovered = await f.adapter.resume(refused, 'explicit new resume')
    await idle(f.adapter, recovered); expect(f.stream).toHaveBeenCalledTimes(2)
    expect(f.factory.mock.calls.length).toBeGreaterThan(2)
    const context = JSON.parse(await fs.readFile(join(dir, 'adapter', worker.worker_id, 'context.json'), 'utf8'))
    expect(context).not.toHaveProperty('assertExecutionProtectionReady')
    expect(context).not.toHaveProperty('builtin')
  })

  it('checks a fork Engine without stopping the healthy original execution', async () => {
    const f = await fixture(), worker = await f.spawn(), handle = firstHandle(worker)
    await idle(f.adapter, handle); f.protection.fail()
    const fork = await f.adapter.fork(handle, 'original side question', {
      query_id: randomUUID(), establishment_deadline_at: new Date(Date.now() + 3000).toISOString(),
    })
    await exited(f.adapter, fork); expect(f.stream).toHaveBeenCalledOnce()
    expect(await f.adapter.state(handle)).toBe('idle')
    await f.adapter.kill(handle); expect(await f.adapter.state(handle)).toBe('exited')
  })
})
