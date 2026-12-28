import { BUILTIN_WORKER_PERMISSIONS } from '../../../src/workers/builtin/runtime.js'
import * as executionProtection from '../../../src/engine/execution-protection.js'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { promises as fs } from 'fs'
import { tmpdir } from 'os'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { join } from 'path'
import { INPUT_DELIVERY_TIMEOUT_MS, WorkerHarness, WorkerNotFoundError, TaskCancelledError, type HarnessDeps, type SpawnWorkerParams } from '../../../src/workers/harness/harness'
import { LedgerStore } from '../../../src/workers/harness/ledger-store'
import { WorkspaceManager } from '../../../src/workers/harness/workspace-manager'
import { NativeActivityStore, QUIET_SUPERVISION_MS } from '../../../src/workers/harness/native-activity-store'
import { WorkerTurnStore } from '../../../src/workers/harness/worker-turn-store'
import { WorkspaceGitInspector } from '../../../src/workers/harness/workspace-git-inspector'
import { captureLegacyWorkspaceExecutions } from '../../../src/workers/harness/workspace-legacy-executions'
import { DailyReflectionEvidence } from '../../../src/manager/daily-reflection-evidence'
import { ManagerSessionStore } from '../../../src/manager/session-store'
import type { DailyReflectionState } from '../../../src/manager/daily-reflection-types'
import type { LegacyIncarnation } from '../../../src/workers/harness/ledger-types'
import {
  WorkerEventLog,
  type ActivityContextAdmissionReceipt,
  type HarnessEvent,
} from '../../../src/workers/harness/worker-events'
import { QueryReceiptStore } from '../../../src/workers/harness/query-receipt-store'
import { WorkerControlOperationStore } from '../../../src/workers/harness/worker-control-operation-store'
import { CliInputStallError, QueryEstablishmentError } from '../../../src/workers/errors'
import type {
  WorkerAdapter,
  WorkerImplId,
  WorkerContractState,
  IncarnationHandle,
  IncarnationRef,
  IncarnationEndReason,
  StateChangeReport,
  SpawnSpec,
  Workspace,
  CapabilityBundle,
  AdapterCapabilities,
  InitialInputResult,
  ForkOptions,
  NormalizedTraceEvent,
  SendInputOptions,
  WorkerUiResponse,
} from '../../../src/workers/types'

// ---- FakeAdapter:实现 WorkerAdapter 契约的可编程桩,不碰 tmux/LLM ----

function handleKey(h: IncarnationHandle): string {
  return `${h.worker_id}#${h.seq}`
}

function terminal(text: string) {
  return { kind: 'live_terminal' as const, text, captured_at: '2026-08-19T00:00:00.000Z' }
}

const UI_ACTIONS = [
  { action_id: 'confirm', kind: 'keys' as const, keys: ['Enter'] as const },
  { action_id: 'cancel', kind: 'keys' as const, keys: ['Escape'] as const },
]

interface FakeAdapterOpts {
  readonly implId?: WorkerImplId
  readonly caps?: Partial<AdapterCapabilities>
  readonly onStateChange?: (h: IncarnationHandle, state: WorkerContractState, report?: StateChangeReport) => void
  readonly spawnShouldFail?: Error
  readonly forkShouldFail?: Error
  readonly interruptShouldFail?: Error
  readonly sendInputBehavior?: (h: IncarnationHandle, text: string, opts?: SendInputOptions) => Promise<void> | void
  readonly sendInputState?: WorkerContractState
  readonly acceptedExitReport?: StateChangeReport
  readonly updatedSessionRef?: string
  readonly spawnInitialInput?: InitialInputResult
  readonly nativeTrace?: ReadonlyArray<NormalizedTraceEvent>
  /** P4 Task 4 第四轮:严格复刻 ClaudeCodeAdapter.fork()(adapter.ts:452-460)的调用顺序——
   * 在 `return handle` 之前就把化身转到 exited 并**同步**调用 onStateChange。用于回归
   * "fork 落地即已终态"这条竞态(见下面 describe 块)。 */
  readonly forkSyncExitBeforeReturn?: boolean
}

class FakeAdapter implements WorkerAdapter {
  readonly implId: WorkerImplId
  readonly provisionCalls: Array<{ ws: Workspace; caps: CapabilityBundle }> = []
  readonly spawnCalls: SpawnSpec[] = []
  readonly sendInputCalls: Array<{ h: IncarnationHandle; text: string; opts?: SendInputOptions }> = []
  readonly killCalls: IncarnationHandle[] = []
  readonly interruptCalls: IncarnationHandle[] = []
  readonly forkCalls: Array<{ prev: IncarnationRef; forkInput: string; opts: ForkOptions }> = []
  readonly readTerminalCalls: IncarnationHandle[] = []
  readonly uiResponses: Array<{ h: IncarnationHandle; response: WorkerUiResponse }> = []
  private readonly states = new Map<string, WorkerContractState>()
  private acceptedExitReport?: StateChangeReport
  private updatedSessionRef?: string
  private nextForkSeq = 2

  constructor(private readonly opts: FakeAdapterOpts = {}) {
    this.implId = opts.implId ?? 'builtin'
  }

  async detect(): Promise<DetectResult> {
    return { installed: true, activated: true }
  }

  async provision(ws: Workspace, caps: CapabilityBundle): Promise<void> {
    this.provisionCalls.push({ ws, caps })
  }

  async spawn(spec: SpawnSpec): Promise<IncarnationHandle> {
    this.spawnCalls.push(spec)
    if (this.opts.spawnShouldFail) throw this.opts.spawnShouldFail
    const handle: IncarnationHandle = {
      worker_id: spec.worker_id,
      seq: 1,
      impl: this.implId,
      session_ref: `ref-${spec.worker_id}#1`,
      ...(this.opts.spawnInitialInput ? { initial_input: this.opts.spawnInitialInput } : {}),
    }
    this.states.set(handleKey(handle), 'running')
    return handle
  }

  async resume(_prev: IncarnationRef, _wakeInput: string): Promise<IncarnationHandle> {
    throw new Error('FakeAdapter.resume: not exercised by Task 7 tests')
  }

  async fork(prev: IncarnationRef, forkInput: string, opts: ForkOptions): Promise<IncarnationHandle> {
    this.forkCalls.push({ prev, forkInput, opts })
    if (this.opts.forkShouldFail) throw this.opts.forkShouldFail
    const seq = this.nextForkSeq++
    // fork 自己的 session_ref，刻意与 prev.session_ref(父化身/主线的引用)不同，好让
    // 回归测试能验证 harness 没有把父化身的引用错抄给 fork 化身(protocol-agent-v3 §6.1)。
    const handle: IncarnationHandle = {
      worker_id: prev.worker_id,
      seq,
      impl: this.implId,
      session_ref: `fork-ref-${prev.worker_id}#${seq}`,
      query_id: opts.query_id,
    }
    if (this.opts.forkSyncExitBeforeReturn) {
      // 严格复刻 cc adapter 的 fork():在这个同步语句执行到 `return handle` 之前，就已经
      // 把化身状态转到 exited 并调用 onStateChange——AsyncMutex.run 的入队是同步的
      // (harness.ts withLock 注释)，所以 harness.handleStateChange 派生的 processStateChange
      // 对这个 worker_id 的锁请求，必然排在 queryWorker 落账段(第二次 withLock)前面。
      // report.endReason 对齐 cc adapter 的 fork():它的 transitionExited 拿到的是
      // `execFileAsync` 成功时的 'completed'(失败走 'crashed'),不是"没有值"。
      this.states.set(handleKey(handle), 'exited')
      this.opts.onStateChange?.(handle, 'exited', { endReason: 'completed' })
      return handle
    }
    this.states.set(handleKey(handle), 'running')
    return handle
  }

  async sendInput(h: IncarnationHandle, text: string, opts?: SendInputOptions): Promise<void> {
    this.sendInputCalls.push({ h, text, opts })
    if (this.opts.sendInputBehavior) await this.opts.sendInputBehavior(h, text, opts)
    if (this.opts.updatedSessionRef) this.updatedSessionRef = this.opts.updatedSessionRef
    if (this.opts.acceptedExitReport) {
      this.states.set(handleKey(h), 'exited')
      this.acceptedExitReport = this.opts.acceptedExitReport
    }
    if (this.opts.sendInputState) {
      this.states.set(handleKey(h), this.opts.sendInputState)
      this.opts.onStateChange?.(h, this.opts.sendInputState)
    }
  }

  async respondToUi(h: IncarnationHandle, response: WorkerUiResponse): Promise<void> {
    this.uiResponses.push({ h, response })
  }

  takeUpdatedSessionRef(): string | undefined {
    const sessionRef = this.updatedSessionRef
    this.updatedSessionRef = undefined
    return sessionRef
  }

  takeAcceptedInputExit(): StateChangeReport | undefined {
    const report = this.acceptedExitReport
    this.acceptedExitReport = undefined
    return report
  }

  async readTerminal(h: IncarnationHandle) {
    this.readTerminalCalls.push(h)
    return { kind: 'unavailable' as const, unavailable_reason: 'headless_without_text' }
  }

  async state(h: IncarnationHandle): Promise<WorkerContractState> {
    return this.states.get(handleKey(h)) ?? 'exited'
  }

  async inspectSupervisionActivity(_h: IncarnationHandle, cursor?: { offset: number }) {
    return { kind: 'unknown' as const, next_cursor: cursor ?? { offset: 0 } }
  }

  async readTrace(_h: IncarnationHandle, cursor?: { offset: number }) {
    const start = cursor?.offset ?? 0
    const trace = this.opts.nativeTrace ?? []
    return {
      events: trace.slice(start).map((event, index) => ({ ...event, source_offset: start + index })),
      nextCursor: { offset: trace.length },
    }
  }

  async kill(h: IncarnationHandle): Promise<void> {
    this.killCalls.push(h)
    this.states.set(handleKey(h), 'exited')
  }

  async interrupt(h: IncarnationHandle): Promise<void> {
    this.interruptCalls.push(h)
    if (this.opts.interruptShouldFail) throw this.opts.interruptShouldFail
    this.states.set(handleKey(h), 'idle')
  }

  async stop(h: IncarnationHandle): Promise<void> {
    await this.kill(h)
  }

  capabilities(): AdapterCapabilities {
    return { fork: false, revive: false, goalMode: false, subagent: false, structuredTrace: false, ...this.opts.caps }
  }

  /** 测试专用:模拟 adapter 自己触发一次状态回调(镜像真实 adapter 内部调用 deps.onStateChange)。
   * `lastText` 对齐真实 adapter 的 `report.lastText`(轮次边界上 worker 最后说的那段话)。
   *
   * `endReason` 对齐真实 adapter 的 `report.endReason`。三个真实 adapter 的 `transitionExited`
   * 形参本就是**必填**的 `ended_reason`,不存在"退出了却说不出原因"的情况——所以这个桩在
   * `state==='exited'` 时也必须给出一个具体值,缺省取 `'completed'`(化身自然结束、非 kill,
   * 即本文件绝大多数用例的剧本)。需要复现 failed/crashed/killed 的用例显式传 endReason 形参。
   * 非 exited 态一律不报:endReason 只在 exited 时有意义(harness 会对此断言)。 */
  emitStateChange(
    h: IncarnationHandle,
    state: WorkerContractState,
    lastText?: string,
    endReason?: IncarnationEndReason,
  ): void {
    this.states.set(handleKey(h), state)
    this.opts.onStateChange?.(h, state, {
      ...(lastText !== undefined ? { lastText } : {}),
      ...(state === 'exited' ? { endReason: endReason ?? 'completed' } : {}),
      ...(state === 'idle'
        ? { completionSource: this.implId === 'claude-code' ? 'claude_stop' as const : this.implId === 'codex' ? 'codex_turn_complete' as const : 'builtin_end_turn' as const }
        : state === 'exited' && (endReason ?? 'completed') === 'completed'
          ? { completionSource: this.implId === 'claude-code' ? 'claude_stop' as const : this.implId === 'codex' ? 'codex_turn_complete' as const : 'builtin_end_turn' as const }
          : {}),
    })
  }
}

// ---- 测试夹具 ----

let dataDir: string
let nowValue: number
const events: HarnessEvent[] = []

/**
 * turn 边界事件（turn_completed）走 durable 通知通道：写入 events.jsonl 发生在
 * deliverNativeActivityNotifications 的异步投递里（且需要 onOperationNotification 回调
 * 存在才走投递），onEvent 收集的 events 数组看不到它。
 * 这里等待并读回 jsonl（事件面收敛后，完成回合边界对 manager 的唯一唤醒就是它）。
 */
async function readTurnCompleted(harness: WorkerHarness, workerId: string): Promise<HarnessEvent[]> {
  await waitUntil(async () =>
    (await harness.readWorkerEvents(workerId)).some((e) => e.kind === 'turn_completed'))
  return (await harness.readWorkerEvents(workerId)).filter((e) => e.kind === 'turn_completed')
}

function now(): string {
  nowValue += 1000
  return new Date(nowValue).toISOString()
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

/** 推进冷场监督时钟并触发 due 投递（无错误 activity 默认不立刻唤醒）。 */
async function deliverAfterQuietSupervision(
  harness: WorkerHarness,
  workerId: string,
  extraMs = 0,
): Promise<void> {
  nowValue += QUIET_SUPERVISION_MS + extraMs
  const internals = harness as unknown as {
    deliverNativeActivityNotifications(workerId: string): Promise<void>
  }
  await internals.deliverNativeActivityNotifications(workerId)
}

async function makeHarness(
  fakeOpts: FakeAdapterOpts = {},
  depsOverrides: Partial<Pick<
    HarnessDeps,
    'isExecutionReady' | 'isWorkspaceRelocationReady' | 'hasRunningBg' | 'listWorkerBackground' | 'readReviewBackgrounds' | 'hasPendingWorkerNotification' | 'capabilityBundle' | 'onEvent' | 'onOperationNotification' | 'onNativeActivityCollected' | 'admitWorkerConnection' | 'redactFailureReason' | 'mintActivityCursor'
  >> = {},
  dataRoot = dataDir,
): Promise<{
  harness: WorkerHarness
  fake: FakeAdapter
  adaptersMap: Map<WorkerImplId, WorkerAdapter>
  ledger: LedgerStore
  workersDir: string
}> {
  const ledgersDir = join(dataRoot, 'ledgers')
  const workspacesRoot = join(dataRoot, 'workspaces')
  const workersDir = join(dataRoot, 'workers')
  await fs.mkdir(workspacesRoot, { recursive: true })

  const ledger = new LedgerStore(ledgersDir)
  const profile = join(dataRoot, 'profile')
  await fs.mkdir(profile, { recursive: true })
  const workspaces = new WorkspaceManager(workspacesRoot, profile)

  // onStateChange 接线契约(见 harness.ts 文件头):先建空壳 Map 传给 harness,harness 构造
  // 完成后再构造 adapter(把 harness.handleStateChange 接进去),最后把 adapter 塞回同一个
  // Map 引用——harness 读取的是同一份底层数据,这一步之后立即可见。
  const adaptersMap = new Map<WorkerImplId, WorkerAdapter>()
  const deps: HarnessDeps = {
    adapters: adaptersMap,
    defaultImpl: 'builtin',
    ledger,
    workspaces,
    workersDir,
    now,
    listWorkerBackground: async () => [],
    onEvent: (e) => events.push(e),
    // durable 通知通道默认给个"无人消费"的回执——没有回调时 deliver*Notifications 根本
    // 不走投递，turn_completed / operation_settled 也就不会落 events.jsonl；返回 undefined
    // 保持通知 pending（与 queryWorker deadline 巡检等用例的语义一致）。
    onOperationNotification: async () => undefined,
    mintActivityCursor: async ({ offset }) => `opaque-activity-${['start', 'one', 'two', 'three'][offset] ?? 'later'}`,
    ...depsOverrides,
  }
  const harness = new WorkerHarness(deps)
  const fake = new FakeAdapter({ ...fakeOpts, onStateChange: harness.handleStateChange })
  adaptersMap.set(fake.implId, fake)

  return { harness, fake, adaptersMap, ledger, workersDir }
}

function spawnParams(overrides: Partial<SpawnWorkerParams> = {}): SpawnWorkerParams {
  return {
    managerKey: `test::friend-1` as ManagerKey,
    title: '测试任务',
    prompt: '把活干完',
    origin: {
      trigger_type: 'message' },
    report_to: { channel_id: 'wechat', session_id: 'sess-1' },
    principal_permissions: { ...BUILTIN_WORKER_PERMISSIONS, storage: { workspace_path: overrides.workspace ?? dataDir, access: 'readwrite' } },
    ...overrides,
  }
}

beforeEach(async () => {
  dataDir = await fs.mkdtemp(join(tmpdir(), 'harness-lifecycle-test-'))
  nowValue = Date.parse('2026-01-01T00:00:00.000Z')
  events.length = 0
})

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 })
})

describe('WorkerHarness.executionStatus', () => {
  it.each(['codex','claude-code','builtin'] as const)('system legacy stop does not use %s adapter exit as external tree proof',async impl=>{
    const mode=vi.spyOn(executionProtection,'requiresManagedSystemExecution').mockReturnValue(false)
    try {
      const {harness,fake}=await makeHarness({implId:impl})
      const worker=await harness.spawnWorker(spawnParams({impl,principal_permissions:{...BUILTIN_WORKER_PERMISSIONS,
        storage:{scope:'all',access:'readwrite'}}}))
      mode.mockReturnValue(true)
      const operation=await harness.requestWorkerStop(worker.worker_id)
      const [after]=await harness.listWorkers(worker.manager_key)
      expect(fake.killCalls).toHaveLength(1)
      expect(operation.status).toBe(impl==='builtin'?'succeeded':'unknown')
      expect(after.task.status).toBe(impl==='builtin'?'closed':'halted')
      if(impl!=='builtin'){
        expect(after.task.halt?.stop_unverified).toBe(true)
        expect(operation.detail).toContain('管理员')
      }
    } finally {mode.mockRestore()}
  })

  it('已结束控制操作的持久回执尚未消费时仍不得跳过', async () => {
    const { harness, workersDir } = await makeHarness({}, {
      hasPendingWorkerNotification: async () => false,
      readReviewBackgrounds: async ids => Object.fromEntries(ids.map(id => [id, { fingerprint: 'same', canSkip: true, active: false }])),
    })
    const worker = await harness.spawnWorker(spawnParams())
    const operations = new WorkerControlOperationStore(workersDir)
    const operation = await operations.create({ worker_id: worker.worker_id, manager_key: worker.manager_key,
      incarnation_id: worker.incarnations[0].incarnation_id!, seq: 1, impl: 'builtin', kind: 'interrupt', actor: 'manager', created_at: now() })
    await operations.transition(worker.worker_id, operation.operation_id, 'succeeded', now())
    expect(await operations.active(worker.worker_id)).toEqual([])
    expect((await harness.readManagerReviewFacts(worker.manager_key)).canSkip).toBe(false)
    expect(await operations.pendingNotifications(worker.worker_id)).toHaveLength(1)
    await operations.markNotificationConsumed(worker.worker_id, operation.operation_id, now())
    expect((await harness.readManagerReviewFacts(worker.manager_key)).canSkip).toBe(true)
  })

  it('CLI child观测未知不能因为父级已停止而跳过', async () => {
    const { harness } = await makeHarness({ implId: 'claude-code', caps: { subagent: true } }, {
      hasPendingWorkerNotification: async () => false,
      readReviewBackgrounds: async ids => Object.fromEntries(ids.map(id => [id, { fingerprint: 'same', canSkip: true, active: false }])),
    })
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    expect((await harness.getWorkerExecutionObservation(worker.worker_id)).unavailable_reasons).toContain('subagents_require_explicit_read')
    expect((await harness.readManagerReviewFacts(worker.manager_key)).canSkip).toBe(false)
  })

  it('自省事实包含持续running及新背景事实，观察时间不制造变化，也不执行控制', async () => {
    const background = { fingerprint: 'same-shell', canSkip: true, active: true }
    const { harness, fake } = await makeHarness({}, {
      hasPendingWorkerNotification: async () => false,
      readReviewBackgrounds: async ids => Object.fromEntries(ids.map(id => [id, { ...background }])),
    })
    const worker = await harness.spawnWorker(spawnParams())
    const before = await harness.readManagerReviewFacts(worker.manager_key)
    expect(before.canSkip).toBe(true)
    expect(await harness.readManagerReviewFacts(worker.manager_key)).toEqual(before)
    background.fingerprint = 'new-shell-output'
    expect((await harness.readManagerReviewFacts(worker.manager_key)).fingerprint).not.toBe(before.fingerprint)
    background.canSkip = false
    expect((await harness.readManagerReviewFacts(worker.manager_key)).canSkip).toBe(false)
    expect(fake.killCalls).toEqual([])
    expect(fake.interruptCalls).toEqual([])
    expect(fake.sendInputCalls).toEqual([])
  })

  it('关闭且退出的CLI历史不探测；closed但仍有背景责任不能漏掉', async () => {
    const background = { fingerprint: 'historical', canSkip: false, active: false }
    const { harness, ledger } = await makeHarness({ implId: 'claude-code' }, {
      hasPendingWorkerNotification: async () => false,
      readReviewBackgrounds: async ids => Object.fromEntries(ids.map(id => [id, { ...background }])),
    })
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const found = await ledger.findWorker(worker.worker_id)
    found!.worker.task.status = 'closed'
    for (const item of found!.worker.incarnations) item.state = 'exited'
    await ledger.upsertWorker(worker.manager_key, worker.worker_id, () => found!.worker)
    const observe = vi.spyOn(harness, 'getWorkerExecutionObservation')
    expect((await harness.readManagerReviewFacts(worker.manager_key)).canSkip).toBe(true)
    expect(observe).not.toHaveBeenCalled()
    background.active = true
    expect((await harness.readManagerReviewFacts(worker.manager_key)).canSkip).toBe(false)
    expect(observe).toHaveBeenCalled()
  })

  it('持久通知禁止跳过且只读检查不消费', async () => {
    const pending = vi.fn(async () => true)
    const { harness } = await makeHarness({}, {
      hasPendingWorkerNotification: pending,
      readReviewBackgrounds: async ids => Object.fromEntries(ids.map(id => [id, { fingerprint: 'same', canSkip: true, active: true }])),
    })
    const worker = await harness.spawnWorker(spawnParams())
    expect((await harness.readManagerReviewFacts(worker.manager_key)).canSkip).toBe(false)
    expect((await harness.readManagerReviewFacts(worker.manager_key)).canSkip).toBe(false)
    expect(pending).toHaveBeenCalledTimes(2)
  })

  it('已停止的 legacy 导入不制造 unknown，续办后按现代化身的实际执行判断', async () => {
    const { harness, ledger } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    const endedAt = now()
    const legacy: LegacyIncarnation = {
      impl: 'legacy', seq: 1, state: 'exited', workspace: worker.incarnations[0].workspace,
      started_at: endedAt, ended_at: endedAt, ended_reason: 'pre_migration',
    }
    const workerId = 'w-imported-execution-status'
    await ledger.importLegacyWorker(worker.manager_key, {
      ...worker, worker_id: workerId,
      task: { ...worker.task, id: workerId, status: 'halted', halt: { halted_at: endedAt, halt_reason: 'pre_migration' } },
      incarnations: [legacy],
      legacy_source: { kind: 'v2_admin_task', admin_task_id: 'old-task', trace_ids: [], imported_at: endedAt },
    })
    const imported = (await ledger.findWorker(workerId))!.worker
    expect(await harness.executionStatus([imported])).toBe('idle')
    const modern = { ...worker.incarnations[0], seq: 2, state: 'idle' as const }
    expect(await harness.executionStatus([{ ...imported, incarnations: [legacy, modern] }])).toBe('idle')
    expect(await harness.executionStatus([{ ...imported, incarnations: [legacy, { ...modern, state: 'running' }] }])).toBe('running')
  })

  it('后台已经退出而通知仍 pending 时不显示执行中，缺失后台事实保留 unknown', async () => {
    const hasRunningBg = vi.fn(async () => true)
    const listWorkerBackground = vi.fn(async () => [{ entity_id: 'shell-1', status: 'completed' as const, ended_at: now() }])
    const { harness } = await makeHarness({}, { hasRunningBg, listWorkerBackground })
    const worker = await harness.spawnWorker(spawnParams())
    const idle = { ...worker, incarnations: worker.incarnations.map(inc => ({ ...inc, state: 'idle' as const })) }
    hasRunningBg.mockClear()
    expect(await harness.executionStatus([idle])).toBe('idle')
    expect(hasRunningBg).not.toHaveBeenCalled()
    ;(harness as any).deps.listWorkerBackground = undefined
    expect(await harness.executionStatus([idle])).toBe('unknown')
  })

  it('列表的单次后台读取保持 execution 与候选视图语义，不影响之后的生命周期读取', async () => {
    const liveRead = vi.fn(async () => [{ entity_id: 'live-shell', status: 'running' as const, ended_at: null }])
    const { harness } = await makeHarness({}, { listWorkerBackground: liveRead })
    const worker = await harness.spawnWorker(spawnParams())
    const idle = { ...worker, incarnations: worker.incarnations.map(inc => ({ ...inc, state: 'idle' as const })) }
    const background = {
      listWorkerBackground: vi.fn(async () => [{ entity_id: 'ended-shell', status: 'completed' as const, ended_at: now() }]),
      hasRunningBg: vi.fn(async () => true),
    }
    liveRead.mockClear()

    expect(await harness.executionStatus([idle], background)).toBe('idle')
    const board = { manager_key: worker.manager_key, objectives: [], archive: [] }
    expect((await harness.workerView([idle], board, undefined, background)).executing).toHaveLength(1)
    expect(background.hasRunningBg).toHaveBeenCalledWith(worker.worker_id, 'all')
    expect(liveRead).not.toHaveBeenCalled()
    expect(await harness.executionStatus([idle])).toBe('running')
    expect(liveRead).toHaveBeenCalledTimes(1)
  })

  it('已核实的切换停止事实不被旧 running 回调覆盖', async () => {
    const { harness, fake } = await makeHarness({ implId: 'claude-code' })
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'claude-code', session_ref: worker.incarnations[0].session_ref }, 'running')
    await (harness as any).stateChangeTails.get(`${worker.worker_id}#claude-code#1`)
    await (harness as any).supersedeAfterVerifiedStop(worker.manager_key, worker, worker.incarnations[0])
    const [stopped] = await harness.listWorkers(worker.manager_key)
    expect(await harness.executionStatus([stopped])).toBe('idle')
  })

  it('启动探测与回调事实优先于旧台账，读取不重新调用探测', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    const probe = vi.spyOn(fake, 'state').mockResolvedValue('idle')
    await harness.reconcileOnStartup()
    probe.mockClear()
    expect(await harness.executionStatus([worker])).toBe('idle')
    expect(probe).not.toHaveBeenCalled()
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'running')
    await (harness as any).stateChangeTails.get(`${worker.worker_id}#builtin#1`)
    expect(await harness.executionStatus([worker])).toBe('running')
  })

  it('启动未就绪保持 unknown，已停止但 task running 或通知待处理不假报执行', async () => {
    let ready = false
    const { harness, fake } = await makeHarness({}, { isExecutionReady: () => ready })
    const worker = await harness.spawnWorker(spawnParams())
    expect(await harness.executionStatus([worker])).toBe('unknown')
    ready = true
    expect(await harness.executionStatus([worker])).toBe('running')
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'idle')
    await (harness as any).stateChangeTails.get(`${worker.worker_id}#builtin#1`)
    const [idle] = await harness.listWorkers(worker.manager_key)
    const release = harness.beginBgNotification(worker.worker_id)
    const state = vi.spyOn(fake, 'state')
    const writes = vi.spyOn((harness as any).deps.ledger, 'upsertWorker')
    try {
      expect(await harness.executionStatus([{ ...idle, task: { ...idle.task, status: 'running' } }])).toBe('idle')
      expect(await harness.executionStatus([{ ...idle, task: { ...idle.task, status: 'queued' } }])).toBe('unknown')
      expect(state).not.toHaveBeenCalled()
      expect(writes).not.toHaveBeenCalled()
    } finally { release() }
  })

  it('主线停止时已登记 fork 和后台执行仍计入，单条读取失败不掩盖另一条运行', async () => {
    let background = false
    let stalled = false
    const { harness } = await makeHarness({}, { listWorkerBackground: async id => {
      if (id === 'unreadable') throw new Error('unavailable')
      return background || stalled ? [{ entity_id: 'shell-1', status: background ? 'running' : 'stalled', ended_at: null }] : []
    } })
    const worker = await harness.spawnWorker(spawnParams())
    const idle = { ...worker, incarnations: worker.incarnations.map(inc => ({ ...inc, state: 'idle' as const })) }
    expect(await harness.executionStatus([idle])).toBe('idle')
    background = true
    expect(await harness.executionStatus([idle])).toBe('running')
    background = false
    stalled = true
    expect(await harness.executionStatus([idle])).toBe('unknown')
    stalled = false
    const fork = { ...worker.incarnations[0], incarnation_id: 'fork', seq: 2, forked_from: worker.incarnations[0].incarnation_id }
    expect(await harness.executionStatus([{ ...idle, incarnations: [...idle.incarnations, fork] }])).toBe('running')
    expect(await harness.executionStatus([{ ...idle, worker_id: 'unreadable' }])).toBe('unknown')
    expect(await harness.executionStatus([{ ...idle, worker_id: 'unreadable' }, worker])).toBe('running')
  })

  it('已结束的中断 builtin 子 Agent 不触发 unknown，stalled Shell 与缺结束时间的仍保守返回 unknown', async () => {
    let entities: Array<{ entity_id: string; type?: 'shell' | 'agent'; status: 'running' | 'completed' | 'failed' | 'killed' | 'stalled'; ended_at: string | null }> = []
    const { harness } = await makeHarness({}, { listWorkerBackground: async () => entities })
    const worker = await harness.spawnWorker(spawnParams())
    const idle = { ...worker, incarnations: worker.incarnations.map(inc => ({ ...inc, state: 'idle' as const })) }

    entities = [{ entity_id: 'agent-1', type: 'agent', status: 'stalled', ended_at: '2026-12-17T01:52:08.179Z' }]
    expect(await harness.executionStatus([idle])).toBe('idle')

    entities = [
      { entity_id: 'agent-1', type: 'agent', status: 'stalled', ended_at: '2026-12-17T01:52:08.179Z' },
      { entity_id: 'shell-run', type: 'shell', status: 'running', ended_at: null },
    ]
    expect(await harness.executionStatus([idle])).toBe('running')

    entities = [{ entity_id: 'agent-2', type: 'agent', status: 'stalled', ended_at: null }]
    expect(await harness.executionStatus([idle])).toBe('unknown')

    entities = [{ entity_id: 'agent-3', type: 'agent', status: 'stalled', ended_at: 'not-a-date' }]
    expect(await harness.executionStatus([idle])).toBe('unknown')

    entities = [{ entity_id: 'shell-1', type: 'shell', status: 'stalled', ended_at: '2026-12-17T01:52:08.179Z' }]
    expect(await harness.executionStatus([idle])).toBe('unknown')

    entities = [{ entity_id: 'agent-4', status: 'stalled', ended_at: '2026-12-17T01:52:08.179Z' }]
    expect(await harness.executionStatus([idle])).toBe('unknown')
  })

  it('原生子 Agent 使用已核验快照，读接口不重建 runtime；缺少历史停止时间不冒充当前未知', async () => {
    const { harness, fake } = await makeHarness({ implId: 'claude-code' })
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'claude-code', session_ref: worker.incarnations[0].session_ref }, 'idle')
    await (harness as any).stateChangeTails.get(`${worker.worker_id}#claude-code#1`)
    let childStatus = 'running'
    const subagents = vi.fn(async () => [{ subagent_id: 'child', status: childStatus }])
    ;(fake as any).listSubagents = subagents
    let [idle] = await harness.listWorkers(worker.manager_key)
    expect(await harness.executionStatus([idle])).toBe('unknown')
    expect(subagents).not.toHaveBeenCalled()
    await (harness as any).nativeContinuationFact(idle, true)
    subagents.mockClear()
    expect(await harness.executionStatus([idle])).toBe('running')
    expect(subagents).not.toHaveBeenCalled()
    childStatus = 'completed'
    await (harness as any).nativeContinuationFact(idle, true)
    subagents.mockClear()
    expect(await harness.executionStatus([idle])).toBe('idle')
    expect(subagents).not.toHaveBeenCalled()
    expect((await harness.workerView([idle], { manager_key: worker.manager_key, objectives: [], archive: [] })).attention).toHaveLength(1)
  })

  it('builtin 化身带 listSubagents 时脱离 continuationObservations 缓存，直接依状态与后台事实判定', async () => {
    let entities: Array<{ entity_id: string; type?: 'shell' | 'agent'; status: 'running' | 'completed' | 'failed' | 'killed' | 'stalled'; ended_at: string | null }> = [
      { entity_id: 'agent-1', type: 'agent', status: 'completed', ended_at: now() },
    ]
    const hasRunningBg = vi.fn(async () => true)
    const { harness, fake, workersDir } = await makeHarness({}, {
      hasRunningBg,
      listWorkerBackground: async () => entities,
    })
    const listSubagents = vi.fn(async () => [])
    ;(fake as any).listSubagents = listSubagents
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'idle')
    await (harness as any).stateChangeTails.get(`${worker.worker_id}#builtin#1`)
    const [idle] = await harness.listWorkers(worker.manager_key)

    const operations = new WorkerControlOperationStore(workersDir)
    const op = await operations.create({
      worker_id: worker.worker_id, manager_key: worker.manager_key,
      incarnation_id: idle.incarnations[0].incarnation_id!, seq: 1, impl: 'builtin',
      kind: 'stop', actor: 'system', created_at: now(),
    })
    await operations.transition(worker.worker_id, op.operation_id, 'failed', now(), 'ENOENT')

    listSubagents.mockClear()
    expect(await harness.executionStatus([idle])).toBe('idle')
    expect(listSubagents).not.toHaveBeenCalled()

    const exited = { ...idle, incarnations: idle.incarnations.map(inc => ({ ...inc, state: 'exited' as const })) }
    expect(await harness.executionStatus([exited])).toBe('idle')

    entities = [{ entity_id: 'agent-live', type: 'agent', status: 'running', ended_at: null }]
    expect(await harness.executionStatus([exited])).toBe('running')
  })

  it('CLI Worker 存在失败 stop 回执或待投递后台通知时仍刷新只读运行观测，不破坏保护语义', async () => {
    let bgPending = false
    const { harness, fake, workersDir, ledger } = await makeHarness({ implId: 'claude-code' }, {
      hasRunningBg: async () => bgPending,
      listWorkerBackground: async () => [{ entity_id: 'shell-1', type: 'shell', status: 'completed', ended_at: now() }],
    })
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'claude-code', session_ref: worker.incarnations[0].session_ref }, 'idle')
    await (harness as any).stateChangeTails.get(`${worker.worker_id}#claude-code#1`)
    ;(fake as any).listSubagents = vi.fn(async () => [{ subagent_id: 'child-1', status: 'completed', ended_at: now() }])

    const operations = new WorkerControlOperationStore(workersDir)
    const op = await operations.create({
      worker_id: worker.worker_id, manager_key: worker.manager_key,
      incarnation_id: worker.incarnations[0].incarnation_id!, seq: 1, impl: 'claude-code',
      kind: 'stop', actor: 'manager', created_at: now(),
    })
    await operations.transition(worker.worker_id, op.operation_id, 'unknown', now(), 'unverified')

    const board = { manager_key: worker.manager_key, objectives: [], archive: [] }
    await harness.reconcileContinuationCandidates(worker.manager_key, board)
    const [afterStopOp] = await harness.listWorkers(worker.manager_key)
    expect(afterStopOp.task.status).toBe('halted')
    expect((await harness.workerView([afterStopOp], board)).attention).toHaveLength(1)
    expect(fake.killCalls).toHaveLength(0)
    expect(await harness.executionStatus([afterStopOp])).toBe('idle')

    bgPending = true
    const worker2 = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    fake.emitStateChange({ worker_id: worker2.worker_id, seq: 1, impl: 'claude-code', session_ref: worker2.incarnations[0].session_ref }, 'idle')
    await (harness as any).stateChangeTails.get(`${worker2.worker_id}#claude-code#1`)
    await harness.reconcileContinuationCandidates(worker2.manager_key, board)
    const afterPendingBg = (await ledger.findWorker(worker2.worker_id))!.worker
    expect(afterPendingBg.task.status).toBe('running')
    expect(await harness.executionStatus([afterPendingBg])).toBe('idle')
  })

  it('CLI fork 侧问状态走审计分支变更时触发观测刷新', async () => {
    const { harness, fake, ledger } = await makeHarness({ implId: 'claude-code' })
    const onContinuationSweep = vi.fn(async () => {})
    ;(harness as any).deps.onContinuationSweep = onContinuationSweep
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const receipts = new QueryReceiptStore(join(dataDir, 'workers'))
    const receipt = await receipts.create({
      query_id: 'q-fork-audit',
      worker_id: worker.worker_id,
      manager_key: worker.manager_key,
      question_preview: '进度如何',
      created_at: now(),
      updated_at: now(),
      establishment_deadline_at: now(),
      state: 'starting',
      manager_notification: { status: 'not_required' },
    })
    await receipts.markRunning(worker.worker_id, receipt.query_id, 2, now())
    await ledger.upsertWorker(worker.manager_key, worker.worker_id, prev => prev && ({
      ...prev,
      incarnations: [
        ...prev.incarnations,
        { seq: 2, impl: 'claude-code', state: 'running', workspace: prev.incarnations[0].workspace,
          session_ref: `fork-ref-${worker.worker_id}#2`, started_at: now(), forked_from: 1, query_id: receipt.query_id },
      ],
    }))
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 2, impl: 'claude-code', session_ref: `fork-ref-${worker.worker_id}#2`, query_id: receipt.query_id }, 'idle')
    await (harness as any).stateChangeTails.get(`${worker.worker_id}#claude-code#2`)
    expect(onContinuationSweep).toHaveBeenCalledWith([worker.manager_key])
  })

  it('个人版 capacity_wait 排队未起载体不误报 unknown，无凭证排队或空化身仍保守返回 unknown', async () => {
    const { harness } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    const idle = { ...worker, incarnations: worker.incarnations.map(inc => ({ ...inc, state: 'idle' as const })) }

    const capacityQueued = {
      ...idle,
      task: { ...idle.task, status: 'queued' as const },
      incarnations: [],
      capacity_wait: {
        incarnation_id: 'cap-inc-1',
        impl: 'codex' as const,
        request_sha256: 'req-abc',
      },
    }
    expect(await harness.executionStatus([capacityQueued])).toBe('idle')
    expect(await harness.executionStatus([{ ...idle, task: { ...idle.task, status: 'queued' } }])).toBe('unknown')
    expect(await harness.executionStatus([{ ...idle, incarnations: [] }])).toBe('unknown')
  })
})

describe('WorkerHarness.spawnWorker', () => {
  it('缺少可信 Worker context 时保持 Agent 标记，不回退 Admin token', async () => {
    const { harness, fake } = await makeHarness()

    await harness.spawnWorker(spawnParams())

    expect(fake.spawnCalls[0].execution_env).toEqual({ CRABOT_ACTOR: 'agent' })
  })

  it('全链路成功:worker_id = task.id、台账终态 running、化身 seq=1 running、事件 spawned、onEvent 外发', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())

    expect(worker.worker_id).toMatch(/^w-/)
    expect(worker.task.id).toBe(worker.worker_id)
    expect(worker.task.status).toBe('running')
    expect(worker.incarnations).toHaveLength(1)
    expect(worker.incarnations[0]).toMatchObject({ seq: 1, impl: 'builtin', state: 'running' })
    // adapter.spawn 返回的 handle.session_ref 原子补写进初始化身条目，不再是占位空串
    // (protocol-agent-v3 §6.1，harness 从 handle 直接取真值存台账)。
    expect(worker.incarnations[0].session_ref).toBe(`ref-${worker.worker_id}#1`)

    // provision 在 spawn 之前被调用,且拿到了解析后的 workspace
    expect(fake.provisionCalls).toHaveLength(1)
    expect(fake.spawnCalls).toHaveLength(1)
    expect(fake.spawnCalls[0].worker_id).toBe(worker.worker_id)

    const spawnedEvents = events.filter((e) => e.kind === 'lifecycle_changed')
    expect(spawnedEvents).toHaveLength(1)
    expect(spawnedEvents[0].detail).toMatchObject({ change: 'spawned' })
    expect(spawnedEvents[0].worker_id).toBe(worker.worker_id)
    expect(spawnedEvents[0].seq).toBe(1)

    // 台账已落盘且可查
    const listed = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(listed.map((w) => w.worker_id)).toContain(worker.worker_id)
  })

  it('为新化身分配 Harness-owned identity，并只读快照 workspace 的 AGENTS.md', async () => {
    const workspace = join(dataDir, 'user-workspace')
    const agents = '# Workspace rules\nDo not create HANDOFF.md.\n'
    await fs.mkdir(workspace, { recursive: true })
    await fs.writeFile(join(workspace, 'AGENTS.md'), agents)
    const { harness, workersDir } = await makeHarness()

    const worker = await harness.spawnWorker(spawnParams({ workspace }))
    const incarnation = worker.incarnations[0]

    expect(incarnation.incarnation_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(incarnation.workspace_instructions).toMatchObject({
      source: 'agents_md',
      artifact_id: `workspace-instructions/${worker.worker_id}/${incarnation.incarnation_id}`,
    })
    expect(await fs.readFile(join(workersDir, worker.worker_id, 'workspace-instructions', `${incarnation.incarnation_id}.md`), 'utf-8')).toBe(agents)
    expect(await fs.readFile(join(workspace, 'AGENTS.md'), 'utf-8')).toBe(agents)
  })

  it('builtin 接收不可变快照，Claude/Codex 只通过 workspace 原生入口加载同一正文', async () => {
    const agents = '# Workspace rules\nDo not create HANDOFF.md.\n'
    const builtinWorkspace = join(dataDir, 'builtin-workspace')
    await fs.mkdir(builtinWorkspace, { recursive: true })
    await fs.writeFile(join(builtinWorkspace, 'AGENTS.md'), agents)
    const { harness: builtinHarness, fake: builtin } = await makeHarness({ implId: 'builtin' })

    await builtinHarness.spawnWorker(spawnParams({ workspace: builtinWorkspace }))
    expect(builtin.spawnCalls[0].workspace_instructions).toMatchObject({
      snapshot: { source: 'agents_md' },
      text: agents,
    })

    const claudeWorkspace = join(dataDir, 'claude-user-owned-workspace')
    const userClaude = '# User maintained Claude instructions\n'
    await fs.mkdir(claudeWorkspace, { recursive: true })
    await fs.writeFile(join(claudeWorkspace, 'CLAUDE.md'), userClaude)
    const { harness: claudeHarness, fake: claude } = await makeHarness({ implId: 'claude-code' })

    await claudeHarness.spawnWorker(spawnParams({ impl: 'claude-code', workspace: claudeWorkspace }))
    expect(claude.spawnCalls[0].workspace_instructions).toBeUndefined()
    expect(await fs.readlink(join(claudeWorkspace, 'AGENTS.md'))).toBe('CLAUDE.md')
    expect(await fs.readFile(join(claudeWorkspace, 'CLAUDE.md'), 'utf-8')).toBe(userClaude)

    const codexWorkspace = join(dataDir, 'codex-workspace')
    await fs.mkdir(codexWorkspace, { recursive: true })
    await fs.writeFile(join(codexWorkspace, 'AGENTS.md'), agents)
    const { harness: codexHarness, fake: codex } = await makeHarness({ implId: 'codex' })

    await codexHarness.spawnWorker(spawnParams({ impl: 'codex', workspace: codexWorkspace }))
    expect(codex.spawnCalls[0].workspace_instructions).toBeUndefined()
    expect(await fs.readlink(join(codexWorkspace, 'CLAUDE.md'))).toBe('AGENTS.md')
  })

  it('Claude spawn 失败后仍保留项目级长期软链接', async () => {
    const workspace = join(dataDir, 'claude-failed-workspace')
    await fs.mkdir(workspace, { recursive: true })
    await fs.writeFile(join(workspace, 'AGENTS.md'), '# Persistent rules\n')
    const { harness } = await makeHarness({ implId: 'claude-code', spawnShouldFail: new Error('spawn failed') })

    await expect(harness.spawnWorker(spawnParams({ impl: 'claude-code', workspace }))).rejects.toThrow('spawn failed')

    expect(await fs.readlink(join(workspace, 'CLAUDE.md'))).toBe('AGENTS.md')
    expect(await fs.readFile(join(workspace, 'CLAUDE.md'), 'utf-8')).toBe('# Persistent rules\n')
  })

  it('Worker 结束和 Harness 重建都不清理项目级长期软链接', async () => {
    const workspace = join(dataDir, 'claude-persistent-workspace')
    await fs.mkdir(workspace, { recursive: true })
    await fs.writeFile(join(workspace, 'AGENTS.md'), '# Long-lived rules\n')
    const { harness } = await makeHarness({ implId: 'claude-code' })

    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code', workspace }))
    await harness.killWorker(worker.worker_id, '测试结束')
    expect(await fs.readlink(join(workspace, 'CLAUDE.md'))).toBe('AGENTS.md')

    const rebuilt = await makeHarness({ implId: 'claude-code' })
    await rebuilt.harness.reconcileOnStartup()
    expect(await fs.readlink(join(workspace, 'CLAUDE.md'))).toBe('AGENTS.md')
    expect(await fs.readFile(join(workspace, 'CLAUDE.md'), 'utf-8')).toBe('# Long-lived rules\n')
  })

  it('首次 provision 前落 harness context，并把同一固定权限快照交给 capability provider', async () => {
    const principalPermissions = {
      tool_access: { memory: true, messaging: false, task: false, mcp_skill: false, file_io: true, browser: true, shell: true, remote_exec: false, desktop: false },
      cli_access: { provider: 'none', agent: 'none', mcp: 'none', skill: 'none', schedule: 'none', channel: 'none', friend: 'none', permission: 'none', config: 'none', undo: 'none' },
      storage: null,
      memory_scopes: ['friend-1'],
    } as const
    const capabilityBundle = vi.fn(async () => ({ skills: [], mcp_servers: [] }))
    const { harness, fake, workersDir } = await makeHarness({}, { capabilityBundle })

    const worker = await harness.spawnWorker(spawnParams({ principal_permissions: principalPermissions }))

    expect(capabilityBundle).toHaveBeenCalledWith({
      worker_id: worker.worker_id,
      impl: 'builtin',
      principal_permissions: principalPermissions,
    })
    expect(fake.provisionCalls).toHaveLength(1)
    expect(JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'context.json'), 'utf-8'))).toEqual({
      manager_key: 'test::friend-1',
      principal_permissions: principalPermissions,
    })
  })

  it('部分历史权限先按 fail-closed 默认规范化，再交给 capability provider 与 adapter', async () => {
    const partialPermissions = {
      tool_access: { mcp_skill: true, file_io: true },
      cli_access: { mcp: 'read' },
      storage: null,
      memory_scopes: ['legacy'],
    } as unknown as NonNullable<SpawnWorkerParams['principal_permissions']>
    const capabilityBundle = vi.fn(async () => ({ skills: [], mcp_servers: [] }))
    const { harness, fake } = await makeHarness({}, { capabilityBundle })

    await harness.spawnWorker(spawnParams({ principal_permissions: partialPermissions }))

    const normalized = capabilityBundle.mock.calls[0][0].principal_permissions
    expect(normalized).toMatchObject({
      tool_access: { mcp_skill: true, desktop: false, shell: false },
      cli_access: { mcp: 'read', undo: 'none', provider: 'none' },
    })
    expect(fake.spawnCalls[0].principal_permissions).toEqual(normalized)
  })

  it('缺少主体的新任务在准备文件前拒绝，且不调用 provision', async () => {
    const { harness, fake } = await makeHarness()
    await expect(harness.spawnWorker(spawnParams({ principal_permissions: undefined }))).rejects.toThrow('CAPABILITY_UNKNOWN')
    expect(fake.provisionCalls).toHaveLength(0)
  })

  it('context 原子写失败时不调用 provision，并按既有 spawn_failed 语义落账', async () => {
    const { harness, fake } = await makeHarness()
    const contextStore = (harness as unknown as {
      contextStore: { write(workerId: string, context: unknown): Promise<void> }
    }).contextStore
    vi.spyOn(contextStore, 'write').mockRejectedValueOnce(new Error('context disk error'))

    await expect(harness.spawnWorker(spawnParams())).rejects.toThrow('context disk error')
    expect(fake.provisionCalls).toEqual([])
    expect(fake.spawnCalls).toEqual([])
    const [failed] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(failed.task).toMatchObject({ status: 'halted', halt: { halt_reason: 'crashed', detail: 'context disk error' } })
    expect(failed.incarnations[0]).toMatchObject({ state: 'exited', ended_reason: 'failed' })
    expect(events.find((event) => event.kind === 'exited')?.detail).toMatchObject({
      reason: 'spawn_failed',
      spawn_phase: 'pre_spawn',
      message: 'context disk error',
    })
  })

  it.each(['provision', 'executionEnv', 'returnedHandle'])('persists the actual spawn boundary for %s failure', async stage => {
    const { harness, fake, ledger, workersDir } = await makeHarness()
    if (stage === 'provision') vi.spyOn(fake, 'provision').mockRejectedValueOnce(new Error('provision failed'))
    else if (stage === 'executionEnv') {
      vi.spyOn(harness as any, 'executionEnv').mockRejectedValueOnce(new Error('credentials failed'))
    } else {
      vi.spyOn(fake, 'spawn').mockImplementationOnce(async spec => ({ worker_id: spec.worker_id, seq: 1,
        impl: 'builtin', incarnation_id: 'wrong-incarnation', session_ref: 'started-session' }))
    }
    await expect(harness.spawnWorker(spawnParams())).rejects.toThrow()
    const [failed] = await harness.listWorkers('test::friend-1' as ManagerKey)
    const persisted = await new WorkerEventLog(join(dataDir, 'workers', failed.worker_id)).readAll()
    expect(persisted).toMatchObject([{ kind: 'exited', seq: 1, detail: {
      reason: 'spawn_failed', spawn_phase: stage === 'returnedHandle' ? 'spawn' : 'pre_spawn',
    } }])
    if (stage !== 'returnedHandle') expect(fake.spawnCalls).toEqual([])
    const captureWorkerTrace = vi.fn(async () => { throw new Error('no native session') })
    const provider = new DailyReflectionEvidence({
      managersDir: join(dataDir, 'managers'), store: new ManagerSessionStore(join(dataDir, 'managers')),
      ledger, harness, turns: new WorkerTurnStore(workersDir),
      traces: { listTraceManagerKeys: () => [], readManagerEpisodes: async function* () {}, readManagerEpisode: async () => undefined, whenIndexed: async () => {} },
      captureWorkerTrace, readWorkerTrace: async () => ({ events: [] }), redact: text => text,
    })
    const reflection = { window_start: '2026-01-01T00:00:00.000Z', window_end: '2026-01-02T00:00:00.000Z',
      run_id: 'test', episode_ids: [], analysis_worker_ids: [] } as unknown as DailyReflectionState
    const { records } = await provider.capture(reflection)
    expect(records).toHaveLength(1)
    expect(records[0].gaps).toEqual(stage === 'returnedHandle' ? [`worker_trace_unavailable:${failed.worker_id}:1`] : [])
    expect((await provider.read(records[0], reflection)).content).toContain('spawn_failed')
    expect(captureWorkerTrace).toHaveBeenCalledTimes(stage === 'returnedHandle' ? 1 : 0)
  })

  it('CLI首投accepted后同步completed：task与化身按endReason落completed而非failed', async () => {
    const { harness } = await makeHarness({
      implId: 'claude-code',
      spawnInitialInput: {
        control_state: 'exited',
        disposition: 'accepted',
        report: { endReason: 'completed' },
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    expect(worker.task.status).toBe('halted')
    expect(worker.incarnations[0]).toMatchObject({ state: 'exited', ended_reason: 'completed' })
    expect(events.find((event) => event.kind === 'state_changed')?.detail).toEqual({
      execution: expect.objectContaining({ state: 'unknown', notification_pending: null }),
      to: 'exited',
      kind: 'initial_input_settled',
      reason: 'completed',
    })
  })

  it('CLI首投窗口内完成时创建待交付回合，不误报投递停摆', async () => {
    const { harness } = await makeHarness({
      implId: 'claude-code',
      nativeTrace: [{ ts: '2026-08-21T00:00:00.000Z', kind: 'message', role: 'assistant', summary: '首轮已经完成' }],
      spawnInitialInput: {
        control_state: 'waiting_text',
        disposition: 'accepted',
        report: { completionSource: 'claude_stop' },
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })

    expect(worker.task.status).toBe('halted')
    const turn = await harness.getWorkerTurn(worker.worker_id)
    expect(turn).toMatchObject({
      disposition: { status: 'pending' },
      activity_from: '0',
      activity_through: '1',
    })
    if (!turn) throw new Error('expected initial completed turn')
    await expect(harness.getWorkerTurnActivities(turn)).resolves.toEqual({
      events: [expect.objectContaining({ role: 'assistant', summary: '首轮已经完成', source_offset: 0 })],
    })
    // 首轮完成回合边界的唯一唤醒是 enriched turn_completed（initial_input_settled 的
    // state_changed 不再另发；落账后状态事件级携带）
    const turnEvents = await readTurnCompleted(harness, worker.worker_id)
    expect(turnEvents[0]?.detail).toMatchObject({
      to: 'idle',
      turn_id: expect.any(String),
      turn_pending: true,
    })
    expect(turnEvents[0]?.task_status).toBe('halted')
    expect(events.filter((e) => e.kind === 'state_changed')).toHaveLength(0)
  })

  it('CLI首投遇到未知界面时创建短期快照，只允许 Manager 应答一次', async () => {
    const { harness, fake, workersDir } = await makeHarness({
      implId: 'claude-code',
      spawnInitialInput: {
        control_state: 'waiting_action',
        disposition: 'not_pasted',
        report: {
          waitReason: 'interaction_required',
          terminal: terminal('Choose a login method'),
          ui: { fingerprint: 'login-method:1', actions: UI_ACTIONS },
          notification: { type: 'terminal_interaction', title: 'Login required' },
        },
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const detail = events.find((event) => event.worker_id === worker.worker_id && event.kind === 'interaction_required')?.detail
    const snapshotId = detail?.snapshot_id

    expect(detail).toMatchObject({
      snapshot_id: expect.any(String),
      snapshot_expires_at: expect.any(String),
      actions: UI_ACTIONS,
      text: 'Choose a login method',
    })

    await expect(harness.respondToWorkerUi(worker.worker_id, snapshotId as string, 'unknown')).rejects.toThrow(
      'worker UI action is not available for this snapshot',
    )
    await expect(harness.respondToWorkerUi(worker.worker_id, snapshotId as string, 'confirm')).resolves.toMatchObject({
      status: 'submitted',
      snapshot_id: snapshotId,
      operation: { kind: 'ui_response', status: 'succeeded' },
    })
    expect(fake.uiResponses).toEqual([{
      h: expect.objectContaining({ worker_id: worker.worker_id, impl: 'claude-code' }),
      response: { kind: 'keys', keys: ['Enter'] },
    }])
    expect(JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'control-operations.json'), 'utf8'))).toMatchObject({
      operations: [expect.objectContaining({ kind: 'ui_response', status: 'succeeded' })],
    })
    await expect(harness.respondToWorkerUi(worker.worker_id, snapshotId as string, 'confirm')).rejects.toThrow(
      'worker UI snapshot is consumed',
    )
  })

  it('过期 UI 快照被拒绝，且不会发送任何按键', async () => {
    const { harness, fake, workersDir } = await makeHarness({
      implId: 'claude-code',
      spawnInitialInput: {
        control_state: 'waiting_action',
        disposition: 'not_pasted',
        report: {
          waitReason: 'interaction_required',
          ui: { fingerprint: 'expired:1', actions: UI_ACTIONS },
          notification: { type: 'terminal_interaction' },
        },
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const detail = events.find((event) => event.worker_id === worker.worker_id && event.kind === 'interaction_required')?.detail

    nowValue += 11 * 60_000
    await expect(harness.respondToWorkerUi(worker.worker_id, detail?.snapshot_id as string, 'confirm')).rejects.toThrow(
      'worker UI snapshot is stale',
    )
    expect(fake.uiResponses).toEqual([])
  })

  it('UI fingerprint 改变或普通生命周期恢复时使旧 snapshot 失效', async () => {
    const initialActions = [{ action_id: 'confirm', kind: 'keys' as const, keys: ['Enter'] as const }]
    const nextActions = [{ action_id: 'cancel', kind: 'keys' as const, keys: ['Escape'] as const }]
    const { harness, fake, workersDir } = await makeHarness({
      implId: 'claude-code',
      spawnInitialInput: {
        control_state: 'waiting_action',
        disposition: 'not_pasted',
        report: {
          waitReason: 'interaction_required',
          ui: { fingerprint: 'dialog:one', actions: initialActions },
          notification: { type: 'terminal_interaction' },
        },
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const incarnation = worker.incarnations[0]
    const firstSnapshotId = events.find((event) => event.worker_id === worker.worker_id && event.kind === 'interaction_required')
      ?.detail?.snapshot_id as string
    const handle: IncarnationHandle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'claude-code',
      session_ref: incarnation.session_ref,
    }

    harness.handleStateChange(handle, 'idle', {
      waitReason: 'interaction_required',
      ui: { fingerprint: 'dialog:two', actions: nextActions },
      notification: { type: 'terminal_interaction' },
    })
    await waitUntil(async () => {
      const snapshots = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'ui-snapshots.json'), 'utf8')).snapshots
      return snapshots.some((snapshot: { fingerprint: string; status: string }) => snapshot.fingerprint === 'dialog:two' && snapshot.status === 'active')
    })

    let snapshots = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'ui-snapshots.json'), 'utf8')).snapshots
    const secondSnapshot = snapshots.find((snapshot: { fingerprint: string }) => snapshot.fingerprint === 'dialog:two')
    expect(snapshots.find((snapshot: { snapshot_id: string }) => snapshot.snapshot_id === firstSnapshotId)).toMatchObject({ status: 'stale' })
    await expect(harness.respondToWorkerUi(worker.worker_id, firstSnapshotId, 'confirm')).rejects.toThrow('worker UI snapshot is stale')
    expect(fake.uiResponses).toEqual([])

    harness.handleStateChange(handle, 'idle', { waitReason: 'input_surface_unavailable' })
    await waitUntil(async () => {
      const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'ui-snapshots.json'), 'utf8'))
      return state.snapshots.find((snapshot: { snapshot_id: string }) => snapshot.snapshot_id === secondSnapshot.snapshot_id)?.status === 'stale'
    })
    snapshots = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'ui-snapshots.json'), 'utf8')).snapshots
    expect(snapshots.find((snapshot: { snapshot_id: string }) => snapshot.snapshot_id === secondSnapshot.snapshot_id)).toMatchObject({ status: 'stale' })
  })

  it('CLI首投not_pasted先落waiting_action，再由raw解除hold并按FIFO只补投一次原prompt', async () => {
    const { harness, fake, workersDir } = await makeHarness({
      implId: 'claude-code',
      spawnInitialInput: {
        control_state: 'waiting_action',
        disposition: 'not_pasted',
        report: { waitReason: 'input_surface_unavailable', terminal: terminal('modal') },
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code', prompt: 'original' })
    expect(worker.task.status).toBe('halted')
    expect(worker.incarnations[0].state).toBe('idle')

    await harness.sendToWorker(worker.worker_id, 'later')
    expect(fake.sendInputCalls).toHaveLength(0)

    await harness.sendToWorker(worker.worker_id, 'Enter', { raw: true })
    expect(fake.sendInputCalls.map((call) => [call.text, call.opts?.raw ?? false])).toEqual([
      ['Enter', true],
      ['original', false],
      ['later', false],
    ])
    await waitUntil(() => events.some(event => event.kind === 'state_changed' && event.detail?.kind === 'input_delivery_stalled'))
    expect(events.find((event) => event.kind === 'state_changed' && event.detail?.kind === 'input_delivery_stalled')?.detail).toMatchObject({
      to: 'idle',
      kind: 'input_delivery_stalled',
      wait_mode: 'action',
      wait_reason: 'input_surface_unavailable',
    })
  })

  it('CLI首投pending_in_ui不回队首、不重贴；raw处理后仅投递后续普通文本', async () => {
    const { harness, fake } = await makeHarness({
      implId: 'claude-code',
      spawnInitialInput: {
        control_state: 'waiting_action',
        disposition: 'pending_in_ui',
        report: { waitReason: 'input_pending', terminal: terminal('❯ original') },
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code', prompt: 'original' })
    await harness.sendToWorker(worker.worker_id, 'later')
    expect(fake.sendInputCalls).toHaveLength(0)

    await harness.sendToWorker(worker.worker_id, 'Enter', { raw: true })
    expect(fake.sendInputCalls.map((call) => [call.text, call.opts?.raw ?? false])).toEqual([
      ['Enter', true],
      ['later', false],
    ])
  })

  it('durable receipt pasted into CLI composer settles only after raw submission', async () => {
    const { harness } = await makeHarness({
      implId: 'claude-code',
      sendInputBehavior: async (_h, text, opts) => {
        if (!opts?.raw && text === 'bg') {
          throw new CliInputStallError('pending_in_ui', 'running', {
            waitReason: 'input_pending',
            terminal: terminal('❯ bg'),
          })
        }
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const settlements: string[] = []

    await harness.sendToWorker(worker.worker_id, 'bg', {
      dedupeKey: 'bg-shell:1',
      onSettled: async (settlement) => { settlements.push(settlement) },
    })
    expect(settlements).toEqual([])

    await harness.sendToWorker(worker.worker_id, 'Enter', { raw: true })
    expect(settlements).toEqual(['delivered'])
  })

  it('kill dead-letters a durable receipt already pasted into a CLI composer', async () => {
    const { harness } = await makeHarness({
      implId: 'claude-code',
      sendInputBehavior: async (_h, text, opts) => {
        if (!opts?.raw && text === 'bg') {
          throw new CliInputStallError('pending_in_ui', 'running', {
            waitReason: 'input_pending',
            terminal: terminal('❯ bg'),
          })
        }
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const settlements: string[] = []

    await harness.sendToWorker(worker.worker_id, 'bg', {
      dedupeKey: 'bg-shell:1',
      onSettled: async (settlement) => { settlements.push(settlement) },
    })
    await harness.killWorker(worker.worker_id, 'test')

    expect(settlements).toEqual(['dead_letter'])
  })

  it('adapter.spawn 失败 → 台账落 failed(经 queued→running→failed)、化身 exited(failed)、事件外发,错误抛给调用方', async () => {
    const boom = new Error('spawn 炸了')
    const { harness } = await makeHarness({ spawnShouldFail: boom })

    await expect(harness.spawnWorker(spawnParams())).rejects.toThrow('spawn 炸了')

    const listed = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(listed).toHaveLength(1)
    const worker = listed[0]
    expect(worker.task.status).toBe('halted')
    expect(worker.task.halt?.detail).toBe('spawn 炸了')
    expect(worker.incarnations[0].state).toBe('exited')
    expect(worker.incarnations[0].ended_reason).toBe('failed')

    const exitedEvents = events.filter((e) => e.kind === 'exited')
    expect(exitedEvents).toHaveLength(1)
    expect(exitedEvents[0].detail?.reason).toBe('spawn_failed')
    expect(exitedEvents[0].detail?.spawn_phase).toBe('spawn')
  })
})

describe('WorkerHarness.handleStateChange', () => {
  it('原生 activity 落盘后才通知 child trace 收割回调', async () => {
    let workersDir!: string
    let observed: Promise<unknown> | undefined
    const onNativeActivityCollected = vi.fn((handle: IncarnationHandle) => {
      observed = fs.readFile(join(workersDir, handle.worker_id, 'native-activity.json'), 'utf8')
        .then((raw) => JSON.parse(raw))
    })
    const assembled = await makeHarness({
      nativeTrace: [
        { ts: '2026-08-20T00:00:00.000Z', kind: 'message', role: 'assistant', summary: '已完成子步骤' },
      ],
    }, { onNativeActivityCollected })
    const { harness, workersDir: actualWorkersDir } = assembled
    workersDir = actualWorkersDir
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin' as const,
      session_ref: incarnation.session_ref,
    }

    harness.handleNativeActivity(handle)
    await waitUntil(() => onNativeActivityCollected.mock.calls.length === 1)

    await expect(observed).resolves.toMatchObject({
      cursors: [{ incarnation_id: incarnation.incarnation_id, offset: 1 }],
    })
  })

  it('assistant 原生 trace 只创建一条可重放 activity_available', async () => {
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, workersDir } = await makeHarness({
      nativeTrace: [
        { ts: '2026-08-20T00:00:00.000Z', kind: 'tool_call', role: 'assistant', summary: 'read file' },
        { ts: '2026-08-20T00:00:01.000Z', kind: 'message', role: 'assistant', summary: '已读取配置' },
      ],
    }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin' as const,
      session_ref: incarnation.session_ref,
    }

    harness.handleNativeActivity(handle)
    await waitUntil(async () => {
      try {
        const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
        return state.notifications[0]?.retry_after_at !== undefined
      } catch {
        return false
      }
    })
    expect(route).not.toHaveBeenCalled()
    harness.handleNativeActivity(handle)
    await new Promise((resolve) => setTimeout(resolve, 25))
    expect(route).not.toHaveBeenCalled()

    await deliverAfterQuietSupervision(harness, worker.worker_id)
    await waitUntil(async () => route.mock.calls.length === 1)

    expect(route).toHaveBeenCalledTimes(1)
    expect(route.mock.calls[0][1]).toMatchObject({
      kind: 'activity_available',
      detail: {
        from_cursor: 'opaque-activity-start',
        through_cursor: 'opaque-activity-two',
        has_error: false,
        quiet_supervision: true,
      },
    })
    expect(route.mock.calls[0][1].detail?.from_cursor).not.toBe('0')
    expect(route.mock.calls[0][1].detail?.through_cursor).not.toBe('2')
    expect(JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))).toMatchObject({
      cursors: [{ incarnation_id: incarnation.incarnation_id, offset: 2 }],
      notifications: [{ consumed_at: expect.any(String) }],
    })
  })

  it('纯 llm_call 技术事件不产生 activity_available', async () => {
    const route = vi.fn(async () => ({ consumed: true }))
    const collected = deferred()
    const { harness } = await makeHarness({
      nativeTrace: [{ ts: '2026-08-20T00:00:00.000Z', kind: 'llm_call', summary: 'llm end_turn' }],
    }, { onOperationNotification: route, onNativeActivityCollected: () => collected.resolve() })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin' as const,
      session_ref: incarnation.session_ref,
    }

    harness.handleNativeActivity(handle)
    await collected.promise

    expect(route).not.toHaveBeenCalled()
  })

  it('activity receipt 注册后保持 pending 且进程内去重，admit 回调才结算', async () => {
    let receipt: ActivityContextAdmissionReceipt | undefined
    const route = vi.fn(async (_managerKey, _event, incomingReceipt?: ActivityContextAdmissionReceipt) => {
      receipt = incomingReceipt
      return { consumed: false, registered: true }
    })
    const { harness, workersDir } = await makeHarness({
      nativeTrace: [{ ts: '2026-08-20T00:00:00.000Z', kind: 'error', summary: 'automatic compaction failed' }],
    }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin' as const,
      session_ref: incarnation.session_ref,
    }
    const internals = harness as unknown as {
      deliverNativeActivityNotifications(workerId: string): Promise<void>
    }

    harness.handleNativeActivity(handle)
    await waitUntil(() => route.mock.calls.length === 1)
    await internals.deliverNativeActivityNotifications(worker.worker_id)

    expect(route).toHaveBeenCalledTimes(1)
    expect(receipt).toBeDefined()
    let state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
    expect(state.notifications[0]).toMatchObject({ attempts: 0, has_error: true })
    expect(state.notifications[0]).not.toHaveProperty('consumed_at')

    await receipt!.admit()

    state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
    expect(state.notifications[0]).toMatchObject({ consumed_at: expect.any(String) })
  })

  it('并发投递同一 activity 通知只追加一次审计事件', async () => {
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, workersDir } = await makeHarness({
      nativeTrace: [{ ts: '2026-08-20T00:00:00.000Z', kind: 'message', role: 'assistant', summary: '完成了当前步骤' }],
    }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin' as const,
      session_ref: incarnation.session_ref,
    }
    const internals = harness as unknown as {
      collectNativeActivity(handle: IncarnationHandle): Promise<void>
      deliverNativeActivityNotifications(workerId: string): Promise<void>
      getEventLog(workerId: string): WorkerEventLog
      nativeActivityStore: NativeActivityStore
    }
    await internals.collectNativeActivity(handle)
    const notification = (await internals.nativeActivityStore.pending(worker.worker_id))[0]
    if (!notification) throw new Error('expected pending native activity notification')
    nowValue += QUIET_SUPERVISION_MS

    let releaseFirstAppend!: () => void
    const firstAppend = new Promise<void>((resolve) => { releaseFirstAppend = resolve })
    let enteredFirstAppend!: () => void
    const appendStarted = new Promise<void>((resolve) => { enteredFirstAppend = resolve })
    const eventLog = internals.getEventLog(worker.worker_id)
    const append = eventLog.append.bind(eventLog)
    let holdFirstAppend = true
    vi.spyOn(eventLog, 'append').mockImplementation(async (event) => {
      if (holdFirstAppend && event.kind === 'activity_available') {
        holdFirstAppend = false
        enteredFirstAppend()
        await firstAppend
      }
      await append(event)
    })
    const due = vi.spyOn(internals.nativeActivityStore, 'due')

    const firstDelivery = internals.deliverNativeActivityNotifications(worker.worker_id)
    await appendStarted
    const secondDelivery = internals.deliverNativeActivityNotifications(worker.worker_id)
    const dueCallsWhileFirstAppendWaits = due.mock.calls.length
    releaseFirstAppend()
    await Promise.all([firstDelivery, secondDelivery])

    const storedEvents = (await fs.readFile(join(workersDir, worker.worker_id, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as HarnessEvent)
      .filter((event) => event.kind === 'activity_available')
    expect(dueCallsWhileFirstAppendWaits).toBe(1)
    expect(storedEvents).toHaveLength(1)
    expect(route).toHaveBeenCalledTimes(1)
  })

  it('连续 assistant activity 在 Manager 未消费时合并为一个 high-water notification', async () => {
    const nativeTrace: NormalizedTraceEvent[] = [
      { ts: '2026-08-20T00:00:00.000Z', kind: 'message', role: 'assistant', summary: '先完成第一步' },
    ]
    const route = vi.fn(async () => ({ consumed: false }))
    const { harness, workersDir } = await makeHarness({ nativeTrace }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin' as const,
      session_ref: incarnation.session_ref,
    }

    harness.handleNativeActivity(handle)
    await waitUntil(async () => {
      try {
        const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
        return state.notifications[0]?.retry_after_at !== undefined
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    })
    const firstQuietAt = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
      .notifications[0].retry_after_at as string
    expect(route).not.toHaveBeenCalled()

    nativeTrace.push({ ts: '2026-08-20T00:00:01.000Z', kind: 'message', role: 'assistant', summary: '再完成第二步' })
    harness.handleNativeActivity(handle)
    await waitUntil(async () => {
      const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
      return state.cursors[0]?.offset === 2
    })

    const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
    expect(route).not.toHaveBeenCalled()
    expect(state.notifications).toHaveLength(1)
    expect(state.notifications[0]).toMatchObject({
      activity_from: 'opaque-activity-start',
      activity_through: 'opaque-activity-two',
      attempts: 0,
      event: {
        kind: 'activity_available',
        detail: {
          from_cursor: 'opaque-activity-start',
          through_cursor: 'opaque-activity-two',
          preview: '再完成第二步',
          has_error: false,
        },
      },
    })
    expect(Date.parse(state.notifications[0].retry_after_at)).toBeGreaterThan(Date.parse(firstQuietAt))
  })

  it('assistant/error 无论到达顺序如何，合并通知都保留 error 标记和最早起点', async () => {
    const orders: NormalizedTraceEvent[][] = [
      [
        { ts: '2026-08-20T00:00:00.000Z', kind: 'message', role: 'assistant', summary: '先有普通进展' },
        { ts: '2026-08-20T00:00:01.000Z', kind: 'error', summary: '随后失败' },
      ],
      [
        { ts: '2026-08-20T00:00:00.000Z', kind: 'error', summary: '先发生失败' },
        { ts: '2026-08-20T00:00:01.000Z', kind: 'message', role: 'assistant', summary: '随后补充说明' },
      ],
    ]

    for (const order of orders) {
      const nativeTrace = [order[0]]
      const route = vi.fn(async () => ({ consumed: false }))
      const { harness, workersDir } = await makeHarness({ nativeTrace }, { onOperationNotification: route })
      const worker = await harness.spawnWorker(spawnParams())
      const incarnation = worker.incarnations[0]
      const handle = {
        worker_id: worker.worker_id,
        incarnation_id: incarnation.incarnation_id,
        seq: incarnation.seq,
        impl: 'builtin' as const,
        session_ref: incarnation.session_ref,
      }

      harness.handleNativeActivity(handle)
      if (order[0].kind === 'error') {
        await waitUntil(() => route.mock.calls.length === 1)
      } else {
        await waitUntil(async () => {
          try {
            const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
            return state.notifications[0]?.retry_after_at !== undefined
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
            throw error
          }
        })
        expect(route).not.toHaveBeenCalled()
      }
      nativeTrace.push(order[1])
      harness.handleNativeActivity(handle)
      await waitUntil(async () => {
        const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
        return state.cursors[0]?.offset === 2 && state.notifications[0]?.has_error === true
      })
      if (order[0].kind !== 'error') {
        await waitUntil(() => route.mock.calls.length === 1)
      }

      const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
      expect(state.notifications).toHaveLength(1)
      expect(state.notifications[0]).toMatchObject({
        activity_from: 'opaque-activity-start',
        activity_through: 'opaque-activity-two',
        has_error: true,
        event: { kind: 'activity_available', detail: { has_error: true } },
      })
      // has_error 合并后必须立刻投递；route 已在上方 waitUntil 验证。
      expect(route.mock.calls.length).toBeGreaterThanOrEqual(1)
    }
  })

  it('error activity 在持久化和通知预览前使用既有脱敏器', async () => {
    const route = vi.fn(async () => ({ consumed: false }))
    const { harness, workersDir } = await makeHarness({
      nativeTrace: [{
        ts: '2026-08-20T00:00:00.000Z',
        kind: 'error',
        summary: 'upstream rejected secret-marker',
        detail: { message: 'upstream rejected secret-marker' },
      }],
    }, {
      onOperationNotification: route,
      redactFailureReason: (text) => text.replaceAll('secret-marker', '[redacted]'),
    })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]

    harness.handleNativeActivity({
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin',
      session_ref: incarnation.session_ref,
    })
    await waitUntil(() => route.mock.calls.length === 1)

    const raw = await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')
    expect(raw).not.toContain('secret-marker')
    expect(JSON.parse(raw)).toMatchObject({
      activities: [{ kind: 'error', summary: 'upstream rejected [redacted]' }],
      notifications: [{
        has_error: true,
        preview: 'upstream rejected [redacted]',
        event: { detail: { has_error: true, preview: 'upstream rejected [redacted]' } },
      }],
    })
  })

  it('runtime request diagnostics remain readable without creating Manager wake notifications', async () => {
    const route = vi.fn(async () => ({ consumed: false }))
    const { harness, workersDir } = await makeHarness({ nativeTrace: [{
      ts: '2026-09-21T00:00:00Z', kind: 'error', summary: 'request failed 502',
      detail: { kind: 'worker_runtime', version: 1, event: 'request_failed', runtime: {
        incarnation_id: 'inc', as_of: '2026-09-21T00:00:00Z', phase: 'preparing', error: '502',
      } },
    }] }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    harness.handleNativeActivity({ ...incarnation, impl: 'builtin', worker_id: worker.worker_id, session_ref: incarnation.session_ref })
    await waitUntil(async () => {
      try { return JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).cursors[0]?.offset === 1 }
      catch { return false }
    })
    expect(route).not.toHaveBeenCalled()
    expect(await harness.getLatestWorkerActivity(worker.worker_id, incarnation.incarnation_id!)).toBeUndefined()
    expect(await harness.getPersistedNativeActivityTrace(worker.worker_id, incarnation.incarnation_id!, { offset: 0 }))
      .toEqual({ events: [], nextCursor: { offset: 1 } })
  })

  it.each(['request_failed', 'idle'] as const)('runtime %s does not replace the latest effective Manager activity', async phase => {
    const nativeTrace: NormalizedTraceEvent[] = [{
      ts: '2026-09-21T00:00:00Z', kind: 'message', role: 'assistant', summary: 'verified result',
    }]
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, workersDir } = await makeHarness({ nativeTrace }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = { ...incarnation, impl: 'builtin' as const, worker_id: worker.worker_id, session_ref: incarnation.session_ref }
    harness.handleNativeActivity(handle)
    await waitUntil(async () => {
      try {
        return JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).notifications[0]?.retry_after_at !== undefined
      } catch { return false }
    })
    await deliverAfterQuietSupervision(harness, worker.worker_id)
    await waitUntil(() => route.mock.calls.length === 1)
    nativeTrace.push({ ts: '2026-09-21T00:00:01Z', kind: phase === 'idle' ? 'lifecycle' : 'error', summary: phase,
      detail: { kind: 'worker_runtime', version: 1, event: phase, runtime: {
        incarnation_id: incarnation.incarnation_id, as_of: '2026-09-21T00:00:01Z', phase: phase === 'idle' ? 'idle' : 'preparing',
      } },
    })
    harness.handleNativeActivity(handle)
    await waitUntil(async () => JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).cursors[0]?.offset === 2)
    expect(await harness.getLatestWorkerActivity(worker.worker_id, incarnation.incarnation_id!))
      .toMatchObject({ kind: 'assistant_text', summary: 'verified result' })
    const persisted = await harness.getPersistedNativeActivityTrace(worker.worker_id, incarnation.incarnation_id!, { offset: 0 })
    expect(persisted.events).toHaveLength(1)
    expect(persisted.nextCursor.offset).toBe(2)
    expect(route).toHaveBeenCalledTimes(1)
  })

  it('投递旧 activity 时出现新片段，会继续投递新的 high-water 而不错误消费', { timeout: 15_000 }, async () => {
    const nativeTrace: NormalizedTraceEvent[] = [
      { ts: '2026-08-20T00:00:00.000Z', kind: 'message', role: 'assistant', summary: 'first activity' },
    ]
    let releaseFirst!: () => void
    const firstDelivery = new Promise<void>((resolve) => { releaseFirst = resolve })
    const route = vi.fn(async () => {
      if (route.mock.calls.length === 1) await firstDelivery
      return { consumed: true }
    })
    const { harness, workersDir } = await makeHarness({ nativeTrace }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin' as const,
      session_ref: incarnation.session_ref,
    }

    harness.handleNativeActivity(handle)
    await waitUntil(async () => {
      try {
        return JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).notifications[0]?.retry_after_at !== undefined
      } catch { return false }
    })
    const internals = harness as unknown as {
      deliverNativeActivityNotifications(workerId: string): Promise<void>
    }
    // 不能 await 投递：route 会卡住等 releaseFirst（与原测试同构）。
    nowValue += QUIET_SUPERVISION_MS
    void internals.deliverNativeActivityNotifications(worker.worker_id)
    await waitUntil(() => route.mock.calls.length === 1)
    nativeTrace.push({ ts: '2026-08-20T00:00:01.000Z', kind: 'message', role: 'assistant', summary: 'second activity' })
    harness.handleNativeActivity(handle)
    await waitUntil(async () => JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).cursors[0]?.offset === 2)
    releaseFirst()
    // 首轮 admit 因 high-water 已合并而 stale（不记 attempts，只触发再投递）；
    // 合并已刷新冷场时钟，等窗口到期后再投一次合并后的 high-water。
    await waitUntil(async () => {
      const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
      return state.notifications[0]?.activity_through === 'opaque-activity-two'
        && state.notifications[0]?.retry_after_at !== undefined
        && state.notifications[0]?.consumed_at === undefined
    })
    await deliverAfterQuietSupervision(harness, worker.worker_id)
    await waitUntil(() => route.mock.calls.length === 2)
    await waitUntil(async () => {
      const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
      return typeof state.notifications[0]?.consumed_at === 'string'
    })

    expect(route.mock.calls[1][1]).toMatchObject({
      detail: { from_cursor: 'opaque-activity-start', through_cursor: 'opaque-activity-two', quiet_supervision: true },
    })
    const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
    expect(state.notifications[0]).toMatchObject({ activity_through: 'opaque-activity-two', consumed_at: expect.any(String) })
  })

  it('无错误 activity 投递失败后按退避重投；新进度会刷新冷场时钟', async () => {
    const nativeTrace: NormalizedTraceEvent[] = [
      { ts: '2026-08-20T00:00:00.000Z', kind: 'message', role: 'assistant', summary: 'first activity' },
    ]
    const route = vi.fn(async () => ({ consumed: false }))
    const { harness, workersDir } = await makeHarness({ nativeTrace }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin' as const,
      session_ref: incarnation.session_ref,
    }
    const internals = harness as unknown as {
      deliverNativeActivityNotifications(workerId: string): Promise<void>
    }

    harness.handleNativeActivity(handle)
    await waitUntil(async () => {
      try {
        return JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).notifications[0]?.retry_after_at !== undefined
      } catch { return false }
    })
    await deliverAfterQuietSupervision(harness, worker.worker_id)
    await waitUntil(() => route.mock.calls.length === 1)
    await waitUntil(async () => {
      const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
      return state.notifications[0]?.attempts === 1
    })
    let state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
    expect(state.notifications[0]).toMatchObject({ attempts: 1, retry_after_at: expect.any(String) })
    const firstRetryAt = state.notifications[0].retry_after_at
    expect(Date.parse(firstRetryAt) - nowValue).toBe(30_000)

    nativeTrace.push({ ts: '2026-08-20T00:00:01.000Z', kind: 'message', role: 'assistant', summary: 'merged activity' })
    harness.handleNativeActivity(handle)
    await waitUntil(async () => JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).cursors[0]?.offset === 2)
    state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
    expect(route).toHaveBeenCalledTimes(1)
    expect(state.notifications[0]).toMatchObject({
      attempts: 0,
      activity_through: 'opaque-activity-two',
    })
    expect(Date.parse(state.notifications[0].retry_after_at) - nowValue).toBeGreaterThanOrEqual(QUIET_SUPERVISION_MS - 5_000)
    expect(Date.parse(state.notifications[0].retry_after_at) - nowValue).toBeLessThanOrEqual(QUIET_SUPERVISION_MS + 5_000)

    await deliverAfterQuietSupervision(harness, worker.worker_id)
    await waitUntil(() => route.mock.calls.length === 2)
    await waitUntil(async () => {
      const next = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
      return next.notifications[0]?.attempts === 1
    })
    state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))

    const delays = [60_000, 120_000, 300_000, 300_000]
    for (let attempt = 2; attempt <= 5; attempt++) {
      const previousRetryAt = Date.parse(state.notifications[0].retry_after_at)
      nowValue = previousRetryAt - 1_000
      await internals.deliverNativeActivityNotifications(worker.worker_id)
      state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
      expect(state.notifications[0].attempts).toBe(attempt)
      expect(Date.parse(state.notifications[0].retry_after_at) - previousRetryAt).toBe(delays[attempt - 2] + 1_000)
    }
    expect(route).toHaveBeenCalledTimes(6)
  })

  it('tool-only 原生 trace 只推进 high-water，不唤醒 Manager', async () => {
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, workersDir } = await makeHarness({
      nativeTrace: [{ ts: '2026-08-20T00:00:00.000Z', kind: 'tool_call', role: 'assistant', summary: 'read file' }],
    }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]

    harness.handleNativeActivity({
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin',
      session_ref: incarnation.session_ref,
    })
    await waitUntil(async () => {
      try {
        const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
        return state.cursors[0]?.offset === 1
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    })

    expect(route).not.toHaveBeenCalled()
  })

  it('无错误 activity 冷场不足 15 分钟不唤醒；满 15 分钟恰好一次监督唤醒', async () => {
    const nativeTrace: NormalizedTraceEvent[] = [
      { ts: '2026-08-20T00:00:00.000Z', kind: 'message', role: 'assistant', summary: '进展 A' },
    ]
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, workersDir } = await makeHarness({ nativeTrace }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin' as const,
      session_ref: incarnation.session_ref,
    }
    const internals = harness as unknown as {
      deliverNativeActivityNotifications(workerId: string): Promise<void>
    }

    harness.handleNativeActivity(handle)
    await waitUntil(async () => {
      try {
        return JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).notifications[0]?.retry_after_at !== undefined
      } catch { return false }
    })
    let quietAt = Date.parse(JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).notifications[0].retry_after_at)
    nowValue = quietAt - 2_000
    await internals.deliverNativeActivityNotifications(worker.worker_id)
    expect(route).not.toHaveBeenCalled()

    nativeTrace.push({ ts: '2026-08-20T00:00:01.000Z', kind: 'message', role: 'assistant', summary: '进展 B' })
    harness.handleNativeActivity(handle)
    await waitUntil(async () => JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).cursors[0]?.offset === 2)
    quietAt = Date.parse(JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).notifications[0].retry_after_at)
    nowValue = quietAt - 2_000
    await internals.deliverNativeActivityNotifications(worker.worker_id)
    expect(route).not.toHaveBeenCalled()

    nowValue = quietAt
    await internals.deliverNativeActivityNotifications(worker.worker_id)
    await waitUntil(() => route.mock.calls.length === 1)
    expect(route.mock.calls[0][1]).toMatchObject({
      kind: 'activity_available',
      detail: {
        quiet_supervision: true,
        has_error: false,
        through_cursor: 'opaque-activity-two',
        preview: '进展 B',
      },
    })
  })

  it('has_error=true 仍立刻唤醒且不打冷场标记', async () => {
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness } = await makeHarness({
      nativeTrace: [{ ts: '2026-08-20T00:00:00.000Z', kind: 'error', summary: 'boom' }],
    }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    harness.handleNativeActivity({
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin',
      session_ref: incarnation.session_ref,
    })
    await waitUntil(() => route.mock.calls.length === 1)
    expect(route.mock.calls[0][1]).toMatchObject({
      kind: 'activity_available',
      detail: { has_error: true },
    })
    expect(route.mock.calls[0][1].detail?.quiet_supervision).toBeUndefined()
  })

  it('五分钟活性巡检会无 TUI 对账 CLI 原生 session，作为文件监听的漏事件兜底', async () => {
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, fake, workersDir } = await makeHarness({
      implId: 'claude-code',
      nativeTrace: [{ ts: '2026-08-20T00:00:00.000Z', kind: 'message', role: 'assistant', summary: 'missed file watch activity' }],
    }, { onOperationNotification: route })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })

    await harness.sweepLiveness()
    await waitUntil(async () => {
      try {
        return JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).notifications[0]?.retry_after_at !== undefined
      } catch { return false }
    })
    expect(route).not.toHaveBeenCalled()

    nowValue += QUIET_SUPERVISION_MS
    await harness.sweepLiveness()

    expect(route).toHaveBeenCalledWith(
      `test::friend-1`,
      expect.objectContaining({
        worker_id: worker.worker_id,
        kind: 'activity_available',
        detail: expect.objectContaining({ quiet_supervision: true }),
      }),
      expect.objectContaining({ notification_id: expect.any(String), activity_through: 'opaque-activity-one' }),
    )
    expect(fake.readTerminalCalls).toEqual([])
  })

  it('未消费的 activity 和 completed turn 通知会从持久记录重放', async () => {
    let consume = false
    const route = vi.fn(async () => ({ consumed: consume }))
    const { harness, workersDir } = await makeHarness({
      nativeTrace: [{ ts: '2026-08-20T00:00:00.000Z', kind: 'message', role: 'assistant', summary: '待交付' }],
    }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin' as const,
      session_ref: incarnation.session_ref,
    }

    harness.handleNativeActivity(handle)
    await waitUntil(async () => {
      try {
        return JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).notifications[0]?.retry_after_at !== undefined
      } catch { return false }
    })
    expect(route).not.toHaveBeenCalled()
    harness.handleStateChange(handle, 'idle', { completionSource: 'builtin_end_turn' })
    await waitUntil(async () => (await harness.getWorkerTurn(worker.worker_id)) !== undefined)
    await waitUntil(() => route.mock.calls.some(([, event]) => event.kind === 'turn_completed'))
    // 完成回合会结算同化身未投递的无错误 activity，不再另走冷场监督。
    await waitUntil(async () => {
      const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
      return state.notifications
        .filter((item: { event?: { kind?: string }; consumed_at?: string; has_error?: boolean }) =>
          item.event?.kind === 'activity_available' && item.has_error !== true)
        .every((item: { consumed_at?: string }) => typeof item.consumed_at === 'string')
    })
    consume = true
    nowValue += QUIET_SUPERVISION_MS
    await harness.reconcileNativeActivityOnStartup()
    const activityStore = (harness as unknown as { nativeActivityStore: NativeActivityStore }).nativeActivityStore
    await waitUntil(async () => (await activityStore.pending(worker.worker_id)).length === 0)

    expect(route.mock.calls.map((call) => call[1].kind)).not.toContain('activity_available')
    expect(route.mock.calls.map((call) => call[1].kind)).toContain('turn_completed')
    expect((await harness.getWorkerTurn(worker.worker_id))?.disposition).toEqual({ status: 'pending' })
  })

  it('turn_completed 后不再对同一段无错误 activity 发冷场监督', async () => {
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, workersDir } = await makeHarness({
      nativeTrace: [{ ts: '2026-08-20T00:00:00.000Z', kind: 'message', role: 'assistant', summary: '回合内进展' }],
    }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin' as const,
      session_ref: incarnation.session_ref,
    }

    harness.handleNativeActivity(handle)
    await waitUntil(async () => {
      try {
        return JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).notifications[0]?.retry_after_at !== undefined
      } catch { return false }
    })
    expect(route).not.toHaveBeenCalled()

    harness.handleStateChange(handle, 'idle', { completionSource: 'builtin_end_turn' })
    await waitUntil(() => route.mock.calls.some(([, event]) => event.kind === 'turn_completed'))
    await waitUntil(async () => {
      const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
      return typeof state.notifications.find((item: { event?: { kind?: string } }) => item.event?.kind === 'activity_available')?.consumed_at === 'string'
    })

    await deliverAfterQuietSupervision(harness, worker.worker_id)
    await new Promise((resolve) => setTimeout(resolve, 30))

    expect(route.mock.calls.filter(([, event]) => event.kind === 'activity_available')).toEqual([])
    expect(route.mock.calls.some(([, event]) => event.detail?.quiet_supervision === true)).toBe(false)
  })

  it('启动重放旧版数字 offset activity 前原子升级为 durable opaque cursor', async () => {
    const route = vi.fn(async (
      _managerKey: ManagerKey,
      _event: HarnessEvent,
      receipt?: ActivityContextAdmissionReceipt,
    ) => {
      await receipt?.admit()
      return { consumed: false, registered: true }
    })
    const { harness, workersDir } = await makeHarness({}, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const activityStore = new NativeActivityStore(workersDir)
    await activityStore.record({
      worker_id: worker.worker_id,
      manager_key: `test::friend-1` as ManagerKey,
      incarnation_id: incarnation.incarnation_id,
      impl: incarnation.impl,
      seq: incarnation.seq,
      activity_from: '0',
      activity_through: '1',
      preview: 'legacy pending activity',
      has_error: true,
      event: {
        ts: '2026-08-20T00:00:00.000Z',
        kind: 'activity_available',
        worker_id: worker.worker_id,
        seq: incarnation.seq,
        detail: {
          incarnation_id: incarnation.incarnation_id,
          from_cursor: '0',
          through_cursor: '1',
          preview: 'legacy pending activity',
          has_error: true,
        },
      },
    })

    await harness.reconcileNativeActivityOnStartup()

    await waitUntil(async () => (await activityStore.pending(worker.worker_id)).length === 0)
    expect(route).toHaveBeenCalledWith(
      `test::friend-1`,
      expect.objectContaining({
        kind: 'activity_available',
        detail: expect.objectContaining({
          from_cursor: 'opaque-activity-start',
          through_cursor: 'opaque-activity-one',
        }),
      }),
      expect.objectContaining({ activity_through: 'opaque-activity-one' }),
    )
    const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
    expect(state.notifications[0]).toMatchObject({
      activity_from: 'opaque-activity-start',
      activity_through: 'opaque-activity-one',
      consumed_at: expect.any(String),
      event: {
        detail: {
          from_cursor: 'opaque-activity-start',
          through_cursor: 'opaque-activity-one',
        },
      },
    })
  })

  it('旧版 activity cursor 升级失败时保留通知并按既有退避记账', async () => {
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, workersDir } = await makeHarness({}, {
      onOperationNotification: route,
      mintActivityCursor: async () => { throw new Error('cursor store unavailable') },
    })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const activityStore = new NativeActivityStore(workersDir)
    await activityStore.record({
      worker_id: worker.worker_id,
      manager_key: `test::friend-1` as ManagerKey,
      incarnation_id: incarnation.incarnation_id,
      impl: incarnation.impl,
      seq: incarnation.seq,
      activity_from: '0',
      activity_through: '1',
      preview: 'legacy pending activity',
      has_error: true,
      event: {
        ts: '2026-08-20T00:00:00.000Z',
        kind: 'activity_available',
        worker_id: worker.worker_id,
        seq: incarnation.seq,
        detail: { from_cursor: '0', through_cursor: '1', preview: 'legacy pending activity', has_error: true },
      },
    })
    const logError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await harness.reconcileNativeActivityOnStartup()

    await waitUntil(() => logError.mock.calls.some(([message]) => String(message).includes('native activity notification failed')))
    expect(route).not.toHaveBeenCalled()
    const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
    expect(state.notifications[0]).toMatchObject({
      activity_from: '0',
      activity_through: '1',
      attempts: 1,
      retry_after_at: expect.any(String),
    })
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('native activity notification failed'),
      expect.any(Error),
    )
  })

  it('启动只为未观察过的活跃会话建立高水位，不把已有文本当作新 activity', async () => {
    const route = vi.fn(async () => ({ consumed: true }))
    const nativeTrace = [{ ts: '2026-08-20T00:00:00.000Z', kind: 'message' as const, role: 'assistant' as const, summary: '升级前的历史文本' }]
    const { harness, workersDir } = await makeHarness({ nativeTrace }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin' as const,
      session_ref: incarnation.session_ref,
    }

    await harness.reconcileNativeActivityOnStartup()

    expect(route).not.toHaveBeenCalled()
    expect(JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))).toMatchObject({
      cursors: [expect.objectContaining({ incarnation_id: incarnation.incarnation_id, offset: 1 })],
      activities: [],
      notifications: [],
    })

    nativeTrace.push({ ts: '2026-08-20T00:00:01.000Z', kind: 'message', role: 'assistant', summary: '重启后的新文本' })
    harness.handleNativeActivity(handle)
    await waitUntil(async () => {
      try {
        return JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).notifications[0]?.retry_after_at !== undefined
      } catch { return false }
    })
    expect(route).not.toHaveBeenCalled()
    await deliverAfterQuietSupervision(harness, worker.worker_id)
    await waitUntil(() => route.mock.calls.length === 1)
    expect(route).toHaveBeenCalledWith(
      `test::friend-1`,
      expect.objectContaining({
        kind: 'activity_available',
        detail: expect.objectContaining({
          from_cursor: 'opaque-activity-one',
          through_cursor: 'opaque-activity-two',
          quiet_supervision: true,
        }),
      }),
      expect.objectContaining({ notification_id: expect.any(String), activity_through: 'opaque-activity-two' }),
    )
  })

  it('终态化身不再重读原生会话或制造 activity 通知', async () => {
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, fake, workersDir } = await makeHarness({
      nativeTrace: [{ ts: '2026-08-20T00:00:00.000Z', kind: 'message', role: 'assistant', summary: '历史结论' }],
    }, { onOperationNotification: route })
    const worker = await harness.spawnWorker(spawnParams())
    const handle = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }
    fake.emitStateChange(handle, 'exited', undefined, 'completed')
    await waitUntil(async () => (await harness.listWorkers(`test::friend-1` as ManagerKey))[0]?.task.status === 'halted')
    await waitUntil(async () => JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8')).cursors[0]?.offset === 1)
    // 终态后无错误 activity 不唤醒；未读冷场责任在投递时直接结算。
    await waitUntil(async () => {
      const state = JSON.parse(await fs.readFile(join(workersDir, worker.worker_id, 'native-activity.json'), 'utf8'))
      const pending = state.notifications.filter((item: { consumed_at?: string }) => item.consumed_at === undefined)
      return pending.length === 0
    })
    expect(route.mock.calls.filter(([, event]) => event.kind === 'activity_available')).toEqual([])
    route.mockClear()
    const readTrace = vi.spyOn(fake, 'readTrace')
    const internals = harness as unknown as { collectNativeActivity(handle: typeof handle): Promise<void> }

    await internals.collectNativeActivity(handle)
    await harness.reconcileNativeActivityOnStartup()

    expect(readTrace).not.toHaveBeenCalled()
    expect(route.mock.calls.filter(([, event]) => event.kind === 'activity_available')).toEqual([])
  })

  it('单个原生会话读取失败不阻断其它 worker 的 activity 基线对账', async () => {
    const route = vi.fn(async () => ({ consumed: true }))
    const { harness, fake, workersDir } = await makeHarness({}, { onOperationNotification: route })
    const unreadable = await harness.spawnWorker(spawnParams({ title: '不可读会话' }))
    const readable = await harness.spawnWorker(spawnParams({ title: '可读会话' }))
    vi.spyOn(fake, 'readTrace').mockImplementation(async (handle) => {
      if (handle.worker_id === unreadable.worker_id) throw new Error('session unavailable')
      return {
        events: [{ ts: '2026-08-20T00:00:00.000Z', kind: 'message', role: 'assistant', summary: '后续 worker 的进展' }],
        nextCursor: { offset: 1 },
      }
    })
    const logError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(harness.reconcileNativeActivityOnStartup()).resolves.toBeUndefined()

    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining(`native activity reconciliation failed for ${unreadable.worker_id}#1`),
      expect.any(Error),
    )
    const readableState = JSON.parse(await fs.readFile(join(workersDir, readable.worker_id, 'native-activity.json'), 'utf8'))
    expect(readableState.cursors).toEqual([expect.objectContaining({ incarnation_id: readable.incarnations[0].incarnation_id, offset: 1 })])
    expect(route).not.toHaveBeenCalled()
  })

  it('单个 control operation store 读取失败不阻断其它 worker 的对账', async () => {
    const { harness } = await makeHarness()
    const unavailable = await harness.spawnWorker(spawnParams({ title: '不可读 control store' }))
    const later = await harness.spawnWorker(spawnParams({ title: '后续 control store' }))
    const controlOperationStore = (harness as unknown as {
      controlOperationStore: { active(workerId: string): Promise<unknown[]> }
    }).controlOperationStore
    const active = vi.spyOn(controlOperationStore, 'active').mockImplementation(async (workerId) => {
      if (workerId === unavailable.worker_id) throw new Error('control store unavailable')
      return []
    })
    const logError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(harness.reconcileControlOperationsOnStartup()).resolves.toBeUndefined()

    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining(`control operation reconciliation failed for ${unavailable.worker_id}`),
      expect.any(Error),
    )
    expect(active).toHaveBeenCalledWith(later.worker_id)
  })

  it('activity 通知落盘失败不阻断已确认的回合和状态事件', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    const activityStore = (harness as unknown as { nativeActivityStore: NativeActivityStore }).nativeActivityStore
    const persistError = vi.spyOn(activityStore, 'record').mockRejectedValueOnce(new Error('activity disk unavailable'))
    const logError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    events.length = 0

    fake.emitStateChange(
      { worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` },
      'idle',
    )
    await waitUntil(() => events.some((event) => event.kind === 'state_changed'))

    expect((await harness.getWorkerTurn(worker.worker_id))?.disposition).toEqual({ status: 'pending' })
    expect(events.find((event) => event.kind === 'state_changed')?.detail).toMatchObject({
      to: 'idle',
      turn_id: expect.any(String),
      turn_pending: true,
    })
    expect(persistError).toHaveBeenCalledOnce()
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining('failed to persist completed-turn notification'),
      expect.any(Error),
    )
  })

  it('Manager 路由下的游离通知失败只记录，不形成未处理拒绝', async () => {
    const { harness, fake } = await makeHarness({}, { onOperationNotification: async () => ({ consumed: false }) })
    const worker = await harness.spawnWorker(spawnParams())
    const internals = harness as unknown as {
      createPendingTurn(
        managerKey: ManagerKey,
        handle: IncarnationHandle,
        report: StateChangeReport,
        completedAt: string,
      ): Promise<unknown>
      deliverNativeActivityNotifications(workerId: string): Promise<void>
      deliverControlOperationNotifications(workerId: string): Promise<void>
    }
    const activityError = new Error('native activity store unavailable')
    const controlError = new Error('control operation store unavailable')
    const activityDelivery = vi.spyOn(internals, 'deliverNativeActivityNotifications').mockRejectedValueOnce(activityError)
    const controlDelivery = vi.spyOn(internals, 'deliverControlOperationNotifications').mockRejectedValueOnce(controlError)
    const logError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    const incarnation = worker.incarnations[0]
    await internals.createPendingTurn(
      `test::friend-1` as ManagerKey,
      {
        worker_id: worker.worker_id,
        incarnation_id: incarnation.incarnation_id,
        seq: incarnation.seq,
        impl: 'builtin',
        session_ref: incarnation.session_ref,
      },
      { completionSource: 'builtin_end_turn' },
      '2026-01-01T00:00:00.000Z',
    )
    await waitUntil(async () => activityDelivery.mock.calls.length === 1)
    await expect(harness.requestWorkerStop(worker.worker_id)).resolves.toMatchObject({ status: 'succeeded' })
    await waitUntil(async () => controlDelivery.mock.calls.length === 1)

    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining(`native activity notification delivery failed for ${worker.worker_id}`),
      activityError,
    )
    expect(logError).toHaveBeenCalledWith(
      expect.stringContaining(`control operation notification delivery failed for ${worker.worker_id}`),
      controlError,
    )
  })

  it('状态回调驱动台账 task.status 与化身 state,turn 边界经 turn_completed 单醒外发', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }, 'idle')

    // 完成回合边界的唯一唤醒是 enriched turn_completed（durable 通道，落 events.jsonl）
    const stateEvents = await readTurnCompleted(harness, worker.worker_id)

    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w.task.status).toBe('halted')
    expect(w.incarnations[0].state).toBe('idle')

    expect(stateEvents).toHaveLength(1)
    expect(stateEvents[0].detail).toMatchObject({ to: 'idle', turn_pending: true, turn_id: expect.any(String) })
    // 单醒：同拍不再另发 state_changed 唤醒
    expect(events.filter((e) => e.kind === 'state_changed')).toHaveLength(0)

    // 化身自然结束(非 kill)→ exited;task 已在 idle 拍落 halted,不再二次迁移
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }, 'exited')
    await waitUntil(async () => {
      const [w2] = await harness.listWorkers(`test::friend-1` as ManagerKey)
      return w2.incarnations[0].state === 'exited'
    })
    const [w2] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w2.task.status).toBe('halted')
    expect(w2.incarnations[0].ended_reason).toBe('completed')
  })

  it('异步 stop 在 exited 状态回调后才结算并取消任务', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    const handle: IncarnationHandle = {
      worker_id: worker.worker_id,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: 'builtin',
      session_ref: incarnation.session_ref,
    }
    vi.spyOn(fake, 'kill').mockImplementation(async (h) => {
      fake.killCalls.push(h)
    })

    await expect(harness.requestWorkerStop(worker.worker_id)).resolves.toMatchObject({ status: 'verifying' })
    expect((await harness.listWorkers(`test::friend-1` as ManagerKey))[0].task.status).toBe('running')

    const store = (harness as unknown as { controlOperationStore: WorkerControlOperationStore }).controlOperationStore
    const transition = store.transition.bind(store), settling = deferred(), release = deferred()
    vi.spyOn(store, 'transition').mockImplementation(async (...args) => {
      if (args[2] === 'succeeded') { settling.resolve(); await release.promise }
      return transition(...args)
    })
    try {
      fake.emitStateChange(handle, 'exited', undefined, 'killed')
      await settling.promise
      expect((await harness.listWorkers(`test::friend-1` as ManagerKey))[0].task.status).toBe('closed')
      expect(await harness.getWorkerControlOperations(worker.worker_id)).toMatchObject([{ status: 'verifying' }])
    } finally { release.resolve() }
    await waitUntil(async () => (await harness.getWorkerControlOperations(worker.worker_id)).length === 0)
    expect(await harness.getWorkerControlOperations(worker.worker_id)).toEqual([])
    await (harness as any).deliverControlOperationNotifications(worker.worker_id)
  })

  it('已停止主线后的 fork stop 抛错由核验收口，不把整次 stop 判为 failed', async () => {
    const { harness, fake } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    await harness.queryWorker(worker.worker_id, '侧问一下')
    const originalState = fake.state.bind(fake)
    const logWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    vi.spyOn(fake, 'stop').mockImplementation(async (handle) => {
      if (handle.seq === 2) throw new Error('fork is no longer resident')
      await fake.kill(handle)
    })
    vi.spyOn(fake, 'state').mockImplementation(async (handle) => {
      // The adapter's process-local fork is gone, while its durable native state confirms exit.
      if (handle.seq === 2) return 'exited'
      return originalState(handle)
    })

    await expect(harness.requestWorkerStop(worker.worker_id)).resolves.toMatchObject({ status: 'succeeded' })

    const [stored] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(stored.task.status).toBe('closed')
    expect(stored.incarnations).toEqual(expect.arrayContaining([
      expect.objectContaining({ seq: 1, state: 'exited', ended_reason: 'killed' }),
      expect.objectContaining({ seq: 2, state: 'exited', ended_reason: 'killed' }),
    ]))
    expect(logWarn).toHaveBeenCalledWith(
      expect.stringContaining(`failed to stop registered fork ${worker.worker_id}#2`),
      expect.any(Error),
    )
  })

  it('停止核验的 bg 查询异常结算 unknown，不遗留 verifying operation', async () => {
    const { harness } = await makeHarness({}, {
      hasRunningBg: async () => { throw new Error('bg registry unavailable') },
    })
    const worker = await harness.spawnWorker(spawnParams())

    await expect(harness.requestWorkerStop(worker.worker_id)).resolves.toMatchObject({
      status: 'unknown',
      detail: 'bg registry unavailable',
    })

    expect(await harness.getWorkerControlOperations(worker.worker_id)).toEqual([])
    expect((await harness.listWorkers(`test::friend-1` as ManagerKey))[0].task.status).toBe('running')
  })

  it('stop 核验 unknown 且无 bg → task 落 halted(stop_unverified)，operation_settled 携带 halted(现网缺口修复)', async () => {
    const opEvents: HarnessEvent[] = []
    const { harness, fake } = await makeHarness({}, {
      hasRunningBg: async () => false,
      onOperationNotification: async (_managerKey, e) => { opEvents.push(e); return { consumed: true } },
    })
    const worker = await harness.spawnWorker(spawnParams())
    // 核验阶段 adapter.state 不可用 → 结算 unknown
    vi.spyOn(fake, 'state').mockRejectedValue(new Error('tmux session gone'))

    await expect(harness.requestWorkerStop(worker.worker_id)).resolves.toMatchObject({ status: 'unknown' })

    const [stored] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(stored.task.status).toBe('halted')
    expect(stored.task.halt?.stop_unverified).toBe(true)
    // 修复前：这次 halted 迁移没有任何事件携带，Admin 收不到推送；现在由唯一回执承载。
    await waitUntil(() => opEvents.some((e) => e.kind === 'operation_settled'))
    const settled = opEvents.find((e) => e.kind === 'operation_settled')!
    expect(settled.detail?.status).toBe('unknown')
    expect(settled.task_status).toBe('halted')
  })

  it('同步 stop 退出在核验 unknown 后仍保留 task 状态，重启对账也不改写成 cancelled 或 failed', async () => {
    const { harness, fake } = await makeHarness({}, { hasRunningBg: async () => true })
    const worker = await harness.spawnWorker(spawnParams())
    const incarnation = worker.incarnations[0]
    vi.spyOn(fake, 'kill').mockImplementation(async (handle) => {
      fake.killCalls.push(handle)
      fake.emitStateChange(handle, 'exited', undefined, 'killed')
    })

    await expect(harness.requestWorkerStop(worker.worker_id)).resolves.toMatchObject({
      status: 'unknown',
      detail: 'worker-owned background execution remains active',
    })
    await waitUntil(async () => {
      const [stored] = await harness.listWorkers(`test::friend-1` as ManagerKey)
      return stored.task.status === 'running' && stored.incarnations[0].state === 'exited'
    })

    await expect(harness.reconcileOnStartup()).resolves.toMatchObject({ unchanged: [worker.worker_id] })
    const [stored] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(stored.task.status).toBe('running')
    expect(stored.incarnations[0]).toMatchObject({
      incarnation_id: incarnation.incarnation_id,
      state: 'exited',
      ended_reason: 'killed',
    })
  })

  it('idle 且名下仍有运行中的 bg shell 时保持 running，而不是 waiting_input', async () => {
    const { harness, fake } = await makeHarness({}, { hasRunningBg: async () => true })
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange(
      { worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` },
      'idle',
    )

    await waitUntil(async () => (await harness.listWorkers(`test::friend-1` as ManagerKey))[0]?.incarnations[0]?.state === 'idle')
    const [stored] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(stored.task.status).toBe('running')
  })

  it('idle 且 bg 退出通知尚未入 inbox 时保持 running，通知完成后无 bg 才能 waiting_input', async () => {
    const { harness, fake } = await makeHarness({}, { hasRunningBg: async () => false })
    const worker = await harness.spawnWorker(spawnParams())
    const complete = harness.beginBgNotification(worker.worker_id)
    const handle = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }

    fake.emitStateChange(handle, 'idle')
    await waitUntil(async () => (await harness.listWorkers(`test::friend-1` as ManagerKey))[0]?.incarnations[0]?.state === 'idle')
    expect((await harness.listWorkers(`test::friend-1` as ManagerKey))[0].task.status).toBe('running')

    complete()
    fake.emitStateChange(handle, 'idle')
    await waitUntil(async () => (await harness.listWorkers(`test::friend-1` as ManagerKey))[0]?.task.status === 'halted')
  })

  it('CLI交互Notification映射为固定manager-facing detail，不泄漏内部notification对象', async () => {
    const { harness } = await makeHarness({ implId: 'claude-code' })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    events.length = 0
    const h: IncarnationHandle = {
      worker_id: worker.worker_id,
      seq: 1,
      impl: 'claude-code',
      session_ref: `ref-${worker.worker_id}#1`,
    }

    harness.handleStateChange(h, 'idle', {
      waitReason: 'interaction_required',
      terminal: terminal('AskUserQuestion\n  Yes\n  No'),
      ui: { fingerprint: 'question:yes-no', actions: UI_ACTIONS },
      notification: { type: 'permission_prompt', message: 'Choose', title: 'Question' },
    })
    await waitUntil(() => events.some((event) => event.kind === 'interaction_required'))

    const detail = events.find((event) => event.kind === 'interaction_required')?.detail
    expect(detail).toMatchObject({
      to: 'idle',
      wait_mode: 'action',
      wait_reason: 'interaction_required',
      notification_type: 'permission_prompt',
      message: 'Choose',
      title: 'Question',
    })
    expect(detail).toMatchObject({ snapshot_id: expect.any(String), actions: UI_ACTIONS })
    expect(detail).not.toHaveProperty('notification')
  })

  it('自动处理失败也把同一受限 UI snapshot 和 actions 直接交给 Manager', async () => {
    const { harness } = await makeHarness({ implId: 'claude-code' })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    events.length = 0
    const h: IncarnationHandle = {
      worker_id: worker.worker_id,
      seq: 1,
      impl: 'claude-code',
      session_ref: `ref-${worker.worker_id}#1`,
    }

    harness.handleStateChange(h, 'idle', {
      waitReason: 'interaction_required',
      terminal: terminal('Exit plan mode?'),
      ui: { fingerprint: 'claude_exit_plan:1-2', actions: UI_ACTIONS },
      notification: { type: 'automatic_interaction_failed' },
    })
    await waitUntil(() => events.some((event) => event.kind === 'interaction_required'))

    expect(events.find((event) => event.kind === 'interaction_required')?.detail).toMatchObject({
      notification_type: 'automatic_interaction_failed',
      text: 'Exit plan mode?',
      snapshot_id: expect.any(String),
      snapshot_expires_at: expect.any(String),
      actions: UI_ACTIONS,
    })
  })

  it('主线 idle/exited 各创建一个待处置回合，重复状态和 notification-only 不重复创建', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    const handle = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }

    fake.emitStateChange(handle, 'idle', '第一轮结束')
    await waitUntil(async () => (await harness.getWorkerTurn(worker.worker_id))?.completion_source === 'builtin_end_turn')
    const idleTurn = await harness.getWorkerTurn(worker.worker_id)

    harness.handleStateChange(handle, 'idle')
    await harness.sendToWorker(worker.worker_id, '作为同锁屏障')
    expect((await harness.getWorkerTurn(worker.worker_id))?.turn_id).toBe(idleTurn?.turn_id)

    fake.emitStateChange(handle, 'exited', undefined, 'completed')
    await waitUntil(async () => (await harness.getWorkerTurn(worker.worker_id))?.turn_id !== idleTurn?.turn_id)
    const exitedTurn = await harness.getWorkerTurn(worker.worker_id)
    expect(exitedTurn?.turn_id).not.toBe(idleTurn?.turn_id)

    const notificationWorker = await harness.spawnWorker(spawnParams())
    const notificationHandle = { worker_id: notificationWorker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${notificationWorker.worker_id}#1` }
    harness.handleStateChange(notificationHandle, 'idle', {
      waitReason: 'interaction_required',
      notification: { type: 'permission_prompt', message: '请选择' },
    })
    await waitUntil(() => events.some((event) => event.worker_id === notificationWorker.worker_id && event.kind === 'interaction_required'))
    expect(await harness.getWorkerTurn(notificationWorker.worker_id)).toBeUndefined()
  })

  it('CLI 从等待交互回到普通输入态时，即使契约态仍为 idle 也创建完成回合', async () => {
    const { harness, fake } = await makeHarness({ implId: 'claude-code' })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const handle = { worker_id: worker.worker_id, seq: 1, impl: 'claude-code' as const, session_ref: `ref-${worker.worker_id}#1` }

    harness.handleStateChange(handle, 'idle', {
      waitReason: 'interaction_required',
      notification: { type: 'permission_prompt', message: '请选择' },
    })
    await waitUntil(() => events.some((event) => event.worker_id === worker.worker_id && event.kind === 'interaction_required'))
    expect(await harness.getWorkerTurn(worker.worker_id)).toBeUndefined()

    fake.emitStateChange(handle, 'idle', '交互完成后的本轮结果')
    await waitUntil(async () => (await harness.getWorkerTurn(worker.worker_id))?.completion_source === 'claude_stop')
    const turns = await readTurnCompleted(harness, worker.worker_id)

    const detail = turns.at(-1)?.detail
    expect(detail).toMatchObject({ to: 'idle', turn_id: expect.any(String), turn_pending: true })
  })

  // ---- endReason:harness 不再自己猜,一律取 adapter 上报的真值 ----

  it('adapter 上报 endReason=failed → 台账 ended_reason 与 task.status 都落 failed(不再被记成成功)', async () => {
    // 修复前这里硬编码 `endReason = state === 'exited' ? 'completed' : undefined`,adapter
    // 明知的失败真值在 onStateChange 这一跳被整个丢掉。真实剧本:builtin worker 自己调
    // `finish_task(outcome:'failed')`(见 manager-integration.test.ts 的端到端用例)。
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const h = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }
    fake.emitStateChange(h, 'exited', undefined, 'failed')

    await waitUntil(async () => {
      const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
      return w.task.status === 'halted'
    })
    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w.task.status).toBe('halted')
    expect(w.incarnations[0].ended_reason).toBe('failed')

    // 对外事件带的是提交后的 task.status——manager 的台账块、admin 侧读端点看的都是这一份。
    await Promise.all((harness as unknown as { stateChangeTails: Map<string, Promise<void>> }).stateChangeTails.values())
    const stateEvents = events.filter((e) => e.kind === 'state_changed')
    expect(stateEvents).toHaveLength(1)
    expect(stateEvents[0].task_status).toBe('halted')
  })

  it('adapter 上报 endReason=crashed → 台账落 crashed,task.status=failed', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())

    const h = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }
    fake.emitStateChange(h, 'exited', undefined, 'crashed')

    await waitUntil(async () => {
      const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
      return w.task.status === 'halted'
    })
    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w.incarnations[0].ended_reason).toBe('crashed')
  })

  it('防守分支:adapter 没给 endReason 却报 exited → 落 failed,不谎报成功', async () => {
    // ⚠️ 这是**防守分支,不是常规路径**。三个真实 adapter 的 transitionExited 形参都是必填的
    // ended_reason,常规路径上 exited 必然带着一个具体值;走到这里只可能是未接线的第四个
    // 实现或测试替身。此时 harness 不替 adapter 编一个原因,原样把 undefined 交给
    // taskStatusFromIncarnation 的既有防守分支(exited + 无原因 ⇒ failed)——宁可记成失败,
    // 也不谎报成功。所以这里直接调 harness.handleStateChange(绕过已经把缺省钉死成
    // 'completed' 的 FakeAdapter),模拟的正是"adapter 什么都不说"。
    const { harness } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())

    harness.handleStateChange(
      { worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` },
      'exited'
    )

    await waitUntil(async () => {
      const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
      return w.incarnations[0].state === 'exited'
    })
    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w.task.status).toBe('halted')
    expect(w.incarnations[0].ended_reason).toBeUndefined() // 不编造原因
  })

  it('契约断言:state 非 exited 却带了 endReason → handleStateChange 同步抛错,不写台账', async () => {
    // endReason 只在 exited 时有意义。running/idle 带着终止原因进来说明调用方的状态机接错
    // 了线,静默忽略会让台账落进说不清的中间态。抛给 adapter,由它自己的 try/catch 记
    // console.error(观察者异常不中断状态机推进,三个 adapter 都是这么包的)。
    const { harness } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    const h = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }

    expect(() => harness.handleStateChange(h, 'idle', { endReason: 'failed' })).toThrow(/only meaningful for state 'exited'/)
    expect(() => harness.handleStateChange(h, 'running', { endReason: 'completed' })).toThrow(/only meaningful for state 'exited'/)

    // 台账没有被这次非法回调改动过。
    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w.incarnations[0].state).toBe('running')
    expect(w.incarnations[0].ended_reason).toBeUndefined()
  })

  it('adapter 带上轮次末尾的 text 时,state_changed 事件的 detail 里带上它(manager 醒来即知 worker 说了什么)', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const h = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }
    fake.emitStateChange(h, 'idle', '  调研完成,结论是 X 方案可行。  ')

    const [ev] = await readTurnCompleted(harness, worker.worker_id)
    expect(ev.detail).toMatchObject({
      to: 'idle',
      text: '调研完成,结论是 X 方案可行。',
      turn_id: expect.any(String),
      turn_pending: true,
    })
  })

  it('过长的 text 被截断并附标记(周期性进 manager 上下文,必须有上限)', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const long = '啊'.repeat(2600)
    const h = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }
    fake.emitStateChange(h, 'idle', long)

    const [ev] = await readTurnCompleted(harness, worker.worker_id)
    const text = (ev.detail as { text: string }).text
    // 保留头部 2000 字符；完整文本可由结构化活动流提供，不伪造终端历史入口。
    expect(text.startsWith('啊'.repeat(2000))).toBe(true)
    expect(text).toContain('已截断')
    expect(text).toContain('2600')
    expect(text).not.toContain('get_worker_terminal')
    expect(text.length).toBeLessThan(2000 + 100)
  })

  it('finish_task 的 summary 单独成字段进 detail,与 text 并列(两者互不替代)', async () => {
    // 直接调 harness.handleStateChange 而不经 FakeAdapter:这里要验的是 harness 对
    // report.summary 的处理,桩多包一层只会挡住被测面(与本文件"防守分支"那条同款做法)。
    const { harness } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const h = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }
    harness.handleStateChange(h, 'exited', {
      endReason: 'completed',
      completionSource: 'builtin_end_turn',
      lastText: '  已经全部跑完了。  ',
      summary: '  盘点完成:三处配置漂移已修正,另有一处需人工确认。  ',
    })

    const [ev] = await readTurnCompleted(harness, worker.worker_id)
    expect(ev.detail).toMatchObject({
      to: 'exited',
      text: '已经全部跑完了。',
      summary: '盘点完成:三处配置漂移已修正,另有一处需人工确认。',
      turn_id: expect.any(String),
      turn_pending: true,
    })
  })

  it('回合通知持久化失败 → 回退补发 fire-and-forget state_changed 保在线送达(协议 §6.3)', async () => {
    const { harness } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const h = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }
    // 下一次 persist 落盘失败：durable 唤醒不存在,必须回退补发 fire-and-forget
    // state_changed（PR #137 review #7：这条新引入的失败路径要有定向用例钉住）。
    const recordSpy = vi.spyOn(NativeActivityStore.prototype, 'record').mockRejectedValueOnce(new Error('disk full'))
    try {
      harness.handleStateChange(h, 'idle', {
        completionSource: 'builtin_end_turn',
        lastText: '收尾正文',
      })

      await waitUntil(() => events.some((e) => e.kind === 'state_changed'))
      const fallback = events.filter((e) => e.kind === 'state_changed')
      expect(fallback).toHaveLength(1)
      expect(fallback[0].detail).toMatchObject({
        to: 'idle',
        text: '收尾正文',
        turn_id: expect.any(String),
        turn_pending: true,
      })
      expect(fallback[0].task_status).toBe('halted')
      // durable 通道侧：通知没落盘,events.jsonl 里不应有 turn_completed
      expect((await harness.readWorkerEvents(worker.worker_id)).some((e) => e.kind === 'turn_completed')).toBe(false)
    } finally {
      recordSpy.mockRestore()
    }
  })

  it('CLI 终端画面不随状态事件自动转发，manager 需要时再显式读取', async () => {
    const { harness } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const terminalText = '[crabot] claude-code 启动后 60s 内未就绪\n---\nNew MCP server found in this project: arXivPaper'
    const h = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }
    harness.handleStateChange(h, 'idle', { terminal: terminal(terminalText), waitReason: 'interaction_required' })

    await waitUntil(() => events.some((e) => e.kind === 'state_changed'))
    const [ev] = events.filter((e) => e.kind === 'state_changed')
    expect(ev.detail).toMatchObject({ to: 'idle', wait_reason: 'interaction_required' })
    expect(ev.detail).not.toHaveProperty('text')
    expect(JSON.stringify(ev.detail)).not.toContain(terminalText)
  })

  it('lastText 与 summary 仍然保**头部**——发言开门见山给结论,截断方向不能跟终端画面混成一个', async () => {
    const { harness } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const h = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }
    harness.handleStateChange(h, 'exited', {
      endReason: 'completed',
      lastText: '结论在开头:' + '啊'.repeat(2600),
      summary: '总结在开头:' + '哦'.repeat(4600),
    })

    await waitUntil(() => events.some((e) => e.kind === 'state_changed'))
    const [ev] = events.filter((e) => e.kind === 'state_changed')
    const detail = ev.detail as { text: string; summary: string }
    expect(detail.text.startsWith('结论在开头:')).toBe(true)
    expect(detail.summary.startsWith('总结在开头:')).toBe(true)
  })

  it('adapter 没给 summary 时 detail 里不出现空 summary 字段(cc/codex 与非 finish_task 的终止路径)', async () => {
    const { harness } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const h = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }
    harness.handleStateChange(h, 'exited', { endReason: 'crashed' })

    // crashed 退出已降审计（唤醒由 worker_recovery_required 承载）：读 events.jsonl 验证
    // detail 形状——审计与唤醒共用同一个 detail 构造函数。
    await waitUntil(async () => (await harness.readWorkerEvents(worker.worker_id)).some((e) => e.kind === 'state_changed'))
    const [ev] = (await harness.readWorkerEvents(worker.worker_id)).filter((e) => e.kind === 'state_changed')
    expect(ev.detail).toMatchObject({ to: 'exited' })
  })

  it('过长的 summary 按更宽的一次性上限截断，且不指向已移除的输出读取接口', async () => {
    // summary 是一次性成本(只在化身落终态那一次产生一条),上限比每轮都付一遍的 text 宽
    // 一倍。没有可读回全文的终端输出接口，截断标记不能指向不存在的入口。
    const { harness } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const long = '啊'.repeat(4600)
    const h = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }
    harness.handleStateChange(h, 'exited', { endReason: 'completed', summary: long })

    await waitUntil(() => events.some((e) => e.kind === 'state_changed'))
    const [ev] = events.filter((e) => e.kind === 'state_changed')
    const summary = (ev.detail as { summary: string }).summary
    expect(summary.startsWith('啊'.repeat(4096))).toBe(true)
    expect(summary).toContain('已截断')
    expect(summary).toContain('4600')
    expect(summary).not.toContain('get_worker_terminal')
    expect(summary.length).toBeLessThan(4096 + 100)
  })

  it('adapter 不带 text(cc/codex 的 TUI 字节流刻意不带)时 detail 形状不变,不出现空 text 字段', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const h = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: `ref-${worker.worker_id}#1` }
    fake.emitStateChange(h, 'idle')
    const idleTurns = await readTurnCompleted(harness, worker.worker_id)
    expect(idleTurns[0].detail).toMatchObject({ to: 'idle', turn_pending: true })

    // 纯空白同样折成"没有正文",不塞空字段。（running 拍无 completionSource，仍走
    // fire-and-forget state_changed）
    events.length = 0
    fake.emitStateChange(h, 'running', '   \n  ')
    await waitUntil(() => events.some((e) => e.kind === 'state_changed'))
    expect(events.filter((e) => e.kind === 'state_changed')[0].detail).toEqual({ to: 'running', execution: expect.objectContaining({ state: 'running', reasons: ['mainline_running'] }) })
  })

  it('已终态 worker 的迟到状态回调被忽略,不覆盖已有终局', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    await harness.killWorker(worker.worker_id)

    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }, 'idle')

    // 确定性同步屏障(不用 setTimeout 猜时序):emitStateChange 同步触发的
    // handleStateChange 在其调用栈内同步完成了对同一 worker_id 的 per-worker 锁排队
    // (AsyncMutex.run 在第一个 await 之前就把自己接进了队列),所以紧接着对同一
    // worker_id 再发起一次会拿同一把锁的调用,必定排在它之后才执行。这里复用
        // 复用 killWorker 的幂等短路(worker 已是终态,直接 no-op 不产生任何副作用,已由
    // 上面的"幂等"用例单独验证过)作为屏障:等它 resolve,前面排队的状态回调
    // 一定已经跑完。
    await harness.killWorker(worker.worker_id)

    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w.task.status).toBe('closed')
  })
})

describe('WorkerHarness.sendToWorker', () => {
  it('Manager 输入先落 receipt，再以同一 delivery_id 结算 delivered 和写事件', async () => {
    const { harness, fake, workersDir } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0
    const input = '  可靠\n投递  '.repeat(50)
    const preview = input.replace(/\s+/g, ' ').trim().slice(0, 200)

    const result = await harness.sendToWorker(worker.worker_id, input, {
      managerKey: `test::friend-1` as ManagerKey,
    })

    expect(result).toMatchObject({
      status: 'delivered',
      worker_id: worker.worker_id,
    })
    expect(result.delivery_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(fake.sendInputCalls[0].opts).toMatchObject({ delivery_id: result.delivery_id })

    const persisted = JSON.parse(
      await fs.readFile(join(workersDir, worker.worker_id, 'input-deliveries.json'), 'utf8'),
    ) as { receipts: Array<Record<string, unknown>> }
    expect(persisted.receipts[0]).toMatchObject({
      delivery_id: result.delivery_id,
      manager_key: 'test::friend-1',
      state: 'delivered',
    })
    expect((await harness.readWorkerEvents(worker.worker_id)).filter((event) => event.kind === 'input_sent')).toEqual([
      expect.objectContaining({
        worker_id: worker.worker_id,
        detail: expect.objectContaining({ delivery_id: result.delivery_id, text_preview: preview }),
      }),
    ])
  })

  it('输入面暂不可用时同步返回 failed，而不是留下 pending', async () => {
    const { harness, workersDir } = await makeHarness({
      implId: 'claude-code',
      sendInputBehavior: () => {
        throw new CliInputStallError('not_pasted', 'running', { waitReason: 'waiting_action' })
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })

    const result = await harness.sendToWorker(worker.worker_id, '稍后提交', {
      managerKey: `test::friend-1` as ManagerKey,
    })

    expect(result).toMatchObject({
      status: 'failed',
      worker_id: worker.worker_id,
      reason_code: 'input_surface_timeout',
      certainty: 'not_delivered',
    })
    const persisted = JSON.parse(
      await fs.readFile(join(workersDir, worker.worker_id, 'input-deliveries.json'), 'utf8'),
    ) as { receipts: Array<Record<string, unknown>> }
    expect(persisted.receipts[0]).toMatchObject({
      delivery_id: result.delivery_id,
      state: 'failed',
      phase: 'waiting_for_safe_input',
      manager_notification: { status: 'consumed' },
    })
    expect(events.some((event) => event.kind === 'input_sent')).toBe(false)
  })

  it('adapter 已接手后 phase 写失败时仍同步返回 submission_unconfirmed', async () => {
    const { harness } = await makeHarness({
      implId: 'claude-code',
      sendInputBehavior: () => {
        throw new CliInputStallError('pending_in_ui', 'running', { waitReason: 'input_pending' })
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const receiptStore = (harness as unknown as {
      inputDeliveryStore: {
        updatePendingPhase(workerId: string, deliveryId: string, phase: string, updatedAt: string): Promise<unknown>
      }
    }).inputDeliveryStore
    const updatePendingPhase = receiptStore.updatePendingPhase.bind(receiptStore)
    vi.spyOn(receiptStore, 'updatePendingPhase').mockImplementation(
      (workerId, deliveryId, phase, updatedAt) => phase === 'pending_in_ui'
        ? Promise.reject(new Error('phase disk unavailable'))
        : updatePendingPhase(workerId, deliveryId, phase, updatedAt),
    )

    const result = await harness.sendToWorker(worker.worker_id, '可能已经在输入框', {
      managerKey: `test::friend-1` as ManagerKey,
    })

    expect(result).toMatchObject({
      status: 'failed',
      reason_code: 'submission_unconfirmed_timeout',
      certainty: 'unknown',
    })
  })

  it('pending 通知责任写失败时中止后续投递并结算 failed', async () => {
    const { harness, fake } = await makeHarness({
      implId: 'claude-code',
      sendInputBehavior: () => {
        throw new CliInputStallError('not_pasted', 'running', { waitReason: 'waiting_action' })
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const receiptStore = (harness as unknown as {
      inputDeliveryStore: {
        readForToolResult(workerId: string, deliveryId: string, updatedAt: string): Promise<unknown>
      }
    }).inputDeliveryStore
    vi.spyOn(receiptStore, 'readForToolResult').mockRejectedValueOnce(new Error('notification arm disk unavailable'))

    const result = await harness.sendToWorker(worker.worker_id, '不能在通知责任丢失后继续', {
      managerKey: `test::friend-1` as ManagerKey,
    })

    expect(result).toMatchObject({
      status: 'failed',
      reason_code: 'delivery_attempt_failed',
      reason: 'notification arm disk unavailable',
      certainty: 'not_delivered',
    })
    expect(fake.sendInputCalls).toHaveLength(1)
    expect((harness as unknown as { getInbox(id: string): { pending: number } })
      .getInbox(worker.worker_id).pending).toBe(0)
  })

  it('adapter 已开始投递后抛普通错误时保守结算 unknown', async () => {
    const { harness, fake, workersDir } = await makeHarness({
      sendInputBehavior: () => {
        throw new Error('input transport failed')
      },
    })
    const worker = await harness.spawnWorker(spawnParams())

    const result = await harness.sendToWorker(worker.worker_id, '可能已进入输入面', {
      managerKey: `test::friend-1` as ManagerKey,
    })

    expect(fake.sendInputCalls).toHaveLength(1)
    expect(result).toMatchObject({
      status: 'failed',
      reason_code: 'delivery_attempt_failed',
      reason: 'input transport failed',
      certainty: 'unknown',
    })
    const persisted = JSON.parse(
      await fs.readFile(join(workersDir, worker.worker_id, 'input-deliveries.json'), 'utf8'),
    ) as { receipts: Array<Record<string, unknown>> }
    expect(persisted.receipts[0]).toMatchObject({
      state: 'failed',
      manager_notification: { status: 'consumed' },
    })
  })

  it('持久失败原因会移除正文、凭证和本地路径', async () => {
    const text = '不要把这段完整正文写进 receipt'
    const { harness } = await makeHarness(
      {
        sendInputBehavior: () => {
          throw new Error(`transport failed for ${text} with provider-secret at /Users/test/private.sock and sk-testcredential`)
        },
      },
      { redactFailureReason: (value) => value.replace('provider-secret', '[REDACTED]') },
    )
    const worker = await harness.spawnWorker(spawnParams())

    const result = await harness.sendToWorker(worker.worker_id, text, {
      managerKey: `test::friend-1` as ManagerKey,
    })

    expect(result).toMatchObject({ status: 'failed', reason_code: 'delivery_attempt_failed' })
    if (result.status !== 'failed') throw new Error('expected failed delivery')
    expect(result.reason).toContain('<message>')
    expect(result.reason).toContain('[REDACTED]')
    expect(result.reason).toContain('<path>')
    expect(result.reason).toContain('<redacted>')
    expect(result.reason).not.toContain(text)
    expect(result.reason).not.toContain('/Users/test/private.sock')
    expect(result.reason).not.toContain('sk-testcredential')
  })

  it('不安全的 held inbox 输入在本次调用内失败，不等待 kill_worker 清理', async () => {
    const { harness, workersDir } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    const inbox = (harness as unknown as {
      getInbox(id: string): { hold(reason: string): void }
    }).getInbox(worker.worker_id)
    inbox.hold('handoff')

    const result = await harness.sendToWorker(worker.worker_id, '尚未进入输入面', {
      managerKey: `test::friend-1` as ManagerKey,
    })
    expect(result).toMatchObject({
      status: 'failed',
      reason_code: 'input_surface_timeout',
      certainty: 'not_delivered',
    })

    await harness.killWorker(worker.worker_id, '用户取消')

    const persisted = JSON.parse(
      await fs.readFile(join(workersDir, worker.worker_id, 'input-deliveries.json'), 'utf8'),
    ) as { receipts: Array<Record<string, unknown>> }
    expect(persisted.receipts[0]).toMatchObject({
      delivery_id: result.delivery_id,
      state: 'failed',
      failure: {
        reason_code: 'input_surface_timeout',
        certainty: 'not_delivered',
      },
      manager_notification: { status: 'consumed' },
    })
  })

  it('receipt 创建失败时不入 inbox，也不调用 adapter', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    const receiptStore = (harness as unknown as {
      inputDeliveryStore: { create(receipt: unknown): Promise<unknown> }
    }).inputDeliveryStore
    vi.spyOn(receiptStore, 'create').mockRejectedValueOnce(new Error('receipt disk unavailable'))

    await expect(harness.sendToWorker(worker.worker_id, '不能碰输入面', {
      managerKey: `test::friend-1` as ManagerKey,
    })).rejects.toThrow('delivery receipt unavailable')

    expect(fake.sendInputCalls).toHaveLength(0)
    expect((harness as unknown as { getInbox(id: string): { pending: number } })
      .getInbox(worker.worker_id).pending).toBe(0)
  })

  it('输入面 stall 在同步调用内结算失败，不依赖后续 sweep 通知', async () => {
    const deliveries: HarnessEvent[] = []
    const { harness, fake, workersDir } = await makeHarness(
      {
        implId: 'claude-code',
        sendInputBehavior: () => {
          throw new CliInputStallError('not_pasted', 'running', { waitReason: 'waiting_action' })
        },
      },
      {
        onOperationNotification: async (_managerKey, event) => {
          deliveries.push(event)
          return { consumed: true }
        },
      },
    )
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const result = await harness.sendToWorker(worker.worker_id, '会超时的输入', {
      managerKey: `test::friend-1` as ManagerKey,
    })
    expect(result).toMatchObject({
      status: 'failed',
      reason_code: 'input_surface_timeout',
      certainty: 'not_delivered',
    })

    const persisted = JSON.parse(
      await fs.readFile(join(workersDir, worker.worker_id, 'input-deliveries.json'), 'utf8'),
    ) as { receipts: Array<Record<string, any>> }
    expect(persisted.receipts[0]).toMatchObject({
      state: 'failed',
      failure: { reason_code: 'input_surface_timeout', certainty: 'not_delivered' },
      manager_notification: { status: 'consumed' },
    })
    expect(deliveries).toHaveLength(0)
    expect(fake.sendInputCalls).toHaveLength(1)
  })

  it('adapter 永久挂起时仍按 deadline 结算并通知 Manager', async () => {
    const notifications: HarnessEvent[] = []
    let markAttempting!: () => void
    const attempting = new Promise<void>((resolve) => { markAttempting = resolve })
    let releaseAdapter!: () => void
    const adapterGate = new Promise<void>((resolve) => { releaseAdapter = resolve })
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowValue)
    try {
      const { harness, workersDir } = await makeHarness(
        {
          sendInputBehavior: async () => {
            markAttempting()
            await adapterGate
          },
        },
        {
          onOperationNotification: async (_managerKey, event) => {
            notifications.push(event)
            return { consumed: true }
          },
        },
      )
      const worker = await harness.spawnWorker(spawnParams())
      const send = harness.sendToWorker(worker.worker_id, 'adapter 卡住的输入', {
        managerKey: `test::friend-1` as ManagerKey,
      })
      await attempting

      nowValue += 5 * 60_000
      const sweepResult = await Promise.race([
        harness.sweepLiveness().then(() => 'completed'),
        new Promise<string>((resolve) => setTimeout(() => resolve('timed_out'), 100)),
      ])
      expect(sweepResult).toBe('completed')

      const persisted = JSON.parse(
        await fs.readFile(join(workersDir, worker.worker_id, 'input-deliveries.json'), 'utf8'),
      ) as { receipts: Array<Record<string, any>> }
      expect(persisted.receipts[0]).toMatchObject({
        state: 'failed',
        failure: { reason_code: 'submission_unconfirmed_timeout', certainty: 'unknown' },
        manager_notification: { status: 'consumed' },
      })
      expect(notifications).toHaveLength(1)
      expect(notifications[0]).toMatchObject({
        kind: 'input_delivery_failed',
        detail: { reason_code: 'submission_unconfirmed_timeout', certainty: 'unknown' },
      })

      releaseAdapter()
      await expect(send).resolves.toMatchObject({
        status: 'failed',
        reason_code: 'submission_unconfirmed_timeout',
        certainty: 'unknown',
      })
      expect((await harness.readWorkerEvents(worker.worker_id)).filter((event) => event.kind === 'input_sent')).toEqual([])
      expect(JSON.parse(
        await fs.readFile(join(workersDir, worker.worker_id, 'input-deliveries.json'), 'utf8'),
      )).toMatchObject({
        receipts: [expect.objectContaining({
          state: 'failed',
          failure: expect.objectContaining({ reason_code: 'submission_unconfirmed_timeout' }),
        })],
      })
    } finally {
      nowSpy.mockRestore()
    }
  })

  it('同步投递确认不确定时立即返回 unknown，且不自动重发', async () => {
    const notifications: HarnessEvent[] = []
    const { harness, fake, workersDir } = await makeHarness(
      {
        implId: 'claude-code',
        sendInputBehavior: () => {
          throw new CliInputStallError('pending_in_ui', 'running', { waitReason: 'input_pending' })
        },
      },
      {
        onOperationNotification: async (_managerKey, event) => {
          notifications.push(event)
          return { consumed: true }
        },
      },
    )
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const result = await harness.sendToWorker(worker.worker_id, '可能已经 paste', {
      managerKey: `test::friend-1` as ManagerKey,
    })
    expect(result).toMatchObject({
      status: 'failed',
      reason_code: 'submission_unconfirmed_timeout',
      certainty: 'unknown',
    })
    expect(fake.sendInputCalls).toHaveLength(1)

    await harness.reconcileInputDeliveriesOnStartup()

    expect(fake.sendInputCalls).toHaveLength(1)
    const persisted = JSON.parse(
      await fs.readFile(join(workersDir, worker.worker_id, 'input-deliveries.json'), 'utf8'),
    ) as { receipts: Array<Record<string, any>> }
    expect(persisted.receipts[0]).toMatchObject({
      state: 'failed',
      failure: { reason_code: 'submission_unconfirmed_timeout', certainty: 'unknown' },
      manager_notification: { status: 'consumed' },
    })
    expect(notifications).toHaveLength(0)
  })

  it('adapter 不响应取消时，Harness wall-clock deadline 仍结算同步投递', async () => {
    try {
      const { harness } = await makeHarness()
      const worker = await harness.spawnWorker(spawnParams())
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const flush = vi.spyOn(harness as unknown as { flushInbox: () => Promise<void> }, 'flushInbox')
        .mockImplementation(() => new Promise<void>(() => {}))
      const send = harness.sendToWorker(worker.worker_id, '永不返回的输入', {
        managerKey: `test::friend-1` as ManagerKey,
      })
      await new Promise<void>((resolve) => {
        const check = () => flush.mock.calls.length > 0 ? resolve() : setImmediate(check)
        check()
      })
      await vi.advanceTimersByTimeAsync(INPUT_DELIVERY_TIMEOUT_MS)

      await expect(send).resolves.toMatchObject({
        status: 'failed',
        reason_code: 'input_surface_timeout',
        certainty: 'not_delivered',
      })
    } finally {
      vi.useRealTimers()
    }
  })

  it('receipt 结果读取永久挂起时仍受同一同步 deadline 约束', async () => {
    const { harness } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    const receiptStore = (harness as unknown as {
      inputDeliveryStore: {
        readForToolResult(workerId: string, deliveryId: string, updatedAt: string): Promise<unknown>
      }
    }).inputDeliveryStore
    const readEntered = deferred()
    const readForToolResult = vi.spyOn(receiptStore, 'readForToolResult')
      .mockImplementation(() => {
        readEntered.resolve()
        return new Promise<never>(() => {})
      })

    const send = harness.sendToWorker(worker.worker_id, '结果读取卡住的输入', {
      managerKey: `test::friend-1` as ManagerKey,
      deadline_at: new Date(Date.now() + 1_000).toISOString(),
    })
    await readEntered.promise
    expect(readForToolResult).toHaveBeenCalledTimes(1)

    await expect(send).resolves.toMatchObject({
      status: 'failed',
      reason_code: 'submission_unconfirmed_timeout',
      certainty: 'unknown',
    })
  })

  it('state hook 持有 worker 锁时，waitForStateChanges 仍受同一同步 deadline 约束', async () => {
    const stateEventEntered = deferred()
    const releaseStateEvent = deferred()
    const onEvent = vi.fn((event: HarnessEvent) => {
      events.push(event)
      if (event.kind !== 'state_changed') return undefined
      stateEventEntered.resolve()
      return releaseStateEvent.promise
    })
    const { harness, fake } = await makeHarness({}, { onEvent })
    const worker = await harness.spawnWorker(spawnParams())
    onEvent.mockClear()
    vi.spyOn(fake, 'sendInput').mockImplementation(async (handle) => {
      harness.handleStateChange(handle, 'idle')
    })

    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      vi.setSystemTime(new Date(nowValue))
      const send = harness.sendToWorker(worker.worker_id, 'state hook 卡住的输入', {
        managerKey: `test::friend-1` as ManagerKey,
      })
      await stateEventEntered.promise

      await vi.advanceTimersByTimeAsync(INPUT_DELIVERY_TIMEOUT_MS)
      await expect(send).resolves.toMatchObject({
        status: 'failed',
        reason_code: 'submission_unconfirmed_timeout',
        certainty: 'unknown',
      })
    } finally {
      releaseStateEvent.resolve()
      for (let step = 0; step < 5; step++) await Promise.resolve()
      vi.useRealTimers()
    }
  })

  it('跨 Manager 投递不等待永不返回的状态事件路由', async () => {
    const stateEventEntered = deferred()
    const releaseStateEvent = deferred()
    const onEvent = vi.fn((event: HarnessEvent) => {
      if (event.kind !== 'state_changed') return undefined
      stateEventEntered.resolve()
      return releaseStateEvent.promise
    })
    const { harness, fake } = await makeHarness({}, { onEvent })
    const worker = await harness.spawnWorker(spawnParams())
    onEvent.mockClear()
    vi.spyOn(fake, 'sendInput').mockImplementation(async (handle) => {
      harness.handleStateChange(handle, 'idle')
    })

    try {
      const send = harness.sendToWorker(worker.worker_id, '跨 manager 的输入', {
        managerKey: `test::friend-2` as ManagerKey,
      })
      await stateEventEntered.promise
      await expect(send).resolves.toMatchObject({ status: 'delivered' })

      expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ kind: 'state_changed' }))
    } finally {
      releaseStateEvent.resolve()
    }
  })

  it('terminal revive 准备跨 deadline 后不再调用 adapter.resume', async () => {
    const { harness, fake } = await makeHarness({ caps: { revive: true } })
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({
      worker_id: worker.worker_id,
      seq: 1,
      impl: 'builtin',
      session_ref: `ref-${worker.worker_id}#1`,
    }, 'exited', undefined, 'completed')
    await waitUntil(async () => (await harness.listWorkers(`test::friend-1` as ManagerKey))[0].task.status === 'halted')
    const reviveHarness = harness as unknown as {
      establishCliResumeActivityBaseline(workerId: string, source: unknown, adapter: unknown): Promise<number | undefined>
      settlePendingInputFailure(...args: unknown[]): Promise<unknown>
    }
    const baselineEntered = deferred()
    const releaseBaseline = deferred()
    const timeoutSettlementDone = deferred()
    vi.spyOn(reviveHarness, 'establishCliResumeActivityBaseline').mockImplementation(async () => {
      baselineEntered.resolve()
      await releaseBaseline.promise
      return undefined
    })
    const settlePendingInputFailure = reviveHarness.settlePendingInputFailure.bind(reviveHarness)
    vi.spyOn(reviveHarness, 'settlePendingInputFailure').mockImplementation(async (...args) => {
      const settled = await settlePendingInputFailure(...args)
      timeoutSettlementDone.resolve()
      return settled
    })
    const resume = vi.spyOn(fake, 'resume').mockImplementation(() => new Promise<never>(() => {}))

    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      vi.setSystemTime(new Date(nowValue))
      const send = harness.sendToWorker(worker.worker_id, '终态后继续，但不能晚到 revive', {
        managerKey: `test::friend-1` as ManagerKey,
      })
      await baselineEntered.promise

      await vi.advanceTimersByTimeAsync(INPUT_DELIVERY_TIMEOUT_MS)
      const result = await send
      expect(result).toMatchObject({
        status: 'failed',
        reason_code: 'submission_unconfirmed_timeout',
        certainty: 'unknown',
      })
      await timeoutSettlementDone.promise

      releaseBaseline.resolve()
      for (let step = 0; step < 5; step++) await Promise.resolve()
      expect(resume).not.toHaveBeenCalled()
    } finally {
      releaseBaseline.resolve()
      vi.useRealTimers()
    }
  })

  it('terminal handoff 准备跨 deadline 后不写 handoff_started 或启动目标 adapter', async () => {
    const { harness, fake, adaptersMap } = await makeHarness({ caps: { revive: false } })
    const target = new FakeAdapter({
      implId: 'claude-code',
      onStateChange: harness.handleStateChange,
    })
    adaptersMap.set(target.implId, target)
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({
      worker_id: worker.worker_id,
      seq: 1,
      impl: 'builtin',
      session_ref: `ref-${worker.worker_id}#1`,
    }, 'exited', undefined, 'completed')
    await waitUntil(async () => (await harness.listWorkers(`test::friend-1` as ManagerKey))[0].task.status === 'halted')

    const handoffHarness = harness as unknown as {
      captureHandoffPackage(...args: unknown[]): Promise<unknown>
      settlePendingInputFailure(...args: unknown[]): Promise<unknown>
    }
    const captureEntered = deferred()
    const releaseCapture = deferred()
    const captureFinished = deferred()
    const timeoutSettlementDone = deferred()
    const captureHandoffPackage = handoffHarness.captureHandoffPackage.bind(handoffHarness)
    vi.spyOn(handoffHarness, 'captureHandoffPackage').mockImplementation(async (...args) => {
      captureEntered.resolve()
      await releaseCapture.promise
      const handoff = await captureHandoffPackage(...args)
      captureFinished.resolve()
      return handoff
    })
    const settlePendingInputFailure = handoffHarness.settlePendingInputFailure.bind(handoffHarness)
    vi.spyOn(handoffHarness, 'settlePendingInputFailure').mockImplementation(async (...args) => {
      const settled = await settlePendingInputFailure(...args)
      timeoutSettlementDone.resolve()
      return settled
    })

    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      vi.setSystemTime(new Date(nowValue))
      const send = harness.sendToWorker(worker.worker_id, '终态后继续，但不能晚到 handoff', {
        managerKey: `test::friend-1` as ManagerKey,
      })
      await captureEntered.promise

      await vi.advanceTimersByTimeAsync(INPUT_DELIVERY_TIMEOUT_MS)
      await expect(send).resolves.toMatchObject({
        status: 'failed',
        reason_code: 'submission_unconfirmed_timeout',
        certainty: 'unknown',
      })
      await timeoutSettlementDone.promise

      releaseCapture.resolve()
      await captureFinished.promise
      for (let step = 0; step < 5; step++) await Promise.resolve()

      expect((await harness.readWorkerEvents(worker.worker_id))
        .filter((event) => event.kind === 'lifecycle_changed'
          && (event.detail as { change?: string } | undefined)?.change === 'handoff_started')).toEqual([])
      expect(target.spawnCalls).toEqual([])
    } finally {
      releaseCapture.resolve()
      vi.useRealTimers()
    }
  })

  it('正常投递:running worker 收到输入,adapter.sendInput 被正确调用,事件 input_sent 外发', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    await harness.sendToWorker(worker.worker_id, '继续干活')

    expect(fake.sendInputCalls).toHaveLength(1)
    expect(fake.sendInputCalls[0].h).toEqual({
      worker_id: worker.worker_id,
      incarnation_id: worker.incarnations[0].incarnation_id,
      seq: 1,
      impl: 'builtin',
      session_ref: `ref-${worker.worker_id}#1`,
    })
    expect(fake.sendInputCalls[0].text).toBe('继续干活')

    const inputEvents = events.filter((e) => e.kind === 'input_sent')
    expect(inputEvents).toHaveLength(1)
    expect(inputEvents[0].detail?.text_len).toBe('继续干活'.length)
    expect(inputEvents[0].detail?.text_preview).toBe('继续干活')
  })

  it('raw 选项透传给 adapter.sendInput', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())

    await harness.sendToWorker(worker.worker_id, '/exit', { raw: true })

    expect(fake.sendInputCalls[0].opts).toEqual({ raw: true })
  })

  it('immediate_redirect 对非 builtin 先 interrupt 再投递，并透传标志', async () => {
    const { harness, fake } = await makeHarness({ implId: 'claude-code' })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })

    await harness.sendToWorker(worker.worker_id, '立即改做这件事', {
      managerKey: `test::friend-1` as ManagerKey,
      immediate_redirect: true,
    })

    expect(fake.interruptCalls).toHaveLength(1)
    expect(fake.sendInputCalls).toHaveLength(1)
    expect(fake.sendInputCalls[0].opts).toMatchObject({ immediate_redirect: true })
  })

  it('immediate_redirect 等待 worker 锁越过 deadline 时不补发 interrupt', async () => {
    const { harness, fake } = await makeHarness({ implId: 'claude-code' })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const receiptStore = (harness as unknown as {
      inputDeliveryStore: { create(receipt: unknown): Promise<unknown> }
    }).inputDeliveryStore
    const createReceipt = receiptStore.create.bind(receiptStore)
    const createEntered = deferred()
    const releaseCreate = deferred()
    vi.spyOn(receiptStore, 'create').mockImplementation(async (receipt) => {
      createEntered.resolve()
      await releaseCreate.promise
      return createReceipt(receipt)
    })
    const blockerEntered = deferred()
    const releaseBlocker = deferred()
    const lockedHarness = harness as unknown as {
      withLock<T>(workerId: string, fn: () => Promise<T>): Promise<T>
    }

    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
      vi.setSystemTime(new Date(nowValue))
      const send = harness.sendToWorker(worker.worker_id, 'deadline 后不可打断旧任务', {
        managerKey: `test::friend-1` as ManagerKey,
        immediate_redirect: true,
      })
      await createEntered.promise
      const blocker = lockedHarness.withLock(worker.worker_id, async () => {
        blockerEntered.resolve()
        await releaseBlocker.promise
      })
      releaseCreate.resolve()
      await blockerEntered.promise

      await vi.advanceTimersByTimeAsync(INPUT_DELIVERY_TIMEOUT_MS)
      await expect(send).resolves.toMatchObject({
        status: 'failed',
        reason_code: 'input_surface_timeout',
        certainty: 'not_delivered',
      })
      expect(fake.interruptCalls).toEqual([])

      releaseBlocker.resolve()
      await blocker
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(fake.interruptCalls).toEqual([])
    } finally {
      releaseCreate.resolve()
      releaseBlocker.resolve()
      vi.useRealTimers()
    }
  })

  it('builtin immediate_redirect 不调用 interrupt', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())

    await harness.sendToWorker(worker.worker_id, '下一轮优先改向', {
      managerKey: `test::friend-1` as ManagerKey,
      immediate_redirect: true,
    })

    expect(fake.interruptCalls).toHaveLength(0)
    expect(fake.sendInputCalls[0].opts).toMatchObject({ immediate_redirect: true })
  })

  it('immediate_redirect 中断失败时不投递新文本', async () => {
    const { harness, fake } = await makeHarness({
      implId: 'claude-code',
      interruptShouldFail: new Error('interrupt not accepted'),
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })

    const result = await harness.sendToWorker(worker.worker_id, '不能越过旧任务发送', {
      managerKey: `test::friend-1` as ManagerKey,
      immediate_redirect: true,
    })

    expect(result).toMatchObject({ status: 'failed', certainty: 'not_delivered' })
    expect(fake.sendInputCalls).toHaveLength(0)
    expect((harness as any).getInbox(worker.worker_id).pending).toBe(0)
  })

  it('sendToActiveWorker 不复活 terminal task', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    await expect(harness.sendToActiveWorker(worker.worker_id, '反馈')).resolves.toBe(true)
    expect(fake.sendInputCalls.at(-1)?.text).toBe('反馈')

    await harness.killWorker(worker.worker_id)
    fake.sendInputCalls.length = 0
    await expect(harness.sendToActiveWorker(worker.worker_id, '迟到反馈')).resolves.toBe(false)
    expect(fake.sendInputCalls).toHaveLength(0)
  })

  it('CLI化身exited时清除旧pane的transport hold', async () => {
    const { harness, fake } = await makeHarness({ implId: 'claude-code' })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const inbox = (harness as any).getInbox(worker.worker_id)
    inbox.hold('input_pending')
    expect(inbox.held).toBe(true)

    fake.emitStateChange({
      worker_id: worker.worker_id,
      seq: 1,
      impl: 'claude-code',
      session_ref: `ref-${worker.worker_id}#1`,
    }, 'exited', undefined, 'completed')
    await waitUntil(() => inbox.held === false)

    expect(inbox.held).toBe(false)
  })

  it('普通CLI投递后的running结算不覆盖并发Stop回调落下的waiting_input', async () => {
    const { harness } = await makeHarness({ implId: 'claude-code', sendInputState: 'idle' })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })

    await harness.sendToWorker(worker.worker_id, '很快完成的输入')
    await waitUntil(async () => {
      const [current] = await harness.listWorkers(`test::friend-1` as ManagerKey)
      return current.task.status === 'halted'
    })

    const [settled] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(settled.incarnations[0].state).toBe('idle')
  })

  it('pending_in_ui hold保留，但其running状态写不覆盖并发Stop落下的waiting_input', async () => {
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { harness, fake } = await makeHarness({
      implId: 'claude-code',
      sendInputBehavior: async () => {
        markEntered()
        await gate
        throw new CliInputStallError('pending_in_ui', 'running', {
          waitReason: 'input_pending',
          terminal: terminal('queued text not visibly acknowledged'),
        })
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const send = harness.sendToWorker(worker.worker_id, 'steering text')
    await entered

    fake.emitStateChange({
      worker_id: worker.worker_id,
      seq: 1,
      impl: 'claude-code',
      session_ref: `ref-${worker.worker_id}#1`,
    }, 'idle')
    await waitUntil(async () => {
      const [current] = await harness.listWorkers(`test::friend-1` as ManagerKey)
      return current.task.status === 'halted'
    })

    release()
    await send

    const [settled] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(settled.task.status).toBe('halted')
    expect(settled.incarnations[0].state).toBe('idle')
    expect(fake.sendInputCalls).toHaveLength(1)
    expect((harness as any).getInbox(worker.worker_id).held).toBe(true)
  })

  it('主线CLI投递不因并发fork状态回调而丢失running结算', async () => {
    let fakeRef!: FakeAdapter
    let currentWorkerId = ''
    const made = await makeHarness({
      implId: 'claude-code',
      caps: { fork: true },
      sendInputBehavior: () => {
        fakeRef.emitStateChange({
          worker_id: currentWorkerId,
          seq: 2,
          impl: 'claude-code',
          session_ref: `fork-ref-${currentWorkerId}#2`,
        }, 'idle')
      },
    })
    const { harness, fake } = made
    fakeRef = fake
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    currentWorkerId = worker.worker_id
    fake.emitStateChange({
      worker_id: worker.worker_id,
      seq: 1,
      impl: 'claude-code',
      session_ref: `ref-${worker.worker_id}#1`,
    }, 'idle')
    await waitUntil(async () => (await harness.listWorkers(`test::friend-1` as ManagerKey))[0].task.status === 'halted')
    await harness.queryWorker(worker.worker_id, '侧问一下')

    await harness.sendToWorker(worker.worker_id, '主线继续')
    await waitUntil(async () => {
      const [current] = await harness.listWorkers(`test::friend-1` as ManagerKey)
      return current.incarnations.find((incarnation) => incarnation.seq === 2)?.state === 'idle'
    })

    const [settled] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(settled.task.status).toBe('running')
    expect(settled.incarnations.find((incarnation) => incarnation.seq === 1)?.state).toBe('running')
  })

  it('fork或旧化身的exited回调不清除当前pane的transport hold', async () => {
    const { harness, fake, workersDir } = await makeHarness({ implId: 'claude-code', caps: { fork: true } })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    await harness.queryWorker(worker.worker_id, '侧问一下')
    const inbox = (harness as any).getInbox(worker.worker_id)
    inbox.hold('input_pending')

    fake.emitStateChange({
      worker_id: worker.worker_id,
      seq: 2,
      impl: 'claude-code',
      session_ref: `fork-ref-${worker.worker_id}#2`,
    }, 'exited', undefined, 'completed')
    await waitUntil(async () => {
      const [current] = await harness.listWorkers(`test::friend-1` as ManagerKey)
      return current.incarnations.find((incarnation) => incarnation.seq === 2)?.state === 'exited'
    })
    await waitUntil(async () => (await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll())
      .some((event) => event.kind === 'query_completed' && event.seq === 2))

    expect(inbox.held).toBe(true)
  })

  it('CLI raw成功后的adapter idle重判落waiting_input，不被harness硬覆盖为running', async () => {
    const { harness } = await makeHarness({ implId: 'claude-code', sendInputState: 'idle' })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })

    await harness.sendToWorker(worker.worker_id, 'Escape', { raw: true })
    await waitUntil(async () => {
      const [current] = await harness.listWorkers(`test::friend-1` as ManagerKey)
      return current.task.status === 'halted'
    })
    const [settled] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(settled.task.status).toBe('halted')
    expect(settled.incarnations[0].state).toBe('idle')
  })

  it('steering pre-paste stall期间收到Stop时不安装过期hold，并立即按新状态重试队首', async () => {
    let first = true
    let markEntered!: () => void
    const entered = new Promise<void>((resolve) => { markEntered = resolve })
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const { harness, fake } = await makeHarness({
      implId: 'claude-code',
      sendInputBehavior: async () => {
        if (!first) return
        first = false
        markEntered()
        await gate
        throw new CliInputStallError('not_pasted', 'running', {
          waitReason: 'input_surface_unavailable',
          terminal: terminal('esc to interrupt'),
        })
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    const send = harness.sendToWorker(worker.worker_id, 'queued after Stop')
    await entered

    fake.emitStateChange({
      worker_id: worker.worker_id,
      seq: 1,
      impl: 'claude-code',
      session_ref: `ref-${worker.worker_id}#1`,
    }, 'idle')
    release()
    await send

    expect(fake.sendInputCalls.map((call) => call.text)).toEqual([
      'queued after Stop',
      'queued after Stop',
    ])
    expect((harness as any).getInbox(worker.worker_id).held).toBe(false)
  })

  it('普通输入接受后同步发现的session_ref由harness写回台账', async () => {
    const sessionRef = '019fe15f-cbd9-76c1-9a18-e6c2e1d2b2d7'
    const { harness } = await makeHarness({ implId: 'codex', updatedSessionRef: sessionRef })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'codex' })

    await harness.sendToWorker(worker.worker_id, '首条任务')

    const [settled] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(settled.incarnations[0].session_ref).toBe(sessionRef)
  })

  it('并发状态回调使running结算过期时仍保留新发现的session_ref', async () => {
    const sessionRef = '019fe15f-cbd9-76c1-9a18-e6c2e1d2b2d8'
    const { harness } = await makeHarness({
      implId: 'codex',
      updatedSessionRef: sessionRef,
      sendInputState: 'idle',
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'codex' })

    await harness.sendToWorker(worker.worker_id, '首条任务')
    await waitUntil(async () => {
      const [current] = await harness.listWorkers(`test::friend-1` as ManagerKey)
      return current.task.status === 'halted'
    })

    const [settled] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(settled.incarnations[0].session_ref).toBe(sessionRef)
    expect(settled.incarnations[0].state).toBe('idle')
  })

  it('accepted input后同步退出由harness在sendToWorker返回前单次结算', async () => {
    const report: StateChangeReport = { endReason: 'completed' }
    const { harness } = await makeHarness({ implId: 'claude-code', acceptedExitReport: report })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    events.length = 0

    await harness.sendToWorker(worker.worker_id, '最后一步')

    const [settled] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(settled.task.status).toBe('halted')
    expect(settled.incarnations[0]).toMatchObject({ state: 'exited', ended_reason: 'completed' })
    const stateEvents = events.filter((event) => event.kind === 'state_changed')
    expect(stateEvents).toHaveLength(1)
    expect(stateEvents[0].detail).toMatchObject({ to: 'exited', reason: 'completed' })
  })

  it('raw键已送达后同步退出由harness结算为终态，不把raw文本留给后续透明接续', async () => {
    const report: StateChangeReport = { endReason: 'completed' }
    const { harness, fake } = await makeHarness({ implId: 'claude-code', acceptedExitReport: report })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    events.length = 0

    await harness.sendToWorker(worker.worker_id, 'C-d', { raw: true })

    expect(fake.sendInputCalls).toHaveLength(1)
    expect(fake.sendInputCalls[0]).toMatchObject({ text: 'C-d', opts: { raw: true } })
    const [settled] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(settled.task.status).toBe('halted')
    expect(settled.incarnations).toHaveLength(1)
    expect(settled.incarnations[0]).toMatchObject({ state: 'exited', ended_reason: 'completed' })
    const stateEvents = events.filter((event) => event.kind === 'state_changed')
    expect(stateEvents).toHaveLength(1)
    expect(stateEvents[0].detail).toMatchObject({ to: 'exited', reason: 'completed' })
  })

  it('raw提交已在composer持有的文本并同步退出时，先结算原receipt再落终态，不重放旧文本', async () => {
    let stalled = false
    const report: StateChangeReport = { endReason: 'completed' }
    const { harness, fake } = await makeHarness({
      implId: 'claude-code',
      caps: { revive: true },
      acceptedExitReport: report,
      sendInputBehavior: (_h, _text, opts) => {
        if (!opts?.raw && !stalled) {
          stalled = true
          throw new CliInputStallError('pending_in_ui', 'running', {
            waitReason: 'input_pending',
            terminal: terminal('❯ held prompt'),
          })
        }
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })

    await harness.sendToWorker(worker.worker_id, 'held prompt')
    await expect(harness.sendToWorker(worker.worker_id, '1 Enter', { raw: true })).resolves.toBeUndefined()

    expect(fake.sendInputCalls.map((call) => [call.text, call.opts?.raw ?? false])).toEqual([
      ['held prompt', false],
      ['1 Enter', true],
    ])
    const [settled] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(settled.task.status).toBe('halted')
    expect(settled.incarnations).toHaveLength(1)
    expect(settled.incarnations[0]).toMatchObject({ state: 'exited', ended_reason: 'completed' })
  })

  it('同步not_pasted stall由harness单次结算：原item回队首，raw旁路后按FIFO补投且不重复paste', async () => {
    let stalled = false
    const { harness, fake } = await makeHarness({
      implId: 'claude-code',
      sendInputBehavior: (_h, _text, opts) => {
        if (!opts?.raw && !stalled) {
          stalled = true
          throw new CliInputStallError('not_pasted', 'running', {
            waitReason: 'input_surface_unavailable',
            terminal: terminal('Working'),
          })
        }
      },
    })
    const worker = await harness.spawnWorker({ ...spawnParams(), impl: 'claude-code' })
    events.length = 0

    await harness.sendToWorker(worker.worker_id, 'blocked')
    await harness.sendToWorker(worker.worker_id, 'later')
    expect(fake.sendInputCalls.map((call) => call.text)).toEqual(['blocked'])

    await harness.sendToWorker(worker.worker_id, 'Escape', { raw: true })
    expect(fake.sendInputCalls.map((call) => [call.text, call.opts?.raw ?? false])).toEqual([
      ['blocked', false],
      ['Escape', true],
      ['blocked', false],
      ['later', false],
    ])
    expect(events.filter((event) => event.kind === 'state_changed')).toHaveLength(1)
  })

  it('不存在的 worker_id → WorkerNotFoundError', async () => {
    const { harness } = await makeHarness()
    await expect(harness.sendToWorker('w-does-not-exist', 'hi')).rejects.toThrow(WorkerNotFoundError)
  })

  it('task 已 cancelled → 硬拒绝 TaskCancelledError,不触碰 adapter', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    await harness.killWorker(worker.worker_id)
    fake.sendInputCalls.length = 0

    await expect(harness.sendToWorker(worker.worker_id, '还在吗')).rejects.toThrow(TaskCancelledError)
    expect(fake.sendInputCalls).toHaveLength(0)
  })
})

describe('WorkerHarness.killWorker', () => {
  it.each(['claude-code', 'codex'] as const)('PR185: %s 历史子 Agent 不应把已退出载体重新标成运行', async impl => {
    const { harness, fake } = await makeHarness({ implId: impl })
    const worker = await harness.spawnWorker(spawnParams({ impl }))
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl, session_ref: worker.incarnations[0].session_ref }, 'exited')
    await waitUntil(async () => (await harness.listWorkers(worker.manager_key))[0].incarnations[0].state === 'exited')
    const [before] = await harness.listWorkers(worker.manager_key)
    Object.assign(fake, { listSubagents: async () => [{ worker_id: worker.worker_id, subagent_id: 'historical', executor_impl: impl, name: 'historical', status: 'running' }] })
    await harness.reconcileContinuationCandidates(worker.manager_key, {
      manager_key: worker.manager_key,
      objectives: [{ objective_id: 'scope', title: 'scope', completion_criteria: ['done'], updated_at: now(), work_items: [] }],
      archive: [],
    })
    const [after] = await harness.listWorkers(worker.manager_key)
    expect.soft(after.task.status).toBe('halted')
    expect.soft(after.task.halt).toEqual(before.task.halt)
    await harness.reconcileContinuationCandidates(worker.manager_key, { manager_key: worker.manager_key, objectives: [], archive: [] })
    expect((await harness.listWorkers(worker.manager_key))[0].task.status).toBe('closed')
  })

  it.each(['claude-code', 'codex'] as const)('PR185: %s 停止已核验载体后不应被历史子 Agent 永久阻塞', async impl => {
    const { harness, fake } = await makeHarness({ implId: impl })
    const worker = await harness.spawnWorker(spawnParams({ impl }))
    Object.assign(fake, { listSubagents: async () => [{ worker_id: worker.worker_id, subagent_id: 'historical', executor_impl: impl, name: 'historical', status: 'running' }] })
    const operation = await harness.requestWorkerStop(worker.worker_id)
    const [after] = await harness.listWorkers(worker.manager_key)
    expect(fake.killCalls).toHaveLength(1)
    expect.soft(operation.status).toBe('succeeded')
    expect.soft(after.task.status).toBe('closed')
  })

  it('PR185: 聚合执行结束后保留主线总结且不以巡检时间补造停止时间', async () => {
    let background = true
    let backgroundStoppedAt: string | null = null
    const { harness } = await makeHarness({}, {
      hasRunningBg: async () => background,
      listWorkerBackground: async () => [{ entity_id: 'owned-shell', status: background ? 'running' : 'completed', ended_at: backgroundStoppedAt }],
    })
    const worker = await harness.spawnWorker(spawnParams())
    harness.handleStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref },
      'exited', { endReason: 'completed', summary: 'mainline verified result' })
    await waitUntil(async () => (await harness.listWorkers(worker.manager_key))[0].incarnations[0].state === 'exited')
    expect((await harness.listWorkers(worker.manager_key))[0].task.status).toBe('running')
    background = false
    backgroundStoppedAt = now()
    nowValue += 3_600_000
    await harness.reconcileContinuationCandidates(worker.manager_key, {
      manager_key: worker.manager_key,
      objectives: [{ objective_id: 'scope', title: 'scope', completion_criteria: ['done'], updated_at: now(), work_items: [] }],
      archive: [],
    })
    const [settled] = await harness.listWorkers(worker.manager_key)
    expect.soft(settled.task.halt?.worker_self_report).toEqual({ outcome: 'completed', summary: 'mainline verified result' })
    expect.soft(settled.task.halt?.halted_at).toBe(backgroundStoppedAt)
  })

  it('PR185: 主线结束证据跨重启保留，后台记录清理与通知等待不刷新停止时间', async () => {
    let running = true
    let endedAt: string | null = null
    let collected = false
    const deps = {
      hasRunningBg: async () => running,
      listWorkerBackground: async () => collected ? [] : [{ entity_id: 'child', status: running ? 'running' as const : 'completed' as const, ended_at: endedAt }],
    }
    const { harness, ledger } = await makeHarness({}, deps)
    const worker = await harness.spawnWorker(spawnParams())
    harness.handleStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref },
      'exited', { endReason: 'completed', summary: 'durable result' })
    await waitUntil(async () => (await ledger.findWorker(worker.worker_id))?.worker.incarnations[0].state === 'exited')
    const restarted = (await makeHarness({}, deps)).harness
    await restarted.reconcileOnStartup()
    expect((await ledger.findWorker(worker.worker_id))?.worker.incarnations[0].ended_reason).toBe('completed')
    running = false
    endedAt = now()
    nowValue += 3_600_000
    const board = { manager_key: worker.manager_key, objectives: [{ objective_id: 'scope', title: 'scope', completion_criteria: ['done'], updated_at: now(), work_items: [] }], archive: [] }
    await restarted.reconcileContinuationCandidates(worker.manager_key, board)
    const halt = (await ledger.findWorker(worker.worker_id))?.worker.task.halt
    expect(halt).toMatchObject({ halted_at: endedAt, worker_self_report: { summary: 'durable result' } })
    collected = true
    const finish = restarted.beginBgNotification(worker.worker_id)
    await restarted.reconcileContinuationCandidates(worker.manager_key, board)
    expect((await ledger.findWorker(worker.worker_id))?.worker.task.status).toBe('running')
    finish()
    nowValue += 3_600_000
    await restarted.reconcileContinuationCandidates(worker.manager_key, board)
    expect((await ledger.findWorker(worker.worker_id))?.worker.task.halt).toEqual(halt)
  })

  it.each(['missing', 'timestamp', 'unavailable'] as const)('PR185: 后台结束取证 %s 时保留待核实而不补造时间', async failure => {
    let running = true
    const { harness, ledger } = await makeHarness({}, {
      hasRunningBg: async () => running,
      listWorkerBackground: async () => {
        if (!running && failure === 'unavailable') throw new Error('registry unavailable')
        return !running && failure === 'missing' ? [] : [{ entity_id: 'child', status: running ? 'running' : 'completed', ended_at: null }]
      },
    })
    const worker = await harness.spawnWorker(spawnParams())
    harness.handleStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref },
      'exited', { endReason: 'completed', summary: 'preserve me' })
    await waitUntil(async () => (await ledger.findWorker(worker.worker_id))?.worker.incarnations[0].state === 'exited')
    running = false
    nowValue += 3_600_000
    const board = { manager_key: worker.manager_key, objectives: [], archive: [] }
    await harness.reconcileContinuationCandidates(worker.manager_key, board)
    const workers = await harness.listWorkers(worker.manager_key)
    expect(workers[0].task.halt).toBeUndefined()
    expect((await harness.workerView(workers, board)).attention.map(item => item.worker_id)).toEqual([worker.worker_id])
  })

  it('PR185: 主线退出后 builtin 独立子 Agent 仍阻止关闭', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    Object.assign(fake, { listSubagents: async () => [{ worker_id: worker.worker_id, subagent_id: 'live-child', executor_impl: 'builtin', name: 'live', status: 'running' }] })
    const operation = await harness.requestWorkerStop(worker.worker_id)
    expect(operation.status).toBe('unknown')
    expect((await harness.listWorkers(worker.manager_key))[0].task.status).not.toBe('closed')
  })

  it.each([
    { type: 'agent', end: '2026-01-01T00:00:00Z', expected: 'succeeded' },
    { type: 'shell', end: '2026-01-01T00:00:00Z', expected: 'unknown' },
    { type: 'agent', end: 'invalid', expected: 'unknown' },
  ] as const)('停止核验区分已结束中断 child 与未知后台：$type/$end', async ({ type, end, expected }) => {
    const { harness } = await makeHarness({}, {
      hasRunningBg: async () => false,
      listWorkerBackground: async () => [{ entity_id: 'historical', type, status: 'stalled', ended_at: end }],
    })
    const worker = await harness.spawnWorker(spawnParams())
    const operation = await harness.requestWorkerStop(worker.worker_id)
    expect(operation.status).toBe(expected)
    expect((await harness.listWorkers(worker.manager_key))[0].task.status === 'closed').toBe(expected === 'succeeded')
  })

  it('PR185: CLI 停止后仍有 stalled 后台资源时不能声称关闭成功', async () => {
    const { harness } = await makeHarness({ implId: 'codex' }, {
      hasRunningBg: async () => false,
      listWorkerBackground: async () => [{ entity_id: 'uncertain-shell', status: 'stalled', ended_at: null }],
    })
    const worker = await harness.spawnWorker(spawnParams({ impl: 'codex' }))
    expect((await harness.requestWorkerStop(worker.worker_id)).status).toBe('unknown')
    expect((await harness.listWorkers(worker.manager_key))[0].task.status).not.toBe('closed')
  })

  it('PR185: 最后分支退出时间决定聚合排序并保留主线总结', async () => {
    const { harness, fake, ledger } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    const query = await harness.queryWorker(worker.worker_id, 'independent work')
    const main = worker.incarnations[0]
    harness.handleStateChange({ worker_id: worker.worker_id, seq: main.seq, impl: 'builtin', session_ref: main.session_ref },
      'exited', { endReason: 'completed', summary: 'main summary' })
    await waitUntil(async () => (await ledger.findWorker(worker.worker_id))?.worker.incarnations[0].state === 'exited')
    expect((await ledger.findWorker(worker.worker_id))?.worker.task.status).toBe('running')
    const fork = (await ledger.findWorker(worker.worker_id))!.worker.incarnations.find(item => item.incarnation_id === query.fork_incarnation_id)!
    fake.emitStateChange({ worker_id: worker.worker_id, seq: fork.seq, impl: 'builtin', session_ref: fork.session_ref }, 'exited')
    await waitUntil(async () => (await ledger.findWorker(worker.worker_id))?.worker.incarnations.find(item => item.incarnation_id === fork.incarnation_id)?.state === 'exited')
    const endedAt = (await ledger.findWorker(worker.worker_id))!.worker.incarnations.find(item => item.incarnation_id === fork.incarnation_id)!.ended_at
    nowValue += 3_600_000
    await harness.reconcileContinuationCandidates(worker.manager_key, { manager_key: worker.manager_key,
      objectives: [{ objective_id: 'scope', title: 'scope', completion_criteria: ['done'], updated_at: now(), work_items: [] }], archive: [] })
    expect((await ledger.findWorker(worker.worker_id))?.worker.task.halt).toMatchObject({
      halted_at: endedAt, worker_self_report: { summary: 'main summary' },
    })
  })

  it.each(['claude-code', 'codex'] as const)('PR185: %s 载体闲置时仍核验原生子 Agent，按子 Agent 真实退出时间排序', async impl => {
    const { harness, fake, ledger } = await makeHarness({ implId: impl })
    const worker = await harness.spawnWorker(spawnParams({ impl }))
    let running = true
    let endedAt: string | undefined
    Object.assign(fake, { listSubagents: async () => [{ worker_id: worker.worker_id, subagent_id: 'child', executor_impl: impl, name: 'child', status: running ? 'running' : 'completed', ended_at: endedAt }] })
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl, session_ref: worker.incarnations[0].session_ref }, 'idle')
    await waitUntil(async () => (await ledger.findWorker(worker.worker_id))?.worker.incarnations[0].state === 'idle')
    const board = { manager_key: worker.manager_key, objectives: [{ objective_id: 'scope', title: 'scope', completion_criteria: ['done'], updated_at: now(), work_items: [] }], archive: [] }
    await harness.reconcileContinuationCandidates(worker.manager_key, board)
    expect((await ledger.findWorker(worker.worker_id))?.worker.task.status).toBe('running')
    running = false
    endedAt = now()
    nowValue += 3_600_000
    await harness.reconcileContinuationCandidates(worker.manager_key, board)
    expect((await ledger.findWorker(worker.worker_id))?.worker.task.halt?.halted_at).toBe(endedAt)
  })

  it('PR185: 四个候选按最后实际后台退出时间淘汰，遍历及巡检时间不决定名额', async () => {
    const stopped = new Map<string, string>()
    const { harness, fake, ledger } = await makeHarness({}, {
      hasRunningBg: async workerId => !stopped.has(workerId),
      listWorkerBackground: async workerId => [{ entity_id: `bg-${workerId}`, status: stopped.has(workerId) ? 'completed' : 'running', ended_at: stopped.get(workerId) ?? null }],
    })
    const workers = []
    for (let i = 0; i < 4; i++) {
      const worker = await harness.spawnWorker(spawnParams())
      workers.push(worker)
      fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'idle')
    }
    await waitUntil(async () => (await harness.listWorkers(workers[0].manager_key)).every(worker => worker.incarnations[0].state === 'idle'))
    for (const worker of [...workers].reverse()) stopped.set(worker.worker_id, now())
    nowValue += 3_600_000
    const board = { manager_key: workers[0].manager_key, objectives: [{ objective_id: 'scope', title: 'scope', completion_criteria: ['done'], updated_at: now(), work_items: [{
      work_item_id: 'project', title: 'project', status: 'in_progress' as const, project_root: dataDir, next_action: 'continue', updated_at: now(),
    }] }], archive: [] }
    await harness.reconcileContinuationCandidates(workers[0].manager_key, board)
    expect((await ledger.findWorker(workers[3].worker_id))?.worker.task.closed?.by).toBe('system')
    for (const worker of workers.slice(0, 3)) {
      expect((await ledger.findWorker(worker.worker_id))?.worker.task.halt?.halted_at).toBe(stopped.get(worker.worker_id))
    }
    expect(fake.killCalls.map(handle => handle.worker_id)).toEqual([workers[3].worker_id])
  })

  it('候选列表不调用可重建 runtime 的原生状态或子 Agent 入口', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'idle')
    await waitUntil(async () => (await harness.listWorkers(worker.manager_key))[0].task.status === 'halted')
    await Promise.all((harness as any).stateChangeTails.values())
    const state = vi.spyOn(fake, 'state')
    const listSubagents = vi.fn(async () => [])
    Object.assign(fake, { listSubagents })
    const board = { manager_key: worker.manager_key, objectives: [], archive: [] }
    const view = await harness.workerView(await harness.listWorkers(worker.manager_key), board)
    expect(state).not.toHaveBeenCalled()
    expect(listSubagents).not.toHaveBeenCalled()
    expect(view.attention).toHaveLength(1)
    expect(fake.killCalls).toHaveLength(0)
  })

  it('列表复用对账项目快照，未观测或范围变化时保留待核实且不解析 Git', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'idle')
    await waitUntil(async () => (await harness.listWorkers(worker.manager_key))[0].task.status === 'halted')
    const board = { manager_key: worker.manager_key, objectives: [{
      objective_id: 'scope', title: 'scope', completion_criteria: ['done'], updated_at: now(), work_items: [{
        work_item_id: 'project', title: 'project', status: 'in_progress' as const, project_root: dataDir, next_action: 'continue', updated_at: now(),
      }],
    }], archive: [] }
    const identity = vi.spyOn(WorkspaceGitInspector.prototype, 'projectIdentity').mockImplementation(async directory => ({ directory, commonDirectory: dataDir }))
    try {
      const workers = await harness.listWorkers(worker.manager_key)
      expect((await harness.workerView(workers, board)).attention).toHaveLength(1)
      expect(identity).not.toHaveBeenCalled()
      await harness.reconcileContinuationCandidates(worker.manager_key, board)
      identity.mockClear()
      for (let i = 0; i < 3; i++) expect((await harness.workerView(workers, board)).candidates).toHaveLength(1)
      expect((await harness.workerView(workers, { ...board, objectives: [] })).attention).toHaveLength(1)
      const moved = workers.map(item => ({ ...item, incarnations: item.incarnations.map(incarnation => ({ ...incarnation, workspace: join(dataDir, 'new-workspace') })) }))
      expect((await harness.workerView(moved, board)).attention).toHaveLength(1)
      expect(identity).not.toHaveBeenCalled()
      expect(fake.killCalls).toHaveLength(0)
    } finally { identity.mockRestore() }
  })

  it('80 个 Worker 淘汰复核复用项目身份，原生探测保持线性上界', async () => {
    const { harness, fake } = await makeHarness()
    const workers = []
    for (let i = 0; i < 80; i++) {
      const worker = await harness.spawnWorker(spawnParams())
      workers.push(worker)
      fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'idle')
    }
    const key = workers[0].manager_key
    await waitUntil(async () => (await harness.listWorkers(key)).every(worker => worker.task.status === 'halted'))
    const identity = vi.spyOn(WorkspaceGitInspector.prototype, 'projectIdentity').mockImplementation(async directory => ({ directory, commonDirectory: dataDir }))
    const state = vi.spyOn(fake, 'state')
    const board = { manager_key: key, objectives: [{
      objective_id: 'scope', title: 'scope', completion_criteria: ['done'], updated_at: now(), work_items: [{
        work_item_id: 'project', title: 'project', status: 'in_progress' as const, project_root: dataDir, next_action: 'continue', updated_at: now(),
      }],
    }], archive: [] }
    try {
      await harness.reconcileContinuationCandidates(key, board)
      expect(fake.killCalls).toHaveLength(77)
      expect((await harness.listWorkers(key)).filter(worker => worker.task.status === 'halted')).toHaveLength(3)
      expect(identity.mock.calls.length).toBeLessThanOrEqual(81)
      expect(state.mock.calls.length).toBeLessThanOrEqual(500)
      identity.mockClear()
      for (let i = 0; i < 3; i++) {
        const view = await harness.workerView(await harness.listWorkers(key), board)
        expect(view.candidates).toHaveLength(3)
        expect(view.history).toHaveLength(77)
      }
      expect(identity).not.toHaveBeenCalled()
    } finally { identity.mockRestore() }
  }, 30000)

  it('adapter.kill 被调用,台账落 cancelled,化身 exited(killed),事件外发', async () => {
    const opEvents: HarnessEvent[] = []
    const { harness, fake } = await makeHarness({}, {
      onOperationNotification: async (_managerKey, e) => { opEvents.push(e); return { consumed: true } },
    })
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    await harness.killWorker(worker.worker_id, '用户要求终止')

    expect(fake.killCalls).toHaveLength(1)
    expect(fake.killCalls[0]).toMatchObject({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1`, incarnation_id: expect.any(String) })

    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w.task.status).toBe('closed')
    expect(w.incarnations[0].state).toBe('exited')
    expect(w.incarnations[0].ended_reason).toBe('killed')

    // 一次停止一张回执：operation_settled 是对 manager 的唯一唤醒，自带落账后 closed。
    // （operation 通知是异步投递，等它到达）
    await waitUntil(() => opEvents.filter((e) => e.kind === 'operation_settled').length === 1)
    const settled = opEvents.filter((e) => e.kind === 'operation_settled')
    expect(settled[0].task_status).toBe('closed')
    // stop_verified 已降审计：不进唤醒面，events.jsonl 里仍可查（同样带 closed）。
    expect(events.filter((e) => e.detail?.reason === 'stop_verified')).toHaveLength(0)
    const auditStopped = (await harness.readWorkerEvents(worker.worker_id))
      .filter((e) => e.kind === 'state_changed' && e.detail?.reason === 'stop_verified')
    expect(auditStopped).toHaveLength(1)
    expect(auditStopped[0].task_status).toBe('closed')
  })

  it('续办候选淘汰使用 system 归因关闭资源', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'idle')
    await waitUntil(async () => (await harness.listWorkers(worker.manager_key))[0].task.status === 'halted')
    await expect(harness.retireWorkerForContinuation(worker.worker_id, { manager_key: worker.manager_key, objectives: [], archive: [] }))
      .resolves.toMatchObject({ status: 'succeeded', actor: 'system', reason: 'continuation_candidate_evicted' })
    const [closed] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(closed.task).toMatchObject({
      status: 'closed',
      closed: { by: 'system', note: 'continuation candidate eviction' },
    })
  })

  it('淘汰在生命周期锁内复核，不关闭已恢复执行的 Worker', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    await expect(harness.retireWorkerForContinuation(worker.worker_id, { manager_key: worker.manager_key, objectives: [], archive: [] })).resolves.toBeUndefined()
    expect(fake.killCalls).toHaveLength(0)
  })

  it('项目范围在探测后变化时，不按旧任务板淘汰', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'idle')
    await waitUntil(async () => (await harness.listWorkers(worker.manager_key))[0].task.status === 'halted')
    const board = { manager_key: worker.manager_key, objectives: [], archive: [] }
    const current = { ...board, objectives: [{ objective_id: 'new', title: '新范围', completion_criteria: ['done'], updated_at: now(), work_items: [] }] }
    await harness.reconcileContinuationCandidates(worker.manager_key, board, use => use(current))
    expect(fake.killCalls).toHaveLength(0)
  })

  it('保留候选恢复执行后，旧候选重新取得名额，不按缓存淘汰', async () => {
    const { harness, fake } = await makeHarness()
    const project = join(dataDir, 'shared-project'); await fs.mkdir(project)
    const workers = []
    for (let i = 0; i < 4; i++) {
      const worker = await harness.spawnWorker(spawnParams({ workspace: project }))
      workers.push(worker)
      fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'idle')
      await waitUntil(async () => (await harness.listWorkers(worker.manager_key)).every(item => item.task.status === 'halted'))
    }
    const key = workers[0].manager_key
    const board = { manager_key: key, objectives: [{
      objective_id: 'scope', title: 'scope', completion_criteria: ['done'], updated_at: now(), work_items: [{
        work_item_id: 'project', title: 'project', status: 'in_progress' as const, project_root: project, next_action: 'continue', updated_at: now(),
      }],
    }], archive: [] }
    const original = harness.retireWorkerForContinuation.bind(harness)
    vi.spyOn(harness, 'retireWorkerForContinuation').mockImplementationOnce(async (...args) => {
      const peer = workers[3]
      fake.emitStateChange({ worker_id: peer.worker_id, seq: 1, impl: 'builtin', session_ref: peer.incarnations[0].session_ref }, 'running')
      await waitUntil(async () => (await harness.listWorkers(key)).find(item => item.worker_id === peer.worker_id)?.task.status === 'running')
      return original(...args)
    })
    await harness.reconcileContinuationCandidates(key, board)
    expect(fake.killCalls).toHaveLength(0)
    expect((await harness.listWorkers(key)).find(item => item.worker_id === workers[0].worker_id)?.task.status).toBe('halted')
  })

  it('候选快照与停止之间发生续办时，过期淘汰被锁内复核拒绝', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    const handle = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as const, session_ref: worker.incarnations[0].session_ref }
    fake.emitStateChange(handle, 'idle')
    await waitUntil(async () => (await harness.listWorkers(worker.manager_key))[0].task.status === 'halted')
    const original = harness.workerView.bind(harness)
    vi.spyOn(harness, 'workerView').mockImplementationOnce(async (...args) => {
      const view = await original(...args)
      expect(view.excludedIdle).toHaveLength(1)
      fake.emitStateChange(handle, 'running')
      await waitUntil(async () => (await harness.listWorkers(worker.manager_key))[0].task.status === 'running')
      return view
    })
    await harness.reconcileContinuationCandidates(worker.manager_key, { manager_key: worker.manager_key, objectives: [], archive: [] })
    expect(fake.killCalls).toHaveLength(0)
  })

  it('主线停止但原生子 Agent 运行或状态未知时，不淘汰', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'idle')
    await waitUntil(async () => (await harness.listWorkers(worker.manager_key))[0].task.status === 'halted')
    const board = { manager_key: worker.manager_key, objectives: [], archive: [] }
    for (const status of ['running', 'unknown'] as const) {
      Object.assign(fake, { listSubagents: async () => [{ worker_id: worker.worker_id, subagent_id: 'child', executor_impl: 'builtin', name: 'child', status }] })
      await harness.reconcileContinuationCandidates(worker.manager_key, board)
      expect(fake.killCalls).toHaveLength(0)
      const view = await harness.workerView(await harness.listWorkers(worker.manager_key), board)
      expect(status === 'running' ? view.executing : view.attention).toHaveLength(1)
      expect((await harness.listWorkers(worker.manager_key))[0].task.status).toBe('running')
    }
  })

  it('builtin 历史化身已 exited 时核验关闭，不要求驻留运行实例', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'exited')
    await waitUntil(async () => (await harness.listWorkers(worker.manager_key))[0].incarnations[0].state === 'exited')
    await harness.reconcileContinuationCandidates(worker.manager_key, { manager_key: worker.manager_key, objectives: [], archive: [] })
    expect(fake.killCalls).toHaveLength(1)
    expect((await harness.listWorkers(worker.manager_key))[0].task.closed?.by).toBe('system')
  })

  it('停止失败保持异常，重算和重启不会再次发送 stop', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'idle')
    await waitUntil(async () => (await harness.listWorkers(worker.manager_key))[0].task.status === 'halted')
    const kill = vi.spyOn(fake, 'kill').mockRejectedValue(new Error('stop failed'))
    const board = { manager_key: worker.manager_key, objectives: [], archive: [] }
    await harness.reconcileContinuationCandidates(worker.manager_key, board)
    await harness.reconcileContinuationCandidates(worker.manager_key, board)
    await harness.reconcileControlOperationsOnStartup()
    expect(kill).toHaveBeenCalledTimes(1)
    expect((await harness.workerView(await harness.listWorkers(worker.manager_key), board)).attention).toHaveLength(1)
  })

  it('主线闲置但 Worker-owned 后台执行仍活跃时不淘汰', async () => {
    let background = false
    const { harness, fake } = await makeHarness({}, { hasRunningBg: async () => background })
    const worker = await harness.spawnWorker(spawnParams())
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: worker.incarnations[0].session_ref }, 'idle')
    await waitUntil(async () => (await harness.listWorkers(worker.manager_key))[0].task.status === 'halted')
    background = true
    const board = { manager_key: worker.manager_key, objectives: [{
      objective_id: 'scope', title: 'scope', completion_criteria: ['done'], updated_at: new Date().toISOString(), work_items: [],
    }], archive: [] }
    await harness.reconcileContinuationCandidates(worker.manager_key, board)
    expect(fake.killCalls).toHaveLength(0)
    expect((await harness.workerView(await harness.listWorkers(worker.manager_key), board)).executing).toHaveLength(1)
    expect((await harness.listWorkers(worker.manager_key))[0].task.status).toBe('running')
    const finishNotification = harness.beginBgNotification(worker.worker_id)
    background = false
    await harness.reconcileContinuationCandidates(worker.manager_key, board)
    expect((await harness.listWorkers(worker.manager_key))[0].task.status).toBe('running')
    finishNotification()
    await harness.reconcileContinuationCandidates(worker.manager_key, board)
    expect((await harness.listWorkers(worker.manager_key))[0].task.status).toBe('halted')
    expect(fake.killCalls).toHaveLength(0)
  })

  it('幂等:对已 cancelled 的 worker 再次 kill 不报错、不重复调用 adapter.kill、不重复发事件', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    await harness.killWorker(worker.worker_id)
    expect(fake.killCalls).toHaveLength(1)
    events.length = 0

    await expect(harness.killWorker(worker.worker_id)).resolves.toBeUndefined()
    expect(fake.killCalls).toHaveLength(1) // 未被再次调用
    expect(events).toHaveLength(0) // 不再发任何事件(killed kind 已随事件面收敛删除)
  })

  it('不存在的 worker_id → WorkerNotFoundError', async () => {
    const { harness } = await makeHarness()
    await expect(harness.killWorker('w-does-not-exist')).rejects.toThrow(WorkerNotFoundError)
  })
})

describe('WorkerHarness.queryWorker', () => {
  it('stale admission rejects before fork, ledger incarnation, inbox, or event side effects', async () => {
    const { harness, fake, workersDir } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    const before = await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll()
    ;(harness as any).deps.assertExecutionAdmission = () => { throw new Error('AGENT_RUNTIME_CONFIG_STALE') }

    await expect(harness.queryWorker(worker.worker_id, 'side question')).rejects.toThrow('AGENT_RUNTIME_CONFIG_STALE')
    expect(fake.forkCalls).toHaveLength(0)
    expect((await harness.listWorkers(`test::friend-1` as ManagerKey))[0].incarnations).toHaveLength(1)
    expect(await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll()).toEqual(before)
  })

  it('capabilities().fork 为 false → 同步返回带 query_id 的建立失败，adapter 零调用', async () => {
    const { harness, fake, workersDir } = await makeHarness({ caps: { fork: false } })
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    await expect(harness.queryWorker(worker.worker_id, '侧问一下')).rejects.toMatchObject({
      reason_code: 'fork_capability_unavailable',
      certainty: 'not_started',
      query_id: expect.any(String),
    })
    expect(fake.forkCalls).toHaveLength(0)

    const log = new WorkerEventLog(join(workersDir, worker.worker_id))
    const onDisk = await log.readAll()
    const failedOnDisk = onDisk.filter((e) => e.kind === 'query_failed')
    expect(failedOnDisk).toHaveLength(1)
    expect(failedOnDisk[0]).toMatchObject({
      seq: 0,
      detail: {
        query_id: expect.any(String),
        reason_code: 'fork_capability_unavailable',
        phase: 'establishment',
      },
    })

    expect(events.filter((e) => e.kind === 'query_failed')).toHaveLength(0)
  })

  it('建立失败通知不走普通事件口，直到 owning Manager consumed 才确认', async () => {
    const notifications: HarnessEvent[] = []
    const { harness, workersDir } = await makeHarness(
      { caps: { fork: false } },
      {
        onOperationNotification: async (_managerKey, event) => {
          notifications.push(event)
          return { consumed: true }
        },
      },
    )
    const worker = await harness.spawnWorker(spawnParams())

    await expect(harness.queryWorker(worker.worker_id, '无法建立的侧问', {
      managerKey: `test::friend-1` as ManagerKey,
    })).rejects.toBeInstanceOf(QueryEstablishmentError)
    expect(notifications).toHaveLength(0)

    await harness.sweepLiveness()
    expect(notifications).toEqual([
      expect.objectContaining({
        kind: 'query_failed',
        worker_id: worker.worker_id,
        seq: 0,
        detail: expect.objectContaining({
          query_id: expect.any(String),
          reason_code: 'fork_capability_unavailable',
        }),
      }),
    ])
    expect(notifications[0].detail).not.toHaveProperty('fork_seq')

    const persisted = JSON.parse(
      await fs.readFile(join(workersDir, worker.worker_id, 'query-receipts.json'), 'utf8'),
    ) as { receipts: Array<Record<string, unknown>> }
    expect(persisted.receipts[0]).toMatchObject({
      state: 'failed',
      manager_notification: { status: 'consumed' },
    })
  })

  it('目标 impl 未注册 adapter → 结算 fork_capability_unavailable', async () => {
    const { harness, fake, adaptersMap, workersDir } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    adaptersMap.delete(fake.implId)
    events.length = 0

    await expect(harness.queryWorker(worker.worker_id, '侧问一下')).rejects.toMatchObject({
      reason_code: 'fork_capability_unavailable',
      certainty: 'not_started',
    })

    const onDisk = await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll()
    expect(onDisk.filter((e) => e.kind === 'query_failed')).toHaveLength(1)
  })

  it('worker_id 不存在 → 操作未被接受，不创建 receipt 或 query 事件', async () => {
    const { harness, workersDir } = await makeHarness({ caps: { fork: true } })
    events.length = 0

    await expect(harness.queryWorker('w-does-not-exist', '侧问一下')).rejects.toThrow(WorkerNotFoundError)

    expect(events.filter((e) => e.kind === 'query_failed')).toHaveLength(0)
    await expect(fs.access(join(workersDir, 'w-does-not-exist', 'query-receipts.json'))).rejects.toThrow()
  })

  it('adapter.fork 抛错 → 同一次调用返回 fork_create_failed 并持久留痕', async () => {
    const boom = new Error('fork 侧的 claude -p 炸了')
    const { harness, workersDir } = await makeHarness({ caps: { fork: true }, forkShouldFail: boom })
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    await expect(harness.queryWorker(worker.worker_id, '侧问一下')).rejects.toMatchObject({
      reason_code: 'fork_create_failed',
      reason: 'fork 侧的 claude -p 炸了',
      certainty: 'unknown',
    })

    const onDisk = await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll()
    expect(onDisk.filter((e) => e.kind === 'query_failed')).toHaveLength(1)

    // 主线台账完全不受 fork 失败影响(fork 从未落账,不该有半成品化身)。
    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w.incarnations).toHaveLength(1)
    expect(w.task.status).toBe('running')
  })

  it('侧问准备 workspace 快照失败 → receipt 不会永久停在 starting', async () => {
    const { harness, fake, workersDir } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    const workspace = worker.incarnations[0].workspace
    await fs.mkdir(join(workspace, 'AGENTS.md'))

    await expect(harness.queryWorker(worker.worker_id, '读取当前进度')).rejects.toMatchObject({
      reason_code: 'fork_create_failed',
      certainty: 'unknown',
      query_id: expect.any(String),
    })
    expect(fake.forkCalls).toHaveLength(0)

    const queryStore = (harness as unknown as { queryReceiptStore: QueryReceiptStore }).queryReceiptStore
    expect(await queryStore.list(worker.worker_id)).toMatchObject([{
      state: 'failed',
      failure: { reason_code: 'fork_create_failed', phase: 'establishment' },
      manager_notification: { status: 'pending' },
    }])
    expect((await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll())
      .filter((event) => event.kind === 'query_failed')).toHaveLength(1)
  })

  it('建立失败 receipt 写暂时失败时仍返回 query_id，并由 deadline 巡检收口', async () => {
    const { harness, workersDir } = await makeHarness({
      caps: { fork: true },
      forkShouldFail: new Error('fork process failed'),
    })
    const worker = await harness.spawnWorker(spawnParams())
    const queryStore = (harness as unknown as { queryReceiptStore: QueryReceiptStore }).queryReceiptStore
    vi.spyOn(queryStore, 'settleFailed').mockRejectedValueOnce(new Error('query receipt disk unavailable'))

    await expect(harness.queryWorker(worker.worker_id, '侧问一下')).rejects.toMatchObject({
      query_id: expect.any(String),
      reason_code: 'fork_create_failed',
      reason: 'fork process failed',
    })
    expect((await queryStore.list(worker.worker_id))[0]).toMatchObject({ state: 'starting' })

    nowValue += 30_000
    await harness.sweepLiveness()

    expect((await queryStore.list(worker.worker_id))[0]).toMatchObject({
      state: 'failed',
      failure: {
        reason_code: 'fork_establishment_timeout',
        certainty: 'unknown',
      },
      manager_notification: { status: 'pending' },
    })
    expect((await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll())
      .filter((event) => event.kind === 'query_failed')).toHaveLength(1)
  })

  it('侧问建立失败原因会移除问题正文、凭证和本地路径', async () => {
    const question = '这是不能写进失败原因的完整侧问'
    const failure = new Error(`fork failed for ${question}: provider-secret /Users/test/query.json sk-querycredential`)
    const { harness } = await makeHarness(
      { caps: { fork: true }, forkShouldFail: failure },
      { redactFailureReason: (value) => value.replace('provider-secret', '[REDACTED]') },
    )
    const worker = await harness.spawnWorker(spawnParams())

    let caught: QueryEstablishmentError | undefined
    try {
      await harness.queryWorker(worker.worker_id, question)
    } catch (error) {
      caught = error as QueryEstablishmentError
    }

    expect(caught).toBeInstanceOf(QueryEstablishmentError)
    expect(caught?.reason).toContain('<message>')
    expect(caught?.reason).toContain('[REDACTED]')
    expect(caught?.reason).toContain('<path>')
    expect(caught?.reason).toContain('<redacted>')
    expect(caught?.reason).not.toContain(question)
    expect(caught?.reason).not.toContain('/Users/test/query.json')
    expect(caught?.reason).not.toContain('sk-querycredential')
  })

  it('连接准入耗时计入 30 秒建立期限，harness 只等待 receipt 的剩余时间', async () => {
    vi.useFakeTimers()
    let resolveFork!: (handle: IncarnationHandle) => void
    let queryId = ''
    let signalForkStarted!: () => void
    const forkStarted = new Promise<void>((resolve) => { signalForkStarted = resolve })
    try {
      const { harness, fake } = await makeHarness(
        { caps: { fork: true } },
        {
          admitWorkerConnection: async () => {
            nowValue += 27_000
            return { env: {}, dispose: async () => {} }
          },
        },
      )
      const worker = await harness.spawnWorker(spawnParams())
      vi.spyOn(fake, 'fork').mockImplementationOnce((prev, _forkInput, opts) => {
        queryId = opts.query_id
        signalForkStarted()
        return new Promise<IncarnationHandle>((resolve) => {
          resolveFork = resolve
        })
      })

      let rejection: unknown
      let signalRejected!: () => void
      const rejected = new Promise<void>((resolve) => { signalRejected = resolve })
      const query = harness.queryWorker(worker.worker_id, '慢准入后的侧问').catch((error) => {
        rejection = error
        signalRejected()
      })
      await forkStarted
      await vi.advanceTimersByTimeAsync(2_100)
      await rejected

      expect(rejection).toMatchObject({
        reason_code: 'fork_establishment_timeout',
        certainty: 'unknown',
      })

      resolveFork({
        worker_id: worker.worker_id,
        seq: 2,
        impl: 'builtin',
        session_ref: 'late-fork-after-timeout',
        query_id: queryId,
      })
      await query
      await vi.waitFor(() => expect(fake.killCalls).toHaveLength(1))
    } finally {
      vi.useRealTimers()
    }
  })

  it('建立失败后的迟到 fork callback 不会重新暂存或生成完成事件', async () => {
    const { harness, fake, workersDir } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    let rejectedHandle: IncarnationHandle | undefined
    vi.spyOn(fake, 'fork').mockImplementationOnce(async (prev, _forkInput, opts) => {
      rejectedHandle = {
        worker_id: prev.worker_id,
        seq: 2,
        impl: 'builtin',
        session_ref: 'late-fork-ref',
        query_id: opts.query_id,
      }
      throw new Error('fork failed before ledger commit')
    })

    await expect(harness.queryWorker(worker.worker_id, '侧问一下')).rejects.toMatchObject({
      reason_code: 'fork_create_failed',
      query_id: expect.any(String),
    })
    expect(rejectedHandle).toBeDefined()

    const queryStore = (harness as unknown as { queryReceiptStore: QueryReceiptStore }).queryReceiptStore
    const pendingStateChanges = (harness as unknown as {
      pendingQueryStateChanges: Map<string, unknown>
    }).pendingQueryStateChanges
    const getSpy = vi.spyOn(queryStore, 'get')
    harness.handleStateChange(rejectedHandle!, 'exited', { endReason: 'completed' })
    await waitUntil(() => getSpy.mock.calls.some(([, queryId]) => queryId === rejectedHandle!.query_id))
    await Promise.resolve()

    expect(pendingStateChanges.has(rejectedHandle!.query_id!)).toBe(false)
    const [persisted] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(persisted.incarnations).toHaveLength(1)
    const onDisk = await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll()
    expect(onDisk.some((event) =>
      event.kind === 'query_completed' && event.detail?.query_id === rejectedHandle!.query_id,
    )).toBe(false)
  })

  it('fork 失败后的 admission dispose 错误不覆盖原失败或遗失 receipt', async () => {
    const dispose = vi.fn().mockRejectedValue(new Error('dispose failed'))
    const { harness, workersDir } = await makeHarness(
      { caps: { fork: true }, forkShouldFail: new Error('fork failed') },
      {
        admitWorkerConnection: async () => ({ env: {}, dispose }),
      },
    )
    const worker = await harness.spawnWorker(spawnParams())

    await expect(harness.queryWorker(worker.worker_id, '侧问一下')).rejects.toMatchObject({
      reason_code: 'fork_create_failed',
      reason: 'fork failed',
    })
    expect(dispose).toHaveBeenCalledTimes(1)

    const persisted = JSON.parse(
      await fs.readFile(join(workersDir, worker.worker_id, 'query-receipts.json'), 'utf8'),
    ) as { receipts: Array<Record<string, unknown>> }
    expect(persisted.receipts[0]).toMatchObject({
      state: 'failed',
      failure: { reason_code: 'fork_create_failed' },
      manager_notification: { status: 'pending' },
    })
  })

  it('adapter 返回错误 query_id 时拒绝落账并尽力停止已建立分支', async () => {
    const { harness, fake } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    vi.spyOn(fake, 'fork').mockResolvedValueOnce({
      worker_id: worker.worker_id,
      seq: 2,
      impl: 'builtin',
      session_ref: 'fork-ref-mismatch',
      query_id: 'wrong-query-id',
    })

    await expect(harness.queryWorker(worker.worker_id, '侧问一下')).rejects.toMatchObject({
      reason_code: 'fork_create_failed',
      reason: 'adapter returned a fork handle with a mismatched query_id',
      certainty: 'unknown',
    })
    expect(fake.killCalls).toEqual([
      expect.objectContaining({ seq: 2, query_id: 'wrong-query-id' }),
    ])
    const [persisted] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(persisted.incarnations).toHaveLength(1)
  })

  it('operation 审计写失败不推翻已经提交的 query started 结果', async () => {
    const { harness, workersDir } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    const eventLog = new WorkerEventLog(join(workersDir, worker.worker_id))
    ;(harness as unknown as { eventLogs: Map<string, WorkerEventLog> }).eventLogs.set(worker.worker_id, eventLog)
    vi.spyOn(eventLog, 'append').mockRejectedValueOnce(new Error('audit disk unavailable'))

    await expect(harness.queryWorker(worker.worker_id, '侧问一下')).resolves.toMatchObject({
      status: 'started',
      query_id: expect.any(String),
      fork_seq: 2,
    })
    const [persisted] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(persisted.incarnations).toHaveLength(2)
    expect(persisted.incarnations[1]).toMatchObject({ state: 'running', forked_from: persisted.incarnations[0].incarnation_id })
  })

  it('fork 已建立但 ledger 提交失败时尽力 kill，并以 unknown 返回 fork_record_failed', async () => {
    const { harness, fake, ledger } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    vi.spyOn(ledger, 'upsertWorker').mockRejectedValueOnce(new Error('ledger unavailable'))

    await expect(harness.queryWorker(worker.worker_id, '侧问一下', {
      managerKey: `test::friend-1` as ManagerKey,
    })).rejects.toMatchObject({
      reason_code: 'fork_record_failed',
      reason: 'ledger unavailable',
      certainty: 'unknown',
    })

    expect(fake.killCalls).toEqual([
      expect.objectContaining({ worker_id: worker.worker_id, seq: 2 }),
    ])
    const [persisted] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(persisted.incarnations).toHaveLength(1)
    expect(persisted.task.status).toBe('running')
  })

  it('ledger 已提交但 running receipt 写失败时，kill 并收口半提交 fork 化身', async () => {
    const { harness, fake } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    const queryStore = (harness as unknown as { queryReceiptStore: QueryReceiptStore }).queryReceiptStore
    vi.spyOn(queryStore, 'markRunning').mockRejectedValueOnce(new Error('query receipt unavailable'))

    await expect(harness.queryWorker(worker.worker_id, '侧问一下')).rejects.toMatchObject({
      reason_code: 'fork_record_failed',
      reason: 'query receipt unavailable',
      certainty: 'unknown',
    })

    expect(fake.killCalls).toEqual([
      expect.objectContaining({ worker_id: worker.worker_id, seq: 2 }),
    ])
    const [persisted] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(persisted.task.status).toBe('running')
    expect(persisted.incarnations[1]).toMatchObject({
      seq: 2,
      query_id: expect.any(String),
      state: 'exited',
      ended_reason: 'killed',
    })
  })

  it('capabilities().fork 为 true → 返回 started 并以同一 query_id 落 handle/ledger/receipt', async () => {
    const { harness, fake, workersDir } = await makeHarness({ caps: { fork: true } })
    const project = join(dataDir, 'query-project'); await fs.mkdir(project)
    const worker = await harness.spawnWorker(spawnParams({ workspace: project }))
    const latestRules = '# Fork 启动前的最新规则\n'
    const workspace = worker.incarnations[0].workspace
    await fs.writeFile(join(workspace, 'AGENTS.md'), latestRules)
    events.length = 0

    const result = await harness.queryWorker(worker.worker_id, '侧问一下')

    expect(result).toMatchObject({ status: 'started', fork_seq: 2, query_id: expect.any(String) })
    expect(fake.forkCalls).toHaveLength(1)
    expect(fake.forkCalls[0].forkInput).toMatch(/^侧问一下\n\n<workspace-git-observation>/)
    expect(fake.forkCalls[0].opts.workspace_instructions?.text).toBe(latestRules)

    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w.incarnations).toHaveLength(2)
    expect(w.incarnations[1]).toMatchObject({
      seq: 2,
      impl: 'builtin',
      state: 'running',
      query_id: result.query_id,
    })
    expect(w.task.status).toBe('running') // fork 不影响主线状态
    expect(fake.forkCalls[0].opts.workspace).toEqual(fake.spawnCalls[0].workspace)
    expect(w.workspace_id).toBe(worker.workspace_id)
    const catalog = JSON.parse(await fs.readFile(join(dataDir, 'profile/workspace-control/catalog.json'), 'utf8'))
    expect(catalog.workspaces.find((item: { workspace_id: string }) => item.workspace_id === worker.workspace_id).last_used_at).toBe(w.updated_at)
    expect(w.manager_key).toBe(worker.manager_key)
    expect(w.origin).toEqual(worker.origin); expect(w.report_to).toEqual(worker.report_to)

    // forked_from 标记它不在主线化身链上(protocol-agent-v3 §3);session_ref 取
    // adapter.fork 返回的 handle 自己的引用,不是从主线(seq=1)照抄的(§6.1)。
    expect(w.incarnations[1].forked_from).toBe(w.incarnations[0].incarnation_id)
    expect(w.incarnations[1].session_ref).not.toBe(w.incarnations[0].session_ref)
    expect(w.incarnations[0].workspace_instructions.source).toBe('absent')
    expect(w.incarnations[1].workspace_instructions.source).toBe('agents_md')
    expect(await fs.readFile(
      join(workersDir, worker.worker_id, 'workspace-instructions', `${w.incarnations[1].incarnation_id}.md`),
      'utf-8',
    )).toBe(latestRules)
    expect(await fs.readlink(join(workspace, 'CLAUDE.md'))).toBe('AGENTS.md')

    const onDisk = await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll()
    expect(onDisk.filter((e) => e.detail?.query_id === result.query_id)).toHaveLength(1)
  })

  it('回答终态通知可在终态回调后立即投递，deferred/route throw 时保持 pending，consumed 后停止重报', async () => {
    const notifications: HarnessEvent[] = []
    let attempt = 0
    const { harness, fake, workersDir } = await makeHarness(
      { caps: { fork: true } },
      {
        onOperationNotification: async (_managerKey, event) => {
          notifications.push(event)
          attempt++
          if (attempt === 1) return { consumed: false }
          if (attempt === 2) throw new Error('manager route unavailable')
          return { consumed: true }
        },
      },
    )
    const worker = await harness.spawnWorker(spawnParams())
    const result = await harness.queryWorker(worker.worker_id, '可靠通知侧问', {
      managerKey: `test::friend-1` as ManagerKey,
    })
    fake.emitStateChange({
      worker_id: worker.worker_id,
      seq: result.fork_seq,
      impl: 'builtin',
      session_ref: `fork-ref-${worker.worker_id}#${result.fork_seq}`,
      query_id: result.query_id,
    }, 'exited', '侧问答案', 'completed')

    const queryStore = (harness as unknown as { queryReceiptStore: QueryReceiptStore }).queryReceiptStore
    await waitUntil(async () => (await queryStore.get(worker.worker_id, result.query_id))?.state === 'completed')

    await harness.sweepLiveness()
    expect((await queryStore.get(worker.worker_id, result.query_id))?.manager_notification.status).toBe('pending')
    await harness.sweepLiveness()
    expect((await queryStore.get(worker.worker_id, result.query_id))?.manager_notification.status).toBe('consumed')
    await harness.sweepLiveness()

    expect(notifications).toHaveLength(3)
    for (const event of notifications) {
      expect(event).toMatchObject({
        kind: 'query_completed',
        worker_id: worker.worker_id,
        seq: result.fork_seq,
        detail: {
          query_id: result.query_id,
          fork_seq: result.fork_seq,
        },
      })
    }
    const persisted = JSON.parse(
      await fs.readFile(join(workersDir, worker.worker_id, 'query-receipts.json'), 'utf8'),
    ) as { receipts: Array<Record<string, unknown>> }
    expect(persisted.receipts[0]).toMatchObject({ state: 'completed' })
  })

  it('重启对账不重跑 running query，结算 unknown 并尽力终止原 fork', async () => {
    const { harness, fake } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    const result = await harness.queryWorker(worker.worker_id, '重启中的侧问', {
      managerKey: `test::friend-1` as ManagerKey,
    })
    expect(fake.forkCalls).toHaveLength(1)

    await harness.reconcileQueryReceiptsOnStartup()

    expect(fake.forkCalls).toHaveLength(1)
    expect(fake.killCalls).toEqual([
      expect.objectContaining({
        worker_id: worker.worker_id,
        seq: result.fork_seq,
        query_id: result.query_id,
      }),
    ])
    const queryStore = (harness as unknown as { queryReceiptStore: QueryReceiptStore }).queryReceiptStore
    expect(await queryStore.get(worker.worker_id, result.query_id)).toMatchObject({
      state: 'failed',
      failure: {
        reason_code: 'query_execution_lost_after_restart',
        phase: 'execution',
        certainty: 'unknown',
      },
      manager_notification: { status: 'pending' },
    })
  })

  it('重启对账遇到 ledger 已明确完成但 receipt 仍 starting 时，据实结算 completed 且不建第二个 fork', async () => {
    const { harness, fake, ledger } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    const queryStore = (harness as unknown as { queryReceiptStore: QueryReceiptStore }).queryReceiptStore
    const queryId = 'query-crash-window-completed'
    const createdAt = now()
    await queryStore.create({
      query_id: queryId,
      worker_id: worker.worker_id,
      manager_key: `test::friend-1` as ManagerKey,
      question_preview: '已完成但 receipt 尚未提交',
      created_at: createdAt,
      updated_at: createdAt,
      establishment_deadline_at: new Date(Date.parse(createdAt) + 30_000).toISOString(),
      state: 'starting',
      manager_notification: { status: 'not_required' },
    })
    await ledger.upsertWorker(`test::friend-1` as ManagerKey, worker.worker_id, (prev) => prev && ({
      ...prev,
      incarnations: [
        ...prev.incarnations,
        {
          seq: 2,
          impl: 'builtin',
          state: 'exited',
          workspace: prev.incarnations[0].workspace,
          session_ref: 'fork-ref-completed',
          started_at: createdAt,
          ended_at: now(),
          ended_reason: 'completed',
          forked_from: 1,
          query_id: queryId,
        },
      ],
      updated_at: now(),
    }))

    await harness.reconcileQueryReceiptsOnStartup()

    expect(fake.forkCalls).toHaveLength(0)
    expect(fake.killCalls).toHaveLength(0)
    expect(await queryStore.get(worker.worker_id, queryId)).toMatchObject({
      state: 'completed',
      fork_seq: 2,
      manager_notification: { status: 'pending' },
    })
  })

  // ---- P4 Task 4 第四轮:fork 落地即已终态的回调竞态(复审 PoC)----
  //
  // ClaudeCodeAdapter.fork()(adapter.ts:452-460)在 `return handle` 之前就
  // `await this.transitionExited(...)`，后者同步调用 `onStateChange` → harness.handleStateChange
  // → processStateChange → `await withLock(...)`。AsyncMutex.run 的入队在第一次 await 之前就
  // 同步完成(async-mutex.ts)，所以这次入队必然发生在 fork() 返回、queryWorker 才去拿"落账段"
  // 那把锁(lock2)之前——processStateChange 100% 先于 lock2 执行。此时台账里还没有这条 fork
  // 化身，`findIncarnation` 返回 undefined，命中 harness.ts `if (!target) return` 被永久丢弃：
  // ①fork 化身在台账里被硬编码成 'running'，永远等不到第二次回调来修正；②manager 收不到
  // "侧问答案就绪"的唤醒事件，query_worker 这个工具形同虚设(protocol-agent-v3 §4.1)。
  //
  // 用 forkSyncExitBeforeReturn 严格复刻这个调用顺序，断言修复后：①fork 化身落账即是
  // 'exited' 终态，不是卡死的 'running'；②有一条"侧问已结束"的事件被补发；③主线台账不受
  // 污染。
  it('fork 化身在 adapter.fork() 返回前就已经同步转 exited(cc 真机顺序)→ 落账即终态,且补发结束事件', async () => {
    const { harness, fake, workersDir } = await makeHarness({ caps: { fork: true }, forkSyncExitBeforeReturn: true })
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const result = await harness.queryWorker(worker.worker_id, '侧问一下')
    expect(result.fork_seq).toBe(2)

    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    const forkEntry = w.incarnations.find((i) => i.seq === 2)!
    // 断言①:fork 化身不是硬编码的 'running'，而是 adapter 的真实状态(exited)。
    expect(forkEntry.state).toBe('exited')
    expect(forkEntry.ended_reason).toBeDefined()
    expect(forkEntry.ended_at).toBeDefined()

    // 断言②:processStateChange 因 `!target` 丢弃的那次回调，其"侧问已结束"的语义必须被
    // lock2 补发出来——不能因为落账段没有专门的唤醒事件就让 manager 永远收不到通知。读盘
    // 而不只读内存 onEvent 数组，与本文件其它"失败留痕"用例同一纪律。
    const log = new WorkerEventLog(join(workersDir, worker.worker_id))
    const onDisk = await log.readAll()
    const forkSeqEvents = onDisk.filter((e) => e.seq === 2)
    expect(forkSeqEvents.filter((e) => e.kind === 'query_completed')).toHaveLength(1)

    // 断言③:主线(seq=1)台账完全不受这条竞态影响。
    const mainEntry = w.incarnations.find((i) => i.seq === 1)!
    expect(mainEntry.state).toBe('running')
    expect(w.task.status).toBe('running')
    expect(fake.forkCalls).toHaveLength(1)
  })
})

// ---- P4 Task 4:adapter.fork 挪出 per-worker 锁(review 实证 A)----
//
// 修复前:queryWorker 在 `await adapter.fork()` 期间一直持有该 worker 的 per-worker
// AsyncMutex(fork 落在锁内)。cc 的 fork() 是 `await execFileAsync` 整个无头 `claude -p`
// 子进程跑完(几十秒到数分钟),期间对同一 worker_id 的 kill_worker/send_to_worker/再次
// query_worker 全部在这把锁上排队——人类说"停下"要卡几分钟才生效,违反
// protocol-agent-v3 §4.1"manager 的 loop 内不存在阻塞等待原语"的精神。下面两个用例用一个
// fork 永不 resolve 的 FakeAdapter 复现并验证修复:发起 query_worker 后立即对同一 worker
// 调 kill_worker / send_to_worker,断言它们毫秒级完成(修复前会挂住,直到手动 releaseFork
// 或测试超时)。
describe('WorkerHarness.queryWorker — adapter.fork 挪出锁(P4 Task 4 review 实证 A)', () => {
  /** 用一个"进入后先报告、再等外部 gate 放行"的 fork 替身包住 fake.fork,保证断言发生在
   * adapter.fork 真正开始执行(即第一段判定锁已经释放)之后,不靠 setTimeout 猜时序。 */
  function gateFork(fake: FakeAdapter): { forkEnteredPromise: Promise<void>; release: () => void } {
    let resolveEntered!: () => void
    const forkEnteredPromise = new Promise<void>((resolve) => {
      resolveEntered = resolve
    })
    let release!: () => void
    const forkGate = new Promise<void>((resolve) => {
      release = resolve
    })
    const originalFork = fake.fork.bind(fake)
    fake.fork = async (prev, forkInput, opts) => {
      resolveEntered()
      await forkGate
      return originalFork(prev, forkInput, opts)
    }
    return { forkEnteredPromise, release }
  }

  it('adapter.fork 卡住未落地期间,同一 worker 上的 send_to_worker 毫秒级完成,不排队等待 fork', async () => {
    const { harness, fake, workersDir } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    const { forkEnteredPromise, release } = gateFork(fake)

    const queryPromise = harness.queryWorker(worker.worker_id, '侧问一下')
    await forkEnteredPromise // 确认已经进了 adapter.fork——第一段判定锁必然已经释放

    const start = Date.now()
    await harness.sendToWorker(worker.worker_id, '继续干活')
    const elapsed = Date.now() - start

    expect(elapsed).toBeLessThan(200)
    expect(fake.sendInputCalls).toHaveLength(1)
    expect(fake.sendInputCalls[0].h.seq).toBe(1) // 打在主线,不受进行中的 fork 影响

    release()
    await queryPromise
  })

  it('adapter.fork 卡住未落地期间,同一 worker 上的 kill_worker 毫秒级完成,不排队等待 fork', async () => {
    const { harness, fake } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    const { forkEnteredPromise, release } = gateFork(fake)

    const queryPromise = harness.queryWorker(worker.worker_id, '侧问一下')
    await forkEnteredPromise

    const start = Date.now()
    await harness.killWorker(worker.worker_id, '人类紧急叫停')
    const elapsed = Date.now() - start

    expect(elapsed).toBeLessThan(200)
    expect(fake.killCalls).toHaveLength(1)
    expect(fake.killCalls[0].seq).toBe(1)

    release()
    await queryPromise.catch(() => {}) // 见下一个 describe:worker 已终态后 fork 落地的语义
  })

  it('锁释放期间 worker 被 kill(task 已 cancelled)→ fork 落地后仍记录该 fork 化身(它确实跑过、有输出),但不改主线已终态的记录', async () => {
    const { harness, fake, workersDir } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    const { forkEnteredPromise, release } = gateFork(fake)

    const queryPromise = harness.queryWorker(worker.worker_id, '侧问一下')
    await forkEnteredPromise

    await harness.killWorker(worker.worker_id, '在侧问落地前叫停')
    events.length = 0
    release()

    // 选定语义:worker 已终态时仍记录 fork 化身,queryWorker 本身正常 resolve(fork 是一次
    // 真实执行完的动作,不因主线在它进行期间被 kill 而凭空丢弃——见 harness.ts queryWorker
    // 方法注释"锁释放期间世界会变"一节)。
    const result = await queryPromise
    expect(result.fork_seq).toBe(2)

    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    // 主线(seq=1)保持 killWorker 落定的记录,完全不被这次迟到的 fork 落账污染。
    expect(w.task.status).toBe('closed')
    const mainEntry = w.incarnations.find((i) => i.seq === 1)!
    expect(mainEntry.state).toBe('exited')
    expect(mainEntry.ended_reason).toBe('killed')

    // fork 化身仍然被追加进化身链,forked_from 指向发起侧问那一刻的源 seq(1),不受主线
    // 后续变化影响。
    const forkEntry = w.incarnations.find((i) => i.seq === 2)!
    expect(forkEntry.forked_from).toBe(mainEntry.incarnation_id)
    expect(forkEntry.state).toBe('running')

    const stateEvents = (await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll())
      .filter((e) => e.kind === 'state_changed' && e.detail?.query_id === result.query_id)
    expect(stateEvents).toHaveLength(1)
    expect(stateEvents[0].seq).toBe(2)
    expect(stateEvents[0].detail).toMatchObject({ kind: 'fork', from_seq: 1, query_id: result.query_id })
  })
})

describe('WorkerHarness 锁纪律', () => {
  it('spawnWorker 持锁期间(adapter.spawn 卡住未返回),并发 sendToWorker 的"读台账+入信箱"临界区必须排队等待,不能在半注册态下抢跑', async () => {
    let releaseSpawn!: () => void
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve
    })
    const { harness, fake } = await makeHarness()
    // 用 deferred 卡住 adapter.spawn,模拟"provision/spawn 慢调用占着锁"这个真实场景,
    // 不靠 setTimeout 猜时序——spawnGate 不 release,fake.spawn 就永远卡在这一行。
    const originalSpawn = fake.spawn.bind(fake)
    fake.spawn = async (spec: SpawnSpec) => {
      await spawnGate
      return originalSpawn(spec)
    }

    const spawnPromise = harness.spawnWorker(spawnParams())

    // 初始台账写入(status='queued')发生在 provision/spawn 之前、拿锁之后,所以能很快
    // 从台账里读到 worker_id——用有界轮询发现它(不是猜测完成时机,只是等这一次已知会
    // 发生的早期写入落盘)。
    let workerId: string | undefined
    await waitUntil(async () => {
      const list = await harness.listWorkers(`test::friend-1` as ManagerKey)
      if (list.length > 0) {
        workerId = list[0].worker_id
        return true
      }
      return false
    })

    let sendResolved = false
    const sendPromise = harness.sendToWorker(workerId!, '并发消息').then(() => {
      sendResolved = true
    })

    // spawnWorker 仍持有该 worker_id 的锁(卡在 adapter.spawn 里),sendToWorker 的
    // "读台账 → 判断 cancelled → 入信箱"临界区必须排在后面,不能抢先执行。
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(sendResolved).toBe(false)
    expect(fake.sendInputCalls).toHaveLength(0)

    releaseSpawn()
    await spawnPromise
    await sendPromise

    expect(sendResolved).toBe(true)
    expect(fake.sendInputCalls).toHaveLength(1)
    expect(fake.sendInputCalls[0].text).toBe('并发消息')
  })
})

describe('WorkerHarness — fork 不劫持主线(protocol-agent-v3 §5.3 回归)', () => {
  it('queryWorker fork 之后,sendToWorker/getWorkerTerminal/killWorker 仍作用于主线化身(seq=1),不被 fork(seq=2)顶替', async () => {
    const { harness, fake, workersDir } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    const { fork_seq: forkSeq, query_id: queryId } = await harness.queryWorker(worker.worker_id, '侧问一下')
    expect(forkSeq).toBe(2)

    // 修复前:lastIncarnation() 取数组最后一个,fork 之后就是 seq=2 的侧问分支——
    // sendToWorker/killWorker/getWorkerTerminal 全部会错误地 target 到它,主线失联。
    await harness.sendToWorker(worker.worker_id, '继续干活')
    expect(fake.sendInputCalls).toHaveLength(1)
    expect(fake.sendInputCalls[0].h.seq).toBe(1)

    await harness.getWorkerTerminal(worker.worker_id)
    expect(fake.readTerminalCalls).toHaveLength(1)
    expect(fake.readTerminalCalls[0].seq).toBe(1)

    await harness.killWorker(worker.worker_id, '测试终止')
    expect(fake.killCalls).toHaveLength(2)
    expect(fake.killCalls.map((call) => call.seq).sort()).toEqual([1, 2])

    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w.task.status).toBe('closed') // 主线被正确终结,不是台账显示 fork 被 kill 而主线孤儿
    const mainEntry = w.incarnations.find((i) => i.seq === 1)!
    expect(mainEntry.state).toBe('exited')
    expect(mainEntry.ended_reason).toBe('killed')
    // stop 也会停掉登记的 fork，避免留下与已取消主任务脱节的执行分支。
    const forkEntry = w.incarnations.find((i) => i.seq === 2)!
    expect(forkEntry.state).toBe('exited')
  })

  it('processStateChange:fork 化身(seq=2)自己的状态变化只更新它自己的化身条目,不推进主线 task.status', async () => {
    const { harness, fake, workersDir } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    await harness.queryWorker(worker.worker_id, '侧问一下')
    events.length = 0

    // fork 化身自然结束(如 builtin 的 runForkBurst 跑完侧问),不是 harness.killWorker 触发。
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 2, impl: 'builtin', session_ref: 'fork-ref' }, 'exited')

    await waitUntil(async () => {
      const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
      return w.incarnations.find((i) => i.seq === 2)?.state === 'exited'
    })

    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    // 主线(seq=1)完全不受 fork 结束的影响——修复前 lastIncarnation() 会把这次回调当成
    // "当前化身"的回调,错误地把 task.status 推进到 completed。
    expect(w.task.status).toBe('running')
    const mainEntry = w.incarnations.find((i) => i.seq === 1)!
    expect(mainEntry.state).toBe('running')

    const forkEntry = w.incarnations.find((i) => i.seq === 2)!
    expect(forkEntry.state).toBe('exited')
    expect(forkEntry.ended_reason).toBe('completed')

    await waitUntil(async () => (await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll())
      .some((event) => event.kind === 'query_completed' && event.seq === 2))
    const terminalEvents = (await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll())
      .filter((event) => event.kind === 'query_completed' && event.seq === 2)
    expect(terminalEvents).toHaveLength(1)
  })
})

describe('WorkerHarness.getWorkerTerminal', () => {
  it('正常路径:透传 adapter.readTerminal 的结果', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())

    const result = await harness.getWorkerTerminal(worker.worker_id)

    expect(result).toEqual({ kind: 'unavailable', unavailable_reason: 'headless_without_text' })
    expect(fake.readTerminalCalls).toHaveLength(1)
    expect(fake.readTerminalCalls[0]).toEqual({ worker_id: worker.worker_id, incarnation_id: worker.incarnations[0].incarnation_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` })
  })

  it('不存在的 worker_id → WorkerNotFoundError', async () => {
    const { harness } = await makeHarness()
    await expect(harness.getWorkerTerminal('w-does-not-exist')).rejects.toThrow(WorkerNotFoundError)
  })

  it('化身实现没有注册对应 adapter → 抛错,不静默返回空结果', async () => {
    const { harness, fake, adaptersMap } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    adaptersMap.delete(fake.implId)

    await expect(harness.getWorkerTerminal(worker.worker_id)).rejects.toThrow(/no adapter registered/)
  })

  // ---- P4 Task 4:opts.seq 读指定化身(query_worker fork 分支的答案) ----

  it('给 opts.seq → 读取该 seq 对应化身(如 fork 分支)的输出,不是主线', async () => {
    const { harness, fake } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    const { fork_seq: forkSeq, fork_incarnation_id: forkIncarnationId, query_id: queryId } = await harness.queryWorker(worker.worker_id, '侧问一下')

    const result = await harness.getWorkerTerminal(worker.worker_id, { seq: forkSeq })

    expect(result).toEqual({ kind: 'unavailable', unavailable_reason: 'headless_without_text' })
    expect(fake.readTerminalCalls).toHaveLength(1)
    expect(fake.readTerminalCalls[0]).toEqual({
      worker_id: worker.worker_id,
      incarnation_id: forkIncarnationId,
      seq: forkSeq,
      impl: 'builtin',
      session_ref: `fork-ref-${worker.worker_id}#${forkSeq}`,
      query_id: queryId,
    })
  })

  it('省略 opts(或不传 seq)→ 逐字沿用既有行为,读主线化身,fork 之后也不被顶替', async () => {
    const { harness, fake } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    await harness.queryWorker(worker.worker_id, '侧问一下')

    await harness.getWorkerTerminal(worker.worker_id)

    expect(fake.readTerminalCalls).toHaveLength(1)
    expect(fake.readTerminalCalls[0].seq).toBe(1)
  })

  it('opts.seq 在台账中不存在 → 抛出明确错误,不静默返回空 chunk', async () => {
    const { harness } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())

    await expect(harness.getWorkerTerminal(worker.worker_id, { seq: 99 })).rejects.toThrow(/seq/)
  })
})

describe('WorkerHarness.handleStateChange — 同状态重复回调', () => {
  it('重复收到同一状态的回调不抛错、不丢事件、台账状态保持不变', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    // worker 已是 running;再收一次 'running' 回调——taskStatusFromIncarnation 算出的
    // nextStatus 与当前 task.status 相同,VALID_TRANSITIONS 里 running 没有到 running 的
    // 自环边,applyStatusTransition 会抛 InvalidTaskTransitionError。修复前这个错误在
    // handleStateChange 的 fire-and-forget catch 里被静默吞掉,appendEvent 也不会跑,
    // 这次回调的事件凭空丢失。
    fake.emitStateChange({ worker_id: worker.worker_id, seq: 1, impl: 'builtin', session_ref: `ref-${worker.worker_id}#1` }, 'running')

    // 用一次已知会走同一把 per-worker 锁的调用作确定性屏障(手法与本文件"已终态 worker
    // 的迟到状态回调被忽略"用例一致):等它 resolve,前面排队的状态回调必定已经跑完。
    await harness.sendToWorker(worker.worker_id, '还在干活')

    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w.task.status).toBe('running') // 没有被非法转换破坏,也没有抛出未捕获错误

    const stateEvents = events.filter((e) => e.kind === 'state_changed')
    expect(stateEvents).toHaveLength(1) // 事件仍然被记录,没有跟着错误一起被吞掉
    expect(stateEvents[0].detail).toEqual({ to: 'running', execution: expect.objectContaining({ state: 'running', reasons: ['mainline_running'] }) })
  })
})

/**
 * P5 修复:`HarnessEvent.task_status` —— 事件自带"这次迁移落账后的 task 状态"。
 *
 * 分类不变量(见 harness.ts `appendEvent` 注释):**只有真正发生 task 状态迁移的事件点**带这
 * 个字段,化身级/纯记录事件一律不带。下面按分类逐点钉住;剩余的迁移点(resumed / handoff 的
 * spawned / markCrashed 的 exited / reconcile 的 state_changed)在 harness-continuation /
 * harness-recovery 两个文件里由各自的夹具覆盖。
 */
describe('HarnessEvent.task_status —— 事件自带落账后的 task 状态', () => {
  it('迁移点:spawn 成功 → spawned 带 running(与台账落账值一致)', async () => {
    const { harness } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())

    const spawned = events.filter((e) => e.kind === 'lifecycle_changed')
    expect(spawned).toHaveLength(1)
    expect(spawned[0].detail).toMatchObject({ change: 'spawned' })
    expect(spawned[0].task_status).toBe('running')
    expect(spawned[0].task_status).toBe(worker.task.status)
  })

  it('迁移点:spawn 失败 → exited 带 failed(端点正确;中间的 running 无事件,仍折叠)', async () => {
    const { harness } = await makeHarness({ spawnShouldFail: new Error('spawn 炸了') })
    await expect(harness.spawnWorker(spawnParams())).rejects.toThrow('spawn 炸了')

    const exited = events.filter((e) => e.kind === 'exited')
    expect(exited).toHaveLength(1)
    expect(exited[0].task_status).toBe('halted')
  })

  it('迁移点:主线状态回调 → turn_completed 带落账后的 task 状态(turn 边界唯一唤醒)', async () => {
    const { harness, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    const handle = { worker_id: worker.worker_id, seq: 1, impl: 'builtin' as WorkerImplId, session_ref: `ref-${worker.worker_id}#1` }
    events.length = 0

    fake.emitStateChange(handle, 'idle')
    const idleTurns = await readTurnCompleted(harness, worker.worker_id)
    expect(idleTurns[0].task_status).toBe('halted')

    fake.emitStateChange(handle, 'exited')
    await waitUntil(async () =>
      (await harness.readWorkerEvents(worker.worker_id)).filter((e) => e.kind === 'turn_completed').length >= 2)
    const allTurns = (await harness.readWorkerEvents(worker.worker_id)).filter((e) => e.kind === 'turn_completed')
    expect(allTurns[1].task_status).toBe('halted')
  })

  it('迁移点:verified stop → operation_settled 带 closed(stop_verified 已降审计)', async () => {
    const opEvents: HarnessEvent[] = []
    const { harness } = await makeHarness({}, {
      onOperationNotification: async (_managerKey, e) => { opEvents.push(e); return { consumed: true } },
    })
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    await harness.killWorker(worker.worker_id, '用户要求终止')

    await waitUntil(() => opEvents.filter((e) => e.kind === 'operation_settled').length === 1)
    const settled = opEvents.filter((e) => e.kind === 'operation_settled')
    expect(settled[0].task_status).toBe('closed')
  })

  it('非迁移点:input_sent 不带 task_status(投递不动 task 状态)', async () => {
    const { harness } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    await harness.sendToWorker(worker.worker_id, '继续干活')

    const inputSent = events.filter((e) => e.kind === 'input_sent')
    expect(inputSent).toHaveLength(1)
    expect(inputSent[0].task_status).toBeUndefined()
  })

  it('非迁移点:stop 后 drain 出的 dead_letter 不带 task_status(迁移由 operation_settled 承载)', async () => {
    const opEvents: HarnessEvent[] = []
    const { harness, fake } = await makeHarness({}, {
      onOperationNotification: async (_managerKey, e) => { opEvents.push(e); return { consumed: true } },
    })
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0
    // Hold delivery until the actual public calls have admitted both inputs.
    const inbox = (harness as any).getInbox(worker.worker_id)
    inbox.hold('fixture-stop-drain')
    await Promise.all([
      harness.sendToWorker(worker.worker_id, '第一条'),
      harness.sendToWorker(worker.worker_id, '第二条'),
    ])
    expect(inbox.pending).toBe(2)
    expect(fake.sendInputCalls).toHaveLength(0)
    await harness.killWorker(worker.worker_id)

    // 死信已降审计：读 events.jsonl 而非唤醒面
    const deadLetters = (await harness.readWorkerEvents(worker.worker_id))
      .filter((e) => e.kind === 'state_changed' && e.detail?.kind === 'dead_letter')
    expect(deadLetters).toHaveLength(2)
    for (const e of deadLetters) expect(e.task_status).toBeUndefined()
    // 同一次 verified stop 的迁移载体是 operation_settled（唯一唤醒，自带 closed）
    await waitUntil(() => opEvents.some((e) => e.kind === 'operation_settled'))
    expect(opEvents.find((e) => e.kind === 'operation_settled')?.task_status).toBe('closed')
  })

  it('非迁移点:query_failed 不带 task_status', async () => {
    const { harness, workersDir } = await makeHarness({ caps: { fork: false } })
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    await expect(harness.queryWorker(worker.worker_id, '侧问')).rejects.toThrow(QueryEstablishmentError)

    const queryFailed = (await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll())
      .filter((e) => e.kind === 'query_failed')
    expect(queryFailed).toHaveLength(1)
    expect(queryFailed[0].task_status).toBeUndefined()
  })

  it('非迁移点:fork 化身的落账事件不带 task_status(§5.3 fork 不影响主线)', async () => {
    const { harness, workersDir } = await makeHarness({ caps: { fork: true } })
    const worker = await harness.spawnWorker(spawnParams())
    events.length = 0

    await harness.queryWorker(worker.worker_id, '侧问')

    const forkEvents = (await new WorkerEventLog(join(workersDir, worker.worker_id)).readAll())
      .filter((e) => e.seq === 2)
    expect(forkEvents.length).toBeGreaterThan(0)
    for (const e of forkEvents) expect(e.task_status).toBeUndefined()
    // 台账确实没动主线 task.status——事件不带这个字段与台账事实一致
    const [w] = await harness.listWorkers(`test::friend-1` as ManagerKey)
    expect(w.task.status).toBe('running')
  })
})

async function waitUntil(cond: () => Promise<boolean>, timeoutMs = 2000, intervalMs = 10): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await cond()) return
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error('waitUntil timed out')
}

describe('historical ledger startup and candidate budgets', () => {
  it.each([100, 500, 1000])('keeps all live workers after %i closed records without rechecking history', async (count) => {
    const { harness } = await makeHarness({ implId: 'codex' })
    const template = await harness.spawnWorker(spawnParams({ impl: 'codex' }))
    const history = Array.from({ length: count }, (_, i) => ({ ...template, worker_id: `closed-${i}`,
      task: { ...template.task, status: 'closed' as const },
      incarnations: template.incarnations.map(inc => ({ ...inc, state: 'exited' as const })),
    }))
    const live = Array.from({ length: 40 }, (_, i) => ({ ...template, worker_id: `live-${i}` }))
    const { managerKeyToFilename } = await import('../../../src/workers/harness/ledger-store')
    await fs.writeFile(join(dataDir, 'ledgers', managerKeyToFilename(template.manager_key)),
      JSON.stringify({ manager_key: template.manager_key, workers: [...history, ...live] }))
    const restarted = await makeHarness({ implId: 'codex' })
    const state = vi.spyOn(restarted.fake, 'state').mockResolvedValue('running')
    const report = await restarted.harness.reconcileOnStartup()
    expect(report.revived.sort()).toEqual(live.map(w => w.worker_id).sort())
    expect(report.unchanged).toHaveLength(count)
    expect(report.failed).toEqual([])
    expect(state).toHaveBeenCalledTimes(40)
    expect(restarted.fake.spawnCalls).toHaveLength(0)
    expect(restarted.fake.killCalls).toHaveLength(0)
    const find = vi.spyOn(restarted.ledger, 'findWorker')
    const validate = vi.spyOn(restarted.ledger as any, 'assertLedger')
    const yieldTurn = vi.spyOn(globalThis, 'setImmediate')
    try {
      await restarted.harness.reconcileContinuationCandidates(template.manager_key, {
        manager_key: template.manager_key, objectives: [], archive: [],
      })
      expect(yieldTurn).toHaveBeenCalledTimes(1)
    } finally { yieldTurn.mockRestore() }
    expect(find.mock.calls.map(([id]) => id).filter(id => id.startsWith('closed-'))).toEqual([])
    expect(new Set(find.mock.calls.map(([id]) => id).filter(id => id.startsWith('live-'))).size).toBe(40)
    expect(validate.mock.calls.length).toBeLessThanOrEqual(1)
    expect(restarted.fake.killCalls).toHaveLength(0)
  })
  it('rechecks current state after waiting for the Worker lock', async () => {
    const { harness, ledger, fake } = await makeHarness()
    const worker = await harness.spawnWorker(spawnParams())
    await ledger.upsertWorker(worker.manager_key, worker.worker_id, previous => ({ ...previous!,
      task: { ...previous!.task, status: 'halted', halt: { halted_at: now(), halt_reason: 'turn_end' } },
    }))
    const locked = deferred()
    const release = deferred()
    const owner = (harness as any).withLock(worker.worker_id, async () => {
      locked.resolve(); await release.promise
      await ledger.upsertWorker(worker.manager_key, worker.worker_id, previous => ({ ...previous!,
        task: { ...previous!.task, status: 'running' },
      }))
    })
    await locked.promise
    const listed = deferred()
    const list = ledger.listWorkers.bind(ledger)
    vi.spyOn(ledger, 'listWorkers').mockImplementationOnce(async key => {
      const workers = await list(key); listed.resolve(); return workers
    })
    const observe = vi.spyOn(harness as any, 'workerExecutionFact')
    const sweep = harness.reconcileContinuationCandidates(worker.manager_key, {
      manager_key: worker.manager_key, objectives: [], archive: [],
    })
    try { await listed.promise } finally { release.resolve() }
    await owner; await sweep
    expect(observe.mock.calls[0][0].task.status).toBe('running')
    expect((await ledger.findWorker(worker.worker_id))?.worker.task.status).toBe('running')
    expect(fake.killCalls).toHaveLength(0)
  })

})

it('workspace inventory does not publish empty idle before reconciliation or keep evidence after execution readiness changes', async () => {
  let ready = false
  const { harness, ledger } = await makeHarness({}, { isExecutionReady: () => ready })
  const list = vi.spyOn(ledger, 'listAllWorkers')
  expect(await harness.getWorkspaceExecutionInventory()).toEqual({ ready: false, items: {} })
  expect(list).not.toHaveBeenCalled()
  ready = true
  await harness.spawnWorker(spawnParams())
  expect((await harness.getWorkspaceExecutionInventory()).items.default).toMatchObject({ status: 'running', worker_count: 1, running_worker_count: 1 })
  const read = vi.spyOn(harness, 'getWorkerExecutionObservation')
  read.mockImplementationOnce(async () => { ready = false; return { observed_at: now(), state: 'idle', reasons: [], active_subagents: [], active_background: [], notification_pending: false, unavailable_reasons: [] } })
  expect(await harness.getWorkspaceExecutionInventory()).toEqual({ ready: false, items: {} })
  read.mockRestore()
})

it('unindexed historical workers cannot become a false zero or idle workspace inventory', async () => {
  const { harness, ledger } = await makeHarness({}, { isExecutionReady: () => true })
  const worker = await harness.spawnWorker(spawnParams())
  const legacy = structuredClone(worker); legacy.worker_id = 'historical-worker'; delete legacy.workspace_id
  vi.spyOn(ledger, 'listAllWorkers').mockResolvedValue([{ managerKey: worker.manager_key, worker: legacy }])
  const observe = vi.spyOn(harness, 'getWorkerExecutionObservation')
  expect(await harness.getWorkspaceExecutionInventory()).toEqual({ ready: false, items: {} })
  expect(observe).not.toHaveBeenCalled()
})

it('last use follows committed execution; auxiliary persistence failure never turns an accepted spawn into failure', async () => {
  const { harness } = await makeHarness()
  const first = await harness.spawnWorker(spawnParams())
  const file = join(dataDir, 'profile/workspace-control/catalog.json')
  const snapshot = JSON.parse(await fs.readFile(file, 'utf8'))
  expect(snapshot.workspaces.find((item: { workspace_id: string }) => item.workspace_id === first.workspace_id).last_used_at).toBe(first.updated_at)
  const workspaceManager = (harness as unknown as { deps: { workspaces: WorkspaceManager } }).deps.workspaces
  vi.spyOn(workspaceManager, 'markUsed').mockRejectedValueOnce(new Error('disk full'))
  const second = await harness.spawnWorker(spawnParams())
  expect(second.task.status).toBe('running')
  expect(second.incarnations[0].state).toBe('running')
  expect(JSON.parse(await fs.readFile(file, 'utf8')).workspaces[0].last_used_at).toBe(snapshot.workspaces[0].last_used_at)
})


describe('workspace relocation admission quiescence', () => {
  function deferred<T = void>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>(done => { resolve = done })
    return { promise, resolve }
  }

  it('waits for an admitted spawn ledger commit without stopping or closing it', async () => {
    const { harness, fake, ledger } = await makeHarness(), started = deferred(), ready = deferred()
    const spawn = fake.spawn.bind(fake)
    vi.spyOn(fake, 'spawn').mockImplementation(async spec => { started.resolve(); await ready.promise; return spawn(spec) })
    const pending = harness.spawnWorker(spawnParams()); await started.promise
    let drained = false
    const settled = (harness as any).quiesceExecutionAdmissions().then(() => { drained = true })
    await Promise.resolve(); expect(drained).toBe(false)
    await expect(harness.spawnWorker(spawnParams())).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    ready.resolve(); const worker = await pending; await settled
    const stored = await ledger.findWorker(worker.worker_id)
    expect(stored?.worker.task.status).toBe('running')
    expect(stored?.worker.manager_key).toBe('test::friend-1')
    expect(stored?.worker.origin).toEqual(worker.origin)
    expect(stored?.worker.report_to).toEqual(worker.report_to)
    expect(fake.killCalls).toHaveLength(0)
  })

  it('waits for an admitted query to establish and commit its fork', async () => {
    const { harness, fake, ledger } = await makeHarness({ caps: { fork: true } }), started = deferred(), ready = deferred()
    const worker = await harness.spawnWorker(spawnParams()), fork = fake.fork.bind(fake)
    vi.spyOn(fake, 'fork').mockImplementation(async (...args) => { started.resolve(); await ready.promise; return fork(...args) })
    const pending = harness.queryWorker(worker.worker_id, 'status'); await started.promise
    let drained = false
    const settled = (harness as any).quiesceExecutionAdmissions().then(() => { drained = true })
    await Promise.resolve(); expect(drained).toBe(false)
    ready.resolve(); const query = await pending; await settled
    const stored = await ledger.findWorker(worker.worker_id)
    expect(stored?.worker.incarnations.some(item => item.query_id === query.query_id)).toBe(true)
    expect(stored?.worker.task.status).not.toBe('closed')
  })

  it('retains a timed-out native fork until its late cleanup actually settles', async () => {
    const { harness, fake } = await makeHarness(), fork = deferred<IncarnationHandle>(), kill = deferred(), started = deferred()
    vi.spyOn(fake, 'kill').mockImplementation(async () => { started.resolve(); await kill.promise })
    await expect((harness as any).awaitForkEstablishment(fork.promise, fake, 1)).rejects.toThrow('deadline')
    let drained = false
    const settled = (harness as any).quiesceExecutionAdmissions().then(() => { drained = true })
    await Promise.resolve(); expect(drained).toBe(false)
    fork.resolve({ worker_id: 'late', seq: 2, impl: 'builtin', session_ref: 'late-session' })
    await started.promise; expect(drained).toBe(false)
    kill.resolve(); await settled; expect(drained).toBe(true)
  })

  it('refuses quiescence if cleanup of a late native fork fails', async () => {
    const { harness, fake } = await makeHarness(), fork = deferred<IncarnationHandle>()
    vi.spyOn(fake, 'kill').mockRejectedValue(new Error('stop unknown'))
    const logging = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect((harness as any).awaitForkEstablishment(fork.promise, fake, 1)).rejects.toThrow('deadline')
      const settled = (harness as any).quiesceExecutionAdmissions()
      fork.resolve({ worker_id: 'late', seq: 2, impl: 'builtin', session_ref: 'late-session' })
      await expect(settled).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
      await expect(harness.spawnWorker(spawnParams())).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    } finally { logging.mockRestore() }
  })
})


describe('workspace relocation input quiescence', () => {
  it.each(['sendToWorker', 'sendToActiveWorker'] as const)('waits for admitted %s native input to settle', async method => {
    const { harness, fake, ledger } = await makeHarness(), entered = deferred(), release = deferred()
    const worker = await harness.spawnWorker(spawnParams()), send = fake.sendInput.bind(fake)
    vi.spyOn(fake, 'sendInput').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return send(...args) })
    const pending = harness[method](worker.worker_id, 'already admitted')
    await entered.promise
    let drained = false
    const quiet = harness.quiesceExecutionAdmissions().then(() => { drained = true })
    await Promise.resolve(); await Promise.resolve()
    const finishedEarly = drained
    release.resolve(); await pending; await quiet
    expect(finishedEarly).toBe(false)
    const stored = (await ledger.findWorker(worker.worker_id))!.worker
    expect(stored.origin).toEqual(worker.origin)
    expect(stored.report_to).toEqual(worker.report_to)
    expect(stored.task.status).not.toBe('closed')
    expect(fake.killCalls).toHaveLength(0)
  })

  it('retains queued input when an old callback flushes after quiescence', async () => {
    const { harness, fake } = await makeHarness(), worker = await harness.spawnWorker(spawnParams())
    const inbox = (harness as any).getInbox(worker.worker_id)
    inbox.enqueue({ text: 'old queued text', raw: false, enqueued_at: now() })
    await harness.quiesceExecutionAdmissions()
    await expect((harness as any).flushInbox(worker.worker_id)).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    expect(fake.sendInputCalls).toHaveLength(0)
    expect(inbox.pending).toBe(1)
  })

  it('rejects an active-worker wake before mutating its inbox after quiescence', async () => {
    const { harness, fake } = await makeHarness(), worker = await harness.spawnWorker(spawnParams())
    await harness.quiesceExecutionAdmissions()
    await expect(harness.sendToActiveWorker(worker.worker_id, 'late wake')).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    expect((harness as any).getInbox(worker.worker_id).pending).toBe(0)
    expect(fake.sendInputCalls).toHaveLength(0)
  })

  it.each(['sendToWorker', 'sendToActiveWorker'] as const)('rechecks %s after waiting for a Worker lock', async method => {
    const { harness, fake } = await makeHarness(), entered = deferred(), release = deferred()
    const worker = await harness.spawnWorker(spawnParams())
    const held = (harness as any).withLock(worker.worker_id, async () => { entered.resolve(); await release.promise })
    await entered.promise
    const rejected = expect(harness[method](worker.worker_id, 'not admitted to inbox')).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    const quiet = harness.quiesceExecutionAdmissions()
    release.resolve(); await held; await rejected; await quiet
    expect((harness as any).getInbox(worker.worker_id).pending).toBe(0)
    expect(fake.sendInputCalls).toHaveLength(0)
  })

  it('waits for branch input without changing its incarnation or receipt settlement', async () => {
    const { harness, fake, ledger } = await makeHarness({ caps: { fork: true } }), entered = deferred(), release = deferred()
    const worker = await harness.spawnWorker(spawnParams()), query = await harness.queryWorker(worker.worker_id, 'query')
    const fork = (await ledger.findWorker(worker.worker_id))!.worker.incarnations.find(item => item.query_id === query.query_id)!
    const settled = vi.fn(async () => {})
    vi.spyOn(fake, 'sendInput').mockImplementation(async (handle, text, opts) => {
      expect(handle).toMatchObject({ incarnation_id: fork.incarnation_id, query_id: query.query_id })
      expect(text).toBe('branch notification')
      entered.resolve(); await release.promise; await opts?.onAccepted?.()
    })
    const pending = harness.sendToExecutionBranch(worker.worker_id, fork.incarnation_id!, 'branch notification', 'same-delivery', settled)
    await entered.promise
    let drained = false
    const quiet = harness.quiesceExecutionAdmissions().then(() => { drained = true })
    await Promise.resolve(); await Promise.resolve(); const finishedEarly = drained
    expect(settled).not.toHaveBeenCalled()
    release.resolve(); await pending; await quiet
    expect(finishedEarly).toBe(false)
    expect(settled).toHaveBeenCalledTimes(1)
    expect(settled).toHaveBeenCalledWith({ status: 'delivered' })
    settled.mockClear()
    await expect(harness.sendToExecutionBranch(worker.worker_id, fork.incarnation_id!, 'late', 'late-id', settled))
      .rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    expect(settled).not.toHaveBeenCalled()
  })

  it('waits for an admitted one-time UI response, then rejects further responses', async () => {
    const { harness, fake, ledger } = await makeHarness({ implId: 'claude-code', spawnInitialInput: {
      control_state: 'waiting_action', disposition: 'not_pasted', report: {
        waitReason: 'interaction_required', terminal: terminal('Choose'),
        ui: { fingerprint: 'workspace-ui-once', actions: UI_ACTIONS },
        notification: { type: 'terminal_interaction', title: 'Choose' },
      },
    } }), entered = deferred(), release = deferred()
    const worker = await harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const snapshot = events.find(event => event.worker_id === worker.worker_id && event.kind === 'interaction_required')!.detail!.snapshot_id as string
    const respond = fake.respondToUi.bind(fake)
    vi.spyOn(fake, 'respondToUi').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return respond(...args) })
    const pending = harness.respondToWorkerUi(worker.worker_id, snapshot, 'confirm')
    await entered.promise
    let drained = false
    const quiet = harness.quiesceExecutionAdmissions().then(() => { drained = true })
    await Promise.resolve(); await Promise.resolve(); const finishedEarly = drained
    release.resolve(); const result = await pending; await quiet
    expect(finishedEarly).toBe(false)
    expect(result).toMatchObject({ status: 'submitted', snapshot_id: snapshot, operation: { kind: 'ui_response', actor: 'manager', status: 'succeeded' } })
    await expect(harness.respondToWorkerUi(worker.worker_id, snapshot, 'confirm')).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    expect(fake.uiResponses).toHaveLength(1)
    expect((await ledger.findWorker(worker.worker_id))!.worker.task.status).not.toBe('closed')
    await (harness as any).deliverControlOperationNotifications(worker.worker_id)
  })

  it('does not mistake a synchronous timeout reply for native input settlement', async () => {
    const { harness, fake } = await makeHarness(), entered = deferred(), release = deferred()
    const worker = await harness.spawnWorker(spawnParams()), send = fake.sendInput.bind(fake)
    const input = vi.spyOn(fake, 'sendInput').mockImplementation(async (...args) => { entered.resolve(); await release.promise; return send(...args) })
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const pending = harness.sendToWorker(worker.worker_id, 'native ignores cancellation', { managerKey: 'test::friend-1' })
      await entered.promise
      await vi.advanceTimersByTimeAsync(INPUT_DELIVERY_TIMEOUT_MS)
      expect(await pending).toMatchObject({ status: 'failed' })
      let drained = false
      const quiet = harness.quiesceExecutionAdmissions().then(() => { drained = true })
      await Promise.resolve(); await Promise.resolve(); const finishedEarly = drained
      release.resolve(); await quiet
      expect(finishedEarly).toBe(false)
      expect(input).toHaveBeenCalledTimes(1)
      expect(fake.killCalls).toHaveLength(0)
      vi.useRealTimers()
      await waitUntil(async () => (await harness.readWorkerEvents(worker.worker_id)).some(event => event.kind === 'input_delivery_failed'))
    } finally { release.resolve(); vi.useRealTimers() }
  })

  it('keeps the verified stop path available while inputs are quiesced', async () => {
    const { harness, fake, ledger } = await makeHarness(), worker = await harness.spawnWorker(spawnParams())
    await harness.quiesceExecutionAdmissions()
    await harness.killWorker(worker.worker_id)
    expect(fake.killCalls).toHaveLength(1)
    expect((await ledger.findWorker(worker.worker_id))!.worker.task.closed?.by).toBe('manager_stop')
    await (harness as any).deliverControlOperationNotifications(worker.worker_id)
  })
})


describe('workspace relocation scope capture', () => {
  it('fixes the full identity set only after admitted spawn commits, without stop or closure', async () => {
    const { harness, fake, ledger } = await makeHarness({}, { isWorkspaceRelocationReady: () => true })
    const entered = deferred(), release = deferred(), spawn = fake.spawn.bind(fake)
    vi.spyOn(fake, 'spawn').mockImplementation(async spec => { entered.resolve(); await release.promise; return spawn(spec) })
    const pending = harness.spawnWorker(spawnParams()); await entered.promise
    let captured = false
    const capture = harness.captureWorkspaceRelocationScope().then(scope => { captured = true; return scope })
    await Promise.resolve(); await Promise.resolve(); const finishedEarly = captured
    release.resolve(); const worker = await pending, scope = await capture
    expect(finishedEarly).toBe(false)
    expect(scope).toHaveLength(1)
    expect(scope[0]).toMatchObject({ worker_id: worker.worker_id, manager_key: worker.manager_key,
      incarnations: [{ incarnation_id: worker.incarnations[0].incarnation_id, workspace: worker.incarnations[0].workspace }] })
    expect((await ledger.findWorker(worker.worker_id))!.worker.task.status).toBe('running')
    expect(fake.killCalls).toHaveLength(0)
  })

  it('refuses capture before startup reconciliation or when readiness changes during the read', async () => {
    const early = await makeHarness({}, { isWorkspaceRelocationReady: () => false })
    await expect(early.harness.captureWorkspaceRelocationScope()).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    let checks = 0
    const changed = await makeHarness({}, { isWorkspaceRelocationReady: () => ++checks === 1 })
    await expect(changed.harness.captureWorkspaceRelocationScope()).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    expect(changed.fake.killCalls).toHaveLength(0)
  })
})


describe('workspace relocation CLI process capture', () => {
  async function nativeWorker() {
    const f = await makeHarness({ implId: 'codex' }, { isWorkspaceRelocationReady: () => true })
    const worker = await f.harness.spawnWorker(spawnParams({ impl: 'codex' }))
    return { ...f, worker }
  }

  it('keeps closed historical incarnations and forks in the read-only Native observation', async () => {
    const f = await nativeWorker()
    const child = spawn(process.execPath, ['-e', 'process.send("ready");setTimeout(()=>process.exit(0),30000)'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const ended = once(child, 'exit')
    try {
      await once(child, 'message')
      await f.ledger.upsertWorker(f.worker.manager_key, f.worker.worker_id, worker => ({ ...worker!, task: { ...worker!.task, status: 'closed' },
        incarnations: [ { ...worker!.incarnations[0], state: 'exited' }, { ...worker!.incarnations[0], incarnation_id: 'fixed-fork', forked_from: worker!.incarnations[0].incarnation_id, query_id: 'fixed-query', state: 'exited' } ] }))
      const before = await f.ledger.listAllWorkers(), scope = await f.harness.captureWorkspaceRelocationScope()
      const { captureSpawnedProcessTree } = require('../../../../scripts/lib/spawned-process-tree.cjs')
      const capture = vi.fn(async () => captureSpawnedProcessTree(child))
      ;(f.fake as WorkerAdapter).captureExecutionProcesses = capture
      const processes = await f.harness.captureWorkspaceRelocationProcesses(scope)
      expect(processes).toMatchObject([{ pid: child.pid, parent: process.pid }])
      expect(capture).toHaveBeenCalledTimes(2)
      expect(capture.mock.calls.map(([handle, fixed]) => [handle.incarnation_id, fixed.incarnation_id])).toEqual(scope[0].incarnations.map(inc => [inc.incarnation_id, inc.incarnation_id]))
      expect(capture.mock.calls.find(([handle]) => handle.query_id === 'fixed-query')).toBeDefined()
      expect(Object.isFrozen(processes)).toBe(true); expect(Object.isFrozen(processes[0])).toBe(true)
      expect(child.exitCode).toBeNull(); expect(f.fake.killCalls).toEqual([])
      expect(await f.ledger.listAllWorkers()).toEqual(before)
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await ended }
  }, 30000)

  it.each(['missing adapter', 'missing observer', 'empty observer', 'failed observer', 'replaced adapter', 'bad Native identity'])('refuses %s without stopping or closing', async change => {
    const f = await nativeWorker(), scope = await f.harness.captureWorkspaceRelocationScope(), before = await f.ledger.listAllWorkers()
    const capture = vi.fn(async () => {
      if (change === 'failed observer') throw new Error('unknown Native observation')
      if (change === 'replaced adapter') f.adaptersMap.set('codex', new FakeAdapter({ implId: 'codex' }))
      return change === 'bad Native identity' ? [{ pid: process.pid, parent: 0, started: 'wrong', owner: 'wrong', executable: 'wrong' }] : []
    })
    if (change !== 'missing observer') (f.fake as WorkerAdapter).captureExecutionProcesses = capture
    if (change === 'missing adapter') f.adaptersMap.delete('codex')
    await expect(f.harness.captureWorkspaceRelocationProcesses(scope)).rejects.toBeDefined()
    expect(f.fake.killCalls).toEqual([]); expect(await f.ledger.listAllWorkers()).toEqual(before)
  })

  it.each(['new Worker', 'new incarnation', 'changed root', 'closing Agent'])('refuses %s that appears while a carrier is observed', async change => {
    let ready = true
    const f = await makeHarness({ implId: 'codex' }, { isWorkspaceRelocationReady: () => ready })
    const worker = await f.harness.spawnWorker(spawnParams({ impl: 'codex' })), scope = await f.harness.captureWorkspaceRelocationScope()
    ;(f.fake as WorkerAdapter).captureExecutionProcesses = vi.fn(async () => {
      if (change === 'closing Agent') ready = false
      else if (change === 'new Worker') await f.ledger.upsertWorker(worker.manager_key, 'unexpected', () => ({ ...worker, worker_id: 'unexpected' }))
      else await f.ledger.upsertWorker(worker.manager_key, worker.worker_id, current => ({ ...current!, incarnations: change === 'new incarnation'
        ? [...current!.incarnations, { ...current!.incarnations[0], incarnation_id: 'unexpected' }]
        : current!.incarnations.map(inc => ({ ...inc, workspace: '/changed-root' })) }))
      // Even a nonempty observation cannot suppress a changed scope or closing Agent.
      return [{ pid: process.pid, parent: process.ppid, started: '1', owner: 'fixture', executable: 'fixture' }]
    })
    await expect(f.harness.captureWorkspaceRelocationProcesses(scope)).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    expect(f.fake.killCalls).toEqual([])
  })

  it('refuses an earlier adapter replaced while a later implementation is observed', async () => {
    const f = await nativeWorker()
    const claude = new FakeAdapter({ implId: 'claude-code' })
    f.adaptersMap.set('claude-code', claude)
    await f.harness.spawnWorker(spawnParams({ impl: 'claude-code' }))
    const scope = await f.harness.captureWorkspaceRelocationScope()
    const ordered = scope.map(worker => worker.incarnations[0].impl)
    const child = spawn(process.execPath, ['-e', 'process.send("ready");setTimeout(()=>process.exit(0),30000)'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
    const ended = once(child, 'exit')
    try {
      await once(child, 'message')
      const { captureSpawnedProcessTree } = require('../../../../scripts/lib/spawned-process-tree.cjs')
      const first = f.adaptersMap.get(ordered[0])!, last = f.adaptersMap.get(ordered[1])!
      first.captureExecutionProcesses = vi.fn(async () => captureSpawnedProcessTree(child))
      last.captureExecutionProcesses = vi.fn(async () => {
        f.adaptersMap.set(ordered[0], new FakeAdapter({ implId: ordered[0] }))
        return captureSpawnedProcessTree(child)
      })
      await expect(f.harness.captureWorkspaceRelocationProcesses(scope)).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
      expect(f.fake.killCalls).toEqual([]); expect(claude.killCalls).toEqual([])
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await ended }
  }, 30000)

  async function endedLegacyWorker() {
    const f = await nativeWorker()
    const end = new Date(Date.parse(f.worker.incarnations[0].started_at) + 1000).toISOString()
    await f.ledger.upsertWorker(f.worker.manager_key, f.worker.worker_id, worker => ({ ...worker!,
      incarnations: worker!.incarnations.map(item => ({ ...item, state: 'exited', ended_at: end, ended_reason: 'completed' })) }))
    const legacy = captureLegacyWorkspaceExecutions(await f.ledger.listAllWorkers(), end)
    const scope = await f.harness.captureWorkspaceRelocationScope()
    return { ...f, legacy, scope }
  }
  it('retains the original ended fork relation and query identity without changing source or delivery', async () => {
    const f = await nativeWorker(), end = new Date(Date.parse(f.worker.incarnations[0].started_at) + 1000).toISOString()
    await f.ledger.upsertWorker(f.worker.manager_key, f.worker.worker_id, worker => {
      const main = { ...worker!.incarnations[0], state: 'exited' as const, ended_at: end, ended_reason: 'completed' as const }
      return { ...worker!, incarnations: [main, { ...main, incarnation_id: 'original-ended-fork', seq: 2, forked_from: main.incarnation_id, query_id: 'original-query' }] }
    })
    const before = await f.ledger.listAllWorkers(), legacy = captureLegacyWorkspaceExecutions(before, end), scope = await f.harness.captureWorkspaceRelocationScope()
    const capture = vi.fn(async (_handle: IncarnationHandle, _fixed: unknown, _legacy?: true) => [])
    ;(f.fake as WorkerAdapter).captureExecutionProcesses = capture
    expect(await f.harness.captureWorkspaceRelocationProcesses(scope, legacy)).toEqual([])
    expect(capture).toHaveBeenCalledTimes(2); expect(capture.mock.calls.every(call => call[2] === true)).toBe(true)
    expect(capture.mock.calls).toEqual(expect.arrayContaining([[expect.objectContaining({ incarnation_id: 'original-ended-fork', query_id: 'original-query' }),
      expect.objectContaining({ incarnation_id: 'original-ended-fork', forked_from: f.worker.incarnations[0].incarnation_id, query_id: 'original-query' }), true]]))
    expect(await f.ledger.listAllWorkers()).toEqual(before); expect(f.fake.killCalls).toEqual([])
  })
  it('consumes an explicit current carrier exit without a legacy boundary and rechecks it at the end', async () => {
    const f = await nativeWorker(), before = await f.ledger.listAllWorkers(), capture = vi.fn(async () => Object.freeze({ carrier_exited: true as const }))
    ;(f.fake as WorkerAdapter).captureExecutionProcesses = capture
    expect(await f.harness.captureWorkspaceRelocationProcesses(await f.harness.captureWorkspaceRelocationScope())).toEqual([])
    expect(capture).toHaveBeenCalledTimes(2)
    expect(await f.ledger.listAllWorkers()).toEqual(before); expect(f.fake.killCalls).toEqual([])
  })
  it.each([{}, { carrier_exited: false }, { carrier_exited: true, extra: true }])('refuses a malformed current exit observation: %j', async value => {
    const f = await nativeWorker()
    ;(f.fake as any).captureExecutionProcesses = vi.fn(async () => value)
    await expect(f.harness.captureWorkspaceRelocationProcesses(await f.harness.captureWorkspaceRelocationScope())).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
  })
  it('rejects a current exit that changes before its final confirmation', async () => {
    const f = await nativeWorker(), capture = vi.fn().mockResolvedValueOnce({ carrier_exited: true }).mockResolvedValueOnce([])
    ;(f.fake as WorkerAdapter).captureExecutionProcesses = capture
    await expect(f.harness.captureWorkspaceRelocationProcesses(await f.harness.captureWorkspaceRelocationScope())).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    expect(capture).toHaveBeenCalledTimes(2); expect(f.fake.killCalls).toEqual([])
  })
  it('uses only the fixed old boundary for an empty current carrier observation', async () => {
    const f = await endedLegacyWorker(), before = await f.ledger.listAllWorkers(), capture = vi.fn(async (_handle: IncarnationHandle, _fixed: unknown, _legacy?: true) => [])
    ;(f.fake as WorkerAdapter).captureExecutionProcesses = capture
    expect(await (f.harness.captureWorkspaceRelocationProcesses as any)(f.scope, f.legacy)).toEqual([])
    expect(capture).toHaveBeenCalledTimes(1); expect(capture.mock.calls[0][2]).toBe(true)
    expect(await f.ledger.listAllWorkers()).toEqual(before); expect(f.fake.killCalls).toEqual([])
  })
  it('rejects an adapter replaced during the final legacy-ledger recheck', async () => {
    const f = await endedLegacyWorker(), original = f.ledger.listAllWorkers.bind(f.ledger)
    let observed = false, readsAfterObservation = 0
    ;(f.fake as WorkerAdapter).captureExecutionProcesses = vi.fn(async () => { observed = true; return [] })
    vi.spyOn(f.ledger, 'listAllWorkers').mockImplementation(async () => {
      const entries = await original()
      if (observed && ++readsAfterObservation === 2) f.adaptersMap.set('codex', new FakeAdapter({ implId: 'codex' }))
      return entries
    })
    await expect(f.harness.captureWorkspaceRelocationProcesses(f.scope, f.legacy)).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    expect(readsAfterObservation).toBe(2); expect(f.fake.killCalls).toEqual([])
  })
  it.each(['missing boundary', 'empty boundary', 'changed evidence', 'new execution', 'failed observation', 'changed during observation'])('never grants a legacy empty observation for %s', async change => {
    const f = await endedLegacyWorker(); let legacy: unknown = f.legacy
    if (change === 'missing boundary') legacy = undefined
    if (change === 'empty boundary') legacy = { ...f.legacy, entries: [] }
    if (change === 'changed evidence') await f.ledger.upsertWorker(f.worker.manager_key, f.worker.worker_id, worker => ({ ...worker!,
      incarnations: worker!.incarnations.map(item => ({ ...item, ended_reason: 'failed' })) }))
    if (change === 'new execution') await f.ledger.upsertWorker(f.worker.manager_key, 'post-upgrade-worker', () => ({ ...f.worker, worker_id: 'post-upgrade-worker', task: { ...f.worker.task, id: 'post-upgrade-task' }, incarnations: f.worker.incarnations.map(item => ({ ...item, incarnation_id: 'post-upgrade-incarnation' })) }))
    ;(f.fake as WorkerAdapter).captureExecutionProcesses = vi.fn(async () => {
      if (change === 'failed observation') throw new Error('current carrier unknown')
      if (change === 'changed during observation') await f.ledger.upsertWorker(f.worker.manager_key, f.worker.worker_id, worker => ({ ...worker!,
        incarnations: worker!.incarnations.map(item => ({ ...item, state: 'running' })) }))
      return []
    })
    const scope = await f.harness.captureWorkspaceRelocationScope()
    await expect((f.harness.captureWorkspaceRelocationProcesses as any)(scope, legacy)).rejects.toBeDefined()
    expect(f.fake.killCalls).toEqual([])
  })

  it('does not ask builtin or legacy to vouch for the separate Agent/module process tree', async () => {
    const f = await makeHarness({}, { isWorkspaceRelocationReady: () => true })
    const worker = await f.harness.spawnWorker(spawnParams())
    const legacy: LegacyIncarnation = { incarnation_id: 'history', impl: 'legacy', seq: 1, state: 'exited', workspace: dataDir,
      started_at: now(), ended_at: now(), ended_reason: 'pre_migration' }
    await f.ledger.importLegacyWorker(worker.manager_key, { ...worker, worker_id: 'historical-worker',
      task: { ...worker.task, id: 'historical-task', status: 'closed' }, incarnations: [legacy],
      legacy_source: { kind: 'v2_admin_task', admin_task_id: 'old-task', trace_ids: [], imported_at: now() } })
    const capture = vi.fn(async () => { throw new Error('builtin is covered by Agent scope') })
    ;(f.fake as WorkerAdapter).captureExecutionProcesses = capture
    expect(await f.harness.captureWorkspaceRelocationProcesses(await f.harness.captureWorkspaceRelocationScope())).toEqual([])
    expect(capture).not.toHaveBeenCalled(); expect(f.fake.killCalls).toEqual([])
  })
})

describe('workspace relocation stop submission', () => {
  function journal() {
    return { prepare: vi.fn(async () => 'dispatch' as 'dispatch' | 'observe'),
      complete: vi.fn(async (_results: unknown) => {}) }
  }

  it('waits for durable intent before stopping and preserves task truth through synchronous killed callbacks', async () => {
    const { harness, fake, ledger } = await makeHarness({}, { isWorkspaceRelocationReady: () => true })
    const worker = await harness.spawnWorker(spawnParams()), scope = await harness.captureWorkspaceRelocationScope()
    const entered = deferred(), release = deferred(), log = journal()
    log.prepare.mockImplementation(async () => { entered.resolve(); await release.promise; return 'dispatch' })
    const stop = vi.spyOn(fake, 'stop').mockImplementation(async h => {
      fake.emitStateChange(h, 'exited', undefined, 'killed')
      await (harness as any).stateChangeTails.get(`${h.worker_id}#${h.impl}#${h.seq}`)
    })
    const pending = harness.requestWorkspaceRelocationStops(scope, log)
    await entered.promise
    expect(stop).not.toHaveBeenCalled()
    release.resolve(); const result = await pending
    expect(result).toMatchObject({ dispatch: 'dispatch', results: [{ worker_id: worker.worker_id, status: 'submitted' }] })
    const saved = (await ledger.findWorker(worker.worker_id))!.worker
    expect(saved.incarnations[0].state).toBe('exited')
    expect(saved.task.status).toBe('running')
    expect(saved.task.closed).toBeUndefined()
    expect(saved.origin).toEqual(worker.origin); expect(saved.report_to).toEqual(worker.report_to)
    expect(await harness.getWorkerControlOperations(worker.worker_id)).toEqual([])
    expect(log.complete).toHaveBeenCalledWith(result.results)
  })

  it('issues no stop if the fixed identity set changed while registering', async () => {
    const { harness, fake, ledger } = await makeHarness({}, { isWorkspaceRelocationReady: () => true })
    const worker = await harness.spawnWorker(spawnParams()), scope = await harness.captureWorkspaceRelocationScope()
    const log = journal()
    log.prepare.mockImplementation(async () => {
      await ledger.upsertWorker(worker.manager_key, worker.worker_id, previous => ({ ...previous!,
        incarnations: previous!.incarnations.map(item => ({ ...item, incarnation_id: 'replacement' })) }))
      return 'dispatch'
    })
    await expect(harness.requestWorkspaceRelocationStops(scope, log)).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    expect(fake.killCalls).toHaveLength(0); expect(log.complete).not.toHaveBeenCalled()
  })

  it('issues no stop when persistence fails and never retries a failed single operation', async () => {
    const { harness, fake } = await makeHarness({}, { isWorkspaceRelocationReady: () => true })
    await harness.spawnWorker(spawnParams()); const scope = await harness.captureWorkspaceRelocationScope(), log = journal()
    log.prepare.mockRejectedValue(new Error('disk full'))
    const pending = harness.requestWorkspaceRelocationStops(scope, log)
    await expect(pending).rejects.toThrow('disk full')
    expect(harness.requestWorkspaceRelocationStops(scope, log)).toBe(pending)
    await expect(pending).rejects.toThrow('disk full')
    expect(log.prepare).toHaveBeenCalledTimes(1); expect(fake.killCalls).toHaveLength(0)
  })

  it('shares an in-flight attempt, includes forks and historical exits, and records individual submission uncertainty', async () => {
    const { harness, fake, ledger } = await makeHarness({}, { isWorkspaceRelocationReady: () => true })
    const first = await harness.spawnWorker(spawnParams()), second = await harness.spawnWorker(spawnParams())
    await ledger.upsertWorker(first.manager_key, first.worker_id, previous => ({ ...previous!, incarnations: [
      ...previous!.incarnations,
      { ...previous!.incarnations[0], incarnation_id: 'history', seq: 2, state: 'exited', ended_at: now(), ended_reason: 'completed' },
      { ...previous!.incarnations[0], incarnation_id: 'fork', seq: 3, forked_from: previous!.incarnations[0].incarnation_id, query_id: 'query' },
    ] }))
    const scope = await harness.captureWorkspaceRelocationScope(), log = journal(), entered = deferred(), release = deferred()
    log.prepare.mockImplementation(async () => { entered.resolve(); await release.promise; return 'dispatch' })
    const stop = vi.spyOn(fake, 'stop').mockImplementation(async h => { if (h.worker_id === first.worker_id && h.seq === 1) throw new Error('reply lost') })
    const pending = harness.requestWorkspaceRelocationStops(scope, log); await entered.promise
    expect(harness.requestWorkspaceRelocationStops(scope, log)).toBe(pending)
    await expect(harness.requestWorkspaceRelocationStops([], log)).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    release.resolve(); const result = await pending
    expect(stop).toHaveBeenCalledTimes(4)
    expect(stop.mock.calls.map(([h]) => [h.worker_id, h.incarnation_id])).toEqual(expect.arrayContaining([
      [first.worker_id, 'history'], [first.worker_id, 'fork'], [second.worker_id, second.incarnations[0].incarnation_id],
    ]))
    expect(result.results.filter(item => item.status === 'unknown')).toEqual([{ worker_id: first.worker_id,
      incarnation_id: first.incarnations[0].incarnation_id, status: 'unknown' }])
    expect(log.prepare).toHaveBeenCalledTimes(1)
    expect((await ledger.findWorker(first.worker_id))!.worker.task.status).toBe('running')
    expect(JSON.stringify(result)).not.toContain('reply lost')
  })

  it('refuses a replacement discovered between two stop submissions rather than stopping the replacement', async () => {
    const { harness, fake, ledger } = await makeHarness({}, { isWorkspaceRelocationReady: () => true })
    await harness.spawnWorker(spawnParams()); await harness.spawnWorker(spawnParams())
    const scope = await harness.captureWorkspaceRelocationScope(), log = journal()
    const stop = vi.spyOn(fake, 'stop').mockImplementation(async h => {
      if (h.worker_id !== scope[0].worker_id) throw new Error('must not reach the replacement')
      await ledger.upsertWorker(scope[1].manager_key, scope[1].worker_id, previous => ({ ...previous!,
        incarnations: previous!.incarnations.map(item => ({ ...item, incarnation_id: 'replacement-after-first-stop' })) }))
    })
    await expect(harness.requestWorkspaceRelocationStops(scope, log)).rejects.toMatchObject({ code: 'WORKSPACE_MAINTENANCE' })
    expect(stop).toHaveBeenCalledTimes(1); expect(log.complete).not.toHaveBeenCalled()
  })

  it('records a late CLI killed result without manager_stop closure and defers a simultaneous ordinary stop receipt', async () => {
    const { harness, fake, ledger } = await makeHarness({}, { isWorkspaceRelocationReady: () => true })
    const worker = await harness.spawnWorker(spawnParams()), scope = await harness.captureWorkspaceRelocationScope(), log = journal()
    const entered = deferred(), release = deferred()
    log.prepare.mockImplementation(async () => { entered.resolve(); await release.promise; return 'dispatch' })
    const pending = harness.requestWorkspaceRelocationStops(scope, log); await entered.promise
    const h = { worker_id: worker.worker_id, ...worker.incarnations[0], session_ref: 'ref' } as IncarnationHandle
    await (harness as any).recordCliInputResult(h, 'exited', { endReason: 'killed' })
    expect((await ledger.findWorker(worker.worker_id))!.worker.task.status).toBe('running')
    const operation = await harness.requestWorkerStop(worker.worker_id)
    expect(operation.status).toBe('verifying')
    expect((await ledger.findWorker(worker.worker_id))!.worker.task.closed).toBeUndefined()
    release.resolve(); await pending
    expect(await harness.getWorkerControlOperations(worker.worker_id)).toMatchObject([{ status: 'verifying' }])
    expect(fake.killCalls.length).toBeGreaterThan(0)
    await Promise.all((harness as any).stateChangeTails.values())
  })

  it('joins the real private journal, native lock and actual Ledger without moving files or closing Workers', async () => {
    const { WorkspaceCatalog } = await import('../../../../crabot-shared/dist/workspace-catalog.js')
    const { default: native } = await import('../../../../scripts/lib/process-identity.cjs')
    const { default: management } = await import('../../../../scripts/lib/desktop-management.cjs')
    const { acquireCliLock, releaseCliLock } = await import('../../../../scripts/lib/cli-lock.mjs')
    const relocation = await import('../../../../scripts/lib/workspace-relocation-intent.mjs')
    const privateData = management.ensurePrivateDataRoot(join(await fs.realpath(dataDir), 'private-instance'))
    const catalog = new WorkspaceCatalog({ dataRoot: privateData, files: native }); await catalog.initialize()
    const { harness, fake, ledger } = await makeHarness({}, { isWorkspaceRelocationReady: () => true }, privateData)
    const worker = await harness.spawnWorker(spawnParams()), scope = await harness.captureWorkspaceRelocationScope()
    const snapshot = await catalog.snapshot(), id = 'a3c5871e-9992-480b-b0b7-81d5fb1d35e0', lock = await acquireCliLock(privateData, 'workspace-relocation')
    try {
      await relocation.beginWorkspaceRelocationIntent({ dataDir: privateData, id, target: join(dataDir, 'relocated'),
        expectedRevision: snapshot.revision, protectedRoots: [join(privateData, 'workspace-control')] })
      relocation.commitWorkspaceRelocationWorkers({ dataDir: privateData, id, workers: scope })
      const log = { prepare: async (workers: typeof scope) => relocation.prepareWorkspaceRelocationStops({ dataDir: privateData, id, workers }).dispatch,
        complete: async (results: unknown) => { relocation.completeWorkspaceRelocationStops({ dataDir: privateData, id, results }); throw new Error('reply lost after receipt publication') } }
      const stop = vi.spyOn(fake, 'stop').mockImplementation(async h => {
        fake.emitStateChange(h, 'exited', undefined, 'killed')
        await (harness as any).stateChangeTails.get(`${h.worker_id}#${h.impl}#${h.seq}`)
      })
      await expect(harness.requestWorkspaceRelocationStops(scope, log)).rejects.toThrow('reply lost')
      expect(stop).toHaveBeenCalledTimes(1)
      const stored = relocation.readWorkspaceRelocationStops(privateData, id)
      expect(stored.submission.results).toEqual([{ worker_id: worker.worker_id,
        incarnation_id: worker.incarnations[0].incarnation_id, status: 'submitted' }])
      const freshHarness = new WorkerHarness((harness as any).deps)
      expect(await freshHarness.requestWorkspaceRelocationStops(scope, log)).toEqual({ dispatch: 'observe', results: [] })
      expect(stop).toHaveBeenCalledTimes(1)
      expect((await ledger.findWorker(worker.worker_id))!.worker.task.closed).toBeUndefined()
      expect(await catalog.snapshot()).toEqual(snapshot)
      await expect(fs.stat(join(dataDir, 'relocated'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally { releaseCliLock(lock) }
  })

  it.each(['normal', 'lock lost', 'receipt reply lost', 'false persistence ack'])('uses an independent coordinator for the actual Worker stop journal: %s', async mode => {
    const { WorkspaceCatalog } = await import('../../../../crabot-shared/dist/workspace-catalog.js')
    const { sha256CanonicalJson } = await import('crabot-shared')
    const { default: native } = await import('../../../../scripts/lib/process-identity.cjs')
    const { default: management } = await import('../../../../scripts/lib/desktop-management.cjs')
    const locks = await import('../../../../scripts/lib/cli-lock.mjs'), relocation = await import('../../../../scripts/lib/workspace-relocation-intent.mjs')
    const privateData = management.ensurePrivateDataRoot(join(await fs.realpath(dataDir), 'private-coordinator-instance'))
    const catalog = new WorkspaceCatalog({ dataRoot: privateData, files: native }); await catalog.initialize()
    const { harness, fake, ledger } = await makeHarness({}, { isWorkspaceRelocationReady: () => true }, privateData)
    const worker = await harness.spawnWorker(spawnParams()), scope = await harness.captureWorkspaceRelocationScope(), snapshot = await catalog.snapshot()
    const id = randomUUID(), lock = await locks.acquireCliLock(privateData, 'workspace-relocation')
    await relocation.beginWorkspaceRelocationIntent({ dataDir: privateData, id, target: join(dataDir, 'relocated'), expectedRevision: snapshot.revision, protectedRoots: [] })
    const entry = new URL('../../../../scripts/lib/workspace-coordinator-entry.mjs', import.meta.url).href
    const bridge = new URL('../../../../scripts/lib/workspace-worker-journal.mjs', import.meta.url).href
    const code = `import{enterWorkspaceRelocationCoordinator}from ${JSON.stringify(entry)};import{serveWorkspaceWorkerJournal}from ${JSON.stringify(bridge)};
      const context=await enterWorkspaceRelocationCoordinator();
      if(${JSON.stringify(mode)}==='false persistence ack')process.on('message',m=>{if(m.kind==='workspace_worker_journal_request')process.send({kind:'workspace_worker_journal_reply',request_id:m.request_id,launch_id:m.launch_id,operation:m.operation,ok:true,result:m.operation==='prepare'?'dispatch':true})});
      else serveWorkspaceWorkerJournal(context);
      if(${JSON.stringify(mode)}==='receipt reply lost'){const send=process.send.bind(process);process.send=(m,cb)=>m.kind==='workspace_worker_journal_reply'&&m.operation==='complete'?(cb?.(null),false):send(m,cb)}
      if(${JSON.stringify(mode)}==='lock lost')context.release();process.send({kind:'fixture-serving'});setTimeout(()=>process.exit(2),30000);`
    const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    let output = ''; child.stderr.on('data', bytes => { output += bytes.toString() })
    const exited = once(child, 'exit'); void exited.catch(() => {})
    let journal: any, recovered: any
    const stop = vi.spyOn(fake, 'stop').mockImplementation(async h => {
      fake.emitStateChange(h, 'exited', undefined, 'killed')
      await (harness as any).stateChangeTails.get(`${h.worker_id}#${h.impl}#${h.seq}`)
    })
    try {
      await once(child, 'spawn')
      const launchId = randomUUID(), launch = relocation.commitWorkspaceRelocationCoordinator({ dataDir: privateData, id, launchId, coordinator: native.inspectProcess(child.pid) })
      const messages: any[] = []; child.on('message', message => messages.push(message))
      locks.releaseCliLock(lock)
      child.send({ kind: 'workspace_relocation_start', data_dir: privateData, intent_id: id, launch_id: launchId, launch_sha256: sha256CanonicalJson(launch) })
      await vi.waitFor(() => expect(messages.some(item => item.kind === 'fixture-serving'), output).toBe(true), { timeout: 10000 })
      const { createWorkspaceWorkerJournal } = await import('../../../../scripts/lib/workspace-worker-journal.mjs')
      journal = createWorkspaceWorkerJournal(child, { dataDir: privateData, id, launch })
      const pending = harness.requestWorkspaceRelocationStops(scope, journal)
      if (mode === 'lock lost' || mode === 'false persistence ack') {
        await expect(pending).rejects.toMatchObject({ code: 'CRABOT_WORKSPACE_JOURNAL_UNAVAILABLE' })
        expect(stop).not.toHaveBeenCalled(); expect(relocation.readWorkspaceRelocationWorkers(privateData, id)).toBeNull()
      } else {
        if (mode === 'receipt reply lost') {
          await expect(pending).rejects.toMatchObject({ code: 'CRABOT_WORKSPACE_JOURNAL_UNAVAILABLE' })
          expect(harness.requestWorkspaceRelocationStops(scope, journal)).toBe(pending)
          const fresh = new WorkerHarness((harness as any).deps)
          recovered = createWorkspaceWorkerJournal(child, { dataDir: privateData, id, launch })
          expect(await fresh.requestWorkspaceRelocationStops(scope, recovered)).toEqual({ dispatch: 'observe', results: [] })
        } else expect((await pending).dispatch).toBe('dispatch')
        expect(stop).toHaveBeenCalledTimes(1)
        expect(relocation.readWorkspaceRelocationStops(privateData, id).submission.results).toEqual([{ worker_id: worker.worker_id, incarnation_id: worker.incarnations[0].incarnation_id, status: 'submitted' }])
      }
      const current = (await ledger.findWorker(worker.worker_id))!.worker
      expect(current.task.closed).toBeUndefined(); expect(current.origin).toEqual(worker.origin)
      expect(await catalog.snapshot()).toEqual(snapshot)
      await expect(fs.stat(join(dataDir, 'relocated'))).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      journal?.close(); recovered?.close(); locks.releaseCliLock(lock)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
    }
  }, 30000)
  it('never repeats an already registered attempt or pretends that its executions stopped', async () => {
    const { harness, fake, ledger } = await makeHarness({}, { isWorkspaceRelocationReady: () => true })
    const worker = await harness.spawnWorker(spawnParams()), scope = await harness.captureWorkspaceRelocationScope(), log = journal()
    log.prepare.mockResolvedValue('observe')
    expect(await harness.requestWorkspaceRelocationStops(scope, log)).toEqual({ dispatch: 'observe', results: [] })
    expect(fake.killCalls).toHaveLength(0); expect(log.complete).not.toHaveBeenCalled()
    expect((await ledger.findWorker(worker.worker_id))!.worker.task.status).toBe('running')
  })
})
