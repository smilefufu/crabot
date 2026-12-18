import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WorkerHarness } from '../../../src/workers/harness/harness.js'
import { WorkerControlOperationStore } from '../../../src/workers/harness/worker-control-operation-store.js'
import { QueryReceiptStore } from '../../../src/workers/harness/query-receipt-store.js'
import { LedgerStore } from '../../../src/workers/harness/ledger-store.js'
import { WorkspaceManager } from '../../../src/workers/harness/workspace-manager.js'
import { WorkerContextStore } from '../../../src/workers/harness/context-store.js'
import { assertExecutionPolicy } from '../../../src/workers/execution-policy.js'
import * as protection from '../../../src/engine/execution-protection.js'
import { BUILTIN_WORKER_PERMISSIONS } from '../../../src/workers/builtin/runtime.js'
import type { WorkerAdapter, WorkerContractState, WorkerImplId } from '../../../src/workers/types.js'

const managerKey = 'wechat::original', workerId = 'old-external'
let dir: string
const harnesses: WorkerHarness[] = []

beforeEach(async () => {
  dir = await fs.mkdtemp(join(tmpdir(), 'system-external-recovery-'))
  vi.spyOn(protection, 'requiresManagedSystemExecution').mockReturnValue(true)
  // The deployment restriction must stand even if a legacy host gate allows execution.
  vi.spyOn(protection, 'assertHostExecutionAllowed').mockImplementation(() => {})
})

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    harness.stopRecoveryNoticeDelivery()
    harness.stopLivenessSweep()
    await harness.quiesceExecutionAdmissions()
    const pending = harness as unknown as {
      stateChangeTails: Map<string, Promise<void>>
      controlNotificationMutexes: Map<string, { run(fn: () => Promise<void>): Promise<void> }>
    }
    await Promise.all([...pending.stateChangeTails.values()])
    for (const mutex of pending.controlNotificationMutexes.values()) await mutex.run(async () => {})
  }
  vi.restoreAllMocks()
  await fs.rm(dir, { recursive: true, force: true })
})

async function fixture(impl: WorkerImplId, state: WorkerContractState = 'idle') {
  const workspace = join(dir, 'workspace'), workersDir = join(dir, 'workers')
  await fs.mkdir(workspace)
  const ledger = new LedgerStore(join(dir, 'ledger'))
  const now = () => new Date().toISOString()
  const handle = { worker_id: workerId, incarnation_id: 'original-incarnation', impl, seq: 1, session_ref: 'original-session' }
  const current = { state }
  const adapter: WorkerAdapter = {
    implId: impl, detect: async () => ({ installed: true, activated: true }),
    provision: vi.fn(async () => {}), spawn: vi.fn(async () => handle),
    resume: vi.fn(async () => handle), fork: vi.fn(async () => handle),
    sendInput: vi.fn(async () => {}), interrupt: vi.fn(async () => {}),
    readTerminal: async () => ({ kind: 'unavailable', unavailable_reason: 'headless_without_text' }),
    state: vi.fn(async () => current.state),
    readTrace: vi.fn(async () => ({ events: [], nextCursor: { offset: 0 } })),
    listSubagents: vi.fn(async () => []),
    lastActivityAt: vi.fn(async () => 0),
    kill: vi.fn(async () => { current.state = 'exited' }),
    capabilities: () => ({ fork: true, revive: true, goalMode: false, subagent: false, structuredTrace: true }),
  }
  await ledger.upsertWorker(managerKey, workerId, () => ({
    worker_id: workerId, manager_key: managerKey,
    task: { id: 'original-task', title: 'original task', status: 'running', created_at: now() },
    origin: { trigger_type: 'message', creator_friend_id: 'original-human' },
    report_to: { channel_id: 'wechat', session_id: 'original' },
    incarnations: [{ ...handle, state, workspace, started_at: now() }], updated_at: now(),
  }))
  await new WorkerContextStore(workersDir).write(workerId, {
    manager_key: managerKey, creator_friend_id: 'original-human',
    target_session: { channel_id: 'wechat', session_id: 'original', type: 'private' },
    principal_permissions: { ...BUILTIN_WORKER_PERMISSIONS, storage: { scope: 'all', access: 'readwrite' } },
  })
  const harness = new WorkerHarness({
    adapters: new Map([[impl, adapter]]), defaultImpl: 'builtin', ledger, workersDir,
    workspaces: new WorkspaceManager(join(dir, 'workspaces')), now, assertExecutionPolicy,
  })
  harnesses.push(harness)
  return { harness, ledger, adapter, current, handle }
}

describe.each(['codex', 'claude-code'] as const)('system legacy %s', impl => {
  it.each(['running', 'idle'] as const)('does not rebuild during startup or automatic probes: %s', async state => {
    const { harness, ledger, adapter } = await fixture(impl, state)
    const before = (await ledger.findWorker(workerId))!.worker
    expect(await harness.reconcileOnStartup()).toEqual({ revived: [], failed: [], unchanged: [workerId] })
    await harness.reconcileNativeActivityOnStartup()
    await harness.sweepLiveness()
    await harness.reconcileContinuationCandidates(managerKey, { manager_key: managerKey, objectives: [], archive: [] })
    expect((await ledger.findWorker(workerId))!.worker).toEqual(before)
    for (const method of ['state', 'readTrace', 'listSubagents', 'lastActivityAt', 'provision', 'spawn', 'resume', 'fork', 'kill'] as const) {
      expect(adapter[method], method).not.toHaveBeenCalled()
    }
  })

  it.each(['idle', 'exited'] as const)('refuses input and a side query without dispatch or automatic replay: %s', async state => {
    const { harness, adapter } = await fixture(impl, state)
    const result = await harness.sendToWorker(workerId, 'continue original task', { managerKey })
    expect(result).toMatchObject({ status: 'failed', certainty: 'not_delivered', reason_code: 'delivery_attempt_failed' })
    if (result.status !== 'failed') throw Error('expected refusal')
    expect(result.reason).toContain('system mode')
    await expect(harness.queryWorker(workerId, 'start another process')).rejects.toThrow(/system mode/)
    await harness.sweepLiveness()
    expect(adapter.sendInput).not.toHaveBeenCalled()
    expect(adapter.resume).not.toHaveBeenCalled()
    expect(adapter.fork).not.toHaveBeenCalled()
    expect(adapter.kill).not.toHaveBeenCalled()
  })

  it('refuses explicit creation before workspace or ledger side effects', async () => {
    const { harness, ledger, adapter } = await fixture(impl)
    await expect(harness.spawnWorker({
      managerKey, impl, title: 'new task', prompt: 'new work',
      origin: { trigger_type: 'message' }, report_to: { channel_id: 'wechat', session_id: 'original' },
      principal_permissions: { ...BUILTIN_WORKER_PERMISSIONS, storage: { scope: 'all', access: 'readwrite' } },
    })).rejects.toThrow(/system mode/)
    expect((await ledger.listAllWorkers()).map(entry => entry.worker.worker_id)).toEqual([workerId])
    expect(adapter.provision).not.toHaveBeenCalled()
    expect(adapter.spawn).not.toHaveBeenCalled()
    await expect(fs.stat(join(dir, 'workspaces'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses a new interrupt without touching an old external session', async () => {
    const { harness, adapter, ledger } = await fixture(impl, 'running')
    const before = (await ledger.findWorker(workerId))!.worker
    await expect(harness.requestWorkerInterrupt(workerId)).rejects.toThrow(/system mode/)
    expect(adapter.interrupt).not.toHaveBeenCalled()
    expect(adapter.state).not.toHaveBeenCalled()
    expect((await ledger.findWorker(workerId))!.worker).toEqual(before)
  })

  it.each(['interrupt', 'ui_response'] as const)('retains an unverified old %s control after restart', async kind => {
    const { harness, adapter, ledger, handle } = await fixture(impl)
    const store = new WorkerControlOperationStore(join(dir, 'workers'))
    const operation = await store.create({ worker_id: workerId, manager_key: managerKey, incarnation_id: handle.incarnation_id,
      impl, seq: handle.seq, kind, actor: 'manager', created_at: new Date().toISOString() })
    await store.transition(workerId, operation.operation_id, 'executing', new Date().toISOString())
    const before = (await ledger.findWorker(workerId))!.worker
    await harness.reconcileControlOperationsOnStartup()
    const after = new WorkerControlOperationStore(join(dir, 'workers'))
    expect(await after.get(workerId, operation.operation_id)).toMatchObject({ status: 'unknown' })
    expect(adapter.interrupt).not.toHaveBeenCalled()
    expect(adapter.state).not.toHaveBeenCalled()
    expect((await ledger.findWorker(workerId))!.worker).toEqual(before)
  })

  it('refuses handoff to another external executor before stopping its source', async () => {
    const { harness, ledger, adapter } = await fixture(impl)
    const before = (await ledger.findWorker(workerId))!.worker
    await expect(harness.switchWorkerImpl(workerId, impl === 'codex' ? 'claude-code' : 'codex')).rejects.toThrow(/system mode/)
    expect((await ledger.findWorker(workerId))!.worker).toEqual(before)
    expect(adapter.kill).not.toHaveBeenCalled()
  })

  it('stops only the original handle and retains an unknown exit when only the adapter has stopped', async () => {
    const { harness, ledger, adapter, handle } = await fixture(impl)
    expect(await harness.requestWorkerStop(workerId)).toMatchObject({ status: 'unknown', incarnation_id: handle.incarnation_id })
    expect(adapter.kill).toHaveBeenCalledWith(handle)
    expect(adapter.state).not.toHaveBeenCalled()
    const { task, incarnations } = (await ledger.findWorker(workerId))!.worker
    expect(task).toMatchObject({ status: 'halted', halt: { stop_unverified: true } })
    expect(incarnations[0]).toMatchObject({ incarnation_id: handle.incarnation_id, state: 'idle' })
    expect(adapter.spawn).not.toHaveBeenCalled()
    expect(adapter.resume).not.toHaveBeenCalled()
  })

  it('does not turn an unverifiable stop into a closed worker', async () => {
    const { harness, ledger, adapter } = await fixture(impl)
    const before = (await ledger.findWorker(workerId))!.worker
    vi.mocked(adapter.state).mockRejectedValue(Error('original scope unavailable'))
    expect(await harness.requestWorkerStop(workerId)).toMatchObject({ status: 'unknown' })
    const after = (await ledger.findWorker(workerId))!.worker
    expect(after.task).toMatchObject({ status: 'halted', halt: { halt_reason: 'unknown', stop_unverified: true } })
    expect(after.incarnations).toEqual(before.incarnations)
    expect(adapter.spawn).not.toHaveBeenCalled()
    expect(adapter.resume).not.toHaveBeenCalled()
  })
})

it('binds a restricted original trace to the existing worker, owner, native session and workspace', async () => {
  const { harness, ledger, handle, adapter } = await fixture('claude-code')
  const before = (await ledger.findWorker(workerId))!.worker
  const binding = await harness.readOriginalNativeHistory(handle)
  expect(binding?.recordedRoot).toBe(before.incarnations[0].workspace)
  expect(binding?.workspace.root).toBe(await fs.realpath(before.incarnations[0].workspace))
  await expect(binding!.verify()).resolves.toBeUndefined()
  await expect(harness.readOriginalNativeHistory({ ...handle, seq: 2 })).rejects.toThrow()
  await ledger.upsertWorker(managerKey, workerId, current => ({ ...current!, incarnations: current!.incarnations.map(inc =>
    ({ ...inc, session_ref: 'changed-session' })) }))
  await expect(binding!.verify()).rejects.toThrow()
  expect(adapter.state).not.toHaveBeenCalled()
  expect(adapter.resume).not.toHaveBeenCalled()
})

it('preserves unknown stop when the original external process is no longer bound to its adapter', async () => {
  const { harness, adapter, ledger } = await fixture('claude-code')
  vi.mocked(adapter.kill).mockRejectedValue(Object.assign(Error('original process unavailable'), { code: 'OUTCOME_UNKNOWN' }))
  const before = (await ledger.findWorker(workerId))!.worker.incarnations
  await expect(harness.requestWorkerStop(workerId)).resolves.toMatchObject({ status: 'unknown' })
  const worker = (await ledger.findWorker(workerId))!.worker
  expect(worker.task.halt?.stop_unverified).toBe(true)
  expect(worker.incarnations).toEqual(before)
  expect(adapter.state).not.toHaveBeenCalled()
})

it.each(['startup', 'timeout'])('addresses only the original external side query during %s cleanup', async stage => {
  const { harness, ledger, adapter, handle } = await fixture('claude-code')
  const original = (await ledger.findWorker(workerId))!.worker.incarnations[0]
  const queryId = 'old-side-query', created = new Date(Date.now() - 60000).toISOString()
  const fork = { ...original, ...handle, seq: 2, incarnation_id: 'original-side-incarnation', session_ref: 'original-side-session',
    query_id: queryId, forked_from: handle.incarnation_id, state: 'running' as const }
  await ledger.upsertWorker(managerKey, workerId, current => ({ ...current!, incarnations: [...current!.incarnations, fork] }))
  const store = (harness as unknown as { queryReceiptStore: QueryReceiptStore }).queryReceiptStore
  await store.create({ query_id: queryId, worker_id: workerId, manager_key: managerKey, question_preview: 'fixture',
    created_at: created, updated_at: created, establishment_deadline_at: created, state: 'starting',
    manager_notification: { status: 'not_required' } })
  if (stage === 'startup') await harness.reconcileQueryReceiptsOnStartup()
  else await harness.sweepLiveness()
  expect(adapter.kill).toHaveBeenCalledWith({ worker_id: workerId, seq: fork.seq, incarnation_id: fork.incarnation_id,
    impl: fork.impl, session_ref: fork.session_ref, query_id: queryId })
  expect(adapter.fork).not.toHaveBeenCalled()
  expect(await store.get(workerId, queryId)).toMatchObject({ state: 'failed', failure: { certainty: 'unknown' } })
  expect((await ledger.findWorker(workerId))!.worker.incarnations[0]).toEqual(original)
})

it('does not declare an unknown deployment dead or rehydrate its old external worker', async () => {
  const { harness, ledger, adapter } = await fixture('codex')
  vi.mocked(protection.requiresManagedSystemExecution).mockImplementation(() => { throw Error('bad selection') })
  const before = (await ledger.findWorker(workerId))!.worker
  expect(await harness.reconcileOnStartup()).toMatchObject({ unchanged: [workerId], failed: [] })
  expect(adapter.state).not.toHaveBeenCalled()
  expect((await ledger.findWorker(workerId))!.worker).toEqual(before)
})

it.each(['builtin', 'codex'] as const)('retains startup reconciliation for %s in its allowed mode', async impl => {
  const { harness, adapter } = await fixture(impl)
  if (impl === 'codex') vi.mocked(protection.requiresManagedSystemExecution).mockReturnValue(false)
  expect(await harness.reconcileOnStartup()).toEqual({ revived: [workerId], failed: [], unchanged: [] })
  expect(adapter.state).toHaveBeenCalledOnce()
})

it.each(['codex', 'claude-code'] as const)('does not probe or signal a personal %s lacking the original process proof', async impl => {
  vi.mocked(protection.requiresManagedSystemExecution).mockReturnValue(false)
  vi.spyOn(protection, 'installedPersonalExecutionPlatform').mockReturnValue('darwin')
  const { harness, ledger, adapter } = await fixture(impl, 'running')
  const before = (await ledger.findWorker(workerId))!.worker
  expect(await harness.reconcileOnStartup()).toMatchObject({ revived: [], unchanged: [workerId] })
  await harness.reconcileNativeActivityOnStartup()
  await harness.sweepLiveness()
  await harness.reconcileContinuationCandidates(managerKey, { manager_key: managerKey, objectives: [], archive: [] })
  await expect(harness.queryWorker(workerId, 'old session')).rejects.toThrow(/进程身份/)
  await expect(harness.requestWorkerInterrupt(workerId)).rejects.toThrow(/进程身份/)
  expect((await ledger.findWorker(workerId))!.worker).toEqual(before)
  for (const method of ['state', 'readTrace', 'listSubagents', 'lastActivityAt', 'fork', 'resume', 'interrupt', 'kill'] as const) {
    expect(adapter[method], method).not.toHaveBeenCalled()
  }
})

it('keeps unqualified personal workers out of recovery and points their owner to the instance after an unverified stop', async () => {
  vi.mocked(protection.requiresManagedSystemExecution).mockReturnValue(false)
  vi.spyOn(protection, 'installedPersonalExecutionPlatform').mockReturnValue('darwin')
  const { harness, ledger, adapter, handle } = await fixture('codex')
  expect(await harness.reconcileOnStartup()).toMatchObject({ revived: [], unchanged: [workerId] })
  const result = await harness.sendToWorker(workerId, 'continue', { managerKey })
  expect(result).toMatchObject({ status: 'failed', certainty: 'not_delivered', reason: expect.stringContaining('macOS') })
  expect(await harness.requestWorkerStop(workerId)).toMatchObject({
    status: 'unknown', incarnation_id: handle.incarnation_id, detail: expect.stringContaining('管理后台'),
  })
  expect(adapter.kill).toHaveBeenCalledWith(handle)
  expect(adapter.state).not.toHaveBeenCalled()
  expect(adapter.resume).not.toHaveBeenCalled()
  expect(adapter.sendInput).not.toHaveBeenCalled()
  expect((await ledger.findWorker(workerId))!.worker.task.halt?.stop_unverified).toBe(true)
})
