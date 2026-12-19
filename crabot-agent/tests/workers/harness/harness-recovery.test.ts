import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  WorkerHarness,
  WorkerHasNoIncarnationError,
  type HarnessDeps,
  type ReconcileReport,
} from '../../../src/workers/harness/harness'
import { LedgerStore } from '../../../src/workers/harness/ledger-store'
import { WorkspaceManager } from '../../../src/workers/harness/workspace-manager'
import {
  type ManagerKey,
  type LedgerWorker,
} from '../../../src/workers/harness/ledger-types'
import type { HarnessEvent } from '../../../src/workers/harness/worker-events'
import { WorkerContextStore } from '../../../src/workers/harness/context-store'
import { BUILTIN_WORKER_PERMISSIONS } from '../../../src/workers/builtin/runtime'
import type {
  WorkerAdapter,
  WorkerImplId,
  WorkerContractState,
  IncarnationHandle,
  IncarnationRef,
  SpawnSpec,
  AdapterCapabilities,
  DetectResult,
} from '../../../src/workers/types'

// ---- FakeAdapter：Task 9 崩溃恢复对账专用桩——只关心 state()，spawn/resume/fork/sendInput
// 均不被 reconcileOnStartup 用到（本文件的台账记录都是直接经 LedgerStore.upsertWorker 手工
// 构造的"进程重启前的现场"，不经过 harness.spawnWorker，避免混入不相关的编排语义）。----

function handleKey(h: { worker_id: string; seq: number }): string {
  return `${h.worker_id}#${h.seq}`
}

class FakeAdapter implements WorkerAdapter {
  readonly implId: WorkerImplId
  readonly stateCalls: IncarnationHandle[] = []
  private readonly states = new Map<string, WorkerContractState>()
  private readonly throwers = new Map<string, Error>()

  constructor(implId: WorkerImplId = 'builtin') {
    this.implId = implId
  }

  /** 编程本次巡检 adapter.state(handle) 应该返回什么。 */
  setState(h: { worker_id: string; seq: number }, state: WorkerContractState): void {
    this.states.set(handleKey(h), state)
  }

  /** 编程本次巡检 adapter.state(handle) 应该抛什么错。 */
  setStateError(h: { worker_id: string; seq: number }, err: Error): void {
    this.throwers.set(handleKey(h), err)
  }

  async detect(): Promise<DetectResult> {
    return { installed: true, activated: true }
  }

  async provision(): Promise<void> {}

  async spawn(_spec: SpawnSpec): Promise<IncarnationHandle> {
    throw new Error('FakeAdapter.spawn: not exercised by harness-recovery tests')
  }

  async resume(_prev: IncarnationRef, _wakeInput: string): Promise<IncarnationHandle> {
    throw new Error('FakeAdapter.resume: not exercised by harness-recovery tests')
  }

  async fork(_prev: IncarnationRef, _forkInput: string): Promise<IncarnationHandle> {
    throw new Error('FakeAdapter.fork: not exercised by harness-recovery tests')
  }

  async sendInput(): Promise<void> {
    throw new Error('FakeAdapter.sendInput: not exercised by harness-recovery tests')
  }

  async readTerminal() {
    return { kind: 'unavailable' as const, unavailable_reason: 'headless_without_text' }
  }

  async state(h: IncarnationHandle): Promise<WorkerContractState> {
    this.stateCalls.push(h)
    const err = this.throwers.get(handleKey(h))
    if (err) throw err
    return this.states.get(handleKey(h)) ?? 'exited'
  }

  async inspectSupervisionActivity(_h: IncarnationHandle, cursor?: { offset: number }) {
    return { kind: 'unknown' as const, next_cursor: cursor ?? { offset: 0 } }
  }

  async kill(_h: IncarnationHandle): Promise<void> {}

  capabilities(): AdapterCapabilities {
    return { fork: false, revive: false, goalMode: false, subagent: false, structuredTrace: false }
  }
}

// ---- 测试夹具 ----

let dataDir: string
let nowValue: number
const events: HarnessEvent[] = []
const harnesses: WorkerHarness[] = []

function now(): string {
  nowValue += 1000
  return new Date(nowValue).toISOString()
}

async function makeHarness(
  overrides: Pick<HarnessDeps, 'onOperationNotification' | 'onIncarnationTerminal' | 'now' | 'isClosing' | 'listWorkerBackground' | 'hasRunningBg'> = {},
): Promise<{ harness: WorkerHarness; ledger: LedgerStore; adaptersMap: Map<WorkerImplId, WorkerAdapter> }> {
  const ledgersDir = join(dataDir, 'ledgers')
  const workspacesRoot = join(dataDir, 'workspaces')
  const workersDir = join(dataDir, 'workers')
  await fs.mkdir(workspacesRoot, { recursive: true })

  const ledger = new LedgerStore(ledgersDir)
  const workspaces = new WorkspaceManager(workspacesRoot)
  const adaptersMap = new Map<WorkerImplId, WorkerAdapter>()
  const deps: HarnessDeps = {
    adapters: adaptersMap,
    defaultImpl: 'builtin',
    ledger,
    workspaces,
    workersDir,
    now: overrides.now ?? now,
    onEvent: (e) => events.push(e),
    ...overrides,
  }
  const harness = new WorkerHarness(deps)
  harnesses.push(harness)
  return { harness, ledger, adaptersMap }
}

/** 直接构造一条"进程重启前留在台账里的现场"，不经过 harness.spawnWorker 的编排语义。 */
function makeWorker(workerId: string, overrides: Partial<LedgerWorker> = {}): LedgerWorker {
  const ts = new Date(nowValue).toISOString()
  return {
    worker_id: workerId,
    task: {
      id: `task-${workerId}`,
      title: '测试任务',
      status: 'running',
      created_at: ts,
    },
    origin: {
      trigger_type: 'message' },
    report_to: { channel_id: 'wechat', session_id: 'sess-1' },
    incarnations: [
      { seq: 1, impl: 'builtin', state: 'running', workspace: '/tmp/ws', session_ref: `ref-${workerId}#1`, started_at: ts },
    ],
    updated_at: ts,
    ...overrides,
  }
}

async function seed(ledger: LedgerStore, managerKey: ManagerKey, worker: LedgerWorker): Promise<void> {
  await ledger.upsertWorker(managerKey, worker.worker_id, () => ({ ...worker, manager_key: managerKey }))
}

async function getWorker(ledger: LedgerStore, workerId: string): Promise<LedgerWorker> {
  const found = await ledger.findWorker(workerId)
  if (!found) throw new Error(`worker not found in test: ${workerId}`)
  return found.worker
}

const DIALOG = `test::friend-1` as ManagerKey

beforeEach(async () => {
  dataDir = await fs.mkdtemp(join(tmpdir(), 'harness-recovery-test-'))
  nowValue = Date.parse('2026-01-01T00:00:00.000Z')
  events.length = 0
  harnesses.length = 0
})

afterEach(async () => {
  for (const harness of harnesses) {
    harness.stopRecoveryNoticeDelivery()
    harness.stopLivenessSweep()
    await Promise.all([...(harness as any).stateChangeTails.values()])
    // Stop settlement can precede notification persistence; drain it before deleting fixture data.
    for (const mutex of (harness as any).controlNotificationMutexes.values()) await mutex.run(async () => {})
  }
  await fs.rm(dataDir, { recursive: true, force: true })
})

describe('WorkerHarness.reconcileOnStartup — 三态判定', () => {
  it('adapter 报 exited 而台账非终态 → 落 failed(ended_reason=crashed) + 事件，归 failed', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    const worker = makeWorker('w-exited', { task: { id: 'task-w-exited', title: '测试任务', status: 'running', created_at: now() } })
    await seed(ledger, DIALOG, worker)
    fake.setState({ worker_id: 'w-exited', seq: 1 }, 'exited')

    const report = await harness.reconcileOnStartup()

    expect(report).toEqual<ReconcileReport>({ revived: [], failed: ['w-exited'], unchanged: [] })
    const after = await getWorker(ledger, 'w-exited')
    expect(after.task.status).toBe('halted')
    expect(after.task.halt?.detail).toBeTruthy()
    expect(after.incarnations[0].state).toBe('exited')
    expect(after.incarnations[0].ended_reason).toBe('crashed')
    expect(after.incarnations[0].ended_at).toBeTruthy()

    // 判死事件已降审计（唤醒由 worker_recovery_required 承载）：读 events.jsonl 而非唤醒面
    const exitedEvents = (await harness.readWorkerEvents('w-exited')).filter((e) => e.kind === 'exited')
    expect(exitedEvents).toHaveLength(1)
    expect(exitedEvents[0].detail?.reason).toBe('crashed')
  })

  it('停止残局(mainline 已 exited(superseded)、task 仍 running)判死 → 无 notice 可建,exited 保留唤醒档', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    // handoff 第 2 步已把源化身落盘 exited(superseded)、task 仍 running，第 3 步 spawn 目标
    // 期间进程重启留下的台账形态（PR #137 review 指出的零唤醒缝隙：notice 创建以
    // "化身尚未 exited" 为条件，此形态建不出 notice，判死事件必须保留唤醒档）。
    const worker = makeWorker('w-handoff-remnant', {
      task: { id: 'task-w-handoff-remnant', title: '测试任务', status: 'running', created_at: now() },
      incarnations: [{
        incarnation_id: 'incarnation-handoff-remnant',
        seq: 1, impl: 'builtin', state: 'exited', ended_reason: 'superseded',
        workspace: '/tmp/ws', session_ref: 'ref-w-handoff-remnant#1', started_at: now(),
      }],
    })
    await seed(ledger, DIALOG, worker)
    fake.setState({ worker_id: 'w-handoff-remnant', seq: 1 }, 'exited')

    const report = await harness.reconcileOnStartup()

    expect(report.failed).toEqual(['w-handoff-remnant'])
    const after = await getWorker(ledger, 'w-handoff-remnant')
    expect(after.task.status).toBe('halted')
    expect(after.task.halt?.halt_reason).toBe('crashed')
    // 化身已是 exited → 建不出 recovery notice……
    expect(after.recovery_notices ?? []).toHaveLength(0)
    // ……因此判死事件必须保留唤醒档（经 onEvent 到达 manager + §9.2 推送），不能只是审计
    const exitedWakes = events.filter((e) => e.worker_id === 'w-handoff-remnant' && e.kind === 'exited')
    expect(exitedWakes).toHaveLength(1)
    expect(exitedWakes[0].detail?.reason).toBe('crashed')
    expect(exitedWakes[0].task_status).toBe('halted')
  })

  it('adapter 报 running 且与台账一致 → 台账保持不动、不发事件，归 revived', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    const worker = makeWorker('w-running')
    await seed(ledger, DIALOG, worker)
    fake.setState({ worker_id: 'w-running', seq: 1 }, 'running')

    const report = await harness.reconcileOnStartup()

    expect(report).toEqual<ReconcileReport>({ revived: ['w-running'], failed: [], unchanged: [] })
    const after = await getWorker(ledger, 'w-running')
    expect(after.task.status).toBe('running')
    expect(after.incarnations[0].state).toBe('running')
    expect(after.updated_at).toBe(worker.updated_at) // 完全没有写盘

    expect(events.filter((e) => e.worker_id === 'w-running')).toHaveLength(0)
  })

  it('启动重建从台账传递稳定 incarnation_id，供 CLI runtime watcher 后续回调核验 control operation', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('claude-code')
    adaptersMap.set('claude-code', fake)
    const worker = makeWorker('w-stable-recovery', {
      incarnations: [{
        incarnation_id: 'incarnation-stable-recovery',
        seq: 1,
        impl: 'claude-code',
        state: 'running',
        workspace: '/tmp/ws',
        session_ref: 'ref-w-stable-recovery#1',
        started_at: now(),
      }],
    })
    await seed(ledger, DIALOG, worker)
    fake.setState({ worker_id: worker.worker_id, seq: 1 }, 'running')

    await expect(harness.reconcileOnStartup()).resolves.toMatchObject({ revived: [worker.worker_id] })

    expect(fake.stateCalls).toEqual([
      expect.objectContaining({
        worker_id: worker.worker_id,
        incarnation_id: 'incarnation-stable-recovery',
        seq: 1,
        impl: 'claude-code',
      }),
    ])
  })

  it('无化身的 agent 自执行 system task → 不调用 adapter，重启后标 failed 并发事件', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    const worker = makeWorker('w-maintenance', {
      task: {
        id: 'task-w-maintenance',
        type: 'memory_maintenance',
        title: '记忆维护',
        status: 'running',
        created_at: now(),
      },
      origin: {
      trigger_type: 'system' },
      incarnations: [],
    })
    await seed(ledger, DIALOG, worker)

    const report = await harness.reconcileOnStartup()

    expect(report).toEqual<ReconcileReport>({ revived: [], failed: ['w-maintenance'], unchanged: [] })
    expect(fake.stateCalls).toHaveLength(0)
    const after = await getWorker(ledger, 'w-maintenance')
    expect(after.task.status).toBe('closed')
    expect(after.task.closed?.note).toBe('agent restart: execution context lost for agent-native system task')
    expect(after.incarnations).toEqual([])
    const taskEvents = events.filter((e) => e.worker_id === 'w-maintenance')
    expect(taskEvents).toHaveLength(1)
    expect(taskEvents[0]).toMatchObject({
      seq: 0,
      kind: 'exited',
      task_status: 'closed',
      detail: { reason: 'crashed', message: 'agent restart: execution context lost for agent-native system task' },
    })
  })

  it('adapter 报 idle 且台账化身 state=running(无矛盾) → 台账保持不动、不发事件(冷探测观察值不覆盖台账)，归 revived', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    const worker = makeWorker('w-idle')
    await seed(ledger, DIALOG, worker)
    fake.setState({ worker_id: 'w-idle', seq: 1 }, 'idle')

    const report = await harness.reconcileOnStartup()

    expect(report).toEqual<ReconcileReport>({ revived: ['w-idle'], failed: [], unchanged: [] })
    const after = await getWorker(ledger, 'w-idle')
    expect(after.task.status).toBe('running')
    expect(after.incarnations[0].state).toBe('running')

    expect(events.filter((e) => e.worker_id === 'w-idle')).toHaveLength(0)
  })

  it('启动对账只探测 running 与 pending 责任目标，idle/halted builtin 不探测也不 rehydrate', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    const running = makeWorker('w-startup-running')
    const idle = makeWorker('w-startup-idle', {
      task: { id: 'task-w-startup-idle', title: '测试任务', status: 'halted', created_at: now(), halt: { halted_at: now(), halt_reason: 'turn_end' } },
      incarnations: [{ seq: 1, impl: 'builtin', state: 'idle', workspace: '/tmp/ws', session_ref: 'ref-w-startup-idle#1', started_at: now() }],
    })
    const exited = makeWorker('w-startup-exited', {
      task: { id: 'task-w-startup-exited', title: '测试任务', status: 'halted', created_at: now(), halt: { halted_at: now(), halt_reason: 'turn_end' } },
      incarnations: [{ seq: 1, impl: 'builtin', state: 'exited', ended_reason: 'completed', workspace: '/tmp/ws', session_ref: 'ref-w-startup-exited#1', started_at: now() }],
    })
    for (const worker of [running, idle, exited]) await seed(ledger, DIALOG, worker)
    fake.setState({ worker_id: running.worker_id, seq: 1 }, 'running')
    fake.setState({ worker_id: idle.worker_id, seq: 1 }, 'idle')
    fake.setState({ worker_id: exited.worker_id, seq: 1 }, 'exited')
    const state = vi.spyOn(fake, 'state')

    const report = await harness.reconcileOnStartup()

    expect(report.revived).toEqual([running.worker_id])
    expect(report.failed).toEqual([])
    expect(report.unchanged.sort()).toEqual([exited.worker_id, idle.worker_id].sort())
    expect(state.mock.calls.map(([handle]) => handle.worker_id)).toEqual([running.worker_id])
    expect((await getWorker(ledger, idle.worker_id)).task.status).toBe('halted')
    expect((await getWorker(ledger, exited.worker_id)).task.status).toBe('halted')
  })

  it('台账化身 state=exited 但 adapter 报活(内部矛盾) → 矛盾修复为 running，发 state_changed(source=reconcile)，归 revived', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    const worker = makeWorker('w-resurrected', {
      incarnations: [{ seq: 1, impl: 'builtin', state: 'exited', workspace: '/tmp/ws', session_ref: 'ref-w-resurrected#1', started_at: now() }],
    })
    await seed(ledger, DIALOG, worker)
    fake.setState({ worker_id: 'w-resurrected', seq: 1 }, 'running')

    const report = await harness.reconcileOnStartup()

    expect(report).toEqual<ReconcileReport>({ revived: ['w-resurrected'], failed: [], unchanged: [] })
    const after = await getWorker(ledger, 'w-resurrected')
    expect(after.task.status).toBe('running') // task.status 保持，只修复化身 state 的矛盾
    expect(after.incarnations[0].state).toBe('running')

    const stateEvents = events.filter((e) => e.kind === 'state_changed' && e.worker_id === 'w-resurrected')
    expect(stateEvents).toHaveLength(1)
    expect(stateEvents[0].detail).toMatchObject({ to: 'running', source: 'reconcile', execution: { state: 'running', reasons: ['mainline_running'] } })
  })

  it('主线化身的 impl 没有注册 adapter(已禁用/未安装) → 落 failed(crashed)，detail 记原因，不调用任何 adapter.state()', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    // 只注册 builtin，worker 的主线化身是 codex —— adapters.get('codex') 落空。
    const builtinFake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', builtinFake)
    const worker = makeWorker('w-no-adapter', {
      incarnations: [{ seq: 1, impl: 'codex', state: 'running', workspace: '/tmp/ws', session_ref: 'ref-w-no-adapter#1', started_at: now() }],
    })
    await seed(ledger, DIALOG, worker)

    const report = await harness.reconcileOnStartup()

    expect(report).toEqual<ReconcileReport>({ revived: [], failed: ['w-no-adapter'], unchanged: [] })
    const after = await getWorker(ledger, 'w-no-adapter')
    expect(after.task.status).toBe('halted')
    expect(after.incarnations[0].ended_reason).toBe('crashed')
    const exitedEvents = (await harness.readWorkerEvents('w-no-adapter')).filter((e) => e.kind === 'exited')
    expect(exitedEvents[0].detail?.message).toContain('codex')
    expect(builtinFake.stateCalls).toHaveLength(0) // 不存在的 impl，不该错调到别的 adapter 上
  })

  it('adapter.state() 抛错 → 视为不可判定，落 failed(crashed)，detail 记错误信息，不中断整轮对账（其余 worker 仍被正常处理）', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    const throwingWorker = makeWorker('w-throws')
    const okWorker = makeWorker('w-ok')
    await seed(ledger, DIALOG, throwingWorker)
    await seed(ledger, DIALOG, okWorker)
    fake.setStateError({ worker_id: 'w-throws', seq: 1 }, new Error('tmux pane 探测失败：session 不存在'))
    fake.setState({ worker_id: 'w-ok', seq: 1 }, 'running')

    const report = await harness.reconcileOnStartup()

    expect(report.failed).toEqual(['w-throws'])
    expect(report.revived).toEqual(['w-ok']) // 另一个 worker 没有被这次异常连累，正常判定

    const after = await getWorker(ledger, 'w-throws')
    expect(after.task.status).toBe('halted')
    expect(after.incarnations[0].ended_reason).toBe('crashed')
    const exitedEvents = (await harness.readWorkerEvents('w-throws')).filter((e) => e.kind === 'exited')
    expect(exitedEvents[0].detail?.message).toContain('tmux pane 探测失败')
  })
})

describe('WorkerHarness empty-incarnation domain errors', () => {
  it('worker-only operations reject a system task with a stable domain error', async () => {
    const { harness, ledger } = await makeHarness()
    const worker = makeWorker('w-system-only', {
      task: {
        id: 'task-w-system-only',
        type: 'memory_maintenance',
        title: '记忆维护',
        status: 'running',
        created_at: now(),
      },
      origin: {
      trigger_type: 'system' },
      incarnations: [],
    })
    await seed(ledger, DIALOG, worker)

    const operations = [
      () => harness.sendToWorker('w-system-only', 'input'),
      () => harness.getWorkerTerminal('w-system-only'),
      () => harness.getWorkerTerminal('w-system-only', { seq: 1 }),
      () => harness.switchWorkerImpl('w-system-only', 'builtin'),
      () => harness.killWorker('w-system-only'),
      () => harness.queryWorker('w-system-only', 'status?'),
    ]

    for (const operation of operations) {
      await expect(operation()).rejects.toBeInstanceOf(WorkerHasNoIncarnationError)
    }
  })
})

describe('WorkerHarness.reconcileOnStartup — 终态 worker 不被触碰', () => {
  it('台账已是终态(completed/failed/cancelled) → 不调用 adapter.state()，不发事件，归 unchanged', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)

    const completed = makeWorker('w-completed', {
      task: { id: 'task-w-completed', title: '测试任务', status: 'closed', created_at: now() },
      incarnations: [{ seq: 1, impl: 'builtin', state: 'exited', workspace: '/tmp/ws', session_ref: 'ref#1', started_at: now(), ended_at: now(), ended_reason: 'completed' }],
    })
    const failedAlready = makeWorker('w-failed-already', {
      task: { id: 'task-w-failed-already', title: '测试任务', status: 'closed', created_at: now(), closed: { at: now(), by: 'migration', note: 'failed: boom' } },
      incarnations: [{ seq: 1, impl: 'builtin', state: 'exited', workspace: '/tmp/ws', session_ref: 'ref#1', started_at: now(), ended_at: now(), ended_reason: 'failed' }],
    })
    const cancelled = makeWorker('w-cancelled', {
      task: { id: 'task-w-cancelled', title: '测试任务', status: 'closed', created_at: now() },
      incarnations: [{ seq: 1, impl: 'builtin', state: 'exited', workspace: '/tmp/ws', session_ref: 'ref#1', started_at: now(), ended_at: now(), ended_reason: 'killed' }],
    })
    await seed(ledger, DIALOG, completed)
    await seed(ledger, DIALOG, failedAlready)
    await seed(ledger, DIALOG, cancelled)

    const report = await harness.reconcileOnStartup()

    expect(report.unchanged.sort()).toEqual(['w-cancelled', 'w-completed', 'w-failed-already'])
    expect(report.revived).toEqual([])
    expect(report.failed).toEqual([])
    expect(fake.stateCalls).toHaveLength(0)
    expect(events).toHaveLength(0)
  })
})

describe('WorkerHarness.reconcileOnStartup — 报告分类 + 跨对话对象', () => {
  it('私聊与群聊两个对话对象下的 worker 混合 revived/failed/unchanged，一次调用全部正确分类', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)

    const group = `wechat::group-1` as ManagerKey
    await seed(ledger, DIALOG, makeWorker('priv-alive'))
    await seed(ledger, DIALOG, makeWorker('priv-dead'))
    await seed(
      ledger,
      group,
      makeWorker('group-done', {
        task: { id: 'task-group-done', title: '测试任务', status: 'closed', created_at: now() },
        incarnations: [{ seq: 1, impl: 'builtin', state: 'exited', workspace: '/tmp/ws', session_ref: 'ref#1', started_at: now(), ended_at: now(), ended_reason: 'completed' }],
      })
    )
    fake.setState({ worker_id: 'priv-alive', seq: 1 }, 'running')
    fake.setState({ worker_id: 'priv-dead', seq: 1 }, 'exited')

    const report = await harness.reconcileOnStartup()

    expect(report.revived).toEqual(['priv-alive'])
    expect(report.failed).toEqual(['priv-dead'])
    expect(report.unchanged).toEqual(['group-done'])
  })
})

describe('WorkerHarness.reconcileOnStartup — 幂等', () => {
  it('重复调用不重复判死、不重复发事件：第二次调用时前一轮判死的 worker 已是终态 → 归 unchanged', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    const worker = makeWorker('w-repeat')
    await seed(ledger, DIALOG, worker)
    fake.setState({ worker_id: 'w-repeat', seq: 1 }, 'exited')

    const first = await harness.reconcileOnStartup()
    expect(first).toEqual<ReconcileReport>({ revived: [], failed: ['w-repeat'], unchanged: [] })
    const afterFirst = await getWorker(ledger, 'w-repeat')
    expect(afterFirst.task.status).toBe('halted')
    // 判死事件已降审计：读 events.jsonl 而非唤醒面
    const eventsAfterFirst = (await harness.readWorkerEvents('w-repeat')).filter((e) => e.kind === 'exited')
    expect(eventsAfterFirst).toHaveLength(1)

    const second = await harness.reconcileOnStartup()
    expect(second).toEqual<ReconcileReport>({ revived: [], failed: [], unchanged: ['w-repeat'] })
    // adapter.state() 完全不会再被这个已终态 worker 调用第二次。
    expect(fake.stateCalls.filter((h) => h.worker_id === 'w-repeat')).toHaveLength(1)
    // 没有产生第二条事件。
    expect((await harness.readWorkerEvents('w-repeat')).filter((e) => e.kind === 'exited')).toHaveLength(1)
    const afterSecond = await getWorker(ledger, 'w-repeat')
    expect(afterSecond).toEqual(afterFirst) // 台账没有被第二次改写
  })
})

describe('WorkerHarness restart recovery notices', () => {
  it('首次主线 crash 原子落 pending notice；未消费按退避重试，消费后停止', async () => {
    let shouldConsume = false
    let instant = Date.parse('2026-02-01T00:00:00.000Z')
    const delivered: HarnessEvent[] = []
    const { harness, ledger, adaptersMap } = await makeHarness({
      now: () => new Date(instant).toISOString(),
      onOperationNotification: async (_managerKey, event) => {
        delivered.push(event)
        return { consumed: shouldConsume }
      },
    })
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    await seed(ledger, DIALOG, makeWorker('w-recovery-notice'))
    fake.setState({ worker_id: 'w-recovery-notice', seq: 1 }, 'exited')

    await harness.reconcileOnStartup()
    const crashed = await getWorker(ledger, 'w-recovery-notice')
    expect(crashed.task.status).toBe('halted')
    expect(crashed.recovery_notices).toEqual([expect.objectContaining({
      incarnation_id: crashed.incarnations[0].incarnation_id,
      status: 'pending',
      attempts: 0,
    })])

    await harness.reconcileOnStartup()
    expect((await getWorker(ledger, 'w-recovery-notice')).recovery_notices).toHaveLength(1)

    for (const [index, delay] of [30_000, 60_000, 120_000, 300_000, 300_000].entries()) {
      await harness.reconcileRecoveryNoticesOnStartup()
      expect(delivered).toHaveLength(index + 1)
      expect(delivered[index]).toMatchObject({
        kind: 'worker_recovery_required',
        worker_id: 'w-recovery-notice',
        // 一次崩溃对 manager 的唯一唤醒：必须携带落账后 task_status（唤醒面 exited 已降审计）
        task_status: 'halted',
        detail: expect.objectContaining({ notice_id: crashed.recovery_notices?.[0].notice_id }),
      })
      const pending = (await getWorker(ledger, 'w-recovery-notice')).recovery_notices?.[0]
      expect(pending).toMatchObject({ status: 'pending', attempts: index + 1 })
      expect(pending?.retry_after_at).toBe(new Date(instant + delay).toISOString())
      instant = Date.parse(pending!.retry_after_at!)
    }

    instant -= 1
    await harness.reconcileRecoveryNoticesOnStartup()
    expect(delivered).toHaveLength(5)

    shouldConsume = true
    instant += 1
    await harness.reconcileRecoveryNoticesOnStartup()
    expect(delivered).toHaveLength(6)
    expect((await getWorker(ledger, 'w-recovery-notice')).recovery_notices?.[0]).toMatchObject({
      status: 'consumed',
      consumed_at: expect.any(String),
    })
  })

  it('投递前校验：notice 到期时 task 已被 manager 处置(非 crash 停摆) → 直接标 consumed，不拿过期事实唤醒', async () => {
    const delivered: HarnessEvent[] = []
    const { harness, ledger, adaptersMap } = await makeHarness({
      onOperationNotification: async (_managerKey, event) => {
        delivered.push(event)
        return { consumed: true }
      },
    })
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    await seed(ledger, DIALOG, makeWorker('w-stale-notice'))
    fake.setState({ worker_id: 'w-stale-notice', seq: 1 }, 'exited')
    await harness.reconcileOnStartup()
    expect((await getWorker(ledger, 'w-stale-notice')).recovery_notices).toHaveLength(1)

    // manager 在通知投递前已经处置：停止落定 closed（续办回 running 同理不再 crash 停摆）
    await harness.killWorker('w-stale-notice')
    expect((await getWorker(ledger, 'w-stale-notice')).task.status).toBe('closed')

    await harness.reconcileRecoveryNoticesOnStartup()

    // 不投递过期事实；notice 被处置动作本身视为已消费
    expect(delivered.filter((e) => e.kind === 'worker_recovery_required')).toEqual([])
    expect((await getWorker(ledger, 'w-stale-notice')).recovery_notices?.[0]).toMatchObject({
      status: 'consumed',
      consumed_at: expect.any(String),
    })
  })

  it.each([
    { name: '已结束中断 child', type: 'agent', status: 'stalled', end: '2026-01-01T00:00:00.000Z', pending: false, halted: true },
    { name: '已结束 completed child', type: 'agent', status: 'completed', end: '2026-01-01T00:00:00.000Z', pending: false, halted: true },
    { name: '未知 Shell', type: 'shell', status: 'stalled', end: '2026-01-01T00:00:00.000Z', pending: false, halted: false },
    { name: '缺少结束时间 child', type: 'agent', status: 'stalled', end: null, pending: false, halted: false },
    { name: '非法结束时间 child', type: 'agent', status: 'stalled', end: 'invalid', pending: false, halted: false },
    { name: '缺少类型的历史记录', type: undefined, status: 'stalled', end: '2026-01-01T00:00:00.000Z', pending: false, halted: false },
    { name: '真实运行 child', type: 'agent', status: 'running', end: null, pending: false, halted: false },
    { name: '中断 child 通知未结算', type: 'agent', status: 'stalled', end: '2026-01-01T00:00:00.000Z', pending: true, halted: false },
  ] as const)('关闭 crash 后恢复通知不丢失：$name', async ({ type, status, end, pending, halted }) => {
    let closing = true
    const route = vi.fn(async () => ({ consumed: true }))
    const terminal = vi.fn()
    const { harness, ledger, adaptersMap } = await makeHarness({
      isClosing: () => closing, onOperationNotification: route, onIncarnationTerminal: terminal,
      hasRunningBg: async () => status === 'running' || pending,
      listWorkerBackground: async () => [{ entity_id: 'agent_old', type, status, ended_at: end }],
    })
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    harness.stopRecoveryNoticeDelivery()
    await seed(ledger, DIALOG, makeWorker('w-shutdown-history'))
    const worker = await getWorker(ledger, 'w-shutdown-history')
    const incarnation = worker.incarnations[0]
    harness.handleStateChange({ worker_id: worker.worker_id, incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq, impl: 'builtin', session_ref: incarnation.session_ref }, 'exited', { endReason: 'crashed' })
    await vi.waitFor(() => expect(terminal).toHaveBeenCalledOnce())
    const stopped = await getWorker(ledger, worker.worker_id)
    expect(stopped.incarnations[0]).toMatchObject({ state: 'exited', ended_reason: 'crashed' })
    expect(stopped.task.status).toBe(halted ? 'halted' : 'running')
    expect(stopped.recovery_notices?.[0]).toMatchObject({ status: 'pending', attempts: 0 })
    expect(route).not.toHaveBeenCalled()
    if (halted) expect(stopped.incarnations[0].stop_evidence?.background).toEqual([
      { entity_id: 'agent_old', ended_at: end },
    ])

    closing = false
    const restarted = await makeHarness({
      onOperationNotification: route,
      hasRunningBg: async () => status === 'running' || pending,
      listWorkerBackground: async () => [{ entity_id: 'agent_old', type, status, ended_at: end }],
    })
    restarted.adaptersMap.set('builtin', fake)
    await restarted.harness.reconcileOnStartup()
    await restarted.harness.reconcileRecoveryNoticesOnStartup()
    const after = await getWorker(restarted.ledger, worker.worker_id)
    expect(route).toHaveBeenCalledTimes(halted ? 1 : 0)
    expect(after.recovery_notices?.[0]?.status).toBe(halted ? 'consumed' : 'pending')
    if (!halted) expect(after.recovery_notices?.[0]).toMatchObject({ attempts: 1, retry_after_at: expect.any(String) })
    restarted.harness.stopRecoveryNoticeDelivery()
  })

  it('同一 crashed 化身的 running 矛盾不能被当成主控已处置，纠正事实后仍可投递', async () => {
    let instant = Date.parse('2026-01-01T00:10:00Z')
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, ledger, adaptersMap } = await makeHarness({
      now: () => new Date(instant).toISOString(), onOperationNotification: route,
    })
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    await seed(ledger, DIALOG, makeWorker('w-inconsistent-crash'))
    await harness.reconcileOnStartup()
    const crashed = await getWorker(ledger, 'w-inconsistent-crash')
    await ledger.upsertWorker(DIALOG, crashed.worker_id, prev => prev && ({ ...prev,
      task: { id: prev.task.id, title: prev.task.title, status: 'running', created_at: prev.task.created_at },
    }))
    await harness.reconcileRecoveryNoticesOnStartup()
    expect(route).not.toHaveBeenCalled()
    const retained = (await getWorker(ledger, crashed.worker_id)).recovery_notices?.[0]
    expect(retained).toMatchObject({ status: 'pending', attempts: 1 })
    await ledger.upsertWorker(DIALOG, crashed.worker_id, prev => prev && ({ ...prev, task: crashed.task }))
    instant = Date.parse(retained!.retry_after_at!)
    await harness.reconcileRecoveryNoticesOnStartup()
    expect(route).toHaveBeenCalledOnce()
    expect((await getWorker(ledger, crashed.worker_id)).recovery_notices?.[0]?.status).toBe('consumed')
    harness.stopRecoveryNoticeDelivery()
  })

  it.each(['running', 'idle', 'unknown'] as const)('同一化身必须确认恢复，unknown 不消费通知：%s', async state => {
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, ledger } = await makeHarness({ onOperationNotification: route })
    await seed(ledger, DIALOG, makeWorker('w-carrier-status'))
    await harness.reconcileOnStartup()
    await ledger.upsertWorker(DIALOG, 'w-carrier-status', prev => prev && ({ ...prev,
      task: { ...prev.task, status: 'running', halt: undefined },
      incarnations: [{ ...prev.incarnations[0], state }],
    }))
    await harness.reconcileRecoveryNoticesOnStartup()
    expect(route).not.toHaveBeenCalled()
    const notice = (await getWorker(ledger, 'w-carrier-status')).recovery_notices?.[0]
    expect(notice?.status).toBe(state === 'unknown' ? 'pending' : 'consumed')
    if (state === 'unknown') expect(notice).toMatchObject({ attempts: 1, retry_after_at: expect.any(String) })
    harness.stopRecoveryNoticeDelivery()
  })

  it.each(['running', 'halted'] as const)('通知对应旧化身，主控已换到新主线：%s', async status => {
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, ledger } = await makeHarness({ onOperationNotification: route })
    await seed(ledger, DIALOG, makeWorker('w-new-mainline'))
    await harness.reconcileOnStartup()
    const crashed = await getWorker(ledger, 'w-new-mainline')
    await ledger.upsertWorker(DIALOG, crashed.worker_id, prev => prev && ({ ...prev,
      task: status === 'halted' ? crashed.task : { ...prev.task, status: 'running', halt: undefined },
      incarnations: [...prev.incarnations, { ...prev.incarnations[0], incarnation_id: 'new-mainline', seq: 2,
        state: status === 'running' ? 'running' : 'exited', started_at: now() }],
    }))
    await harness.reconcileRecoveryNoticesOnStartup()
    expect(route).not.toHaveBeenCalled()
    expect((await getWorker(ledger, crashed.worker_id)).recovery_notices?.[0]?.status).toBe('consumed')
  })

  it('没有 recovery_notices 的历史 crashed worker 不会被扫描或唤醒', async () => {
    const delivered: HarnessEvent[] = []
    const { harness, ledger } = await makeHarness({
      onOperationNotification: async (_managerKey, event) => {
        delivered.push(event)
        return { consumed: true }
      },
    })
    await seed(ledger, DIALOG, makeWorker('w-historical-crash', {
      task: { id: 'task-w-historical-crash', title: '历史失败', status: 'closed', created_at: now() },
      incarnations: [{
        seq: 1,
        impl: 'builtin',
        state: 'exited',
        workspace: '/tmp/ws',
        session_ref: 'historic-session',
        started_at: now(),
        ended_at: now(),
        ended_reason: 'crashed',
      }],
    }))

    await harness.reconcileRecoveryNoticesOnStartup()
    expect(delivered).toEqual([])
  })

  it('通知 route 与 shutdown 交叠时不确认消费，留给下次启动重投', async () => {
    let closing = false
    let releaseRoute!: () => void
    const routeGate = new Promise<void>((resolve) => { releaseRoute = resolve })
    const route = vi.fn(async () => {
      await routeGate
      return { consumed: true }
    })
    const { harness, ledger, adaptersMap } = await makeHarness({
      isClosing: () => closing,
      onOperationNotification: route,
    })
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    await seed(ledger, DIALOG, makeWorker('w-notice-shutdown-race'))
    fake.setState({ worker_id: 'w-notice-shutdown-race', seq: 1 }, 'exited')
    await harness.reconcileOnStartup()

    const delivery = harness.reconcileRecoveryNoticesOnStartup()
    await vi.waitFor(() => expect(route).toHaveBeenCalledOnce())
    closing = true
    releaseRoute()
    await delivery

    expect((await getWorker(ledger, 'w-notice-shutdown-race')).recovery_notices?.[0]).toMatchObject({
      status: 'pending',
      attempts: 0,
    })
  })

  it('运行期主线回调以 crashed 结束时同样创建 recovery notice', async () => {
    const { harness, ledger } = await makeHarness()
    await seed(ledger, DIALOG, makeWorker('w-runtime-crash'))
    const worker = await getWorker(ledger, 'w-runtime-crash')
    const incarnation = worker.incarnations[0]

    harness.handleStateChange({
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin',
      session_ref: incarnation.session_ref,
    }, 'exited', { endReason: 'crashed' })

    await vi.waitFor(async () => {
      expect((await getWorker(ledger, worker.worker_id)).recovery_notices).toHaveLength(1)
    })
    expect((await getWorker(ledger, worker.worker_id)).recovery_notices?.[0]).toMatchObject({
      incarnation_id: incarnation.incarnation_id,
      status: 'pending',
    })
  })

  it('运行期 crash 不等待其他 worker 卡住的恢复通知投递，仍立即收割本化身', async () => {
    let releaseRoute!: () => void
    const routeGate = new Promise<void>((resolve) => { releaseRoute = resolve })
    const terminals: IncarnationHandle[] = []
    const route = vi.fn(async (_managerKey: ManagerKey, event: HarnessEvent) => {
      if (event.worker_id === 'w-blocking-notice') await routeGate
      return { consumed: true }
    })
    const { harness, ledger, adaptersMap } = await makeHarness({
      onOperationNotification: route,
      onIncarnationTerminal: (handle) => terminals.push(handle),
    })
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    await seed(ledger, DIALOG, makeWorker('w-blocking-notice'))
    fake.setState({ worker_id: 'w-blocking-notice', seq: 1 }, 'exited')
    await harness.reconcileOnStartup()

    await seed(ledger, DIALOG, makeWorker('w-runtime-crash-blocked'))
    const crashed = await getWorker(ledger, 'w-runtime-crash-blocked')
    const incarnation = crashed.incarnations[0]
    harness.handleStateChange({
      worker_id: crashed.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: incarnation.impl,
      session_ref: incarnation.session_ref,
    }, 'exited', { endReason: 'crashed' })

    try {
      await vi.waitFor(() => expect(route).toHaveBeenCalledWith(
        DIALOG,
        expect.objectContaining({ worker_id: 'w-blocking-notice', kind: 'worker_recovery_required' }),
      ))
      await vi.waitFor(() => expect(terminals).toContainEqual(expect.objectContaining({
        worker_id: crashed.worker_id,
        incarnation_id: incarnation.incarnation_id,
      })))
    } finally {
      releaseRoute()
    }
    await vi.waitFor(async () => {
      expect((await getWorker(ledger, 'w-blocking-notice')).recovery_notices?.[0]?.status).toBe('consumed')
      expect((await getWorker(ledger, crashed.worker_id)).recovery_notices?.[0]?.status).toBe('consumed')
    })
  })
})

/**
 * `HarnessEvent.task_status` —— 对账路径上的两个 task 级迁移点
 * (markCrashed 的 `exited`、realignAliveIncarnation 的 `state_changed`)必须自带落账后的
 * 状态。markCrashed 已降审计（唤醒由 worker_recovery_required 承载），这里读 events.jsonl
 * 验证审计事件仍自带状态；realignAliveIncarnation 仍在唤醒面。分类总表见 harness.ts
 * `appendEvent` 注释。
 */
describe('HarnessEvent.task_status —— reconcileOnStartup 的迁移点', () => {
  it('判死(markCrashed)的 exited 审计事件带 halted', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    await seed(ledger, DIALOG, makeWorker('w-crash'))
    fake.setState({ worker_id: 'w-crash', seq: 1 }, 'exited')

    await harness.reconcileOnStartup()

    const exited = (await harness.readWorkerEvents('w-crash')).filter((e) => e.kind === 'exited')
    expect(exited).toHaveLength(1)
    expect(exited[0].task_status).toBe('halted')
    expect(exited[0].task_status).toBe((await getWorker(ledger, 'w-crash')).task.status)
  })

  it('矛盾修复(realignAliveIncarnation)的 state_changed 事件带落账后的 task 状态；无矛盾时不发事件', async () => {
    const { harness, ledger, adaptersMap } = await makeHarness()
    const fake = new FakeAdapter('builtin')
    adaptersMap.set('builtin', fake)
    await seed(ledger, DIALOG, makeWorker('w-realign'))
    fake.setState({ worker_id: 'w-realign', seq: 1 }, 'idle')

    await harness.reconcileOnStartup()

    // 台账化身 state=running 与 idle 无矛盾 → 存活分支不再写台账、不发事件。
    expect(events.filter((e) => e.kind === 'state_changed' && e.worker_id === 'w-realign')).toHaveLength(0)
  })
})

describe('WorkerHarness Agent CLI execution authorization', () => {
  it('主线与 query fork 同权绑定各自 exact incarnation，并在化身退出或任务关闭后失效', async () => {
    const { harness, ledger } = await makeHarness()
    const workerId = 'w-agent-cli'
    const mainId = 'inc-main'
    const forkId = 'inc-query'
    await seed(ledger, DIALOG, makeWorker(workerId, {
      incarnations: [
        { incarnation_id: mainId, seq: 1, impl: 'builtin', state: 'running', workspace: '/tmp/ws', session_ref: 'main', started_at: now() },
        {
          incarnation_id: forkId, seq: 2, impl: 'builtin', state: 'idle', workspace: '/tmp/ws', session_ref: 'query',
          started_at: now(), forked_from: mainId, query_id: 'query-1',
        },
      ],
    }))
    await new WorkerContextStore(join(dataDir, 'workers')).write(workerId, {
      principal_permissions: {
        ...BUILTIN_WORKER_PERMISSIONS,
        cli_access: { ...BUILTIN_WORKER_PERMISSIONS.cli_access, schedule: 'write' },
      },
    })

    const main = await harness.authorizeAgentCliExecution(
      { kind: 'worker', worker_id: workerId, incarnation_id: mainId }, 'schedule',
    )
    const fork = await harness.authorizeAgentCliExecution(
      { kind: 'worker', worker_id: workerId, incarnation_id: forkId }, 'schedule',
    )
    expect(main).toEqual({ valid: true, cli_access: 'write', shell: true })
    expect(fork).toEqual(main)

    await ledger.upsertWorker(DIALOG, workerId, (current) => ({
      ...current!,
      incarnations: current!.incarnations.map((item) => item.incarnation_id === forkId
        ? { ...item, state: 'exited' as const, ended_at: now(), ended_reason: 'completed' as const }
        : item),
    }))
    await expect(harness.authorizeAgentCliExecution(
      { kind: 'worker', worker_id: workerId, incarnation_id: forkId }, 'schedule',
    )).rejects.toThrow('FORBIDDEN')
    await expect(harness.authorizeAgentCliExecution(
      { kind: 'worker', worker_id: workerId, incarnation_id: mainId }, 'schedule',
    )).resolves.toEqual(main)

    await ledger.upsertWorker(DIALOG, workerId, (current) => ({
      ...current!, task: { ...current!.task, status: 'closed' as const },
    }))
    await expect(harness.authorizeAgentCliExecution(
      { kind: 'worker', worker_id: workerId, incarnation_id: mainId }, 'schedule',
    )).rejects.toThrow('FORBIDDEN')
  })
})
