import { AsyncLocalStorage } from 'node:async_hooks'
import { bindWorkerRequestTool, workerRequestCaller, type WorkerRequestControl } from './worker-request-context.js'
import type { WorkerRequestGuard } from '../../workers/harness/request-guard.js'
import { PersonalTaskBusy } from '../../workers/harness/personal-task-admission.js'
import { allowed } from '../../permissions/tool-authorization.js'
import type { ToolCallContext } from '../../engine/types.js'
/**
 * worker 工具集 —— manager 唯一的 worker 编排入口(protocol-agent-v3 §4.1/§4.3/§5.5)。
 *
 * worker 编排/观察工具全部是 `WorkerHarness`(P3 已合并,本模块只调用、不修改,唯一的 additive 例外见
 * `harness.getWorkerTerminal` 的 `opts.seq` 参数)既有方法的薄封装:只负责
 * 1) 组装 harness 方法的入参(`spawn_worker` 据 `deps.context()` 填 `origin`/`report_to`);
 * 2) 把 harness 的返回值/异常转成 engine `ToolCallResult`——异常永不穿透成 engine 层错误,
 *    统一转成 `isError: true` 的可读文本,manager 能读到失败
 *    原因并自行决策(如 worker 不存在就换个 id 或重新 spawn,protocol-agent-v3 §4.3)。
 *
 * ---
 *
 * ## 同步性语义的实现取舍(protocol §4.1"等待 = end_turn")
 *
 * `spawn_worker`、`send_to_worker` 和 `query_worker` 都完整 `await` 对应的
 * harness 方法——`spawnWorker` 顺序 await workspace 解析、台账初始写入、`adapter.provision`、
 * `adapter.spawn`;`sendToWorker` 顺序 await 入信箱与 `inbox.flush`(经 `adapter.sendInput`,
 * 命中终态化身时还会走一整套 kill+provision+spawn 的透明接续);`queryWorker` 只 await
 * fork 建立、首问接受与 ledger/receipt 提交，不等待侧问回答生成——这些都是"编排动作完整
 * 落地"才 resolve 的有限时长调用。Worker 执行、输入异步终态与侧问回答终态仍通过事件
 * 唤醒 manager，完整 await 不违反"manager 的 loop 内不存在等待 Worker 执行完成的阻塞原语"
 * 这条约束。若不 await,会丢失两样东西:
 * 1. `spawn_worker` 依赖 harness 内部生成的 `worker_id` 供 LLM 后续引用——不 await 就拿不到;
 * 2. `WorkerNotFoundError`/`TaskCancelledError`/`QueryEstablishmentError` 一类的失败原因就没有
 *    办法在这次调用内回传给 LLM,违反"manager 应能读到失败原因并自行决策"这条要求。
 *
 * ## isReadOnly
 *
 * 与 `get_worker_state`/`get_worker_activity`/`get_worker_turn`/`get_worker_terminal`/`list_workers`/`get_worker_detail` 标 `isReadOnly: true`(供 engine 并行调度只读工具,
 * `partitionToolCalls`)。worker control 与 UI response 会改变执行状态，不是只读。
 *
 * @see crabot-docs/protocols/protocol-agent-v3.md §4.1、§4.3、§5.5
 */

import type { ListWorkerSubagentsParams, ListWorkerSubagentsResult, GetWorkerSubagentDetailParams, GetWorkerSubagentDetailResult, GetWorkerSubagentTraceParams, GetWorkerSubagentTraceResult } from '../read-model.js'
import { RpcCallError, RuntimeRpcError } from 'crabot-shared'
import { defineTool } from '../../engine/index.js'
import type { ToolDefinition, ToolCallResult } from '../../engine/index.js'
import { INPUT_DELIVERY_TIMEOUT_MS, type WorkerHarness } from '../../workers/harness/harness'
import type { ManagerKey, LedgerWorker, TaskStatus } from '../../workers/harness/ledger-types'
import { isDecisionVisibleWorker } from '../../workers/harness/task-status.js'
import type { MasterAuthorization } from '../principal.js'
import type { WorkerActivity, WorkerImplId } from '../../workers/types'
import type { WorkerTurnResolution } from '../../workers/harness/worker-turn-store.js'
import { extractWorkerCompletion, pageWorkerTurn, readTurnCursor, type GetWorkerTurnParams } from '../../workers/harness/worker-turn-result.js'
import type { ResolvedPermissions } from '../../types'
import type { LegacyContinuationAuth } from '../../workers/harness/legacy-continuation-auth.js'
import { QueryEstablishmentError } from '../../workers/errors.js'
import type { ManagerWorkboard } from '../workboard-store.js'
import { workerViewKinds } from '../worker-candidates.js'
import { byteLength } from '../../engine/byte-cap.js'

const WORKER_ACTIVITY_MAX_BYTES = 32 * 1024
const ACTIVITY_TEXT_TRUNCATED_SUFFIX = '…[truncated]'
const ACTIVITY_DETAIL_TRUNCATED = {
  _truncated: true,
  reason: 'activity exceeds 32KB output budget; use get_worker_turn for full paginated output',
}

function boundJsonString(value: string, maxSerializedBytes: number, suffix: string): string {
  if (byteLength(JSON.stringify(value)) <= maxSerializedBytes) return value
  if (byteLength(JSON.stringify(suffix)) > maxSerializedBytes) return ''
  let low = 0
  let high = value.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    const candidate = `${value.slice(0, mid)}${suffix}`
    if (byteLength(JSON.stringify(candidate)) <= maxSerializedBytes) low = mid
    else high = mid - 1
  }
  if (low > 0) {
    const prev = value.charCodeAt(low - 1)
    if (prev >= 0xd800 && prev <= 0xdbff) low--
  }
  return `${value.slice(0, low)}${suffix}`
}

/**
 * 第 1 层入口限流：将 `get_worker_activity` 单次返回限制在 maxBytes（默认 32 KB）内，
 * 超限时保留 `runtime`、`next_cursor` 与最新若干条活动，避免大回包直接灌爆上下文或撞
 * 100KB 编排层截断而丢失游标。
 */
export function boundWorkerActivityPayload<
  T extends { readonly activities: ReadonlyArray<WorkerActivity>; readonly next_cursor?: string },
>(
  payload: T,
  maxBytes = WORKER_ACTIVITY_MAX_BYTES,
): T & { readonly truncated?: true; readonly omitted_earlier_count?: number } {
  if (byteLength(JSON.stringify(payload)) <= maxBytes || payload.activities.length === 0) {
    return payload
  }

  let low = 1
  let high = payload.activities.length - 1
  let bestPayload: (T & { readonly truncated: true; readonly omitted_earlier_count: number }) | undefined
  while (low <= high) {
    const mid = Math.floor((low + high) / 2)
    const candidate = {
      ...payload,
      activities: payload.activities.slice(mid),
      truncated: true as const,
      omitted_earlier_count: mid,
    }
    if (byteLength(JSON.stringify(candidate)) <= maxBytes) {
      bestPayload = candidate
      high = mid - 1
    } else {
      low = mid + 1
    }
  }
  if (bestPayload) return bestPayload

  const omittedCount = payload.activities.length - 1
  const last = payload.activities[omittedCount]
  const buildSingle = (entry: WorkerActivity) => ({
    ...payload,
    activities: [entry],
    truncated: true as const,
    omitted_earlier_count: omittedCount,
  })
  const detailStripped: WorkerActivity = 'detail' in last && last.detail !== undefined
    ? { ...last, detail: ACTIVITY_DETAIL_TRUNCATED }
    : last
  const detailStrippedPayload = buildSingle(detailStripped)
  if (byteLength(JSON.stringify(detailStrippedPayload)) <= maxBytes) {
    return detailStrippedPayload
  }

  const hasText = detailStripped.text !== undefined
  const emptyEntry: WorkerActivity = {
    ...detailStripped,
    summary: '',
    ...(hasText ? { text: '' } : {}),
  }
  const basePayload = buildSingle(emptyEntry)
  const baseBytes = byteLength(JSON.stringify(basePayload))
  if (baseBytes >= maxBytes) return basePayload

  const available = maxBytes - baseBytes
  const summaryBudget = hasText ? Math.floor(available / 2) : available
  const summary = boundJsonString(detailStripped.summary, summaryBudget + 2, ACTIVITY_TEXT_TRUNCATED_SUFFIX)
  const afterSummaryEntry: WorkerActivity = { ...emptyEntry, summary }
  if (!hasText) return buildSingle(afterSummaryEntry)

  const afterSummaryBytes = byteLength(JSON.stringify(buildSingle(afterSummaryEntry)))
  const remaining = Math.max(0, maxBytes - afterSummaryBytes)
  const text = boundJsonString(detailStripped.text!, remaining + 2, ACTIVITY_TEXT_TRUNCATED_SUFFIX)
  return buildSingle({ ...afterSummaryEntry, text })
}

export interface WorkerToolsContext {
  /** Current manager session: worker owner and list_workers scope. */
  readonly managerKey: ManagerKey
  /** 当前 episode 的 trace id(可跳转);填入 `origin.spawned_by_episode`。 */
  readonly episodeId?: string
  /**
   * spawn 成功回调(P6-A §6.6):把 worker ID 追加进当前 episode trace 的 spawned_worker_ids。
   * 与 `origin.spawned_by_episode` 同一 episode ID,两处必须一致。
   */
  readonly onWorkerSpawned?: (workerId: string) => void
  /** 权限身份:以谁的名义派发这个 worker;填入 `origin.creator_friend_id`。 */
  readonly creatorFriendId?: string
  /**
   * 上面那个身份**算好的权限档位**(§8.2"manager 算好结果随 spawn 下传"),填入
   * `SpawnWorkerParams.principal_permissions`。
   *
   * 与 `creatorFriendId` 严格同源、同一时刻取:worker 拿到的是这一份**快照**,spawn 之后
   * 不再变(见 `BuiltinRuntimeContext.principal_permissions`)。缺省 = 无发起人档位,worker
   * 退回自己的固定档位。
   */
  readonly principalPermissions?: ResolvedPermissions
  /** 结果回报目标,默认 = 当前 session(protocol-agent-v3 §3)。 */
  readonly reportTo: { channel_id: string; session_id: string }
  /** 可信的完整 Manager target；缺少会话类型时不签发 Agent CLI credential。 */
  readonly targetSession?: { channel_id: string; session_id: string; type: 'private' | 'group' }
  /** Opaque credential factory; only legacy terminal continuation consumes its result. */
  readonly legacyContinuationAuth?: (managerKey: ManagerKey) => LegacyContinuationAuth | undefined
  /**
   * 本次唤醒的触发来源,填入 `origin.trigger_type`;缺省 'message'。给 scheduled 路由
   * (Task 8)/system 场景预留——本任务只加这个可选出口,不在这里做路由判断。
   */
  readonly triggerType?: LedgerWorker['origin']['trigger_type']
}

export interface WorkerToolsDeps {
  readonly requestControl?: WorkerRequestControl
  readonly requestGuard?: WorkerRequestGuard
  readonly voice?: boolean
  readonly readWorkerSubagents?: (params: ListWorkerSubagentsParams) => Promise<ListWorkerSubagentsResult>
  readonly readWorkerSubagentDetail?: (params: GetWorkerSubagentDetailParams) => Promise<GetWorkerSubagentDetailResult>
  readonly readWorkerSubagentTrace?: (params: GetWorkerSubagentTraceParams) => Promise<GetWorkerSubagentTraceResult>
  readonly authorizeProjectRead?: (workspaceRoot: string) => Promise<string>
  readonly harness: WorkerHarness
  /** Current task board snapshot used for the shared continuation view. */
  readonly readWorkboard?: (managerKey: ManagerKey) => Promise<ManagerWorkboard>
  /** Agent-owned structured session projection; manager never receives a native session path. */
  readonly readWorkerActivity?: (params: {
    worker_id: string
    incarnation_id?: string
    after?: string
    view: 'assistant' | 'all'
  }) => Promise<{
    incarnation_id: string
    activities: WorkerActivity[]
    next_cursor?: string
    unavailable_reason?: string
  }>
  /** Request-owned delivery proof may use its fixed private target; it cannot settle another request. */
  readonly hasSuccessfulWorkerDelivery?: (worker: LedgerWorker, turnId: string) => boolean | Promise<boolean>
  /** Host-authorized, successfully read frozen turn; never supplied by the model as delivery proof. */
  readonly onWorkerTurnInspected?: (worker: LedgerWorker, turnId: string) => void
  /** Exact report target must have accepted a send_message in this Manager episode. */
  readonly hasSuccessfulSendMessageTo?: (target: { channel_id: string; session_id: string }) => boolean
  /** A continued turn needs an actual same-episode input/continuation action. */
  readonly hasContinuedWorker?: (workerId: string) => boolean
  readonly onWorkerContinuation?: (workerId: string) => void
  /** P6-C §7：registry snapshot 只读 getter（list_worker_implementations 用）。 */
  readonly workerImplSnapshot?: () => {
    revision: number
    default_impl: string
    preference: Record<string, string>
    statuses: Array<{
      impl: string
      enabled: boolean
      installed: boolean
      version?: string
      connection_mode?: string
      capabilities?: unknown
      verification: string
      verification_stale?: boolean
      degraded?: string
      execution_restriction?: string
      ready: boolean
      detail?: string
    }>
    observed_at: string
  }
  /** 当前 manager 的归属:决定 spawn 的 managerKey / origin / report_to。 */
  readonly context: () => WorkerToolsContext
  /** Opaque authorization is captured by the control plane, never exposed in a tool schema/history. */
  readonly authorization?: () => MasterAuthorization | undefined
  readonly validateMasterAuthorization?: (auth: MasterAuthorization) => Promise<boolean>
}

// --- tool_result 构造辅助 ---

function ok(data: unknown): ToolCallResult {
  return { output: JSON.stringify(data), isError: false }
}

function invalid(message: string): ToolCallResult {
  return { output: message, isError: true }
}

/**
 * 把 harness 抛出的异常(`WorkerNotFoundError`/`TaskCancelledError`/`ImplAlreadyUsedError`
 * 及其它未预期异常)转成对 LLM 友好的 `tool_result` 文本——异常永不穿透成 engine 层错误。
 * 三种已知错误类本身的 message 已经足够可读(见 harness.ts 的构造函数),不需要按类型
 * 再各写一套文案;这里统一处理即可。同时 `console.error` 留一份诊断痕迹(harness 内部对
 * 自己台账/化身状态变化的失败已经有独立的事件流,这里补的是"这次工具调用本身失败了"这层,
 * 二者互补,不是重复)。
 */
function mapError(prefix: string, error: unknown): ToolCallResult {
  if (error instanceof PersonalTaskBusy) return invalid(error.message)
  const message = error instanceof Error ? error.message : String(error)
  console.error(`[worker-tools] ${prefix} failed:`, error)
  if (error instanceof QueryEstablishmentError) {
    return {
      output: JSON.stringify({
        query_id: error.query_id,
        reason_code: error.reason_code,
        reason: error.reason,
        certainty: error.certainty,
      }),
      isError: true,
    }
  }
  // P6-C：结构化 NOT_READY 的 ready_impls/reasons 必须到 Manager（C-02/C-05 的观测点）。
  const details = (error as { code?: string; details?: { ready_impls?: string[]; reasons?: Record<string, string> } })
  if (details.code === 'WORKER_IMPLEMENTATION_NOT_READY' && details.details) {
    return {
      output: `${prefix} 失败: ${message}\nready_impls: ${JSON.stringify(details.details.ready_impls ?? [])}\nreasons: ${JSON.stringify(details.details.reasons ?? {})}`,
      isError: true,
    }
  }
  if (details.code === 'WORKER_THREAD_MISMATCH') {
    return {
      output: `${prefix} 失败 [WORKER_THREAD_MISMATCH]: ${message}`,
      isError: true,
    }
  }
  return { output: `${prefix} 失败: ${message}`, isError: true }
}

const WORKER_IMPL_IDS: readonly WorkerImplId[] = ['builtin', 'claude-code', 'codex']

function isWorkerImplId(value: unknown): value is WorkerImplId {
  return typeof value === 'string' && (WORKER_IMPL_IDS as readonly string[]).includes(value)
}

function summarizeWorker(worker: LedgerWorker) {
  const mainline = worker.incarnations.filter(inc => inc.forked_from === undefined).at(-1)
  return {
    worker_id: worker.worker_id,
    manager_key: worker.manager_key,
    title: worker.task.title,
    task_status: worker.task.status,
    // 停止/关闭的 evidence 摘要:manager 据此回答"上次那事怎样了"而不必逐个查详情
    ...(worker.task.halt ? {
      task_halt: {
        halted_at: worker.task.halt.halted_at,
        halt_reason: worker.task.halt.halt_reason,
        ...(worker.task.halt.worker_self_report ? { worker_self_report: worker.task.halt.worker_self_report } : {}),
        ...(worker.task.halt.stop_unverified ? { stop_unverified: true } : {}),
        ...(worker.task.halt.detail ? { detail: worker.task.halt.detail } : {}),
      },
    } : {}),
    ...(worker.task.closed ? { task_closed: { at: worker.task.closed.at, by: worker.task.closed.by } } : {}),
    ...(worker.report_to.thread_id ? { thread_id: worker.report_to.thread_id } : {}),
    ...(mainline ? { incarnation_state: mainline.state, impl: mainline.impl } : {}),
    updated_at: worker.updated_at,
  }
}

function sortSummaries<T extends { updated_at: string; worker_id: string }>(items: T[]): T[] {
  return items.sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.worker_id.localeCompare(b.worker_id))
}

function normalizePagination(page: unknown, pageSize: unknown): { page: number; page_size: number } {
  const valid = (value: unknown, fallback: number) => typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : fallback
  return { page: valid(page, 1), page_size: Math.min(valid(pageSize, 20), 100) }
}

const ACCESS_DENIED = '执行器不存在或当前会话无权访问'

class SendToWorkerDeadlineError extends Error {
  constructor() {
    super('input delivery setup exceeded the 120 second synchronous deadline')
    this.name = 'SendToWorkerDeadlineError'
  }
}

async function awaitWithinSendToWorkerDeadline<T>(
  deadlineAt: number,
  operation: () => Promise<T>,
): Promise<T> {
  const remainingMs = deadlineAt - Date.now()
  if (remainingMs <= 0) throw new SendToWorkerDeadlineError()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SendToWorkerDeadlineError()), remainingMs)
    timer.unref?.()
  })
  try {
    return await Promise.race([Promise.resolve().then(operation), timeout])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

const WORKER_STATE_RECENT_TURNS_LIMIT = 20

async function workerState(harness: WorkerHarness, worker: LedgerWorker) {
  const mainline = worker.incarnations.filter((inc) => inc.forked_from === undefined).at(-1)
  const listTurns = (harness as { listWorkerTurns?: (workerId: string) => Promise<Awaited<ReturnType<WorkerHarness['getWorkerTurn']>>[]> }).listWorkerTurns
  const [latestTurn, allTurns, latestActivity, activeOperations, execution] = await Promise.all([
    harness.getWorkerTurn(worker.worker_id),
    typeof listTurns === 'function' ? listTurns.call(harness, worker.worker_id) : undefined,
    mainline?.incarnation_id
      ? harness.getLatestWorkerActivity(worker.worker_id, mainline.incarnation_id)
      : undefined,
    harness.getWorkerControlOperations(worker.worker_id),
    harness.getWorkerExecutionObservation(worker.worker_id),
  ])
  const recentTurns = allTurns
    ? allTurns.slice(-WORKER_STATE_RECENT_TURNS_LIMIT).flatMap((turn) => (turn ? [{
        turn_id: turn.turn_id,
        incarnation_id: turn.incarnation_id,
        completed_at: turn.completed_at,
        disposition: turn.disposition,
      }] : []))
    : undefined
  return {
    worker_id: worker.worker_id,
    task: { status: worker.task.status },
    execution,
    ...(mainline?.incarnation_id
      ? {
          mainline: {
            incarnation_id: mainline.incarnation_id,
            impl: mainline.impl,
            state: mainline.state,
          },
        }
      : {}),
    forks: worker.incarnations
      .filter((inc) => inc.forked_from !== undefined && inc.incarnation_id !== undefined && inc.query_id !== undefined)
      .map((inc) => ({
        incarnation_id: inc.incarnation_id!,
        query_id: inc.query_id!,
        state: inc.state,
      })),
    ...(latestActivity
      ? {
          latest_activity: {
            activity_id: latestActivity.activity_id,
            kind: latestActivity.kind,
            occurred_at: latestActivity.occurred_at,
          },
        }
      : {}),
    ...(latestTurn ? { latest_turn: { turn_id: latestTurn.turn_id, disposition: latestTurn.disposition } } : {}),
    ...(recentTurns
      ? {
          recent_turns: recentTurns,
          ...(allTurns && allTurns.length > WORKER_STATE_RECENT_TURNS_LIMIT ? { total_turns: allTurns.length } : {}),
        }
      : {}),
    active_operations: activeOperations,
  }
}

const frozenWorkerContextStorage = new AsyncLocalStorage<WorkerToolsContext>()

/** Execute deferred background dispatch calls under the originating turn's frozen worker context. */
export function runWithFrozenWorkerContext<T>(frozen: WorkerToolsContext, fn: () => Promise<T>): Promise<T> {
  return frozenWorkerContextStorage.run(frozen, fn)
}

export function getEffectiveWorkerContext(live: () => WorkerToolsContext): WorkerToolsContext {
  return frozenWorkerContextStorage.getStore() ?? live()
}

export function isFrozenWorkerContext(): boolean {
  return frozenWorkerContextStorage.getStore() !== undefined
}

export function buildWorkerTools(deps: WorkerToolsDeps): ToolDefinition[] {
  const { harness, context: liveContext, authorization, validateMasterAuthorization } = deps
  const context = (): WorkerToolsContext => getEffectiveWorkerContext(liveContext)
  // Capture exactly once: a tool definition belongs to one model turn. A later
  // regrant must not make an already-issued privileged closure usable again.
  const capturedAuthorization = authorization?.()
  const capturedLegacyContinuationAuth = context().legacyContinuationAuth

  const masterAuthorized = async (): Promise<boolean> => {
    return !!capturedAuthorization && !!validateMasterAuthorization && await validateMasterAuthorization(capturedAuthorization)
  }

  const authorizeLoadedWorker = async (
    found: { managerKey: ManagerKey; worker: LedgerWorker },
    callContext?: ToolCallContext,
  ): Promise<LedgerWorker> => {
    const workerId = found.worker.worker_id
    if (deps.requestGuard) {
      const bound = typeof deps.requestGuard.loadForWorker === 'function'
        ? await deps.requestGuard.loadForWorker(found)
        : await deps.requestGuard.load(workerId)
      const caller = workerRequestCaller(callContext)
      if (caller) {
        if (typeof deps.requestGuard.authorizeLoadedControl === 'function') {
          await deps.requestGuard.authorizeLoadedControl(found, bound, caller, async () => allowed)
        } else {
          await deps.requestGuard.authorizeControl(workerId, caller, async () => allowed)
        }
      } else if (bound && bound.worker.origin.request?.execution_scope !== 'group' && !await masterAuthorized()) {
        throw new Error('REQUEST_CONTEXT_REQUIRED: 执行器操作缺少当前真实请求来源')
      }
    } else if (found.worker.origin.request) {
      throw new Error('CAPABILITY_UNKNOWN: Worker request guard unavailable')
    }
    if (found.worker.manager_key === context().managerKey) return found.worker
    if (!await masterAuthorized()) throw new Error(ACCESS_DENIED)
    return found.worker
  }

  const authorizeWorker = async (workerId: string, callContext?: ToolCallContext): Promise<LedgerWorker> => {
    const found = await harness.findWorker(workerId)
    if (!found) throw new Error(ACCESS_DENIED)
    return authorizeLoadedWorker(found, callContext)
  }

  // --- spawn_worker(异步:发起即返回,任务进展由事件唤醒) ---
  //
  // 刻意**不收** `goal`:没有任何 worker 实现装配 goal 模式(builtin 的工具集硬禁
  // `set_task_goal`,见 `workers/builtin/runtime.ts` 的 `FORBIDDEN_WORKER_TOOLS`;
  // cc/codex 的 `capabilities().goalMode` 本来就是 false)。再收这个参数只会让 manager
  // 照着工具描述传、以为生效,实际静默落进台账哪儿都到不了。要 worker 目标驱动,就把目标
  // 写进 `prompt`——protocol-agent-v3 §4.3 / §6.4。
  const spawnWorker = defineTool({
    name: 'spawn_worker',
    description:
      '已有本回合或近期有效能力事实时直接派发；只有事实缺失、过期或实现/权限发生变化时才先查询一次。派发被控制面拒绝时，依据拒绝原因自行处置或向人类说明真实缺口，不重复尝试同一调用。按分工建立一个独立执行器，交付指定任务的结果。可连续调用，组织多个执行器并行推进独立工作。每个执行器有自己的上下文。' +
      '接续同一项工作且已有执行器的上下文仍有用、能有效推进时，延续/' +
      '补充/返工用 send_to_worker；复用持续无效时，关闭旧执行器后可新建，并在 prompt 中' +
      '交代当前完整要求、必要事实和产物位置，新执行器不自动继承旧上下文。异步语义:本工具在执行器化身创建完成后即返回' +
      '(不等执行器把任务做完),返回 worker_id;执行器每跑完一轮(转 idle)或结束时会作为' +
      '事件唤醒你,事件带状态和待处置回合；用 get_worker_activity 读取原生会话。省略 impl 时按部署偏好选可用执行器。system mode 只支持内置 Worker。已知项目时必须指定实际 workspace 根，同项目执行器共享文件。',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: '可脱离当前对话独立理解的任务标题，必须包含所属任务主题和本次具体执行内容；禁止使用“继续处理”“接着做”“上次那个问题”等对话指代',
        },
        prompt: {
          type: 'string',
          description: '交给执行器的任务描述/初始输入。要它目标驱动就把目标写在这里',
        },
        impl: { type: 'string', enum: WORKER_IMPL_IDS as unknown as string[], description: '执行器实现。system mode 下明确指定外部执行器时说明限制，不改派' },
        workspace: { type: 'string', description: '已确认项目在本机的实际目录；同项目复用同一路径。无法确定项目或远程查询不需要本机项目文件时省略，使用默认工作区的隔离任务目录；远程路径写入任务说明' },
        thread_id: { type: 'string', description: '可选群内 Thread ID（宿主自动装配讨论原文）；不传为主聊天' },
      },
      required: ['title', 'prompt'],
    },
    isReadOnly: false,
    call: async (input, callContext): Promise<ToolCallResult> => {
      const { title, prompt, impl, workspace, thread_id } = input as {
        title?: string
        prompt?: string
        impl?: string
        workspace?: string
        thread_id?: unknown
      }
      if (!title || typeof title !== 'string') return invalid('spawn_worker: title 必填且为字符串')
      if (!prompt || typeof prompt !== 'string') return invalid('spawn_worker: prompt 必填且为字符串')
      if (impl !== undefined && !isWorkerImplId(impl)) {
        return invalid(`spawn_worker: impl 取值非法 '${impl}',合法值: ${WORKER_IMPL_IDS.join('/')}`)
      }
      if (thread_id !== undefined && (typeof thread_id !== 'string' || thread_id.trim().length === 0)) {
        return invalid('spawn_worker: thread_id 必须为非空字符串')
      }
      const trimmedThreadId = thread_id !== undefined ? thread_id.trim() : undefined

      const ctx = context()
      if (!ctx.principalPermissions) return invalid('CAPABILITY_UNKNOWN: 缺少可信主体授权，无法新建执行器。')
      try {
        const spawnParams = {
          managerKey: ctx.managerKey,
          title,
          prompt,
          origin: {
            spawned_by_episode: ctx.episodeId,
            creator_friend_id: ctx.creatorFriendId,
            // 缺省按最常见场景填 'message';scheduled/system 场景由 context() 提供
            // triggerType 覆盖(如 Task 8 的 scheduled 路由)。
            trigger_type: ctx.triggerType ?? 'message',
          },
          report_to: {
            ...ctx.reportTo,
            ...(trimmedThreadId && trimmedThreadId !== '0' ? { thread_id: trimmedThreadId } : {}),
          },
          target_session: ctx.targetSession,
          // 权限档位随 spawn 下传并落盘(§8.2)——worker 之后所有化身都用这一份,
          // 不再回头查会话级缓存。
          principal_permissions: ctx.principalPermissions,
          impl,
          workspace,
          ...(trimmedThreadId !== undefined ? { thread_id: trimmedThreadId } : {}),
        }
        const caller = workerRequestCaller(callContext)
        const result = caller ? await harness.spawnRequestWorker(spawnParams, caller) : { status: 'spawned' as const, worker: await harness.spawnWorker(spawnParams) }
        const { worker } = result
        ctx.onWorkerSpawned?.(worker.worker_id)
        const incarnation = worker.incarnations[0]
        return ok({ status: result.status, worker_id: worker.worker_id, impl: incarnation?.impl,
          ...(incarnation && incarnation.impl !== 'legacy' ? { workspace_git: incarnation.workspace_git } : {}) })
      } catch (error) {
        const failure = mapError('spawn_worker', error)
        const code = error instanceof RpcCallError || error instanceof RuntimeRpcError ? error.code : undefined
        if (code === 'CAPACITY_WAIT') {
          return invalid(`[CAPACITY_WAIT] ${failure.output}\n请在原任务核对本次是否已派发。需要等待时，向人类说明原因，收到完成通知后再核验。`)
        }
        if (code === 'OUTCOME_UNKNOWN') {
          return invalid(`[OUTCOME_UNKNOWN] ${failure.output}\n请从原任务核实这次派发的结果，不要换工具重发。`)
        }
        return failure
      }
    },
  })

  // --- send_to_worker(同步完成一次投递尝试,worker 的回应仍由事件唤醒) ---
  const sendToWorker = defineTool({
    name: 'send_to_worker',
    description:
      '向指定执行器投递一条输入。返回 delivered 才表示执行器 adapter 已确认接受；failed 会立即给出简要原因与送达确定性。' +
      '执行器处于什么状态都能投:在跑/空闲的排进信箱,' +
      '已结束(completed/failed)的会自动复活它原来的会话接着干、上下文完整保留——所以延续、' +
      '补充、返工一个老任务都走这里,不必先判断它死活,也不必为此新开执行器。同步投递只等待一次有界尝试，' +
      '不等执行器处理完这条消息;执行器每跑完一轮或结束时' +
      '会作为事件唤醒你,事件带状态和待处置回合；用 get_worker_activity 读取原生会话。命中已 cancelled 的任务会被拒绝。' +
      '未知交互界面必须使用 respond_to_worker_ui，普通输入不提供 raw 终端旁路。' +
      '如果这条消息代表立即改变当前任务方向，设置 immediate_redirect=true；非 builtin 执行器会先由 Harness 中断当前回合，' +
      '确认中断完成后再投递；builtin 执行器不 abort，投递会在它当前执行步骤结束后的下一步之前注入（无论其当前回合多长）。',
    inputSchema: {
      type: 'object',
      properties: {
        worker_id: { type: 'string', description: '目标执行器 id' },
        text: { type: 'string', description: '要投递的文本' },
        immediate_redirect: {
          type: 'boolean',
          description: '是否立即改变当前任务方向；CLI 执行器先中断并确认完成，再投递文本。',
        },
        thread_id: { type: 'string', description: '当前请求关联的群内 Thread ID（须与创建时一致，宿主自动增量同步）；不传视为主聊天' },
      },
      required: ['worker_id', 'text'],
    },
    isReadOnly: false,
    call: async (input, callContext): Promise<ToolCallResult> => {
      const { worker_id, text, immediate_redirect, thread_id } = input as {
        worker_id?: string
        text?: string
        immediate_redirect?: unknown
        thread_id?: unknown
      }
      if (!worker_id || typeof worker_id !== 'string') return invalid('send_to_worker: worker_id 必填且为字符串')
      if (typeof text !== 'string' || text.length === 0) return invalid('send_to_worker: text 必填且为非空字符串')
      if (immediate_redirect !== undefined && typeof immediate_redirect !== 'boolean') {
        return invalid('send_to_worker: immediate_redirect 必须为布尔值')
      }
      if (thread_id !== undefined && (typeof thread_id !== 'string' || thread_id.trim().length === 0)) {
        return invalid('send_to_worker: thread_id 必须为非空字符串')
      }
      const trimmedThreadId = thread_id !== undefined ? thread_id.trim() : undefined

      const deadlineAt = Date.now() + INPUT_DELIVERY_TIMEOUT_MS
      try {
        const worker = await awaitWithinSendToWorkerDeadline(deadlineAt, () => authorizeWorker(worker_id, callContext))
        const legacyContinuationAuth = capturedLegacyContinuationAuth?.(worker.manager_key)
        const requestCaller = workerRequestCaller(callContext)
        const result = await harness.sendToWorker(worker_id, text, {
          managerKey: context().managerKey,
          deadline_at: new Date(deadlineAt).toISOString(),
          ...(requestCaller ? { requestCaller, authorize: async () => { await authorizeWorker(worker_id, callContext) } } : {}),
          ...(immediate_redirect !== undefined ? { immediate_redirect } : {}),
          ...(trimmedThreadId !== undefined ? { thread_id: trimmedThreadId } : {}),
          ...(legacyContinuationAuth ? { legacyContinuationAuth } : {}),
        })
        if (result.status === 'delivered' && !isFrozenWorkerContext()) deps.onWorkerContinuation?.(worker_id)
        return ok(result)
      } catch (error) {
        return mapError(`send_to_worker(${worker_id})`, error)
      }
    },
  })

  // --- query_worker（同步确认 fork + 首问建立；回答继续异步执行） ---
  const queryWorker = defineTool({
    name: 'query_worker',
    description:
      '从执行器当前主线上下文建立独立执行分支，回答或执行新请求，主线继续运行。分支可使用既有授权内的工具。' +
      '只有执行分支已创建、首个请求已接受且化身已落账后才返回 started + query_id + fork_incarnation_id；' +
      '建立失败会在本次调用直接返回原因。分支执行仍异步，完成或失败后会通知你；' +
      '需要过程证据时，用 get_worker_activity 传入返回的 fork_incarnation_id 作为 incarnation_id 读取。',
    inputSchema: {
      type: 'object',
      properties: {
        worker_id: { type: 'string', description: '目标执行器 id' },
        question: { type: 'string', description: '交给执行分支回答或执行的新请求，包含目标、必要事实和交付要求' },
      },
      required: ['worker_id', 'question'],
    },
    isReadOnly: false,
    call: async (input, callContext): Promise<ToolCallResult> => {
      const { worker_id, question } = input as { worker_id?: string; question?: string }
      if (!worker_id || typeof worker_id !== 'string') return invalid('query_worker: worker_id 必填且为字符串')
      if (!question || typeof question !== 'string') return invalid('query_worker: question 必填且为字符串')

      try {
        await authorizeWorker(worker_id, callContext)
        const requestCaller = workerRequestCaller(callContext)
        const result = await harness.queryWorker(worker_id, question, {
          managerKey: context().managerKey,
          ...(requestCaller ? { requestCaller, authorize: async () => { await authorizeWorker(worker_id, callContext) } } : {}),
        })
        return ok(result)
      } catch (error) {
        return mapError(`query_worker(${worker_id})`, error)
      }
    },
  })

  const inspectWorkspaceGit = defineTool({
    name: 'inspect_workspace_git',
    description: '按当前回合文件读取授权，实时核验执行器主线工作区 Git 状态与化身启动基线；提交和干净状态不单独证明完成。',
    inputSchema: { type: 'object', properties: { worker_id: { type: 'string' } }, required: ['worker_id'], additionalProperties: false },
    isReadOnly: true,
    async call(input, callContext) {
      if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.worker_id !== 'string' || !input.worker_id || Object.keys(input).some((key) => key !== 'worker_id')) {
        return invalid('inspect_workspace_git 只接受 worker_id')
      }
      try {
        await authorizeWorker(input.worker_id, callContext)
        if (!deps.authorizeProjectRead) throw new Error('当前回合没有项目读取授权')
        return ok(await harness.inspectWorkspaceGit(input.worker_id, deps.authorizeProjectRead))
      } catch (error) { return mapError('inspect_workspace_git', error) }
    },
  })

  const getWorkerState = defineTool({
    name: 'get_worker_state',
    description: '读取整体任务状态、父执行器状态、活动子任务、待交付通知与最近回合索引（recent_turns，可凭 turn_id 调 get_worker_turn 回查历史回合完整汇报）。父级 idle 不代表整体停止；来源不可用时明确 unknown，不读取终端。',
    inputSchema: {
      type: 'object',
      properties: { worker_id: { type: 'string', description: '目标执行器 id' } },
      required: ['worker_id'],
    },
    isReadOnly: true,
    call: async (input, callContext): Promise<ToolCallResult> => {
      const workerId = (input as { worker_id?: string }).worker_id
      if (!workerId || typeof workerId !== 'string') return invalid('get_worker_state: worker_id 必填且为字符串')
      try {
        return ok(await workerState(harness, await authorizeWorker(workerId, callContext)))
      } catch (error) {
        return mapError(`get_worker_state(${workerId})`, error)
      }
    },
  })

  const getWorkerActivity = defineTool({
    name: 'get_worker_activity',
    description:
      '读取执行器原生增量活动。view=assistant（默认）仅文本；all 含工具及脱敏错误。after 为上次游标，换 view 时不传。' +
      '游标变化不代表新活动，空结果不证明完成或无错误；读完所需证据、没有其他可推进工作且只缺异步结果时，直接结束本轮，不再调用工具；系统会在结果到达后自动恢复执行。',
    inputSchema: {
      type: 'object',
      properties: {
        worker_id: { type: 'string', description: '目标执行器 id' },
        incarnation_id: { type: 'string', description: '可选的稳定化身 id，缺省主线化身' },
        after: { type: 'string', description: '上次返回的 opaque cursor' },
        view: { type: 'string', enum: ['assistant', 'all'], description: 'assistant 为默认，all 含工具活动与错误证据' },
      },
      required: ['worker_id'],
    },
    isReadOnly: true,
    call: async (input, callContext): Promise<ToolCallResult> => {
      const { worker_id, incarnation_id, after, view } = input as {
        worker_id?: string
        incarnation_id?: string
        after?: string
        view?: 'assistant' | 'all'
      }
      if (!worker_id || typeof worker_id !== 'string') return invalid('get_worker_activity: worker_id 必填且为字符串')
      if (incarnation_id !== undefined && typeof incarnation_id !== 'string') return invalid('get_worker_activity: incarnation_id 必须是字符串')
      if (after !== undefined && typeof after !== 'string') return invalid('get_worker_activity: after 必须是字符串')
      if (view !== undefined && view !== 'assistant' && view !== 'all') return invalid('get_worker_activity: view 只能是 assistant 或 all')
      try {
        await authorizeWorker(worker_id, callContext)
        if (!deps.readWorkerActivity) throw new Error('worker activity reader is unavailable')
        const result = await deps.readWorkerActivity({
          worker_id,
          ...(incarnation_id !== undefined ? { incarnation_id } : {}),
          ...(after !== undefined ? { after } : {}),
          view: view ?? 'assistant',
        })
        return ok(boundWorkerActivityPayload({ worker_id, view: view ?? 'assistant', ...result }))
      } catch (error) {
        return mapError(`get_worker_activity(${worker_id})`, error)
      }
    },
  })

  const getWorkerTurn = defineTool({
    name: 'get_worker_turn',
    description: '读取执行器最近一个待处置回合，或按 turn_id 精确读取。默认返回收尾正文；需要过程证据时用 view=activity。next_cursor 非空时继续分页读取同一回合。回合只表示执行器已停在一个可处理边界，不等于任务成功或已经向人类交付。',
    inputSchema: {
      type: 'object',
      properties: {
        worker_id: { type: 'string', description: '目标执行器 id' },
        turn_id: { type: 'string', description: '可选的具体回合 id' },
        view: { type: 'string', enum: ['result', 'activity'], description: '默认 result 读取收尾正文；activity 读取过程 JSONL' },
        cursor: { type: 'string', description: '上一页返回的 next_cursor' },
      },
      required: ['worker_id'],
    },
    isReadOnly: true,
    call: async (input, callContext): Promise<ToolCallResult> => {
      const params = input as unknown as GetWorkerTurnParams
      const { worker_id, turn_id, view, cursor } = params
      if (!worker_id || typeof worker_id !== 'string') return invalid('get_worker_turn: worker_id 必填且为字符串')
      if (turn_id !== undefined && typeof turn_id !== 'string') return invalid('get_worker_turn: turn_id 必须是字符串')
      if (view !== undefined && view !== 'result' && view !== 'activity') return invalid('get_worker_turn: view 只能是 result 或 activity')
      if (cursor !== undefined && typeof cursor !== 'string') return invalid('get_worker_turn: cursor 必须是字符串')
      try {
        const worker = await authorizeWorker(worker_id, callContext)
        const pageCursor = readTurnCursor(params)
        const turn = await harness.getWorkerTurn(worker_id, pageCursor?.turn_id ?? turn_id)
        const activity = turn && (view === 'activity' || !turn.completion_result)
          ? await harness.getWorkerTurnActivities(turn) : undefined
        const body = view === 'activity' ? {
          source: activity?.events.length ? 'activity' as const : 'unavailable' as const,
          content: activity?.events.map((event) => JSON.stringify(event) + '\n').join('') ?? '',
          ...(activity?.unavailableReason ? { unavailable_reason: activity.unavailableReason } : {}),
        } : turn?.completion_result ?? extractWorkerCompletion(activity?.events ?? [], undefined, activity?.unavailableReason)
        const page = pageWorkerTurn(params, turn, body)
        if (turn) deps.onWorkerTurnInspected?.(worker, turn.turn_id)
        return ok(page)
      } catch (error) {
        return mapError(`get_worker_turn(${worker_id})`, error)
      }
    },
  })

  const requestWorkerInterrupt = defineTool({
    name: 'request_worker_interrupt',
    description: '请求中断执行器当前主线回合。返回持久化 control operation；请求被接受不等于已经中断，需以 operation status 和后续事件为准。',
    inputSchema: {
      type: 'object',
      properties: { worker_id: { type: 'string', description: '目标执行器 id' } },
      required: ['worker_id'],
    },
    isReadOnly: false,
    call: async (input, callContext): Promise<ToolCallResult> => {
      const workerId = (input as { worker_id?: string }).worker_id
      if (!workerId || typeof workerId !== 'string') return invalid('request_worker_interrupt: worker_id 必填且为字符串')
      try {
        await authorizeWorker(workerId, callContext)
        return ok({ operation: await harness.requestWorkerInterrupt(workerId) })
      } catch (error) {
        return mapError(`request_worker_interrupt(${workerId})`, error)
      }
    },
  })

  const requestWorkerStop = defineTool({
    name: 'request_worker_stop',
    description: '撤回指定且确未派发的等待任务，返回 withdrawn 与 worker_id。已启动时停止主线、已登记 fork 和可核实的自有执行，返回 operation；受理不等于已停止，核实后才关闭，存疑为 unknown。',
    inputSchema: {
      type: 'object',
      properties: { worker_id: { type: 'string', description: '目标执行器 id' } },
      required: ['worker_id'],
    },
    isReadOnly: false,
    call: async (input, callContext): Promise<ToolCallResult> => {
      const workerId = (input as { worker_id?: string }).worker_id
      if (!workerId || typeof workerId !== 'string') return invalid('request_worker_stop: worker_id 必填且为字符串')
      try {
        const worker = await authorizeWorker(workerId, callContext)
        if (worker.capacity_wait) {
          const caller = workerRequestCaller(callContext)
          if (!caller) return invalid(ACCESS_DENIED)
          await harness.withdrawWaitingWorker(worker, caller)
          return ok({ withdrawn: true, worker_id: workerId })
        }
        return ok({ operation: await harness.requestWorkerStop(workerId) })
      } catch (error) {
        return mapError(`request_worker_stop(${workerId})`, error)
      }
    },
  })

  const respondToWorkerUi = defineTool({
    name: 'respond_to_worker_ui',
    description: '对未知执行器 UI 的一次性快照作答。结合状态和原生会话判断；只有需要诊断未知界面时才读取终端。只能选择 interaction_required 事件中给出的 action_id；文本 action 才传 text。snapshot_id 过期、已使用或化身变化都会被拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        worker_id: { type: 'string', description: '目标执行器 id' },
        snapshot_id: { type: 'string', description: 'interaction_required 事件返回的快照 id' },
        action_id: { type: 'string', description: 'interaction_required 的 actions 中一个 action_id' },
        text: { type: 'string', description: '仅 text action 需要的明确文本回答' },
      },
      required: ['worker_id', 'snapshot_id', 'action_id'],
    },
    isReadOnly: false,
    call: async (input, callContext): Promise<ToolCallResult> => {
      const { worker_id, snapshot_id, action_id, text } = input as { worker_id?: string; snapshot_id?: string; action_id?: string; text?: string }
      if (!worker_id || typeof worker_id !== 'string') return invalid('respond_to_worker_ui: worker_id 必填且为字符串')
      if (!snapshot_id || typeof snapshot_id !== 'string') return invalid('respond_to_worker_ui: snapshot_id 必填且为字符串')
      if (!action_id || typeof action_id !== 'string') return invalid('respond_to_worker_ui: action_id 必填且为字符串')
      if (text !== undefined && typeof text !== 'string') return invalid('respond_to_worker_ui: text 必须是字符串')
      try {
        await authorizeWorker(worker_id, callContext)
        return ok(await harness.respondToWorkerUi(worker_id, snapshot_id, action_id, text))
      } catch (error) {
        return mapError(`respond_to_worker_ui(${worker_id})`, error)
      }
    },
  })

  const resolveWorkerTurn = defineTool({
    name: 'resolve_worker_turn',
    description:
      deps.voice ? '标记一个已检查的执行器回合如何处置。reported 或 asked_human 必须已有与该执行器原回报关联的真实正式交付：当前语音会话以实际播放完成为准，其它渠道以发送工具成功投递为准。语音待交付不算成功，可结束本回合等待投递，不要重复输出同一结果或重做任务。continued 必须已实际续办；suppressed 必须写明原因。' : ('标记一个已检查的执行器回合如何处置。reported 或 asked_human 必须已向该执行器的 report_to 成功发送；' +
      'continued 必须已实际续办；suppressed 必须写明原因。'),
    inputSchema: {
      type: 'object',
      properties: {
        worker_id: { type: 'string', description: '目标执行器 id' },
        turn_id: { type: 'string', description: 'get_worker_turn 返回的回合 id' },
        resolution: { type: 'string', enum: ['continued', 'reported', 'asked_human', 'suppressed'], description: '本回合的处置结果' },
        reason: { type: 'string', description: 'suppressed 时必填的审计原因' },
      },
      required: ['worker_id', 'turn_id', 'resolution'],
    },
    isReadOnly: false,
    call: async (input, callContext): Promise<ToolCallResult> => {
      const { worker_id, turn_id, resolution, reason } = input as {
        worker_id?: string
        turn_id?: string
        resolution?: WorkerTurnResolution
        reason?: string
      }
      if (!worker_id || typeof worker_id !== 'string') return invalid('resolve_worker_turn: worker_id 必填且为字符串')
      if (!turn_id || typeof turn_id !== 'string') return invalid('resolve_worker_turn: turn_id 必填且为字符串')
      if (resolution !== 'continued' && resolution !== 'reported' && resolution !== 'asked_human' && resolution !== 'suppressed') {
        return invalid('resolve_worker_turn: resolution 只能是 continued、reported、asked_human 或 suppressed')
      }
      if (reason !== undefined && typeof reason !== 'string') return invalid('resolve_worker_turn: reason 必须是字符串')
      try {
        const worker = await authorizeWorker(worker_id, callContext)
        if ((resolution === 'reported' || resolution === 'asked_human') && !(deps.hasSuccessfulWorkerDelivery
          ? await deps.hasSuccessfulWorkerDelivery(worker, turn_id) : deps.hasSuccessfulSendMessageTo?.(worker.report_to))) {
          throw new Error(deps.voice ? '本 Manager 回合尚未向该执行器的 report_to 完成正式交付，不能把该回合标记为已交付；当前语音回复需实际播放完成，其它渠道消息需成功投递。' : '本 Manager 回合尚未向该 worker 的 report_to 成功调用 send_message，不能把 worker turn 标记为已交付')
        }
        if (resolution === 'continued' && !deps.hasContinuedWorker?.(worker_id)) {
          throw new Error('本 Manager 回合尚未对该 worker 执行实际续办动作，不能标记为 continued')
        }
        if (resolution === 'suppressed' && !reason?.trim()) {
          throw new Error('suppressed 必须提供非空 reason')
        }
        const { completion_result: _internal, ...turn } = await harness.resolveWorkerTurn(worker_id, turn_id, resolution, reason?.trim())
        return ok({
          worker_id,
          turn_id: turn.turn_id,
          disposition: turn.disposition,
        })
      } catch (error) {
        return mapError(`resolve_worker_turn(${worker_id})`, error)
      }
    },
  })

  // --- get_worker_terminal(同步:完整终端视图) ---
  const getWorkerTerminal = defineTool({
    name: 'get_worker_terminal',
    description:
      '同步读取执行器化身当前完整终端画面、最终画面或 headless 纯文本。每次调用都是完整替换，' +
      '没有 offset/增量；缺省读主线化身，侧问结果传 query_worker 返回的 fork_seq。',
    inputSchema: {
      type: 'object',
      properties: {
        worker_id: { type: 'string', description: '目标执行器 id' },
        seq: { type: 'number', description: '读侧问分支的答案时传 query 事件里给出的 seq;缺省读主线化身' },
      },
      required: ['worker_id'],
    },
    isReadOnly: true,
    call: async (input, callContext): Promise<ToolCallResult> => {
      const { worker_id, seq } = input as { worker_id?: string; seq?: number }
      if (!worker_id || typeof worker_id !== 'string') return invalid('get_worker_terminal: worker_id 必填且为字符串')

      try {
        await authorizeWorker(worker_id, callContext)
        const terminal = await harness.getWorkerTerminal(worker_id, {
          seq, authorize: () => authorizeWorker(worker_id, callContext),
        })
        return ok({ worker_id, terminal })
      } catch (error) {
        return mapError(`get_worker_terminal(${worker_id})`, error)
      }
    },
  })

  const listWorkers = defineTool({
    name: 'list_workers',
    description:
      '列出当前会话可决策的执行器。默认返回真实执行中和按项目限额的续办候选；' +
      '需要查看历史时显式 include_terminal=true 并分页，不提供搜索。需要继续、返工或汇报进度时先列出。',
    inputSchema: {
      type: 'object',
      properties: {
        include_terminal: { type: 'boolean', description: '是否包含已完成/失败/取消的历史；默认 false' },
        page: { type: 'number', description: '历史分页页码，从1开始；默认1' },
        page_size: { type: 'number', description: '每页数量，默认20，最大100' },
      },
    },
    isReadOnly: true,
    call: async (input, callContext): Promise<ToolCallResult> => {
      try {
        const params = input as { include_terminal?: boolean; page?: number; page_size?: number }
        const managerKey = context().managerKey
        const candidates = await harness.listWorkers(managerKey)
        const all: LedgerWorker[] = []
        for (const worker of candidates) {
          try {
            await authorizeLoadedWorker({ managerKey: worker.manager_key, worker }, callContext)
            all.push(worker)
          }
          catch (error) {
            const reason = error instanceof Error ? error.message : ''
            if (!reason.startsWith('PERMISSION_DENIED:') && !reason.startsWith('REQUEST_CONTEXT_REQUIRED:')) throw error
          }
        }
        const board = deps.readWorkboard ? await deps.readWorkboard(managerKey) : {
          manager_key: managerKey,
          objectives: [],
          archive: [],
        }
        const view = await harness.workerView(all, board)
        const terminal = view.history
        const selected = params.include_terminal
          ? all
          : [...new Map([...view.executing, ...view.candidates, ...view.attention].map(worker => [worker.worker_id, worker])).values()]
        const kind = workerViewKinds(view)
        const sorted = sortSummaries(selected.map(worker => ({ ...summarizeWorker(worker), view_kind: kind.get(worker.worker_id) ?? 'retiring' })))
        const pagination = normalizePagination(params.page, params.page_size)
        const offset = (pagination.page - 1) * pagination.page_size
        return ok({
          workers: sorted.slice(offset, offset + pagination.page_size),
          total_active: all.filter(worker => worker.task.status !== 'closed').length,
          total_running: view.executing.filter(worker => worker.task.status !== 'queued').length,
          total_queued: view.executing.filter(worker => worker.task.status === 'queued').length,
          total_candidates: view.candidates.length,
          total_attention: view.attention.length,
          total_terminal: terminal.length,
          pagination: {
            ...pagination,
            total_items: sorted.length,
            total_pages: Math.ceil(sorted.length / pagination.page_size),
          },
        })
      } catch (error) { return mapError('list_workers', error) }
    },
  })

  const listWorkerImplementations = defineTool({
    name: 'list_worker_implementations',
    description:
      '列出执行器实现（builtin/claude-code/codex）的当前状态：enabled/ready/' +
      'capabilities/preference/default 与脱敏原因。需要选择实现或回应用户偏好时先查；' +
      'default 和 preference 是已保存的偏好。是否可派用看当前 ready，有 execution_restriction 时说明该限制。',
    inputSchema: { type: 'object', properties: {} },
    isReadOnly: true,
    call: async (): Promise<ToolCallResult> => {
      try {
        if (!deps.workerImplSnapshot) throw new Error('worker implementation registry not available')
        const snapshot = deps.workerImplSnapshot()
        return ok({
          revision: snapshot.revision,
          default_impl: snapshot.default_impl,
          preference: snapshot.preference,
          observed_at: snapshot.observed_at,
          implementations: snapshot.statuses.map((st) => ({
            impl: st.impl,
            enabled: st.enabled,
            ready: st.ready,
            installed: st.installed,
            version: st.version,
            connection_mode: st.connection_mode,
            capabilities: st.capabilities,
            verification: st.verification,
            ...(st.verification_stale ? { verification_stale: true } : {}),
            ...(st.degraded ? { degraded: st.degraded } : {}),
            ...(st.execution_restriction ? { execution_restriction: st.execution_restriction } : {}),
            ...(st.detail ? { detail: st.detail } : {}),
          })),
        })
      } catch (error) { return mapError('list_worker_implementations', error) }
    },
  })

  const getWorkerDetail = defineTool({
    name: 'get_worker_detail',
    description: '读取一个执行器的完整详情。当前会话只能读取自己的执行器。',
    inputSchema: { type: 'object', properties: { worker_id: { type: 'string' } }, required: ['worker_id'] },
    isReadOnly: true,
    call: async (input, callContext): Promise<ToolCallResult> => {
      const workerId = (input as { worker_id?: string }).worker_id
      if (!workerId) return invalid('get_worker_detail: worker_id 必填且为字符串')
      try {
        const worker = await authorizeWorker(workerId, callContext)
        return ok({ worker, execution: await harness.getWorkerExecutionObservation(workerId) })
      }
      catch (error) { return mapError(`get_worker_detail(${workerId})`, error) }
    },
  })

  const childTools = [
    { name: 'list_worker_subagents', description: '列出当前会话执行器的直接子 Agent：任务、状态和起止时间；不递归。可用 incarnation_id 限定化身。', extra: 'incarnation_id' },
    { name: 'get_worker_subagent_detail', description: '读取当前会话执行器一个直接子 Agent 的任务与状态；仅观察，不发送消息或控制子任务。' },
    { name: 'get_worker_subagent_trace', description: '按需读取直接子 Agent 的独立脱敏执行记录：已记录的委派上下文、工具、错误与结果。cursor 为上次 opaque 游标；不可用不代表没有执行。', extra: 'cursor' },
  ].map(({ name, description, extra }) => {
    const isList = name === 'list_worker_subagents'
    const required = isList ? ['worker_id'] : ['worker_id', 'subagent_id']
    const allowed = [...required, ...(extra ? [extra] : [])]
    return defineTool({
      name, description, isReadOnly: true,
      inputSchema: {
        type: 'object',
        properties: {
          worker_id: { type: 'string' },
          ...(isList ? {} : { subagent_id: { type: 'string' } }),
          ...(extra ? { [extra]: { type: 'string' } } : {}),
        },
        required,
        additionalProperties: false,
      },
      async call(input, callContext) {
        const params = input as { worker_id?: string; subagent_id?: string; incarnation_id?: string; cursor?: string }
        if (!params || typeof params !== 'object' || Array.isArray(params)
          || Object.keys(params).some(key => !allowed.includes(key))
          || typeof params.worker_id !== 'string' || !params.worker_id
          || (!isList && (typeof params.subagent_id !== 'string' || !params.subagent_id))
          || (extra && params[extra as 'cursor' | 'incarnation_id'] !== undefined && typeof params[extra as 'cursor' | 'incarnation_id'] !== 'string')) return invalid(`${name}: invalid parameters`)
        try {
          await authorizeWorker(params.worker_id, callContext)
          if (isList) {
            if (!deps.readWorkerSubagents) throw new Error('child reader unavailable')
            const result = await deps.readWorkerSubagents(params as ListWorkerSubagentsParams)
            if (result.subagents.some(child => child.worker_id !== params.worker_id)) throw new Error(ACCESS_DENIED)
            return ok(result)
          }
          if (!deps.readWorkerSubagentDetail) throw new Error('child reader unavailable')
          // Validate direct membership before trace/cursor reads, independently of Admin RPC access.
          const detail = await deps.readWorkerSubagentDetail(params as GetWorkerSubagentDetailParams)
          if (detail.subagent.worker_id !== params.worker_id || detail.subagent.subagent_id !== params.subagent_id) throw new Error(ACCESS_DENIED)
          if (name === 'get_worker_subagent_detail') return ok(detail)
          if (!deps.readWorkerSubagentTrace) throw new Error('child trace reader unavailable')
          return ok(await deps.readWorkerSubagentTrace(params as GetWorkerSubagentTraceParams))
        } catch (error) { return mapError(name, error) }
      },
    })
  })

  const listAllWorkers = capturedAuthorization ? defineTool({
    name: 'list_all_workers',
    description: '仅 Master 可用：跨会话列出执行器精简摘要，支持 manager_key/status/分页过滤。',
    inputSchema: {
      type: 'object', properties: {
        manager_key: { type: 'string' }, status: { oneOf: [{ type: 'string', enum: ['queued', 'running', 'halted', 'closed'] }, { type: 'array', items: { type: 'string', enum: ['queued', 'running', 'halted', 'closed'] } }] },
        page: { type: 'number' }, page_size: { type: 'number' },
      },
    },
    isReadOnly: true,
    call: async (input, callContext): Promise<ToolCallResult> => {
      try {
        if (!await masterAuthorized()) return invalid(ACCESS_DENIED)
        const p = input as { manager_key?: string; status?: TaskStatus | TaskStatus[]; page?: number; page_size?: number }
        const status = p.status === undefined ? undefined : (Array.isArray(p.status) ? p.status : [p.status])
        const pagination = normalizePagination(p.page, p.page_size)
        const summaries = sortSummaries((await harness.listAllWorkers())
          .filter(({ worker }) => (!p.manager_key || worker.manager_key === p.manager_key) && (!status || status.includes(worker.task.status)))
          .map(({ worker }) => summarizeWorker(worker)))
        const total_items = summaries.length
        const start = (pagination.page - 1) * pagination.page_size
        return ok({ items: summaries.slice(start, start + pagination.page_size), pagination: {
          ...pagination, total_items, total_pages: Math.ceil(total_items / pagination.page_size),
        } })
      } catch (error) { return mapError('list_all_workers', error) }
    },
  }) : undefined

  const tools = [
    spawnWorker,
    sendToWorker,
    queryWorker,
    ...childTools,
    getWorkerState,
    inspectWorkspaceGit,
    getWorkerActivity,
    getWorkerTurn,
    requestWorkerInterrupt,
    requestWorkerStop,
    respondToWorkerUi,
    resolveWorkerTurn,
    getWorkerTerminal,
    listWorkers,
    getWorkerDetail,
    listWorkerImplementations,
    ...(listAllWorkers ? [listAllWorkers] : []),
  ]
  return deps.requestControl ? tools.map(tool => bindWorkerRequestTool(tool, deps.requestControl!)) : tools
}
