import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WorkerHarness, type HarnessDeps } from '../../../src/workers/harness/harness.js'
import { LedgerStore } from '../../../src/workers/harness/ledger-store.js'
import { WorkerContextStore } from '../../../src/workers/harness/context-store.js'
import { InputDeliveryStore } from '../../../src/workers/harness/input-delivery-store.js'
import { QueryReceiptStore } from '../../../src/workers/harness/query-receipt-store.js'
import { WorkspaceManager } from '../../../src/workers/harness/workspace-manager.js'
import { WorkerInbox } from '../../../src/workers/harness/inbox.js'
import { ExecutionProtectionError } from '../../../src/engine/execution-protection.js'
import * as protection from '../../../src/engine/execution-protection.js'
import { BUILTIN_WORKER_PERMISSIONS } from '../../../src/workers/builtin/runtime.js'
import type { WorkerAdapter, WorkerImplId, IncarnationHandle } from '../../../src/workers/types.js'

const key = 'wechat::original', workerId = 'original-worker'
type HarnessView = { getInbox(workerId: string): WorkerInbox; flushInbox(workerId: string): Promise<void>; stateChangeTails: Map<string, Promise<void>>; inputTimeoutFailures: Map<string, unknown> }

describe('Worker input/continuation protection', () => {
  let dir: string
  const harnesses: WorkerHarness[] = []
  beforeEach(async () => { dir = await fs.mkdtemp(join(tmpdir(), 'input-execution-protection-')) })
  afterEach(async () => {
    vi.restoreAllMocks()
    for (const harness of harnesses.splice(0)) {
      harness.stopRecoveryNoticeDelivery(); harness.stopLivenessSweep(); await harness.quiesceExecutionAdmissions()
      await Promise.all([...(harness as unknown as HarnessView).stateChangeTails.values()])
      await vi.waitFor(() => expect((harness as unknown as HarnessView).inputTimeoutFailures.size).toBe(0))
    }
    await fs.rm(dir, { recursive: true, force: true })
  })
  async function fixture(overrides: Partial<HarnessDeps> = {}, exited = false) {
    let ready = true
    const verify = vi.fn(async () => { if (!ready) throw new Error('private backend detail') })
    const workspace = join(dir, 'workspace'); await fs.mkdir(workspace)
    const workersDir = join(dir, 'workers'), ledger = new LedgerStore(join(dir, 'ledger'))
    const handle: IncarnationHandle = { worker_id: workerId, incarnation_id: 'original-incarnation', seq: 1, impl: 'codex', session_ref: 'original-session' }
    const provision = vi.fn(async () => {}), send = vi.fn<Parameters<WorkerAdapter['sendInput']>, ReturnType<WorkerAdapter['sendInput']>>(async () => {}), kill = vi.fn(async () => {})
    const resume = vi.fn<Parameters<WorkerAdapter['resume']>, ReturnType<WorkerAdapter['resume']>>(async (_prev, _text, options) => ({ ...handle, seq: 2, incarnation_id: options?.incarnation_id }))
    const fork = vi.fn<Parameters<WorkerAdapter['fork']>, ReturnType<WorkerAdapter['fork']>>(async (_prev, _text, options) => ({ ...handle, seq: 2, query_id: options.query_id, incarnation_id: options.incarnation_id }))
    const adapter: WorkerAdapter = { implId: 'codex', detect: async () => ({ installed: true, activated: true }),
      provision, spawn: async () => handle, resume, fork, sendInput: send, kill, dispose: async () => {},
      readTerminal: async () => ({ kind: 'live_terminal', text: 'fixture', captured_at: new Date().toISOString() }),
      state: async () => exited ? 'exited' : 'idle',
      capabilities: () => ({ fork: true, revive: true, goalMode: false, subagent: false, structuredTrace: false }),
    }
    await ledger.upsertWorker(key, workerId, () => ({ worker_id: workerId, manager_key: key,
      task: { id: 'original-task', title: 'original task', status: exited ? 'halted' : 'running', created_at: new Date().toISOString() },
      origin: { trigger_type: 'message', creator_friend_id: 'original-human' }, report_to: { channel_id: 'wechat', session_id: 'original' },
      incarnations: [{ ...handle, workspace, state: exited ? 'exited' : 'idle', started_at: new Date().toISOString(),
        ...(exited ? { ended_at: new Date().toISOString(), ended_reason: 'completed' as const } : {}) }], updated_at: new Date().toISOString(),
    }))
    await new WorkerContextStore(workersDir).write(workerId, { manager_key: key,
      target_session: { channel_id: 'wechat', session_id: 'original', type: 'private' }, creator_friend_id: 'original-human',
      principal_permissions: { ...BUILTIN_WORKER_PERMISSIONS, storage: { workspace_path: workspace, access: 'readwrite' } },
    })
    const adapters = new Map<WorkerImplId, WorkerAdapter>([['codex', adapter]])
    const harness = new WorkerHarness({ adapters, defaultImpl: 'codex', ledger,
      workersDir, workspaces: new WorkspaceManager(join(dir, 'workspaces')), now: () => new Date().toISOString(),
      assertExecutionProtectionReady: verify, ...overrides })
    harnesses.push(harness)
    const view = harness as unknown as HarnessView
    return { harness, ledger, adapter, adapters, provision, send, resume, fork, kill, verify, handle,
      fail() { ready = false }, recover() { ready = true }, inbox: view.getInbox(workerId), flush: () => view.flushInbox(workerId),
      deliveries: new InputDeliveryStore(workersDir), queries: new QueryReceiptStore(workersDir) }
  }

  it('settles refused Manager input as not delivered and sends only an explicit new input after recovery', async () => {
    const f = await fixture(); f.fail()
    const result = await f.harness.sendToWorker(workerId, 'original refused input', { managerKey: key })
    expect(result).toMatchObject({ status: 'failed', reason_code: 'delivery_attempt_failed', certainty: 'not_delivered' })
    if (result.status !== 'failed') throw new Error('Expected a failed input receipt')
    expect(result.reason).toContain('执行保护不可用')
    expect(result.reason).not.toContain('private backend detail')
    expect(f.send).not.toHaveBeenCalled(); expect(f.inbox.pending).toBe(0)
    expect((await f.deliveries.get(workerId, result.delivery_id))?.state).toBe('failed')
    f.recover(); await f.flush(); expect(f.send).not.toHaveBeenCalled()
    const next = await f.harness.sendToWorker(workerId, 'explicit new input', { managerKey: key })
    expect(next.status).toBe('delivered')
    expect(f.send.mock.calls.map(call => call[1])).toEqual(['explicit new input'])
    expect((await f.ledger.findWorker(workerId))?.worker.origin.creator_friend_id).toBe('original-human')
  })

  it.each([false, true])('settles native input without dispatch or replay when only its carrier is denied, exited=%s', async exited => {
    const f = await fixture({}, exited)
    const gate = vi.spyOn(protection, 'assertHostExecutionAllowed').mockImplementation(() => {
      throw new Error('private installation detail')
    })
    const result = await f.harness.sendToWorker(workerId, 'original input', { managerKey: key })
    expect(result).toMatchObject({ status: 'failed', reason_code: 'delivery_attempt_failed', certainty: 'not_delivered',
      reason: '该外部执行器当前没有可用的受保护运行环境。' })
    expect(f.verify).toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
    expect(f.resume).not.toHaveBeenCalled()
    expect(f.kill).not.toHaveBeenCalled()
    gate.mockRestore()
    await f.flush()
    expect(f.send).not.toHaveBeenCalled()
    expect(f.resume).not.toHaveBeenCalled()
    expect((await f.ledger.findWorker(workerId))?.worker.incarnations).toHaveLength(1)
  })

  it('rechecks after authorization waiting before calling the adapter', async () => {
    const f = await fixture()
    const result = await f.harness.sendToWorker(workerId, 'original input', { managerKey: key, authorize: async () => f.fail() })
    expect(result).toMatchObject({ status: 'failed', certainty: 'not_delivered' }); expect(f.send).not.toHaveBeenCalled()
  })

  it('does not treat a similarly named error from an entered adapter as proof of no delivery', async () => {
    const f = await fixture(); f.send.mockRejectedValueOnce(new ExecutionProtectionError(new Error('adapter may have accepted input')))
    const result = await f.harness.sendToWorker(workerId, 'original input', { managerKey: key })
    expect(result).toMatchObject({ status: 'failed', certainty: 'unknown' }); expect(f.send).toHaveBeenCalledOnce()
    await f.flush(); expect(f.send).toHaveBeenCalledOnce()
  })

  it('keeps a flush refused even when a producer callback observes later recovery', async () => {
    const f = await fixture(); f.fail()
    const settled: string[] = []
    for (const text of ['first', 'second']) f.inbox.enqueue({ text, raw: false, enqueued_at: new Date().toISOString(),
      onSettled: async status => { settled.push(text + ':' + status); f.recover() },
    })
    await f.flush()
    expect(settled).toEqual(['first:dead_letter', 'second:dead_letter'])
    expect(f.send).not.toHaveBeenCalled(); expect(f.inbox.pending).toBe(0)
    await f.flush(); expect(f.send).not.toHaveBeenCalled()
  })

  it('does not clear composer-owned input or its hold when new dispatch is refused', async () => {
    const f = await fixture(), original = vi.fn()
    f.inbox.enqueue({ text: 'already pasted', raw: false, enqueued_at: new Date().toISOString(), onSettled: original })
    await f.inbox.flush(async () => ({ action: 'hold_consumed', reason: 'input_pending' }))
    f.fail(); f.inbox.enqueue({ text: 'new control', raw: true, enqueued_at: new Date().toISOString() })
    await f.flush()
    expect(f.inbox.pending).toBe(1); expect(f.inbox.held).toBe(true)
    expect(original).not.toHaveBeenCalled(); expect(f.send).not.toHaveBeenCalled()
  })

  it('rechecks after preparing the complete resume environment and disposes the admitted connection', async () => {
    let fail = () => {}; const dispose = vi.fn(async () => {})
    const f = await fixture({ computerUseEnv: async () => { fail(); return { FIXTURE: 'original' } },
      admitWorkerConnection: async () => ({ env: {}, dispose }) }, true)
    fail = f.fail
    const result = await f.harness.sendToWorker(workerId, 'original continuation', { managerKey: key })
    expect(result).toMatchObject({ status: 'failed', certainty: 'not_delivered' })
    expect(f.resume).not.toHaveBeenCalled(); expect(dispose).toHaveBeenCalledOnce()
    f.recover(); await f.flush(); expect(f.resume).not.toHaveBeenCalled()
    fail = () => {}
    const next = await f.harness.sendToWorker(workerId, 'explicit new continuation', { managerKey: key })
    expect(next.status).toBe('delivered'); expect(f.resume).toHaveBeenCalledOnce()
    expect(f.resume.mock.calls[0][2]?.execution_env).toMatchObject({ FIXTURE: 'original', CRABOT_ACTOR: 'agent' })
  })

  it('uses the newly admitted mode and the original reference for resume, then checks the side question independently', async () => {
    let admin = false
    const f = await fixture({ admitWorkerConnection: async () => ({
      connectionMode: admin ? 'admin_provider' : 'existing_host',
      env: admin ? { CODEX_HOME: 'fixture-home' } : {} as Record<string, string>, dispose: async () => {},
    }) }, true)
    const result = await f.harness.sendToWorker(workerId, 'resume', { managerKey: key })
    expect(result.status).toBe('delivered')
    expect(f.provision).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'existing_host', f.resume.mock.calls[0][0])
    expect(f.resume.mock.calls[0][2]?.connection_mode).toBe('existing_host')
    admin = true
    await f.harness.queryWorker(workerId, 'side question', { managerKey: key })
    expect(f.fork.mock.calls[0][2]).toMatchObject({ connection_mode: 'admin_provider', connection_env: { CODEX_HOME: 'fixture-home' } })
    expect(f.provision).toHaveBeenCalledOnce()
  })

  it('refuses resume provision after asynchronous capability preparation loses protection', async () => {
    let fail = () => {}
    const f = await fixture({ capabilityBundle: async () => { fail(); return { skills: [], mcp_servers: [] } } }, true)
    fail = f.fail
    const result = await f.harness.sendToWorker(workerId, 'original continuation', { managerKey: key })
    expect(result).toMatchObject({ status: 'failed', certainty: 'not_delivered' })
    expect(f.provision).not.toHaveBeenCalled(); expect(f.resume).not.toHaveBeenCalled()
  })

  it('keeps the existing authorization check before preparing resume credentials', async () => {
    const env = vi.fn(async () => ({})); let checks = 0
    const f = await fixture({ computerUseEnv: env }, true)
    const result = await f.harness.sendToWorker(workerId, 'original continuation', { managerKey: key,
      authorize: async () => { if (++checks === 2) throw new Error('CALLER_REVOKED') },
    })
    expect(result.status).toBe('failed'); expect(env).not.toHaveBeenCalled(); expect(f.resume).not.toHaveBeenCalled()
  })

  it('settles a query as not started only when Harness rejects before fork dispatch', async () => {
    let fail = () => {}; const dispose = vi.fn(async () => {})
    const f = await fixture({ admitWorkerConnection: async () => { fail(); return { env: {}, dispose } } }); fail = f.fail
    await expect(f.harness.queryWorker(workerId, 'original side question', { managerKey: key }))
      .rejects.toMatchObject({ reason_code: 'fork_create_failed', certainty: 'not_started' })
    expect(f.fork).not.toHaveBeenCalled(); expect(dispose).toHaveBeenCalledOnce()
    expect((await f.queries.list(workerId))[0]).toMatchObject({ state: 'failed', failure: { certainty: 'not_started' } })
    expect((await f.ledger.findWorker(workerId))?.worker.incarnations).toHaveLength(1)
  })

  it('retains unknown query outcome after entering an adapter which throws a protection-named error', async () => {
    const f = await fixture(); f.fork.mockRejectedValueOnce(new ExecutionProtectionError(new Error('unknown fork result')))
    await expect(f.harness.queryWorker(workerId, 'original side question', { managerKey: key }))
      .rejects.toMatchObject({ certainty: 'unknown' })
    expect(f.fork).toHaveBeenCalledOnce()
  })

  it('does not misclassify an internal refusal propagated back by an entered input adapter', async () => {
    const f = await fixture(); f.fail()
    const refusal = await f.harness.queryWorker(workerId, 'other operation', { managerKey: key }).catch(error => error)
    f.recover(); f.send.mockRejectedValueOnce(refusal)
    const result = await f.harness.sendToWorker(workerId, 'original input', { managerKey: key })
    expect(result).toMatchObject({ status: 'failed', certainty: 'unknown' })
    if (result.status === 'failed') expect(result.reason).toContain('不要自动重投')
    expect(f.send).toHaveBeenCalledOnce()
  })

  it('does not report not started when an entered fork propagates another operation refusal', async () => {
    const f = await fixture(); f.fail()
    const refusal = await f.harness.queryWorker(workerId, 'other operation', { managerKey: key }).catch(error => error)
    f.recover(); f.fork.mockRejectedValueOnce(refusal)
    await expect(f.harness.queryWorker(workerId, 'original side question', { managerKey: key }))
      .rejects.toMatchObject({ certainty: 'unknown' })
    expect(f.fork).toHaveBeenCalledOnce()
  })

  it('preserves accepted input when later adapter metadata raises another operation refusal', async () => {
    const f = await fixture(); f.fail()
    const refusal = await f.harness.queryWorker(workerId, 'other operation', { managerKey: key }).catch(error => error)
    f.recover()
    Object.assign(f.adapter, { takeUpdatedSessionRef: () => { throw refusal } })
    const result = await f.harness.sendToWorker(workerId, 'original input', { managerKey: key })
    expect(result.status).toBe('delivered'); expect(f.send).toHaveBeenCalledOnce()
    expect((await f.deliveries.get(workerId, result.delivery_id))?.state).toBe('delivered')
  })

  it('does not write input after its deadline elapsed during the final protection check', async () => {
    let clock = Date.now(), expire = false
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const f = await fixture({ assertExecutionProtectionReady: async () => { if (expire) clock += 10_000 } })
    const result = await f.harness.sendToWorker(workerId, 'original input', {
      managerKey: key, deadline_at: new Date(clock + 5000).toISOString(), authorize: async () => { expire = true },
    })
    expect(result.status).toBe('failed'); expect(f.send).not.toHaveBeenCalled()
  })

  it('recomputes the query deadline after awaiting the last protection proof', async () => {
    let clock = Date.now(), expire = false
    const f = await fixture({ now: () => new Date(clock).toISOString(),
      computerUseEnv: async () => { expire = true; return {} },
      assertExecutionProtectionReady: async () => { if (expire) clock += 40_000 },
    })
    await expect(f.harness.queryWorker(workerId, 'original question', { managerKey: key }))
      .rejects.toMatchObject({ reason_code: 'fork_establishment_timeout', certainty: 'not_started' })
    expect(f.fork).not.toHaveBeenCalled()
  })

  it('preflights and launches the handoff target with the same admitted login source', async () => {
    const f = await fixture({ admitWorkerConnection: async () => ({ connectionMode: 'existing_host', env: {}, dispose: async () => {} }) }, true)
    const preflightProvision = vi.fn(async () => {}), provision = vi.fn(async () => {})
    const spawn = vi.fn<Parameters<WorkerAdapter['spawn']>, ReturnType<WorkerAdapter['spawn']>>(async spec => ({
      ...f.handle, impl: 'claude-code', session_ref: 'new-session', incarnation_id: spec.incarnation_id,
    }))
    f.adapters.set('claude-code', { ...f.adapter, implId: 'claude-code', preflightProvision, provision, spawn })
    await f.harness.switchWorkerImpl(workerId, 'claude-code')
    expect(preflightProvision).toHaveBeenCalledWith(expect.anything(), expect.anything(), {}, 'existing_host')
    expect(provision).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'existing_host')
    expect(spawn.mock.calls[0][0].connection_mode).toBe('existing_host')
  })

  it('does not stop the old carrier or spawn a handoff target when target preflight loses protection', async () => {
    const f = await fixture(), provision = vi.fn(async () => {}), spawn = vi.fn(async () => f.handle)
    f.adapters.set('claude-code', { ...f.adapter, implId: 'claude-code', provision, spawn,
      preflightProvision: async () => f.fail(),
    })
    await expect(f.harness.switchWorkerImpl(workerId, 'claude-code')).rejects.toThrow('执行保护不可用')
    expect(f.kill).not.toHaveBeenCalled(); expect(provision).not.toHaveBeenCalled(); expect(spawn).not.toHaveBeenCalled()
    expect((await f.ledger.findWorker(workerId))?.worker.incarnations).toHaveLength(1)
  })

  it('settles only the refused branch notification through its original producer receipt', async () => {
    const f = await fixture(), now = new Date().toISOString(), settled = vi.fn(async () => {})
    f.adapters.set('builtin', { ...f.adapter, implId: 'builtin' })
    await f.ledger.upsertWorker(key, workerId, previous => previous && ({ ...previous,
      incarnations: [...previous.incarnations, { ...f.handle, incarnation_id: 'branch-incarnation', seq: 2,
        impl: 'builtin', session_ref: 'branch-session', state: 'idle', workspace: previous.incarnations[0].workspace,
        started_at: now, forked_from: 'original-incarnation', query_id: 'original-query' }],
    }))
    await f.queries.create({ query_id: 'original-query', worker_id: workerId, manager_key: key, question_preview: 'original question',
      created_at: now, updated_at: now, establishment_deadline_at: new Date(Date.now() + 30000).toISOString(),
      state: 'starting', manager_notification: { status: 'not_required' } })
    await f.queries.markRunning(workerId, 'original-query', 2, now)
    f.fail()
    await f.harness.sendToExecutionBranch(workerId, 'branch-incarnation', 'original notification', 'original-delivery', settled)
    expect(f.send).not.toHaveBeenCalled()
    expect(settled).toHaveBeenCalledWith({ status: 'dead_letter', reason: expect.stringContaining('执行保护不可用') })
    expect((await f.queries.get(workerId, 'original-query'))?.state).toBe('running')
    expect((await f.ledger.findWorker(workerId))?.worker.incarnations[0].state).toBe('idle')
  })
})
