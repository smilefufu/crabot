import type { WorkerConnectionAdmission } from '../connections/admission.js'
import { currentWorkerLaunch, type PersonalWorkerPresences } from './personal-worker-presence.js'
import type { PersonalTaskAdmission } from './personal-task-admission.js'
import { isDeepStrictEqual } from 'node:util'
import { captureWorkspaceRelocationWorkers, assertWorkspaceRelocationWorkersCurrent, type WorkspaceRelocationWorker, type WorkspaceRelocationStopJournal, type WorkspaceRelocationStopResult } from './workspace-relocation-scope.js'
import { ExecutionAdmissions } from '../../core/execution-admissions.js'
import { assertExecutionProtection, assertHostExecutionAllowed, ExecutionProtectionError } from '../../engine/execution-protection.js'
import { projectWorkspaceExecution } from './workspace-execution.js'
import { executionAdmission, externalExecutionRestriction, originalExecutionRestriction } from '../execution-policy.js'
import { sha256CanonicalJson, RuntimeRpcError } from 'crabot-shared'
import { parseVerifyManagedCodexWorkerParams, type VerifyManagedCodexWorkerParams,
  type VerifyManagedCodexWorkerResult } from 'crabot-shared/dist/admin-managed-codex-approval.js'
import type { ConversationRequestAuthority, RequestOperationFrame } from '../../manager/conversation-request-authority.js'
import { isPersonalExternalWorkerOpenAtCapacity, personalSpawnCapacity } from '../personal-external-client.js'
import { PersonalExternalWorkerSources } from '../personal-external-source.js'
import { PersonalExternalInputFailure, sendPersonalExternalInput } from '../personal-external-input.js'
import type { PersonalExternalWorkerRequest } from 'crabot-shared/dist/personal-external-worker.js'
import { requestSourceFor } from '../../manager/conversation-request-store.js'
import { openPersonalExternalSpawn, type PersonalExternalWorkerTransport } from '../personal-external-spawn.js'
import type { RequestPermissionSource } from '../../manager/request-permission-sources.js'
import { workerRequestSource, type WorkerRequestGuard } from './request-guard.js'
import { boundedRequestPermissions } from './request-permissions.js'
import { allowed, denied, checkFileAccess, type ManagedWorkspaceScope } from '../../permissions/tool-authorization.js'
import { createHash } from 'node:crypto'
import { executionObservation, persistObservation, observationFile, readObservation } from '../../permissions/execution-observation.js'
/**
 * WorkerHarness —— 生命周期编排(protocol-agent-v3 §5.2/§5.5,plans/2026-07-29-mw-p3-ledger-harness.md Task 7)。
 *
 * 职责边界:harness 编排台账(LedgerStore)/信箱(WorkerInbox)/事件流(WorkerEventLog)/workspace
 * (WorkspaceManager)与三个 WorkerAdapter 实现,是 P4 manager 唯一的调用对象。harness 不感知任何
 * adapter 内部实现细节,只经 WorkerAdapter 契约方法(provision/spawn/sendInput/kill/fork/state/…)
 * 获取运行时事实——不读 adapter 的 meta-<seq>.json。
 *
 * 锁层级(必须遵守,避免 ABBA):
 *   外层:harness 自己维护的"每 worker 一把" AsyncMutex(this.mutexes,按 worker_id 取)。
 *   内层:LedgerStore 内部按 ManagerKey 维护的另一把 AsyncMutex,完全不透明,只在单次
 *        `ledger.upsertWorker(...)` 调用内部短暂持有(mutator 是同步纯函数,写盘后立即释放)。
 * harness 从不显式持有 ledger 的锁,也从不在“持有 ledger 锁”的状态下反过来等待自己的
 * per-worker 锁——每次 upsertWorker 调用都是一次独立的、有限时长的原子读改写,不会在其
 * 内部触发对 harness per-worker 锁的等待。因此两把锁只可能是“外层→内层”单向嵌套,不存在
 * ABBA。同一 worker_id 的所有编排动作(spawnWorker 的注册段、handleStateChange、killWorker、
 * queryWorker 的判定段/落账段)都在同一把 per-worker 锁的临界区内完成“读台账 → 判断 → 写台账”,
 * 不允许 check-then-act 跨 await。
 *
 * 慢调用是否在锁内:
 *   - adapter.provision / adapter.spawn:在锁内。理由——这是"从无到有注册一个 worker"的
 *     唯一时机,必须与"台账已存在该 worker_id"这件事保持原子;锁内持有的时长等于一次
 *     spawn 编排,不是高频路径,换来的正确性(不会有第二个并发操作在半注册状态下观察到
 *     这个 worker)值得。
 *   - adapter.kill:在锁内。是"一次性、有限时长"的编排动作(不是像 sendInput 那样可能被
 *     连续高频调用的路径),放锁内换来"整个 kill 序列原子完成,不会被并发的状态回调或
 *     另一次 kill/fork 打断"的简单正确性论证,没有值得牺牲这份简单性去换取的并发收益。
 *   - adapter.sendInput / adapter.fork:都不在 harness 的 per-worker 锁内(P4 Task 4 收口,
 *     fork 从锁内挪出——见下方 queryWorker 注释)。sendToWorker 只把"查台账 + 校验
 *     cancelled + 入信箱"这段放进锁的临界区(这段不含 slow adapter 调用),真正的投递
 *     经 `WorkerInbox.flush()` 在锁外进行——inbox 自己的内部 AsyncMutex 已经保证同一信箱
 *     的并发 flush 不会重复投递。这样长时间的 tmux/CLI 调用不会长期占住 harness 的
 *     per-worker 锁,不阻塞同一 worker 上的其它编排操作(如状态回调、kill)排队等待。
 *     deliver 内部对每个 item 都重新查一次台账取当前化身(而不是在入锁那次性 snapshot),
 *     避免投递期间化身已发生变化(如被 kill/交接)却仍拿着过期 handle 投递的问题;
 *     即便如此,`flush()` 与其它编排动作之间仍存在"投递到已失效化身"的极小窗口——
 *     这属于 §5.3 透明接续要处理的场景(Task 8 范围),Task 7 只保证 WorkerExitedError
 *     会原样从 sendInput → inbox.flush → sendToWorker 向上抛出,不做拦截或伪装。
 *     queryWorker 的 adapter.fork 同理:cc 的 fork() 是 `await execFileAsync` 整个无头
 *     `claude -p` 子进程跑完(几十秒到数分钟),放锁内会让同一 worker 上并发的
 *     kill_worker/send_to_worker/再次 query_worker 全部在这把锁上排队等到 fork 落地——
 *     manager 层面表现为"人类说停,卡几分钟才生效",违反 protocol-agent-v3 §4.1"manager
 *     的 loop 内不存在阻塞等待原语"的精神(P4 Task 4 review 实测复现)。修法与 sendInput
 *     同一范式:第一段锁只做"判定 + 构造 fork 请求所需的引用"(不含 adapter.fork 调用),
 *     fork 本身在锁外执行,落地后重新取锁把 fork 化身写进台账。见 queryWorker 方法注释
 *     "锁释放期间世界会变"一节。
 *
 * onStateChange 接线契约(P4 负责实际接线,P3 只提供出口):
 *   三个 adapter(builtin/claude-code/codex)都在各自构造函数的 deps 里接受一个可选的
 *   `onStateChange?: (h, state, report?) => void`,但 HarnessDeps.adapters 要求把"已经构造好的
 *   adapter"塞进来——adapter 构造在先、harness 构造在后,没法在 adapter 构造时就拿到
 *   harness 实例的方法引用,形成先有鸡还是先有蛋的问题。
 *
 *   解法:harness 把 `handleStateChange` 做成一个公开的、构造时就绑定好 this 的箭头函数
 *   字段(调用方不需要再 .bind),接线方(P4)按以下顺序组装:
 *     1. const adapters = new Map<WorkerImplId, WorkerAdapter>()   // 先建一个空壳
 *     2. const harness = new WorkerHarness({ adapters, ... })      // 把空壳传给 harness
 *     3. 逐个构造 builtin/cc/codex adapter,构造时 onStateChange: harness.handleStateChange
 *     4. adapters.set('builtin', builtinAdapter) 等
 *   第 4 步之所以能生效:HarnessDeps.adapters 的类型是 ReadonlyMap,但底层对象仍是同一个
 *   可写 Map 引用——本实现全程只通过 `this.deps.adapters.get(impl)` 按需取值,从不在构造
 *   时把它拷贝成快照,所以第 4 步之后往里 set 的内容对 harness 立即可见。三个 adapter 的
 *   状态回调最终都指向同一个 harness 实例的 `handleStateChange`,不需要 HarnessDeps 再加字段。
 */

import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import type { AgentCliExecutionRef } from 'crabot-shared'
import type {
  WorkerAdapter,
  WorkerExecutionObservation,
  WorkerImplId,
  WorkerContractState,
  IncarnationHandle,
  IncarnationRef,
  IncarnationEndReason,
  InitialInputResult,
  StateChangeReport,
  SpawnSpec,
  WorkerUiActionDescriptor,
  WorkerUiResponse,
  CapabilityBundle,
  WorkerCapabilityContext,
  Workspace,
  SendInputOptions,
  ResumeOptions,
  ForkOptions,
  WorkerTerminalView,
  NormalizedTraceEvent,
  WorkerActivity,
  IncarnationId,
  TraceCursor,
  WorkerSubagentSummary,
  WorkspaceGitObservation,
  WorkspaceGitCheck,
  InspectWorkspaceGitResult,
  WorkerWorkspaceGitContext,
  WorkerProcessIdentity,
  WorkerCarrierExit,
} from '../types'
import type { BuiltinRuntimeFactory } from '../builtin/runtime'
import { BUILTIN_WORKER_PERMISSIONS, narrowWorkerPermissions, workerCliExecutionPermissions } from '../builtin/runtime'
import type { CliDomain, ResolvedPermissions } from '../../types'
import {
  CapabilityNotSupportedError,
  WorkerExitedError,
  CliInputStallError,
  WorkerImplUnavailableError,
  ForkEstablishmentError,
  QueryEstablishmentError,
} from '../errors'
import { AsyncMutex } from '../async-mutex'
import {
  isExecutableIncarnation,
  isLegacyIncarnation,
  type ExecutableIncarnation,
  type Incarnation,
  type LedgerWorker,
  type ManagerKey,
  type TaskHaltEvidence,
  type IncarnationStopEvidence,
  type TaskHaltReason,
  type TaskStatus,
  type WorkerRecoveryNotice,
} from './ledger-types'
import type { LedgerStore } from './ledger-store'
import type { WorkspaceManager } from './workspace-manager'
import {
  WorkerInbox,
  type InboxItem,
  type InboxDeliveryResult,
  type InboxSettlement,
  type InboxSettledResult,
  type InboxSettlementDetail,
} from './inbox'
import {
  WorkerEventLog,
  type ActivityContextAdmissionReceipt,
  type HarnessEvent,
  type HarnessEventDelivery,
  type HarnessEventKind,
  type HistoricalHarnessEvent,
} from './worker-events'
import { WorkerContextStore, type WorkerContext } from './context-store'
import {
  WorkerThreadCursorStore,
  WorkerThreadMismatchError,
  normalizeWorkerThreadId,
  parseOptionalThreadId,
  prepareContinuationThreadContext,
  prepareSpawnThreadContext,
  resolveEffectiveThreadId,
  type FetchThreadHistoryFn,
  type PreparedContinuationThreadContext,
  type PreparedSpawnThreadContext,
} from './thread-context.js'
export { WorkerThreadMismatchError } from './thread-context.js'
import { captureWorkspaceInstructions } from './workspace-instructions'
import { WorkspaceGitInspector, workspaceGitError, appendWorkspaceGitObservation, summarizeWorkspaceGit } from './workspace-git-inspector'
import { inspectManagedWorkspaceGit } from './managed-workspace-git.js'
import {
  renderHandoffPrompt,
  writeHandoffPackage,
  type HandoffEvidenceInput,
  type HandoffPackage,
} from './handoff-package'
import { extractWorkerCompletion } from './worker-turn-result.js'
import { WorkerTurnStore, type WorkerTurn, type StoredWorkerTurn, type WorkerTurnResolution } from './worker-turn-store'
import { NativeActivityStore, type PendingActivityNotification } from './native-activity-store'
import {
  WorkerControlOperationStore,
  type WorkerControlOperation,
  type WorkerControlOperationKind,
  type WorkerControlOperationActor,
  type WorkerControlOperationStatus,
} from './worker-control-operation-store'
import { WorkerUiSnapshotStore, type WorkerUiActionId, type WorkerUiSnapshot } from './worker-ui-snapshot-store'
import { projectWorkerActivity } from '../trace/activity-projection'
import { isWorkerRuntimeEvent } from '../builtin/runtime-observation.js'
import { reviewFingerprint, type IdleReviewFacts, type ReviewBackgroundFacts } from './idle-review-facts.js'
import { readLegacyTraces } from '../legacy-source-reader.js'
import { isLegacyContinuationAuth, type LegacyContinuationAuth } from './legacy-continuation-auth.js'
import { createLegacyWorkspaceExecutionMatcher, type LegacyWorkspaceExecutions } from './workspace-legacy-executions.js'
import { applyStatusTransition, canTransition, isTerminalStatus, workerBecameClosed } from './task-status'
import { selectWorkerView, resolveWorkerProjects, type WorkerExecutionFact, type WorkerViewSelection, type WorkerViewFacts } from '../../manager/worker-candidates.js'
import type { ManagerWorkboard } from '../../manager/workboard-store.js'
import { join, dirname } from 'path'
import {
  InputDeliveryStore, INPUT_DELIVERY_TIMEOUT_MS,
  type InputDeliveryFailure,
  type InputDeliveryFailureCode,
  type SendToWorkerResult,
  type WorkerInputDeliveryReceipt,
} from './input-delivery-store'
import { normalizeReceiptPreview } from './receipt-store-io'
import {
  QueryReceiptStore,
  type QueryFailure,
  type QueryFailureCode,
  type QueryWorkerStartedResult,
  type WorkerQueryReceipt,
} from './query-receipt-store'

/**
 * 唤醒事件 `detail.text` 的上限(字符数)。
 *
 * 定值依据:
 * 1. **这是周期性成本,不是一次性成本**。这段文字每次 worker 转 idle/终态都会进一次
 *    manager 的上下文,并被 episode 日志持久化;handoff 那份 4096 是每次交接才付一回,
 *    量纲不同,不能照抄。取它的一半。
 * 2. 中文按 ~1 token/字符估,2000 字符 ≈ 2000 token,与 manager 单轮里几条最近消息同
 *    量级,不至于把台账/档案挤出窗口。
 * 3. worker 一轮的收尾发言(结论、进度、提问)绝大多数在几百字符内,2000 已覆盖典型情形。
 *
 * **截断方向按来源分**,不是一刀切(见 truncateWakeText 的 `keep`):`lastText` 是 worker
 * 说的话,开门见山给结论 → 保头；`terminal` 是 CLI 的当前终端画面,较新的内容通常在末尾
 * → 保尾。二者都只作为唤醒事件的有界现场，完整画面仍由 terminal view 读取。
 */
const WAKE_TEXT_MAX_CHARS = 2000

export { INPUT_DELIVERY_TIMEOUT_MS }
export const QUERY_ESTABLISHMENT_TIMEOUT_MS = 30_000

const INPUT_DELIVERY_FAILURE_CODES = new Set<InputDeliveryFailureCode>([
  'target_unavailable',
  'task_cancelled',
  'continuation_failed',
  'input_surface_timeout',
  'submission_unconfirmed_timeout',
  'delivery_attempt_failed',
  'abandoned_by_control_input',
  'confirmation_lost_after_restart',
])

class InputDeliveryDeadlineError extends Error {
  constructor(readonly delivery_id: string) {
    super(`input delivery ${delivery_id} exceeded the synchronous attempt deadline`)
    this.name = 'InputDeliveryDeadlineError'
  }
}

/** Local proof refusal. Certainty also requires this operation's actual dispatch facts. */
class WorkerProtectionRefusal extends ExecutionProtectionError {
  constructor(cause: unknown, message?: string) {
    super(cause)
    if (message) this.message = message
  }
}

function assertWorkerCarrierProtection(impl: WorkerImplId): void {
  if (impl === 'builtin') return
  const restriction = externalExecutionRestriction(impl)
  if (restriction) throw new WorkerProtectionRefusal(new Error('EXECUTION_POLICY_UNSUPPORTED'), restriction)
  try { assertHostExecutionAllowed() } catch (error) {
    throw new WorkerProtectionRefusal(error, '该外部执行器当前没有可用的受保护运行环境。')
  }
}

function isInputDeliveryFailureCode(value: string | undefined): value is InputDeliveryFailureCode {
  return value !== undefined && INPUT_DELIVERY_FAILURE_CODES.has(value as InputDeliveryFailureCode)
}

function describeInputDeliveryFailure(code: InputDeliveryFailureCode): string {
  switch (code) {
    case 'task_cancelled': return 'task was cancelled before this input could be delivered'
    case 'continuation_failed': return 'worker continuation failed before accepting this input'
    case 'abandoned_by_control_input': return 'a later control input abandoned the pending composer text'
    default: return `input delivery failed: ${code}`
  }
}

function renderInputDeliveryNotification(receipt: WorkerInputDeliveryReceipt): string {
  if (receipt.state === 'delivered') {
    return (
      `[crabot] 输入 ${receipt.delivery_id} 已确认送达 worker ${receipt.worker_id}。` +
      `内容预览：${receipt.text_preview || '(空)'}`
    )
  }
  const failure = receipt.failure
  if (!failure) return `[crabot] 输入 ${receipt.delivery_id} 投递失败，但缺少失败详情。`
  const guidance = failure.certainty === 'unknown'
    ? '送达结果未知，禁止盲目重发；请先检查 worker 当前输出和输入框现场。'
    : '已确认未送达，可以根据任务当前状态决定是否重试。'
  return (
    `[crabot] 输入 ${receipt.delivery_id} 投递失败：${failure.reason} ` +
    `(reason_code=${failure.reason_code}, certainty=${failure.certainty})。${guidance}` +
    `内容预览：${receipt.text_preview || '(空)'}`
  )
}

function renderQueryNotification(receipt: WorkerQueryReceipt): string {
  if (receipt.state === 'completed') {
    return (
      `[crabot] 侧问 ${receipt.query_id} 已完成` +
      `${receipt.fork_seq === undefined ? '' : `（worker ${receipt.worker_id}#${receipt.fork_seq}）`}。` +
      `问题预览：${receipt.question_preview || '(空)'}`
    )
  }
  const failure = receipt.failure
  if (!failure) return `[crabot] 侧问 ${receipt.query_id} 失败，但缺少失败详情。`
  return (
    `[crabot] 侧问 ${receipt.query_id} 失败：${failure.reason} ` +
    `(reason_code=${failure.reason_code}, certainty=${failure.certainty})。` +
    `${failure.certainty === 'unknown' ? '执行结果未知，禁止自动重跑。' : ''}` +
    `问题预览：${receipt.question_preview || '(空)'}`
  )
}

function queryFailureCode(error: unknown): QueryFailureCode {
  if (error instanceof ForkEstablishmentError) {
    if (error.stage === 'query_submit') return 'query_submit_failed'
    if (error.stage === 'timeout') return 'fork_establishment_timeout'
  }
  return 'fork_create_failed'
}

function queryFailureCertainty(error: unknown, dispatched: boolean): QueryFailure['certainty'] {
  if (error instanceof WorkerProtectionRefusal) return dispatched ? 'unknown' : 'not_started'
  return error instanceof ForkEstablishmentError ? error.certainty : 'unknown'
}

function sanitizeOperationFailureReason(
  error: unknown,
  redact: ((text: string) => string) | undefined,
  sensitiveText: string | undefined,
  fallback: string,
): string {
  let message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim()
  const normalizedSensitive = sensitiveText?.replace(/\s+/g, ' ').trim()
  if (normalizedSensitive) message = message.split(normalizedSensitive).join('<message>')
  try {
    if (redact) message = redact(message)
  } catch {
    return fallback
  }
  return message
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/(?:[A-Za-z]:\\|\/)[^\s"'`]+/g, '<path>')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, '<redacted>')
    .replace(/\b[A-Za-z0-9_+/=-]{32,}\b/g, '<redacted>')
    .slice(0, 1000) || fallback
}

/**
 * 唤醒事件 `detail.summary` 的上限(字符数)。比 `detail.text` 宽一倍,两条依据:
 *
 * 1. **这是一次性成本**。summary 只在化身落终态的那一次产生一条(`finish_task` 是唯一
 *    出处),不像 `text` 每个轮次边界都要付一遍。量纲对齐 handoff 那份
 *    `HANDOFF_TAIL_MAX_CHARS`(4096)——同样是"每次交接才付一回"。
 * 2. **它常常是唯一的交付物**。一个全程只调工具、最后 `finish_task` 收场的 worker,
 *    纯文本 artifact 与 `text` 双双为空,截狠了就是把交付物截没；而且截掉的部分**无处可补**。
 *    所以 summary 的上限比一般唤醒文本更宽。
 *
 * `finish_task` 要的是"一句话总结",典型几十到几百字符,4096 事实上是个防失控上限,
 * 不是常规裁剪线。
 */
const WAKE_SUMMARY_MAX_CHARS = 4096

/**
 * 唤醒事件 detail 里各段正文的统一截断。上限与溢出提示由调用方按该段的处境给(见
 * WAKE_TEXT_MAX_CHARS / WAKE_SUMMARY_MAX_CHARS);空白/空串一律折成 undefined
 * (不往 detail 里塞空字段)。
 *
 * `overflowHint` 必须如实:它只能指向确实可读到全文的路径；没有这样的路时就留空，不能
 * 为了显得可恢复而编造读取入口。
 *
 * `keep` 由调用方按该段正文"信息在哪一头"显式给出,**不设默认值**——三段正文的方向不是同
 * 一个:`lastText`/`summary` 是发言,重点在开头,保头;CLI `terminal` 是当前画面,较新的
 * 内容通常在末尾,保尾。截断标记跟着被丢弃的那一侧放。
 */
function truncateWakeText(
  text: string | undefined,
  maxChars: number,
  overflowHint: string,
  keep: 'head' | 'tail',
): string | undefined {
  if (!text) return undefined
  const trimmed = text.trim()
  if (!trimmed) return undefined
  if (trimmed.length <= maxChars) return trimmed
  const mark = `[已截断,共 ${trimmed.length} 字符${overflowHint}]`
  return keep === 'head' ? `${trimmed.slice(0, maxChars)}…${mark}` : `${mark}…${trimmed.slice(-maxChars)}`
}

function cliContractState(kind: NonNullable<IncarnationHandle['initial_input']>['control_state']): WorkerContractState {
  switch (kind) {
    case 'running': return 'running'
    case 'exited': return 'exited'
    default: return 'idle'
  }
}

const HALT_REASON_SEVERITY: Record<TaskHaltReason, number> = {
  turn_end: 0,
  worker_finalized: 1,
  unknown: 2,
  pre_migration: 2,
  crashed: 3,
}

/** 停因严重度:同为 halted 时,仅当新停因更严重才覆盖 evidence,良性结果不得抹掉严重事实。 */
function haltSeverity(reason: TaskHaltReason): number {
  return HALT_REASON_SEVERITY[reason] ?? 0
}

function isEndedInterruptedAgent(entity: { type?: 'shell' | 'agent'; status: string; ended_at: string | null }): boolean {
  return entity.type === 'agent' && entity.status === 'stalled'
    && !!entity.ended_at && Number.isFinite(Date.parse(entity.ended_at))
}

function settleCliTask(
  task: LedgerWorker['task'],
  state: WorkerContractState,
  report: StateChangeReport | undefined,
  now: string,
): LedgerWorker['task'] {
  if (state === 'running') return task
  if (state === 'idle') {
    return applyStatusTransition(task, 'halted', { now, halt: { halted_at: now, halt_reason: 'turn_end' } })
  }
  // 2026-08-31 状态机修正:化身退出落 halted,粗分类停因进 evidence;ended_reason 细节留在化身记录。
  const reason = report?.endReason
  if (reason === 'superseded') return task // 任务状态由化身链新成员决定
  if (reason === 'killed') {
    return applyStatusTransition(task, 'closed', { now, closed: { by: 'manager_stop' } })
  }
  return applyStatusTransition(task, 'halted', {
    now,
    halt: {
      halted_at: now,
      halt_reason: reason === 'crashed' ? 'crashed' : reason === 'pre_migration' ? 'pre_migration' : reason === undefined ? 'unknown' : 'turn_end',
      ...(reason === 'failed' || reason === 'crashed' || reason === undefined ? { detail: reason ?? 'exited_without_end_reason' } : {}),
    },
  })
}

function cliReportDetail(state: WorkerContractState, report: StateChangeReport | undefined): Record<string, unknown> {
  if (state === 'exited') {
    return { to: 'exited', kind: 'initial_input_settled', ...(report?.endReason ? { reason: report.endReason } : {}) }
  }
  if (report?.completionSource) {
    return { to: state, kind: 'initial_input_settled' }
  }
  if (report?.notification) {
    // interaction_required 已提升为独立事件 kind（protocol §6.3 CliInteractionRequiredDetail），
    // detail 不再带 kind 字段；事件 kind 由调用方按 report.notification 选择。
    return {
      to: state,
      wait_mode: 'action',
      wait_reason: report.waitReason ?? 'interaction_required',
      notification_type: report.notification.type,
      ...(report.notification.message ? { message: report.notification.message } : {}),
      ...(report.notification.title ? { title: report.notification.title } : {}),
      text: interactionTerminalText(report.terminal),
    }
  }
  return {
    to: state,
    kind: report?.waitReason === 'input_pending' ? 'input_pending' : 'input_delivery_stalled',
    ...(state === 'idle' ? { wait_mode: 'action' } : {}),
    ...(report?.waitReason ? { wait_reason: report.waitReason } : {}),
  }
}

/** 交互通知（notification）提升为独立 kind，其余 report 形态仍走 state_changed。 */
function cliReportEventKind(report: StateChangeReport | undefined): 'interaction_required' | 'state_changed' {
  return report?.notification ? 'interaction_required' : 'state_changed'
}

/**
 * 完成回合边界的唤醒材料（协议 §6.3）：迁入 enriched turn_completed 的化身落点与正文，
 * 以及事件级的落账后 task 状态。
 */
interface TurnBoundaryWake {
  readonly to: WorkerContractState
  readonly text?: string
  readonly summary?: string
  readonly taskStatus?: TaskStatus
}

/**
 * createPendingTurn 的结果：`notificationPersisted=false` 时调用方必须回退补发一条
 * fire-and-forget state_changed 保在线送达（回合通知没能持久化，durable 唤醒不存在）。
 */
interface TurnBoundaryOutcome {
  readonly turn: WorkerTurn
  readonly notificationPersisted: boolean
}

/** 首轮输入即完成一个回合时的唤醒材料（与主线 turn 边界同一份 truncate 口径）。 */
function initialTurnWake(
  state: WorkerContractState,
  report: StateChangeReport | undefined,
  taskStatus: TaskStatus | undefined,
): TurnBoundaryWake {
  const text = truncateWakeText(report?.lastText, WAKE_TEXT_MAX_CHARS, '', 'head')
  const summary = truncateWakeText(report?.summary, WAKE_SUMMARY_MAX_CHARS, '', 'head')
  return {
    to: state,
    ...(text ? { text } : {}),
    ...(summary ? { summary } : {}),
    ...(taskStatus ? { taskStatus } : {}),
  }
}

function uiSnapshotDetail(snapshot: WorkerUiSnapshot | undefined): Record<string, unknown> {
  if (!snapshot) return {}
  return {
    snapshot_id: snapshot.snapshot_id,
    snapshot_expires_at: snapshot.expires_at,
    actions: snapshot.actions,
  }
}

function interactionTerminalText(terminal: WorkerTerminalView | undefined): string {
  if (!terminal) return 'terminal unavailable: no capture was reported'
  return terminal.kind === 'unavailable'
    ? `terminal unavailable: ${terminal.unavailable_reason}`
    : terminal.text
}

/** Raw keys that explicitly discard the current composer instead of submitting it. */
function rawAbandonsComposer(text: string): boolean {
  const keys = text.toLowerCase().split(/\s+/).filter(Boolean)
  return keys.some((key) => key === 'escape' || key === 'esc' || key === 'c-c' || key === 'c-u')
}

/**
 * continueTerminalWorker 锁内可重入求值循环的上限次数。每一轮代表"主线又换了一次"的
 * 重新判定,防止病态并发抖动(主线连续多次接续/切换)让这次投递在临界区内无限打转。3
 * 轮足以覆盖"补送失败一次 → 转接续一次"这种正常竞态收敛路径,仍在这个上限内打转说明
 * 是异常情况,不应该继续悄悄重试。
 */
const MAX_CONTINUATION_ITERATIONS = 3

/**
 * 活性巡检的停摆判据 T:主线化身的 `lastActivityAt` 超过这个时长没有前进,即视为
 * protocol-agent-v3 §6.3 第 3 条说的"静默异常"。
 *
 * 取 30 分钟,依据是 m2 现网日志的实测(见
 * `crabot-docs/superpowers/specs/2026-08-05-worker-liveness-sweep-design.md` 决策 5):
 * - **健康侧的噪声地板**:38 份健康的 cc/codex 原生会话记录里,相邻两条事件的最大间隔是
 *   codex 384s / cc 301s(p99 普遍在 10–110s)。30 分钟对最坏健康样本仍有 4.7 倍余量;
 * - **故障侧的量级**:四例真实停摆的任务进展零前进时长是 26min / 4h51m / 8h30m / 15h,
 *   与噪声地板之间隔着一个数量级。终端动画不参与此判据。
 *
 * 方向按 spec:宁可偏宽——漏报一次的代价(晚半小时发现)远小于误报打断一个真在干活的
 * worker(白烧一次 manager episode,还可能把它 kill 掉)。
 */
export const LIVENESS_STALL_MS = 30 * 60_000

/**
 * 巡检周期。协议原文是"低频巡扫",取 T 的 1/6:一轮的成本是每个在跑的 CLI 化身一次
 * `fs.stat`,可以忽略;换来的是最坏发现时延 = T + 周期 = 35 分钟,相对上面那四例(小时
 * 量级)可以忽略不计。
 */
export const LIVENESS_SWEEP_INTERVAL_MS = 5 * 60_000
const RECOVERY_NOTICE_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000] as const

// Cache misses reload and validate the whole owning ledger. Bound startup probes as well as reads
// when a Manager owns thousands of Workers; this limits each batch, never the recovery target set.
const WORKER_SWEEP_CONCURRENCY = 8
const CANDIDATE_BATCH_SIZE = 32

/**
 * 巡检发现停摆时,随唤醒事件交给 manager 的结构化事实。终端是 caller-driven 的诊断视图，
 * 不能因一次后台巡检自动 capture 并混入 Manager 上下文。
 */
function describeLivenessStall(opts: { impl: WorkerImplId; staleMs: number }): string {
  const minutes = Math.round(opts.staleMs / 60_000)
  return (
    `[crabot] 活性巡检:该 ${opts.impl} 化身已经 ${minutes} 分钟没有新的可观察任务活动,` +
    `但进程/会话仍然活着、台账仍记着 running。` +
    `**巡检不替你判断**它是干完了、在等输入,还是卡死了——` +
    `请先读取状态和原生会话活动；只有需要诊断未知界面时才读取终端，再决定继续、回应界面或请求停止。`
  )
}

/**
 * 停摆**重试**投递时的正文:一行,不带现场。
 *
 * 首报已经把停摆事实交出；episode 失败时 `ManagerLoop` 会把那份正文整体推回 mailbox。
 * 重试不重复同一份事实，避免 manager 恢复后一次收到堆积的重复告警。
 *
 * 重试的价值**不是再送一份正文,而是它本身就是一次 drain 触发器**:mailbox 只是被动缓冲,
 * 全仓没有任何周期性投递者(`maybeSelfWake` 只在成功后自唤醒,`evictIdle` 是回收器且无调用
 * 方),而停摆 worker 按定义不再产生任何事件、带不来下一次唤醒。所以这一行必须发,只是不必胖。
 */
function describeLivenessRetry(opts: { impl: WorkerImplId; staleMs: number }): string {
  return (
    `[crabot] 活性巡检:该 ${opts.impl} 化身仍然没有新的可观察任务活动(已静默 ${Math.round(opts.staleMs / 60_000)} 分钟)。` +
    `这条只是重试投递,不再重复首报。`
  )
}

/**
 * 第 n 次投递失败之后,下一次重试至少要等多久:**1×T → 2×T → 4×T 封顶**(T = `LIVENESS_STALL_MS`)。
 *
 * 为什么要退避:`maybeSelfWake` 明确拒绝在 episode 失败后自唤醒,理由是"LLM 持续故障时就变成
 * 失败→立刻重试→再失败的热循环"(`registry.ts`)。巡检按固定 5 分钟重试等于把那个热循环原样
 * 搬回来 —— LLM 挂 8 小时就是 96 个失败 episode,每个都带 engine 自己的重试(PR #75 review)。
 * 退避之后同样 8 小时只剩 ~5 次,而 `maybeSelfWake` 防的是**立刻**重试,低频重试不在它的范畴内。
 *
 * **封顶取 4×T = 2 小时的依据**:四例真实停摆是 26min / 4h51m / 8h30m / 15h。上限 2 小时意味着
 * 即便撞上最长的那例,manager 恢复后仍有 ~7 次投递机会;再往上加(比如 8×T)换来的成本节省
 * 已经可以忽略,却会让"恢复后多久能收到"退化到半天量级。
 */
function retryDelayMs(attempts: number): number {
  return LIVENESS_STALL_MS * 2 ** Math.min(Math.max(attempts - 1, 0), 2)
}

function recoveryNoticeRetryDelayMs(attempts: number): number {
  return RECOVERY_NOTICE_RETRY_DELAYS_MS[
    Math.min(Math.max(attempts - 1, 0), RECOVERY_NOTICE_RETRY_DELAYS_MS.length - 1)
  ]
}

function recoveryNoticeDue(notice: WorkerRecoveryNotice, now: string): boolean {
  return notice.retry_after_at === undefined || Date.parse(notice.retry_after_at) <= Date.parse(now)
}

function appendRecoveryNotice(
  notices: readonly WorkerRecoveryNotice[] | undefined,
  incarnationId: IncarnationId,
  now: string,
): { notices: WorkerRecoveryNotice[]; created: boolean } {
  const current = notices ?? []
  if (current.some((notice) => notice.incarnation_id === incarnationId)) {
    return { notices: [...current], created: false }
  }
  return {
    notices: [
      ...current,
      {
        notice_id: randomUUID(),
        incarnation_id: incarnationId,
        status: 'pending',
        created_at: now,
        attempts: 0,
      },
    ],
    created: true,
  }
}

/**
 * 一次停摆上报的去重记录(见 `sweepLiveness`)。进程重启后允许丢失并重新起算:
 * 重启后重报一次可接受,远好于永久丧失判定。
 */
interface StallReportMark {
  /** 上报时观察到的 `lastActivityAt`。它前进了就说明 worker 又动过,是新的一次停摆。 */
  readonly activityAt: number
  /** 这次唤醒的投递结局。`pending` 期间不重报(episode 正在跑,再唤一次就是插队重复)。 */
  delivery: 'pending' | 'consumed' | 'failed'
  /** 这次停摆已经投递失败过几次。=0 即"还没发过",决定正文带不带现场,也决定退避倍数。 */
  attempts: number
  /** 下一次重试最早可以发生的时刻(epoch ms);只在 `delivery === 'failed'` 时有意义。 */
  retryAfterMs: number
}

/** 请求的 worker_id 在台账中不存在。 */
export class WorkerNotFoundError extends Error {
  constructor(readonly worker_id: string) {
    super(`worker not found: ${worker_id}`)
    this.name = 'WorkerNotFoundError'
  }
}

/** send_to_worker 命中已 cancelled 的 task(唯一硬拒绝场景,protocol-agent-v3 §5.5)。 */
export class TaskCancelledError extends Error {
  constructor(readonly worker_id: string) {
    super(`worker ${worker_id} task is cancelled`)
    this.name = 'TaskCancelledError'
  }
}

/** Ledger entry exists but has no worker incarnation (agent-native system task). */
export class WorkerHasNoIncarnationError extends Error {
  constructor(readonly worker_id: string) {
    super(`worker ${worker_id} has no incarnation; agent-native system tasks do not support worker operations`)
    this.name = 'WorkerHasNoIncarnationError'
  }
}

/**
 * handoff(switchWorkerImpl,或透明接续 revive:false 分支的自动交接)的目标 impl 在这个
 * worker 名下已经有过化身(含已终态、含 fork 分支)——三个 adapter(builtin/claude-code/
 * codex)的 spawn 都硬编码 seq=1 且带"already spawned"守卫,不支持对同一 worker_id 二次
 * spawn,即使旧化身已经被 kill(kill 不清除这个守卫记忆:cc/codex 的内存 runtimes 表不删除
 * 条目,builtin 的 builtinConfigs + 磁盘 meta-1.json 更是连跨进程都拦)。若不在
 * handoffIncarnation 的 pre-flight 拦下,step 3 的 newAdapter.spawn 必然抛错,而此时旧
 * 化身已在 step 1/2 被生成私有 handoff package、经核验停止并标 superseded——重蹈 pre-flight 本该防住的
 * "旧的没了、新的没建成"死结。根治需要 harness 自己分配 seq(不依赖各 adapter 内部
 * nextSeq/硬编码 1),这是协议级改动,留待后续(protocol-agent-v3 §6.1 已知限制);这里先
 * fail-fast,把死结换成一个清晰、可重试、可诊断的错误。
 */
export class ImplAlreadyUsedError extends Error {
  constructor(readonly worker_id: string, readonly impl: WorkerImplId) {
    super(
      `worker ${worker_id} already has an incarnation on impl '${impl}'; adapter.spawn is hardcoded to seq=1 and ` +
        `does not support re-spawning the same worker_id on the same impl (even after kill) — root fix requires ` +
        `harness-managed seq allocation (protocol-agent-v3 §6.1 known limitation)`
    )
    this.name = 'ImplAlreadyUsedError'
  }
}

function launchConnection(admission?: WorkerConnectionAdmission) {
  return {
    ...(admission?.connectionMode ? { connection_mode: admission.connectionMode } : {}),
    ...(admission && Object.keys(admission.env).length ? { connection_env: admission.env } : {}),
  }
}

export interface HarnessDeps {
  getPersonalWorkerPresences?(): PersonalWorkerPresences | undefined
  getPersonalExternalWorker?(): PersonalExternalWorkerTransport | undefined
  readonly resolvePermissions?: (worker: LedgerWorker, context: WorkerContext) => Promise<ResolvedPermissions | null>
  readonly requestGuard?: () => WorkerRequestGuard
  /**
   * 化身进入终态（exited）时触发一次（fire-and-forget，P6-A §8.10）：装配层用它做
   * native trace 终态收割（最后一次 read + 写 Agent-owned copy）。回调异常不得影响
   * 状态机推进（调用点已 catch）。
   */
  readonly onIncarnationTerminal?: (handle: IncarnationHandle) => void
  /**
   * task 进入唯一终态 closed 后触发一次（fire-and-forget）。
   * 装配层用它做 bg-entities「task 完成即清终态 shell」（spec 2026-06-26 §4）。
   * 回调异常不得影响状态机推进。
   */
  readonly onWorkerTaskClosed?: (workerId: string) => void | Promise<void>
  /**
   * A CLI parent native trace has been durably observed. The callback receives no raw content;
   * assembly may use the opportunity to capture independently terminal child records.
   */
  readonly onNativeActivityCollected?: (handle: IncarnationHandle) => void
  /** 已 detect 过的可用实现。见文件头"onStateChange 接线契约"——底层 Map 引用可在构造后继续填充。 */
  readonly adapters: ReadonlyMap<WorkerImplId, WorkerAdapter>
  /** The qualified personal executor must use the original direct Core open and the supplied initial delivery. */
  readonly openPersonalExternalSpawn?: (spec: SpawnSpec, original: Pick<CapacityWait, 'impl' | 'initial'>) => Promise<IncarnationHandle>
  readonly defaultImpl: WorkerImplId
  readonly ledger: LedgerStore
  readonly workspaces: WorkspaceManager
  /** <dataRoot>/agent/workers */
  readonly workersDir: string
  /** ISO 时间注入,便于测试 */
  readonly now: () => string
  /**
   * P4 manager 的唤醒入口(P3 是可插桩的出口)。
   *
   * 返回值**只有活性巡检看**(见 `sweepLiveness` 的去重规则与 `HarnessEventDelivery`):
   * 其余调用点一律 fire-and-forget,不 await、不看结果——它们跑在 per-worker 锁内,而
   * 一次唤醒是一整个 manager episode(可能几分钟,且 manager 的工具会反过来调 harness),
   * 在锁内等它就是自锁。返回 `void` 的实现(P3 桩、既有测试)行为逐字不变。
   */
  readonly onEvent?: (e: HarnessEvent) => void | HarnessEventDelivery | Promise<HarnessEventDelivery | void>
  /** Durable input/query terminal notification routed to the receipt's fixed Manager owner. */
  readonly onOperationNotification?: (
    managerKey: ManagerKey,
    event: HarnessEvent,
    activityReceipt?: ActivityContextAdmissionReceipt,
  ) => void | HarnessEventDelivery | Promise<HarnessEventDelivery | void>
  /** Mints an Agent-owned cursor for one internal native trace position. */
  readonly mintActivityCursor?: (position: {
    readonly worker_id: string
    readonly incarnation_id: IncarnationId
    readonly impl: WorkerImplId
    readonly seq: number
    readonly offset: number
  }) => Promise<string>
  /** Removes runtime credentials before an operation failure reason is persisted or returned. */
  readonly redactFailureReason?: (text: string) => string
  /** provision 素材(P3 可返回空集)，必须按 Worker 原主体的当前权限生成。 */
  readonly capabilityBundle?: (ctx: WorkerCapabilityContext) => Promise<CapabilityBundle>
  /**
   * handoff(§5.3 交接续办 / switchWorkerImpl)目标实现是 'builtin' 时所需的 LLM 注入
   * 默认值。`spawnWorker` 的 builtin 注入由调用方随每次调用显式传入(`SpawnWorkerParams.
   * builtin`),但 handoff 是 harness 内部触发的动作(可能由 sendToWorker 命中终态化身
   * 自动触发,调用方拿不到再传一次 builtin 注入的机会),因此在 HarnessDeps 这一级配置
   * 一份可复用的默认值。缺省时 handoffIncarnation 对 builtin 目标做 pre-flight 拒绝
   * (见该方法注释),不尝试传 `undefined` 让 `BuiltinWorkerAdapter.spawn` 自己再抛错。
   *
   * PR F:`spawnWorker` 在 `p.builtin` 缺失且目标实现是 builtin 时也回退调它——manager 的
   * `spawn_worker` 工具不可能从 LLM 入参里拿到 LLMAdapter / tools 这类运行时对象,注入
   * 只能来自装配层。工厂带 per-worker 上下文(worker_id / workspace / origin / goal),
   * 无参签名装不下这些维度(见 `BuiltinRuntimeFactory`)。
   */
  readonly builtinSpawnDefaults?: BuiltinRuntimeFactory
  /** Rejects new spawn/resume/handoff while runtime config is stale; running incarnations remain untouched. */
  readonly assertExecutionAdmission?: () => void
  readonly personalTasks?: PersonalTaskAdmission
  readonly managedFileRpc?: import('../../engine/managed-file-tool.js').ManagedFileToolAccess['rpc']
  readonly assertExecutionProtectionReady?: () => Promise<void>
  readonly assertMaintenanceAdmission?: () => void
  readonly assertExecutionPolicy?: (impl: WorkerImplId, principal?: ResolvedPermissions, newWorker?: boolean) => void
  /**
   * P6-B §6.5：显式/接续目标 impl 的 activation registry gate（唯一 ready 判定点）。
   * spawn 显式 impl、resume 终态化身、handoff 目标 impl 前必须调用；
   * 省略 impl 的 spawn 走 defaultImpl（builtin 安全路径）不在此 gate。
   */
  readonly assertWorkerImplReady?: (impl: WorkerImplId) => void | Promise<void>
  /** P6-B 失败导向：adapter 级执行失败/成功上报（degraded 置位/清除）。 */
  readonly reportWorkerOutcome?: (impl: WorkerImplId, failure: string | null) => void | Promise<void>
  /** P6-C §2/§5：纯选择器（显式只查自己；省略 default→固定顺序；结构化错误）。 */
  readonly selectWorkerImpl?: (requestedImpl: WorkerImplId | undefined, excludedImpls?: ReadonlySet<WorkerImplId>, principal?: ResolvedPermissions) => WorkerImplId
  /** P6-C §5.9：operation-scoped activation fence（副作用线性化点）。 */
  readonly acquireWorkerFence?: (impl: WorkerImplId, kind: 'spawn' | 'resume' | 'handoff') => Promise<{ release(): void }>
  /**
   * P6-B §6.5：operation-time connection admission（registry gate 之后、副作用之前）。
   * 返回的 env 注入 SpawnSpec.connection_env；dispose 在 spawn 收口后调用。
   */
  readonly admitWorkerConnection?: (impl: WorkerImplId, operationLabel?: string) => Promise<WorkerConnectionAdmission>
  readonly computerUseEnv?: (context: WorkerContext, execution: AgentCliExecutionRef) => Promise<Record<string, string>>
  readonly issueAgentCliCredential?: (context: {
    execution: AgentCliExecutionRef
    manager_key: ManagerKey
    target_session: { channel_id: string; session_id: string; type: 'private' | 'group' }
    creator_friend_id?: string
  }) => Promise<{ token: string; expires_at: string }>
  /** Read durable child/background completion receipts without consuming them. */
  readonly hasPendingWorkerNotification?: (workerId: string) => Promise<boolean>
  readonly readReviewBackgrounds?: (workerIds: readonly string[]) => Promise<Record<string, ReviewBackgroundFacts>>
  /** True while this worker owns a running background entity. */
  readonly hasRunningBg?: (workerId: string, scope?: 'all') => Promise<boolean>
  /** Read-only execution projection waits for startup carrier and background reconciliation. */
  readonly isExecutionReady?: () => boolean
  /** Startup reconciliation only; an active maintenance fence does not undo it. */
  readonly isWorkspaceRelocationReady?: () => boolean
  readonly listWorkerBackground?: (workerId: string) => Promise<Array<{
    entity_id: string
    type?: 'shell' | 'agent'
    status: 'running' | 'completed' | 'failed' | 'killed' | 'stalled'
    ended_at: string | null
  }>>
  readonly onContinuationSweep?: (managerKeys?: ReadonlyArray<ManagerKey>) => Promise<void>
  /** Validates an opaque legacy continuation credential immediately before side effects. */
  readonly validateLegacyContinuationAuth?: (auth: LegacyContinuationAuth) => Promise<boolean>
  /** Stops background recovery delivery from creating new work during shutdown. */
  readonly isClosing?: () => boolean
  /** Fetches channel thread messages for Worker thread context injection. */
  readonly fetchThreadHistory?: FetchThreadHistoryFn
}

interface WorkerTurnActivityRead {
  readonly events: NormalizedTraceEvent[]
  readonly unavailableReason?: string
}

export interface SpawnWorkerParams {
  readonly managerKey: ManagerKey
  readonly title: string
  readonly prompt: string
  readonly origin: LedgerWorker['origin']
  readonly report_to: LedgerWorker['report_to']
  readonly target_session?: { channel_id: string; session_id: string; type: 'private' | 'group' }
  readonly impl?: WorkerImplId
  readonly workspace?: string
  readonly goal?: string
  readonly thread_id?: string
  /**
   * 派活时 manager 按 `origin.creator_friend_id` 算好的发起人权限档位(§8.2"manager 算好
   * 结果随 spawn 下传")。builtin adapter 把它随 workspace/origin 一起落盘,该 worker 之后
   * 所有化身都用这一份——权限是身份属性,在 spawn 时固定,不随会话里后来谁说话而变。
   * 缺省 = 无发起人档位(系统派工 / 身份未解析),worker 退回自己的固定档位。
   */
  readonly principal_permissions?: ResolvedPermissions
  /** builtin 实现所需的 LLM 注入(P4 提供) */
  readonly builtin?: SpawnSpec['builtin']
}

type CapacityWait = NonNullable<LedgerWorker['capacity_wait']>
type CapacityRetry = { worker: LedgerWorker; proof: CapacityWait }

function capacityRequestDigest(p: SpawnWorkerParams, frame: RequestOperationFrame, workspace: Workspace,
  impl: 'codex' | 'claude-code', initial: NonNullable<LedgerWorker['capacity_wait']>['initial']): string {
  return sha256CanonicalJson({
    request: p.origin.request, source_id: frame.source.source_id, selection: frame.request.selection,
    delivery: frame.request.delivery, manager: p.managerKey, ceiling: frame.ceiling, permission: frame.current,
    tool: impl, task: { title: p.title, prompt: p.prompt, goal: p.goal ?? null },
    workspace: { id: workspace.workspace_id ?? null, root: workspace.root, requested: p.workspace ?? null },
    target: p.target_session, report_to: p.report_to, initial: initial ?? null,
  })
}

export interface HarnessSendToWorkerOptions {
  readonly authorize?: () => Promise<void>
  readonly requestCaller?: ConversationRequestAuthority
  readonly rejectStoppedParent?: boolean
  readonly raw?: boolean
  /** Interrupt a non-builtin mainline before delivering this direction change. */
  readonly immediate_redirect?: boolean
  readonly managerKey?: ManagerKey
  readonly thread_id?: string
  /** Absolute deadline created by the Manager tool before authorization starts. */
  readonly deadline_at?: string
  readonly onSettled?: InboxItem['onSettled']
  readonly dedupeKey?: string
  readonly onDeduplicated?: () => void
  readonly legacyContinuationAuth?: LegacyContinuationAuth
}

/**
 * reconcileOnStartup 的巡检结果(protocol-agent-v3 §12,替代 admin 的一刀切自愈)。三个
 * 桶各装 worker_id,供 P4 manager 决定唤醒哪些 monitor:
 * - revived:本轮确认化身仍活着(running/idle),台账非终态状态得到确认或对齐,需要
 *   P4 接管后续监护;
 * - failed:本轮判死(adapter 报 exited、adapter 未注册、或 adapter.state() 抛错三种
 *   "无法证明还活着"的情形之一),台账已落 failed(ended_reason='crashed');
 * - unchanged:无需恢复的记录或当前模式禁止恢复的外部化身;本轮不做任何动作,
 *   不代表该执行已退出或可以归还资源。
 */
export interface ReconcileReport {
  readonly revived: string[]
  readonly failed: string[]
  readonly unchanged: string[]
}

const EMPTY_CAPABILITY_BUNDLE: CapabilityBundle = { skills: [], mcp_servers: [] }

type InputAttempt =
  | { readonly kind: 'exited'; readonly endedReason?: IncarnationEndReason }
  | {
      readonly kind: 'stalled'
      readonly handle: IncarnationHandle
      readonly controlState: NonNullable<IncarnationHandle['initial_input']>['control_state']
      readonly report?: StateChangeReport
      readonly expectedStateChangeRevision: number
      readonly delivery: InboxDeliveryResult
    }
  | {
      readonly kind: 'delivered'
      readonly handle: IncarnationHandle
      readonly acceptedState?: NonNullable<IncarnationHandle['initial_input']>['control_state']
      readonly expectedStateChangeRevision?: number
      readonly acceptedExit?: StateChangeReport
    }

type SettledInputAttempt = Exclude<InputAttempt, { readonly kind: 'exited' }>

type ContinuationRetry = {
  readonly kind: 'retry_continuation'
  readonly impl: WorkerImplId
  readonly seq: number
  readonly endedReason?: IncarnationEndReason
}

type ContinuationDelivery = InboxSettlement | InboxDeliveryResult | InboxSettledResult | ContinuationRetry

function isContinuationRetry(delivery: ContinuationDelivery): delivery is ContinuationRetry {
  return typeof delivery === 'object' && 'kind' in delivery && delivery.kind === 'retry_continuation'
}

interface HandoffResult {
  readonly restoredDurableReceipt: boolean
  readonly delivery: ContinuationDelivery
}

function initialInputDelivery(
  initialInput: IncarnationHandle['initial_input'],
  requeueAfter = 0,
  replacement?: InboxDeliveryResult['replacement'],
): InboxSettlement | InboxDeliveryResult {
  if (!initialInput || initialInput.disposition === 'accepted') {
    return 'delivered'
  }
  return initialInput.disposition === 'not_pasted'
    ? { action: 'hold_requeue', reason: 'waiting_action', requeueAfter, replacement }
    : { action: 'hold_consumed', reason: 'input_pending', replacement }
}

function continuationDelivery(
  initialInput: IncarnationHandle['initial_input'],
  initialState: WorkerContractState,
  handle: IncarnationHandle,
  requeueAfter = 0,
  replacement?: InboxDeliveryResult['replacement'],
): ContinuationDelivery {
  if (initialState === 'exited' && initialInput?.disposition !== 'accepted') {
    return {
      kind: 'retry_continuation',
      impl: handle.impl,
      seq: handle.seq,
      endedReason: initialInput?.report?.endReason,
    }
  }
  return initialInputDelivery(initialInput, requeueAfter, replacement)
}

/**
 * 所有 closed 落账都走 ledger.upsertWorker；在此统一侦测 → onWorkerTaskClosed，
 * 避免在每个 closed 调用点重复接线。
 */
function wrapLedgerForWorkerTaskClosed(deps: HarnessDeps): HarnessDeps {
  const onClosed = deps.onWorkerTaskClosed
  if (!onClosed) return deps
  const ledger = deps.ledger
  return {
    ...deps,
    ledger: new Proxy(ledger, {
      get(target, prop, receiver) {
        if (prop === 'upsertWorker') {
          return async (
            key: Parameters<LedgerStore['upsertWorker']>[0],
            workerId: string,
            mutator: Parameters<LedgerStore['upsertWorker']>[2],
          ) => {
            let becameClosed = false
            const result = await target.upsertWorker(key, workerId, (prev) => {
              const next = mutator(prev)
              if (workerBecameClosed(prev, next)) becameClosed = true
              return next
            })
            if (becameClosed) {
              try {
                void Promise.resolve(onClosed(workerId)).catch((err) => {
                  console.error(`[WorkerHarness] onWorkerTaskClosed failed for ${workerId}:`, err)
                })
              } catch (err) {
                console.error(`[WorkerHarness] onWorkerTaskClosed failed for ${workerId}:`, err)
              }
            }
            return result
          }
        }
        const value = Reflect.get(target, prop, receiver)
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
      },
    }),
  }
}

interface PersonalWorkerSession {
  sessionId: string
  handle: IncarnationHandle
  permissionKind: RequestPermissionSource['kind']
  transport: PersonalExternalWorkerTransport
  request: LedgerWorker['origin']['request']
  reportTo: LedgerWorker['report_to']
  workspace: string
}

export class WorkerHarness {
  private readonly personalInputCallers = new WeakMap<NonNullable<InboxItem['personalInput']>, ConversationRequestAuthority>()
  private readonly personalSources = new PersonalExternalWorkerSources()
  private readonly personalSessions = new Map<string, PersonalWorkerSession>()

  verifyPersonalExternalSource(params: unknown) { return this.personalSources.verify(params) }
  revokePersonalExternalSources(): void {
    this.personalSources.close()
    this.personalSessions.clear()
  }
  // Only a hint for reconstructing original bytes. Losing one cannot grant a dispatch.
  private readonly capacitySamples = new Map<string, { capturedAt: string; workspace: string; threadFileSha256?: string }>()
  private readonly executionAdmissions = new ExecutionAdmissions()
  private readonly workspaceRelocationStopWorkers = new Set<string>()
  private workspaceRelocationStop?: { fingerprint: string; pending: Promise<{
    dispatch: 'dispatch' | 'observe'; results: ReadonlyArray<WorkspaceRelocationStopResult>
  }> }
  private readonly requestSpawnMutexes = new Map<string, AsyncMutex>()
  private readonly pendingBgNotifications = new Map<string, number>()
  private readonly continuationObservations = new Map<string, { key: string; fact: WorkerExecutionFact; runtimeFact: WorkerExecutionFact; stoppedAt?: string; stopUnverified?: boolean }>()
  private readonly continuationProjects = new Map<ManagerKey, { scope: string; projects: WorkerViewFacts['projects'] }>()
  private readonly contextStore: WorkerContextStore
  private readonly gitInspector = new WorkspaceGitInspector()
  private readonly inputDeliveryStore: InputDeliveryStore
  private readonly queryReceiptStore: QueryReceiptStore
  private readonly turnStore: WorkerTurnStore
  private readonly nativeActivityStore: NativeActivityStore
  private readonly controlOperationStore: WorkerControlOperationStore
  private readonly uiSnapshotStore: WorkerUiSnapshotStore
  private readonly nativeActivityNotificationMutexes = new Map<string, AsyncMutex>()
  private readonly nativeActivityNotificationsInFlight = new Map<string, 'registered' | 'settling'>()
  private readonly controlNotificationMutexes = new Map<string, AsyncMutex>()
  private readonly queryNotificationMutexes = new Map<string, AsyncMutex>()
  private readonly recoveryNoticeNotificationMutexes = new Map<string, AsyncMutex>()
  private readonly inputDeliveryControllers = new Map<string, AbortController>()
  private readonly pendingQueryStateChanges = new Map<
    string,
    { h: IncarnationHandle; state: WorkerContractState; report?: StateChangeReport }
  >()

  /**
   * Marks a shell-exit notification before its async rendering starts.  This
   * closes the idle-state race: task status cannot become waiting_input between
   * the registry terminal update and WorkerInbox enqueue.
   */
  beginBgNotification(workerId: string): () => void {
    this.pendingBgNotifications.set(workerId, (this.pendingBgNotifications.get(workerId) ?? 0) + 1)
    return () => {
      const remaining = (this.pendingBgNotifications.get(workerId) ?? 1) - 1
      if (remaining > 0) this.pendingBgNotifications.set(workerId, remaining)
      else this.pendingBgNotifications.delete(workerId)
    }
  }

  hasPendingBgNotification(workerId: string): boolean {
    return (this.pendingBgNotifications.get(workerId) ?? 0) > 0
  }
  private readonly mutexes = new Map<string, AsyncMutex>()
  private readonly inboxes = new Map<string, WorkerInbox>()
  private readonly eventLogs = new Map<string, WorkerEventLog>()
  /** 活性巡检的已报标记,键是 `<worker_id>#<impl>#<seq>`(见 `sweepLiveness`)。 */
  private readonly stallReports = new Map<string, StallReportMark>()
  /** Adapter state callbacks observed per incarnation; used to order harness-owned CLI input settlement. */
  private readonly stateChangeRevisions = new Map<string, number>()
  /** Carrier facts from existing startup probes/callbacks; observing them never probes an adapter. */
  private readonly executionStates = new Map<string, { state: WorkerContractState | 'unknown'; sessionRef: string }>()
  /** Serializes state callbacks and lets synchronous input wait for its hook publication. */
  private readonly stateChangeTails = new Map<string, Promise<void>>()
  /** Manager-originated deliveries are allowed to await active-episode mailbox publication. */
  private readonly synchronousDeliveryWorkers = new Map<string, number>()
  /** Retains the adapter disposition when a phase update itself cannot be persisted. */
  private readonly deliveryStallDispositions = new Map<string, 'not_pasted' | 'pending_in_ui'>()
  /** Preserves one conservative timeout outcome while its nonblocking receipt cleanup runs. */
  private readonly inputTimeoutFailures = new Map<string, InputDeliveryFailure>()
  /** Synchronous generation of the pane that currently owns input for each logical worker. */
  private readonly inputOwnershipRevisions = new Map<string, number>()
  private permissionRefreshPending = false
  private permissionRefreshInFlight?: Promise<void>
  private readonly sessionPermissionRevisions = new Map<string, string | null>()
  private readonly permissionStops = new Map<string, WorkerControlOperation>()
  private sweepInFlight = false
  private sweepTimer?: ReturnType<typeof setInterval>
  /** `stopLivenessSweep` 置位后不再接受 `startLivenessSweep`(见该方法注释的停机竞态)。 */
  private sweepStopped = false
  private recoveryNoticeDrainInFlight = false
  private recoveryNoticeTimer?: ReturnType<typeof setTimeout>
  private recoveryNoticeDeliveryStopped = false
  /** Read positions live only in this process; restarts seed each incarnation at the source end. */
  private readonly nativeTraceOffsets = new Map<string, number>()

  nativeTraceOffset(workerId: string, incarnationId: IncarnationId): Promise<number> {
    return this.nativeActivityStore.cursor(workerId, incarnationId)
  }

  private readonly deps: HarnessDeps
  private readonly threadCursorStore: WorkerThreadCursorStore

  constructor(deps: HarnessDeps) {
    this.deps = wrapLedgerForWorkerTaskClosed(deps)
    this.contextStore = new WorkerContextStore(deps.workersDir)
    this.threadCursorStore = new WorkerThreadCursorStore(deps.workersDir)
    this.inputDeliveryStore = new InputDeliveryStore(deps.workersDir)
    this.queryReceiptStore = new QueryReceiptStore(deps.workersDir)
    this.turnStore = new WorkerTurnStore(deps.workersDir)
    this.nativeActivityStore = new NativeActivityStore(deps.workersDir)
    this.controlOperationStore = new WorkerControlOperationStore(deps.workersDir)
    this.uiSnapshotStore = new WorkerUiSnapshotStore(deps.workersDir)
  }

  private isPersonalExternal(impl: WorkerImplId): boolean {
    return impl !== 'builtin' && !!(this.deps.getPersonalWorkerPresences?.() || this.deps.getPersonalExternalWorker?.())
  }

  private async executionEnv(
    impl: WorkerImplId,
    context: WorkerContext,
    execution: AgentCliExecutionRef,
  ): Promise<{ execution_env?: Record<string, string> }> {
    const desktop = await this.deps.computerUseEnv?.(context, execution) ?? {}
    if (this.isPersonalExternal(impl) || !this.deps.issueAgentCliCredential || !context.manager_key || !context.target_session) {
      // Keep the child in Agent mode even when no scoped bearer can be minted;
      // the CLI must fail closed instead of reading Admin's internal token.
      return { execution_env: { ...desktop, CRABOT_ACTOR: 'agent' } }
    }
    const credential = await this.deps.issueAgentCliCredential({
      execution,
      manager_key: context.manager_key as ManagerKey,
      target_session: context.target_session,
      ...(context.creator_friend_id ? { creator_friend_id: context.creator_friend_id } : {}),
    })
    if (!credential.token) throw new Error('Admin returned an empty Agent CLI credential')
    return { execution_env: { ...desktop, CRABOT_TOKEN: credential.token, CRABOT_ACTOR: 'agent' } }
  }

  private inputOwnershipRevision(workerId: string): number {
    return this.inputOwnershipRevisions.get(workerId) ?? 0
  }

  private bumpInputOwnershipRevision(workerId: string): void {
    this.inputOwnershipRevisions.set(workerId, this.inputOwnershipRevision(workerId) + 1)
  }

  /**
   * 见文件头"onStateChange 接线契约"。箭头函数字段:构造时绑定 this,P4 可直接把它作为
   * 三个 adapter 构造 deps 里的 `onStateChange` 传入,不需要 .bind(harness)。
   * 签名对齐三个 adapter 的 `deps.onStateChange?: (h, state, report?: StateChangeReport) => void`
   * (同步、无返回值)——内部把实际的异步台账更新做成 fire-and-forget,任何失败只
   * console.error,不抛给 adapter(adapter 侧本身也已经用 try/catch 包裹了对这个回调的调用,
   * 这里双重防御,理由一致:观察者的异常不能中断 adapter 自己的状态机推进)。
   *
   * `report` 里各字段的含义与"哪个 adapter 报得出"见 `StateChangeReport` 的字段注释;
   * 这里只说 harness 拿它做什么:
   *
   * - `lastText`:截断后放进 `state_changed` 事件的 detail,让 manager 醒来就看得到 worker
   *   说了什么；
   * - `endReason`:据此落台账,不再自己猜(修复前这里硬编码 'completed',把 builtin 经
   *   `finish_task(outcome:'failed')` 结构化上报的失败真值整个丢掉,台账/task.status/
   *   对外事件/私有 handoff package 一起记错)。
   */
  readonly handleStateChange = (h: IncarnationHandle, state: WorkerContractState, report?: StateChangeReport): void => {
    // 契约断言(同步抛,不进 fire-and-forget):endReason 只在 exited 时有意义。running/idle
    // 带着终止原因进来说明调用方的状态机接错了线,静默忽略会让台账落进说不清的中间态——
    // 抛给 adapter,由它的 try/catch 记 console.error(观察者异常不中断状态机推进)。
    if (report?.endReason !== undefined && state !== 'exited') {
      throw new Error(
        `WorkerHarness.handleStateChange: endReason '${report.endReason}' is only meaningful for state 'exited', got '${state}' ` +
          `(${h.worker_id}#${h.seq})`
      )
    }
    const revisionKey = `${h.worker_id}#${h.impl}#${h.seq}`
    this.stateChangeRevisions.set(revisionKey, (this.stateChangeRevisions.get(revisionKey) ?? 0) + 1)
    this.executionStates.set(revisionKey, { state, sessionRef: h.session_ref })
    const prior = this.stateChangeTails.get(revisionKey)
    const processing = prior
      ? prior.then(() => this.processStateChange(h, state, report))
      : this.processStateChange(h, state, report)
    const tail = processing
      .then(() => this.verifyControlOperationsForStateChange(h))
      .catch((err) => {
        console.error(`[WorkerHarness] handleStateChange failed for ${h.worker_id}#${h.seq}:`, err)
      })
    this.stateChangeTails.set(revisionKey, tail)
  }

  private async waitForStateChanges(workerId: string, before: ReadonlyMap<string, number>): Promise<void> {
    const pending: Promise<void>[] = []
    for (const [key, tail] of this.stateChangeTails) {
      if (!key.startsWith(`${workerId}#`)) continue
      const current = this.stateChangeRevisions.get(key) ?? 0
      if (current > (before.get(key) ?? 0)) pending.push(tail)
    }
    await Promise.all(pending)
  }

  /**
   * Adapter-native trace append signal. It deliberately carries no terminal text: the Harness
   * reads the structured session incrementally and persists its own high-water mark before a
   * Manager can be woken.
   */
  readonly handleNativeActivity = (h: IncarnationHandle): void => {
    this.collectNativeActivity(h)
      .then(() => {
        try {
          this.deps.onNativeActivityCollected?.(h)
        } catch (error) {
          console.error(`[WorkerHarness] native activity collected callback failed for ${h.worker_id}#${h.seq}:`, error)
        }
        return this.deliverNativeActivityNotifications(h.worker_id)
      })
      .catch((error) => console.error(`[WorkerHarness] native activity collection failed for ${h.worker_id}#${h.seq}:`, error))
  }

  private async recordCliProvision(workerId: string, incarnationId: string, impl: WorkerImplId, caps: CapabilityBundle, permissions: ResolvedPermissions | null | undefined): Promise<void> {
    if (impl === 'builtin' || !this.deps.assertExecutionPolicy) return
    const facts = { skills: caps.skills.map(skill => skill.name), mcp_servers: caps.mcp_servers.map(server => server.name),
      constraints: ['仅记录 Crabot provision 的 MCP/Skill；原生工具、实际服务连接及宿主状态未知。'],
      authorization_revision: sha256CanonicalJson(permissions ?? null) }
    const observation = executionObservation({ role: 'worker', impl, source: 'cli_provision', state: 'assembled',
      worker_id: workerId, incarnation_id: incarnationId, observed_at: this.deps.now(), tools: null, ...facts,
      revision: createHash('sha256').update(JSON.stringify({ policy_version: 1, impl, ...facts })).digest('hex') })
    await persistObservation(observationFile(this.deps.workersDir, workerId, incarnationId), observation)
  }

  private async inheritCliObservation(workerId: string, previousId: string | undefined, incarnationId: string, impl: WorkerImplId): Promise<void> {
    if (impl === 'builtin' || !this.deps.assertExecutionPolicy || !previousId) return
    const fallback = executionObservation({ role: 'worker', impl, source: 'legacy', state: 'legacy_unknown', worker_id: workerId, incarnation_id: previousId })
    const previous = await readObservation(observationFile(this.deps.workersDir, workerId, previousId), fallback)
    if (previous.state !== 'assembled') return
    const facts = { skills: previous.skills, mcp_servers: previous.mcp_servers,
      constraints: [...new Set([...previous.constraints, '接续复用已记录的注入配置，未重建当前配置。'])] }
    await persistObservation(observationFile(this.deps.workersDir, workerId, incarnationId), {
      ...previous, incarnation_id: incarnationId, observed_at: this.deps.now(), ...facts,
      revision: createHash('sha256').update(JSON.stringify({ policy_version: 1, impl, ...facts })).digest('hex'),
    })
  }

  // Called only by the verified relocation coordinator, before fixing its stop set.
  async quiesceExecutionAdmissions(): Promise<void> { await this.executionAdmissions.closeAndDrain() }

  /** Internal capture only. The coordinator must durably fix this set before sending stops. */
  async captureWorkspaceRelocationScope(): Promise<ReadonlyArray<WorkspaceRelocationWorker>> {
    const assertReady = () => {
      if (this.deps.isWorkspaceRelocationReady?.() !== true) {
        throw Object.assign(new Error('执行器启动对账尚未完成，不能固定迁移范围。'), { code: 'WORKSPACE_MAINTENANCE' })
      }
    }
    assertReady()
    await this.quiesceExecutionAdmissions()
    const entries = await this.deps.ledger.listAllWorkers()
    assertReady()
    return captureWorkspaceRelocationWorkers(entries)
  }

  /** Read-only CLI carriers; builtin/Agent-native processes still require the actual module scope. */
  async captureWorkspaceRelocationProcesses(expected: ReadonlyArray<WorkspaceRelocationWorker>, legacy?: LegacyWorkspaceExecutions): Promise<ReadonlyArray<WorkerProcessIdentity>> {
    const fingerprint = sha256CanonicalJson(expected)
    const failure = () => Object.assign(new Error('迁移执行进程与固定范围无法核验，已保留维护保护。'), { code: 'WORKSPACE_MAINTENANCE' })
    const matchesLegacy = legacy === undefined ? () => false : createLegacyWorkspaceExecutionMatcher(legacy)
    const legacyAbsences: Array<{ worker_id: string; incarnation_id: string; manager_key: ManagerKey }> = []
    const currentExitChecks: Array<() => Promise<void>> = []
    const carrierExited = (value: unknown): value is WorkerCarrierExit => !!value && typeof value === 'object'
      && !Array.isArray(value) && Object.keys(value).join(',') === 'carrier_exited' && (value as WorkerCarrierExit).carrier_exited === true
    const scope = await this.captureWorkspaceRelocationScope()
    if (sha256CanonicalJson(scope) !== fingerprint) throw failure()
    const adapters = new Map(this.deps.adapters)
    const processes: WorkerProcessIdentity[] = []
    for (const worker of scope) {
      const current = await this.deps.ledger.findWorker(worker.worker_id)
      assertWorkspaceRelocationWorkersCurrent([worker], current ? [current] : [])
      for (const fixed of worker.incarnations) {
        if (fixed.impl === 'builtin' || fixed.impl === 'legacy') continue
        const incarnation = current!.worker.incarnations.find(item => item.incarnation_id === fixed.incarnation_id)!
        if (!isExecutableIncarnation(incarnation)) throw failure()
        const adapter = adapters.get(incarnation.impl)
        if (!adapter?.captureExecutionProcesses || adapter.implId !== fixed.impl) throw failure()
        const legacyEnded = matchesLegacy(current!.managerKey, current!.worker, fixed.incarnation_id)
        const handle = Object.freeze(handleForIncarnation(worker.worker_id, incarnation)), capture = adapter.captureExecutionProcesses
        const observed = await capture.call(adapter, handle, fixed, legacyEnded ? true : undefined)
        if (this.deps.adapters.get(fixed.impl) !== adapter) throw failure()
        if (carrierExited(observed)) {
          currentExitChecks.push(async () => {
            if (adapter.captureExecutionProcesses !== capture || !carrierExited(await capture.call(adapter, handle, fixed))) throw failure()
          })
          continue
        }
        if (!Array.isArray(observed) || observed.length === 0 && !legacyEnded
          || processes.length + observed.length > 32768) throw failure()
        if (observed.length === 0) legacyAbsences.push({ worker_id: worker.worker_id, incarnation_id: fixed.incarnation_id, manager_key: worker.manager_key })
        processes.push(...observed)
      }
    }
    for (const check of currentExitChecks) await check()
    if (sha256CanonicalJson(await this.captureWorkspaceRelocationScope()) !== fingerprint) throw failure()
    if (legacyAbsences.length) {
      const latest = await this.deps.ledger.listAllWorkers()
      assertWorkspaceRelocationWorkersCurrent(scope, latest)
      const workers = new Map(latest.map(item => [item.worker.worker_id, item]))
      for (const absent of legacyAbsences) {
        const current = workers.get(absent.worker_id)
        if (!current || current.managerKey !== absent.manager_key || !matchesLegacy(current.managerKey, current.worker, absent.incarnation_id)) throw failure()
      }
    }
    if ([...adapters].some(([impl, adapter]) => this.deps.adapters.get(impl) !== adapter)) throw failure()
    // Reobserve verified snapshots after adapter reads; only independent Native evidence can establish an original generation exit.
    const { recaptureObservedProcessScope } = require(join(__dirname, '../../../../scripts/lib/owned-process-tree.cjs'))
    return recaptureObservedProcessScope(processes)
  }

  /** Internal submission only; the fixed job still must verify the complete OS/module scope. */
  requestWorkspaceRelocationStops(
    expected: ReadonlyArray<WorkspaceRelocationWorker>,
    journal: WorkspaceRelocationStopJournal,
  ): Promise<{ dispatch: 'dispatch' | 'observe'; results: ReadonlyArray<WorkspaceRelocationStopResult> }> {
    const fingerprint = sha256CanonicalJson(expected)
    if (this.workspaceRelocationStop) {
      if (this.workspaceRelocationStop.fingerprint !== fingerprint) {
        return Promise.reject(Object.assign(new Error('迁移停止范围不能更换。'), { code: 'WORKSPACE_MAINTENANCE' }))
      }
      return this.workspaceRelocationStop.pending
    }
    // Install the single operation before invoking a journal or adapter that can synchronously reenter.
    const pending = Promise.resolve().then(async () => {
      const scope = await this.captureWorkspaceRelocationScope()
      if (sha256CanonicalJson(scope) !== fingerprint) {
        throw Object.assign(new Error('执行器稳定身份已变化，不能按旧范围停止。'), { code: 'WORKSPACE_MAINTENANCE' })
      }
      for (const worker of scope) this.workspaceRelocationStopWorkers.add(worker.worker_id)
      const dispatch = await journal.prepare(scope)
      if (dispatch !== 'dispatch' && dispatch !== 'observe') throw new Error('Invalid relocation stop journal acknowledgement')
      const entries = await this.deps.ledger.listAllWorkers()
      assertWorkspaceRelocationWorkersCurrent(scope, entries)
      if (this.deps.isWorkspaceRelocationReady?.() !== true) throw new Error('执行器已进入关闭流程，停止结果尚待核验。')
      if (dispatch === 'observe') return { dispatch, results: [] }
      const results: WorkspaceRelocationStopResult[] = []
      for (const worker of scope) {
        for (const fixed of worker.incarnations) {
          const incarnation = await this.withLock(worker.worker_id, async () => {
            const current = await this.deps.ledger.findWorker(worker.worker_id)
            assertWorkspaceRelocationWorkersCurrent([worker], current ? [current] : [])
            return current!.worker.incarnations.find(item => item.incarnation_id === fixed.incarnation_id)!
          })
          const target = { worker_id: worker.worker_id, incarnation_id: fixed.incarnation_id }
          if (!isExecutableIncarnation(incarnation)) {
            results.push({ ...target, status: 'unavailable' })
            continue
          }
          const adapter = this.deps.adapters.get(incarnation.impl)
          if (!adapter) {
            results.push({ ...target, status: 'unavailable' })
            continue
          }
          try {
            const stop = adapter.stop?.bind(adapter) ?? adapter.kill.bind(adapter)
            // Do not hold a Worker lock while native callbacks settle their own ledger observations.
            await stop(handleForIncarnation(worker.worker_id, incarnation))
            results.push({ ...target, status: 'submitted' })
          } catch {
            // A rejected submission can already have reached the carrier. It is not a proved failure/exit.
            results.push({ ...target, status: 'unknown' })
          }
        }
      }
      assertWorkspaceRelocationWorkersCurrent(scope, await this.deps.ledger.listAllWorkers())
      await journal.complete(results)
      return { dispatch, results }
    })
    this.workspaceRelocationStop = { fingerprint, pending }
    return pending
  }

  private trackExecutionAdmission<T>(action: () => Promise<T>): Promise<T> {
    this.deps.assertMaintenanceAdmission?.()
    return this.executionAdmissions.run(action)
  }

  private async assertExecutionProtectionReady(): Promise<void> {
    try {
      if (this.deps.assertExecutionProtectionReady) await assertExecutionProtection(this.deps.assertExecutionProtectionReady)
    } catch (error) {
      if (error instanceof ExecutionProtectionError) throw new WorkerProtectionRefusal(error)
      throw error
    }
    this.deps.assertMaintenanceAdmission?.()
    this.executionAdmissions.assertOpen()
  }

  private runMainline<T>(workerId: string, action: () => Promise<T>, accepted = false): Promise<T> {
    return this.deps.personalTasks?.run(workerId, action, accepted) ?? action()
  }

  async personalExternalWorkersFull(): Promise<boolean> {
    return await this.deps.getPersonalWorkerPresences?.()?.isFull() ?? false
  }

  async spawnWorker(p: SpawnWorkerParams): Promise<LedgerWorker> {
    if (p.origin.request) throw new Error('REQUEST_SPAWN_REQUIRES_BOUND_ADMISSION')
    const workerId = `w-${randomUUID()}`
    return this.runMainline(workerId, () => this.spawnWorkerInternal(p, workerId))
  }

  async spawnRequestWorker(p: SpawnWorkerParams, caller: ConversationRequestAuthority): Promise<{ status: 'spawned' | 'existing'; worker: LedgerWorker }> {
    this.deps.assertExecutionAdmission?.()
    await this.assertExecutionProtectionReady()
    this.deps.assertExecutionAdmission?.()
    if (p.builtin) throw new Error('REQUEST_SPAWN_RUNTIME_MUST_BE_HOST_CONFIGURED')
    const requestThreadId = resolveEffectiveThreadId(p.thread_id, p.report_to.thread_id)
    const guard = this.deps.requestGuard?.()
    if (!guard) throw new Error('CAPABILITY_UNKNOWN: Worker request guard unavailable')
    const choices = new Map<RequestPermissionSource['kind'], WorkerImplId>()
    let selectionFailure: unknown
    let admitted = false
    const checkSpawn = async (source: RequestPermissionSource) => {
      try {
        const impl = choices.get(source.kind) ?? (this.deps.selectWorkerImpl ? this.deps.selectWorkerImpl(p.impl, undefined, source.resolved) : p.impl ?? this.deps.defaultImpl)
        this.deps.assertExecutionPolicy?.(impl, source.resolved, true)
        if (p.workspace) {
          const access = await checkFileAccess(source.resolved, p.workspace, '/', false)
          if (!access.allowed) return access
        }
        choices.set(source.kind, impl)
        return allowed
      } catch (error) {
        if ((error as { code?: string })?.code === 'WORKER_IMPLEMENTATION_NOT_READY') selectionFailure = error
        return denied('EXECUTION_POLICY_UNSUPPORTED', '请求来源不能兑现该执行器及工作目录的完整范围')
      }
    }
    try {
      return await caller.run(checkSpawn, async frame => {
        admitted = true
        if (p.managerKey !== frame.request.manager_key) throw new Error('Request spawn manager mismatch')
        const workerId = `w-request-${sha256CanonicalJson([frame.request.request_id, caller.executionScope, p.title, p.prompt, p.impl ?? null, p.workspace ?? null, p.goal ?? null, requestThreadId ?? null])}`
        let mutex = this.requestSpawnMutexes.get(workerId)
        if (!mutex) { mutex = new AsyncMutex(); this.requestSpawnMutexes.set(workerId, mutex) }
        return mutex.run(() => caller.run(checkSpawn, async frame => {
          const existing = await this.deps.ledger.findWorker(workerId)
          let retry: CapacityRetry | undefined
          if (existing) {
            const bound = await guard.load(workerId)
            if (!bound || bound.request.request_id !== frame.request.request_id || existing.worker.origin.request?.execution_scope !== caller.executionScope) throw new Error('Request spawn identity conflict')
            if (existing.worker.incarnations.some(item => isExecutableIncarnation(item) && item.session_ref)) return { status: 'existing' as const, worker: existing.worker }
            const proof = existing.worker.capacity_wait
            if (!proof || choices.get(frame.current.kind) !== proof.impl
              || (!this.deps.getPersonalWorkerPresences?.() && !this.deps.getPersonalExternalWorker?.() && !this.deps.openPersonalExternalSpawn)) {
              throw new Error(`REQUEST_SPAWN_RECOVERY_REQUIRED: ${workerId}`)
            }
            retry = { worker: existing.worker, proof }
          } else if (choices.get(frame.current.kind) !== 'builtin' && frame.request.worker_ids.includes(workerId)) {
            throw new Error(`REQUEST_SPAWN_RECOVERY_REQUIRED: ${workerId}`)
          }
          const recheckSpawn = () => caller.run(async source => {
            if (source.kind !== frame.current.kind) return denied('PERMISSION_DENIED', '派发来源已变化')
            return checkSpawn(source)
          }, async latest => {
            if ((retry || (choices.get(frame.current.kind) !== 'builtin' && (this.deps.getPersonalWorkerPresences?.() || this.deps.getPersonalExternalWorker?.())))
              && !isDeepStrictEqual(latest.current, frame.current)) throw new Error('PERMISSION_DENIED: 原派工权限已变化')
          })
          // A refused request must not bind a Worker ID that was never launched.
          const worker = await this.runMainline(workerId, async () => {
            const request = retry?.worker.origin.request ?? await guard.bindSpawn(frame, workerId, caller.executionScope)
            const principal = await boundedRequestPermissions(frame.ceiling, frame.current)
            return this.spawnWorkerInternal({ ...p, impl: choices.get(frame.current.kind),
              origin: { ...p.origin, trigger_type: 'message', creator_friend_id: frame.source.sender_friend_id ?? undefined, request },
              report_to: {
                channel_id: frame.source.message.session.channel_id,
                session_id: frame.source.message.session.session_id,
                ...(requestThreadId ? { thread_id: requestThreadId } : {}),
              },
              ...(requestThreadId ? { thread_id: requestThreadId } : {}),
              target_session: { ...frame.source.message.session, type: 'group' }, principal_permissions: principal,
            }, workerId, recheckSpawn, (file, write, managed) => caller.run(source => checkFileAccess(source.resolved, file, '/', write, managed), async () => undefined), frame, retry)
          })
          return { status: 'spawned' as const, worker }
        }))
      })
    } catch (error) {
      if (!admitted && selectionFailure && error instanceof Error && error.message.startsWith('PERMISSION_DENIED:')) throw selectionFailure
      if (!admitted && error instanceof Error && /^(PERMISSION_DENIED|CAPABILITY_UNKNOWN|EXECUTION_POLICY_UNSUPPORTED):/.test(error.message)) {
        throw Object.assign(new Error(error.message + '；Worker 未创建，任务未执行。'), { code: error.message.split(':')[0] })
      }
      throw error
    }
  }

  private async spawnWorkerInternal(...args: Parameters<WorkerHarness['spawnWorkerAdmitted']>): Promise<LedgerWorker> {
    return this.trackExecutionAdmission(() => this.spawnWorkerAdmitted(...args))
  }

  private async spawnWorkerAdmitted(p: SpawnWorkerParams, workerId: string, beforeProvision?: () => Promise<void>, authorizeFile?: (file: string, write: boolean, managed: ManagedWorkspaceScope) => Promise<void>, frame?: RequestOperationFrame, retry?: CapacityRetry): Promise<LedgerWorker> {
    this.deps.assertExecutionAdmission?.()
    await this.assertExecutionProtectionReady()
    this.deps.assertExecutionAdmission?.()
    if (!p.principal_permissions) throw Object.assign(new Error('CAPABILITY_UNKNOWN: Worker principal unavailable'), { code: 'CAPABILITY_UNKNOWN' })
    const effectiveThreadId = resolveEffectiveThreadId(p.thread_id, p.report_to.thread_id)
    const incarnationId = randomUUID()
    // P6-C §2：显式/省略统一走纯选择器（显式只查自己不 fallback；省略 default→固定顺序）。
    // 选择器抛 WORKER_IMPLEMENTATION_NOT_READY（含 ready list/reasons），无任何副作用。
    const impl = this.deps.selectWorkerImpl
      ? this.deps.selectWorkerImpl(p.impl, undefined, p.principal_permissions)
      : (p.impl ?? this.deps.defaultImpl)
    this.deps.assertExecutionPolicy?.(impl, p.principal_permissions, true)
    const owner = impl === 'builtin' ? undefined : this.deps.getPersonalWorkerPresences?.()
    const personal = impl === 'builtin' || owner ? undefined : this.deps.getPersonalExternalWorker?.()
    if (owner) await (frame ? owner.restore() : owner.checkDirectSpawn())
    if (personal && (!frame || !beforeProvision)) throw new RuntimeRpcError('FORBIDDEN', '本次外部派工缺少可核实的原来源。')
    // 选择器未注入的旧测试路径保留显式 gate。
    if (!this.deps.selectWorkerImpl && p.impl !== undefined) await this.deps.assertWorkerImplReady?.(p.impl)
    // P6-B §6.5：operation admission——当前调用内实时解析连接。
    const admission = await this.deps.admitWorkerConnection?.(impl, workerId)
    // P6-C §5.9：activation fence——第一项持久副作用（workspace/台账）前的线性化点。
    // fence 获取失败也要 dispose admission（plan §6.7 finally 清理纪律）。
    let fence: { release(): void } | undefined
    try {
      fence = this.deps.acquireWorkerFence ? await this.deps.acquireWorkerFence(impl, 'spawn') : undefined
    } catch (error) {
      if (admission) await admission.dispose()
      throw error
    }
    let admissionDisposed = false
    let admissionRetained = false
    const disposeAdmission = async () => {
      if (admission && !admissionDisposed && !admissionRetained) { admissionDisposed = true; await admission.dispose() }
    }
    let fenceReleased = false
    const releaseFence = () => { if (fence && !fenceReleased) { fenceReleased = true; fence.release() } }
    const adapter = this.deps.adapters.get(impl)
    if (!adapter) {
      // 失败路径必须 dispose：runtime 目录（如 codex CODEX_HOME）不得残留。
      releaseFence()
      await disposeAdmission()
      throw new Error(`WorkerHarness.spawnWorker: no adapter registered for impl '${impl}'`)
    }

    // workspace 解析可能失败(InvalidWorkspaceError),放在拿锁/写台账之前——失败时台账
    // 完全不会出现这条 worker,不留半成品。
    let workspace
    const recoveryRequired = () => new Error(`REQUEST_SPAWN_RECOVERY_REQUIRED: ${workerId}`)
    const originalSample = retry && this.capacitySamples.get(retry.proof.incarnation_id)
    try {
      if (retry) {
        const originalRoot = p.workspace ?? originalSample?.workspace
        if (!originalRoot || !retry.worker.workspace_id || !frame || impl !== retry.proof.impl) throw recoveryRequired()
        if ((personal || owner) && (!retry.proof.initial || await this.inputDeliveryStore.get(workerId, retry.proof.initial.delivery_id))) throw recoveryRequired()
        workspace = await this.deps.workspaces.resolveExisting(workerId, originalRoot, retry.worker.workspace_id)
        if (capacityRequestDigest(p, frame, workspace, impl, retry.proof.initial) !== retry.proof.request_sha256) throw recoveryRequired()
      } else {
        workspace = await this.deps.workspaces.resolve(workerId, p.workspace)
      }
    } catch (error) {
      releaseFence()
      await disposeAdmission()
      throw error
    }

    const managed = this.deps.workspaces.fileScope(workerId, workspace.root)
    const authorize = async (file: string, write: boolean) => {
      if (authorizeFile) return authorizeFile(file, write, managed)
      const access = await checkFileAccess(p.principal_permissions, file, '/', write, managed)
      if (!access.allowed) throw new Error(access.reason)
    }
    let preparedThread: PreparedSpawnThreadContext | undefined
    if (effectiveThreadId && this.deps.fetchThreadHistory) {
      try {
        preparedThread = await prepareSpawnThreadContext({
          workerId,
          workersDir: this.deps.workersDir,
          workspaceRoot: workspace.root,
          isDefaultTaskWorkspace:
            workspace.workspace_id === 'default' ||
            (p.workspace === undefined && workspace.workspace_id === undefined),
          channelId: p.report_to.channel_id,
          sessionId: p.report_to.session_id,
          threadId: effectiveThreadId,
          prompt: p.prompt,
          incarnationId,
          impl,
          now: this.deps.now(),
          fetchThreadHistory: this.deps.fetchThreadHistory,
          canReadFile: async (file) => {
            try {
              await authorize(file, false)
              return true
            } catch {
              return false
            }
          },
        })
      } catch (error) {
        releaseFence()
        await disposeAdmission()
        throw error
      }
    }
    const assembledPrompt = preparedThread?.assembledPrompt ?? p.prompt
    return this.withLock(workerId, async () => {
      const startedAt = this.deps.now()
      const workspaceGit = (await this.checkWorkspaceGit(workerId, workspace.root, p.principal_permissions, undefined, authorize)).current
      let captureTime = workspaceGit.captured_at
      let prompt = appendWorkspaceGitObservation(assembledPrompt, workspaceGit)
      if (retry?.proof.initial) {
        if (preparedThread?.contextFileSha256?.() !== originalSample?.threadFileSha256) throw recoveryRequired()
        if (createHash('sha256').update(prompt).digest('hex') !== retry.proof.initial.sha256) {
          if (!originalSample) throw recoveryRequired()
          captureTime = originalSample.capturedAt
          prompt = appendWorkspaceGitObservation(assembledPrompt, { ...workspaceGit, captured_at: captureTime })
          if (createHash('sha256').update(prompt).digest('hex') !== retry.proof.initial.sha256) throw recoveryRequired()
        }
      }
      const gitContext: WorkerWorkspaceGitContext = {
        worker_id: workerId, incarnation_id: incarnationId, workspace_root: workspace.root, baseline: workspaceGit,
      }
      const instructions = await this.captureInstructions({
        workersDir: this.deps.workersDir,
        workerId,
        incarnationId,
        workspaceRoot: workspace.root,
        capturedAt: startedAt,
        authorize,
      }, p.principal_permissions)
      const initial: LedgerWorker = {
        worker_id: workerId,
        workspace_id: workspace.workspace_id,
        manager_key: p.managerKey,
        task: {
          id: workerId,
          title: p.title,
          status: 'queued',
          goal: p.goal,
          created_at: startedAt,
        },
        origin: p.origin,
        report_to: {
          channel_id: p.report_to.channel_id,
          session_id: p.report_to.session_id,
          ...(effectiveThreadId ? { thread_id: effectiveThreadId } : {}),
        },
        incarnations: [
          {
            incarnation_id: incarnationId,
            seq: 1,
            impl,
            state: 'running',
            workspace: workspace.root,
            workspace_instructions: instructions.snapshot,
            workspace_git: workspaceGit,
            // adapter.spawn 尚未调用,真实 session_ref 此刻还不存在,先占位;spawn 成功后
            // 下面会用 adapter.spawn 返回的 IncarnationHandle.session_ref(protocol-agent-v3
            // §6.1,handle 自描述真值)原子补写,不依赖任何"从 handle 反查"的额外方法。
            session_ref: '',
            started_at: startedAt,
          },
        ],
        updated_at: startedAt,
      }
      if (retry && beforeProvision) await beforeProvision()
      await this.deps.ledger.upsertWorker(p.managerKey, workerId, previous => {
        if (!retry) return initial
        if (!previous || !isDeepStrictEqual(previous.capacity_wait, retry.proof) || previous.task.status !== 'queued' || previous.incarnations.length
          || !isDeepStrictEqual(previous.report_to, initial.report_to) || !isDeepStrictEqual(previous.origin.request, initial.origin.request)) throw recoveryRequired()
        const { capacity_wait: _consumed, ...original } = previous
        return { ...original, incarnations: initial.incarnations, updated_at: startedAt }
      })
      if (retry) this.capacitySamples.delete(retry.proof.incarnation_id)

      let spawnedHandle: IncarnationHandle
      let preparedPrompt: string | undefined
      let spawnPhase: 'pre_spawn' | 'spawn' = 'pre_spawn'
      try {
        // 跨实现身份快照必须先于 provision 落盘：CLI-first worker 与 builtin 一样需要它。
        const requestedContext: WorkerContext = {
          ...(p.origin.request ? { schema_version: 2 as const, request: p.origin.request } : {}),
          ...(p.principal_permissions === undefined ? {} : { principal_permissions: p.principal_permissions }),
          manager_key: p.managerKey,
          ...(p.target_session ? { target_session: p.target_session } : {}),
          ...(p.origin.creator_friend_id ? { creator_friend_id: p.origin.creator_friend_id } : {}),
        }
        const context = await this.contextStore.write(workerId, requestedContext)
        const caps = this.deps.capabilityBundle
          ? await this.deps.capabilityBundle({
              worker_id: workerId,
              impl,
              principal_permissions: context.principal_permissions,
            })
          : EMPTY_CAPABILITY_BUNDLE
        if (beforeProvision) await beforeProvision()
        await this.assertExecutionProtectionReady()
        if (personal) {
          if (!adapter.preflightProvision) throw new RuntimeRpcError('NOT_READY', '本机外部工具的配置尚未核实。')
          await adapter.preflightProvision(workspace, caps, admission?.env, admission?.connectionMode)
        } else {
          await adapter.provision(workspace, caps, admission?.connectionMode)
          await this.recordCliProvision(workerId, incarnationId, impl, caps, context.principal_permissions)
        }
        // builtin 注入:调用方显式传了就用它;没传(manager 的 spawn_worker 工具就不可能传——
        // LLMAdapter / tools 是运行时对象,不可能来自 LLM 入参)则回退到装配层注入的工厂,
        // 与 handoffIncarnation 走同一个工厂。目标实现不是 builtin 时不调工厂:CLI adapter
        // 忽略该字段,白解析一次 LLM 连接信息没有意义。工厂抛错走下面的 catch,如实落成一次
        // 失败的 spawn 尝试(queued→running→failed),不静默。
        const builtin =
          p.builtin ??
          (impl === 'builtin'
            ? await this.deps.builtinSpawnDefaults?.({
                worker_id: workerId,
                workspace,
                origin: p.origin,
                goal: p.goal,
                principal_permissions: context.principal_permissions,
                workspace_instructions: instructions,
                workspace_git: gitContext,
              })
            : undefined)
        if (preparedThread?.writeContextFile) await preparedThread.writeContextFile()
        const spec: SpawnSpec = {
          worker_id: workerId,
          incarnation_id: incarnationId,
          prompt,
          workspace_git: gitContext,
          workspace,
          ...(impl === 'builtin' ? { workspace_instructions: instructions } : {}),
          goal: p.goal,
          origin: p.origin,
          principal_permissions: context.principal_permissions,
          builtin,
          ...launchConnection(admission),
          ...await this.executionEnv(impl, context, { kind: 'worker', worker_id: workerId, incarnation_id: incarnationId }),
        }
        // 失败归因只认 WorkerImplUnavailableError（能证明 impl 失效的 adapter 级错误）；
        // 调用方/状态/数据错误（already spawned、meta 缺失等）与 provision 错误都不置 degraded。
        try {
          spawnPhase = 'spawn'
          if (beforeProvision) await beforeProvision()
          await this.assertExecutionProtectionReady()
          preparedPrompt = spec.prompt
          let returnedHandle: IncarnationHandle
          const start = () => {
            if (owner) currentWorkerLaunch()?.bindConnection(admission?.assertCurrent)
            return adapter.spawn(spec)
          }
          if ((personal || owner) && frame && beforeProvision && (impl === 'codex' || impl === 'claude-code')) {
            const guard = this.deps.requestGuard?.()
            if (!guard) throw new RuntimeRpcError('FORBIDDEN', '无法核实原派工。')
            const route = owner ? { owner, start } : personal!
            const session = await openPersonalExternalSpawn(route, this.personalSources, this.inputDeliveryStore, {
              spec, impl, frame, worker: initial, guard, now: this.deps.now,
              deadline: Date.parse(startedAt) + INPUT_DELIVERY_TIMEOUT_MS, originalDelivery: retry?.proof.initial?.delivery_id,
              recheck: async () => {
                await beforeProvision()
                await this.assertExecutionProtectionReady()
                if (owner ? this.deps.getPersonalWorkerPresences?.() !== owner : this.deps.getPersonalExternalWorker?.() !== personal) throw new RuntimeRpcError('FORBIDDEN', '原个人安装已不能核实。')
              },
            })
            if (personal && session.sessionId) this.personalSessions.set(incarnationId, { handle: session.handle, sessionId: session.sessionId, permissionKind: frame.current.kind, transport: personal,
              request: structuredClone(initial.origin.request), reportTo: structuredClone(initial.report_to), workspace: spec.workspace.root })
            returnedHandle = session.handle
          } else if (owner && impl !== 'builtin') {
            returnedHandle = await owner.run({ worker_id: workerId, incarnation_id: incarnationId, impl },
              () => this.assertWorkerExecutionPolicy(workerId, impl), start)
          } else if (retry && this.deps.openPersonalExternalSpawn) {
            returnedHandle = await this.deps.openPersonalExternalSpawn(spec, { impl: retry.proof.impl, ...(retry.proof.initial ? { initial: retry.proof.initial } : {}) })
          } else if (retry) throw recoveryRequired()
          else returnedHandle = await adapter.spawn(spec)
          if (returnedHandle.incarnation_id !== undefined && returnedHandle.incarnation_id !== incarnationId) {
            throw new Error(`WorkerHarness.spawnWorker: adapter returned mismatched incarnation_id for ${workerId}`)
          }
          spawnedHandle = { ...returnedHandle, incarnation_id: incarnationId }
        } catch (spawnError) {
          if (spawnError instanceof WorkerImplUnavailableError) {
            await this.deps.reportWorkerOutcome?.(impl, spawnError.message)
          }
          throw spawnError
        }
        await this.deps.reportWorkerOutcome?.(impl, null)
      } catch (err) {
        releaseFence()
        if ((owner || personal) && preparedPrompt !== undefined && (err as { code?: string } | null)?.code === 'OUTCOME_UNKNOWN') {
          // Preserve the one original attempt. An empty session reference cannot prove that no process was started.
          if (admission) {
            this.connectionDisposers.set(`${workerId}:1`, admission.dispose)
            admissionRetained = true
          }
          throw err
        }
        await disposeAdmission()
        const now = this.deps.now()
        if (frame && preparedPrompt !== undefined && (impl === 'codex' || impl === 'claude-code')) {
          const refusal = personalSpawnCapacity(err, { worker_id: workerId, incarnation_id: incarnationId, impl })
          if (refusal && (!retry || isDeepStrictEqual(refusal.initial, retry.proof.initial))
            && (!refusal.initial || refusal.initial.sha256 === createHash('sha256').update(preparedPrompt).digest('hex'))) {
            const proof = { ...refusal, request_sha256: capacityRequestDigest(p, frame, workspace, impl, refusal.initial) }
            await this.deps.ledger.upsertWorker(p.managerKey, workerId, prev => {
              const attempt = prev?.incarnations[0]
              if (!prev || prev.task.status !== 'queued' || prev.incarnations.length !== 1 || !attempt || attempt.incarnation_id !== incarnationId
                || attempt.impl !== impl || attempt.session_ref !== '' || !isDeepStrictEqual(prev.origin.request, p.origin.request)) {
                throw new RuntimeRpcError('OUTCOME_UNKNOWN', '无法核实原执行尝试，请从原任务查看状态。')
              }
              return { ...prev, incarnations: [], capacity_wait: proof, updated_at: now }
            })
            if (this.capacitySamples.size >= 256) {
              const oldest = this.capacitySamples.keys().next()
              if (!oldest.done) this.capacitySamples.delete(oldest.value)
            }
            this.capacitySamples.set(incarnationId, { capturedAt: captureTime, workspace: workspace.root,
              threadFileSha256: preparedThread?.contextFileSha256?.() })
            throw err
          }
          if (isPersonalExternalWorkerOpenAtCapacity(err)) {
            err = new RuntimeRpcError('OUTCOME_UNKNOWN', '无法核实原执行尝试，请从原任务查看状态。')
          }
        }
        const failed = await this.deps.ledger.upsertWorker(p.managerKey, workerId, (prev) => {
          if (!prev) return undefined
          // VALID_TRANSITIONS 里 queued 没有直达 halted 的边(只能到 running/closed)。
          // spawn 尝试确实发生过(我们已经调用了 provision/spawn),用 queued→running→halted
          // 两跳把这次失败尝试如实记录下来,而不是绕开状态机。
          const running = applyStatusTransition(prev.task, 'running', { now })
          const nextTask = applyStatusTransition(running, 'halted', {
            now,
            halt: {
              halted_at: now,
              halt_reason: 'crashed',
              detail: err instanceof Error ? err.message : String(err),
            },
          })
          const incarnations = patchIncarnationBySeq(prev.incarnations, impl, 1, {
            state: 'exited',
            ended_at: now,
            ended_reason: 'failed',
          })
          return { ...prev, task: nextTask, incarnations, updated_at: now }
        })
        // 台账上是 queued→running→failed 两跳,但这里只落一条事件,事件带的是**落账后的
        // 终点** failed;中间的 running 没有对应事件,订阅方看到的仍是 queued→failed(不是
        // 状态机合法边)。这属于"两次迁移之间没有事件 → 中间态折叠",不是订阅方读晚了造成
        // 的——后者已由 task_status 修掉。见 manager/events.ts 文件头的边界说明。
        await this.appendEvent(
          workerId,
          1,
          'exited',
          { reason: 'spawn_failed', spawn_phase: spawnPhase, message: err instanceof Error ? err.message : String(err) },
          failed?.task.status
        )
        throw err
      }

      const now = this.deps.now()
      const initialInput = spawnedHandle.initial_input
      const initialState = cliContractState(initialInput?.control_state ?? 'running')
      this.deps.personalTasks?.observe(workerId, initialState === 'running')
      const spawned = await this.deps.ledger.upsertWorker(p.managerKey, workerId, (prev) => {
        if (!prev) return undefined
        let nextTask = applyStatusTransition(prev.task, 'running', { now })
        nextTask = settleCliTask(nextTask, initialState, initialInput?.report, now)
        const incarnations = patchIncarnationBySeq(prev.incarnations, impl, 1, {
          session_ref: spawnedHandle.session_ref,
          state: initialState,
          ...(initialState === 'exited'
            ? { ended_at: now, ended_reason: initialInput?.report?.endReason ?? 'crashed' }
            : {}),
        })
        return { ...prev, task: nextTask, incarnations, updated_at: now }
      })

      // runtime file（如 codex admin_provider 的 CODEX_HOME）必须活到化身终态——
      // CLI 运行期持续读它；终态收割时统一清理（含崩溃路径的 fireIncarnationTerminal）。
      // spawn 返回即终态（启动期握手超时等）时不会有终态钩子再触发——立即 dispose。
      releaseFence()
      if (admission) {
        if (initialState === 'exited') await disposeAdmission()
        else {
          this.connectionDisposers.set(`${workerId}:1`, admission.dispose)
          admissionRetained = true
        }
      }
      if (preparedThread) {
        await this.threadCursorStore.write(workerId, {
          ...preparedThread.cursor,
          ...(spawnedHandle.session_ref ? { session_ref: spawnedHandle.session_ref } : {}),
          updated_at: now,
        })
      }

      const inbox = this.getInbox(workerId)
      inbox.release()
      if (initialState !== 'exited' && initialInput?.disposition === 'not_pasted') {
        if (!personal) inbox.enqueueFront({ text: assembledPrompt, raw: false, enqueued_at: now })
        inbox.hold('waiting_action')
      } else if (initialState !== 'exited' && initialInput?.disposition === 'pending_in_ui') {
        inbox.hold('input_pending')
      }

      if (!p.origin.request) this.sessionPermissionRevisions.set(workerId, sha256CanonicalJson(p.principal_permissions ?? null))
      await this.noteWorkspaceUse(workspace.workspace_id, now)
      await this.appendEvent(workerId, 1, 'lifecycle_changed', { change: 'spawned', impl }, spawned?.task.status)
      const uiSnapshot = await this.prepareUiSnapshot(spawnedHandle, p.managerKey, initialInput?.report, now)
      const turnOutcome = await this.createInitialInputTurn(p.managerKey, spawnedHandle, initialInput, now,
        initialTurnWake(initialState, initialInput?.report, spawned?.task.status))
      // 首轮完成回合边界的唤醒已由 enriched turn_completed 承载（协议 §6.3）；
      // 仅当无 turn（首投未干净接受/交互通知）或回合通知持久化失败时才补发 state_changed。
      if (initialInput && (initialInput.disposition !== 'accepted' || initialState !== 'running')
        && !turnOutcome?.notificationPersisted) {
        await this.appendEvent(workerId, 1, cliReportEventKind(initialInput.report), {
          ...cliReportDetail(initialState, initialInput.report),
          ...uiSnapshotDetail(uiSnapshot),
          ...(turnOutcome ? { turn_id: turnOutcome.turn.turn_id, turn_pending: true } : {}),
        }, spawned?.task.status)
      }
      return spawned as LedgerWorker
    }).catch(async error => {
      releaseFence()
      await disposeAdmission()
      throw error
    })
  }

  async sendToWorker(
    workerId: string,
    text: string,
    opts: HarnessSendToWorkerOptions & { readonly managerKey: ManagerKey },
  ): Promise<SendToWorkerResult>
  async sendToWorker(workerId: string, text: string, opts?: HarnessSendToWorkerOptions): Promise<void>
  async sendToWorker(
    workerId: string,
    text: string,
    opts?: HarnessSendToWorkerOptions,
  ): Promise<SendToWorkerResult | void> {
    // Background completion and permission notifications already belong to the original work.
    return this.trackExecutionAdmission(() => this.runMainline(workerId,
      () => this.sendToWorkerAdmitted(workerId, text, opts), !!opts?.dedupeKey && !opts.managerKey))
  }

  private assertWorkerThreadMatch(
    worker: LedgerWorker,
    requestedThreadOpt: string | undefined,
    enforce: boolean,
  ): void {
    if (!enforce) return
    const workerThread = normalizeWorkerThreadId(worker.report_to.thread_id)
    const requestedThread = normalizeWorkerThreadId(requestedThreadOpt)
    if (workerThread !== requestedThread) {
      throw new WorkerThreadMismatchError(worker.worker_id, workerThread, requestedThread)
    }
  }

  private async sendToWorkerAdmitted(
    workerId: string,
    text: string,
    opts?: HarnessSendToWorkerOptions,
  ): Promise<SendToWorkerResult | void> {
    const requestedThreadOpt = parseOptionalThreadId(opts?.thread_id, 'thread_id')
    const enforceThreadMatch = opts?.managerKey !== undefined || requestedThreadOpt !== undefined
    const inbox = this.getInbox(workerId)
    let enqueued = true
    let receipt: WorkerInputDeliveryReceipt | undefined
    let redirectTarget: ExecutableIncarnation | undefined
    let redirectHeld = false
    let redirectItem: InboxItem | undefined
    let inputEnqueued = false
    const deliveryId = opts?.managerKey ? randomUUID() : undefined
    const synchronousDeadlineAt = opts?.managerKey
      ? this.resolveSynchronousInputDeadline(opts.deadline_at)
      : undefined
    let awaitOwnerStateHooks = false

    // "读台账状态 → 判断 cancelled/化身 → 入信箱"在同一临界区完成,不允许 check-then-act 跨 await。
    try {
      this.assertSynchronousInputDeadline(synchronousDeadlineAt, deliveryId)
      let preparedContinuation: PreparedContinuationThreadContext | undefined
      const preFound = await this.deps.ledger.findWorker(workerId)
      if (preFound) {
        if (preFound.worker.task.status === 'closed') throw new TaskCancelledError(workerId)
        this.assertWorkerThreadMatch(preFound.worker, requestedThreadOpt, enforceThreadMatch)
        const preMainline = mainlineIncarnation(preFound.worker)
        if (opts?.rejectStoppedParent && preMainline?.ended_reason === 'killed') {
          throw new TaskCancelledError(workerId)
        }
        if (
          enforceThreadMatch &&
          preFound.worker.report_to.thread_id &&
          this.deps.fetchThreadHistory &&
          preMainline &&
          isExecutableIncarnation(preMainline)
        ) {
          const preContext = await this.contextStore.read(workerId)
          const preManaged = this.deps.workspaces.fileScope(workerId, preMainline.workspace)
          const canReadFile = async (file: string): Promise<boolean> => {
            if (!preContext?.principal_permissions) return false
            try {
              const access = await checkFileAccess(preContext.principal_permissions, file, '/', false, preManaged)
              return access.allowed
            } catch {
              return false
            }
          }
          const willHandoffFromExited =
            preMainline.state === 'exited' &&
            this.deps.adapters.get(preMainline.impl)?.capabilities().revive !== true
          const runPrepare = () =>
            prepareContinuationThreadContext({
              worker: preFound.worker,
              mainline: preMainline,
              threadId: preFound.worker.report_to.thread_id!,
              workersDir: this.deps.workersDir,
              userText: text,
              now: this.deps.now(),
              cursorStore: this.threadCursorStore,
              fetchThreadHistory: this.deps.fetchThreadHistory!,
              canReadFile,
              forceFullReload: willHandoffFromExited,
            })
          preparedContinuation =
            synchronousDeadlineAt !== undefined && deliveryId !== undefined
              ? await this.awaitWithinDeadline(runPrepare, synchronousDeadlineAt, deliveryId)
              : await runPrepare()
        }
      }
      const effectiveText = preparedContinuation?.effectiveText ?? text

      const prepare = () => this.withLock(workerId, async () => {
      this.assertSynchronousInputDeadline(synchronousDeadlineAt, deliveryId)
      const found = await this.deps.ledger.findWorker(workerId)
      // A queued worker lock or ledger read may have crossed the caller's deadline. Do not
      // create a redirect hold, receipt, or inbox item after the tool has timed out.
      this.assertSynchronousInputDeadline(synchronousDeadlineAt, deliveryId)
      this.deps.assertMaintenanceAdmission?.()
      this.executionAdmissions.assertOpen()
      if (!found) throw new WorkerNotFoundError(workerId)
      if (found.worker.task.status === 'closed') throw new TaskCancelledError(workerId)
      const mainline = requireMainlineIncarnation(found.worker)
      if (opts?.rejectStoppedParent && mainline.ended_reason === 'killed') throw new TaskCancelledError(workerId)
      this.assertWorkerThreadMatch(found.worker, requestedThreadOpt, enforceThreadMatch)
      await preparedContinuation?.writeContextFile?.()
      const personal = isExecutableIncarnation(mainline) && this.usesPersonalCarrier(mainline)
      if (
        !personal &&
        opts?.immediate_redirect === true &&
        isExecutableIncarnation(mainline) &&
        mainline.impl !== 'builtin' &&
        mainline.state === 'running'
      ) {
        redirectTarget = mainline
        // Keep ordinary queued text behind the redirect while the interrupt operation runs.
        inbox.hold('immediate_redirect')
        redirectHeld = true
      }

      if (opts?.managerKey) {
        const createdAt = this.deps.now()
        try {
          receipt = await this.inputDeliveryStore.create({
            delivery_id: deliveryId!,
            worker_id: workerId,
            manager_key: opts.managerKey,
            raw: opts.raw ?? false,
            text_preview: text,
            created_at: createdAt,
            updated_at: createdAt,
            deadline_at: new Date(synchronousDeadlineAt!).toISOString(),
            state: 'pending',
            phase: 'queued',
            manager_notification: { status: 'not_required' },
          })
        } catch (error) {
          throw new Error(`delivery receipt unavailable: ${sanitizeOperationFailureReason(
            error,
            this.deps.redactFailureReason,
            text,
            'receipt store failed',
          )}`)
        }
        if (receipt.state !== 'pending') {
          this.recordExpiredReceiptFailure(receipt, requireMainlineIncarnation(found.worker).seq)
          return
        }
        if (this.isSynchronousInputDeadlineExpired(synchronousDeadlineAt)) {
          this.scheduleTimedOutInputSettlement(receipt, inbox, 'cancelled')
          throw new InputDeliveryDeadlineError(deliveryId!)
        }
        this.inputDeliveryControllers.set(deliveryId!, new AbortController())
        awaitOwnerStateHooks = opts.managerKey === found.managerKey
      }

      const durableReceipt = receipt
      const commitThreadCursorIfDelivered = async (settlement: InboxSettlement) => {
        if (!preparedContinuation?.nextCursor || settlement !== 'delivered') return
        if (durableReceipt) {
          const latestReceipt = await this.inputDeliveryStore.get(workerId, durableReceipt.delivery_id)
          if (latestReceipt?.state !== 'delivered') return
        }
        const latestFound = await this.deps.ledger.findWorker(workerId)
        const latestMainline = latestFound ? mainlineIncarnation(latestFound.worker) : undefined
        const executableMainline = latestMainline && isExecutableIncarnation(latestMainline)
          ? latestMainline
          : undefined
        await this.threadCursorStore.write(workerId, {
          ...preparedContinuation.nextCursor,
          ...(executableMainline
            ? {
                incarnation_id: executableMainline.incarnation_id ?? preparedContinuation.nextCursor.incarnation_id,
                impl: executableMainline.impl,
                ...(executableMainline.session_ref ? { session_ref: executableMainline.session_ref } : {}),
              }
            : {}),
          updated_at: this.deps.now(),
        })
      }
      const item: InboxItem = {
        text: effectiveText,
        raw: opts?.raw ?? false,
        enqueued_at: this.deps.now(),
        allow_terminal_continuation: true,
        ...(personal ? { personalInput: this.personalInboxInput(mainline, effectiveText, durableReceipt, opts) } : {}),
        ...(opts?.authorize ? { authorize: opts.authorize } : {}),
        ...(opts?.rejectStoppedParent ? { reject_stopped_parent: true } : {}),
        ...(opts?.immediate_redirect === true ? { immediate_redirect: true } : {}),
        ...(durableReceipt
          ? {
              delivery_id: durableReceipt.delivery_id,
              deadline_at: durableReceipt.deadline_at,
              onPending: (reason: InboxDeliveryResult['reason']) => {
                const disposition = reason === 'input_pending' ? 'pending_in_ui' : 'not_pasted'
                this.deliveryStallDispositions.set(durableReceipt.delivery_id, disposition)
                return this.inputDeliveryStore.updatePendingPhase(
                  workerId,
                  durableReceipt.delivery_id,
                  disposition === 'pending_in_ui' ? 'pending_in_ui' : 'waiting_for_safe_input',
                  this.deps.now(),
                ).then(() => undefined)
              },
              shouldDeliver: async () =>
                !this.isSynchronousInputDeadlineExpired(Date.parse(durableReceipt.deadline_at)) &&
                (await this.inputDeliveryStore.get(workerId, durableReceipt.delivery_id))?.state === 'pending',
              onSettled: async (settlement, detail) => {
                await this.settleDurableInput(durableReceipt, effectiveText, settlement, detail)
                await commitThreadCursorIfDelivered(settlement)
                await opts?.onSettled?.(settlement, detail)
              },
            }
          : (preparedContinuation || opts?.onSettled)
            ? {
                onSettled: async (settlement, detail) => {
                  await commitThreadCursorIfDelivered(settlement)
                  await opts?.onSettled?.(settlement, detail)
                },
              }
            : {}),
        ...(opts?.dedupeKey ? { dedupe_key: opts.dedupeKey } : {}),
        ...(opts?.legacyContinuationAuth ? { legacy_continuation_auth: opts.legacyContinuationAuth } : {}),
      }
      this.assertSynchronousInputDeadline(synchronousDeadlineAt, deliveryId)
      if (redirectTarget) redirectItem = item
      if (opts?.dedupeKey && !durableReceipt) {
        enqueued = inbox.enqueueUnique(item)
      } else {
        if (opts?.immediate_redirect === true) inbox.enqueuePriority(item)
        else inbox.enqueue(item)
        enqueued = true
        inputEnqueued = durableReceipt !== undefined
      }
      })
      if (synchronousDeadlineAt !== undefined && deliveryId !== undefined) {
        await this.awaitWithinDeadline(prepare, synchronousDeadlineAt, deliveryId)
      } else {
        await prepare()
      }
    } catch (error) {
      if (redirectHeld) inbox.release('immediate_redirect')
      if (error instanceof InputDeliveryDeadlineError && deliveryId !== undefined) {
        return this.finishSynchronousInputDeadline(
          workerId,
          deliveryId,
          receipt,
          inbox,
          receipt && !inputEnqueued ? 'cancelled' : undefined,
        )
      }
      throw error
    }

    if (receipt && receipt.state !== 'pending') {
      if (redirectHeld) inbox.release('immediate_redirect')
      return this.toSendToWorkerResult(receipt)
    }

    if (!enqueued) opts?.onDeduplicated?.()
    const stateChangesBefore = new Map(
      [...this.stateChangeRevisions.entries()].filter(([key]) => key.startsWith(`${workerId}#`)),
    )
    if (receipt && awaitOwnerStateHooks) {
      this.synchronousDeliveryWorkers.set(
        workerId,
        (this.synchronousDeliveryWorkers.get(workerId) ?? 0) + 1,
      )
    }
    try {
      let redirectError: unknown
      if (redirectTarget) {
        try {
          if (opts?.authorize) await opts.authorize()
          if (receipt && synchronousDeadlineAt !== undefined) {
            const activeReceipt = receipt
            await this.awaitWithinDeadline(
              () => this.interruptForImmediateRedirect(
                workerId,
                redirectTarget!,
                synchronousDeadlineAt,
                activeReceipt.delivery_id,
              ),
              synchronousDeadlineAt,
              activeReceipt.delivery_id,
            )
          } else {
            await this.interruptForImmediateRedirect(workerId, redirectTarget)
          }
        } catch (error) {
          redirectError = error
          if (receipt) {
            if (error instanceof InputDeliveryDeadlineError) {
              return this.finishSynchronousInputDeadline(workerId, receipt.delivery_id, receipt, inbox)
            }
            try {
              const settled = await this.awaitWithinDeadline(
                () => this.failDurableInputAttempt(receipt!, inbox, error, text),
                synchronousDeadlineAt!,
                receipt.delivery_id,
              )
              return this.toSendToWorkerResult(settled)
            } catch (settlementError) {
              if (settlementError instanceof InputDeliveryDeadlineError) {
                return this.finishSynchronousInputDeadline(workerId, receipt.delivery_id, receipt, inbox)
              }
              throw new Error(`delivery receipt unavailable after redirect failure: ${sanitizeOperationFailureReason(
                settlementError,
                this.deps.redactFailureReason,
                text,
                'receipt store failed',
              )}`)
            }
          }
          else if (redirectItem) await inbox.cancelItem(redirectItem)
          else throw error
        } finally {
          inbox.release('immediate_redirect')
        }
      }

      if (!redirectError) {
        try {
          if (receipt && synchronousDeadlineAt !== undefined) {
            await this.flushInboxWithDeadline(workerId, receipt, synchronousDeadlineAt)
          }
          else await this.flushInbox(workerId)
        } catch (error) {
          if (!receipt) throw error
          if (error instanceof InputDeliveryDeadlineError) {
            return this.finishSynchronousInputDeadline(workerId, receipt.delivery_id, receipt, inbox)
          }
          try {
            const settled = await this.awaitWithinDeadline(
              () => this.failDurableInputAttempt(receipt!, inbox, error, text),
              synchronousDeadlineAt!,
              receipt.delivery_id,
            )
            return this.toSendToWorkerResult(settled)
          } catch (settlementError) {
            if (settlementError instanceof InputDeliveryDeadlineError) {
              return this.finishSynchronousInputDeadline(workerId, receipt.delivery_id, receipt, inbox)
            }
            throw new Error(`delivery receipt unavailable after input failure: ${sanitizeOperationFailureReason(
              settlementError,
              this.deps.redactFailureReason,
              text,
              'receipt store failed',
            )}`)
          }
        }
      }

      if (receipt && awaitOwnerStateHooks && synchronousDeadlineAt !== undefined) {
        try {
          await this.awaitWithinDeadline(
            () => this.waitForStateChanges(workerId, stateChangesBefore),
            synchronousDeadlineAt,
            receipt.delivery_id,
          )
        } catch (error) {
          if (!(error instanceof InputDeliveryDeadlineError)) throw error
          return this.finishSynchronousInputDeadline(workerId, receipt.delivery_id, receipt, inbox)
        }
      }

      if (!receipt) return
      let current: WorkerInputDeliveryReceipt
      try {
        current = await this.awaitWithinDeadline(
          () => this.inputDeliveryStore.readForToolResult(
            workerId,
            receipt!.delivery_id,
            this.deps.now(),
          ),
          synchronousDeadlineAt!,
          receipt.delivery_id,
        )
      } catch (error) {
        if (error instanceof InputDeliveryDeadlineError) {
          return this.finishSynchronousInputDeadline(workerId, receipt.delivery_id, receipt, inbox)
        }
        this.inputDeliveryControllers.get(receipt.delivery_id)?.abort()
        try {
          const settled = await this.awaitWithinDeadline(
            () => this.failDurableInputAttempt(receipt!, inbox, error, text),
            synchronousDeadlineAt!,
            receipt.delivery_id,
          )
          return this.toSendToWorkerResult(settled)
        } catch (settlementError) {
          if (settlementError instanceof InputDeliveryDeadlineError) {
            return this.finishSynchronousInputDeadline(workerId, receipt.delivery_id, receipt, inbox)
          }
          throw new Error(`delivery receipt unavailable after acceptance: ${sanitizeOperationFailureReason(
            settlementError,
            this.deps.redactFailureReason,
            text,
            'receipt store failed',
          )}`)
        }
      }
      if (current.state === 'pending') {
        const cancellation = inbox.cancelDeliveryImmediately(receipt.delivery_id)
        const disposition = this.deliveryStallDispositions.get(receipt.delivery_id)
        let failed: InputDeliveryFailure
        if (
          disposition === 'pending_in_ui' ||
          current.phase === 'pending_in_ui' ||
          cancellation !== 'cancelled'
        ) {
          failed = {
            reason_code: 'submission_unconfirmed_timeout',
            reason: 'input was placed in the CLI composer but acceptance could not be confirmed',
            certainty: 'unknown',
          }
        } else if (current.phase === 'waiting_for_safe_input' || current.phase === 'queued') {
          failed = {
            reason_code: 'input_surface_timeout',
            reason: 'CLI input surface was unavailable for this delivery attempt',
            certainty: 'not_delivered',
          }
        } else {
          failed = {
            reason_code: 'delivery_attempt_failed',
            reason: 'input delivery did not settle during the synchronous attempt',
            certainty: 'unknown',
          }
        }
        try {
          current = await this.awaitWithinDeadline(
            () => this.settlePendingInputFailure(current, failed, true),
            synchronousDeadlineAt!,
            receipt.delivery_id,
          )
        } catch (error) {
          if (error instanceof InputDeliveryDeadlineError) {
            return this.finishSynchronousInputDeadline(workerId, receipt.delivery_id, receipt, inbox, cancellation)
          }
          throw error
        }
      }
      return this.toSendToWorkerResult(current)
    } finally {
      if (receipt && awaitOwnerStateHooks) {
        const active = (this.synchronousDeliveryWorkers.get(workerId) ?? 1) - 1
        if (active > 0) this.synchronousDeliveryWorkers.set(workerId, active)
        else this.synchronousDeliveryWorkers.delete(workerId)
        this.deliveryStallDispositions.delete(receipt.delivery_id)
      }
    }
  }

  private async flushInboxWithDeadline(
    workerId: string,
    receipt: WorkerInputDeliveryReceipt,
    deadlineAt: number,
  ): Promise<void> {
    await this.awaitWithinDeadline(() => this.flushInbox(workerId), deadlineAt, receipt.delivery_id)
  }

  private async awaitWithinDeadline<T>(
    operation: () => Promise<T>,
    deadlineAt: number,
    deliveryId: string,
  ): Promise<T> {
    const remainingMs = deadlineAt - Date.now()
    if (remainingMs <= 0) throw new InputDeliveryDeadlineError(deliveryId)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new InputDeliveryDeadlineError(deliveryId)), remainingMs)
      timer.unref?.()
    })
    try {
      return await Promise.race([Promise.resolve().then(operation), timeout])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private assertSynchronousInputDeadline(deadlineAt: number | undefined, deliveryId: string | undefined): void {
    if (deliveryId !== undefined && this.isSynchronousInputDeadlineExpired(deadlineAt)) {
      throw new InputDeliveryDeadlineError(deliveryId)
    }
  }

  private isSynchronousInputDeadlineExpired(deadlineAt: number | undefined): boolean {
    return deadlineAt !== undefined && deadlineAt <= Date.now()
  }

  private expiredInboxDelivery(item: InboxItem | undefined, seq: number): InboxSettledResult | undefined {
    if (!item?.delivery_id || !item.deadline_at || !this.isSynchronousInputDeadlineExpired(Date.parse(item.deadline_at))) {
      return undefined
    }
    return {
      action: 'settled',
      settlement: 'dead_letter',
      detail: {
        seq,
        reason: 'input_surface_timeout',
        certainty: 'not_delivered',
      },
    }
  }

  private timeoutFailureFor(
    cancellation: ReturnType<WorkerInbox['cancelDeliveryImmediately']>,
  ): InputDeliveryFailure {
    return cancellation === 'cancelled'
      ? {
          reason_code: 'input_surface_timeout',
          reason: 'CLI input surface was unavailable before the synchronous delivery deadline',
          certainty: 'not_delivered',
        }
      : {
          reason_code: 'submission_unconfirmed_timeout',
          reason: 'input acceptance could not be confirmed before the synchronous delivery deadline',
          certainty: 'unknown',
        }
  }

  /**
   * Never await persistence from the deadline path. A queued item can be removed synchronously;
   * anything in flight, settling, or absent is conservatively unknown and reconciled later.
   */
  private finishSynchronousInputDeadline(
    workerId: string,
    deliveryId: string,
    receipt: WorkerInputDeliveryReceipt | undefined,
    inbox: WorkerInbox,
    knownCancellation?: ReturnType<WorkerInbox['cancelDeliveryImmediately']>,
  ): SendToWorkerResult {
    if (!receipt) {
      return {
        status: 'failed',
        delivery_id: deliveryId,
        worker_id: workerId,
        reason_code: 'input_surface_timeout',
        reason: 'input delivery setup exceeded the synchronous delivery deadline',
        certainty: 'not_delivered',
      }
    }
    const cancellation = knownCancellation ?? inbox.cancelDeliveryImmediately(receipt.delivery_id)
    const failure = this.timeoutFailureFor(cancellation)
    this.scheduleTimedOutInputSettlement(receipt, inbox, cancellation)
    return {
      status: 'failed',
      delivery_id: receipt.delivery_id,
      worker_id: receipt.worker_id,
      ...failure,
    }
  }

  private scheduleTimedOutInputSettlement(
    receipt: WorkerInputDeliveryReceipt,
    inbox: WorkerInbox,
    cancellation = inbox.cancelDeliveryImmediately(receipt.delivery_id),
  ): void {
    this.inputDeliveryControllers.get(receipt.delivery_id)?.abort()
    const failure = this.inputTimeoutFailures.get(receipt.delivery_id) ?? this.timeoutFailureFor(cancellation)
    if (this.inputTimeoutFailures.has(receipt.delivery_id)) return
    this.inputTimeoutFailures.set(receipt.delivery_id, failure)
    void this.settlePendingInputFailure(receipt, failure, true)
      .catch((error) => {
        console.error(`[WorkerHarness] timed out input settlement failed for ${receipt.delivery_id}:`, error)
      })
      .finally(() => {
        this.inputTimeoutFailures.delete(receipt.delivery_id)
        this.inputDeliveryControllers.delete(receipt.delivery_id)
      })
  }

  private recordExpiredReceiptFailure(receipt: WorkerInputDeliveryReceipt, seq: number): void {
    if (receipt.state !== 'failed' || !receipt.failure) return
    void this.appendAuditEvent(receipt.worker_id, seq, 'input_delivery_failed', {
      delivery_id: receipt.delivery_id,
      ...receipt.failure,
    }).catch((error) => {
      console.error(`[WorkerHarness] failed to record expired input receipt ${receipt.delivery_id}:`, error)
    })
  }

  private resolveSynchronousInputDeadline(deadlineAt: string | undefined): number {
    if (deadlineAt === undefined) return Date.now() + INPUT_DELIVERY_TIMEOUT_MS
    const parsed = Date.parse(deadlineAt)
    if (!Number.isFinite(parsed)) throw new Error(`invalid input delivery deadline: ${deadlineAt}`)
    return parsed
  }

  private async settleDurableInput(
    receipt: WorkerInputDeliveryReceipt,
    text: string,
    settlement: InboxSettlement,
    detail?: InboxSettlementDetail,
  ): Promise<void> {
    this.inputDeliveryControllers.delete(receipt.delivery_id)
    if (settlement === 'delivered') {
      const result = await this.inputDeliveryStore.settleDelivered(receipt.worker_id, receipt.delivery_id, this.deps.now())
      if (!result.transitioned) return
      const settled = result.receipt
      if (settled.state === 'delivered') {
        await this.appendAuditEvent(receipt.worker_id, detail?.seq ?? 0, 'input_sent', {
          delivery_id: receipt.delivery_id,
          text_preview: settled.text_preview,
          text_len: text.length,
        })
        return
      }
      if (!settled.failure) throw new Error(`failed delivery ${receipt.delivery_id} has no failure detail`)
      await this.appendAuditEvent(receipt.worker_id, detail?.seq ?? 0, 'input_delivery_failed', {
        delivery_id: receipt.delivery_id,
        ...settled.failure,
      })
      return
    }

    const reasonCode = isInputDeliveryFailureCode(detail?.reason)
      ? detail.reason
      : 'delivery_attempt_failed'
    const failure: InputDeliveryFailure = {
      reason_code: reasonCode,
      reason: detail?.failureReason ?? describeInputDeliveryFailure(reasonCode),
      certainty: detail?.certainty ?? 'unknown',
    }
    await this.settlePendingInputFailure(receipt, failure, true)
  }

  private async failDurableInputAttempt(
    receipt: WorkerInputDeliveryReceipt,
    inbox: WorkerInbox,
    error: unknown,
    text: string,
  ): Promise<WorkerInputDeliveryReceipt> {
    const cancellation = inbox.cancelDeliveryImmediately(receipt.delivery_id)
    const current = await this.inputDeliveryStore.get(receipt.worker_id, receipt.delivery_id)
    if (!current) throw new Error(`delivery receipt disappeared: ${receipt.delivery_id}`)
    if (current.state !== 'pending') return current

    const reasonCode: InputDeliveryFailureCode = current.phase === 'continuing'
      ? 'continuation_failed'
      : 'delivery_attempt_failed'
    const reportedCertainty = (error as { certainty?: unknown })?.certainty
    let certainty: InputDeliveryFailure['certainty'] = 'unknown'
    if (error instanceof WorkerProtectionRefusal) {
      certainty = 'not_delivered'
    } else if (reportedCertainty === 'not_delivered' || reportedCertainty === 'unknown') {
      certainty = reportedCertainty
    } else if (cancellation === 'cancelled' && current.phase !== 'attempting') {
      certainty = 'not_delivered'
    }
    const failure: InputDeliveryFailure = {
      reason_code: reasonCode,
      reason: sanitizeOperationFailureReason(
        error,
        this.deps.redactFailureReason,
        text,
        'input delivery attempt failed',
      ),
      certainty,
    }
    this.inputDeliveryControllers.delete(receipt.delivery_id)
    // The synchronous tool is about to return this failure in the Manager context;
    // do not leave the same terminal result queued for a duplicate wake.
    return this.settlePendingInputFailure(receipt, failure, true)
  }

  private toSendToWorkerResult(receipt: WorkerInputDeliveryReceipt): SendToWorkerResult {
    if (receipt.state === 'delivered') {
      return { status: 'delivered', delivery_id: receipt.delivery_id, worker_id: receipt.worker_id }
    }
    if (receipt.state === 'failed') {
      if (!receipt.failure) throw new Error(`failed delivery ${receipt.delivery_id} has no failure detail`)
      return {
        status: 'failed',
        delivery_id: receipt.delivery_id,
        worker_id: receipt.worker_id,
        ...receipt.failure,
      }
    }
    throw new Error(`delivery ${receipt.delivery_id} remained pending after synchronous attempt`)
  }

  private async inputAttemptOptions(
    workerId: string,
    deliveryId: string,
  ): Promise<Pick<SendInputOptions, 'delivery_id' | 'deadline_at' | 'signal'>> {
    const receipt = await this.inputDeliveryStore.get(workerId, deliveryId)
    if (!receipt) throw new Error(`delivery receipt not found: ${deliveryId}`)
    return {
      delivery_id: deliveryId,
      deadline_at: receipt.deadline_at,
      signal: this.inputDeliveryControllers.get(deliveryId)?.signal,
    }
  }

  /** Queue an untrusted wake only while the task is non-terminal; never revive it later. */
  async sendToActiveWorker(workerId: string, text: string): Promise<boolean> {
    return this.trackExecutionAdmission(() => this.sendToActiveWorkerAdmitted(workerId, text))
  }

  private async sendToActiveWorkerAdmitted(workerId: string, text: string): Promise<boolean> {
    const inbox = this.getInbox(workerId)
    let queued = false
    await this.withLock(workerId, async () => {
      const found = await this.deps.ledger.findWorker(workerId)
      this.deps.assertMaintenanceAdmission?.()
      this.executionAdmissions.assertOpen()
      if (!found || isTerminalStatus(found.worker.task.status)) return
      if (!mainlineIncarnation(found.worker)) return
      inbox.enqueue({
        text,
        raw: false,
        enqueued_at: this.deps.now(),
        allow_terminal_continuation: false,
      })
      queued = true
    })
    if (queued) await this.flushInbox(workerId)
    return queued
  }

  private originalRestriction(handle: IncarnationHandle) {
    return originalExecutionRestriction(handle.impl, async () => {
      const owner = this.deps.getPersonalWorkerPresences?.()
      return !!owner && await owner.verifiesOriginal(handle) && this.deps.getPersonalWorkerPresences?.() === owner
    })
  }

  private async requireOriginalCarrier(handle: IncarnationHandle): Promise<void> {
    const restriction = await this.originalRestriction(handle)
    if (restriction) throw new WorkerProtectionRefusal(new Error('EXECUTION_POLICY_UNSUPPORTED'), restriction)
  }

  private usesPersonalCarrier(handle: Pick<IncarnationHandle, 'impl' | 'incarnation_id'>): boolean {
    if (handle.impl === 'builtin') return false
    if (handle.incarnation_id && this.personalSessions.has(handle.incarnation_id)) return true
    return !!this.deps.getPersonalExternalWorker?.()
  }

  private matchesPersonalSession(session: PersonalWorkerSession, worker: LedgerWorker, incarnation: Incarnation | undefined): boolean {
    const handle = session.handle
    return !!handle.incarnation_id && !!incarnation && incarnation.incarnation_id === handle.incarnation_id
      && incarnation.impl === handle.impl && incarnation.seq === handle.seq && incarnation.session_ref === handle.session_ref
      && incarnation.workspace === session.workspace && worker.worker_id === handle.worker_id
      && isDeepStrictEqual(worker.origin.request, session.request) && isDeepStrictEqual(worker.report_to, session.reportTo)
      && this.personalSessions.get(handle.incarnation_id) === session && this.deps.getPersonalExternalWorker?.() === session.transport
  }

  private async openPersonalContinuation(
    request: Extract<PersonalExternalWorkerRequest, { operation: 'open' }>,
    transport: PersonalExternalWorkerTransport | undefined,
    original: {
      worker: LedgerWorker
      parent: IncarnationRef
      git: WorkerWorkspaceGitContext
      workspace: { root: string; runtime_root?: string; workspace_id?: string }
      deadline: number
      caller?: ConversationRequestAuthority
      authorize?: () => Promise<void>
      receiptIsCurrent(): Promise<boolean>
      entered?(): void
    },
  ): Promise<IncarnationHandle> {
    const fork = request.source.kind === 'fork'
    const fail = (attempted: boolean, full = false) => {
      const capacityReason = '本实例三个外部 Worker 名额均在使用，本次申请尚未启动。'
      if (!fork) {
        const error = new PersonalExternalInputFailure(attempted ? 'unknown' : 'not_delivered')
        if (full) error.message = capacityReason
        return error
      }
      const reason = attempted ? '本次侧问是否已经开始尚未核实，请查看原任务。' : '无法核实原任务、父会话、侧问收据或当前权限。'
      return new ForkEstablishmentError('fork_create', full ? capacityReason : reason, attempted ? 'unknown' : 'not_started')
    }
    const { worker, parent, git, workspace, caller, authorize, deadline } = original
    const guard = this.deps.requestGuard?.()
    if (!transport || !caller || !authorize || !guard || !parent.incarnation_id
      || request.source.kind === 'spawn' || request.source.parent_incarnation_id !== parent.incarnation_id
      || !Number.isSafeInteger(deadline)) throw fail(false)
    const originalSession = this.personalSessions.get(parent.incarnation_id)
    const selected = () => this.deps.getPersonalExternalWorker?.() === transport
    const verify = () => caller.run(async source => (!originalSession || originalSession.permissionKind === source.kind)
      && executionAdmission(request.impl, workerRequestSource(source).resolved).status === 'allowed'
      ? { allowed: true } : { allowed: false, reason: '原请求的当前权限不足。' }, async frame => {
      await authorize()
      const bound = await guard.load(request.worker_id)
      const main = bound && mainlineIncarnation(bound.worker)
      if (!bound || !main || main.impl !== request.impl || main.incarnation_id !== parent.incarnation_id
        || main.seq !== parent.seq || main.session_ref !== parent.session_ref || main.workspace !== workspace.root
        || bound.worker.workspace_id !== workspace.workspace_id || (fork ? main.state === 'exited' : main.state !== 'exited')
        || bound.request.status !== 'open' || bound.request.request_id !== frame.request.request_id
        || bound.worker.manager_key !== frame.request.manager_key || !isDeepStrictEqual(bound.source, frame.source)
        || !isDeepStrictEqual(bound.worker.origin.request, worker.origin.request) || !isDeepStrictEqual(bound.worker.report_to, worker.report_to)
        || bound.worker.task.status === 'closed' || bound.worker.task.halt?.stop_unverified
        || (originalSession && !this.matchesPersonalSession(originalSession, bound.worker, main))
        || !await original.receiptIsCurrent() || !selected() || Date.now() >= deadline) throw fail(false)
      return frame
    })
    let sent = false, denied = false, claimed = false
    try {
      const frame = await verify()
      const root = dirname(dirname(this.deps.workersDir))
      if (join(root, 'agent', 'workers') !== this.deps.workersDir) throw fail(false)
      const { PersonalExternalWorkerOriginals } = await import('../personal-external-originals.js')
      const reader = new PersonalExternalWorkerOriginals(() => root)
      const readSequence = await reader.prepareContinuation(request.impl, parent, git, workspace)
      const result = await this.personalSources.during(request, deadline, async (challenge, action) => {
        try {
          const current = await verify()
          if (!isDeepStrictEqual(current.current, frame.current)) throw fail(false)
          const reply = await transport.permission({ kind: frame.current.kind, source: requestSourceFor(frame.source) }, challenge, deadline)
          if (!isDeepStrictEqual(reply.source, frame.current) || !isDeepStrictEqual((await verify()).current, frame.current)) throw fail(false)
          if (action === 'claim') {
            await transport.connection(request.impl, challenge, deadline)
            if (!isDeepStrictEqual((await verify()).current, frame.current)) throw fail(false)
            claimed = true
            original.entered?.()
          }
        } catch (error) { denied = true; throw error }
      }, () => { sent = true; return transport.call(request, deadline) })
      if (!('session_id' in result) || result.session_id === originalSession?.sessionId) throw fail(true)
      try {
        if (!result.initial_input || (fork ? result.session_ref === parent.session_ref : result.session_ref !== parent.session_ref)
          || (fork && result.initial_input.disposition !== 'accepted')) throw fail(true)
        const seq = await readSequence(result.session_ref)
        await verify()
        const handle: IncarnationHandle = {
          worker_id: request.worker_id, incarnation_id: request.incarnation_id, impl: request.impl, seq,
          session_ref: result.session_ref, initial_input: result.initial_input,
          ...(request.source.kind === 'fork' ? { query_id: request.source.query_id } : {}),
        }
        this.personalSessions.set(request.incarnation_id, {
          sessionId: result.session_id, handle, permissionKind: frame.current.kind, transport,
          request: structuredClone(worker.origin.request), reportTo: structuredClone(worker.report_to), workspace: workspace.root,
        })
        return handle
      } catch (error) {
        // A new session exists. Only its own Core can establish that it has stopped.
        await transport.call({ operation: 'close', session_id: result.session_id }, Date.now() + 70_000)
        throw error
      }
    } catch (error) {
      const full = isPersonalExternalWorkerOpenAtCapacity(error)
      throw fail(claimed || (sent && !denied && !full), full)
    }
  }

  private personalInboxInput(mainline: ExecutableIncarnation, text: string,
    receipt?: WorkerInputDeliveryReceipt, opts?: HarnessSendToWorkerOptions): NonNullable<InboxItem['personalInput']> {
    const incarnationId = mainline.incarnation_id
    const session = incarnationId && this.personalSessions.get(incarnationId)
    const caller = opts?.requestCaller, authorize = opts?.authorize
    const guard = this.deps.requestGuard?.()
    const send = async (entered: () => void) => {
      if (!session || !caller || !authorize || !guard || !receipt || opts?.raw || opts?.immediate_redirect) {
        throw new PersonalExternalInputFailure('not_delivered')
      }
      return sendPersonalExternalInput(session.transport, this.personalSources, this.inputDeliveryStore, {
        sessionId: session.sessionId, impl: mainline.impl, permissionKind: session.permissionKind, caller, receipt, text, guard,
        authorize: async () => {
          await authorize()
          await this.assertWorkerExecutionPolicy(receipt.worker_id, mainline.impl)
        },
        currentSession: current => {
          const live = mainlineIncarnation(current)
          return !!live && live.state !== 'exited' && this.matchesPersonalSession(session, current, live)
            && this.inputDeliveryControllers.get(receipt.delivery_id)?.signal.aborted === false
        },
      }, entered)
    }
    // A requeued item can observe its own result, but cannot make a second submission.
    let attempt: ReturnType<typeof send> | undefined
    const input: NonNullable<InboxItem['personalInput']> = { incarnationId, send: entered => attempt ??= send(entered) }
    if (caller) this.personalInputCallers.set(input, caller)
    return input
  }

  private async attemptInput(...args: Parameters<WorkerHarness['attemptInputAdmitted']>): Promise<InputAttempt> {
    return this.trackExecutionAdmission(() => this.attemptInputAdmitted(...args))
  }

  private async attemptInputAdmitted(
    adapter: WorkerAdapter,
    handle: IncarnationHandle,
    text: string,
    raw: boolean,
    delivery?: Pick<SendInputOptions, 'immediate_redirect' | 'delivery_id' | 'deadline_at' | 'signal'>,
    authorize?: () => Promise<void>,
    onDispatch?: InboxItem['onDispatch'],
    personalInput?: InboxItem['personalInput'],
  ): Promise<InputAttempt> {
    const revisionKey = `${handle.worker_id}#${handle.impl}#${handle.seq}`
    const stateChangeRevision = this.stateChangeRevisions.get(revisionKey) ?? 0
    const inputOwnershipRevision = this.inputOwnershipRevision(handle.worker_id)
    try {
      if (personalInput) {
        const outcome = await personalInput.send(() => onDispatch?.('entered'))
        if (outcome.disposition !== 'accepted') throw new CliInputStallError(outcome.disposition, outcome.control_state)
        onDispatch?.('accepted')
        return { kind: 'delivered', handle, acceptedState: outcome.control_state, expectedStateChangeRevision: stateChangeRevision }
      }
      if (authorize) await authorize()
      await this.assertWorkerExecutionPolicy(handle.worker_id, handle.impl)
      await this.requireOriginalCarrier(handle)
      this.assertSynchronousInputDeadline(delivery?.deadline_at ? Date.parse(delivery.deadline_at) : undefined, delivery?.delivery_id)
      if (this.usesPersonalCarrier(handle)) throw new PersonalExternalInputFailure('not_delivered')
      onDispatch?.('entered')
      await adapter.sendInput(handle, text, { raw, ...delivery })
      onDispatch?.('accepted')
    } catch (error) {
      if (error instanceof WorkerExitedError) {
        return { kind: 'exited', endedReason: error.ended_reason }
      }
      if (error instanceof CliInputStallError) {
        const isCurrent = (): boolean =>
          this.inputOwnershipRevision(handle.worker_id) === inputOwnershipRevision &&
          (raw || error.disposition === 'pending_in_ui' ||
            (this.stateChangeRevisions.get(revisionKey) ?? 0) === stateChangeRevision)
        return {
          kind: 'stalled',
          handle,
          controlState: error.control_state,
          report: error.report,
          expectedStateChangeRevision: stateChangeRevision,
          delivery: {
            action: raw || error.disposition === 'pending_in_ui' ? 'hold_consumed' : 'hold_requeue',
            reason: error.disposition === 'pending_in_ui' ? 'input_pending' : 'waiting_action',
            isCurrent,
          },
        }
      }
      throw error
    }

    if (handle.impl === 'builtin') {
      // sendInput publishes running synchronously but the ledger callback may still be pending.
      if (this.executionStates.get(revisionKey)?.state === 'running') this.deps.personalTasks?.observe(handle.worker_id, true)
      return { kind: 'delivered', handle }
    }
    const cliAdapter = adapter as WorkerAdapter & {
      takeAcceptedInputExit?: (h: IncarnationHandle) => StateChangeReport | undefined
      takeUpdatedSessionRef?: (h: IncarnationHandle) => string | undefined
    }
    const sessionRef = cliAdapter.takeUpdatedSessionRef?.(handle)
    const settledHandle = sessionRef ? { ...handle, session_ref: sessionRef } : handle
    return {
      kind: 'delivered',
      handle: settledHandle,
      expectedStateChangeRevision: raw ? undefined : stateChangeRevision,
      acceptedExit: cliAdapter.takeAcceptedInputExit?.(settledHandle),
    }
  }

  private async settleInputAttempt(
    workerId: string,
    text: string,
    raw: boolean,
    attempt: SettledInputAttempt,
    item?: InboxItem,
  ): Promise<InboxSettlement | InboxDeliveryResult | InboxSettledResult> {
    if (attempt.kind === 'stalled') {
      if (attempt.delivery.isCurrent?.()) {
        await this.recordCliInputResult(
          attempt.handle,
          attempt.controlState,
          attempt.report,
          attempt.expectedStateChangeRevision,
        )
      }
      return attempt.delivery
    }

    if (raw) {
      const inbox = this.getInbox(workerId)
      const abandonsComposer = rawAbandonsComposer(text)
      await inbox.settleConsumed(
        abandonsComposer ? 'dead_letter' : 'delivered',
        abandonsComposer
          ? { seq: attempt.handle.seq, reason: 'abandoned_by_control_input', certainty: 'not_delivered' }
          : { seq: attempt.handle.seq },
      )
      inbox.release('waiting_action')
      inbox.release('input_pending')
    }
    if (attempt.acceptedExit) {
      await this.recordCliInputResult(attempt.handle, 'exited', attempt.acceptedExit)
    } else if (attempt.expectedStateChangeRevision !== undefined) {
      await this.recordCliInputResult(
        attempt.handle,
        attempt.acceptedState ?? 'running',
        undefined,
        attempt.expectedStateChangeRevision,
      )
    }
    if (item?.delivery_id) {
      return { action: 'settled', settlement: 'delivered', detail: { seq: attempt.handle.seq } }
    }
    await this.appendEvent(workerId, attempt.handle.seq, 'input_sent', {
      text_len: text.length,
      text_preview: normalizeReceiptPreview(text),
    })
    return 'delivered'
  }

  private async flushInbox(workerId: string): Promise<void> {
    const inbox = this.getInbox(workerId)
    let refused: WorkerProtectionRefusal | undefined
    // 真正的投递不占用 harness 的 per-worker 锁(见文件头说明);inbox 自身的锁保证同一
    // 信箱的并发 flush 不重复投递。deliver 内部对每个 item 重新取一次当前化身,避免用
    // 入队时刻的过期 handle 投递。
    await inbox.flush((original) => {
      let dispatched = false
      let accepted = false
      const item: InboxItem = { ...original, onDispatch: stage => {
        if (stage === 'entered') dispatched = true
        else accepted = true
      } }
      return this.trackExecutionAdmission(() => this.runMainline(workerId, async () => {
        if (refused) throw refused
        await this.assertExecutionProtectionReady()
        const found = await this.deps.ledger.findWorker(workerId)
        if (!found) throw new WorkerNotFoundError(workerId)
        // 主线化身,不能用"数组最后一个"——fork 之后数组末尾是侧问分支,投递必须仍然打到
        // 主线(protocol-agent-v3 §5.3:fork 不影响主线)。
        const incarnation = requireMainlineIncarnation(found.worker)
        const expired = this.expiredInboxDelivery(item, incarnation.seq)
        if (expired) return expired

        if (item.personalInput || (isExecutableIncarnation(incarnation) && this.usesPersonalCarrier(incarnation))) {
          if (!item.personalInput || !incarnation.incarnation_id || item.personalInput.incarnationId !== incarnation.incarnation_id
            || found.worker.task.status === 'closed'
            || (incarnation.state === 'exited' && (!this.personalInputCallers.has(item.personalInput) || item.raw || item.immediate_redirect))) {
            throw new PersonalExternalInputFailure('not_delivered')
          }
        }

        if (isLegacyIncarnation(incarnation)) {
          if (item.allow_terminal_continuation === false) return 'delivered'
          if (item.delivery_id) {
            await this.inputDeliveryStore.updatePendingPhase(workerId, item.delivery_id, 'continuing', this.deps.now())
          }
          const delivery = await this.continueLegacyWorker(workerId, item)
          if (isContinuationRetry(delivery)) {
            return this.continueTerminalWorker(
              workerId,
              item.text,
              delivery.impl,
              delivery.seq,
              item.raw,
              delivery.endedReason,
              item,
            )
          }
          return delivery
        }

        if (incarnation.state === 'exited') {
          if (item.allow_terminal_continuation === false) return 'delivered'
          if (item.delivery_id) {
            await this.inputDeliveryStore.updatePendingPhase(workerId, item.delivery_id, 'continuing', this.deps.now())
          }
          return this.continueTerminalWorker(workerId, item.text, incarnation.impl, incarnation.seq, item.raw, undefined, item)
        }

        const adapter = this.deps.adapters.get(incarnation.impl)
        if (!adapter) {
          throw new Error(`WorkerHarness.sendToWorker: no adapter registered for impl '${incarnation.impl}'`)
        }
        const handle: IncarnationHandle = {
          worker_id: workerId,
          seq: incarnation.seq,
          incarnation_id: incarnation.incarnation_id,
          impl: incarnation.impl,
          session_ref: incarnation.session_ref,
        }
        let deliveryOptions: Pick<SendInputOptions, 'delivery_id' | 'deadline_at' | 'signal'> | undefined
        if (item.delivery_id) {
          const current = await this.inputDeliveryStore.updatePendingPhase(
            workerId,
            item.delivery_id,
            'attempting',
            this.deps.now(),
          )
          deliveryOptions = {
            delivery_id: item.delivery_id,
            deadline_at: current.deadline_at,
            signal: this.inputDeliveryControllers.get(item.delivery_id)?.signal,
          }
        }
        const expiredBeforeAttempt = this.expiredInboxDelivery(item, incarnation.seq)
        if (expiredBeforeAttempt) return expiredBeforeAttempt
        const attempt = await this.attemptInput(adapter, handle, item.text, item.raw, {
          ...deliveryOptions,
          ...(item.immediate_redirect ? { immediate_redirect: true } : {}),
        }, item.authorize, item.onDispatch, item.personalInput)
        if (attempt.kind === 'exited') {
          if (item.allow_terminal_continuation === false) return 'delivered'
          if (item.delivery_id) {
            await this.inputDeliveryStore.updatePendingPhase(workerId, item.delivery_id, 'continuing', this.deps.now())
          }
          return this.continueTerminalWorker(
            workerId,
            item.text,
            incarnation.impl,
            incarnation.seq,
            item.raw,
            attempt.endedReason,
            item,
          )
        }
        return this.settleInputAttempt(workerId, item.text, item.raw, attempt, item)
      }, true)).catch(error => {
        if (error instanceof PersonalExternalInputFailure) {
          return { action: 'settled' as const, settlement: 'dead_letter' as const,
            detail: { reason: 'delivery_attempt_failed', failureReason: error.message, certainty: error.certainty } }
        }
        if (!(error instanceof WorkerProtectionRefusal)) throw error
        refused ??= error
        if (accepted) return { action: 'settled' as const, settlement: 'delivered' as const }
        return { action: 'settled' as const, settlement: 'dead_letter' as const,
          detail: { reason: 'delivery_attempt_failed', failureReason: dispatched
            ? '执行保护检查失败，调用已进入执行器，输入是否接受尚未核实；请先核实现场，不要自动重投。' : error.message,
            certainty: dispatched ? 'unknown' as const : 'not_delivered' as const } }
      })
    })
  }

  private async continueLegacyWorker(...args: Parameters<WorkerHarness['continueLegacyWorkerAdmitted']>): Promise<ContinuationDelivery> {
    return this.trackExecutionAdmission(() => this.continueLegacyWorkerAdmitted(...args))
  }

  private async continueLegacyWorkerAdmitted(
    workerId: string,
    item: InboxItem,
  ): Promise<ContinuationDelivery> {
    return this.withLock(workerId, async () => {
      const found = await this.deps.ledger.findWorker(workerId)
      if (!found) throw new WorkerNotFoundError(workerId)
      const { managerKey, worker } = found
      if (worker.task.status === 'closed') {
        await this.appendAuditEvent(workerId, 1, 'state_changed', {
          kind: 'dead_letter',
          reason: 'task_cancelled',
          text_len: item.text.length,
        })
        return item.delivery_id
          ? {
              action: 'settled',
              settlement: 'dead_letter',
              detail: { seq: mainlineIncarnation(worker)?.seq ?? 0, reason: 'task_cancelled', certainty: 'not_delivered' },
            }
          : 'dead_letter'
      }

      const legacy = requireMainlineIncarnation(worker)
      if (!isLegacyIncarnation(legacy)) {
        throw new Error('WorkerHarness.legacyContinuation: mainline changed before continuation')
      }
      const expired = this.expiredInboxDelivery(item, legacy.seq)
      if (expired) return expired
      // 可续办集合(2026-08-31 状态机修正):仅 halted。ended_reason 白名单里
      // completed/failed/pre_migration 现只有 pre_migration 可达——旧终态 v2 任务经
      // importer 映射为 closed(硬拒绝,见上方短路),不再参与续办;白名单保留是为
      // 兼容既有台账上历史化身记录的事实值。
      if (
        worker.task.status !== 'halted' ||
        !['completed', 'failed', 'pre_migration'].includes(legacy.ended_reason)
      ) {
        throw new Error('WorkerHarness.sendToWorker: legacy worker is not eligible for continuation')
      }
      const auth = item.legacy_continuation_auth
      if (
        !isLegacyContinuationAuth(auth) ||
        auth.manager_key !== managerKey ||
        !this.deps.validateLegacyContinuationAuth ||
        !await this.deps.validateLegacyContinuationAuth(auth)
      ) {
        await this.appendAuditEvent(workerId, legacy.seq, 'state_changed', {
          kind: 'dead_letter',
          reason: 'legacy_continuation_authorization_invalid',
          text_len: item.text.length,
        })
        return item.delivery_id
          ? {
              action: 'settled',
              settlement: 'dead_letter',
              detail: { seq: legacy.seq, reason: 'continuation_failed', certainty: 'not_delivered' },
            }
          : 'dead_letter'
      }

      // Source material is read-only. No legacy adapter, resume/checkpoint replay, or
      // source kill is involved in this path.
      const material = await this.readLegacyHandoffMaterial(worker, legacy.workspace)
      const workspace = await this.deps.workspaces.resolveExisting(
        worker.worker_id,
        material.workspaceCandidate,
        worker.workspace_id,
      )
      // Source reads may have waited past the synchronous deadline. Do not begin a new
      // provision/handoff after the caller has already received its timeout.
      const expiredAfterPreparation = this.expiredInboxDelivery(item, legacy.seq)
      if (expiredAfterPreparation) return expiredAfterPreparation
      // P6-C：目标选择来自 registry（排除该 worker 已用过的实现）；无 selector 的旧测试
      // 路径保留 pickUnusedImpl。
      const usedImpls = new Set(worker.incarnations.map((inc) => inc.impl).filter((impl): impl is WorkerImplId => impl !== 'legacy'))
      const targetImpl = this.deps.selectWorkerImpl
        ? this.deps.selectWorkerImpl(undefined, usedImpls, auth.principal_permissions)
        : pickUnusedImpl(worker, this.deps.adapters, this.deps.defaultImpl)
      this.deps.assertExecutionPolicy?.(targetImpl, auth.principal_permissions)
      // P6-B §6.5：legacy 接续的 spawn 同样过 registry gate + connection admission——
      // 不得绕过 ready 校验，admin_provider 形态不得回落宿主凭证。
      await this.deps.assertWorkerImplReady?.(targetImpl)
      const expiredAfterReady = this.expiredInboxDelivery(item, legacy.seq)
      if (expiredAfterReady) return expiredAfterReady
      const admission = await this.deps.admitWorkerConnection?.(targetImpl, worker.worker_id)
      const expiredAfterAdmission = this.expiredInboxDelivery(item, legacy.seq)
      if (expiredAfterAdmission) {
        if (admission) void admission.dispose().catch(() => {})
        return expiredAfterAdmission
      }
      const targetAdapter = this.deps.adapters.get(targetImpl)
      if (!targetAdapter) {
        if (admission) await admission.dispose()
        throw new Error(`WorkerHarness.legacyContinuation: no adapter registered for impl '${targetImpl}'`)
      }
      if (implAlreadyUsed(worker, targetImpl)) {
        throw new ImplAlreadyUsedError(worker.worker_id, targetImpl)
      }

      const caps = this.deps.capabilityBundle
        ? await this.deps.capabilityBundle({
            worker_id: worker.worker_id,
            impl: targetImpl,
            principal_permissions: auth.principal_permissions,
          })
        : EMPTY_CAPABILITY_BUNDLE
      const expiredAfterCapabilities = this.expiredInboxDelivery(item, legacy.seq)
      if (expiredAfterCapabilities) {
        if (admission) void admission.dispose().catch(() => {})
        return expiredAfterCapabilities
      }
      if (targetImpl === 'builtin' && !this.deps.builtinSpawnDefaults) {
        throw new Error('WorkerHarness.legacyContinuation: builtin target requires builtinSpawnDefaults')
      }
      // No context, HANDOFF, ledger, provision or spawn side effect precedes target preflight.
      await targetAdapter.preflightProvision?.(workspace, caps, undefined, admission?.connectionMode)
      const expiredAfterPreflight = this.expiredInboxDelivery(item, legacy.seq)
      if (expiredAfterPreflight) {
        if (admission) void admission.dispose().catch(() => {})
        return expiredAfterPreflight
      }

      const handoffAt = this.deps.now()
      const incarnationId = randomUUID()
      const authorizeFile = async (file: string, write: boolean) => {
        const access = await checkFileAccess(auth.principal_permissions, file, '/', write, this.deps.workspaces.fileScope(worker.worker_id, workspace.root))
        if (!access.allowed) throw new Error(access.reason)
      }
      const workspaceGit = (await this.checkWorkspaceGit(worker.worker_id, workspace.root, auth.principal_permissions, undefined, authorizeFile)).current
      const gitContext: WorkerWorkspaceGitContext = {
        worker_id: worker.worker_id, incarnation_id: incarnationId, workspace_root: workspace.root, baseline: workspaceGit,
      }
      const instructions = await this.captureInstructions({
        workersDir: this.deps.workersDir,
        workerId: worker.worker_id,
        incarnationId,
        workspaceRoot: workspace.root,
        capturedAt: handoffAt,
        authorize: authorizeFile,
      }, auth.principal_permissions).catch(async error => { if (admission) await admission.dispose(); throw error })
      const expiredAfterInstructions = this.expiredInboxDelivery(item, legacy.seq)
      if (expiredAfterInstructions) {
        if (admission) void admission.dispose().catch(() => {})
        return expiredAfterInstructions
      }
      const builtin = targetImpl === 'builtin'
        ? await this.deps.builtinSpawnDefaults?.({
            worker_id: worker.worker_id,
            workspace,
            origin: worker.origin,
            goal: worker.task.goal,
            principal_permissions: auth.principal_permissions,
            workspace_instructions: instructions,
            workspace_git: gitContext,
          })
        : undefined
      if (targetImpl === 'builtin' && !builtin) {
        throw new Error('WorkerHarness.legacyContinuation: builtinSpawnDefaults returned no runtime config')
      }
      const discardPreparedLegacyContinuation = (): void => {
        if (admission) void admission.dispose().catch(() => {})
      }
      const legacyIncarnationId = requireStableIncarnationId(legacy, worker.worker_id)
      const persistedActivity = worker.legacy_source?.kind === 'ambiguous_v3_ledger'
        ? await this.nativeActivityStore.activities(worker.worker_id, legacyIncarnationId)
        : material.events
      const expiredAfterActivityRead = this.expiredInboxDelivery(item, legacy.seq)
      if (expiredAfterActivityRead) {
        discardPreparedLegacyContinuation()
        return expiredAfterActivityRead
      }
      const handoff = await writeHandoffPackage({
        workersDir: this.deps.workersDir,
        workerId: worker.worker_id,
        sourceIncarnationId: legacyIncarnationId,
        workspace: workspace.root,
        createdAt: handoffAt,
        evidence: [
          ...ledgerHandoffEvidence(worker, legacy),
          ...traceHandoffEvidence('persisted_activity', legacyIncarnationId, persistedActivity),
        ],
      })
      const expiredAfterHandoff = this.expiredInboxDelivery(item, legacy.seq)
      if (expiredAfterHandoff) {
        discardPreparedLegacyContinuation()
        return expiredAfterHandoff
      }
      await this.contextStore.write(worker.worker_id, {
        principal_permissions: auth.principal_permissions,
      })
      const expiredAfterContextWrite = this.expiredInboxDelivery(item, legacy.seq)
      if (expiredAfterContextWrite) {
        discardPreparedLegacyContinuation()
        return expiredAfterContextWrite
      }
      // handoff 进度节点：只落审计。完成点（新化身就位的 lifecycle_changed）才唤醒 manager。
      await this.appendAuditEvent(worker.worker_id, legacy.seq, 'lifecycle_changed', {
        change: 'handoff_started',
        target_impl: targetImpl,
        legacy: true,
        handoff_id: handoff.package_id,
      })

      const prompt = renderHandoffPrompt(handoff, item.text)
      const expiredBeforeSpawn = this.expiredInboxDelivery(item, legacy.seq)
      if (expiredBeforeSpawn) {
        if (admission) void admission.dispose().catch(() => {})
        return expiredBeforeSpawn
      }
      let handle
      try {
        await this.assertExecutionProtectionReady()
        this.assertSynchronousInputDeadline(item.deadline_at ? Date.parse(item.deadline_at) : undefined, item.delivery_id)
        await targetAdapter.provision(workspace, caps, admission?.connectionMode)
        await this.recordCliProvision(worker.worker_id, incarnationId, targetImpl, caps, auth.principal_permissions)
        const expiredAfterProvision = this.expiredInboxDelivery(item, legacy.seq)
        if (expiredAfterProvision) {
          if (admission) void admission.dispose().catch(() => {})
          return expiredAfterProvision
        }
        await this.assertExecutionProtectionReady()
        this.assertSynchronousInputDeadline(item.deadline_at ? Date.parse(item.deadline_at) : undefined, item.delivery_id)
        const spec: SpawnSpec = {
          worker_id: worker.worker_id,
          incarnation_id: incarnationId,
          prompt: appendWorkspaceGitObservation(prompt, workspaceGit),
          workspace_git: gitContext,
          workspace,
          ...(targetImpl === 'builtin' ? { workspace_instructions: instructions } : {}),
          goal: worker.task.goal,
          origin: worker.origin,
          principal_permissions: auth.principal_permissions,
          builtin,
          ...(this.isPersonalExternal(targetImpl) ? { execution_env: { CRABOT_ACTOR: 'agent' } } : {}),
          ...launchConnection(admission),
        }
        handle = await this.withPersonalLaunch(workerId, targetImpl, incarnationId, async () => {
          if (!await this.deps.validateLegacyContinuationAuth?.(auth)) throw new RuntimeRpcError('FORBIDDEN', '原接续授权已失效。')
          this.deps.assertExecutionPolicy?.(targetImpl, auth.principal_permissions)
          await this.assertExecutionProtectionReady()
          this.assertSynchronousInputDeadline(item.deadline_at ? Date.parse(item.deadline_at) : undefined, item.delivery_id)
        }, () => {
          currentWorkerLaunch()?.bindConnection(admission?.assertCurrent)
          item.onDispatch?.('entered')
          return targetAdapter.spawn(spec)
        })
      } catch (error) {
        if (admission) await admission.dispose()
        throw error
      }
      if (handle.incarnation_id !== undefined && handle.incarnation_id !== incarnationId) {
        throw new Error(`WorkerHarness.legacyContinuation: adapter returned mismatched incarnation_id for ${worker.worker_id}`)
      }
      handle = { ...handle, incarnation_id: incarnationId }
      if ((handle.initial_input?.disposition ?? 'accepted') === 'accepted') item.onDispatch?.('accepted')
      if (admission) {
        if (handle.initial_input?.control_state === 'exited') await admission.dispose()
        else this.connectionDisposers.set(`${worker.worker_id}:${handle.seq}`, admission.dispose)
      }
      const initialInput = handle.initial_input
      const initialState = cliContractState(initialInput?.control_state ?? 'running')
      this.deps.personalTasks?.observe(workerId, initialState === 'running')
      const now = this.deps.now()
      const updated = await this.deps.ledger.upsertWorker(managerKey, worker.worker_id, (previous) => {
        if (!previous) return undefined
        const incarnation: Incarnation = {
          incarnation_id: incarnationId,
          seq: handle.seq,
          impl: targetImpl,
          state: initialState,
          workspace: workspace.root,
          workspace_instructions: instructions.snapshot,
          workspace_git: workspaceGit,
          session_ref: handle.session_ref,
          started_at: now,
          ...(initialState === 'exited'
            ? { ended_at: now, ended_reason: initialInput?.report?.endReason ?? 'crashed' }
            : {}),
        }
        let task = reopenTaskForContinuation(previous.task, now)
        task = settleCliTask(task, initialState, initialInput?.report, now)
        return {
          ...previous,
          task,
          incarnations: [...previous.incarnations, incarnation],
          updated_at: now,
        }
      })

      this.bumpInputOwnershipRevision(worker.worker_id)
      const inbox = this.getInbox(worker.worker_id)
      inbox.release()
      const replayedConsumed = inbox.requeueConsumed()
      await this.appendEvent(
        worker.worker_id,
        handle.seq,
        'lifecycle_changed',
        { change: 'spawned', impl: targetImpl, from_seq: legacy.seq, legacy: true },
        updated?.task.status,
      )
      const uiSnapshot = await this.prepareUiSnapshot(handle, managerKey, initialInput?.report, now)
      const turnOutcome = await this.createInitialInputTurn(managerKey, handle, initialInput, now,
        initialTurnWake(initialState, initialInput?.report, updated?.task.status))
      if (initialInput && (initialInput.disposition !== 'accepted' || initialState !== 'running')
        && !turnOutcome?.notificationPersisted) {
        await this.appendEvent(
          worker.worker_id,
          handle.seq,
          cliReportEventKind(initialInput.report),
          {
            ...cliReportDetail(initialState, initialInput.report),
            ...uiSnapshotDetail(uiSnapshot),
            ...(turnOutcome ? { turn_id: turnOutcome.turn.turn_id, turn_pending: true } : {}),
          },
          updated?.task.status,
        )
      }
      return continuationDelivery(
        initialInput,
        initialState,
        handle,
        replayedConsumed,
        { text: prompt, raw: item.raw },
      )
    })
  }

  private async readLegacyHandoffMaterial(
    worker: LedgerWorker,
    fallbackWorkspace: string,
  ): Promise<{
    readonly events: ReadonlyArray<NormalizedTraceEvent>
    readonly workspaceCandidate: string
  }> {
    if (worker.legacy_source?.kind === 'ambiguous_v3_ledger') {
      return { events: [], workspaceCandidate: fallbackWorkspace }
    }
    const snapshotPath = join(this.deps.workersDir, worker.worker_id, 'legacy-task.json')
    let snapshot: Record<string, unknown> | undefined
    try {
      const value: unknown = JSON.parse(await fs.readFile(snapshotPath, 'utf8'))
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        snapshot = value as Record<string, unknown>
      }
    } catch (error) {
      console.warn(`[WorkerHarness] legacy snapshot unavailable for ${worker.worker_id}:`, error)
    }

    let traces: Awaited<ReturnType<typeof readLegacyTraces>> | undefined
    try {
      traces = await readLegacyTraces(join(dirname(this.deps.workersDir), 'traces'))
    } catch (error) {
      console.warn(`[WorkerHarness] legacy traces unavailable for ${worker.worker_id}:`, error)
    }
    const byId = new Map(
      [...(traces?.values() ?? [])].flat().map((trace) => [trace.trace_id, trace]),
    )
    const selected = (worker.legacy_source?.trace_ids ?? [])
      .map((id) => byId.get(id))
      .filter((trace): trace is NonNullable<typeof trace> => trace !== undefined)
    const candidate = [...selected]
      .reverse()
      .find((trace) => typeof trace.resume_checkpoint?.worker_state?.cwd === 'string')
      ?.resume_checkpoint?.worker_state?.cwd

    // Never replay checkpoint messages/permissions into the new engine. Only the immutable
    // imported task snapshot and trace lifecycle/outcome metadata become a private package.
    const traceSummary = selected.map((trace) => ({
      trace_id: trace.trace_id,
      started_at: trace.started_at,
      ended_at: trace.ended_at,
      outcome: trace.outcome,
    }))
    const raw = JSON.stringify({ task: snapshot, traces: traceSummary })
    return {
      events: [{
        ts: this.deps.now(),
        kind: 'lifecycle',
        summary: raw,
      }],
      workspaceCandidate: candidate ?? fallbackWorkspace,
    }
  }

  /**
   * Handoff is derived from the native session parser while the source is still available.
   * A parser failure is non-fatal: the durable Harness event history still lets the next
   * incarnation see lifecycle facts, without reintroducing terminal capture as a data path.
   */
  private async captureHandoffPackage(
    worker: LedgerWorker,
    source: ExecutableIncarnation,
    adapter: WorkerAdapter | undefined,
    handle: IncarnationHandle,
    createdAt: string,
  ): Promise<HandoffPackage> {
    const sourceIncarnationId = requireStableIncarnationId(source, worker.worker_id)
    const evidence: HandoffEvidenceInput[] = ledgerHandoffEvidence(worker, source)
    const unavailable: string[] = []
    let activityCaptured = false
    if (adapter?.readTrace) {
      try {
        const trace = await adapter.readTrace(handle, { offset: 0 })
        if (trace.events.length > 0) {
          evidence.push(...traceHandoffEvidence('native_session', sourceIncarnationId, trace.events))
          activityCaptured = true
        } else {
          unavailable.push('native_session: no structured activity was available')
        }
      } catch (error) {
        unavailable.push('native_session: unreadable')
        console.warn(`[WorkerHarness] handoff native trace unavailable for ${worker.worker_id}#${source.seq}:`, error)
      }
    } else {
      unavailable.push('native_session: adapter has no structured trace reader')
    }

    if (!activityCaptured) {
      const persisted = await this.nativeActivityStore.activities(worker.worker_id, sourceIncarnationId)
      if (persisted.length > 0) {
        evidence.push(...traceHandoffEvidence('persisted_activity', sourceIncarnationId, persisted))
        activityCaptured = true
      } else {
        unavailable.push('persisted_activity: no recorded activity was available')
      }
    }

    if (!activityCaptured) {
      const ledgerEvents = (await this.readWorkerEvents(worker.worker_id))
        .filter((event) => event.seq === source.seq)
      if (ledgerEvents.length > 0) {
        evidence.push(...ledgerEventHandoffEvidence(worker.worker_id, source, ledgerEvents))
      } else {
        unavailable.push('ledger: no source lifecycle evidence was available')
      }
    }

    return writeHandoffPackage({
      workersDir: this.deps.workersDir,
      workerId: worker.worker_id,
      sourceIncarnationId,
      workspace: source.workspace,
      createdAt,
      evidence,
      unavailable,
    })
  }

  /**
   * 跨实现切换(manager 主导,protocol-agent-v3 §5.3"跨实现切换")。走与透明接续完全
   * 相同的交接路径(见 handoffIncarnation),区别只是:目标实现由调用方显式指定(不做
   * "原 impl 若仍可用则沿用"的自动选择),且源化身可能仍然存活(由 handoffIncarnation
   * 内部负责在这种情况下经 stop operation 核验后标 superseded)。
   *
   * 已知约束(三轮 review 修复,见 ImplAlreadyUsedError 类注释):不支持"切到该 worker
   * 曾经用过的实现"——含切回原实现(如 cc → codex → cc)、含切到当前正在用的同一实现。
   * 三个 adapter 的 spawn 都硬编码 seq=1 且带"already spawned"守卫,kill 不清除这道守卫
   * 记忆,对同一 worker_id 二次 spawn 必然失败。handoffIncarnation 的 pre-flight 会在写
   * 私有 handoff package、kill 源化身之前用 (worker.incarnations 是否已有 impl 匹配的记录) 判定并
   * fail-fast 抛 ImplAlreadyUsedError,不留半成品。根治需要 harness 自己分配 seq,是协议
   * 级改动,留待后续(protocol-agent-v3 §6.1 已知限制)。
   */
  async switchWorkerImpl(workerId: string, impl: WorkerImplId, note?: string): Promise<void> {
    this.deps.assertExecutionAdmission?.()
    let restoredDurableReceipt = false
    await this.withLock(workerId, async () => {
      const found = await this.deps.ledger.findWorker(workerId)
      if (!found) throw new WorkerNotFoundError(workerId)
      const { worker, managerKey } = found
      // closed 是唯一硬拒绝(protocol-agent-v3 §5.5,与 sendToWorker/continueTerminalWorker
      // 的 closed 短路对齐)。若主线化身已因 killWorker 落 exited,不加这道校验会让
      // handoffIncarnation 跳过 kill 段直接 provision+spawn 新化身,把用户明确要求终止的
      // 任务无声复活成 running。halted 允许切换(等价于"在办任务换实现"续办的合理场景,
      // §5.3),只有 closed 硬拒绝。
      if (worker.task.status === 'closed') throw new TaskCancelledError(workerId)
      const mainline = requireMainlineIncarnation(worker)
      const handoff = await this.runMainline(workerId, () =>
        this.handoffIncarnation(managerKey, worker, requireExecutableIncarnation(mainline), impl, note ?? ''))
      restoredDurableReceipt = handoff.restoredDurableReceipt
    })
    // The old pane no longer owns a consumed durable receipt; resume its FIFO on the new incarnation.
    if (restoredDurableReceipt) await this.flushInbox(workerId)
  }

  /**
   * §5.3 透明接续:sendToWorker 命中终态化身时的分流入口。全程在该 worker 的 per-worker
   * 锁临界区内完成(brief 要求:"接续全过程在该 worker 的临界区内完成,避免与并发
   * sendToWorker/kill 交错"),调用方(inbox.flush 的 deliver 回调)本身跑在锁外,这里
   * 重新拿锁。
   *
   * sourceImpl/sourceSeq 是调用方在锁外观察到的"疑似已终态"的化身 (impl, seq)(来自台账
   * incarnation.state==='exited' 的读,或 adapter.sendInput 抛出的 WorkerExitedError 所对应
   * 的化身)。拿到锁之后必须用这对 (sourceImpl, sourceSeq)(而非再次读到的台账 state 字段)
   * 判断"这次接续还要不要做"——台账的 state 字段可能滞后于 adapter 的真实状态
   * (handleStateChange 是 fire-and-forget 异步写台账,sendInput 抛错时台账不一定已经写完),
   * 但 (sourceImpl, sourceSeq) 对应的化身"已经不是当前主线"这件事(mainline.impl !== sourceImpl
   * || mainline.seq !== sourceSeq)只有在真的发生过一次接续/切换之后才可能为真——这是判断
   * "是否已被并发接续抢先完成"唯一可靠的信号,不能用可能滞后的 state 字段替代。
   *
   * 只比 seq 不比 impl 是不够的(与 processStateChange 约 942 行的 M1 收口同一原则):等锁
   * 期间若发生的是跨实现接续/切换(如 codex#1 顶替 claude-code#1,两个 adapter 实例各自
   * nextSeq 从 1 计数,撞号是常态),新旧化身可能撞上同一个 seq——只比 seq 会把这次已经
   * 发生过的接续误判成"没发生",转而把当前存活的新主线当成终态源再接续一次(对活着的化身
   * 调 adapter.resume,adapter 侧会因"未终态"拒绝并抛错,错误经 inbox.flush 穿透给
   * sendToWorker 的调用方,打破"透明接续对调用方无感"的契约)。
   *
   * raw 透传:"补送到当前主线"分支和 sendToWorker 正常路径(见上面的 adapter.sendInput 调用)
   * 必须保持同一投递语义——`raw: true` 的原始敲键消息若在补送时丢了这个标志,会被当成普通
   * 消息投递,行为对调用方不再透明。
   *
   * 二轮 review 收口(锁内可重入求值):上面"补送到当前主线"分支曾经无条件把当前主线当存活
   * 化身直投,既不查 mainline.state,adapter.sendInput 抛出的 WorkerExitedError 也没像
   * sendToWorker 正常路径那样被接住转接续——deliver 卡在旧主线投递期间若发生并发接续/
   * 切换,且等锁期间新主线又自然退出(或 adapter 权威判定它已退出,即便台账还没追上),这个
   * WorkerExitedError 会原样穿透 inbox.flush,条目 unshift 回队首、错误砸给 sendToWorker
   * 的调用方,违反"投递永不因状态失败"与"接续对调用方无感"。
   *
   * 修法:整个"判定源化身 → 决定补送/接续"改成锁内(同一临界区,不重新拿锁——私有方法
   * 自身持锁,递归调用会死锁)的可重入求值循环:每轮拿当前源 (curImpl, curSeq) 重新读一次
   * 台账并判定——
   *   - 主线就是当前源且已终态 → 走 revive/handoff,结束;
   *   - 主线已换且存活 → 尝试补送;若 sendInput 抛 WorkerExitedError,不出锁,把这个新主线
   *     当作新的源回到循环顶部重新求值(即转接续);
   *   - 主线已换且台账里已是终态 → 不浪费一次注定失败的 sendInput,直接把它当作新的源
   *     回到循环顶部(同样转接续)。
   * 循环设上限(MAX_CONTINUATION_ITERATIONS)防病态抖动(主线在极端并发下连续多次切换/
   * 自然退出撞上同一次投递):超限说明短时间内发生了异常密集的接续/切换,不是本方法能
   * 收敛处理的情形,记事件后抛出明确错误(调用方 inbox.flush 会把这条消息放回队首,下次
   * flush 重试)。
   */
  private async continueTerminalWorker(
    workerId: string,
    text: string,
    sourceImpl: WorkerImplId,
    sourceSeq: number,
    raw: boolean,
    /**
     * 调用方是从 adapter 抛出的 WorkerExitedError 走到这里时,该错误携带的 adapter 侧
     * `ended_reason` 真值;调用方是读台账 state==='exited' 走到这里的则不带(那种情形下
     * 台账已经有终态记录,reviveIncarnation 的回填段本就不会触发)。
     */
    sourceEndReason?: IncarnationEndReason,
    item?: InboxItem,
  ): Promise<InboxSettlement | InboxDeliveryResult | InboxSettledResult> {
    const result = await this.withLock(
      workerId,
      async (): Promise<InboxSettlement | InboxDeliveryResult | InboxSettledResult | { attempt: SettledInputAttempt }> => {
      let curImpl = sourceImpl
      let curSeq = sourceSeq
      // 与 (curImpl, curSeq) 同步前进:每次改换源化身,这个原因也要跟着换成新源的,
      // 否则会把旧源的终止原因错记到新源头上。
      let curEndReason = sourceEndReason

      for (let iteration = 0; iteration < MAX_CONTINUATION_ITERATIONS; iteration++) {
        const found = await this.deps.ledger.findWorker(workerId)
        if (!found) throw new WorkerNotFoundError(workerId)
        const { worker, managerKey } = found
        if (item?.reject_stopped_parent &&
          (curEndReason === 'killed' || requireMainlineIncarnation(worker).ended_reason === 'killed')) return 'dead_letter'
        const expired = this.expiredInboxDelivery(item, curSeq)
        if (expired) return expired

        // task 在锁外投递期间被 killWorker 打断(如 send 卡在 tmux 投递期间调 kill,这条
        // 消息在拿到这把锁之前就已经确定要走接续路径了):§5.5"唯一硬拒绝:closed"只
        // 约束 sendToWorker 入队前的把关(见该方法顶部),这里是入队之后才发现的迟到判定,
        // 不能再用同一处把关。closed 是唯一终态,不能被下面的 reviveIncarnation/handoffIncarnation
        // 复活成 running——那样会让已经明确要求终止的 task 又"activate"出一个新化身。
        // 同时"send_to_worker 投递永不因状态失败"
        // 是调用方(inbox.flush)的既有契约,消息不能静默消失:丢弃这条并记 dead-letter 事件,
        // 不重新抛出(抛出会砸向早已异步返回的 sendToWorker 调用方,变成没人处理的 rejection)。
        if (worker.task.status === 'closed') {
          await this.appendAuditEvent(workerId, curSeq, 'state_changed', {
            kind: 'dead_letter',
            reason: 'task_cancelled',
            text_len: text.length,
          })
          return item?.delivery_id
            ? {
                action: 'settled',
                settlement: 'dead_letter',
                detail: { seq: curSeq, reason: 'task_cancelled', certainty: 'not_delivered' },
              }
            : 'dead_letter'
        }

        const mainline = requireMainlineIncarnation(worker)
        if (!isExecutableIncarnation(mainline)) {
          throw new Error('WorkerHarness.sendToWorker: legacy worker continuation is not available')
        }
        assertWorkerCarrierProtection(mainline.impl)

        if (item?.personalInput && (mainline.incarnation_id !== item.personalInput.incarnationId
          || mainline.seq !== sourceSeq || mainline.impl !== sourceImpl)) throw new PersonalExternalInputFailure('not_delivered')

        if (mainline.seq !== curSeq || mainline.impl !== curImpl) {
          // 并发窗口:拿锁之前,该 worker 已经被另一次并发触发的接续/切换抢先完成——主线已经
          // 前进到更新的化身(按 (impl, seq) 判定,不能只比 seq,见上面方法注释)。
          if (mainline.state === 'exited') {
            // 台账已经把这个更新的主线也记为终态——不必再尝试一次注定失败的 sendInput,
            // 把它当作新的源头,回到循环顶部,以它走接续。
            curImpl = mainline.impl
            curSeq = mainline.seq
            // 台账已有这条化身的终态记录,回填段不会触发,没有原因要携带。
            curEndReason = undefined
            continue
          }
          // 按普通投递语义把这条消息补送到当前(存活)主线,不重复接续,并保留原条目的
          // raw 标志。
          const adapter = this.deps.adapters.get(mainline.impl)
          if (!adapter) {
            throw new Error(`WorkerHarness.sendToWorker: no adapter registered for impl '${mainline.impl}'`)
          }
          const handle: IncarnationHandle = {
            worker_id: workerId,
            seq: mainline.seq,
            impl: mainline.impl,
            session_ref: mainline.session_ref,
          }
          const deliveryOptions = item?.delivery_id
            ? {
                ...(await this.inputAttemptOptions(workerId, item.delivery_id)),
                ...(item.immediate_redirect ? { immediate_redirect: true } : {}),
              }
            : item?.immediate_redirect ? { immediate_redirect: true } : undefined
          const expiredBeforeAttempt = this.expiredInboxDelivery(item, mainline.seq)
          if (expiredBeforeAttempt) return expiredBeforeAttempt
          const attempt = await this.attemptInput(
            adapter,
            handle,
            text,
            raw,
            deliveryOptions,
            item?.authorize,
            item?.onDispatch,
          )
          if (attempt.kind === 'exited') {
            // adapter 侧权威判定这个"看起来存活"的新主线其实也已经终态(台账的异步状态
            // 回调还没追上)——同样不出锁,把它当作新的源头回到循环顶部转接续。
            curImpl = mainline.impl
            curSeq = mainline.seq
            curEndReason = attempt.endedReason
            continue
          }
          // CLI stall / accepted-exit / 延后 session_ref 必须与普通 flush 路径共用结算；
          // 结算可能重新获取 worker lock，所以先把 attempt 带出当前临界区。
          return { attempt }
        }

        // 主线就是当前源:走接续(revive/handoff)。
        const adapter = this.deps.adapters.get(mainline.impl)
        if (!adapter) {
          throw new Error(`WorkerHarness.sendToWorker: no adapter registered for impl '${mainline.impl}' (continuation)`)
        }

        const canResume = adapter.capabilities().revive
        if (item?.personalInput && !canResume) throw new PersonalExternalInputFailure('not_delivered')
        if (canResume) {
          const expiredBeforeRevive = this.expiredInboxDelivery(item, mainline.seq)
          if (expiredBeforeRevive) return expiredBeforeRevive
          const delivery = await this.reviveIncarnation(
            managerKey,
            worker,
            mainline,
            adapter,
            text,
            curEndReason,
            item,
          )
          if (isContinuationRetry(delivery)) {
            curImpl = delivery.impl
            curSeq = delivery.seq
            curEndReason = delivery.endedReason
            continue
          }
          return delivery
        } else {
          // "原 impl 若仍可用则沿用,否则 defaultImpl"(brief)是加 ImplAlreadyUsedError 守卫
          // 之前的选择逻辑,现在必然自绝:mainline.impl 就是正在办理接续的这条化身所在的
          // impl,它在 worker.incarnations 里必然已经"用过",沿用它会被 handoffIncarnation
          // 的 pre-flight 直接拒绝。改选一个这个 worker 尚未用过的可用实现(pickUnusedImpl:
          // defaultImpl 优先,否则从 deps.adapters 里挑第一个未用过的);全都用过时原样交给
          // handoffIncarnation 的 pre-flight 统一抛 ImplAlreadyUsedError,不在这里重复判断。
          // 三个既有实现目前都是 revive:true,这条分支走不到真实 adapter;为将来的不可复活
          // 实现(如 legacy)保留。
          const usedImpls2 = new Set(worker.incarnations.map((inc) => inc.impl).filter((impl): impl is WorkerImplId => impl !== 'legacy'))
          const targetImpl = this.deps.selectWorkerImpl
            ? this.deps.selectWorkerImpl(undefined, usedImpls2, await this.currentWorkerPermissions(worker.worker_id) ?? undefined)
            : pickUnusedImpl(worker, this.deps.adapters, this.deps.defaultImpl)
          const expiredBeforeHandoff = this.expiredInboxDelivery(item, mainline.seq)
          if (expiredBeforeHandoff) return expiredBeforeHandoff
          const handoff = await this.handoffIncarnation(
            managerKey,
            worker,
            mainline,
            targetImpl,
            text,
            true,
            raw,
            item,
          )
          if (isContinuationRetry(handoff.delivery)) {
            curImpl = handoff.delivery.impl
            curSeq = handoff.delivery.seq
            curEndReason = handoff.delivery.endedReason
            continue
          }
          return handoff.delivery
        }
      }

      // 超出重求值上限:短时间内主线连续多次切换/自然退出,撞上了同一次投递的每一次重新
      // 判定,不是本方法能收敛处理的病态抖动。记事件留痕,抛出明确错误——inbox.flush 会把
      // 这条消息放回队首、原样向上抛,不静默丢弃,调用方或下一轮 flush 有机会重试。
      await this.appendEvent(workerId, curSeq, 'state_changed', {
        kind: 'continuation_loop_exceeded',
        max_iterations: MAX_CONTINUATION_ITERATIONS,
        text_len: text.length,
      })
      throw new Error(
        `WorkerHarness.continueTerminalWorker: exceeded max re-evaluation iterations (${MAX_CONTINUATION_ITERATIONS}) ` +
          `for worker ${workerId}; mainline kept changing/exiting faster than this delivery could settle on a source`
      )
    })
    if (typeof result === 'object' && 'attempt' in result) {
      return this.settleInputAttempt(workerId, text, raw, result.attempt, item)
    }
    if (!item?.delivery_id || typeof result !== 'string' || result !== 'delivered') return result
    const found = await this.deps.ledger.findWorker(workerId)
    return {
      action: 'settled',
      settlement: 'delivered',
      detail: { seq: found ? requireMainlineIncarnation(found.worker).seq : sourceSeq },
    }
  }

  /** capabilities().revive===true 分支:adapter.resume 拉起新化身,session 满保真接续。 */
  private async reviveIncarnation(...args: Parameters<WorkerHarness['reviveIncarnationAdmitted']>): Promise<ContinuationDelivery> {
    return this.trackExecutionAdmission(() => this.reviveIncarnationAdmitted(...args))
  }

  private async reviveIncarnationAdmitted(
    managerKey: ManagerKey,
    worker: LedgerWorker,
    mainline: ExecutableIncarnation,
    adapter: WorkerAdapter,
    text: string,
    /** adapter 经 WorkerExitedError 报上来的源化身终止原因(见下面回填段的注释)。 */
    sourceEndReason?: IncarnationEndReason,
    item?: InboxItem,
  ): Promise<ContinuationDelivery> {
    this.deps.assertExecutionAdmission?.()
    const personal = this.usesPersonalCarrier(mainline)
    const originalTransport = personal ? this.deps.getPersonalExternalWorker?.() : undefined
    const caller = item?.personalInput && this.personalInputCallers.get(item.personalInput)
    if (personal && (!caller || !originalTransport || !item?.delivery_id || !item.deadline_at || !item.authorize
      || item.raw || item.immediate_redirect || item.personalInput?.incarnationId !== mainline.incarnation_id)) {
      throw new PersonalExternalInputFailure('not_delivered')
    }
    // P6-B：resume 重验 ready（「已有 running incarnation 不杀，新 resume/handoff 重验」）。
    if (item?.authorize) await item.authorize()
    await this.deps.assertWorkerImplReady?.(mainline.impl)
    const expiredAfterReady = this.expiredInboxDelivery(item, mainline.seq)
    if (expiredAfterReady) return expiredAfterReady
    const incarnationId = randomUUID()
    const workerContext = await this.contextStore.read(worker.worker_id)
    await this.assertWorkerExecutionPolicy(worker.worker_id, mainline.impl)
    const gitPermissions = await this.currentWorkerPermissions(worker.worker_id, mainline.impl) ?? undefined
    const boundWorkspace = await this.deps.workspaces.resolveExisting(worker.worker_id, mainline.workspace, worker.workspace_id)
    const workspaceGit = (await this.checkWorkspaceGit(worker.worker_id, mainline.workspace, gitPermissions, undefined, (file, write) => this.assertWorkerFileAccess(worker.worker_id, file, write))).current
    const gitContext: WorkerWorkspaceGitContext = {
      worker_id: worker.worker_id, incarnation_id: incarnationId, workspace_root: mainline.workspace, baseline: workspaceGit,
    }
    const instructions = await this.captureInstructions({
      workersDir: this.deps.workersDir,
      workerId: worker.worker_id,
      incarnationId,
      workspaceRoot: mainline.workspace,
      capturedAt: this.deps.now(),
      authorize: (file, write) => this.assertWorkerFileAccess(worker.worker_id, file, write),
    }, gitPermissions)
    const expiredAfterInstructions = this.expiredInboxDelivery(item, mainline.seq)
    if (expiredAfterInstructions) return expiredAfterInstructions
    // P6-B §6.5：resume 同样 operation-time 解析连接（revision 变化即拒绝）。
    const admission = personal ? undefined : await this.deps.admitWorkerConnection?.(mainline.impl, worker.worker_id)
    const expiredAfterAdmission = this.expiredInboxDelivery(item, mainline.seq)
    if (expiredAfterAdmission) {
      if (admission) void admission.dispose().catch(() => {})
      return expiredAfterAdmission
    }
    const prevRef: IncarnationRef = { worker_id: worker.worker_id, incarnation_id: mainline.incarnation_id, seq: mainline.seq, session_ref: mainline.session_ref }
    // resume 直接把 text 作为 wakeInput 传入——接续就是这次输入的投递方式,不需要在
    // resume 成功之后再补一次 adapter.sendInput。
    let sourceActivityBaseline: number | undefined
    try {
      if (!personal) sourceActivityBaseline = await this.establishCliResumeActivityBaseline(worker.worker_id, mainline, adapter)
    } catch (error) {
      // 原生 session 不可读时不伪造 activity；接续本身仍可继续，后续读取再按既有降级处理。
      console.error(`[WorkerHarness] failed to establish native activity baseline for revived worker ${worker.worker_id}#${mainline.seq}:`, error)
    }
    const expiredBeforeResume = this.expiredInboxDelivery(item, mainline.seq)
    if (expiredBeforeResume) {
      if (admission) void admission.dispose().catch(() => {})
      return expiredBeforeResume
    }
    let newHandle: IncarnationHandle
    try {
      if (!personal && mainline.impl !== 'builtin') {
        const permissions = await this.currentWorkerPermissions(worker.worker_id, mainline.impl)
        const caps = this.deps.capabilityBundle ? await this.deps.capabilityBundle({ worker_id: worker.worker_id, impl: mainline.impl,
          principal_permissions: permissions ?? undefined }) : EMPTY_CAPABILITY_BUNDLE
        await this.assertExecutionProtectionReady()
        await adapter.provision(boundWorkspace, caps, admission?.connectionMode, prevRef)
        await this.recordCliProvision(worker.worker_id, incarnationId, mainline.impl, caps, permissions)
      }
      if (item?.authorize) await item.authorize()
      await this.assertWorkerExecutionPolicy(worker.worker_id, mainline.impl)
      let returnedHandle: IncarnationHandle
      if (personal) {
        if (!item?.delivery_id || !item.deadline_at || !mainline.incarnation_id || mainline.impl === 'builtin') {
          throw new PersonalExternalInputFailure('not_delivered')
        }
        const { delivery_id, deadline_at } = item
        returnedHandle = await this.openPersonalContinuation({
          operation: 'open', impl: mainline.impl, worker_id: worker.worker_id, incarnation_id: incarnationId,
          source: { kind: 'resume', parent_incarnation_id: mainline.incarnation_id },
          initial: { kind: 'delivery', delivery_id, text: appendWorkspaceGitObservation(text, workspaceGit) },
        }, originalTransport, {
          worker, parent: prevRef, git: gitContext, workspace: boundWorkspace,
          caller, authorize: item.authorize, deadline: Date.parse(deadline_at), entered: () => item.onDispatch?.('entered'),
          receiptIsCurrent: async () => {
            const receipt = await this.inputDeliveryStore.get(worker.worker_id, delivery_id)
            return receipt?.manager_key === managerKey && receipt.state === 'pending' && receipt.phase === 'continuing'
              && !receipt.raw && receipt.deadline_at === deadline_at && this.inputDeliveryControllers.get(delivery_id)?.signal.aborted === false
          },
        })
      } else {
        const resumeOptions: ResumeOptions = {
          ...(worker.workspace_id ? { workspace: boundWorkspace } : {}),
          workspace_git: gitContext,
          ...(admission ? { connection_env: admission.env } : {}),
          ...(admission?.connectionMode ? { connection_mode: admission.connectionMode } : {}),
          ...await this.executionEnv(mainline.impl, workerContext ?? {}, {
            kind: 'worker', worker_id: worker.worker_id, incarnation_id: incarnationId,
          }),
          incarnation_id: incarnationId,
          ...(mainline.impl === 'builtin' ? { workspace_instructions: instructions } : {}),
        }
        await this.recheckContinuation(worker.worker_id, mainline.impl, item)
        returnedHandle = await this.withPersonalLaunch(worker.worker_id, mainline.impl, incarnationId,
          () => this.recheckContinuation(worker.worker_id, mainline.impl, item), () => {
            currentWorkerLaunch()?.bindConnection(admission?.assertCurrent)
            item?.onDispatch?.('entered')
            return adapter.resume(prevRef, appendWorkspaceGitObservation(text, workspaceGit), resumeOptions)
          })
      }
      if (returnedHandle.incarnation_id !== undefined && returnedHandle.incarnation_id !== incarnationId) {
        throw new Error(`WorkerHarness.reviveIncarnation: adapter returned mismatched incarnation_id for ${worker.worker_id}`)
      }
      newHandle = { ...returnedHandle, incarnation_id: incarnationId }
      if ((newHandle.initial_input?.disposition ?? 'accepted') === 'accepted') item?.onDispatch?.('accepted')
      await this.deps.reportWorkerOutcome?.(mainline.impl, null)
    } catch (error) {
      if (error instanceof WorkerImplUnavailableError) {
        await this.deps.reportWorkerOutcome?.(mainline.impl, error.message)
      }
      if (admission) await admission.dispose()
      throw error
    }
    // 新化身的 runtime 资源活到新化身终态（spawn 路径同纪律）。
    if (admission) this.connectionDisposers.set(`${worker.worker_id}:${newHandle.seq}`, admission.dispose)

    const initialInput = newHandle.initial_input
    const initialState = cliContractState(initialInput?.control_state ?? 'running')
    this.deps.personalTasks?.observe(worker.worker_id, initialState === 'running')
    // 返回即终态（启动期握手超时等）不会再有终态钩子——立即 dispose，不注册。
    if (admission && initialState === 'exited') {
      this.connectionDisposers.delete(`${worker.worker_id}:${newHandle.seq}`)
      await admission.dispose()
    }
    const now = this.deps.now()
    const revived = await this.deps.ledger.upsertWorker(managerKey, worker.worker_id, (prev) => {
      if (!prev) return undefined
      const newIncarnation: Incarnation = {
        incarnation_id: incarnationId,
        seq: newHandle.seq,
        impl: newHandle.impl,
        state: initialState,
        workspace: mainline.workspace,
        session_ref: newHandle.session_ref,
        started_at: now,
        workspace_instructions: instructions.snapshot,
        workspace_git: workspaceGit,
        ...(initialState === 'exited'
          ? { ended_at: now, ended_reason: initialInput?.report?.endReason ?? 'crashed' }
          : {}),
        // forked_from 不填——resume 产出的新化身入主线链(protocol-agent-v3 §5.3)。
      }
      // 源化身(mainline)台账态若仍非 exited——sendToWorker 经 WorkerExitedError 走到这里时,
      // 台账的异步状态回调很可能还没追上 adapter 的真实状态(见 continueTerminalWorker 顶部
      // 注释)——必须在 revive 前把它收尾,否则新化身入链后主线就换成了新 seq,后续迟到的
      // processStateChange 会因 mainline.seq !== h.seq 被直接丢弃,旧化身永久卡在非终态、
      // 无终态记录。对齐 handoffIncarnation 对同一竞态的处理(§5.3):这里同样只在源化身
      // 台账态非 exited 时才回填,不覆盖已经真实记录过的终态。回填的原因优先取
      // `sourceEndReason`——adapter 抛 WorkerExitedError 时随错误带上来的自己那份
      // `ended_reason` 真值(builtin 是 finish_task 的结构化确证);它缺席只有一种情形:
      // 重启后 adapter 的常驻 runtime 表为空、连落盘 meta 都读不回来,对 adapter 而言
      // 这条化身只是"与已终态等价",确实无原因可给。那时沿用既有近似值 'completed'
      // ——语境是"已经在准备接续续命",不是被 kill。
      const incarnations =
        mainline.state !== 'exited'
          ? patchIncarnationBySeq(prev.incarnations, mainline.impl, mainline.seq, {
              state: 'exited',
              ended_at: now,
              ended_reason: sourceEndReason ?? 'completed',
            })
          : prev.incarnations
      let nextTask = reopenTaskForContinuation(prev.task, now)
      nextTask = settleCliTask(nextTask, initialState, initialInput?.report, now)
      return {
        ...prev,
        task: nextTask,
        incarnations: [...incarnations, newIncarnation],
        updated_at: now,
      }
    })

    try {
      if (!personal) await this.inheritCliNativeActivityCursor(mainline, newHandle, sourceActivityBaseline)
    } catch (error) {
      // activity 观测是对已接受接续的补充；缓存暂不可读时仍让新化身继续运行。
      console.error(`[WorkerHarness] failed to inherit native activity cursor for revived worker ${worker.worker_id}#${newHandle.seq}:`, error)
    }

    this.bumpInputOwnershipRevision(worker.worker_id)
    const inbox = this.getInbox(worker.worker_id)
    inbox.release()
    const replayedConsumed = inbox.requeueConsumed()
    await this.noteWorkspaceUse(worker.workspace_id, now)
    await this.appendEvent(worker.worker_id, newHandle.seq, 'lifecycle_changed', { change: 'resumed', from_seq: mainline.seq }, revived?.task.status)
    const uiSnapshot = await this.prepareUiSnapshot(newHandle, managerKey, initialInput?.report, now)
    const turnOutcome = await this.createInitialInputTurn(managerKey, newHandle, initialInput, now,
      initialTurnWake(initialState, initialInput?.report, revived?.task.status))
    if (initialInput && (initialInput.disposition !== 'accepted' || initialState !== 'running')
      && !turnOutcome?.notificationPersisted) {
      await this.appendEvent(worker.worker_id, newHandle.seq, cliReportEventKind(initialInput.report), {
        ...cliReportDetail(initialState, initialInput.report),
        ...uiSnapshotDetail(uiSnapshot),
        ...(turnOutcome ? { turn_id: turnOutcome.turn.turn_id, turn_pending: true } : {}),
      }, revived?.task.status)
    }
    if (personal && initialInput?.disposition === 'not_pasted') {
      return { action: 'settled', settlement: 'dead_letter',
        detail: { certainty: 'not_delivered', reason: 'delivery_attempt_failed', failureReason: '执行器确认本次接续输入未贴入。' } }
    }
    if (personal && initialState === 'exited' && initialInput?.disposition !== 'accepted') {
      return { action: 'settled', settlement: 'dead_letter',
        detail: { certainty: 'unknown', reason: 'delivery_attempt_failed', failureReason: '原接续已退出，输入是否送达尚未核实。' } }
    }
    return continuationDelivery(initialInput, initialState, newHandle, replayedConsumed)
  }

  /**
   * capabilities().revive===false 分支(交接续办),以及 switchWorkerImpl 复用的公共路径。
   * 顺序对齐 protocol-agent-v3 §5.3"跨实现切换":目标实现先完成无副作用 provision pre-flight
   * → Harness 持久化交接包 → (若仍存活)stop 核验并标 superseded → 同 workspace provision+spawn 新实现 → 化身链 +1。
   */
  private async handoffIncarnation(...args: Parameters<WorkerHarness['handoffIncarnationAdmitted']>): Promise<HandoffResult> {
    const [manager, worker, source, impl, input, owned, raw, item] = args
    const targetId = randomUUID()
    // Reserve before capturing the package or stopping the live source. An expired inbox item has no target.
    return this.trackExecutionAdmission(() => this.withPersonalLaunch(worker.worker_id, impl, targetId,
      () => this.recheckContinuation(worker.worker_id, impl, item),
      () => this.handoffIncarnationAdmitted(manager, worker, source, impl, input, owned, raw, item, targetId),
      result => isDeepStrictEqual(result.delivery, this.expiredInboxDelivery(item, source.seq))))
  }

  private async handoffIncarnationAdmitted(
    managerKey: ManagerKey,
    worker: LedgerWorker,
    source: ExecutableIncarnation,
    targetImpl: WorkerImplId,
    input: string,
    inputOwnedByInbox = false,
    inboxRaw = false,
    deadlineItem?: InboxItem,
    targetIncarnationId: string = randomUUID(),
  ): Promise<HandoffResult> {
    this.deps.assertExecutionAdmission?.()
    const expiredBeforePreparation = this.expiredInboxDelivery(deadlineItem, source.seq)
    if (expiredBeforePreparation) return { restoredDurableReceipt: false, delivery: expiredBeforePreparation }
    const sourceAdapter = this.deps.adapters.get(source.impl)
    const sourceHandle: IncarnationHandle = {
      worker_id: worker.worker_id,
      ...(source.incarnation_id ? { incarnation_id: source.incarnation_id } : {}),
      seq: source.seq,
      impl: source.impl,
      session_ref: source.session_ref,
    }

    if (deadlineItem?.authorize) await deadlineItem.authorize()
    await this.assertWorkerExecutionPolicy(worker.worker_id, targetImpl)
    // 0. Pre-flight(三轮 review 修复):目标 impl 若在这个 worker 名下已经有过任何化身
    // (含已终态、含 fork 分支,见 ImplAlreadyUsedError 类注释)——即"切到该 worker 曾经用过
    // 的实现"(含切回原实现、同实现切换)——必然会在下面 step 3 的 newAdapter.spawn 里抛错:
    // 三个 adapter 的 spawn 都硬编码 seq=1 且带"already spawned"守卫,kill 不清除这道守卫
    // 记忆。若这里不拦,失败会发生在 step 2(kill 源化身、标 superseded)之后,重蹈本方法
    // pre-flight 本该防住的"旧的没了、新的没建成"死结。放在最前面、比下面 targetImpl 是否
    // 有 adapter 注册的检查还早,因为它不需要先查 adapter 就能判定。
    if (implAlreadyUsed(worker, targetImpl)) {
      throw new ImplAlreadyUsedError(worker.worker_id, targetImpl)
    }

    // 0b. Pre-flight(裁决 B 修复):目标 adapter 必须存在;若目标是 'builtin',调用方必须
    // 通过 HarnessDeps.builtinSpawnDefaults 提供 LLM 注入,否则 step 3 的 newAdapter.spawn
    // 必然因 spec.builtin 缺失而抛错(BuiltinWorkerAdapter.spawn 本就 fail-loud)。修复前这
    // 个抛错发生在 step 3——此时旧化身已经在 step 2 被停止并标 superseded,worker 卡进
    // "旧的没了、新的没建成"的死结,且下次投递会重复整套 handoff（重复生成 package）。
    // 把这两项检查提到最前面、在生成 package 和停止旧化身之前做,失败时旧化身不动,
    // 保持可重试。
    // P6-B：目标 impl 重验 ready（配置可能在 source 运行期间已失效）。
    await this.deps.assertWorkerImplReady?.(targetImpl)
    const expiredAfterReady = this.expiredInboxDelivery(deadlineItem, source.seq)
    if (expiredAfterReady) return { restoredDurableReceipt: false, delivery: expiredAfterReady }
    // P6-B §6.5：handoff 同样过 connection admission——早于 package 生成与 source stop；
    // admin_provider 形态下目标 CLI 不得静默回落宿主原生凭证。
    const admission = await this.deps.admitWorkerConnection?.(targetImpl, worker.worker_id)
    const expiredAfterAdmission = this.expiredInboxDelivery(deadlineItem, source.seq)
    if (expiredAfterAdmission) {
      if (admission) void admission.dispose().catch(() => {})
      return { restoredDurableReceipt: false, delivery: expiredAfterAdmission }
    }
    const newAdapter = this.deps.adapters.get(targetImpl)
    if (!newAdapter) {
      if (admission) await admission.dispose()
      throw new Error(`WorkerHarness.handoffIncarnation: no adapter registered for impl '${targetImpl}' (handoff target)`)
    }
    let handoffContext
    let principalPermissions
    let builtinInjection: SpawnSpec['builtin']
    let workspace: Workspace
    let caps
    let targetInstructions: Awaited<ReturnType<typeof captureWorkspaceInstructions>>
    let targetGit: WorkspaceGitObservation
    let targetGitContext: WorkerWorkspaceGitContext
    let targetExecutionEnv: { execution_env?: Record<string, string> } = {}
    let handoff: HandoffPackage
    try {
      handoffContext = await this.contextStore.read(worker.worker_id)
      principalPermissions = await this.currentWorkerPermissions(worker.worker_id, targetImpl) ?? undefined
      if (targetImpl === 'builtin' && !this.deps.builtinSpawnDefaults) {
        throw new Error(
          `WorkerHarness.handoffIncarnation: handoff target impl is 'builtin' but no builtinSpawnDefaults ` +
            `configured on HarnessDeps; refusing before touching the source incarnation (worker ${worker.worker_id}#${source.seq})`
        )
      }

      workspace = await this.deps.workspaces.resolveExisting(worker.worker_id, source.workspace, worker.workspace_id)
      caps = this.deps.capabilityBundle
        ? await this.deps.capabilityBundle({
            worker_id: worker.worker_id,
            impl: targetImpl,
            principal_permissions: principalPermissions,
          })
        : EMPTY_CAPABILITY_BUNDLE
      const expiredAfterCapabilities = this.expiredInboxDelivery(deadlineItem, source.seq)
      if (expiredAfterCapabilities) {
        if (admission) void admission.dispose().catch(() => {})
        return { restoredDurableReceipt: false, delivery: expiredAfterCapabilities }
      }
      // tracked credential target 等确定性检查必须在 package / source stop 之前完成；preflightProvision
      // 不得写 workspace。正式 provision 仍在 source teardown 之后执行并重检，避免 TOCTOU 静默越界。
      await this.assertWorkerExecutionPolicy(worker.worker_id, targetImpl)
      await newAdapter.preflightProvision?.(workspace, caps, admission?.env, admission?.connectionMode)
      const expiredAfterPreflight = this.expiredInboxDelivery(deadlineItem, source.seq)
      if (expiredAfterPreflight) {
        if (admission) void admission.dispose().catch(() => {})
        return { restoredDurableReceipt: false, delivery: expiredAfterPreflight }
      }

      // The target identity, workspace rules snapshot and the private handoff package all exist
      // before we stop the source. Any failure here leaves the source untouched and retryable.
      const capturedAt = this.deps.now()
      targetGit = (await this.checkWorkspaceGit(worker.worker_id, workspace.root, principalPermissions, undefined, (file, write) => this.assertWorkerFileAccess(worker.worker_id, file, write))).current
      targetGitContext = {
        worker_id: worker.worker_id, incarnation_id: targetIncarnationId, workspace_root: workspace.root, baseline: targetGit,
      }
      targetInstructions = await this.captureInstructions({
        workersDir: this.deps.workersDir,
        workerId: worker.worker_id,
        incarnationId: targetIncarnationId,
        workspaceRoot: workspace.root,
        capturedAt,
        authorize: (file, write) => this.assertWorkerFileAccess(worker.worker_id, file, write),
      }, principalPermissions)
      targetExecutionEnv = await this.executionEnv(targetImpl, handoffContext ?? {}, {
        kind: 'worker', worker_id: worker.worker_id, incarnation_id: targetIncarnationId,
      })
      const expiredAfterInstructions = this.expiredInboxDelivery(deadlineItem, source.seq)
      if (expiredAfterInstructions) {
        if (admission) void admission.dispose().catch(() => {})
        return { restoredDurableReceipt: false, delivery: expiredAfterInstructions }
      }
      if (targetImpl === 'builtin') {
        builtinInjection = await this.deps.builtinSpawnDefaults?.({
          worker_id: worker.worker_id,
          workspace,
          origin: worker.origin,
          goal: worker.task.goal,
          principal_permissions: principalPermissions,
          workspace_instructions: targetInstructions,
          workspace_git: targetGitContext,
        })
        if (!builtinInjection) {
          throw new Error(
            `WorkerHarness.handoffIncarnation: builtinSpawnDefaults returned no runtime config ` +
              `(worker ${worker.worker_id}#${source.seq})`,
          )
        }
      }
      const discardPreparedHandoff = (): void => {
        if (admission) void admission.dispose().catch(() => {})
      }
      const expiredAfterInjection = this.expiredInboxDelivery(deadlineItem, source.seq)
      if (expiredAfterInjection) {
        discardPreparedHandoff()
        return { restoredDurableReceipt: false, delivery: expiredAfterInjection }
      }
      await this.assertWorkerExecutionPolicy(worker.worker_id, targetImpl)
      handoff = await this.captureHandoffPackage(worker, source, sourceAdapter, sourceHandle, capturedAt)
      const expiredAfterHandoff = this.expiredInboxDelivery(deadlineItem, source.seq)
      if (expiredAfterHandoff) {
        discardPreparedHandoff()
        return { restoredDurableReceipt: false, delivery: expiredAfterHandoff }
      }
    } catch (error) {
      // admission 之后、package/kill 之前的前置失败：dispose admission，source 不动。
      if (admission) await admission.dispose()
      throw error
    }

    // 1. Persist the package before source teardown. Terminal capture is deliberately absent:
    // it is a caller-driven diagnostic viewport, not a handoff or result data source.
    try {
      const expiredBeforeHandoffEvent = this.expiredInboxDelivery(deadlineItem, source.seq)
      if (expiredBeforeHandoffEvent) {
        if (admission) void admission.dispose().catch(() => {})
        return { restoredDurableReceipt: false, delivery: expiredBeforeHandoffEvent }
      }
      // handoff 进度节点：只落审计。完成点（新化身就位的 lifecycle_changed）才唤醒 manager。
      await this.appendAuditEvent(worker.worker_id, source.seq, 'lifecycle_changed', {
        change: 'handoff_started',
        target_impl: targetImpl,
        handoff_id: handoff.package_id,
      })

      // 2. A live source crosses the same durable stop-and-verify boundary as the Manager tool.
      // An unknown or failed stop never starts a target, avoiding two simultaneous mainlines.
      if (source.state !== 'exited') {
        const expiredBeforeSourceStop = this.expiredInboxDelivery(deadlineItem, source.seq)
        if (expiredBeforeSourceStop) {
          if (admission) void admission.dispose().catch(() => {})
          return { restoredDurableReceipt: false, delivery: expiredBeforeSourceStop }
        }
        await this.assertWorkerExecutionPolicy(worker.worker_id, targetImpl)
        currentWorkerLaunch()?.bindConnection(admission?.assertCurrent)
        const stop = await this.stopSourceForHandoffLocked(managerKey, worker, source)
        if (stop.status !== 'succeeded') {
          throw new Error(`WorkerHarness.handoffIncarnation: source stop did not verify (${stop.status})`)
        }
      }
    } catch (error) {
      // Source teardown failure leaves the private package as evidence, but does not create a target.
      if (admission) await admission.dispose()
      throw error
    }

    // 3. Same workspace, new implementation. Its opening input embeds a bounded projection of
    // the package, so workers never need to read a workspace handoff file.
    // newAdapter / builtinInjection / workspace / caps 已在上面的 pre-flight 里取好。
    const prompt = renderHandoffPrompt(handoff, input)
    const expiredBeforeProvision = this.expiredInboxDelivery(deadlineItem, source.seq)
    if (expiredBeforeProvision) {
      if (admission) void admission.dispose().catch(() => {})
      return { restoredDurableReceipt: false, delivery: expiredBeforeProvision }
    }
    let newHandle
    try {
      if (deadlineItem?.authorize) await deadlineItem.authorize()
      await this.assertWorkerExecutionPolicy(worker.worker_id, targetImpl)
      this.assertSynchronousInputDeadline(deadlineItem?.deadline_at ? Date.parse(deadlineItem.deadline_at) : undefined, deadlineItem?.delivery_id)
      await newAdapter.provision(workspace, caps, admission?.connectionMode)
      await this.recordCliProvision(worker.worker_id, targetIncarnationId, targetImpl, caps, principalPermissions)
      const expiredBeforeSpawn = this.expiredInboxDelivery(deadlineItem, source.seq)
      if (expiredBeforeSpawn) {
        if (admission) void admission.dispose().catch(() => {})
        return { restoredDurableReceipt: false, delivery: expiredBeforeSpawn }
      }
      if (deadlineItem?.authorize) await deadlineItem.authorize()
      await this.assertWorkerExecutionPolicy(worker.worker_id, targetImpl)
      this.assertSynchronousInputDeadline(deadlineItem?.deadline_at ? Date.parse(deadlineItem.deadline_at) : undefined, deadlineItem?.delivery_id)
      currentWorkerLaunch()?.bindConnection(admission?.assertCurrent)
      deadlineItem?.onDispatch?.('entered')
      newHandle = await newAdapter.spawn({
        worker_id: worker.worker_id,
        incarnation_id: targetIncarnationId,
        prompt: appendWorkspaceGitObservation(prompt, targetGit),
        workspace_git: targetGitContext,
        workspace,
        ...(targetImpl === 'builtin' ? { workspace_instructions: targetInstructions } : {}),
        goal: worker.task.goal,
        origin: worker.origin,
        principal_permissions: principalPermissions,
        builtin: builtinInjection,
        ...launchConnection(admission),
        ...targetExecutionEnv,
      })
    } catch (error) {
      // provision/spawn 失败：dispose admission；只认 impl 失效证据才置 degraded。
      if (error instanceof WorkerImplUnavailableError) {
        await this.deps.reportWorkerOutcome?.(targetImpl, error.message)
      }
      if (admission) await admission.dispose()
      throw error
    }
    if (newHandle.incarnation_id !== undefined && newHandle.incarnation_id !== targetIncarnationId) {
      throw new Error(`WorkerHarness.handoffIncarnation: adapter returned mismatched incarnation_id for ${worker.worker_id}`)
    }
    newHandle = { ...newHandle, incarnation_id: targetIncarnationId }
    if ((newHandle.initial_input?.disposition ?? 'accepted') === 'accepted') deadlineItem?.onDispatch?.('accepted')
    await this.deps.reportWorkerOutcome?.(targetImpl, null)
    // 新化身持有 admission 资源至终态。
    if (admission) this.connectionDisposers.set(`${worker.worker_id}:${newHandle.seq}`, admission.dispose)

    // 4. 化身链 +1,task 重新回到 running(见 reopenTaskForContinuation 注释)。
    const initialInput = newHandle.initial_input
    const initialState = cliContractState(initialInput?.control_state ?? 'running')
    this.deps.personalTasks?.observe(worker.worker_id, initialState === 'running')
    if (admission && initialState === 'exited') {
      this.connectionDisposers.delete(`${worker.worker_id}:${newHandle.seq}`)
      await admission.dispose()
    }
    const now = this.deps.now()
    const handedOff = await this.deps.ledger.upsertWorker(managerKey, worker.worker_id, (prev) => {
      if (!prev) return undefined
      const newIncarnation: Incarnation = {
        incarnation_id: targetIncarnationId,
        seq: newHandle.seq,
        impl: targetImpl,
        state: initialState,
        workspace: source.workspace,
        workspace_instructions: targetInstructions.snapshot,
        workspace_git: targetGit,
        session_ref: newHandle.session_ref,
        started_at: now,
        ...(initialState === 'exited'
          ? { ended_at: now, ended_reason: initialInput?.report?.endReason ?? 'crashed' }
          : {}),
      }
      let nextTask = reopenTaskForContinuation(prev.task, now)
      nextTask = settleCliTask(nextTask, initialState, initialInput?.report, now)
      return {
        ...prev,
        task: nextTask,
        incarnations: [...prev.incarnations, newIncarnation],
        updated_at: now,
      }
    })

    await this.noteWorkspaceUse(worker.workspace_id, now)
    this.bumpInputOwnershipRevision(worker.worker_id)
    const inbox = this.getInbox(worker.worker_id)
    inbox.release()
    if (!inputOwnedByInbox && initialState !== 'exited' && initialInput?.disposition === 'not_pasted') {
      inbox.enqueueFront({ text: prompt, raw: false, enqueued_at: now })
      inbox.hold('waiting_action')
    } else if (!inputOwnedByInbox && initialState !== 'exited' && initialInput?.disposition === 'pending_in_ui') {
      inbox.hold('input_pending')
    }
    const replayedConsumed = inbox.requeueConsumed()
    const restoredDurableReceipt = replayedConsumed > 0
    // 与 reviveIncarnation 收尾时发 lifecycle_changed(resumed) 事件对称——交接产出的新化身同样是
    // 一次"开工",缺了这个事件会让事件流看不到 handoff 之后新主线是何时、以何种 impl 建起来的。
    // 这是 handoff 全流程对 manager 的唯一唤醒（进度节点只落审计）。
    await this.appendEvent(
      worker.worker_id,
      newHandle.seq,
      'lifecycle_changed',
      { change: 'spawned', impl: targetImpl, from_seq: source.seq, handoff_id: handoff.package_id },
      handedOff?.task.status
    )
    const uiSnapshot = await this.prepareUiSnapshot(newHandle, managerKey, initialInput?.report, now)
    const turnOutcome = await this.createInitialInputTurn(managerKey, newHandle, initialInput, now,
      initialTurnWake(initialState, initialInput?.report, handedOff?.task.status))
    if (initialInput && (initialInput.disposition !== 'accepted' || initialState !== 'running')
      && !turnOutcome?.notificationPersisted) {
      await this.appendEvent(worker.worker_id, newHandle.seq, cliReportEventKind(initialInput.report), {
        ...cliReportDetail(initialState, initialInput.report),
        ...uiSnapshotDetail(uiSnapshot),
        ...(turnOutcome ? { turn_id: turnOutcome.turn.turn_id, turn_pending: true } : {}),
      }, handedOff?.task.status)
    }
    return {
      restoredDurableReceipt,
      delivery: inputOwnedByInbox
        ? continuationDelivery(
            initialInput,
            initialState,
            newHandle,
            replayedConsumed,
            { text: prompt, raw: inboxRaw },
          )
        : 'delivered',
    }
  }

  /**
   * P4 Task 4 additive:`opts.seq` 缺省时逐字沿用既有行为(读主线化身,同 sendToWorker——
   * 不被 fork 出的侧问分支顶替)。给了 `opts.seq` 则改读该 seq 对应的化身——供 query_worker
   * 的侧问答案就绪后按事件里给出的 seq 读取(P3 终审已预留:"queryWorker 的 fork 答案无法
   * 经 harness 读 → P4 接线时加按 seq 读输出的入口")。查找按 findIncarnationBySeq 的
   * "取最后一条匹配"原则,与 findIncarnation/patchIncarnationBySeq 的 (impl,seq) 判定同一
   * 纪律(见该函数注释)。seq 不存在时抛明确错误,不静默返回空 chunk。
   */
  async getWorkerTerminal(workerId: string, opts?: { seq?: number; authorize?: () => Promise<LedgerWorker> }): Promise<WorkerTerminalView> {
    const found = await this.deps.ledger.findWorker(workerId)
    if (!found) throw new WorkerNotFoundError(workerId)
    if (found.worker.incarnations.length === 0) throw new WorkerHasNoIncarnationError(workerId)
    const incarnation = opts?.seq === undefined
      ? requireMainlineIncarnation(found.worker)
      : findIncarnationBySeq(found.worker, opts.seq)
    if (!incarnation) {
      throw new Error(`WorkerHarness.getWorkerTerminal: no incarnation with seq=${opts?.seq} found for worker ${workerId}`)
    }
    if (isLegacyIncarnation(incarnation)) {
      return { kind: 'unavailable', unavailable_reason: 'legacy_without_terminal_snapshot' }
    }
    const incarnationId = incarnation.incarnation_id
    const session = incarnationId && this.personalSessions.get(incarnationId)
    const authorize = opts?.authorize
    if (session && authorize) {
      // Only the original Manager tool carries its live authorization. The history RPC keeps its existing reader.
      const verify = async () => {
        const current = await authorize()
        const selected = opts?.seq === undefined ? mainlineIncarnation(current) : findIncarnationBySeq(current, opts.seq)
        if (!this.matchesPersonalSession(session, current, selected)) {
          throw new RuntimeRpcError('NOT_READY', '无法核实原外部 Worker 的当前会话。')
        }
      }
      await verify()
      const result = await session.transport.call({ operation: 'observe', session_id: session.sessionId }, Date.now() + 5_000)
      await verify()
      if (!('terminal' in result)) throw new RuntimeRpcError('NOT_READY', '无法读取原外部 Worker 的当前状态。')
      return result.terminal
    }
    const adapter = this.deps.adapters.get(incarnation.impl)
    if (!adapter) {
      throw new Error(`WorkerHarness.getWorkerTerminal: no adapter registered for impl '${incarnation.impl}'`)
    }
    const handle: IncarnationHandle = {
      worker_id: workerId,
      incarnation_id: incarnation.incarnation_id,
      seq: incarnation.seq,
      impl: incarnation.impl,
      session_ref: incarnation.session_ref,
      ...(incarnation.query_id ? { query_id: incarnation.query_id } : {}),
    }
    return adapter.readTerminal(handle)
  }

  private async noteWorkspaceUse(workspaceId: string | undefined, at: string): Promise<void> {
    if (!workspaceId) return
    try { await this.deps.workspaces.markUsed(workspaceId, at) }
    catch { console.warn('[WorkerHarness] workspace last-use persistence failed; running execution is preserved') }
  }

  async getWorkspaceExecutionInventory(): Promise<import('crabot-shared').WorkspaceExecutionInventory> {
    if (this.deps.isExecutionReady?.() !== true) return { ready: false, items: {} }
    const workers = (await this.deps.ledger.listAllWorkers()).map(entry => entry.worker)
    // Until historical roots are indexed, an absent binding cannot be reported as zero occupants.
    if (workers.some(worker => worker.workspace_id === undefined)) return { ready: false, items: {} }
    const items = await projectWorkspaceExecution(workers, id => this.getWorkerExecutionObservation(id))
    return this.deps.isExecutionReady?.() === true ? { ready: true, items } : { ready: false, items: {} }
  }

  /** Read-only: no reconciliation, health probe, delivery or lifecycle mutation. */
  async readManagerReviewFacts(managerKey: ManagerKey): Promise<IdleReviewFacts> {
    const workers = (await this.sharedManagerWorkers(managerKey)).sort((a, b) => a.worker_id.localeCompare(b.worker_id))
    let canSkip = this.deps.isExecutionReady?.() !== false
    if (workers.length && !this.deps.readReviewBackgrounds) return { fingerprint: '', canSkip: false }
    const backgrounds = await this.deps.readReviewBackgrounds?.(workers.map(worker => worker.worker_id)) ?? {}
    const facts: unknown[] = []
    for (const worker of workers) {
      const background = backgrounds[worker.worker_id]
      if (!background) canSkip = false
      const [pending, controls, controlNotifications, queries] = await Promise.all([
        this.nativeActivityStore.pending(worker.worker_id), this.getWorkerControlOperations(worker.worker_id),
        this.controlOperationStore.pendingNotifications(worker.worker_id), this.queryReceiptStore.list(worker.worker_id),
      ])
      const recoveryPending = worker.recovery_notices?.some(notice => notice.status === 'pending') === true
      const unsettled = pending.length > 0 || controls.length > 0 || controlNotifications.length > 0
        || queries.some(query => query.manager_notification.status === 'pending') || recoveryPending
        || this.hasPendingBgNotification(worker.worker_id)
      if (unsettled) canSkip = false
      const ledger = {
        id: worker.worker_id, task: worker.task,
        incarnations: worker.incarnations.map(item => ({ id: item.incarnation_id, seq: item.seq, impl: item.impl,
          state: item.state, session_ref: item.session_ref, forked_from: item.forked_from,
          started_at: item.started_at, ended_at: item.ended_at, ended_reason: item.ended_reason })),
        recovery: worker.recovery_notices?.map(notice => ({ id: notice.notice_id, status: notice.status })),
        background: background?.fingerprint,
      }
      // Fully closed historical carriers have no native read/probe/recovery responsibility.
      if (worker.task.status === 'closed' && worker.incarnations.every(item => item.state === 'exited')
        && background && !background.active && !unsettled) {
        facts.push(ledger)
        continue
      }
      canSkip &&= background?.canSkip === true
      const observation = await this.getWorkerExecutionObservation(worker.worker_id)
      if (observation.state === 'unknown' || observation.unavailable_reasons.length
        || observation.notification_pending !== false) canSkip = false
      const { observed_at: _time, ...execution } = observation
      const activities = []
      for (const incarnation of worker.incarnations) {
        if (isLegacyIncarnation(incarnation)) continue
        const records = await this.nativeActivityStore.activities(worker.worker_id, incarnation.incarnation_id!)
        activities.push(records.filter(item => item.kind === 'message' || item.kind === 'tool_call'
          || item.kind === 'tool_result' || item.kind === 'error')
          .map(item => ({ incarnation_id: item.incarnation_id, ts: item.ts, source_offset: item.source_offset,
            kind: item.kind, role: item.role, summary: item.summary })))
      }
      facts.push({ ...ledger, execution, activities })
    }
    return { fingerprint: reviewFingerprint(facts), canSkip }
  }

  /** Read-only: no reconciliation, health probe, delivery or lifecycle mutation. */
  async getWorkerExecutionObservation(workerId: string): Promise<WorkerExecutionObservation> {
    const observation: WorkerExecutionObservation = {
      observed_at: this.deps.now(), state: 'unknown', reasons: [], active_subagents: [],
      active_background: [], notification_pending: null, unavailable_reasons: [],
    }
    let worker: LedgerWorker
    try {
      const found = await this.deps.ledger.findWorker(workerId)
      if (!found) throw new WorkerNotFoundError(workerId)
      worker = found.worker
    } catch {
      observation.unavailable_reasons.push('worker_state_unavailable')
      return observation
    }
    try {
      if (this.deps.isExecutionReady?.() === false) observation.unavailable_reasons.push('startup_reconciliation_pending')
    } catch { observation.unavailable_reasons.push('execution_readiness_unavailable') }
    const reasons = new Set<WorkerExecutionObservation['reasons'][number]>()
    if (worker.task.status === 'queued') reasons.add('queued')
    const children = new Map<string, WorkerSubagentSummary>()
    const reportedChildren = new Map<string, WorkerSubagentSummary>()
    let builtinChildrenRead = false
    for (const incarnation of worker.incarnations) {
      if (isLegacyIncarnation(incarnation)) {
        observation.unavailable_reasons.push('legacy_execution_unavailable')
        continue
      }
      const observed = this.executionStates.get(`${workerId}#${incarnation.impl}#${incarnation.seq}`)
      const state = observed?.sessionRef === incarnation.session_ref
        && (incarnation.state !== 'exited' || observed.state === 'unknown') ? observed.state : incarnation.state
      if (state === 'running') reasons.add(incarnation.forked_from === undefined ? 'mainline_running' : 'fork_running')
      if (state === 'unknown') observation.unavailable_reasons.push('incarnation_state_unknown')
      const adapter = this.deps.adapters.get(incarnation.impl)
      if (!adapter) { observation.unavailable_reasons.push('adapter_unavailable'); continue }
      try {
        // CLI child readers may recover runtimes or spawn app-server processes.
        // Keep the shared snapshot local; explicit child tools own those reads.
        if (incarnation.impl !== 'builtin') {
          if (adapter.capabilities().subagent) observation.unavailable_reasons.push('subagents_require_explicit_read')
          continue
        }
        if (!adapter.listSubagents) {
          if (adapter.capabilities().subagent) observation.unavailable_reasons.push('subagents_unavailable')
          continue
        }
        // Builtin registry children are Worker-scoped, including children of forks.
        if (builtinChildrenRead) continue
        builtinChildrenRead = true
        for (const child of await adapter.listSubagents(handleForIncarnation(workerId, incarnation))) {
          if (child.worker_id !== workerId) { observation.unavailable_reasons.push('child_owner_mismatch'); continue }
          reportedChildren.set(child.subagent_id, child)
          if (child.status === 'running' || child.status === 'unknown') {
            const redact = this.deps.redactFailureReason ?? ((text: string) => text)
            const safe = { ...child, name: redact(child.name),
              ...(child.task === undefined ? {} : { task: redact(child.task) }),
              ...(child.unavailable_reason === undefined ? {} : { unavailable_reason: redact(child.unavailable_reason) }) }
            if (children.get(child.subagent_id)?.status !== 'running') children.set(child.subagent_id, safe)
            if (child.status === 'running') reasons.add('subagent_running')
            else observation.unavailable_reasons.push('subagent_state_unknown')
          }
        }
      } catch { observation.unavailable_reasons.push('subagents_unavailable') }
    }
    observation.active_subagents = [...children.values()]
    try {
      if (!this.deps.listWorkerBackground) throw new Error('unavailable')
      for (const entity of await this.deps.listWorkerBackground(workerId)) {
        const child = reportedChildren.get(entity.entity_id)
        const childStatus = entity.status === 'stalled' ? 'interrupted' : entity.status === 'killed' ? 'stopped' : entity.status
        if (child && child.status !== 'unknown' && child.status !== childStatus) {
          observation.unavailable_reasons.push('background_child_unavailable')
        }
        // Restart-interrupted children are terminal; keep uncertain Shells and conflicting reads conservative.
        if (child?.status === 'interrupted' && entity.status === 'stalled'
          && entity.ended_at && Number.isFinite(Date.parse(entity.ended_at))
          && (!child.ended_at || Date.parse(child.ended_at) === Date.parse(entity.ended_at))) continue
        if (entity.status !== 'running' && entity.status !== 'stalled') continue
        // agent_ is the registry identity format; failed child reads must not turn it into a Shell.
        if (reportedChildren.has(entity.entity_id) || entity.entity_id.startsWith('agent_')) {
          if (!children.has(entity.entity_id)) observation.unavailable_reasons.push('background_child_unavailable')
          reasons.add('subagent_running')
        } else {
          observation.active_background.push({ entity_id: entity.entity_id, status: entity.status })
          reasons.add('background_running')
        }
      }
    } catch { observation.unavailable_reasons.push('background_unavailable') }
    try {
      if (!this.deps.hasPendingWorkerNotification) throw new Error('unavailable')
      observation.notification_pending = await this.deps.hasPendingWorkerNotification(workerId)
    } catch { observation.unavailable_reasons.push('notification_state_unavailable') }
    if (this.hasPendingBgNotification(workerId)) observation.notification_pending = true
    if (observation.notification_pending) reasons.add('notification_pending')
    observation.reasons = [...reasons]
    observation.unavailable_reasons = [...new Set(observation.unavailable_reasons)]
    observation.state = executionState(reasons.size > 0, observation.unavailable_reasons.length > 0)
    return observation
  }

  /** Read the direct children reported by the selected Worker incarnation(s). */
  async listWorkerSubagents(workerId: string, incarnationId?: IncarnationId): Promise<WorkerSubagentSummary[]> {
    const found = await this.deps.ledger.findWorker(workerId)
    if (!found) throw new WorkerNotFoundError(workerId)
    const incarnations = incarnationId === undefined
      ? found.worker.incarnations
      : [found.worker.incarnations.find((candidate) => candidate.incarnation_id === incarnationId)].filter(Boolean)
    if (incarnationId !== undefined && incarnations.length === 0) {
      throw new Error(`WorkerHarness.listWorkerSubagents: no incarnation with incarnation_id=${incarnationId} found for worker ${workerId}`)
    }
    const summaries = new Map<string, WorkerSubagentSummary>()
    for (const incarnation of incarnations) {
      if (!incarnation || isLegacyIncarnation(incarnation)) continue
      const adapter = this.deps.adapters.get(incarnation.impl)
      if (!adapter?.listSubagents) continue
      const children = await adapter.listSubagents(handleForIncarnation(workerId, incarnation))
      for (const child of children) summaries.set(child.subagent_id, child)
    }
    return [...summaries.values()].sort((left, right) => (right.started_at ?? '').localeCompare(left.started_at ?? ''))
  }

  async getWorkerSubagent(workerId: string, subagentId: string): Promise<WorkerSubagentSummary | undefined> {
    const found = await this.deps.ledger.findWorker(workerId)
    if (!found) throw new WorkerNotFoundError(workerId)
    for (const incarnation of found.worker.incarnations) {
      if (isLegacyIncarnation(incarnation)) continue
      const adapter = this.deps.adapters.get(incarnation.impl)
      if (!adapter?.getSubagent) continue
      const summary = await adapter.getSubagent(handleForIncarnation(workerId, incarnation), subagentId)
      if (summary) return summary
    }
    return undefined
  }

  async getWorkerSubagentTrace(
    workerId: string,
    subagentId: string,
    cursor?: TraceCursor,
  ): Promise<{ events: NormalizedTraceEvent[]; nextCursor: TraceCursor; unavailableReason?: string }> {
    const found = await this.deps.ledger.findWorker(workerId)
    if (!found) throw new WorkerNotFoundError(workerId)
    for (const incarnation of found.worker.incarnations) {
      if (isLegacyIncarnation(incarnation)) continue
      const adapter = this.deps.adapters.get(incarnation.impl)
      if (!adapter?.getSubagent || !adapter.readSubagentTrace) continue
      const handle = handleForIncarnation(workerId, incarnation)
      if (await adapter.getSubagent(handle, subagentId)) {
        return adapter.readSubagentTrace(handle, subagentId, cursor)
      }
    }
    throw new Error(`worker subagent not found: ${subagentId}`)
  }

  async hasWorker(workerId: string): Promise<boolean> {
    return (await this.deps.ledger.findWorker(workerId)) !== undefined
  }

  async refreshPermissions(): Promise<void> {
    this.permissionRefreshPending = true
    return this.applyPermissionUpdates()
  }

  private applyPermissionUpdates(): Promise<void> {
    if (this.permissionRefreshInFlight) return this.permissionRefreshInFlight
    const run = this.applyPermissionUpdatesOnce().finally(() => { this.permissionRefreshInFlight = undefined })
    this.permissionRefreshInFlight = run
    return run
  }

  private async applyPermissionUpdatesOnce(): Promise<void> {
    if (!this.permissionRefreshPending || this.deps.isClosing?.()) return
    this.permissionRefreshPending = false
    for (const { worker } of await this.deps.ledger.listAllWorkers()) {
      if (worker.task.status === 'closed' || worker.task.status === 'halted' && worker.task.halt?.halt_reason === 'worker_finalized') continue
      let authorizationKnown = false
      try {
        const context = await this.contextStore.read(worker.worker_id)
        if (!context) throw new Error('CAPABILITY_UNKNOWN: Worker context unavailable')
        const mainline = requireMainlineIncarnation(worker)
        if (!isExecutableIncarnation(mainline)) continue
        // builtin worker 每轮 engine turn 都经 prepareTools 实时重解析权限（query-loop），
        // 权限通知对 builtin 在机制上无必要；其收敛依赖 observation 回写，权限解析失败时
        // 无限重发（2026-11-17~18 事故：channel 故障 → 权限解析 null → 每 5 分钟向全部
        // 非终态 worker 重发通知）。仅非 builtin（CLI/tmux）保留 stop 重建路径。
        if (mainline.impl === 'builtin') continue
        if (!this.permissionStops.has(worker.worker_id)) {
          const pending = (await this.controlOperationStore.list(worker.worker_id)).reverse().find(operation => operation.reason === 'permission_update'
            && operation.incarnation_id === mainline.incarnation_id && operation.kind === 'stop')
          if (pending) this.permissionStops.set(worker.worker_id, pending)
        }
        const guard = this.deps.requestGuard?.()
        const bound = await guard?.load(worker.worker_id)
        const sources = bound ? await guard!.currentSources(worker.worker_id) : undefined
        const permissions = sources
          ? (sources.find(source => executionAdmission(mainline.impl, source.resolved).status === 'allowed') ?? sources[0])?.resolved ?? null
          : await this.currentWorkerPermissions(worker.worker_id)
        authorizationKnown = true
        // builtin 已在上方 continue；此处恒为非 builtin worker。
        const revision = sha256CanonicalJson(permissions)
        let previous = this.sessionPermissionRevisions.get(worker.worker_id)
        if (previous !== null && mainline.incarnation_id) {
          const observation = await readObservation(observationFile(this.deps.workersDir, worker.worker_id, mainline.incarnation_id),
            executionObservation({ role: 'worker', impl: mainline.impl, source: 'cli_provision', worker_id: worker.worker_id, incarnation_id: mainline.incarnation_id }))
          previous = observation.authorization_revision ?? previous
        }
        if (previous === revision && !this.permissionStops.has(worker.worker_id)) continue
        if (!await this.stopForPermissionUpdate(worker.worker_id)) { this.permissionRefreshPending = true; continue }
        if (executionAdmission(mainline.impl, permissions).status !== 'allowed') {
          this.sessionPermissionRevisions.delete(worker.worker_id)
          this.permissionStops.delete(worker.worker_id)
          continue
        }
        const current = await this.deps.ledger.findWorker(worker.worker_id)
        if (!current || current.worker.task.status === 'closed' || current.worker.task.status === 'halted' && current.worker.task.halt?.halt_reason === 'worker_finalized') continue
        await this.sendToWorker(worker.worker_id,
          '<permission-notification>原授权主体的权限配置已更新。核对当前工具，继续本任务尚未完成的事项；不要重做已完成或结果未知的操作。</permission-notification>',
          { dedupeKey: `permissions:${revision}` })
        this.sessionPermissionRevisions.delete(worker.worker_id)
        this.permissionStops.delete(worker.worker_id)
      } catch (error) {
        if (!authorizationKnown) {
          const mainline = worker.incarnations.filter(incarnation => incarnation.forked_from === undefined).at(-1)
          if (mainline && isExecutableIncarnation(mainline) && mainline.impl !== 'builtin') {
            await this.stopForPermissionUpdate(worker.worker_id).catch(stopError => console.warn('[WorkerHarness] permission stop pending:', stopError))
          }
        }
        this.permissionRefreshPending = true
        console.warn('[WorkerHarness] permission update remains pending:', worker.worker_id, error instanceof Error ? error.message : String(error))
      }
    }
  }

  private async stopForPermissionUpdate(workerId: string): Promise<boolean> {
    let stop = this.permissionStops.get(workerId)
    if (!stop) {
      stop = await this.withLock(workerId, async () => {
        const found = await this.deps.ledger.findWorker(workerId)
        if (!found || found.worker.task.status === 'closed') throw new Error('Worker closed during permission update')
        const source = requireMainlineIncarnation(found.worker)
        if (!isExecutableIncarnation(source) || source.impl === 'builtin') throw new Error('Native carrier changed during permission update')
        if (source.state === 'exited') return undefined
        return this.executeControlOperationLocked(found.managerKey, found.worker, source, 'stop', {
          handoffSupersede: true, actor: 'system', reason: 'permission_update',
        })
      })
      if (!stop) return true
      this.permissionStops.set(workerId, stop)
    }
    return (await this.verifyControlOperation(stop)).status === 'succeeded'
  }

  async currentWorkerPermissions(workerId: string, impl: WorkerImplId = 'builtin'): Promise<ResolvedPermissions | null> {
    try {
      const found = await this.deps.ledger.findWorker(workerId), context = await this.contextStore.read(workerId)
      if (!found || !context || found.worker.task.status === 'closed') throw new Error('CAPABILITY_UNKNOWN: Worker authorization unavailable')
      const guard = this.deps.requestGuard?.()
      if (found.worker.origin.request || context.request) {
        if (!guard) throw new Error('CAPABILITY_UNKNOWN: Worker request guard unavailable')
        return await guard.runResource(workerId, async source => {
          const admission = executionAdmission(impl, source.resolved)
          return admission.status === 'allowed' ? allowed : denied('EXECUTION_POLICY_UNSUPPORTED', admission.reasons.join('; '))
        }, async frame => structuredClone(frame.current.resolved))
      }
      if (!this.deps.resolvePermissions) return context.principal_permissions ?? null
      if (context.manager_key !== found.managerKey || context.creator_friend_id !== found.worker.origin.creator_friend_id) throw new Error('CAPABILITY_UNKNOWN: Worker subject mismatch')
      const current = await this.deps.resolvePermissions(found.worker, context)
      if (!current) this.sessionPermissionRevisions.set(workerId, null)
      return current
    } catch (error) {
      if (impl === 'builtin' || error instanceof Error && error.message.startsWith('CAPABILITY_UNKNOWN')) {
        this.sessionPermissionRevisions.set(workerId, null)
        this.permissionRefreshPending = true
      }
      throw error
    }
  }

  /** Read-only task authorization; the Core still owns the human decision and actual Work session. */
  async verifyManagedCodexWorker(input: VerifyManagedCodexWorkerParams): Promise<VerifyManagedCodexWorkerResult> {
    const request = parseVerifyManagedCodexWorkerParams(input)
    return this.withLock(request.worker_id, () => this.verifyManagedCodexTask(request))
  }

  /** Internal read-only check, also used by operations already holding this Worker's lock. */
  async verifyManagedCodexTask(input: VerifyManagedCodexWorkerParams): Promise<VerifyManagedCodexWorkerResult> {
    const request = parseVerifyManagedCodexWorkerParams(input)
    const forbidden = () => new RuntimeRpcError('FORBIDDEN', '原 Codex 任务或当前授权已失效。')
    const unavailable = () => new RuntimeRpcError('CAPABILITY_UNKNOWN', '无法核验原任务当前授权。')
    try {
      const target = async () => {
        this.deps.assertExecutionAdmission?.()
        this.deps.assertMaintenanceAdmission?.()
        this.executionAdmissions.assertOpen()
        const found = await this.deps.ledger.findWorker(request.worker_id)
        if (!found || found.worker.task.status === 'closed') throw forbidden()
        const incarnation = mainlineIncarnation(found.worker)
        if (!incarnation || !isExecutableIncarnation(incarnation) || incarnation.impl !== 'codex'
          || incarnation.incarnation_id !== request.incarnation_id || incarnation.state === 'exited') throw forbidden()
        return { found, workspace: incarnation.workspace }
      }
      const original = await target()
      const verifyTarget = async () => { if ((await target()).workspace !== original.workspace) throw forbidden() }
      const scope = this.managedWorkspaceScope(request.worker_id, original.workspace)
      const check = async (permissions: ResolvedPermissions | null) => {
        if (!permissions?.tool_access.shell) return denied('PERMISSION_DENIED', '原任务未授权 Shell。')
        return checkFileAccess(permissions, original.workspace, original.workspace, true, scope)
      }
      const context = await this.contextStore.read(request.worker_id).catch(() => { throw unavailable() })
      const guard = this.deps.requestGuard?.()
      if (!context) throw unavailable()
      const bound = guard ? await guard.load(request.worker_id) : null
      if (original.found.worker.origin.request || context.request) {
        if (!guard || !bound) throw unavailable()
        await guard.runResource(request.worker_id, source => check(source.resolved), verifyTarget)
      } else {
        if (!this.deps.resolvePermissions) throw unavailable()
        const permissions = await this.currentWorkerPermissions(request.worker_id).catch(() => { throw unavailable() })
        if (!permissions) throw unavailable()
        if (!(await check(permissions)).allowed) throw forbidden()
      }
      await this.assertExecutionProtectionReady()
      await verifyTarget()
      return { verified: true }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('PERMISSION_DENIED:')) throw forbidden()
      if (error instanceof Error && error.message.startsWith('CAPABILITY_UNKNOWN:')) throw unavailable()
      throw error
    }
  }

  async findWorker(workerId: string): Promise<{ managerKey: ManagerKey; worker: LedgerWorker } | undefined> {
    return this.deps.ledger.findWorker(workerId)
  }

  async authorizeAgentCliExecution(
    execution: Extract<AgentCliExecutionRef, { kind: 'worker' }>,
    domain: CliDomain,
    access: 'read' | 'write' = 'read',
  ): Promise<{ valid: true; cli_access: 'none' | 'read' | 'write'; shell: boolean; request_verified?: true }> {
    const verifyExecution = async () => {
      const found = await this.deps.ledger.findWorker(execution.worker_id)
      const incarnation = found?.worker.incarnations.find(item => item.incarnation_id === execution.incarnation_id)
      if (!found || found.worker.task.status === 'closed' || !incarnation
        || !isExecutableIncarnation(incarnation) || incarnation.state === 'exited'
        || this.isPersonalExternal(incarnation.impl)) throw new Error('FORBIDDEN')
    }
    await verifyExecution()
    const context = await this.contextStore.read(execution.worker_id)
    const guard = this.deps.requestGuard?.()
    const bound = guard ? await guard.load(execution.worker_id) : null
    if (!guard && context?.request) throw new Error('CAPABILITY_UNKNOWN: Worker request guard unavailable')
    if (bound) return guard!.runResource(execution.worker_id, async source => {
      const permissions = workerCliExecutionPermissions(source.resolved)
      const level = permissions.cli_access[domain]
      return permissions.shell && (level === 'write' || access === 'read' && level === 'read')
        ? allowed : denied('PERMISSION_DENIED', 'Shell and CLI access require the same complete source')
    }, async () => {
      await verifyExecution()
      return { valid: true as const, cli_access: access, shell: true, request_verified: true as const }
    })
    const permissions = workerCliExecutionPermissions(await this.currentWorkerPermissions(execution.worker_id) ?? undefined)
    return { valid: true, cli_access: permissions.cli_access[domain], shell: permissions.shell }
  }

  private async requireWorkspaceOwnership(workerId: string, workspaceRoot: string): Promise<void> {
    const found = await this.deps.ledger.findWorker(workerId), context = await this.contextStore.read(workerId)
    if (!found || !context?.principal_permissions || context.manager_key !== found.managerKey
      || found.worker.manager_key !== found.managerKey || context.creator_friend_id !== found.worker.origin.creator_friend_id
      || !found.worker.incarnations.some(item => item.workspace === workspaceRoot)) throw new Error('CAPABILITY_UNKNOWN: Worker file ownership unavailable')
    if (found.worker.origin.request || context.request) {
      const guard = this.deps.requestGuard?.()
      if (!guard || !await guard.load(workerId)) throw new Error('CAPABILITY_UNKNOWN: Worker request ownership unavailable')
    }
  }

  /** Ownership only; caller still applies its own resource/role and lifecycle checks. */
  managedWorkspaceScope(workerId: string, workspaceRoot: string): ManagedWorkspaceScope {
    return async () => {
      await this.requireWorkspaceOwnership(workerId, workspaceRoot)
      return this.deps.workspaces.fileScope(workerId, workspaceRoot)()
    }
  }

  async hasWorkspaceHistory(): Promise<boolean> {
    return this.deps.workspaces.hasHistory()
  }

  /** Original native history only. Resolve the retained worker and workspace without launching or provisioning. */
  async readOriginalNativeHistory(handle: IncarnationHandle) {
    if (!handle.incarnation_id || !externalExecutionRestriction(handle.impl)) return null
    const unavailable = () => new Error('CAPABILITY_UNKNOWN: original native history ownership unavailable')
    const read = async () => {
      const found = await this.deps.ledger.findWorker(handle.worker_id)
      const incarnation = found?.worker.incarnations.find(item => item.incarnation_id === handle.incarnation_id)
      if (!found || !incarnation || !isExecutableIncarnation(incarnation) || incarnation.impl !== handle.impl
        || incarnation.seq !== handle.seq || incarnation.session_ref !== handle.session_ref
        || handle.query_id !== undefined && incarnation.query_id !== handle.query_id) throw unavailable()
      await this.requireWorkspaceOwnership(handle.worker_id, incarnation.workspace)
      if (await this.deps.workspaces.locateHistory(found.managerKey, handle.worker_id, handle.incarnation_id!)) throw unavailable()
      const workspace = await this.deps.workspaces.resolveExisting(handle.worker_id, incarnation.workspace, found.worker.workspace_id)
      if (workspace.root !== await fs.realpath(incarnation.workspace)) throw unavailable()
      const { dev, ino } = await fs.stat(workspace.root, { bigint: true })
      return { manager: found.managerKey, recordedRoot: incarnation.workspace, workspace, dev, ino }
    }
    const original = await read()
    return { recordedRoot: original.recordedRoot, workspace: original.workspace, verify: async () => {
      if (!isDeepStrictEqual(await read(), original)) throw unavailable()
    } }
  }

  /** Closed history only. The returned managed scope is never supplied to execution or write entrypoints. */
  async workspaceHistoryRead(workerId: string, incarnationId: string) {
    const readOwner = async () => {
      const found = await this.deps.ledger.findWorker(workerId)
      const incarnation = found?.worker.incarnations.find(item => item.incarnation_id === incarnationId)
      if (!found || found.worker.task.status !== 'closed' || !incarnation) return null
      return structuredClone({ managerKey: found.managerKey, incarnation })
    }
    const candidate = await this.deps.ledger.findWorker(workerId)
    if (!candidate || candidate.worker.task.status !== 'closed' || !candidate.worker.incarnations.some(item => item.incarnation_id === incarnationId)) return null
    const location = await this.deps.workspaces.locateHistory(candidate.managerKey, workerId, incarnationId)
    if (!location) return null
    const original = await readOwner()
    if (!original) throw new Error('CAPABILITY_UNKNOWN: Worker history ownership unavailable')
    if (location.manager_key !== original.managerKey || location.worker_id !== workerId || location.incarnation_id !== incarnationId
      || location.before_root !== original.incarnation.workspace) throw new Error('CAPABILITY_UNKNOWN: Worker history ownership unavailable')
    const originalHash = sha256CanonicalJson(original), locationHash = sha256CanonicalJson(location)
    const verify = async () => {
      if (sha256CanonicalJson(await readOwner()) !== originalHash
        || sha256CanonicalJson(await this.deps.workspaces.locateHistory(original.managerKey, workerId, incarnationId)) !== locationHash
        || sha256CanonicalJson(await readOwner()) !== originalHash) throw new Error('CAPABILITY_UNKNOWN: Worker history ownership changed')
    }
    await verify()
    return { before_root: location.before_root, after_root: location.after_root, verify, managedScope: async () => {
      await verify(); await this.requireWorkspaceOwnership(workerId, original.incarnation.workspace)
      const scope = await this.deps.workspaces.fileScope(workerId, location.after_root)()
      await verify(); await this.requireWorkspaceOwnership(workerId, original.incarnation.workspace)
      return scope
    } }
  }

  private async assertWorkerFileAccess(workerId: string, file: string, write: boolean): Promise<void> {
    const found = await this.deps.ledger.findWorker(workerId), context = await this.contextStore.read(workerId)
    if (!found || !context) throw new Error('CAPABILITY_UNKNOWN: Worker file ownership unavailable')
    const legacyContext = found.worker.legacy_source && context.manager_key === undefined && !context.request && !found.worker.origin.request
    if (!legacyContext && (context.manager_key !== found.managerKey || context.creator_friend_id !== found.worker.origin.creator_friend_id)) throw new Error('CAPABILITY_UNKNOWN: Worker file ownership unavailable')
    const workspace = requireMainlineIncarnation(found.worker).workspace
    const managed = legacyContext ? undefined : this.managedWorkspaceScope(workerId, workspace)
    const guard = this.deps.requestGuard?.()
    if (found.worker.origin.request || context.request) {
      if (!guard) throw new Error('CAPABILITY_UNKNOWN: Worker request guard unavailable')
      await guard.runResource(workerId, source => checkFileAccess(source.resolved, file, '/', write, managed), async () => undefined)
      return
    }
    const access = await checkFileAccess(await this.currentWorkerPermissions(workerId), file, '/', write, managed)
    if (!access.allowed) throw new Error(access.reason)
  }

  private async withPersonalLaunch<T>(worker_id: string, impl: WorkerImplId, incarnation_id: string,
    authorize: () => Promise<void>, launch: () => Promise<T>, cancelled?: (result: T) => boolean): Promise<T> {
    if (impl === 'builtin') return launch()
    const owner = this.deps.getPersonalWorkerPresences?.()
    if (!owner) return launch()
    return owner.run({ worker_id, impl, incarnation_id }, async () => {
      await authorize()
      if (this.deps.getPersonalWorkerPresences?.() !== owner) throw new RuntimeRpcError('FORBIDDEN', '原个人安装已不能核实。')
    }, launch, { cancelled })
  }

  private async recheckContinuation(workerId: string, impl: WorkerImplId, item?: InboxItem): Promise<void> {
    await item?.authorize?.()
    await this.assertWorkerExecutionPolicy(workerId, impl)
    this.assertSynchronousInputDeadline(item?.deadline_at ? Date.parse(item.deadline_at) : undefined, item?.delivery_id)
  }

  /** Original request remains the resource actor for input, resume, fork and handoff. */
  private async assertWorkerExecutionPolicy(workerId: string, impl: WorkerImplId): Promise<void> {
    assertWorkerCarrierProtection(impl)
    const context = await this.contextStore.read(workerId)
    const guard = this.deps.requestGuard?.()
    const bound = guard ? await guard.load(workerId) : null
    if (!bound) {
      const worker = await this.deps.ledger.findWorker(workerId)
      if (context?.request || worker?.worker.origin.request) throw new Error('CAPABILITY_UNKNOWN: Worker request guard unavailable')
      this.deps.assertExecutionPolicy?.(impl, await this.currentWorkerPermissions(workerId) ?? undefined)
    } else {
      await guard!.runResource(workerId, async source => {
        const admission = executionAdmission(impl, source.resolved)
        return admission.status === 'allowed' ? allowed : denied(
          admission.status === 'unknown' ? 'CAPABILITY_UNKNOWN' : 'EXECUTION_POLICY_UNSUPPORTED', admission.reasons.join('; '))
      }, async () => undefined)
    }
    await this.assertExecutionProtectionReady()
    assertWorkerCarrierProtection(impl)
  }

  async sendToExecutionBranch(
    workerId: string,
    incarnationId: string,
    text: string,
    deliveryId: string,
    onSettled: (settlement: { status: 'delivered' } | { status: 'dead_letter'; reason: string }) => Promise<void>,
  ): Promise<void> {
    return this.trackExecutionAdmission(() => this.withLock(workerId, async () => {
      const found = await this.deps.ledger.findWorker(workerId)
      const incarnation = found?.worker.incarnations.find((item) => item.incarnation_id === incarnationId)
      if (!incarnation && (await this.queryReceiptStore.list(workerId)).some((receipt) => receipt.state === 'starting')) {
        throw new Error('execution branch establishment is still pending')
      }
      if (!found || found.worker.task.status === 'closed' || !incarnation || !isExecutableIncarnation(incarnation) ||
          incarnation.forked_from === undefined || incarnation.impl !== 'builtin' || incarnation.state === 'exited') {
        await onSettled({ status: 'dead_letter', reason: 'original execution branch is unavailable' })
        return
      }
      const receipt = incarnation.query_id ? await this.queryReceiptStore.get(workerId, incarnation.query_id) : undefined
      if (!receipt || receipt.state !== 'running') {
        if (receipt?.state === 'starting') throw new Error('execution branch establishment is still pending')
        await onSettled({ status: 'dead_letter', reason: 'original execution branch receipt is terminal' })
        return
      }
      const adapter = this.deps.adapters.get(incarnation.impl)
      if (!adapter) throw new Error('execution branch adapter is unavailable')
      let dispatched = false
      try {
        await this.assertWorkerExecutionPolicy(workerId, incarnation.impl)
        dispatched = true
        await adapter.sendInput({ ...handleForIncarnation(workerId, incarnation), query_id: receipt.query_id }, text, {
          delivery_id: deliveryId,
          onAccepted: () => onSettled({ status: 'delivered' }),
        })
      } catch (error) {
        if (error instanceof WorkerProtectionRefusal && !dispatched) {
          await onSettled({ status: 'dead_letter', reason: error.message })
          return
        }
        if (!(error instanceof WorkerExitedError)) throw error
        await onSettled({ status: 'dead_letter', reason: 'original execution branch exited before delivery' })
      }
    }))
  }

  async getWorkerTurn(workerId: string, turnId?: string): Promise<StoredWorkerTurn | undefined> {
    return this.turnStore.get(workerId, turnId)
  }

  async listWorkerTurns(workerId: string): Promise<StoredWorkerTurn[]> {
    return this.turnStore.list(workerId)
  }

  async getLatestWorkerActivity(workerId: string, incarnationId: IncarnationId): Promise<WorkerActivity | undefined> {
    const latest = (await this.nativeActivityStore.activities(workerId, incarnationId)).at(-1)
    return latest && projectWorkerActivity([latest], 'all', { worker_id: workerId, incarnation_id: incarnationId })[0]
  }

  async getPersistedNativeActivityTrace(
    workerId: string,
    incarnationId: IncarnationId,
    cursor: TraceCursor,
  ): Promise<{ events: NormalizedTraceEvent[]; nextCursor: TraceCursor }> {
    return this.nativeActivityStore.trace(workerId, incarnationId, cursor.offset)
  }

  async getWorkerControlOperations(workerId: string): Promise<WorkerControlOperation[]> {
    return this.controlOperationStore.active(workerId)
  }

  private async prepareUiSnapshot(
    h: IncarnationHandle,
    managerKey: ManagerKey,
    report: StateChangeReport | undefined,
    now: string,
  ): Promise<WorkerUiSnapshot | undefined> {
    if (!h.incarnation_id || h.query_id) return undefined
    if (report?.waitReason !== 'interaction_required' || !report.ui) {
      await this.uiSnapshotStore.staleActive(h.worker_id)
      return undefined
    }
    return this.uiSnapshotStore.prepare({
      worker_id: h.worker_id,
      manager_key: managerKey,
      incarnation_id: h.incarnation_id,
      impl: h.impl,
      seq: h.seq,
      fingerprint: report.ui.fingerprint,
      actions: report.ui.actions,
      created_at: now,
    }, true, now)
  }

  async respondToWorkerUi(
    workerId: string,
    snapshotId: string,
    actionId: WorkerUiActionId,
    text?: string,
  ): Promise<{
    worker_id: string
    snapshot_id: string
    action_id: WorkerUiActionId
    status: 'submitted'
    operation: WorkerControlOperation
  }> {
    return this.trackExecutionAdmission(() => this.withLock(workerId, async () => {
      const snapshot = await this.getActiveUiSnapshot(workerId, snapshotId)
      const action = snapshot.actions.find((candidate) => candidate.action_id === actionId)
      if (!action) throw new Error('worker UI action is not available for this snapshot')
      const response = this.materializeUiResponse(action, text)
      const found = await this.deps.ledger.findWorker(workerId)
      const mainline = found && mainlineIncarnation(found.worker)
      if (!found || !mainline || !isExecutableIncarnation(mainline) || mainline.incarnation_id !== snapshot.incarnation_id) {
        throw new Error('worker UI snapshot is stale for the current mainline incarnation')
      }
      const adapter = this.deps.adapters.get(mainline.impl)
      if (!adapter?.respondToUi) throw new Error(`worker impl '${mainline.impl}' does not support UI responses`)
      await this.assertWorkerExecutionPolicy(workerId, mainline.impl)
      await this.requireOriginalCarrier(handleForIncarnation(workerId, mainline))
      const acceptedAt = this.deps.now()
      const operation = await this.controlOperationStore.create({
        worker_id: workerId,
        manager_key: found.managerKey,
        incarnation_id: snapshot.incarnation_id,
        impl: mainline.impl,
        seq: mainline.seq,
        kind: 'ui_response',
        actor: 'manager',
        created_at: acceptedAt,
      })
      const executing = await this.controlOperationStore.transition(
        workerId,
        operation.operation_id,
        'executing',
        acceptedAt,
      )
      try {
        // A response is single-use once admitted. A native adapter error can mean that a key was
        // already accepted, so keep the snapshot consumed and settle unknown rather than retrying.
        await this.uiSnapshotStore.consume(workerId, snapshotId, acceptedAt)
        await this.assertWorkerExecutionPolicy(workerId, mainline.impl)
        await adapter.respondToUi(handleForIncarnation(workerId, mainline), response)
      } catch (error) {
        await this.settleControlOperation(
          executing,
          'unknown',
          error instanceof Error ? error.message : String(error),
        )
        throw error
      }
      const settled = await this.settleControlOperation(executing, 'succeeded', 'UI response submitted to adapter')
      await this.appendAuditEvent(workerId, mainline.seq, 'state_changed', {
        kind: 'ui_response_submitted',
        snapshot_id: snapshotId,
        action_id: actionId,
        operation_id: settled.operation_id,
      })
      return {
        worker_id: workerId,
        snapshot_id: snapshotId,
        action_id: actionId,
        status: 'submitted',
        operation: settled,
      }
    }))
  }

  private async getActiveUiSnapshot(workerId: string, snapshotId: string): Promise<WorkerUiSnapshot> {
    // `consume` is the durable, expiry-checked transition. This preflight only lets an invalid
    // action fail without burning the one-time snapshot.
    const snapshot = await this.uiSnapshotStore.get(workerId, snapshotId)
    if (!snapshot) throw new Error('worker UI snapshot not found')
    if (snapshot.status !== 'active') throw new Error(`worker UI snapshot is ${snapshot.status}`)
    return snapshot
  }

  private materializeUiResponse(action: WorkerUiActionDescriptor, text: string | undefined): WorkerUiResponse {
    if (action.kind === 'keys') {
      if (text !== undefined) throw new Error('worker UI key action does not accept text')
      return { kind: 'keys', keys: action.keys }
    }
    if (typeof text !== 'string') throw new Error('worker UI text action requires text')
    if (text.length < (action.min_length ?? 0) || text.length > action.max_length) {
      throw new Error(`worker UI text must contain ${action.min_length ?? 0}-${action.max_length} characters`)
    }
    return { kind: 'text', text }
  }

  async getWorkerTurnActivities(turn: Pick<WorkerTurn, 'worker_id' | 'incarnation_id' | 'activity_from' | 'activity_through'>): Promise<WorkerTurnActivityRead> {
    const found = await this.deps.ledger.findWorker(turn.worker_id)
    const incarnation = found?.worker.incarnations.find(
      (candidate): candidate is ExecutableIncarnation =>
        isExecutableIncarnation(candidate) && candidate.incarnation_id === turn.incarnation_id,
    )
    if (!incarnation) return { events: [], unavailableReason: 'turn incarnation is unavailable' }
    const from = Number(turn.activity_from)
    const through = Number(turn.activity_through)
    if (!/^\d+$/.test(turn.activity_from) || !/^\d+$/.test(turn.activity_through) || !Number.isSafeInteger(from) || !Number.isSafeInteger(through) || from < 0 || through < from) {
      return { events: [], unavailableReason: 'turn activity range is unavailable' }
    }

    const persistedFallback = async (reason: string): Promise<WorkerTurnActivityRead> => {
      try {
        const events = (await this.nativeActivityStore.activities(turn.worker_id, turn.incarnation_id))
          .filter((activity) => activity.source_offset !== undefined && activity.source_offset >= from && activity.source_offset < through)
          .map((activity) => ({
            ts: activity.ts,
            kind: activity.kind,
            ...(activity.role ? { role: activity.role } : {}),
            summary: activity.summary,
            source: 'native' as const,
            source_offset: activity.source_offset,
          }))
        return { events, unavailableReason: events.length ? `${reason}; only persisted activity previews remain` : reason }
      } catch {
        return { events: [], unavailableReason: `${reason}; persisted activity is unavailable` }
      }
    }

    const adapter = this.deps.adapters.get(incarnation.impl)
    if (!adapter?.readTrace) return persistedFallback('worker adapter does not support structured trace reads')
    try {
      const trace = await adapter.readTrace({
        worker_id: turn.worker_id,
        incarnation_id: turn.incarnation_id,
        seq: incarnation.seq,
        impl: incarnation.impl,
        session_ref: incarnation.session_ref,
      }, { offset: from })
      if (trace.nextCursor.offset < through) return persistedFallback('native turn activity is unavailable')
      return { events: trace.events.filter((event) => event.source_offset !== undefined && event.source_offset >= from && event.source_offset < through)
        .map((event) => this.redactTurnEvidence(event)) }
    } catch {
      return persistedFallback('native turn activity is unavailable')
    }
  }

  private redactTurnEvidence<T>(value: T): T {
    const redact = this.deps.redactFailureReason ?? ((text: string) => text)
    const walk = (item: unknown): unknown => {
      if (typeof item === 'string') return redact(item)
      if (Array.isArray(item)) return item.map(walk)
      if (item && typeof item === 'object') {
        return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, walk(child)]))
      }
      return item
    }
    return walk(value) as T
  }

  async resolveWorkerTurn(
    workerId: string,
    turnId: string,
    resolution: WorkerTurnResolution,
    reason?: string,
  ): Promise<StoredWorkerTurn> {
    return this.turnStore.resolve(workerId, turnId, resolution, this.deps.now(), reason)
  }

  private async captureInstructions(
    params: Parameters<typeof captureWorkspaceInstructions>[0],
    permissions: ResolvedPermissions | undefined,
  ): ReturnType<typeof captureWorkspaceInstructions> {
    if (!permissions?.tool_access.file_io) return { snapshot: { source: 'absent', captured_at: params.capturedAt } }
    return captureWorkspaceInstructions(params)
  }

  private async checkWorkspaceGit(
    workerId: string,
    workspaceRoot: string,
    permissions: ResolvedPermissions | undefined,
    baseline: WorkspaceGitObservation | undefined,
    authorize: (file: string, write: boolean) => Promise<void>,
  ): Promise<WorkspaceGitCheck> {
    if (!narrowWorkerPermissions(BUILTIN_WORKER_PERMISSIONS, permissions ?? null).tool_access.file_io) {
      return { current: workspaceGitError(workspaceRoot, 'access_denied'), ...(baseline ? { baseline } : {}),
        comparison: 'unavailable', comparison_reason: 'access_denied', commits: [], commits_truncated: false }
    }
    if (this.deps.managedFileRpc) {
      return inspectManagedWorkspaceGit(workspaceRoot, baseline, {
        worker_id: workerId, rpc: this.deps.managedFileRpc,
        authorize: async () => { await authorize(workspaceRoot, false); return true },
      })
    }
    try { await authorize(workspaceRoot, false) }
    catch { return { current: workspaceGitError(workspaceRoot, 'access_denied'), ...(baseline ? { baseline } : {}),
      comparison: 'unavailable', comparison_reason: 'access_denied', commits: [], commits_truncated: false } }
    return this.gitInspector.inspect(workspaceRoot, baseline)
  }

  async inspectWorkspaceGit(
    workerId: string,
    authorizeWorkspace: (workspaceRoot: string) => Promise<string>,
  ): Promise<InspectWorkspaceGitResult> {
    const found = await this.deps.ledger.findWorker(workerId)
    if (!found) throw new WorkerNotFoundError(workerId)
    const incarnation = requireMainlineIncarnation(found.worker)
    if (!isExecutableIncarnation(incarnation)) throw new Error('legacy worker has no executable Git baseline')
    const workspace = await authorizeWorkspace(incarnation.workspace)
    const permissions = await this.currentWorkerPermissions(workerId) ?? undefined
    if (!narrowWorkerPermissions(BUILTIN_WORKER_PERMISSIONS, permissions ?? null).tool_access.file_io) {
      throw new Error('Worker 没有 file_io 权限')
    }
    const incarnation_id = requireStableIncarnationId(incarnation, workerId)
    const git = await this.checkWorkspaceGit(workerId, workspace, permissions, incarnation.workspace_git, async (file, write) => {
      if (this.deps.managedFileRpc) {
        const latest = await this.deps.ledger.findWorker(workerId)
        if (!latest || latest.managerKey !== found.managerKey || requireMainlineIncarnation(latest.worker).incarnation_id !== incarnation_id
          || await authorizeWorkspace(incarnation.workspace) !== workspace) throw new Error('FORBIDDEN')
      }
      await this.assertWorkerFileAccess(workerId, file, write)
    })
    return { worker_id: workerId, incarnation_id, git }
  }

  private async turnWorkspaceGit(handle: IncarnationHandle): Promise<WorkspaceGitCheck | undefined> {
    const found = await this.deps.ledger.findWorker(handle.worker_id)
    const incarnation = found?.worker.incarnations.find((item) => item.incarnation_id === handle.incarnation_id)
    if (!incarnation || !isExecutableIncarnation(incarnation) || incarnation.forked_from !== undefined) return undefined
    let permissions: ResolvedPermissions | undefined
    try {
      permissions = await this.currentWorkerPermissions(handle.worker_id) ?? undefined
    } catch {
      return { current: workspaceGitError(incarnation.workspace, 'access_denied'), baseline: incarnation.workspace_git,
        comparison: 'unavailable', comparison_reason: 'worker_permissions_unavailable', commits: [], commits_truncated: false }
    }
    return this.checkWorkspaceGit(handle.worker_id, incarnation.workspace, permissions, incarnation.workspace_git, (file, write) => this.assertWorkerFileAccess(handle.worker_id, file, write))
  }

  private async createPendingTurn(
    managerKey: ManagerKey,
    handle: IncarnationHandle,
    report: StateChangeReport | undefined,
    completedAt: string,
    wake?: TurnBoundaryWake,
  ): Promise<TurnBoundaryOutcome | undefined> {
    if (!handle.incarnation_id || !report?.completionSource) return undefined
    const prior = await this.turnStore.latestForIncarnation(handle.worker_id, handle.incarnation_id)
    let activityFrom = prior?.activity_through ?? '0'
    if (!prior) {
      try {
        activityFrom = await this.inheritedCliActivityStart(handle)
      } catch (error) {
        // 补充 cursor 查找失败不能抹掉已经确认的回合边界。
        console.error(`[WorkerHarness] failed to read inherited activity cursor for completed turn ${handle.worker_id}#${handle.seq}:`, error)
      }
    }
    let activityThrough = prior?.activity_through ?? '0'
    try {
      activityThrough = String(await this.nativeActivityStore.cursor(handle.worker_id, handle.incarnation_id))
    } catch (error) {
      // The turn and its state event remain the delivery boundary. A degraded activity cache must
      // not erase a completed worker turn from the Manager's view.
      console.error(`[WorkerHarness] failed to read activity cursor for completed turn ${handle.worker_id}#${handle.seq}:`, error)
    }
    let completionActivity: WorkerTurnActivityRead | undefined
    if (report.summary === undefined) {
      try {
        completionActivity = await this.getWorkerTurnActivities({
          worker_id: handle.worker_id, incarnation_id: handle.incarnation_id,
          activity_from: activityFrom, activity_through: activityThrough,
        })
      } catch {
        // 正文读取失败不能撤销已经确认的完成回合。
        completionActivity = { events: [], unavailableReason: 'turn completion evidence could not be read' }
      }
    }
    const completionResult = this.redactTurnEvidence(extractWorkerCompletion(
      completionActivity?.events ?? [], report.summary, completionActivity?.unavailableReason,
    ))
    const turn = await this.turnStore.create({
      completion_result: completionResult,
      worker_id: handle.worker_id,
      manager_key: managerKey,
      incarnation_id: handle.incarnation_id,
      impl: handle.impl,
      seq: handle.seq,
      session_ref: handle.session_ref,
      activity_from: activityFrom,
      activity_through: activityThrough,
      completed_at: completedAt,
      completion_source: report.completionSource,
      workspace_git: await this.turnWorkspaceGit(handle),
    })
    try {
      await this.persistTurnNotification(turn, wake)
      // turn_completed 已立刻唤醒并覆盖同化身进度；结算未投递的无错误 activity，
      // 否则 15 分钟冷场监督会对同一物理事实再开一次 episode。
      await this.nativeActivityStore.consumeQuietPendingForIncarnation(
        turn.worker_id,
        turn.incarnation_id,
        this.deps.now(),
      )
      void this.deliverNativeActivityNotifications(turn.worker_id).catch((error) => {
        console.error(`[WorkerHarness] native activity notification delivery failed for ${turn.worker_id}:`, error)
      })
      return { turn, notificationPersisted: true }
    } catch (error) {
      // 回合通知持久化失败时，调用方回退补发一条 fire-and-forget state_changed 保在线送达
      // （协议 §6.3）——所以这里必须把"没存上"如实交回去，不能吞成"发了 turn_completed"。
      console.error(`[WorkerHarness] failed to persist completed-turn notification ${turn.turn_id}:`, error)
      return { turn, notificationPersisted: false }
    }
  }

  /** Claude/Codex resume 复用同一原生 session 文件，offset 不会随化身重置。 */
  private async inheritCliNativeActivityCursor(
    source: ExecutableIncarnation,
    target: IncarnationHandle,
    sourceOffset: number | undefined,
  ): Promise<void> {
    if (sourceOffset === undefined || !source.incarnation_id || !target.incarnation_id || !reusesCliNativeSession(source, target)) return
    await this.nativeActivityStore.commitObservation({
      worker_id: target.worker_id,
      cursor: {
        incarnation_id: target.incarnation_id,
        impl: target.impl,
        seq: target.seq,
        offset: sourceOffset,
      },
    })
    // The cursor now exists on disk but predates this process's first observation; pin the
    // in-memory position so the first resumed turn is read instead of being seeded away.
    this.nativeTraceOffsets.set(`${target.worker_id}#${target.incarnation_id}`, sourceOffset)
  }

  /** 首次升级接续时没有旧 cursor；在 resume 之前把已退出源 session 的末尾立为无通知基线。 */
  private async establishCliResumeActivityBaseline(
    workerId: string,
    source: ExecutableIncarnation,
    adapter: WorkerAdapter,
  ): Promise<number | undefined> {
    if (!source.incarnation_id || (source.impl !== 'claude-code' && source.impl !== 'codex')) return undefined
    if (await this.nativeActivityStore.hasCursor(workerId, source.incarnation_id)) {
      return this.nativeActivityStore.cursor(workerId, source.incarnation_id)
    }
    if (!adapter.readTrace) return undefined
    const trace = await adapter.readTrace(handleForIncarnation(workerId, source), { offset: 0 })
    await this.nativeActivityStore.commitObservation({
      worker_id: workerId,
      cursor: {
        incarnation_id: source.incarnation_id,
        impl: source.impl,
        seq: source.seq,
        offset: trace.nextCursor.offset,
      },
    })
    return trace.nextCursor.offset
  }

  /** 接续后第一个 CLI 回合从前一化身共享 session 的高水位之后开始。 */
  private async inheritedCliActivityStart(handle: IncarnationHandle): Promise<string> {
    if (!handle.incarnation_id) return '0'
    const found = await this.deps.ledger.findWorker(handle.worker_id)
    if (!found) return '0'
    const index = found.worker.incarnations.findIndex((incarnation) => incarnation.incarnation_id === handle.incarnation_id)
    if (index < 1) return '0'
    for (let priorIndex = index - 1; priorIndex >= 0; priorIndex -= 1) {
      const prior = found.worker.incarnations[priorIndex]
      if (!isExecutableIncarnation(prior) || !reusesCliNativeSession(prior, handle) || !prior.incarnation_id) continue
      return String(await this.nativeActivityStore.cursor(handle.worker_id, prior.incarnation_id))
    }
    return '0'
  }

  /** All four CLI initial-input paths already hold the worker lock. */
  private async createInitialInputTurn(
    managerKey: ManagerKey,
    handle: IncarnationHandle,
    initialInput: InitialInputResult | undefined,
    completedAt: string,
    wake?: TurnBoundaryWake,
  ): Promise<TurnBoundaryOutcome | undefined> {
    if (!initialInput?.report?.completionSource) return undefined
    try {
      await this.collectNativeActivityLocked(handle, managerKey)
    } catch (error) {
      // The adapter's completion result is authoritative. Activity collection is supplementary.
      console.error(`[WorkerHarness] native activity collection failed at initial turn boundary for ${handle.worker_id}#${handle.seq}:`, error)
    }
    return this.createPendingTurn(managerKey, handle, initialInput.report, completedAt, wake)
  }

  private async collectNativeActivity(h: IncarnationHandle, baselineUnobserved = false): Promise<void> {
    await this.withLock(h.worker_id, async () => {
      const found = await this.deps.ledger.findWorker(h.worker_id)
      const incarnation = found && findIncarnation(found.worker, h.impl, h.seq)
      if (!found) {
        // 活动信号的 worker 在台账里不存在：正常流程不会发生（spawn 先落台账再起引擎），
        // resume 竞态窗口（新化身台账未落时引擎已出首个 turn）也会落在这里。无日志的话
        // 这类失效完全不可见（2026-08-28 w-7e31305e 调查）。
        console.warn(`[WorkerHarness] native activity collect skipped: worker not found in ledger for ${h.worker_id}#${h.seq}`)
        return
      }
      if (isTerminalStatus(found.worker.task.status)) {
        // 任务已终态后的迟到活动信号（finish 收尾期间的最后一次推送）——正常静默。
        return
      }
      if (!incarnation || !isExecutableIncarnation(incarnation)) {
        console.warn(`[WorkerHarness] native activity collect skipped: incarnation not found/executable for ${h.worker_id}#${h.seq} (task=${found.worker.task.status})`)
        return
      }
      if (incarnation.state === 'exited') {
        // 化身已退但任务仍未终态：markCrashed/终态收尾的竞态窗口，窗口内活动信号会被丢弃。
        // 不确定是瞬态还是持续失效时，至少让它留痕。
        console.warn(`[WorkerHarness] native activity collect skipped: incarnation ${h.worker_id}#${h.seq} already exited while task=${found.worker.task.status}`)
        return
      }
      await this.collectNativeActivityLocked({
        ...h,
        incarnation_id: incarnation.incarnation_id,
        session_ref: h.session_ref || incarnation.session_ref,
      }, found.managerKey, baselineUnobserved)
    })
  }

  private async collectNativeActivityLocked(
    h: IncarnationHandle,
    managerKey: ManagerKey,
    baselineUnobserved = false,
  ): Promise<void> {
    if (!h.incarnation_id || externalExecutionRestriction(h.impl)) return
    if (await this.originalRestriction(h)) return
    const adapter = this.deps.adapters.get(h.impl)
    if (!adapter?.readTrace) return
    const observed = !baselineUnobserved || await this.nativeActivityStore.hasCursor(h.worker_id, h.incarnation_id)
    const positionKey = `${h.worker_id}#${h.incarnation_id}`
    let offset = this.nativeTraceOffsets.get(positionKey)
    if (offset === undefined) {
      // A cursor left by a previous process means the source predates this process:
      // resume at the end instead of replaying history. New incarnations start at zero.
      if (await this.nativeActivityStore.hasCursor(h.worker_id, h.incarnation_id)) {
        const seeded = await adapter.readTrace(h)
        // An unavailable source has no trustworthy end; retry seeding on the next observation.
        if (seeded.unavailableReason !== undefined) return
        offset = seeded.nextCursor.offset
        this.nativeTraceOffsets.set(positionKey, offset)
        await this.nativeActivityStore.commitObservation({
          worker_id: h.worker_id,
          cursor: { incarnation_id: h.incarnation_id, impl: h.impl, seq: h.seq, offset },
        })
        return
      }
      offset = 0
      this.nativeTraceOffsets.set(positionKey, 0)
    }
    const trace = await adapter.readTrace(h, { offset })
    if (trace.unavailableReason !== undefined) {
      // 数据源声明不可用（builtin：meta 缺失 / trace_id 缺失 / trace store 读不到；CLI：原生
      // session 不可读）。此时 readTrace 以"零增量"形态返回，下面的 offset 相等判定会把它
      // 当成"没有新内容"静默放过——运行中化身的数据源不可用是异常，必须留痕
      // （2026-08-28 w-7e31305e 调查：resume 后 22 分钟活动收集全部静默失效，失败点无迹可查）。
      console.warn(`[WorkerHarness] native activity collect skipped: trace source unavailable for ${h.worker_id}#${h.seq} (incarnation_id=${h.incarnation_id}): ${trace.unavailableReason}`)
      return
    }
    if (trace.nextCursor.offset < offset) {
      throw new Error(`native trace cursor moved backwards for ${h.worker_id}#${h.seq}`)
    }
    this.nativeTraceOffsets.set(positionKey, trace.nextCursor.offset)
    if (baselineUnobserved && !observed) {
      await this.nativeActivityStore.commitObservation({
        worker_id: h.worker_id,
        cursor: { incarnation_id: h.incarnation_id, impl: h.impl, seq: h.seq, offset: trace.nextCursor.offset },
      })
      return
    }
    if (trace.nextCursor.offset === offset) return
    const activityEvents = trace.events.filter((event) => !isWorkerRuntimeEvent(event.detail))
    const projected = projectWorkerActivity(activityEvents, 'all', {
      worker_id: h.worker_id,
      incarnation_id: h.incarnation_id,
    })
    const notifying = projected.filter((activity) => activity.kind === 'assistant_text' || activity.kind === 'error')
    const hasError = notifying.some((activity) => activity.kind === 'error')
    const redact = this.deps.redactFailureReason ?? ((text: string) => text)
    const persistedEvents = activityEvents.map((event) => ({ ...event, summary: redact(event.summary) }))
    const preview = truncateWakeText(
      notifying.map((activity) => redact(activity.summary)).join('\n'),
      240,
      '',
      'head',
    ) ?? (hasError ? 'worker error activity' : 'assistant activity')
    const mintCursor = this.deps.mintActivityCursor
    if (notifying.length > 0 && !mintCursor) {
      throw new Error('Agent-owned activity cursor minting is unavailable')
    }
    const fromCursor = notifying.length > 0
      ? await mintCursor?.({ worker_id: h.worker_id, incarnation_id: h.incarnation_id, impl: h.impl, seq: h.seq, offset })
      : undefined
    const throughCursor = notifying.length > 0
      ? await mintCursor?.({ worker_id: h.worker_id, incarnation_id: h.incarnation_id, impl: h.impl, seq: h.seq, offset: trace.nextCursor.offset })
      : undefined
    const notification = notifying.length === 0
      ? undefined
      : {
          worker_id: h.worker_id,
          manager_key: managerKey,
          incarnation_id: h.incarnation_id,
          impl: h.impl,
          seq: h.seq,
          activity_from: fromCursor!,
          activity_through: throughCursor!,
          preview,
          has_error: hasError,
          event: this.buildEvent(h.worker_id, h.seq, 'activity_available', {
            incarnation_id: h.incarnation_id,
            from_cursor: fromCursor!,
            through_cursor: throughCursor!,
            preview,
            has_error: hasError,
          }),
        }
    await this.nativeActivityStore.commitObservation({
      worker_id: h.worker_id,
      cursor: { incarnation_id: h.incarnation_id, impl: h.impl, seq: h.seq, offset: trace.nextCursor.offset },
      activity: persistedEvents,
      ...(notification ? { notification, now: this.deps.now() } : {}),
    })
  }

  private async persistTurnNotification(turn: WorkerTurn, wake?: TurnBoundaryWake): Promise<void> {
    // turn_completed 是完成回合边界对 Manager 的唯一唤醒（协议 §6.3）：detail 合并承载
    // 化身落点 to、worker 最后发言 text、收尾结论 summary，事件级携带落账后 task_status；
    // 同拍不再另发 state_changed 唤醒。
    const event = this.buildEvent(turn.worker_id, turn.seq, 'turn_completed', {
      execution: await this.getWorkerExecutionObservation(turn.worker_id),
      turn_id: turn.turn_id,
      incarnation_id: turn.incarnation_id,
      activity_from: turn.activity_from,
      activity_through: turn.activity_through,
      completion_source: turn.completion_source,
      turn_pending: true,
      ...(turn.workspace_git ? { workspace_git: summarizeWorkspaceGit(turn.workspace_git) } : {}),
      ...(wake ? { to: wake.to } : {}),
      ...(wake?.text ? { text: wake.text } : {}),
      ...(wake?.summary ? { summary: wake.summary } : {}),
    }, wake?.taskStatus)
    await this.nativeActivityStore.record({
      worker_id: turn.worker_id,
      manager_key: turn.manager_key,
      incarnation_id: turn.incarnation_id,
      impl: turn.impl,
      seq: turn.seq,
      activity_from: turn.activity_from,
      activity_through: turn.activity_through,
      preview: 'worker turn completed',
      event,
    })
  }

  private async isUnsupervisedQuietActivity(
    workerId: string,
    notification: PendingActivityNotification,
  ): Promise<boolean> {
    if (notification.event.kind !== 'activity_available' || notification.has_error === true) return false
    const found = await this.deps.ledger.findWorker(workerId)
    const incarnation = found?.worker.incarnations.find(
      (item) => item.incarnation_id === notification.incarnation_id,
    )
    return !found
      || isTerminalStatus(found.worker.task.status)
      || !incarnation
      || incarnation.state === 'exited'
  }

  private async deliverNativeActivityNotifications(workerId: string): Promise<void> {
    const notify = this.deps.onOperationNotification
    if (!notify) return
    const mutex = this.nativeActivityNotificationMutexes.get(workerId) ?? new AsyncMutex()
    this.nativeActivityNotificationMutexes.set(workerId, mutex)
    await mutex.run(async () => {
      // 终态后立刻清除未到期的无错误冷场计时，不补发监督。
      for (const pending of await this.nativeActivityStore.pending(workerId)) {
        if (!await this.isUnsupervisedQuietActivity(workerId, pending)) continue
        await this.nativeActivityStore.markConsumedIfUnchanged(
          workerId,
          pending.notification_id,
          pending.activity_through,
          this.deps.now(),
        )
      }
      for (const dueNotification of await this.nativeActivityStore.due(workerId, this.deps.now())) {
        let notification = dueNotification
        let activityReceiptRegistered = false
        if (notification.event.kind === 'activity_available' && this.nativeActivityNotificationsInFlight.has(notification.notification_id)) {
          continue
        }
        try {
          if (notification.event.kind === 'activity_available') {
            if (await this.isUnsupervisedQuietActivity(workerId, notification)) {
              await this.nativeActivityStore.markConsumedIfUnchanged(
                workerId,
                notification.notification_id,
                notification.activity_through,
                this.deps.now(),
              )
              continue
            }
            const upgraded = await this.ensureOpaqueActivityNotificationCursors(notification)
            if (!upgraded) continue
            notification = upgraded
            // 无错误到期投递 = 冷场监督唤醒，须在 trace/事件 detail 可区分。
            if (notification.has_error !== true) {
              notification = {
                ...notification,
                event: {
                  ...notification.event,
                  detail: {
                    ...(notification.event.detail ?? {}),
                    quiet_supervision: true,
                  },
                },
              }
            }
          }
          if (!notification.event_written) {
            await this.getEventLog(workerId).append(notification.event)
            await this.nativeActivityStore.markEventWritten(workerId, notification.notification_id)
          }
          if (notification.event.kind === 'activity_available') {
            this.nativeActivityNotificationsInFlight.set(notification.notification_id, 'registered')
            activityReceiptRegistered = true
            const activityReceipt = this.buildActivityContextAdmissionReceipt(notification)
            const delivery = await notify(notification.manager_key, notification.event, activityReceipt)
            if (delivery?.registered === true) continue
            if (delivery?.consumed === true) await activityReceipt.admit()
            else await activityReceipt.reject()
          } else {
            const delivery = await notify(notification.manager_key, notification.event)
            if (delivery?.consumed) {
              await this.nativeActivityStore.markConsumedIfUnchanged(
                workerId,
                notification.notification_id,
                notification.activity_through,
                this.deps.now(),
              )
            } else {
              await this.nativeActivityStore.markDeliveryAttempt(workerId, notification.notification_id, this.deps.now())
            }
          }
        } catch (error) {
          if (notification.event.kind === 'activity_available') {
            try {
              if (activityReceiptRegistered) {
                await this.buildActivityContextAdmissionReceipt(notification).reject()
              } else {
                await this.nativeActivityStore.markDeliveryAttempt(
                  workerId,
                  notification.notification_id,
                  this.deps.now(),
                )
              }
            } catch (markError) {
              console.error(`[WorkerHarness] native activity retry scheduling failed for ${notification.notification_id}:`, markError)
            }
          } else {
            try {
              await this.nativeActivityStore.markDeliveryAttempt(workerId, notification.notification_id, this.deps.now())
            } catch (markError) {
              console.error(`[WorkerHarness] native activity retry scheduling failed for ${notification.notification_id}:`, markError)
            }
          }
          console.error(`[WorkerHarness] native activity notification failed for ${notification.notification_id}:`, error)
        }
      }
    })
  }

  private async ensureOpaqueActivityNotificationCursors(
    notification: PendingActivityNotification,
  ): Promise<PendingActivityNotification | undefined> {
    const fromOffset = legacyNativeOffset(notification.activity_from)
    const throughOffset = legacyNativeOffset(notification.activity_through)
    if (fromOffset === undefined && throughOffset === undefined) return notification
    const mintCursor = this.deps.mintActivityCursor
    if (!mintCursor) throw new Error('Agent-owned activity cursor minting is unavailable')
    const mint = (offset: number) => mintCursor({
      worker_id: notification.worker_id,
      incarnation_id: notification.incarnation_id,
      impl: notification.impl,
      seq: notification.seq,
      offset,
    })
    const replacement = {
      activity_from: fromOffset === undefined ? notification.activity_from : await mint(fromOffset),
      activity_through: throughOffset === undefined ? notification.activity_through : await mint(throughOffset),
    }
    return this.nativeActivityStore.replaceActivityCursorsIfUnchanged(
      notification.worker_id,
      notification.notification_id,
      {
        activity_from: notification.activity_from,
        activity_through: notification.activity_through,
      },
      replacement,
    )
  }

  private buildActivityContextAdmissionReceipt(
    notification: PendingActivityNotification,
  ): ActivityContextAdmissionReceipt {
    const beginSettlement = (): boolean => {
      if (this.nativeActivityNotificationsInFlight.get(notification.notification_id) !== 'registered') return false
      this.nativeActivityNotificationsInFlight.set(notification.notification_id, 'settling')
      return true
    }
    const finishSettlement = (): void => {
      this.nativeActivityNotificationsInFlight.delete(notification.notification_id)
    }
    return {
      notification_id: notification.notification_id,
      activity_through: notification.activity_through,
      admit: async () => {
        if (!beginSettlement()) return
        let staleRange = false
        try {
          staleRange = !await this.nativeActivityStore.markConsumedIfUnchanged(
            notification.worker_id,
            notification.notification_id,
            notification.activity_through,
            this.deps.now(),
          )
        } catch (error) {
          await this.nativeActivityStore.markDeliveryAttempt(
            notification.worker_id,
            notification.notification_id,
            this.deps.now(),
          ).catch(() => undefined)
          throw error
        } finally {
          finishSettlement()
        }
        if (staleRange) {
          void this.deliverNativeActivityNotifications(notification.worker_id).catch((error) => {
            console.error(`[WorkerHarness] merged native activity redelivery failed for ${notification.notification_id}:`, error)
          })
        }
      },
      reject: async () => {
        if (!beginSettlement()) return
        try {
          await this.nativeActivityStore.markDeliveryAttempt(
            notification.worker_id,
            notification.notification_id,
            this.deps.now(),
          )
        } finally {
          finishSettlement()
        }
      },
    }
  }

  async listAllWorkers(): Promise<Array<{ managerKey: ManagerKey; worker: LedgerWorker }>> {
    return this.deps.ledger.listAllWorkers()
  }

  async listWorkers(managerKey: ManagerKey): Promise<LedgerWorker[]> {
    return this.deps.ledger.listWorkers(managerKey)
  }

  /** Observe execution only; candidate/notification protection is not evidence of activity. */
  async executionStatus(workers: readonly LedgerWorker[], background: Pick<HarnessDeps, 'listWorkerBackground'> = this.deps): Promise<WorkerExecutionFact> {
    if (this.deps.isExecutionReady?.() === false) return 'unknown'
    let unknown = false
    for (const worker of workers) {
      if (worker.task.status === 'closed') continue
      let needsNativeObservation = false
      let changedCarrierState = false
      for (const incarnation of worker.incarnations) {
        if (!isExecutableIncarnation(incarnation)) continue
        const observed = this.executionStates.get(`${worker.worker_id}#${incarnation.impl}#${incarnation.seq}`)
        // A verified stop may be committed without a final adapter callback (for example handoff).
        const useObservation = observed?.sessionRef === incarnation.session_ref
          && (incarnation.state !== 'exited' || observed.state === 'unknown')
        const state = useObservation ? observed.state : incarnation.state
        if (state !== incarnation.state) changedCarrierState = true
        if (state === 'running' && worker.task.status !== 'queued' && incarnation.session_ref) return 'running'
        if (state === 'unknown') unknown = true
        if (state === 'exited' && incarnation.impl !== 'builtin') continue
        const adapter = this.deps.adapters.get(incarnation.impl)
        if (!adapter || adapter.listSubagents) needsNativeObservation = true
      }
      try {
        const entities = await background.listWorkerBackground?.(worker.worker_id)
        if (entities?.some(entity => entity.status === 'running')) return 'running'
        if (!entities || entities.some(entity => entity.status === 'stalled')) unknown = true
      } catch { unknown = true }
      if (worker.task.status === 'queued' || worker.incarnations.length === 0) { unknown = true; continue }
      if (!needsNativeObservation) continue
      const observation = this.continuationObservations.get(worker.worker_id)
      if (!changedCarrierState && observation?.key === this.continuationObservationKey(worker)) {
        if (observation.runtimeFact === 'running') return 'running'
        if (observation.runtimeFact === 'unknown') unknown = true
      } else unknown = true
    }
    return unknown ? 'unknown' : 'idle'
  }

  async workerView(workers: readonly LedgerWorker[], board: ManagerWorkboard, projects?: WorkerViewFacts['projects'], background: Pick<HarnessDeps, 'hasRunningBg'> = this.deps): Promise<WorkerViewSelection> {
    const execution = new Map<string, WorkerExecutionFact>()
    const blocked = new Set<string>()
    for (const worker of workers) {
      if (worker.task.status === 'closed') continue
      execution.set(worker.worker_id, await this.workerExecutionFact(worker, false, background.hasRunningBg))
      const operations = await this.controlOperationStore.list(worker.worker_id)
      const mainline = mainlineIncarnation(worker)
      if (operations.some(operation => operation.kind === 'stop' && operation.status !== 'succeeded'
        && operation.incarnation_id === mainline?.incarnation_id)) blocked.add(worker.worker_id)
    }
    const snapshot = this.continuationProjects.get(board.manager_key)
    // Lists never launch Git inspection; missing scope/workspace observations remain attention.
    const observedProjects = snapshot?.scope === JSON.stringify(board.objectives) ? snapshot.projects : new Map()
    return selectWorkerView(workers, board, { projects: projects ?? observedProjects, execution, blocked })
  }

  private continuationObservationKey(worker: LedgerWorker): string {
    return JSON.stringify([worker.incarnations, worker.incarnations.map(incarnation =>
      this.stateChangeRevisions.get(`${worker.worker_id}#${incarnation.impl}#${incarnation.seq}`) ?? 0)])
  }

  /** Native reads can rebuild CLI runtimes; probe only while holding this Worker's lock. */
  private async nativeContinuationFact(worker: LedgerWorker, probe: boolean): Promise<WorkerExecutionFact> {
    if (worker.incarnations.some(incarnation => isExecutableIncarnation(incarnation)
      && incarnation.state !== 'exited' && externalExecutionRestriction(incarnation.impl))) return 'unknown'
    const key = this.continuationObservationKey(worker)
    if (!probe) {
      const observation = this.continuationObservations.get(worker.worker_id)
      if (observation?.key === key) return observation.fact
      return worker.incarnations.some(incarnation => isExecutableIncarnation(incarnation)
        && (!this.deps.adapters.has(incarnation.impl) || this.deps.adapters.get(incarnation.impl)?.listSubagents)) ? 'unknown' : 'idle'
    }
    let fact: WorkerExecutionFact = 'idle'
    let stoppedAt: string | undefined
    let stopUnverified = false
    try {
      for (const incarnation of worker.incarnations) {
        if (!isExecutableIncarnation(incarnation)) continue
        const adapter = this.deps.adapters.get(incarnation.impl)
        if (!adapter) { fact = 'unknown'; continue }
        if (incarnation.state === 'exited' && incarnation.impl !== 'builtin') continue
        if (await this.originalRestriction(handleForIncarnation(worker.worker_id, incarnation))) return 'unknown'
        if (incarnation.state === 'running'
          || (incarnation.state !== 'exited' && await adapter.state(handleForIncarnation(worker.worker_id, incarnation)) === 'running')) {
          fact = 'running'; break
        }
        const children = await adapter.listSubagents?.(handleForIncarnation(worker.worker_id, incarnation)) ?? []
        if (children.some(child => child.status === 'running')) { fact = 'running'; break }
        if (children.some(child => child.status === 'unknown')) fact = 'unknown'
        if (incarnation.impl !== 'builtin') {
          for (const child of children) {
            if (!child.ended_at || !Number.isFinite(Date.parse(child.ended_at))) stopUnverified = true
            else if (!stoppedAt || Date.parse(child.ended_at) > Date.parse(stoppedAt)) stoppedAt = child.ended_at
          }
        }
      }
    } catch { fact = 'unknown' }
    this.continuationObservations.set(worker.worker_id, { key, fact, runtimeFact: fact, stoppedAt, stopUnverified })
    return fact
  }

  private async captureStopEvidence(workerId: string, halt: TaskHaltEvidence): Promise<IncarnationStopEvidence> {
    try {
      if (!this.deps.listWorkerBackground) {
        return { halt, background: [], ...(this.deps.hasRunningBg ? { background_unverified: true } : {}) }
      }
      const background = (await this.deps.listWorkerBackground(workerId)).map(entity => ({
        entity_id: entity.entity_id,
        ...(entity.status !== 'running' && (entity.status !== 'stalled' || isEndedInterruptedAgent(entity)) && entity.ended_at ? { ended_at: entity.ended_at } : {}),
      }))
      return { halt, background }
    } catch {
      return { halt, background: [], background_unverified: true }
    }
  }

  /** Combine execution evidence, never the time at which a sweep happens to observe it. */
  private async aggregateStopEvidence(worker: LedgerWorker): Promise<{ halt: TaskHaltEvidence; incarnations: Incarnation[] } | undefined> {
    const mainline = mainlineIncarnation(worker)
    if (!mainline || !isExecutableIncarnation(mainline)) return
    const halt = mainline.stop_evidence?.halt ?? worker.task.halt
    if (!halt || !Number.isFinite(Date.parse(halt.halted_at))) return
    const observation = this.continuationObservations.get(worker.worker_id)
    const native = observation?.key === this.continuationObservationKey(worker) ? observation : undefined
    if (native?.stopUnverified) return
    const times = [halt.halted_at]
    if (mainline.stop_evidence?.execution_stopped_at) times.push(mainline.stop_evidence.execution_stopped_at)
    if (native?.stoppedAt) times.push(native.stoppedAt)
    const background = await this.deps.listWorkerBackground?.(worker.worker_id) ?? []
    if (background.some(entity => entity.status === 'running'
      || (entity.status === 'stalled' && !isEndedInterruptedAgent(entity)))) return
    const resolved = new Map<string, string>()
    const currentBackground = new Map(background.map(entity => [entity.entity_id, entity.ended_at]))
    for (const incarnation of worker.incarnations) {
      if (!isExecutableIncarnation(incarnation)) continue
      if (incarnation !== mainline && (incarnation.forked_from === undefined
        || (incarnation.ended_at && Date.parse(incarnation.ended_at) < Date.parse(mainline.started_at)))) continue
      const evidence = incarnation.stop_evidence
      if (evidence?.background_unverified) return
      if (incarnation.forked_from !== undefined) {
        const endedAt = evidence?.halt.halted_at ?? incarnation.ended_at
        if (!endedAt) return
        times.push(endedAt)
      }
      for (const entity of evidence?.background ?? []) {
        const endedAt = entity.ended_at ?? currentBackground.get(entity.entity_id)
        if (!endedAt) return
        resolved.set(entity.entity_id, endedAt)
      }
    }
    for (const entity of background) {
      if (!entity.ended_at) return
      resolved.set(entity.entity_id, entity.ended_at)
    }
    times.push(...resolved.values())
    if (times.some(time => !Number.isFinite(Date.parse(time)))) return
    const haltedAt = times.reduce((latest, time) => Date.parse(time) > Date.parse(latest) ? time : latest)
    const incarnations = worker.incarnations.map(incarnation => {
      if (!isExecutableIncarnation(incarnation) || !incarnation.stop_evidence) return incarnation
      const background = incarnation === mainline
        ? [...resolved].map(([entity_id, ended_at]) => ({ entity_id, ended_at }))
        : incarnation.stop_evidence.background.map(entity => ({ ...entity, ended_at: resolved.get(entity.entity_id) ?? entity.ended_at }))
      return { ...incarnation, stop_evidence: { ...incarnation.stop_evidence, background,
        ...(incarnation === mainline ? { execution_stopped_at: haltedAt } : {}),
      } }
    })
    return { halt: { ...halt, halted_at: haltedAt }, incarnations }
  }

  private async workerExecutionFact(worker: LedgerWorker, probe = false, hasRunningBg = this.deps.hasRunningBg): Promise<WorkerExecutionFact> {
    if (worker.task.status === 'queued') return 'running'
    if (this.hasPendingBgNotification(worker.worker_id)) return 'running'
    let unknown = false
    try {
      const queries = await this.queryReceiptStore.list(worker.worker_id)
      if (queries.some(receipt => receipt.state === 'starting' || receipt.state === 'running')) return 'running'
      if (queries.some(receipt => receipt.failure?.certainty === 'unknown')) unknown = true
      if ((await this.inputDeliveryStore.list(worker.worker_id)).some(receipt => receipt.state === 'pending')) unknown = true
      if (await hasRunningBg?.(worker.worker_id, 'all')) return 'running'
      if (worker.incarnations.some(incarnation => incarnation.state === 'running')) return 'running'
      const native = await this.nativeContinuationFact(worker, probe)
      if (native === 'running') return 'running'
      if (native === 'unknown' || this.continuationObservations.get(worker.worker_id)?.stopUnverified) unknown = true
    } catch { unknown = true }
    return executionState(false, unknown)
  }

  /** Shared idle review/candidate eviction must not observe or retire personal requests. */
  private async sharedManagerWorkers(
    managerKey: ManagerKey,
    options?: { readonly excludeClosed?: boolean },
  ): Promise<LedgerWorker[]> {
    const visible: LedgerWorker[] = []
    for (const worker of await this.deps.ledger.listWorkers(managerKey)) {
      if (options?.excludeClosed && worker.task.status === 'closed') continue
      try {
        const guard = this.deps.requestGuard?.()
        if (!guard) { if (!worker.origin.request) visible.push(worker); continue }
        const bound = await guard.load(worker.worker_id)
        if (!bound || bound.worker.origin.request!.execution_scope === 'group') visible.push(worker)
      } catch { /* Unverifiable request data cannot enter shared review. */ }
    }
    return visible
  }

  async reconcileContinuationCandidates(
    managerKey: ManagerKey,
    board: ManagerWorkboard,
    withCurrentBoard: (use: (current: ManagerWorkboard) => Promise<void>) => Promise<void> = use => use(board),
  ): Promise<void> {
    let processed = 0
    for (const snapshot of await this.deps.ledger.listWorkers(managerKey)) {
      // closed is irreversible; pending receipts have separate recovery paths.
      if (snapshot.task.status === 'closed') continue
      if (processed > 0 && processed % CANDIDATE_BATCH_SIZE === 0) {
        await new Promise<void>(resolve => setImmediate(resolve))
      }
      processed++
      const { worker_id } = snapshot
      const changed = await this.withLock(worker_id, async () => {
        const found = await this.deps.ledger.findWorker(worker_id)
        const worker = found?.worker
        if (!worker || worker.task.status === 'closed' || worker.task.status === 'queued') return
        const mainline = mainlineIncarnation(worker)
        if (!mainline || !isExecutableIncarnation(mainline)) return
        const operations = await this.controlOperationStore.list(worker_id)
        if (operations.some(operation => operation.kind === 'stop' && operation.status !== 'succeeded'
          && operation.incarnation_id === mainline.incarnation_id)) return
        const fact = await this.workerExecutionFact(worker, true)
        if (fact === 'unknown') return
        const status = fact === 'running' ? 'running' : 'halted'
        if (status === worker.task.status && (status === 'running' || !mainline.stop_evidence)) return
        let stop: Awaited<ReturnType<WorkerHarness['aggregateStopEvidence']>>
        try { stop = status === 'halted' ? await this.aggregateStopEvidence(worker) : undefined }
        catch { /* Unreadable execution evidence remains attention. */ }
        if (status === 'halted' && !stop) {
          this.continuationObservations.set(worker_id, { key: this.continuationObservationKey(worker), fact: 'unknown',
            runtimeFact: this.continuationObservations.get(worker_id)?.runtimeFact ?? 'unknown' })
          return
        }
        if (status === worker.task.status && JSON.stringify(stop?.halt) === JSON.stringify(worker.task.halt)
          && JSON.stringify(stop?.incarnations) === JSON.stringify(worker.incarnations)) return
        const preserved = status === 'running' && !mainline.stop_evidence && worker.task.halt
          ? await this.captureStopEvidence(worker_id, worker.task.halt) : undefined
        const now = this.deps.now()
        const updated = await this.deps.ledger.upsertWorker(managerKey, worker_id, previous => previous && ({
          ...previous,
          task: status === previous.task.status && stop ? { ...previous.task, halt: stop.halt }
            : applyStatusTransition(previous.task, status, { now, ...(status === 'halted' ? {
            halt: stop!.halt,
          } : {}) }),
          ...(stop ? { incarnations: stop.incarnations } : {}),
          ...(preserved ? { incarnations: patchIncarnationBySeq(previous.incarnations, mainline.impl, mainline.seq, { stop_evidence: preserved }) } : {}),
          updated_at: now,
        }))
        const observation = this.continuationObservations.get(worker_id)
        if (updated && observation) observation.key = this.continuationObservationKey(updated)
        return updated && status !== worker.task.status ? { seq: mainline.seq, status: updated.task.status } : undefined
      })
      if (changed) {
        const event = this.buildEvent(worker_id, changed.seq, 'state_changed', { source: 'execution_aggregate', to: changed.status, execution: await this.getWorkerExecutionObservation(worker_id) }, changed.status)
        await this.getEventLog(worker_id).append(event)
        // Autonomous reconciliation must not await the Manager episode it wakes.
        void Promise.resolve(this.deps.onEvent?.(event)).catch(error => console.error('[WorkerHarness] aggregate notification failed:', error))
      }
    }
    const workers = await this.sharedManagerWorkers(managerKey, { excludeClosed: true })
    const projects = await resolveWorkerProjects(workers, board)
    this.continuationProjects.set(managerKey, { scope: JSON.stringify(board.objectives), projects })
    const view = await this.workerView(workers, board, projects)
    for (const worker of view.excludedIdle) {
      try {
        await withCurrentBoard(async current => {
          // A changed scope is handled by its queued sweep, never by this stale snapshot.
          if (JSON.stringify(current) !== JSON.stringify(board)) return
          await this.retireWorkerForContinuation(worker.worker_id, current, { view, projects })
        })
      } catch (error) {
        console.error(`[WorkerHarness] continuation eviction failed for ${worker.worker_id}:`, error)
      }
    }
  }

  /**
   * P5 Task 4 additive:harness 亲历事件流全量读——protocol-agent-v3 §10.2 worker trace 的
   * **第一层**信息源(`events.jsonl`),供 §8.3 `get_worker_trace` 使用。事件流本来就只经
   * `getEventLog` 这一个入口访问(带实例缓存),对外只补一个只读出口,不让调用方自己按
   * `workersDir` 拼路径另建 `WorkerEventLog`——那会让"事件流文件在哪"出现第二处真相。
   */
  async readWorkerEvents(workerId: string): Promise<HistoricalHarnessEvent[]> {
    return this.getEventLog(workerId).readAll()
  }

  /**
   * Trace projection may expose only the receipt's bounded preview, never the
   * original Manager input retained in the in-memory inbox item.
   */
  async getInputDeliveryPreviews(workerId: string): Promise<Map<string, string>> {
    return new Map(
      (await this.inputDeliveryStore.list(workerId)).map((receipt) => [receipt.delivery_id, receipt.text_preview]),
    )
  }

  /** Restart recovery is fail-closed: pending input is never replayed. */
  async reconcileInputDeliveriesOnStartup(): Promise<void> {
    for (const receipt of await this.inputDeliveryStore.listPendingDeliveries()) {
      this.inputDeliveryControllers.get(receipt.delivery_id)?.abort()
      this.inputDeliveryControllers.delete(receipt.delivery_id)
      await this.getInbox(receipt.worker_id).cancelDelivery(receipt.delivery_id)
      const failure: InputDeliveryFailure = {
        reason_code: 'confirmation_lost_after_restart',
        reason: 'Agent restarted before input acceptance could be confirmed',
        certainty: 'unknown',
      }
      await this.settlePendingInputFailure(receipt, failure)
    }
    // Manager checkpoint recovery is released only after startup reconciliation settles.
    void this.deliverInputOperationNotifications().catch((error) => {
      console.error('[WorkerHarness] startup input notification delivery failed:', error)
    })
  }

  /** Restart recovery never re-runs a side query; every in-flight receipt becomes explicit unknown. */
  async reconcileQueryReceiptsOnStartup(): Promise<void> {
    for (const receipt of await this.queryReceiptStore.listInFlight()) {
      const found = await this.deps.ledger.findWorker(receipt.worker_id)
      const incarnation = found?.worker.incarnations.find((item) => item.query_id === receipt.query_id)

      if (incarnation?.state === 'exited' && incarnation.ended_reason === 'completed') {
        if (receipt.state === 'starting') {
          await this.queryReceiptStore.markRunning(
            receipt.worker_id,
            receipt.query_id,
            incarnation.seq,
            this.deps.now(),
          )
        }
        await this.queryReceiptStore.settleCompleted(
          receipt.worker_id,
          receipt.query_id,
          this.deps.now(),
        )
        await this.appendAuditEvent(receipt.worker_id, incarnation.seq, 'query_completed', {
          query_id: receipt.query_id,
          fork_seq: incarnation.seq,
        })
        continue
      }

      const executionWasEstablished = receipt.state === 'running' || incarnation !== undefined
      const executionEnded = incarnation?.state === 'exited'
      let failure: QueryFailure
      if (executionEnded) {
        failure = {
          reason_code: 'query_execution_failed',
          reason: incarnation.ended_reason
            ? `query fork exited with reason '${incarnation.ended_reason}'`
            : 'query fork exited without a completion reason',
          phase: 'execution',
          certainty: 'failed',
        }
      } else if (executionWasEstablished) {
        failure = {
          reason_code: 'query_execution_lost_after_restart',
          reason: 'Agent restarted before query execution completion could be confirmed',
          phase: 'execution',
          certainty: 'unknown',
        }
      } else {
        failure = {
          reason_code: 'fork_establishment_lost_after_restart',
          reason: 'Agent restarted before fork establishment could be confirmed',
          phase: 'establishment',
          certainty: 'unknown',
        }
      }
      await this.queryReceiptStore.settleFailed(
        receipt.worker_id,
        receipt.query_id,
        failure,
        this.deps.now(),
      )
      await this.appendAuditEvent(
        receipt.worker_id,
        incarnation?.seq ?? 0,
        'query_failed',
        {
          query_id: receipt.query_id,
          ...(incarnation ? { fork_seq: incarnation.seq } : {}),
          ...failure,
        },
      )
      if (incarnation && incarnation.state !== 'exited' && isExecutableIncarnation(incarnation)) {
        const adapter = this.deps.adapters.get(incarnation.impl)
        if (adapter) {
          try {
            await adapter.kill(handleForIncarnation(receipt.worker_id, incarnation))
          } catch (error) {
            console.error(`[WorkerHarness] failed to stop recovered query ${receipt.query_id}:`, error)
          }
        }
      }
    }
    void this.deliverQueryOperationNotifications().catch((error) => {
      console.error('[WorkerHarness] startup query notification delivery failed:', error)
    })
  }

  /** Replay durable wake obligations and establish a no-notification baseline for unobserved live sessions. */
  async reconcileNativeActivityOnStartup(): Promise<void> {
    const all = await this.deps.ledger.listAllWorkers()
    const { targets } = await this.startupReconcileTargets(all)
    for (const { worker } of targets) {
      for (const incarnation of worker.incarnations) {
        if (!isExecutableIncarnation(incarnation) || incarnation.state === 'exited') continue
        try {
          await this.collectNativeActivity({
            worker_id: worker.worker_id,
            incarnation_id: incarnation.incarnation_id,
            seq: incarnation.seq,
            impl: incarnation.impl,
            session_ref: incarnation.session_ref,
            ...(incarnation.query_id ? { query_id: incarnation.query_id } : {}),
          }, true)
        } catch (error) {
          console.error(`[WorkerHarness] native activity reconciliation failed for ${worker.worker_id}#${incarnation.seq}:`, error)
        }
      }
      try {
        await this.nativeActivityStore.armQuietSupervision(worker.worker_id, this.deps.now())
      } catch (error) {
        console.error(`[WorkerHarness] quiet supervision arming failed for ${worker.worker_id}:`, error)
      }
      // Delivery may await this Manager's resume gate; it must not hold that gate closed.
      void this.deliverNativeActivityNotifications(worker.worker_id).catch((error) => {
        console.error(`[WorkerHarness] native activity notification reconciliation failed for ${worker.worker_id}:`, error)
      })
    }
  }

  /** A crash after operation admission cannot be retried blindly; reconcile rechecks active operations. */
  async reconcileControlOperationsOnStartup(
    allWorkers?: ReadonlyArray<{ managerKey: ManagerKey; worker: LedgerWorker }>,
  ): Promise<void> {
    await this.reconcileControlOperations(allWorkers ?? await this.deps.ledger.listAllWorkers())
  }

  private async reconcileControlOperations(
    allWorkers: ReadonlyArray<{ managerKey: ManagerKey; worker: LedgerWorker }>,
  ): Promise<boolean> {
    let handled = false
    for (const { worker } of allWorkers) {
      try {
        for (const operation of await this.controlOperationStore.active(worker.worker_id)) {
          handled = true
          try {
            await this.verifyControlOperation(operation)
          } catch (error) {
            console.error(`[WorkerHarness] control operation reconciliation failed for ${operation.operation_id}:`, error)
          }
        }
      } catch (error) {
        console.error(`[WorkerHarness] control operation reconciliation failed for ${worker.worker_id}:`, error)
      }
      let pendingCount = 0
      try {
        pendingCount = (await this.controlOperationStore.pendingNotifications(worker.worker_id)).length
      } catch (error) {
        console.error(`[WorkerHarness] control operation notification reconciliation failed for ${worker.worker_id}:`, error)
        continue
      }
      if (pendingCount === 0) continue
      handled = true
      const delivery = this.deliverControlOperationNotifications(worker.worker_id).catch((error) => {
        console.error(`[WorkerHarness] control operation notification reconciliation failed for ${worker.worker_id}:`, error)
      })
      if (!this.deps.onOperationNotification) await delivery
    }
    return handled
  }

  private async reconcileInputDeliveryOperations(): Promise<boolean> {
    let handled = false
    const nowMs = Date.now()
    for (const receipt of await this.inputDeliveryStore.listPendingDeliveries()) {
      if (Date.parse(receipt.deadline_at) > nowMs) continue
      handled = true
      this.inputDeliveryControllers.get(receipt.delivery_id)?.abort()
      const cancellation = await this.getInbox(receipt.worker_id).cancelDelivery(receipt.delivery_id)
      // `not_found` can mean a late adapter acceptance whose settlement has not reached the
      // receipt store yet. Only removing an item from the queue proves no input side effect.
      const safelyWithdrawn = cancellation === 'cancelled'
      const failure: InputDeliveryFailure = safelyWithdrawn
        ? {
            reason_code: 'input_surface_timeout',
            reason: 'input did not reach a safe input surface before the 120 second deadline',
            certainty: 'not_delivered',
          }
        : {
            reason_code: 'submission_unconfirmed_timeout',
            reason: 'input acceptance could not be confirmed before the 120 second deadline',
            certainty: 'unknown',
          }
      this.inputDeliveryControllers.delete(receipt.delivery_id)
      await this.settlePendingInputFailure(receipt, failure)
    }
    if (await this.deliverInputOperationNotifications()) handled = true
    return handled
  }

  private async settlePendingInputFailure(
    receipt: WorkerInputDeliveryReceipt,
    failure: InputDeliveryFailure,
    managerContextDelivered = false,
  ): Promise<WorkerInputDeliveryReceipt> {
    const result = await this.inputDeliveryStore.settleFailed(
      receipt.worker_id,
      receipt.delivery_id,
      failure,
      this.deps.now(),
    )
    let settled = result.receipt
    if (managerContextDelivered && settled.manager_notification.status === 'pending') {
      settled = await this.inputDeliveryStore.markNotificationConsumed(
        receipt.worker_id,
        receipt.delivery_id,
        this.deps.now(),
      )
    }
    if (!result.transitioned) return settled
    const found = await this.deps.ledger.findWorker(receipt.worker_id)
    const seq = found ? requireMainlineIncarnation(found.worker).seq : 0
    if (!settled.failure) throw new Error(`failed delivery ${receipt.delivery_id} has no failure detail`)
    await this.appendAuditEvent(receipt.worker_id, seq, 'input_delivery_failed', {
      delivery_id: receipt.delivery_id,
      ...settled.failure,
    })
    return settled
  }

  private async deliverInputOperationNotifications(): Promise<boolean> {
    if (!this.deps.onOperationNotification) return false
    const pending = await this.inputDeliveryStore.listPendingNotifications()
    if (pending.length === 0) return false
    for (const receipt of pending) {
      const found = await this.deps.ledger.findWorker(receipt.worker_id)
      const seq = found ? requireMainlineIncarnation(found.worker).seq : 0
      const event = this.buildEvent(
        receipt.worker_id,
        seq,
        receipt.state === 'delivered' ? 'input_sent' : 'input_delivery_failed',
        {
          delivery_id: receipt.delivery_id,
          text_preview: receipt.text_preview,
          ...(receipt.failure ?? {}),
          text: renderInputDeliveryNotification(receipt),
        },
      )
      try {
        const delivery = await this.deps.onOperationNotification(receipt.manager_key, event)
        if (delivery?.consumed === true) {
          await this.inputDeliveryStore.markNotificationConsumed(
            receipt.worker_id,
            receipt.delivery_id,
            this.deps.now(),
          )
        }
      } catch (error) {
        console.error(
          `[WorkerHarness] input delivery notification failed for ${receipt.delivery_id}:`,
          error,
        )
      }
    }
    return true
  }

  private async deliverQueryOperationNotifications(): Promise<boolean> {
    if (!this.deps.onOperationNotification) return false
    const pending = await this.queryReceiptStore.listPendingNotifications()
    if (pending.length === 0) return false
    const workerIds = [...new Set(pending.map((receipt) => receipt.worker_id))]
    await Promise.all(workerIds.map((workerId) => this.deliverQueryOperationNotificationForWorker(workerId)))
    return true
  }

  private async deliverQueryOperationNotificationForWorker(workerId: string): Promise<void> {
    const notify = this.deps.onOperationNotification
    if (!notify) return
    const mutex = this.queryNotificationMutexes.get(workerId) ?? new AsyncMutex()
    this.queryNotificationMutexes.set(workerId, mutex)
    await mutex.run(async () => {
      // A sweep and the immediate terminal path can observe the same pending snapshot. Re-read
      // under the per-worker notification mutex so a consumed receipt is never routed twice.
      const candidates = (await this.queryReceiptStore.list(workerId)).filter((receipt) =>
        (receipt.state === 'completed' || receipt.state === 'failed') &&
        receipt.manager_notification.status === 'pending')
      for (const candidate of candidates) {
        const receipt = await this.queryReceiptStore.get(candidate.worker_id, candidate.query_id)
        if (!receipt ||
          (receipt.state !== 'completed' && receipt.state !== 'failed') ||
          receipt.manager_notification.status !== 'pending') continue

        const event = this.buildEvent(
          receipt.worker_id,
          receipt.fork_seq ?? 0,
          receipt.state === 'completed' ? 'query_completed' : 'query_failed',
          {
            query_id: receipt.query_id,
            ...(receipt.fork_seq === undefined ? {} : { fork_seq: receipt.fork_seq }),
            question_preview: receipt.question_preview,
            ...(receipt.failure ?? {}),
            text: renderQueryNotification(receipt),
          },
        )
        try {
          const delivery = await notify(receipt.manager_key, event)
          if (delivery?.consumed === true) {
            await this.queryReceiptStore.markNotificationConsumed(
              receipt.worker_id,
              receipt.query_id,
              this.deps.now(),
            )
          }
        } catch (error) {
          console.error(`[WorkerHarness] query notification failed for ${receipt.query_id}:`, error)
        }
      }
    })
  }

  /** A transient settlement write must not leave a synchronous query receipt starting forever. */
  private async reconcileQueryEstablishmentOperations(): Promise<boolean> {
    let handled = false
    const nowMs = Date.parse(this.deps.now())
    for (const receipt of await this.queryReceiptStore.listInFlight()) {
      if (receipt.state !== 'starting' || Date.parse(receipt.establishment_deadline_at) > nowMs) continue
      handled = true
      const failure: QueryFailure = {
        reason_code: 'fork_establishment_timeout',
        reason: 'fork establishment could not be committed before the 30 second deadline',
        phase: 'establishment',
        certainty: 'unknown',
      }
      try {
        await this.queryReceiptStore.settleFailed(
          receipt.worker_id,
          receipt.query_id,
          failure,
          this.deps.now(),
        )
      } catch (error) {
        const current = await this.queryReceiptStore.get(receipt.worker_id, receipt.query_id)
        if (current?.state === 'completed' || current?.state === 'failed') continue
        throw error
      }
      const found = await this.deps.ledger.findWorker(receipt.worker_id)
      const incarnation = found?.worker.incarnations.find((item) => item.query_id === receipt.query_id)
      await this.appendAuditEvent(receipt.worker_id, incarnation?.seq ?? 0, 'query_failed', {
        query_id: receipt.query_id,
        ...(incarnation ? { fork_seq: incarnation.seq } : {}),
        ...failure,
      })
      if (incarnation && incarnation.state !== 'exited' && isExecutableIncarnation(incarnation)) {
        const adapter = this.deps.adapters.get(incarnation.impl)
        if (adapter) {
          try {
            await adapter.kill(handleForIncarnation(receipt.worker_id, incarnation))
          } catch (error) {
            console.error(`[WorkerHarness] failed to stop expired query ${receipt.query_id}:`, error)
          }
        }
      }
    }
    return handled
  }

  /**
   * 启动恢复目标。idle/halted builtin 在没有 pending 责任时不探测、不 rehydrate：
   * 它们没有可恢复的执行载体，逐个 state()/rehydrate 只会放大冷启动成本。
   * 非 builtin 的 tmux/CLI 化身仍按契约探活；pending 责任由各自 store 定点识别。
   */
  private async startupReconcileTargets(all: ReadonlyArray<{ managerKey: ManagerKey; worker: LedgerWorker }>): Promise<{
    targets: Array<{ managerKey: ManagerKey; worker: LedgerWorker }>
    skipped: string[]
  }> {
    const pending = new Set<string>([
      ...(await this.inputDeliveryStore.listPendingDeliveries()).map(receipt => receipt.worker_id),
      ...(await this.queryReceiptStore.listInFlight()).map(receipt => receipt.worker_id),
    ])
    const targets: Array<{ managerKey: ManagerKey; worker: LedgerWorker }> = [], skipped: string[] = []
    for (const entry of all) {
      if (isTerminalStatus(entry.worker.task.status)) continue
      if (this.isStartupReconcileTarget(entry.worker, pending)) { targets.push(entry); continue }
      const controls = await this.controlOperationStore.active(entry.worker.worker_id)
      const native = await this.nativeActivityStore.pending(entry.worker.worker_id)
      if (controls.length || native.length) targets.push(entry)
      else skipped.push(entry.worker.worker_id)
    }
    return { targets, skipped }
  }

  private isStartupReconcileTarget(worker: LedgerWorker, pending: ReadonlySet<string>): boolean {
    if (worker.task.status === 'running') return true
    const mainline = worker.incarnations.filter(incarnation => incarnation.forked_from === undefined).at(-1)
    if (mainline?.state === 'running') return true
    if (mainline && mainline.impl !== 'builtin') return true
    if (worker.recovery_notices?.some(notice => notice.status === 'pending')) return true
    return pending.has(worker.worker_id)
  }

  /**
   * 崩溃恢复对账(protocol-agent-v3 §12,替代 admin 的一刀切自愈)。agent 进程重启后调用
   * 一次:巡检台账里所有非终态 worker 的主线化身,凭 adapter.state() 判定它到底是"进程
   * 没了、化身也没了"(判死)还是"化身独立于 agent 进程,可能还活着"(如 tmux worker),
   * 而不是像旧 admin 那样把所有非终态任务一律判死。
   *
   * 与 BuiltinWorkerAdapter.scanOrphans(P1)的关系——互补而非替代:scanOrphans 是
   * builtin 自己的 adapter 内部动作,修的是它自己 dataDir 下 meta-<seq>.json 这份"进程内
   * 存活状态由本进程独占计算"的私有真相(builtin 的执行就是本进程内的 runEngine burst,
   * 进程重启即等价于 burst 消失,重启前仍是 running 的 meta 就是孤儿,必须先纠正);本方法
   * 修的是台账(跨三种 impl 的公共真相源)。两者都要跑,顺序上 scanOrphans 必须先于本方法:
   * 本方法调用 adapter.state() 时,builtin 的 state() 在无常驻内存 instance 时直接回落读
   * meta-<seq>.json(见 BuiltinWorkerAdapter.state 实现),若 scanOrphans 没有先跑,孤儿
   * meta 仍标着 'running',本方法会把它误判进"revived"分支。scanOrphans 的调用时机是
   * "本进程任何 adapter 实例开始活动前"(其自身文档要求),比 harness 构造还早——harness
   * 拿不到、也不该拿到某个具体 adapter(如 builtin)的私有 dataDir(HarnessDeps 只有
   * workersDir,是 harness 自己的 events/output 目录,与各 adapter 的私有 dataDir 是两个
   * 目录),因此不在本方法内部调用 scanOrphans,调用顺序由 P4/bootstrap 层保证(先
   * `BuiltinWorkerAdapter.scanOrphans(dataDir)`,adapter 塞进 `adapters` Map 之后,再调
   * `harness.reconcileOnStartup()`)。claude-code/codex 不需要等价的孤儿扫描——它们的
   * `state()`(经 ensureRuntime,四轮 review 收拢)在无常驻 runtime 时会先做一次真实 tmux
   * isAlive 探测再重建,不像 builtin 那样单纯回落读可能过期的 meta 文件。
   *
   * 判定规则(逐 worker 独立判定,整轮不持有任何全局锁——只在每个 worker 自己的
   * per-worker 临界区内完成"读台账→判adapter.state()→提交"):
   * - 台账已是终态:跳过,归 unchanged(幂等:重复调用不会把上一轮已经判死的 worker 再判一次)。
   * - 主线化身的 impl 没有对应 adapter 注册(实现被禁用/未安装):判死。
   * - `adapter.state(handle)` 抛错:视为不可判定,判死;错误信息记进事件 detail,不让
   *   这次异常中断整轮对账(逐 worker try/catch,配合 Promise.allSettled 兜底任何未预料
   *   到的同步/异步异常,一个 worker 出问题不影响其它 worker 被处理)。
   * - 返回 `exited`:台账仍非终态却已经不在跑了,判死,ended_reason='crashed'。
   * - 返回 `running`/`idle`:台账保持(不判死)——tmux worker 独立于 agent 进程,重启后
   *   往往仍活着;存活分支不用观察值覆盖台账状态(agent 停机期间 CLI 可能又推进了,冷
   *   探测看到的是滞后控制态,spec `2026-08-28-startup-reconcile-fast-probe`),只修复
   *   "台账化身已标 exited 而探测判活"的内部矛盾并发 state_changed
   *   (detail.source='reconcile',与被动回调路径区分);归 revived。
   */

  async reconcileOnStartup(): Promise<ReconcileReport> {
    const revived: string[] = []
    const failed: string[] = []
    const unchanged: string[] = []

    const all = await this.deps.ledger.listAllWorkers()
    const { targets, skipped } = await this.startupReconcileTargets(all)
    if (this.deps.personalTasks) {
      for (const { worker } of targets) {
        if (mainlineIncarnation(worker)?.state === 'running') this.deps.personalTasks.observe(worker.worker_id, true)
      }
    }
    if (skipped.length) console.log(`[WorkerHarness] startup reconcile targets=${targets.length} skipped=${skipped.length} (idle/halted builtin without pending responsibility)`)
    // 报告的 unchanged 桶按 brief 定义包含"终态"(不只是"无需动作但仍被判定过的非终态
    // worker")——已终态的 worker 在这里直接归档,不进 Promise.allSettled 那批,不占用
    // per-worker 锁、不调用 adapter.state()(即使重复调用 reconcileOnStartup,已判死过的
    // worker 从第二次起也是在这一步就被截住,不会再走到 reconcileOneWorker)。
    unchanged.push(...all.filter(({ worker }) => isTerminalStatus(worker.task.status)).map(({ worker }) => worker.worker_id))
    unchanged.push(...skipped)

    const settled: Array<PromiseSettledResult<'revived' | 'failed' | 'unchanged'>> = []
    for (let start = 0; start < targets.length; start += WORKER_SWEEP_CONCURRENCY) {
      const batch = targets.slice(start, start + WORKER_SWEEP_CONCURRENCY)
      settled.push(...await Promise.allSettled(
        batch.map(({ managerKey, worker }) => this.reconcileOneWorker(managerKey, worker.worker_id)),
      ))
    }

    settled.forEach((result, i) => {
      const workerId = targets[i].worker.worker_id
      if (result.status === 'fulfilled') {
        ;(result.value === 'revived' ? revived : result.value === 'failed' ? failed : unchanged).push(workerId)
      } else {
        // reconcileOneWorker 内部已经把 adapter.state() 的异常兜底成 'failed' 分类并落盘,
        // 这里兜的是更意外的情形(如 ledger 写盘失败)——记日志,报告里仍归 failed,不让
        // 一个 worker 的意外异常掐断整轮 Promise.allSettled 之外的收尾逻辑。
        console.error(`[WorkerHarness] reconcileOnStartup: unexpected error reconciling ${workerId}:`, result.reason)
        failed.push(workerId)
      }
    })

    return { revived, failed, unchanged }
  }

  /**
   * Startup calls this only after the existing carrier/input/query/control/bg-shell reconciliation
   * has opened the Manager route. Historical crashed workers without a persisted notice are never
   * inferred here.
   */
  async reconcileRecoveryNoticesOnStartup(): Promise<void> {
    await this.deliverRecoveryNotices()
  }

  /** Stops scheduled recovery routes while retaining pending ledger facts for the next process. */
  stopRecoveryNoticeDelivery(): void {
    this.recoveryNoticeDeliveryStopped = true
    if (this.recoveryNoticeTimer) {
      clearTimeout(this.recoveryNoticeTimer)
      this.recoveryNoticeTimer = undefined
    }
  }

  private async deliverRecoveryNotices(): Promise<void> {
    if (this.recoveryNoticeDeliveryStopped || this.deps.isClosing?.() || !this.deps.onOperationNotification) return
    if (this.recoveryNoticeDrainInFlight) return
    this.recoveryNoticeDrainInFlight = true
    try {
      const now = this.deps.now()
      const nowMs = Date.parse(now)
      const due = (await this.deps.ledger.listAllWorkers()).flatMap(({ worker }) =>
        (worker.recovery_notices ?? [])
          .filter((notice) => notice.status === 'pending' &&
            (notice.retry_after_at === undefined || Date.parse(notice.retry_after_at) <= nowMs))
          .map((notice) => ({ worker_id: worker.worker_id, notice_id: notice.notice_id })),
      )
      for (const item of due) {
        try {
          await this.deliverRecoveryNotice(item.worker_id, item.notice_id)
        } catch (error) {
          console.error(`[WorkerHarness] recovery notice settlement failed for ${item.worker_id}/${item.notice_id}:`, error)
        }
      }
    } finally {
      this.recoveryNoticeDrainInFlight = false
      await this.armRecoveryNoticeTimer()
    }
  }

  private async deliverRecoveryNotice(workerId: string, noticeId: string): Promise<void> {
    const mutex = this.recoveryNoticeNotificationMutexes.get(workerId) ?? new AsyncMutex()
    this.recoveryNoticeNotificationMutexes.set(workerId, mutex)
    await mutex.run(async () => {
      const prepared = await this.withLock(workerId, async () => {
        const found = await this.deps.ledger.findWorker(workerId)
        const notice = found?.worker.recovery_notices?.find((item) => item.notice_id === noticeId)
        if (!found || !notice || notice.status !== 'pending' || !recoveryNoticeDue(notice, this.deps.now())) return undefined
        // 投递前校验（协议 §5.5.3）：只有 task 仍为 crash 停摆才值得唤醒。Manager 的处置
        // 动作（续办回 running / 交接 / 停止落 closed）本身即视为已消费——直接标 consumed，
        // 不拿过期事实新开 episode。
        const task = found.worker.task
        const mainline = mainlineIncarnation(found.worker)
        if (task.status === 'closed' || (mainline && (
          (mainline.incarnation_id && mainline.incarnation_id !== notice.incarnation_id)
          || mainline.state === 'running' || mainline.state === 'idle'))) {
          await this.markRecoveryNoticeConsumed(found.managerKey, workerId, noticeId)
          return undefined
        }
        // The same crashed carrier has not been handled merely because its aggregate task says running.
        // Keep inconsistent or unsettled facts pending and use the existing delivery backoff.
        if (!mainline || mainline.state !== 'exited' || mainline.ended_reason !== 'crashed'
          || task.status !== 'halted' || task.halt?.halt_reason !== 'crashed') {
          return { managerKey: found.managerKey, event: undefined }
        }
        const incarnation = found.worker.incarnations.find((item) => item.incarnation_id === notice.incarnation_id)
        if (!incarnation || !isExecutableIncarnation(incarnation)) return undefined
        return {
          managerKey: found.managerKey,
          // 携带投递时落账后的 task_status：这条通知是一次崩溃对 manager 的唯一唤醒，
          // 唤醒面的 state_changed(crashed)/exited 已降审计，halted 只能由它送达。
          event: this.buildEvent(workerId, incarnation.seq, 'worker_recovery_required', {
            notice_id: notice.notice_id,
            incarnation_id: notice.incarnation_id,
            text: '[crabot] worker 的执行载体在重启后确认已中断。请先读取 worker 状态和必要的原生会话活动，再决定继续、交接、汇报或停止。',
          }, task.status),
        }
      })
      if (!prepared) return
      if (this.recoveryNoticeDeliveryStopped || this.deps.isClosing?.()) return

      let consumed = false
      try {
        if (prepared.event) consumed = (await this.deps.onOperationNotification?.(prepared.managerKey, prepared.event))?.consumed === true
      } catch (error) {
        console.error(`[WorkerHarness] recovery notice delivery failed for ${workerId}/${noticeId}:`, error)
      }

      if (consumed) {
        await this.withLock(workerId, async () => {
          // A route that overlapped shutdown has no durable consumption confirmation. Keep the
          // notice untouched so the next process can route it again after its gate opens.
          if (this.recoveryNoticeDeliveryStopped || this.deps.isClosing?.()) return
          await this.markRecoveryNoticeConsumed(prepared.managerKey, workerId, noticeId)
        })
        return
      }
      await this.withLock(workerId, async () => {
        if (this.recoveryNoticeDeliveryStopped || this.deps.isClosing?.()) return
        const now = this.deps.now()
        await this.deps.ledger.upsertWorker(prepared.managerKey, workerId, (prev) => {
          if (!prev) return undefined
          const notices = prev.recovery_notices ?? []
          const index = notices.findIndex((item) => item.notice_id === noticeId)
          const current = index < 0 ? undefined : notices[index]
          if (!current || current.status !== 'pending') return prev
          const next = [...notices]
          next[index] = {
            ...current,
            attempts: current.attempts + 1,
            retry_after_at: plusMs(now, recoveryNoticeRetryDelayMs(current.attempts + 1)),
          }
          return { ...prev, recovery_notices: next, updated_at: now }
        })
      })
    })
  }

  /** 把 pending 恢复通知标为已消费（manager 处置过 / episode 确认消费两种入口共用）。 */
  private async markRecoveryNoticeConsumed(managerKey: ManagerKey, workerId: string, noticeId: string): Promise<void> {
    const now = this.deps.now()
    await this.deps.ledger.upsertWorker(managerKey, workerId, (prev) => {
      if (!prev) return undefined
      const notices = prev.recovery_notices ?? []
      const index = notices.findIndex((item) => item.notice_id === noticeId)
      const current = index < 0 ? undefined : notices[index]
      if (!current || current.status !== 'pending') return prev
      const next = [...notices]
      next[index] = { ...current, status: 'consumed', consumed_at: now, retry_after_at: undefined }
      return { ...prev, recovery_notices: next, updated_at: now }
    })
  }

  private async armRecoveryNoticeTimer(): Promise<void> {
    if (this.recoveryNoticeDeliveryStopped || this.deps.isClosing?.() || !this.deps.onOperationNotification) return
    let earliest: number | undefined
    const now = Date.parse(this.deps.now())
    for (const { worker } of await this.deps.ledger.listAllWorkers()) {
      for (const notice of worker.recovery_notices ?? []) {
        if (notice.status !== 'pending') continue
        const dueAt = notice.retry_after_at === undefined ? now : Date.parse(notice.retry_after_at)
        if (!Number.isFinite(dueAt)) continue
        earliest = earliest === undefined ? dueAt : Math.min(earliest, dueAt)
      }
    }
    if (earliest === undefined) return
    if (this.recoveryNoticeTimer) clearTimeout(this.recoveryNoticeTimer)
    this.recoveryNoticeTimer = setTimeout(() => {
      this.recoveryNoticeTimer = undefined
      void this.deliverRecoveryNotices().catch((error) => {
        console.error('[WorkerHarness] recovery notice delivery sweep failed:', error)
      })
    }, Math.max(0, earliest - now))
    this.recoveryNoticeTimer.unref?.()
  }

  /**
   * 启动 / 停止周期性的活性巡检(protocol-agent-v3 §6.3 第 3 条的兜底)。
   *
   * 装配层(`unified-agent.ts`)在启动对账之后开、停机时关。`unref()`:巡检是后台兜底,
   * 不该成为让进程赖着不退的理由。
   *
   * **`stop` 之后拒绝再 `start`**(PR #75 review):装配层是在启动对账的 `.finally` 里开的,
   * 而那条链**不被 await**、台账非空时耗时不可控。若 `onStop` 赶在对账仍在途时执行,
   * `stopLivenessSweep()` 会先跑(此时 timer 还没建,是个 no-op),随后对账收尾的 `.finally`
   * 又把 timer 建起来——巡检在模块已经停止之后被启动。timer 已 `unref()`,但只要进程还活着,
   * 就存在"停机后仍向 manager 发起唤醒(即 LLM 调用)"的窗口。一个标志位堵死它。
   * 停机是终态,没有"停完再开"的合法场景,所以标志不提供复位。
   */
  startLivenessSweep(intervalMs: number = LIVENESS_SWEEP_INTERVAL_MS): void {
    if (this.sweepStopped || this.sweepTimer) return
    this.sweepTimer = setInterval(() => {
      void this.sweepLiveness().catch((err) => {
        console.error('[WorkerHarness] sweepLiveness failed:', err)
      })
    }, intervalMs)
    this.sweepTimer.unref?.()
  }

  stopLivenessSweep(): void {
    this.sweepStopped = true
    if (!this.sweepTimer) return
    clearInterval(this.sweepTimer)
    this.sweepTimer = undefined
  }

  /**
   * 一轮活性巡检:找出"进程还活着、台账还写着 running、却已经很久不产生任何输出"的化身,
   * 唤醒它的监护 manager 并附上现场(protocol-agent-v3 §6.3 第 3 条,
   * spec `2026-08-05-worker-liveness-sweep-design.md`)。
   *
   * 之所以需要这一层:三种 adapter 的 `state()` 返回 `running` 都是 else 兜底,不是正证 ——
   * 它在语义上区分不了"在干活"与"卡住了";`isAlive`、台账 `updated_at` 同样零区分力。
   * 唯一有区分力的信号是**任务/执行进展**,由可选契约方法 `lastActivityAt` 提供;
   * pane output 只用于首次告警时给 manager 看现场。
   *
   * 四条纪律:
   *
   * 1. **不写台账、不改化身状态,只发一条唤醒事件**。harness 单方面把台账写成 idle,下一次
   *    `syncState` 会把它翻回 running(adapter 才是化身状态的权威)——那是 #70 review 抓到的
   *    "idle 不粘"。而且判断语义(干完了 / 等输入 / 卡住)与决策的责任完全在 manager 侧(§4.3),
   *    巡检只负责让 manager 知道;
   * 2. **不做实现特判**。不实现 `lastActivityAt` 的 adapter 天然被跳过;三种内置实现
   *    都已提供信号,未来实现若无法建立可靠进展基线才可选择不实现。
   * 3. **只看主线化身**(`forked_from` 为空,与 §5.3 判定主线化身的规则同源)。cc 的 fork
   *    是无头 `claude -p` 侧问,整个执行期可能零输出,拿它当停摆就是纯误报;
   * 4. **同一次停摆只发一份首报**,之后的重试是**带退避的、不重复首报**。展开说:
   *    - 成功被消费 ⇒ 不再打扰;`lastActivityAt` 前进 ⇒ 清标记,下次停摆算新的一次;
   *    - 上一次唤醒没被 manager 消费(episode 失败,`consumedEvents !== true`)⇒ 允许重试。
   *      **重试是必须的**:episode 失败时 `ManagerLoop` 把正文整体推回 mailbox,而 mailbox
   *      只是**被动缓冲**——全仓没有任何周期性投递者(`maybeSelfWake` 只在成功后自唤醒,
   *      `evictIdle` 是回收器且无调用方),停摆 worker 按定义又不再产生事件、带不来下一次
   *      唤醒。**重试的价值不在于再送一份正文,而在于它本身就是那个 drain 触发器。**
   *    - 因此重试**不重复首报**(见 `describeLivenessRetry`):首报已在 mailbox 里,再送只会
   *      让它堆叠;并且**按 `retryDelayMs` 退避**(1×T → 2×T → 4×T 封顶),避免把
   *      `maybeSelfWake` 明确拒绝过的"失败→立刻重试"热循环换个地方重演。
   *    这三条都是 PR #75 review 的修正,推翻过程见 spec 决策 4。
   *
   * 重入保护:一次唤醒是一整个 manager episode(可能几分钟),定时器到点时上一轮可能还没走完,
   * 直接跳过这一轮——已报标记会让下一轮不重复唤醒同一个化身。
   */
  async sweepLiveness(): Promise<void> {
    if (this.sweepInFlight) return
    this.sweepInFlight = true
    try {
      let ledgerMayHaveChanged = false
      if (await this.reconcileInputDeliveryOperations()) ledgerMayHaveChanged = true
      if (await this.reconcileQueryEstablishmentOperations()) ledgerMayHaveChanged = true
      if (await this.deliverQueryOperationNotifications()) ledgerMayHaveChanged = true
      const allWorkers = await this.deps.ledger.listAllWorkers()
      if (await this.reconcileControlOperations(allWorkers)) ledgerMayHaveChanged = true
      const managerKeys = [...new Set(allWorkers.map((entry) => entry.managerKey))]
      await this.deps.onContinuationSweep?.(managerKeys)
      for (const { worker } of allWorkers) {
        if (isTerminalStatus(worker.task.status)) continue
        for (const incarnation of worker.incarnations) {
          if (!isExecutableIncarnation(incarnation) || incarnation.state === 'exited') continue
          if (incarnation.impl !== 'claude-code' && incarnation.impl !== 'codex') continue
          try {
            await this.collectNativeActivity(handleForIncarnation(worker.worker_id, incarnation))
          } catch (error) {
            console.error(`[WorkerHarness] native activity sweep reconciliation failed for ${worker.worker_id}#${incarnation.seq}:`, error)
          }
        }
      }
      for (let index = 0; index < allWorkers.length; index++) {
        if (index > 0 && index % 16 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
        if (!this.deps.onOperationNotification) continue
        const workerId = allWorkers[index].worker.worker_id
        if ((await this.nativeActivityStore.due(workerId, this.deps.now())).length === 0) continue
        ledgerMayHaveChanged = true
        await this.deliverNativeActivityNotifications(workerId)
      }
      const nowMs = Date.parse(this.deps.now())
      const all = ledgerMayHaveChanged ? await this.deps.ledger.listAllWorkers() : allWorkers
      const reports: Array<Promise<void>> = []
      const liveKeys = new Set<string>()

      for (const { worker } of all) {
        if (isTerminalStatus(worker.task.status)) continue
        const mainline = mainlineIncarnation(worker)
        // `!mainline` 不是纯防御:#72 的 memory_maintenance system task 是**没有任何化身**的
        // 台账条目(`incarnations: []`,由 agent 自己跑,不派 worker),它在 running 期间同样
        // 会被 listAllWorkers 枚举到。没有化身就没有可探的活性,直接跳过。
        if (!mainline || !isExecutableIncarnation(mainline) || mainline.state !== 'running') continue
        const impl = mainline.impl
        if (externalExecutionRestriction(impl)) continue
        if (await this.originalRestriction(handleForIncarnation(worker.worker_id, mainline))) continue
        const adapter = this.deps.adapters.get(impl)
        // 不实现 `lastActivityAt` 的实现不参与活性巡检(协议 §6.1),这里是它的**唯一**落点。
        if (!adapter?.lastActivityAt) continue

        const key = `${worker.worker_id}#${impl}#${mainline.seq}`
        liveKeys.add(key)
        const h = handleForIncarnation(worker.worker_id, mainline)

        let lastAt: number | undefined
        try {
          lastAt = await adapter.lastActivityAt(h)
        } catch (err) {
          // 探活本身失败(文件系统抖动等)只是这一轮判不了,不该被当成"停摆"上报,更不该
          // 掐断整轮巡检——下一轮再看。
          console.warn(`[WorkerHarness] sweepLiveness: lastActivityAt failed for ${key}:`, err)
          continue
        }
        // 判不了(实现说它无法判定)= 不参与本轮,与"刚动过"不是一回事,不清标记。
        if (lastAt === undefined) continue

        const staleMs = nowMs - lastAt
        if (staleMs <= LIVENESS_STALL_MS) {
          this.stallReports.delete(key) // 又动起来了:清标记,下次再停摆算新的一次
          continue
        }

        // A real Output wait has a fixed deadline; it is not task progress or an unbounded heartbeat.
        try {
          const waitUntil = await adapter.livenessWaitUntil?.(h)
          if (waitUntil !== undefined) {
            if (!Number.isFinite(waitUntil)) console.warn(`[WorkerHarness] invalid liveness wait deadline for ${key}`)
            else if (Date.parse(this.deps.now()) <= waitUntil + 2_000) continue
          }
        } catch (err) {
          console.warn(`[WorkerHarness] sweepLiveness: livenessWaitUntil failed for ${key}:`, err)
        }
        // A tool may have returned while we checked the wait. Do not report the stale snapshot.
        try {
          const latestAt = await adapter.lastActivityAt(h)
          if (latestAt === undefined) continue
          if (latestAt !== lastAt) {
            this.stallReports.delete(key)
            continue
          }
        } catch (err) {
          console.warn(`[WorkerHarness] sweepLiveness: activity recheck failed for ${key}:`, err)
          continue
        }

        // 去重、重试与退避,见方法注释第 4 条。`activityAt` 变了就是新的一次停摆,走首报。
        const prev = this.stallReports.get(key)
        const sameStall = prev !== undefined && prev.activityAt === lastAt
        if (sameStall) {
          // `pending`:那次 episode 还在跑,别插队;`consumed`:manager 已经知道了,不再打扰。
          if (prev.delivery !== 'failed') continue
          // 上次没投递成功 → 可以重试,但要等退避窗口(见 retryDelayMs)。
          if (nowMs < prev.retryAfterMs) continue
        }
        const attempts = sameStall ? prev.attempts : 0
        this.stallReports.set(key, { activityAt: lastAt, delivery: 'pending', attempts, retryAfterMs: 0 })
        reports.push(this.reportLivenessStall(h, key, lastAt, staleMs, attempts, nowMs))
      }

      // 已经不在候选集里的化身(终态 / 已换主线 / 换了实现)不再需要标记,顺手回收。
      for (const key of this.stallReports.keys()) {
        if (!liveKeys.has(key)) this.stallReports.delete(key)
      }

      await Promise.allSettled(reports)
    } finally {
      this.sweepInFlight = false
    }
  }

  /**
   * 上报一次停摆,走独立的 `liveness_stall` kind + `detail.text` 这条唤醒形状,并按投递结局更新
   * 已报标记(含退避)。
   *
   * **首报带停摆事实、重试不重复**(`attempts`):Harness 不主动读取终端；Manager 若需要
   * 诊断画面，显式调用 `get_worker_terminal`。重试只是**再触发一次投递**。
   *
   * `to` 取化身**当前**的状态 `'running'`:这条事件描述的不是一次状态迁移(巡检不改状态),
   * 而是"这个还在 running 的化身有情况"。不带 `taskStatus` 形参——没有伴随的 task 迁移,
   * 对外事件桥因此在"状态没变"那一步自然被去重掉(见 manager/events.ts)。
   *
   * 活性信号是 `lastActivityAt`，每轮只读取原生会话或控制元数据，不读取 TUI pane。
   */
  private async reportLivenessStall(
    h: IncarnationHandle,
    key: string,
    activityAt: number,
    staleMs: number,
    attempts: number,
    nowMs: number,
  ): Promise<void> {
    let text: string | undefined
    if (attempts === 0) {
      text = describeLivenessStall({ impl: h.impl, staleMs })
    } else {
      text = describeLivenessRetry({ impl: h.impl, staleMs })
    }
    let delivery: HarnessEventDelivery | undefined
    try {
      delivery = await this.appendEventAwaitingDelivery(h.worker_id, h.seq, 'liveness_stall', {
        to: 'running' satisfies WorkerContractState,
        ...(text ? { text } : {}),
      })
    } catch (err) {
      console.error(`[WorkerHarness] sweepLiveness: 上报停摆失败 ${key}:`, err)
    }
    const mark = this.stallReports.get(key)
    // 期间可能已经被别的路径清掉(worker 落终态/又动起来了),那就别把它写回来。
    if (mark && mark.activityAt !== activityAt) return
    if (!mark) return
    if (delivery?.consumed === true) {
      mark.delivery = 'consumed'
      return
    }
    mark.delivery = 'failed'
    mark.attempts = attempts + 1
    mark.retryAfterMs = nowMs + retryDelayMs(mark.attempts)
  }

  /** reconcileOnStartup 单个 worker 的判定+提交,整体在该 worker 的 per-worker 锁临界区内完成。 */
  private async reconcileOneWorker(
    managerKey: ManagerKey,
    workerId: string
  ): Promise<'revived' | 'failed' | 'unchanged'> {
    return this.withLock(workerId, async () => {
      const found = await this.deps.ledger.findWorker(workerId)
      if (!found) return 'unchanged' // 理论不该发生(枚举时刚读到过),防御性处理
      const { worker } = found
      // 幂等短路:进锁后重读仍可能已是终态(上一轮已判死,或本轮内已被并发触发的其它
      // harness 动作收尾)——不重复判定。
      if (isTerminalStatus(worker.task.status)) return 'unchanged'

      const mainline = mainlineIncarnation(worker)
      // Probing can rebuild a native session. Keep legacy facts for precise stop, not revival.
      if (mainline && isExecutableIncarnation(mainline) && externalExecutionRestriction(mainline.impl)) return 'unchanged'
      if (mainline && isExecutableIncarnation(mainline)
        && await this.originalRestriction(handleForIncarnation(workerId, mainline))) return 'unchanged'

      if (this.deps.requestGuard) await this.deps.requestGuard().load(workerId)
      else if (worker.origin.request || (await this.contextStore.read(workerId))?.request) throw new Error('CAPABILITY_UNKNOWN: Worker request guard unavailable')

      if (!mainline) {
        await this.markAgentNativeSystemTaskLost(managerKey, worker)
        return 'failed'
      }
      if (isLegacyIncarnation(mainline)) {
        // Imported legacy records are terminal; a malformed non-terminal one must not probe a
        // nonexistent adapter or mutate the historical record during startup reconciliation.
        return 'unchanged'
      }
      // 幂等短路 2(2026-08-31 状态机修正):halted 任务不再参与"判死"。判死的对象是
      // "台账说非终态、却没有证据证明还活着"的 worker;而 halted + 化身 exited 是一份
      // 完整一致的停止记录——无论是正常停(turn_end/worker_finalized,等 manager 处置)
      // 还是已记录的崩溃(crashed,recovery notice 已落),处置责任都在 manager,
      // 重启对账不得重复判定、重复打扰。
      if (mainline.state === 'exited' && (worker.task.status === 'halted' || mainline.stop_evidence)) {
        return 'unchanged'
      }

      const adapter = this.deps.adapters.get(mainline.impl)
      if (!adapter) {
        await this.markCrashed(managerKey, worker, mainline, `no adapter registered for impl '${mainline.impl}'`)
        return 'failed'
      }

      const handle = handleForIncarnation(worker.worker_id, mainline)

      let observed: WorkerContractState
      const revisionKey = `${worker.worker_id}#${mainline.impl}#${mainline.seq}`
      const revision = this.stateChangeRevisions.get(revisionKey) ?? 0
      try {
        observed = await adapter.state(handle)
        if ((this.stateChangeRevisions.get(revisionKey) ?? 0) === revision) {
          this.executionStates.set(revisionKey, { state: observed, sessionRef: handle.session_ref })
        }
      } catch (err) {
        if ((this.stateChangeRevisions.get(revisionKey) ?? 0) === revision) {
          this.executionStates.set(revisionKey, { state: 'unknown', sessionRef: handle.session_ref })
        }
        await this.markCrashed(
          managerKey,
          worker,
          mainline,
          `adapter.state() threw: ${err instanceof Error ? err.message : String(err)}`
        )
        return 'failed'
      }

      if (observed === 'exited') {
        if (mainline.incarnation_id && await this.shouldPreserveTaskForUnverifiedStop(
          worker.worker_id,
          mainline.incarnation_id,
          mainline.ended_reason,
        )) {
          return 'unchanged'
        }
        await this.markCrashed(managerKey, worker, mainline, 'adapter reports incarnation exited while ledger was non-terminal')
        this.deps.personalTasks?.observe(worker.worker_id, false)
        return 'failed'
      }

      await this.realignAliveIncarnation(managerKey, worker, mainline)
      if (observed === 'idle' && mainline.impl === 'builtin' && worker.task.status === 'running') {
        await this.deps.personalTasks?.observeBuiltinIdle(worker.worker_id)
      } else this.deps.personalTasks?.observe(worker.worker_id, observed === 'running')
      return 'revived'
    })
  }

  private async markAgentNativeSystemTaskLost(
    managerKey: ManagerKey,
    worker: LedgerWorker,
  ): Promise<void> {
    const now = this.deps.now()
    const message = 'agent restart: execution context lost for agent-native system task'
    const failed = await this.deps.ledger.upsertWorker(managerKey, worker.worker_id, (prev) => {
      if (!prev) return undefined
      const nextTask = transitionTaskTo(prev.task, 'closed', { now, closed: { by: 'system', note: message } })
      return { ...prev, task: nextTask, updated_at: now }
    })
    await this.appendEvent(
      worker.worker_id,
      0,
      'exited',
      { reason: 'crashed', message },
      failed?.task.status,
    )
  }

  /**
   * reconcileOnStartup 判死分支:落 halted(crashed)+ exited 事件。三种判死
   * 场景(adapter 报 exited / adapter 未注册 / adapter.state() 抛错)共用同一段收尾——三者
   * 语义上都是"至此已经没有任何证据证明这个非终态 worker 还活着"。任务不落终态:
   * "载体死了"是事实,"任务失败"是判断,由 manager 处置落定。
   *
   * 事件降审计的前提是真的落了 recovery notice（对 manager 的唯一唤醒由 durable 的
   * worker_recovery_required 承载,一次崩溃只醒一次,协议 §5.5.3）。notice 创建有条件
   * （mainline 尚未 exited 等）——停止残局（化身已 exited、task 非终态:handoff 第 2 步后
   * 重启 / stop unknown 有 bg 的 op settle 后重启）不建 notice,此时必须保留唤醒档,否则
   * 这次崩溃零唤醒零推送、任务永久静默（PR #137 review）。
   */
  private async markCrashed(
    managerKey: ManagerKey,
    worker: LedgerWorker,
    mainline: ExecutableIncarnation,
    detailReason: string
  ): Promise<void> {
    const now = this.deps.now()
    let recoveryCreated = false
    const crashed = await this.deps.ledger.upsertWorker(managerKey, worker.worker_id, (prev) => {
      if (!prev) return undefined
      const current = findIncarnation(prev, mainline.impl, mainline.seq)
      const nextTask = transitionTaskTo(prev.task, 'halted', {
        now,
        halt: { halted_at: now, halt_reason: 'crashed', detail: detailReason },
      })
      const incarnations = patchIncarnationBySeq(prev.incarnations, mainline.impl, mainline.seq, {
        state: 'exited',
        ended_at: now,
        ended_reason: 'crashed',
      })
      const recovery = current?.forked_from === undefined && current?.state !== 'exited' && current?.incarnation_id
        ? appendRecoveryNotice(prev.recovery_notices, current.incarnation_id, now)
        : undefined
      recoveryCreated = recovery?.created === true
      return {
        ...prev,
        task: nextTask,
        incarnations,
        ...(recovery ? { recovery_notices: recovery.notices } : {}),
        updated_at: now,
      }
    })
    if (recoveryCreated) {
      await this.appendAuditEvent(
        worker.worker_id,
        mainline.seq,
        'exited',
        { reason: 'crashed', message: detailReason },
        crashed?.task.status
      )
    } else {
      // 无 recovery notice 兜底（停止残局/同化身重复判死）——保留唤醒档,宁可多醒一次。
      await this.appendEvent(
        worker.worker_id,
        mainline.seq,
        'exited',
        { reason: 'crashed', message: detailReason },
        crashed?.task.status
      )
    }
  }

  /**
   * reconcileOnStartup 存活分支(冷探测语义,spec `2026-08-28-startup-reconcile-fast-probe`):
   * 对账只确认"化身还活着",不用冷探测观察值覆盖台账状态——agent 停机期间 CLI 可能又推进了
   * (turn 跑完、弹出确认框),冷探测看到的是滞后控制态,把滞后值写进台账不如不写;真实状态由
   * 保留的 hook watcher 被动回调、manager 首次交互的 syncState、liveness sweep 逐步对齐。
   *
   * 唯一例外:台账化身 state='exited' 而探测判活的内部矛盾(死而复生只可能来自上一进程的
   * 判死与实际不符),修复为 running 并发 state_changed(source='reconcile') 事件;无矛盾则
   * 不写盘、不发事件。
   */
  private async realignAliveIncarnation(
    managerKey: ManagerKey,
    worker: LedgerWorker,
    mainline: ExecutableIncarnation,
  ): Promise<void> {
    if (mainline.state !== 'exited') return
    const now = this.deps.now()
    const realigned = await this.deps.ledger.upsertWorker(managerKey, worker.worker_id, (prev) => {
      if (!prev) return undefined
      // 锁内重读后矛盾可能已被并发动作收尾,不再成立就不动。
      const current = findIncarnation(prev, mainline.impl, mainline.seq)
      if (!current || current.state !== 'exited') return undefined
      const incarnations = patchIncarnationBySeq(prev.incarnations, mainline.impl, mainline.seq, { state: 'running' })
      return { ...prev, incarnations, updated_at: now }
    })
    if (!realigned) return
    await this.appendEvent(
      worker.worker_id,
      mainline.seq,
      'state_changed',
      { to: 'running', source: 'reconcile' },
      realigned.task.status
    )
  }

  private async shouldPreserveTaskForUnverifiedStop(
    workerId: string,
    incarnationId: IncarnationId,
    endReason: IncarnationEndReason | undefined,
  ): Promise<boolean> {
    if (endReason !== undefined && endReason !== 'killed') return false
    return this.controlOperationStore.hasUnverifiedStop(workerId, incarnationId)
  }

  async requestWorkerInterrupt(workerId: string): Promise<WorkerControlOperation> {
    return this.requestWorkerControlOperation(workerId, 'interrupt')
  }

  // Pin the exact refusal seen by the caller. A concurrent retry must never turn a
  // withdrawal of unstarted work into a stop of a newly running incarnation.
  async withdrawWaitingWorker(expected: LedgerWorker, caller: ConversationRequestAuthority): Promise<void> {
    const workerId = expected.worker_id
    const uncertain = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '无法核实原任务仍未派发，请查看原任务状态。')
    return this.trackExecutionAdmission(() => this.withLock(workerId, async () => {
      const owner = this.deps.getPersonalWorkerPresences?.()
      const guard = this.deps.requestGuard?.()
      const proof = expected.capacity_wait
      if (!owner || !guard || !proof?.initial || expected.task.status !== 'queued' || expected.incarnations.length
        || expected.external_presences || (await this.inputDeliveryStore.list(workerId)).length
        || (await this.controlOperationStore.list(workerId)).length) throw uncertain()
      await owner.verifyNoPresence(workerId)
      const found = await this.deps.ledger.findWorker(workerId)
      if (!found || !isDeepStrictEqual(found.worker, expected)) throw uncertain()
      const bound = await guard.loadForWorker(found)
      if (!bound || bound.request.status !== 'open') throw uncertain()
      await guard.authorizeLoadedControl(found, bound, caller, async () => allowed)
      const now = this.deps.now()
      const stored = await this.deps.ledger.upsertWorker(found.managerKey, workerId, previous => {
        this.deps.assertExecutionAdmission?.()
        if (!previous || !isDeepStrictEqual(previous, expected) || this.deps.getPersonalWorkerPresences?.() !== owner) throw uncertain()
        const { capacity_wait: _consumed, ...worker } = previous
        const task = applyStatusTransition(worker.task, 'closed', { now, closed: { by: 'manager_stop' } })
        return { ...worker, task, updated_at: now }
      })
      if (!stored) throw uncertain()
      this.capacitySamples.delete(proof.incarnation_id)
    }))
  }

  async requestWorkerStop(workerId: string): Promise<WorkerControlOperation> {
    return this.requestWorkerControlOperation(workerId, 'stop')
  }

  private async probeContinuationCandidate(worker: LedgerWorker): Promise<void> {
    if (await this.workerExecutionFact(worker, true) !== 'idle') return
    const mainline = mainlineIncarnation(worker)
    if (!mainline || !isExecutableIncarnation(mainline) || !mainline.stop_evidence) return
    let stop: Awaited<ReturnType<WorkerHarness['aggregateStopEvidence']>>
    try { stop = await this.aggregateStopEvidence(worker) } catch { /* Defer eviction until evidence can be read. */ }
    if (!stop || JSON.stringify(stop.halt) !== JSON.stringify(worker.task.halt)) {
      this.continuationObservations.set(worker.worker_id, { key: this.continuationObservationKey(worker), fact: 'unknown',
        runtimeFact: this.continuationObservations.get(worker.worker_id)?.runtimeFact ?? 'unknown' })
    }
  }

  /** System-owned stop used when an idle continuation slot is evicted. */
  async retireWorkerForContinuation(
    workerId: string,
    board: ManagerWorkboard,
    snapshot?: { view: WorkerViewSelection; projects: WorkerViewFacts['projects'] },
  ): Promise<WorkerControlOperation | undefined> {
    if (!snapshot) {
      const workers = await this.deps.ledger.listWorkers(board.manager_key)
      const projects = await resolveWorkerProjects(workers, board)
      snapshot = { view: await this.workerView(workers, board, projects), projects }
    }
    if (!snapshot.view.excludedIdle.some(worker => worker.worker_id === workerId)) return
    const project = snapshot.view.projectByWorker.get(workerId)
    const peers = snapshot.view.candidates.filter(worker => project !== undefined && snapshot.view.projectByWorker.get(worker.worker_id) === project)
    // At most three same-project witnesses justify eviction; probe no unrelated Workers.
    for (const peer of peers) await this.withLock(peer.worker_id, async () => {
      const current = await this.deps.ledger.findWorker(peer.worker_id)
      if (current && current.worker.task.status !== 'closed') await this.probeContinuationCandidate(current.worker)
    })
    return this.withLock(workerId, async () => {
      const found = await this.deps.ledger.findWorker(workerId)
      if (!found || found.worker.task.status !== 'halted' || this.deps.isClosing?.()) return
      await this.probeContinuationCandidate(found.worker)
      const workers = [found.worker]
      for (const peer of peers) {
        const current = await this.deps.ledger.findWorker(peer.worker_id)
        if (current) workers.push(current.worker)
      }
      const view = await this.workerView(workers, board, snapshot.projects)
      const worker = view.excludedIdle.find(item => item.worker_id === workerId)
      if (!worker || this.deps.isClosing?.()) return
      const incarnation = requireMainlineIncarnation(worker)
      if (!isExecutableIncarnation(incarnation)) return
      return this.executeControlOperationLocked(board.manager_key, worker, incarnation, 'stop', { actor: 'system' })
    })
  }

  private async requestWorkerControlOperation(
    workerId: string,
    kind: WorkerControlOperationKind,
  ): Promise<WorkerControlOperation> {
    return this.withLock(workerId, async () => {
      const found = await this.deps.ledger.findWorker(workerId)
      if (!found) throw new WorkerNotFoundError(workerId)
      const incarnation = requireMainlineIncarnation(found.worker)
      if (!isExecutableIncarnation(incarnation)) throw new Error(`worker ${workerId} has no controllable incarnation`)
      if (!incarnation.incarnation_id) throw new Error(`worker ${workerId} incarnation has no stable identity`)
      return this.executeControlOperationLocked(found.managerKey, found.worker, incarnation, kind)
    })
  }

  private async stopSourceForHandoffLocked(
    managerKey: ManagerKey, worker: LedgerWorker, source: ExecutableIncarnation,
  ): Promise<WorkerControlOperation> {
    return this.executeControlOperationLocked(managerKey, worker, source, 'stop', { handoffSupersede: true })
  }

  private async stopOriginalCarrier(handle: IncarnationHandle, adapter: WorkerAdapter, confirmed: Set<string>): Promise<void> {
    const session = handle.incarnation_id && this.personalSessions.get(handle.incarnation_id)
    // Keep the original adapter's exact native-handle cleanup for legacy and system installations.
    const restricted = !session && !!externalExecutionRestriction(handle.impl)
    let transport: PersonalExternalWorkerTransport | undefined
    if (handle.impl !== 'builtin' && !restricted) {
      try { transport = this.deps.getPersonalExternalWorker?.() }
      catch { throw new RuntimeRpcError('OUTCOME_UNKNOWN', '原个人安装已不能核实，Worker 的退出尚未确认。') }
    }
    if (!session && !transport) {
      await (adapter.stop?.bind(adapter) ?? adapter.kill.bind(adapter))(handle)
      return
    }
    if (!session || !transport || !handle.incarnation_id || handle.impl !== session.handle.impl
      || handle.worker_id !== session.handle.worker_id || handle.seq !== session.handle.seq || handle.session_ref !== session.handle.session_ref) {
      throw new RuntimeRpcError('OUTCOME_UNKNOWN', '原外部 Worker 的运行身份无法核实。')
    }
    const result = await transport.call({operation:'close',session_id:session.sessionId}, Date.now()+70_000)
    if (!('stopped' in result) || result.stopped !== true) throw new RuntimeRpcError('OUTCOME_UNKNOWN', '原外部 Worker 的整树退出和额度尚未结清。')
    this.personalSessions.delete(handle.incarnation_id)
    confirmed.add(handle.incarnation_id)
  }

  private async executeControlOperationLocked(
    managerKey: ManagerKey,
    worker: LedgerWorker,
    incarnation: ExecutableIncarnation,
    kind: WorkerControlOperationKind,
    options?: {
      readonly handoffSupersede?: boolean
      readonly inputDeadline?: { readonly deadlineAt: number; readonly deliveryId: string }
      readonly actor?: WorkerControlOperationActor
      readonly reason?: WorkerControlOperation['reason']
    },
  ): Promise<WorkerControlOperation> {
    this.assertSynchronousInputDeadline(options?.inputDeadline?.deadlineAt, options?.inputDeadline?.deliveryId)
    if (kind === 'interrupt') assertWorkerCarrierProtection(incarnation.impl)
    if (kind === 'interrupt') await this.requireOriginalCarrier(handleForIncarnation(worker.worker_id, incarnation))
    if (!incarnation.incarnation_id) throw new Error(`worker ${worker.worker_id} incarnation has no stable identity`)
    const adapter = this.deps.adapters.get(incarnation.impl)
    if (!adapter) throw new Error(`worker adapter unavailable: ${incarnation.impl}`)
    const operation = await this.controlOperationStore.create({
      worker_id: worker.worker_id,
      manager_key: managerKey,
      incarnation_id: incarnation.incarnation_id,
      impl: incarnation.impl,
      seq: incarnation.seq,
      kind,
      actor: options?.actor ?? 'manager',
      ...(options?.reason ? { reason: options.reason } : options?.actor === 'system' ? { reason: 'continuation_candidate_evicted' as const } : {}),
      created_at: this.deps.now(),
    }, options)
    const executing = await this.controlOperationStore.transition(
      worker.worker_id,
      operation.operation_id,
      'executing',
      this.deps.now(),
    )
    const confirmed = new Set<string>()
    try {
      // Control persistence may have waited behind I/O. Do not send a late Escape after the
      // synchronous caller already received its timeout.
      this.assertSynchronousInputDeadline(options?.inputDeadline?.deadlineAt, options?.inputDeadline?.deliveryId)
      const handle = handleForIncarnation(worker.worker_id, incarnation)
      if (kind === 'interrupt') {
        assertWorkerCarrierProtection(incarnation.impl)
        await this.requireOriginalCarrier(handle)
        if (!adapter.interrupt) throw new Error(`worker impl '${incarnation.impl}' does not support interrupt`)
        await adapter.interrupt(handle)
      } else {
        await this.stopOriginalCarrier(handle, adapter, confirmed)
        for (const fork of worker.incarnations) {
          if (fork.forked_from === undefined || !isExecutableIncarnation(fork)
            || (fork.state === 'exited' && (!fork.incarnation_id || !this.personalSessions.has(fork.incarnation_id)))) continue
          const forkAdapter = this.deps.adapters.get(fork.impl)
          if (!forkAdapter) throw new Error(`fork adapter unavailable: ${fork.impl}`)
          try {
            await this.stopOriginalCarrier(handleForIncarnation(worker.worker_id, fork), forkAdapter, confirmed)
          } catch (error) {
            // A recovered one-shot fork can be absent from an adapter's resident process while
            // still being marked running in the ledger. The verification pass below decides
            // whether that fork is actually gone; it must not erase a completed mainline stop.
            console.warn(`[WorkerHarness] failed to stop registered fork ${worker.worker_id}#${fork.seq}:`, error)
          }
        }
      }
      await this.controlOperationStore.transition(worker.worker_id, executing.operation_id, 'verifying', this.deps.now())
    } catch (error) {
      if (error instanceof InputDeliveryDeadlineError) {
        void this.settleControlOperation(
          executing,
          'unknown',
          'synchronous input deadline elapsed before control submission',
        ).catch((settlementError) => {
          console.error(`[WorkerHarness] failed to settle expired redirect control operation ${executing.operation_id}:`, settlementError)
        })
        throw error
      }
      if (kind === 'stop' && incarnation.impl !== 'builtin' && (error as { code?: string } | null)?.code === 'OUTCOME_UNKNOWN') {
        return this.settleControlOperation(executing, 'unknown', '无法核实原 Worker 的退出，请在管理后台查看执行保护状态。')
      }
      return this.settleControlOperation(
        executing,
        'failed',
        error instanceof Error ? error.message : String(error),
      )
    }
    return this.verifyControlOperationLocked(executing, confirmed)
  }

  /**
   * Interrupt the exact mainline captured when an immediate redirect was queued.
   * A redirect must never be sent to a replacement incarnation or after an
   * interrupt whose native completion is still unknown.
   */
  private async interruptForImmediateRedirect(
    workerId: string,
    target: ExecutableIncarnation,
    deadlineAt?: number,
    deliveryId?: string,
  ): Promise<void> {
    const operation = await this.withLock(workerId, async () => {
      this.assertSynchronousInputDeadline(deadlineAt, deliveryId)
      const found = await this.deps.ledger.findWorker(workerId)
      // Waiting for the worker lock or ledger must never turn into a late redirect.
      this.assertSynchronousInputDeadline(deadlineAt, deliveryId)
      if (!found) throw new WorkerNotFoundError(workerId)
      if (found.worker.task.status === 'closed') throw new TaskCancelledError(workerId)
      const current = requireMainlineIncarnation(found.worker)
      if (
        !isExecutableIncarnation(current) ||
        current.impl !== target.impl ||
        current.seq !== target.seq ||
        current.incarnation_id !== target.incarnation_id
      ) {
        throw new Error(`worker ${workerId} mainline changed before immediate redirect interrupt`)
      }
      this.assertSynchronousInputDeadline(deadlineAt, deliveryId)
      return this.executeControlOperationLocked(found.managerKey, found.worker, current, 'interrupt', {
        ...(deadlineAt !== undefined && deliveryId !== undefined
          ? { inputDeadline: { deadlineAt, deliveryId } }
          : {}),
      })
    })
    if (operation.status !== 'succeeded') {
      throw new Error(
        `worker ${workerId} immediate redirect interrupt ${operation.status}: ${operation.detail ?? 'completion not verified'}`,
      )
    }
  }

  private async verifyControlOperation(operation: WorkerControlOperation): Promise<WorkerControlOperation> {
    return this.withLock(operation.worker_id, () => this.verifyControlOperationLocked(operation))
  }

  /** A control signal is only accepted synchronously; mainline and registered-fork callbacks provide its later proof. */
  private async verifyControlOperationsForStateChange(h: IncarnationHandle): Promise<void> {
    if (!h.incarnation_id) return
    for (const operation of await this.controlOperationStore.active(h.worker_id)) {
      if (operation.kind !== 'stop' && operation.incarnation_id !== h.incarnation_id) continue
      await this.verifyControlOperation(operation)
    }
  }

  private async verifyControlOperationLocked(operation: WorkerControlOperation, confirmed?: ReadonlySet<string>): Promise<WorkerControlOperation> {
    const current = await this.controlOperationStore.get(operation.worker_id, operation.operation_id)
    if (!current || current.status === 'succeeded' || current.status === 'failed' || current.status === 'unknown') return current ?? operation
    let found: Awaited<ReturnType<LedgerStore['findWorker']>>
    let handoffSupersede: boolean
    try {
      found = await this.deps.ledger.findWorker(operation.worker_id)
      handoffSupersede = operation.kind === 'stop' &&
        await this.controlOperationStore.isHandoffSupersede(operation.worker_id, operation.operation_id)
    } catch (error) {
      return this.settleControlOperation(current, 'unknown', error instanceof Error ? error.message : String(error))
    }
    if (operation.kind === 'stop' && this.workspaceRelocationStopWorkers.has(operation.worker_id)) return current
    if (operation.kind === 'stop' && found?.worker.incarnations.some(item => isExecutableIncarnation(item)
      && (item.incarnation_id === operation.incarnation_id || item.forked_from !== undefined)
      && !(item.incarnation_id && confirmed?.has(item.incarnation_id))
      && externalExecutionRestriction(item.impl))) {
      return this.settleControlOperation(current, 'unknown',
        '尚未确认原外部 Worker 及全部子进程都已退出。请在管理后台查看执行保护状态。系统部署请管理员核对原工作域退出和额度归还，旧版首次接入保护时继续原转换作业。')
    }
    // `cancelAfterVerifiedStop` / `supersedeAfterVerifiedStop` writes ledger truth before the
    // operation becomes succeeded, so restart reconciliation can complete either boundary.
    if (operation.kind === 'stop' && !handoffSupersede && found?.worker.task.status === 'closed') {
      return this.settleControlOperation(current, 'succeeded', 'task was already cancelled after verified stop')
    }
    const incarnation = found?.worker.incarnations.find((item) => item.incarnation_id === operation.incarnation_id)
    if (operation.kind === 'stop' && handoffSupersede && incarnation?.ended_reason === 'superseded') {
      return this.settleControlOperation(current, 'succeeded', 'source was already superseded after verified stop')
    }
    if (!found || !incarnation || !isExecutableIncarnation(incarnation)) {
      return this.settleControlOperation(current, 'unknown', 'target incarnation is no longer available for verification')
    }
    if (operation.kind !== 'stop') {
      const restriction = externalExecutionRestriction(incarnation.impl)
      if (restriction) return this.settleControlOperation(current, 'unknown', restriction)
    }
    if (!confirmed?.has(operation.incarnation_id)) {
      const originalFailure = await this.originalRestriction(handleForIncarnation(operation.worker_id, incarnation))
      if (originalFailure) return this.settleControlOperation(current, 'unknown', originalFailure)
    }
    const adapter = this.deps.adapters.get(incarnation.impl)
    if (!adapter) return this.settleControlOperation(current, 'unknown', `worker adapter unavailable: ${incarnation.impl}`)

    let observed: WorkerContractState
    try {
      observed = confirmed?.has(operation.incarnation_id) ? 'exited' : await adapter.state(handleForIncarnation(operation.worker_id, incarnation))
    } catch (error) {
      return this.settleControlOperation(current, 'unknown', error instanceof Error ? error.message : String(error))
    }
    try {
      if (operation.kind === 'interrupt') {
        return observed === 'running'
          ? current
          : this.settleControlOperation(current, 'succeeded', `native state=${observed}`)
      }
      if (operation.kind === 'ui_response') {
        return this.settleControlOperation(current, 'unknown', 'UI response requires adapter submission settlement')
      }
      if (observed !== 'exited') {
        return current
      }
      for (const fork of found.worker.incarnations) {
        if (fork.forked_from === undefined || !isExecutableIncarnation(fork)) continue
        if (fork.incarnation_id && confirmed?.has(fork.incarnation_id)) continue
        if (fork.incarnation_id && this.personalSessions.has(fork.incarnation_id)) {
          return this.settleControlOperation(current, 'unknown', '原外部侧问的进程树退出尚未核实。')
        }
        if (fork.state === 'exited') continue
        const forkAdapter = this.deps.adapters.get(fork.impl)
        if (!forkAdapter) return this.settleControlOperation(current, 'unknown', `fork adapter unavailable: ${fork.impl}`)
        const forkState = await forkAdapter.state(handleForIncarnation(operation.worker_id, fork))
        if (forkState !== 'exited') return this.settleControlOperation(current, 'unknown', `registered fork ${fork.incarnation_id} remains ${forkState}`)
      }
      if (await this.deps.hasRunningBg?.(operation.worker_id, 'all')) {
        return this.settleControlOperation(current, 'unknown', 'worker-owned background execution remains active')
      }
      const background = await this.deps.listWorkerBackground?.(operation.worker_id) ?? []
      if (background.some(entity => entity.status === 'running'
        || (entity.status === 'stalled' && !isEndedInterruptedAgent(entity)))) {
        return this.settleControlOperation(current, 'unknown', 'worker-owned background execution is not confirmed stopped')
      }
      for (const item of found.worker.incarnations) {
        if (item.impl !== 'builtin') continue
        const builtin = this.deps.adapters.get(item.impl)
        if (!builtin) return this.settleControlOperation(current, 'unknown', 'builtin adapter unavailable')
        const children = await builtin.listSubagents?.(handleForIncarnation(operation.worker_id, item)) ?? []
        if (children.some(child => child.status === 'running' || child.status === 'unknown')) {
          return this.settleControlOperation(current, 'unknown', 'worker child execution is not confirmed stopped')
        }
      }
      if (handoffSupersede) {
        await this.supersedeAfterVerifiedStop(found.managerKey, found.worker, incarnation)
        return this.settleControlOperation(current, 'succeeded', 'source and registered fork stop requests verified for handoff')
      }
      await this.cancelAfterVerifiedStop(found.managerKey, found.worker, incarnation, operation.actor)
      // A persisted successful stop must never precede the corresponding cancelled task. If the
      // process exits after cancellation, startup reconciliation completes the verifying op.
      return this.settleControlOperation(
        current,
        'succeeded',
        'mainline and registered fork stop requests verified',
      )
    } catch (error) {
      return this.settleControlOperation(current, 'unknown', error instanceof Error ? error.message : String(error))
    }
  }

  private async cancelAfterVerifiedStop(
    managerKey: ManagerKey,
    worker: LedgerWorker,
    incarnation: ExecutableIncarnation,
    actor: WorkerControlOperationActor = 'manager',
  ): Promise<void> {
    if (isTerminalStatus(worker.task.status)) return
    const now = this.deps.now()
    const cancelled = await this.deps.ledger.upsertWorker(managerKey, worker.worker_id, (previous) => {
      if (!previous || isTerminalStatus(previous.task.status)) return previous
      const mainline = mainlineIncarnation(previous)
      if (!mainline || mainline.incarnation_id !== incarnation.incarnation_id) return previous
      const task = applyStatusTransition(previous.task, 'closed', {
        now,
        closed: {
          by: actor === 'system' ? 'system' : 'manager_stop',
          ...(actor === 'system' ? { note: 'continuation candidate eviction' } : {}),
        },
      })
      const incarnations = previous.incarnations.map((item) => {
        if (item.forked_from !== undefined && isExecutableIncarnation(item) && item.state !== 'exited') {
          return { ...item, state: 'exited' as const, ended_at: now, ended_reason: 'killed' as const }
        }
        return item.incarnation_id === incarnation.incarnation_id
          ? { ...item, state: 'exited' as const, ended_at: now, ended_reason: 'killed' as const }
          : item
      })
      return { ...previous, task, incarnations, updated_at: now }
    })
    if (cancelled?.task.status === 'closed') this.deps.personalTasks?.observe(worker.worker_id, false)
    // 停止核验事实与收件箱清空只落审计：一次停止对 manager 的唯一唤醒由 operation_settled
    // 承载（携带落账后 task_status，见 deliverControlOperationNotifications）。
    await this.appendAuditEvent(worker.worker_id, incarnation.seq, 'state_changed', { to: 'exited', reason: 'stop_verified' }, cancelled?.task.status)
    for (const item of this.getInbox(worker.worker_id).drain()) {
      await this.appendAuditEvent(worker.worker_id, incarnation.seq, 'state_changed', {
        kind: 'dead_letter',
        reason: 'task_cancelled',
        text_len: item.text.length,
      })
      await item.onSettled?.('dead_letter', {
        seq: incarnation.seq,
        reason: 'task_cancelled',
        certainty: 'unknown',
      })
    }
  }

  private async supersedeAfterVerifiedStop(
    managerKey: ManagerKey,
    worker: LedgerWorker,
    incarnation: ExecutableIncarnation,
  ): Promise<void> {
    const now = this.deps.now()
    const superseded = await this.deps.ledger.upsertWorker(managerKey, worker.worker_id, (previous) => {
      if (!previous) return undefined
      const source = previous.incarnations.find((item) => item.incarnation_id === incarnation.incarnation_id)
      if (!source || !isExecutableIncarnation(source)) return previous
      const incarnations = previous.incarnations.map((item) => {
        if (item.incarnation_id === incarnation.incarnation_id) {
          return { ...item, state: 'exited' as const, ended_at: now, ended_reason: 'superseded' as const }
        }
        if (item.forked_from !== undefined && isExecutableIncarnation(item) && item.state !== 'exited') {
          return { ...item, state: 'exited' as const, ended_at: now, ended_reason: 'killed' as const }
        }
        return item
      })
      return { ...previous, incarnations, updated_at: now }
    })
    if (superseded && mainlineIncarnation(superseded)?.state === 'exited') this.deps.personalTasks?.observe(worker.worker_id, false)
    // handoff 进度节点：只落审计。完成点（新化身就位的 lifecycle_changed）才唤醒 manager。
    await this.appendAuditEvent(
      worker.worker_id,
      incarnation.seq,
      'lifecycle_changed',
      { change: 'superseded', reason: 'handoff_stop_verified' },
    )
  }

  private async settleControlOperation(
    operation: WorkerControlOperation,
    status: Extract<WorkerControlOperationStatus, 'succeeded' | 'failed' | 'unknown'>,
    detail: string,
  ): Promise<WorkerControlOperation> {
    const settled = await this.controlOperationStore.transition(
      operation.worker_id,
      operation.operation_id,
      status,
      this.deps.now(),
      detail,
    )
    if (operation.kind === 'stop' && (status === 'unknown' || (status === 'failed' && operation.actor === 'system'))) {
      // 协议 §5.2:停止核验失败(unknown)→ 任务落 halted 并注明停止未核验。
      // 不假装已停止,也不宣称失败;operation_settled 事件(下方投递)会唤醒 manager 处置。
      try {
        // 名下仍有 running bg entity 时任务按 §5.2 映射保持 running(工作未停),不落 halted。
        const bgRunning = (await this.deps.hasRunningBg?.(operation.worker_id, 'all')) ?? false
        if (!bgRunning) {
          const now = this.deps.now()
          const halt: TaskHaltEvidence = {
            halted_at: now,
            halt_reason: 'unknown',
            stop_unverified: true,
            detail,
          }
          await this.deps.ledger.upsertWorker(operation.manager_key, operation.worker_id, (prev) => {
            if (!prev || isTerminalStatus(prev.task.status)) return prev
            if (prev.task.status === 'halted' && prev.task.halt?.stop_unverified) return prev // 幂等
            if (prev.task.status === 'halted') {
              return { ...prev, task: { ...prev.task, halt }, updated_at: now }
            }
            const task = applyStatusTransition(prev.task, 'halted', { now, halt })
            return { ...prev, task, updated_at: now }
          })
        }
      } catch (error) {
        // 结算路径的兜底失败(含 bg registry 不可用)只记日志,不反噬 control operation 的结算语义。
        console.error(`[WorkerHarness] stop-unknown task halt failed for ${operation.worker_id}:`, error)
      }
    }
    const delivery = this.deliverControlOperationNotifications(settled.worker_id)
    // Without a Manager operation router this is only the durable audit append. Finish it before
    // returning the control result; otherwise a short-lived harness can lose the audit record.
    if (this.deps.onOperationNotification) {
      void delivery.catch((error) => {
        console.error(`[WorkerHarness] control operation notification delivery failed for ${settled.worker_id}:`, error)
      })
    }
    else await delivery
    return settled
  }

  private async deliverControlOperationNotifications(workerId: string): Promise<void> {
    const mutex = this.controlNotificationMutexes.get(workerId) ?? new AsyncMutex()
    this.controlNotificationMutexes.set(workerId, mutex)
    await mutex.run(async () => {
      for (const notification of await this.controlOperationStore.pendingNotifications(workerId)) {
        const { operation } = notification
        // operation_settled 是一次停止对 manager 的唯一唤醒（协议 §5.5.4）：必须携带落账后
        // task_status——succeeded 的 closed、unknown 的 halted（含 stop_unverified 现网缺口）
        // 都由这一条送达，不再另有 state_changed(stop_verified)/死信唤醒。事件首次落盘即
        // 固化该值；重投读回首次落盘的那一条（task 可能已再迁移，现读台账会造出错误事实）。
        let event: HarnessEvent
        if (notification.event_written) {
          const persisted = (await this.getEventLog(workerId).readAll())
            .filter((entry) => entry.kind === 'operation_settled' && entry.detail?.operation_id === operation.operation_id)
            .pop()
          event = persisted
            ? { ...persisted, kind: 'operation_settled' }
            : this.buildEvent(workerId, operation.seq, 'operation_settled', {
              operation_id: operation.operation_id,
              incarnation_id: operation.incarnation_id,
              kind: operation.kind,
              status: operation.status,
              detail: operation.detail ?? '',
            })
        } else {
          event = this.buildEvent(workerId, operation.seq, 'operation_settled', {
            operation_id: operation.operation_id,
            incarnation_id: operation.incarnation_id,
            kind: operation.kind,
            status: operation.status,
            detail: operation.detail ?? '',
          }, (await this.deps.ledger.findWorker(workerId))?.worker.task.status)
        }
        try {
          if (!notification.event_written) {
            await this.getEventLog(workerId).append(event)
            await this.controlOperationStore.markEventWritten(workerId, operation.operation_id)
          }
          if (!this.deps.onOperationNotification) continue
          const delivery = await this.deps.onOperationNotification(operation.manager_key, event)
          if (delivery?.consumed) {
            await this.controlOperationStore.markNotificationConsumed(workerId, operation.operation_id, this.deps.now())
          }
        } catch (error) {
          console.error(`[WorkerHarness] control operation notification failed for ${operation.operation_id}:`, error)
        }
      }
    })
  }

  async killWorker(workerId: string, reason?: string): Promise<void> {
    // Compatibility only: callers outside the Manager tool face still get the verified stop
    // semantics. The historical reason had no protocol meaning and is retained for signature
    // compatibility only.
    void reason
    const found = await this.deps.ledger.findWorker(workerId)
    if (!found) throw new WorkerNotFoundError(workerId)
    if (isTerminalStatus(found.worker.task.status)) return
    await this.requestWorkerStop(workerId)
  }

  /**
   * 同步建立侧问：锁内创建 receipt/捕获发起时主线，锁外等待 adapter 建立 fork 与接受首问，
   * 再锁内按 query_id 提交 fork ledger + running receipt。回答生成不在这次调用里等待。
   *
   * adapter 慢调用必须留在 worker 锁外，保证并发 kill/send/query 不被整轮回答阻塞；锁释放
   * 期间主线即使被 kill 或 handoff，已真实建立的 fork 仍按发起时的 source seq 落账。任何
   * 建立或持久提交失败都在本次调用抛 QueryEstablishmentError，并由 query receipt 保留通知
   * 责任；不会再合成第二条 fire-and-forget wake。
   */
  async queryWorker(
    workerId: string,
    question: string,
    opts?: Pick<HarnessSendToWorkerOptions, 'managerKey' | 'authorize' | 'requestCaller'>,
  ): Promise<QueryWorkerStartedResult> {
    return this.trackExecutionAdmission(() => this.queryWorkerAdmitted(workerId, question, opts))
  }

  private async queryWorkerAdmitted(
    workerId: string,
    question: string,
    opts?: Pick<HarnessSendToWorkerOptions, 'managerKey' | 'authorize' | 'requestCaller'>,
  ): Promise<QueryWorkerStartedResult> {
    this.deps.assertExecutionAdmission?.()
    interface QueryPrep {
      readonly adapter: WorkerAdapter
      readonly personal: boolean
      readonly transport?: PersonalExternalWorkerTransport
      readonly worker: LedgerWorker
      readonly implId: WorkerImplId
      readonly ref: IncarnationRef
      readonly workspace: string
      readonly workspaceId?: string
      readonly managerKey: ManagerKey
      readonly receipt: WorkerQueryReceipt
    }

    const prep = await this.withLock(workerId, async (): Promise<QueryPrep> => {
      const found = await this.deps.ledger.findWorker(workerId)
      if (!found) throw new WorkerNotFoundError(workerId)
      if (found.worker.task.status === 'closed') throw new TaskCancelledError(workerId)
      const incarnation = requireExecutableIncarnation(requireMainlineIncarnation(found.worker))
      await this.assertWorkerExecutionPolicy(workerId, incarnation.impl)
      await this.requireOriginalCarrier(handleForIncarnation(workerId, incarnation))
      if (opts?.authorize) await opts.authorize()
      this.deps.personalTasks?.checkPressure()
      const queryId = randomUUID()
      const createdAt = this.deps.now()
      let receipt: WorkerQueryReceipt
      try {
        receipt = await this.queryReceiptStore.create({
          query_id: queryId,
          worker_id: workerId,
          manager_key: opts?.managerKey ?? found.managerKey,
          question_preview: question,
          created_at: createdAt,
          updated_at: createdAt,
          establishment_deadline_at: new Date(
            Date.parse(createdAt) + QUERY_ESTABLISHMENT_TIMEOUT_MS,
          ).toISOString(),
          state: 'starting',
          manager_notification: { status: 'not_required' },
        })
      } catch (error) {
        throw new Error(`query receipt unavailable: ${sanitizeOperationFailureReason(
          error,
          this.deps.redactFailureReason,
          question,
          'receipt store failed',
        )}`)
      }
      const adapter = this.deps.adapters.get(incarnation.impl)
      if (!adapter || !adapter.capabilities().fork) {
        await this.failQueryEstablishment(
          receipt,
          'fork_capability_unavailable',
          adapter
            ? `${incarnation.impl} does not support fork`
            : `no adapter registered for impl '${incarnation.impl}'`,
          'not_started',
        )
      }
      const personal = this.usesPersonalCarrier(incarnation)
      return {
        adapter: adapter!, personal, worker: found.worker,
        transport: personal ? this.deps.getPersonalExternalWorker?.() : undefined,
        implId: incarnation.impl,
        ref: {
          worker_id: workerId,
          incarnation_id: incarnation.incarnation_id,
          seq: incarnation.seq,
          session_ref: incarnation.session_ref,
        },
        workspace: incarnation.workspace,
        workspaceId: found.worker.workspace_id,
        managerKey: found.managerKey,
        receipt,
      }
    })

    let admission: Awaited<ReturnType<NonNullable<HarnessDeps['admitWorkerConnection']>>> | undefined
    let forkHandle: IncarnationHandle | undefined
    let forkDispatched = false
    const forkOwner: Pick<WorkerAdapter, 'kill'> = prep.personal
      ? { kill: handle => this.stopOriginalCarrier(handle, prep.adapter, new Set()) }
      : prep.adapter
    let forkInstructions: Awaited<ReturnType<typeof captureWorkspaceInstructions>> | undefined
    let forkGit: WorkspaceGitObservation | undefined
    const forkIncarnationId = randomUUID()
    const disposeAdmission = async (): Promise<void> => {
      const owned = admission
      admission = undefined
      if (!owned) return
      try {
        await owned.dispose()
      } catch (error) {
        console.error(`[WorkerHarness] failed to dispose query admission ${prep.receipt.query_id}:`, error)
      }
    }
    try {
      const workerContext = await this.contextStore.read(workerId)
      const permissions = await this.currentWorkerPermissions(workerId, prep.implId) ?? undefined
      await this.assertWorkerExecutionPolicy(workerId, prep.implId)
      await this.inheritCliObservation(workerId, prep.ref.incarnation_id, forkIncarnationId, prep.implId)
      forkGit = (await this.checkWorkspaceGit(workerId, prep.workspace, permissions, undefined, (file, write) => this.assertWorkerFileAccess(workerId, file, write))).current
      forkInstructions = await this.captureInstructions({
        workersDir: this.deps.workersDir,
        workerId,
        incarnationId: forkIncarnationId,
        workspaceRoot: prep.workspace,
        capturedAt: this.deps.now(),
        authorize: (file, write) => this.assertWorkerFileAccess(workerId, file, write),
      }, permissions)
      if (!prep.personal) admission = await this.deps.admitWorkerConnection?.(prep.implId, workerId)
      const forkOptions: ForkOptions = {
        ...(prep.workspaceId ? { workspace: await this.deps.workspaces.resolveExisting(workerId, prep.workspace, prep.workspaceId) } : {}),
        workspace_git: { worker_id: workerId, incarnation_id: forkIncarnationId, workspace_root: prep.workspace, baseline: forkGit },
        query_id: prep.receipt.query_id,
        incarnation_id: forkIncarnationId,
        establishment_deadline_at: prep.receipt.establishment_deadline_at,
        ...(prep.implId === 'builtin' ? { workspace_instructions: forkInstructions } : {}),
        ...launchConnection(admission),
        ...(!prep.personal ? await this.executionEnv(prep.implId, workerContext ?? {}, {
          kind: 'worker', worker_id: workerId, incarnation_id: forkIncarnationId,
        }) : {}),
      }
      if (opts?.authorize) await opts.authorize()
      await this.assertWorkerExecutionPolicy(workerId, prep.implId)
      const remainingMs = Date.parse(prep.receipt.establishment_deadline_at) - Date.parse(this.deps.now())
      if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
        throw new ForkEstablishmentError(
          'timeout',
          'fork establishment deadline expired before the adapter was started',
          'not_started',
        )
      }
      const text = appendWorkspaceGitObservation(question, forkGit)
      if (prep.personal) {
        if (prep.implId === 'builtin' || !prep.ref.incarnation_id || !forkOptions.workspace || !forkOptions.workspace_git) {
          throw new ForkEstablishmentError('fork_create', '无法核实原外部 Worker 的父会话。', 'not_started')
        }
        const query = prep.receipt.query_id
        const session = this.openPersonalContinuation({
          operation: 'open', impl: prep.implId, worker_id: workerId, incarnation_id: forkIncarnationId,
          source: { kind: 'fork', parent_incarnation_id: prep.ref.incarnation_id, query_id: query },
          initial: { kind: 'query', query_id: query, text },
        }, prep.transport, {
          worker: prep.worker, parent: prep.ref, git: forkOptions.workspace_git, workspace: forkOptions.workspace,
          deadline: Date.parse(prep.receipt.establishment_deadline_at), caller: opts?.requestCaller, authorize: opts?.authorize,
          receiptIsCurrent: async () => isDeepStrictEqual(await this.queryReceiptStore.get(workerId, query), prep.receipt),
          entered: () => { forkDispatched = true },
        })
        forkHandle = await this.awaitForkEstablishment(session, forkOwner, remainingMs)
      } else {
        const starting = this.withPersonalLaunch(workerId, prep.implId, forkIncarnationId, async () => {
          await opts?.authorize?.()
          await this.assertWorkerExecutionPolicy(workerId, prep.implId)
          if (!isDeepStrictEqual(await this.queryReceiptStore.get(workerId, prep.receipt.query_id), prep.receipt)
            || Date.parse(this.deps.now()) >= Date.parse(prep.receipt.establishment_deadline_at)) {
            throw new ForkEstablishmentError('timeout', '侧问已过期或原收据已变化。', 'not_started')
          }
        }, () => {
          currentWorkerLaunch()?.bindConnection(admission?.assertCurrent)
          forkDispatched = true
          return prep.adapter.fork(prep.ref, text, forkOptions)
        })
        forkHandle = await this.awaitForkEstablishment(starting, forkOwner, remainingMs)
      }
      if (forkHandle.incarnation_id !== undefined && forkHandle.incarnation_id !== forkIncarnationId) {
        throw new Error('adapter returned a fork handle with a mismatched incarnation_id')
      }
      forkHandle = { ...forkHandle, incarnation_id: forkIncarnationId }
      if (forkHandle.query_id !== prep.receipt.query_id) {
        throw new Error('adapter returned a fork handle with a mismatched query_id')
      }
    } catch (error) {
      if (forkHandle) {
        try {
          await forkOwner.kill(forkHandle)
        } catch (killError) {
          console.error(`[WorkerHarness] failed to stop rejected query fork ${prep.receipt.query_id}:`, killError)
        }
      }
      await disposeAdmission()
      return this.failQueryEstablishment(
        prep.receipt,
        queryFailureCode(error),
        error instanceof WorkerProtectionRefusal && forkDispatched
          ? '执行保护检查失败，侧问调用已进入执行器，结果尚未核实；请先核实现场，不要自动重投。'
          : sanitizeOperationFailureReason(
            error,
            this.deps.redactFailureReason,
            question,
            'query establishment failed',
          ),
        queryFailureCertainty(error, forkDispatched),
      )
    }

    let forkRecorded = false
    try {
      await this.withLock(workerId, async () => {
        const found = await this.deps.ledger.findWorker(workerId)
        if (!found) throw new WorkerNotFoundError(workerId)
        const now = this.deps.now()
        const committed = await this.deps.ledger.upsertWorker(prep.managerKey, workerId, (prevWorker) => {
          if (!prevWorker) return undefined
          const forkIncarnation: Incarnation = {
            incarnation_id: forkIncarnationId,
            seq: forkHandle!.seq,
            impl: prep.implId,
            state: 'running',
            workspace: prep.workspace,
            session_ref: forkHandle!.session_ref,
            started_at: now,
            workspace_instructions: forkInstructions!.snapshot,
            workspace_git: forkGit,
            forked_from: prep.ref.incarnation_id ?? prep.ref.seq,
            query_id: prep.receipt.query_id,
          }
          return {
            ...prevWorker,
            incarnations: [...prevWorker.incarnations, forkIncarnation],
            updated_at: now,
          }
        })
        if (!committed) throw new WorkerNotFoundError(workerId)
        forkRecorded = true
        await this.queryReceiptStore.markRunning(
          workerId,
          prep.receipt.query_id,
          forkHandle!.seq,
          this.deps.now(),
        )
        await this.noteWorkspaceUse(prep.workspaceId, now)
        if (admission) {
          this.connectionDisposers.set(`${workerId}:${forkHandle!.seq}`, admission.dispose)
          admission = undefined
        }
      })
    } catch (error) {
      let forkStopped = false
      try {
        await forkOwner.kill(forkHandle)
        forkStopped = true
      } catch {
        // The fork may still be running; the receipt must preserve that uncertainty.
      }
      if (forkRecorded && forkStopped) {
        try {
          await this.withLock(workerId, async () => {
            const found = await this.deps.ledger.findWorker(workerId)
            if (!found) return
            const target = found.worker.incarnations.find(
              (incarnation) => incarnation.query_id === prep.receipt.query_id,
            )
            if (!target || target.state === 'exited') return
            const endedAt = this.deps.now()
            await this.deps.ledger.upsertWorker(found.managerKey, workerId, (prev) => {
              if (!prev) return undefined
              return {
                ...prev,
                incarnations: patchIncarnationBySeq(prev.incarnations, target.impl, target.seq, {
                  state: 'exited',
                  ended_at: endedAt,
                  ended_reason: 'killed',
                }),
                updated_at: endedAt,
              }
            })
          })
        } catch (cleanupError) {
          console.error(`[WorkerHarness] failed to close rejected query fork ${prep.receipt.query_id}:`, cleanupError)
        }
      }
      await disposeAdmission()
      return this.failQueryEstablishment(
        prep.receipt,
        'fork_record_failed',
        sanitizeOperationFailureReason(
          error,
          this.deps.redactFailureReason,
          question,
          'query establishment failed',
        ),
        'unknown',
      )
    }

    await this.appendAuditEvent(workerId, forkHandle.seq, 'state_changed', {
      kind: 'fork',
      query_id: prep.receipt.query_id,
      from_seq: prep.ref.seq,
    })

    const pendingState = this.pendingQueryStateChanges.get(prep.receipt.query_id)
    if (pendingState) {
      this.pendingQueryStateChanges.delete(prep.receipt.query_id)
      await this.processStateChange(pendingState.h, pendingState.state, pendingState.report)
    }

    return {
      status: 'started',
      query_id: prep.receipt.query_id,
      worker_id: workerId,
      fork_incarnation_id: forkIncarnationId,
      fork_seq: forkHandle.seq,
    }
  }

  private async awaitForkEstablishment(
    forkPromise: Promise<IncarnationHandle>,
    adapter: Pick<WorkerAdapter, 'kill'>,
    remainingMs: number,
  ): Promise<IncarnationHandle> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new ForkEstablishmentError(
          'timeout',
          'fork establishment exceeded the 30 second deadline',
          'unknown',
        ))
      }, remainingMs)
      timer.unref?.()
    })
    try {
      return await Promise.race([forkPromise, timeout])
    } catch (error) {
      if (error instanceof ForkEstablishmentError && error.stage === 'timeout') {
        const cleanup = forkPromise.then((handle) => adapter.kill(handle))
        this.executionAdmissions.trackCleanup(cleanup)
        void cleanup.catch((lateError) => {
          console.error('[WorkerHarness] late query fork cleanup failed:', lateError)
        })
      }
      throw error
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  private async failQueryEstablishment(
    receipt: WorkerQueryReceipt,
    reasonCode: QueryFailureCode,
    reason: string,
    certainty: QueryFailure['certainty'],
  ): Promise<never> {
    this.pendingQueryStateChanges.delete(receipt.query_id)
    const failure: QueryFailure = {
      reason_code: reasonCode,
      reason,
      phase: 'establishment',
      certainty,
    }
    const current = await this.queryReceiptStore.get(receipt.worker_id, receipt.query_id)
    if (current && current.state !== 'completed' && current.state !== 'failed') {
      try {
        await this.queryReceiptStore.settleFailed(
          receipt.worker_id,
          receipt.query_id,
          failure,
          this.deps.now(),
        )
        await this.appendAuditEvent(receipt.worker_id, 0, 'query_failed', {
          query_id: receipt.query_id,
          ...failure,
        })
      } catch (error) {
        console.error(`[WorkerHarness] failed to persist query establishment failure ${receipt.query_id}:`, error)
      }
    }
    throw new QueryEstablishmentError(receipt.query_id, reasonCode, reason, certainty)
  }

  // ---- 内部 ----

  private async recordCliInputResult(
    h: IncarnationHandle,
    controlState: NonNullable<IncarnationHandle['initial_input']>['control_state'],
    report?: StateChangeReport,
    expectedStateChangeRevision?: number,
  ): Promise<void> {
    const external = cliContractState(controlState)
    let stateCommitted = false
    let committedStatus: TaskStatus | undefined
    await this.withLock(h.worker_id, async () => {
      const found = await this.deps.ledger.findWorker(h.worker_id)
      if (!found) return
      const { worker, managerKey } = found
      const target = findIncarnation(worker, h.impl, h.seq)
      if (!target) return

      const revisionKey = `${h.worker_id}#${h.impl}#${h.seq}`
      const revisionMatches = expectedStateChangeRevision === undefined ||
        (this.stateChangeRevisions.get(revisionKey) ?? 0) === expectedStateChangeRevision
      if (!revisionMatches || target.state === 'exited' || isTerminalStatus(worker.task.status)) {
        // A concurrent callback owns the state transition, but session discovery is an independent
        // monotonic fact. Preserve a newly discovered non-empty ref even when synthetic running is stale.
        if (h.session_ref && target.session_ref !== h.session_ref) {
          await this.deps.ledger.upsertWorker(managerKey, h.worker_id, (prev) => {
            if (!prev) return undefined
            return {
              ...prev,
              incarnations: patchIncarnationBySeq(prev.incarnations, h.impl, h.seq, {
                session_ref: h.session_ref,
              }),
              updated_at: this.deps.now(),
            }
          })
        }
        return
      }

      const now = this.deps.now()
      let desired: TaskStatus
      let halt: TaskHaltEvidence | undefined
      if (external === 'running') {
        desired = 'running'
      } else if (external === 'idle') {
        const bgRunning = (await this.deps.hasRunningBg?.(h.worker_id)) ?? false
        desired = bgRunning || this.hasPendingBgNotification(h.worker_id) ? 'running' : 'halted'
        halt = { halted_at: now, halt_reason: 'turn_end' }
      } else {
        // 2026-08-31 状态机修正:化身退出落 halted(粗分类停因进 evidence);manager 发起的
        // 停止(killed)事实成立即 closed,stop operation 的核验判据依赖这一点。
        const reason = report?.endReason
        if (reason === 'killed' && this.workspaceRelocationStopWorkers.has(h.worker_id)) {
          desired = worker.task.status
        } else if (reason === 'killed') {
          desired = 'closed'
        } else if (reason === 'superseded') {
          desired = 'running' // 占位:任务状态由化身链新成员决定(与既有语义一致)
        } else {
          desired = 'halted'
          halt = {
            halted_at: now,
            halt_reason: reason === 'crashed' ? 'crashed' : reason === 'pre_migration' ? 'pre_migration' : reason === undefined ? 'unknown' : 'turn_end',
            ...(reason === 'failed' || reason === 'crashed' || reason === undefined ? { detail: reason ?? 'exited_without_end_reason' } : {}),
          }
        }
      }
      let stopEvidence: IncarnationStopEvidence | undefined
      if (halt) {
        stopEvidence = target.stop_evidence && target.state === external && !report?.completionSource
          ? target.stop_evidence : await this.captureStopEvidence(h.worker_id, halt)
      }
      const committed = await this.deps.ledger.upsertWorker(managerKey, h.worker_id, (prev) => {
        if (!prev) return undefined
        let task: LedgerWorker['task']
        if (prev.task.status === desired) {
          // 同为 halted:仅当停因升级时覆盖(方向性,见 haltSeverity)。
          task = desired === 'halted' && halt && haltSeverity(halt.halt_reason) > haltSeverity(prev.task.halt?.halt_reason ?? 'turn_end')
            ? { ...prev.task, halt }
            : prev.task
        } else {
          task = applyStatusTransition(prev.task, desired, {
            now,
            ...(desired === 'halted' && halt ? { halt } : {}),
            ...(desired === 'closed' ? { closed: { by: 'manager_stop' as const } } : {}),
          })
        }
        const incarnations = patchIncarnationBySeq(prev.incarnations, h.impl, h.seq, {
          state: external,
          stop_evidence: stopEvidence,
          session_ref: h.session_ref || target.session_ref,
          ...(external === 'exited' ? { ended_at: now, ended_reason: report?.endReason ?? 'crashed' } : {}),
        })
        return { ...prev, task, incarnations, updated_at: now }
      })
      committedStatus = committed?.task.status
      stateCommitted = committed !== undefined
      if (committed) this.deps.personalTasks?.observe(h.worker_id, external === 'running')
    })
    if (!stateCommitted) return
    if (external === 'exited') {
      this.bumpInputOwnershipRevision(h.worker_id)
      const inbox = this.getInbox(h.worker_id)
      inbox.requeueConsumed()
      inbox.release()
      this.fireIncarnationTerminal(h)
    }
    if (report) {
      await this.appendEvent(h.worker_id, h.seq, cliReportEventKind(report), cliReportDetail(external, report), committedStatus)
    } else if (external !== 'running') {
      await this.appendEvent(h.worker_id, h.seq, 'state_changed', { to: external }, committedStatus)
    }
  }

  private async processStateChange(
    h: IncarnationHandle,
    state: WorkerContractState,
    report?: StateChangeReport,
  ): Promise<void> {
    let settledCurrentExit = false
    let queryNotificationReady = false
    let recoveryNoticeCreated = false
    // 被动唤醒只携带 adapter 已经结构化识别出的 assistant text。tmux capture 是调用方
    // 显式请求的诊断视图，不能因一次状态回调被常规塞进 manager 上下文。
    const wakeText = truncateWakeText(report?.lastText, WAKE_TEXT_MAX_CHARS, '', 'head')
    const wakeSummary = truncateWakeText(report?.summary, WAKE_SUMMARY_MAX_CHARS, '', 'head')
    // detail 里两段正文的组装收口在这里,fork 分支与主线分支共用——不在两处各拼一遍。
    const wakeDetail = {
      ...(wakeText ? { text: wakeText } : {}),
      ...(wakeSummary ? { summary: wakeSummary } : {}),
      ...(report?.waitReason ? { wait_reason: report.waitReason } : {}),
    }
    await this.withLock(h.worker_id, async () => {
      const found = await this.deps.ledger.findWorker(h.worker_id)
      if (!found) return // 未知 worker,理论不该发生;防御性丢弃,不抛给 adapter 的回调
      const { worker, managerKey } = found

      // The adapter can report a fork state after its ledger incarnation is written but before
      // queryWorker commits the receipt from starting to running. Defer every such callback by
      // query_id; checking only the missing-target case loses this exact interleaving.
      if (h.query_id) {
        const receipt = await this.queryReceiptStore.get(h.worker_id, h.query_id)
        if (receipt?.state === 'starting') {
          this.pendingQueryStateChanges.set(h.query_id, { h, state, ...(report ? { report } : {}) })
          return
        }
      }

      const target = findIncarnation(worker, h.impl, h.seq)
      if (!target) return

      // endReason 一律取 adapter 上报的真值:三个 adapter 的 transitionExited 形参本就是
      // 必填的 ended_reason,且都在调回调之前已经把它写进自己的 meta,所以常规路径上
      // `state==='exited'` 必然带着一个具体值(builtin 是 finish_task 的结构化确证;cc/codex
      // 是"会话消失且非本进程 kill ⇒ completed"的推断,可信度分级见协议 §6.3)。
      //
      // 缺席是**防守分支,不是常规路径**:只有未接线的第四个实现或测试替身才会走到。此时
      // 不替 adapter 编一个原因——原样把 undefined 交给 taskStatusFromIncarnation,由它既有的
      // 防守分支(exited + 无原因 ⇒ failed)兜住,宁可记成失败也不谎报成功。
      const endReason: IncarnationEndReason | undefined = state === 'exited' ? report?.endReason : undefined
      const now = this.deps.now()

      if (target.forked_from !== undefined) {
        // Fork state does not change the mainline carrier, but contributes to Worker execution.
        if (target.state === 'exited') return // 已终态,迟到回调忽略
        const stopEvidence = state === 'running' ? undefined : await this.captureStopEvidence(h.worker_id, {
          halted_at: now, halt_reason: endReason === 'crashed' ? 'crashed' : 'turn_end',
        })
        await this.deps.ledger.upsertWorker(managerKey, h.worker_id, (prev) => {
          if (!prev) return undefined
          // session_ref 现读现取(h.session_ref,不是构造 handle 时闭包住的旧值)——
          // builtin 的 session_ref 随每轮 burst 前进,adapter 侧在每次 onStateChange 回调
          // 时都重新取 instance.tip 填入 handle(见 builtin/adapter.ts 的 transitionState/
          // transitionExited);台账因此在每次状态回调时顺带刷新到"最近一次完成的状态
          // 转换点"。cc/codex 的 session_ref 本就稳定,这里是等价 no-op。
          const incarnations = patchIncarnationBySeq(
            prev.incarnations,
            h.impl,
            h.seq,
            state === 'exited'
              ? { state, ended_at: now, ended_reason: endReason, session_ref: h.session_ref, stop_evidence: stopEvidence }
              : { state, session_ref: h.session_ref, stop_evidence: stopEvidence }
          )
          return { ...prev, incarnations, updated_at: now }
        })
        if (target.query_id) {
          if (state === 'exited') {
            queryNotificationReady ||= await this.settleQueryExecution(target.query_id, h, endReason, wakeDetail)
          } else {
            await this.appendAuditEvent(h.worker_id, h.seq, 'state_changed', {
              to: state,
              query_id: target.query_id,
              ...wakeDetail,
            })
          }
        } else {
          await this.appendEvent(h.worker_id, h.seq, 'state_changed', { to: state, ...wakeDetail })
        }
        if (state === 'exited') this.fireIncarnationTerminal(h)
        return
      }

      // 主线分支:只有"当前主线化身"的回调才驱动 task.status——fork 之后数组末尾是侧问
      // 分支,不能再用"数组最后一个"判定"是不是当前化身"。
      const mainline = mainlineIncarnation(worker)
      if (!mainline) return
      // 按 (impl, seq) 判定,不能只比 seq——跨实现切换(switchWorkerImpl/handoff)后,新
      // 实现的 adapter 是全新实例,其 seq 计数从头开始,与被 kill 的旧实现化身撞号是常态
      // (如 codex#1 顶替 claude-code#1)。只比 seq 会把旧实现迟到的 exited 回调误判成
      // "当前主线化身的回调",错误地把新主线整个判死。这是 findIncarnation/patchIncarnationBySeq
      // 已经统一的 (impl,seq) 判定原则在这里的收口。
      if (mainline.seq !== h.seq || mainline.impl !== h.impl) return // 非当前主线化身的迟到回调,忽略
      if (target.state === 'exited') return // 目标化身已终态,迟到回调忽略(与上面 fork 分支的短路对称,避免对已终态化身再次施加迁移)
      if (isTerminalStatus(worker.task.status)) return // 已是终态(如已被 killWorker 落定),回调迟到,忽略
      const uiSnapshot = await this.prepareUiSnapshot(
        { ...h, incarnation_id: target.incarnation_id },
        managerKey,
        report,
        now,
      )

      // An idle builtin incarnation with an owned shell is still executing work:
      // end_turn is its wait primitive, not task completion.
      const pendingStop = state === 'exited' && (await this.controlOperationStore.active(h.worker_id)).some(
        (operation) => operation.kind === 'stop' && operation.incarnation_id === target.incarnation_id,
      )
      const unverifiedStop = state === 'exited' && target.incarnation_id !== undefined &&
        await this.shouldPreserveTaskForUnverifiedStop(h.worker_id, target.incarnation_id, endReason)
      const preserveTaskForStop = state === 'exited' && (
        pendingStop || unverifiedStop || this.workspaceRelocationStopWorkers.has(h.worker_id)
      )
      // 2026-08-31 状态机修正:化身停止(idle/exited)一律落 halted,停因进 evidence——
      // ended_reason 细节留在化身记录上;closed 只由 manager 处置产生(killed);
      // superseded 由化身链新成员决定任务状态。
      // finish_task(exit + summary)归 worker_finalized,自报 outcome/summary 进 evidence——
      // 是 worker 的自称,不是任务终态。
      const selfReport = state === 'exited' && report?.summary !== undefined
        ? {
          outcome: (endReason === 'failed' ? 'failed' : 'completed') as 'completed' | 'failed',
          summary: report.summary,
        }
        : undefined
      const halt: TaskHaltEvidence | undefined = state === 'idle'
        ? { halted_at: now, halt_reason: 'turn_end' }
        : state === 'exited'
          ? {
            halted_at: now,
            halt_reason: selfReport
              ? 'worker_finalized'
              : endReason === 'crashed'
                ? 'crashed'
                : endReason === 'pre_migration'
                  ? 'pre_migration'
                  : endReason === undefined
                    ? 'unknown'
                    : 'turn_end',
            ...(selfReport ? { worker_self_report: selfReport } : {}),
            ...(endReason === 'crashed' || endReason === 'failed' ? { detail: endReason }
              : endReason === undefined ? { detail: 'exited_without_end_reason' } : {}),
          }
          : undefined
      let nextStatus: TaskStatus = preserveTaskForStop
        ? worker.task.status
        : state === 'running'
          ? 'running'
          : state === 'exited' && endReason === 'superseded'
            ? 'running' // 占位:任务状态由化身链新成员决定(与既有语义一致)
            : state === 'exited' && endReason === 'killed'
              ? 'closed' // manager 发起的停止,事实成立即关闭
              : (state === 'idle' || state === 'exited') && (this.hasPendingBgNotification(h.worker_id)
                || worker.incarnations.some(item => item.forked_from !== undefined && item.state === 'running')
                || await this.deps.hasRunningBg?.(h.worker_id, 'all'))
                ? 'running'
                : 'halted'
      let stopEvidence: IncarnationStopEvidence | undefined
      if (halt) {
        const unchanged = target.stop_evidence && target.state === state && !report?.completionSource
          && haltSeverity(target.stop_evidence.halt.halt_reason) >= haltSeverity(halt.halt_reason)
        stopEvidence = unchanged ? target.stop_evidence : await this.captureStopEvidence(h.worker_id, halt)
      }
      let aggregateStop: Awaited<ReturnType<WorkerHarness['aggregateStopEvidence']>>
      if (nextStatus === 'halted') {
        const projected = { ...worker, incarnations: patchIncarnationBySeq(worker.incarnations, h.impl, h.seq, {
          state, stop_evidence: stopEvidence,
          ...(state === 'exited' ? { ended_at: target.ended_at ?? now } : {}),
        }) }
        try { aggregateStop = await this.aggregateStopEvidence(projected) } catch { /* Keep unresolved execution visible. */ }
        if (!aggregateStop && worker.task.status === 'running') nextStatus = 'running'
      }
      // CLI 从 `waiting_action` 转回 `waiting_text` 时，公开协议层仍是 `idle`。
      // completionSource 才是回合边界的权威证据，不能因投影状态相同而过滤。
      const shouldCreateTurn = report?.completionSource !== undefined
      if (shouldCreateTurn) {
        try {
          await this.collectNativeActivityLocked({
            ...h,
            ...(target.incarnation_id ? { incarnation_id: target.incarnation_id } : {}),
            session_ref: h.session_ref || target.session_ref,
          }, managerKey)
        } catch (error) {
          // Native activity is preferred evidence, but the adapter has already authoritatively
          // reported this state transition. Do not lose the transition if the source is unreadable.
          console.error(`[WorkerHarness] native activity collection failed at turn boundary for ${h.worker_id}#${h.seq}:`, error)
        }
      }

      const committed = await this.deps.ledger.upsertWorker(managerKey, h.worker_id, (prev) => {
        if (!prev) return undefined
        // 同状态的 task 回调仍可能携带化身状态变化（例如 idle+owned bg
        // 应保持 task running）。只有两者都已经一致时才是无操作。
        const current = findIncarnation(prev, h.impl, h.seq)
        if (nextStatus === prev.task.status && current?.state === state
          && isExecutableIncarnation(current) && JSON.stringify(current.stop_evidence) === JSON.stringify(stopEvidence)) return prev
        let nextTask: LedgerWorker['task']
        if (nextStatus !== prev.task.status) {
          nextTask = applyStatusTransition(prev.task, nextStatus, {
            now,
            ...(nextStatus === 'halted' && halt ? { halt: aggregateStop?.halt ?? halt } : {}),
            ...(nextStatus === 'closed' ? { closed: { by: 'manager_stop' as const } } : {}),
          })
        } else if (
          nextStatus === 'halted' && halt &&
          haltSeverity(halt.halt_reason) > haltSeverity(prev.task.halt?.halt_reason ?? 'turn_end')
        ) {
          // 同为 halted 但停因升级(如 turn_end 后载体又 crashed):用更严重的新 evidence
          // 覆盖,不让台账停留在更良性的旧停因上;降级方向(良性覆盖严重)一律拒绝。
          nextTask = { ...prev.task, halt: aggregateStop?.halt ?? halt }
        } else {
          nextTask = prev.task
        }
        // session_ref 现读现取,同上面 fork 分支的注释。
        const resolvedIncarnation = aggregateStop?.incarnations.find(item => item.incarnation_id === target.incarnation_id)
        const resolvedEvidence = resolvedIncarnation && isExecutableIncarnation(resolvedIncarnation)
          ? resolvedIncarnation.stop_evidence : stopEvidence
        const incarnations = patchIncarnationBySeq(
          aggregateStop?.incarnations ?? prev.incarnations,
          h.impl,
          h.seq,
          state === 'exited'
            ? { state, ended_at: current?.ended_at ?? now, ended_reason: endReason, session_ref: h.session_ref, stop_evidence: resolvedEvidence }
            : { state, session_ref: h.session_ref, stop_evidence: resolvedEvidence }
        )
        const recovery = state === 'exited' && endReason === 'crashed' && !preserveTaskForStop &&
          current?.forked_from === undefined && current?.state !== 'exited' && current?.incarnation_id
          ? appendRecoveryNotice(prev.recovery_notices, current.incarnation_id, now)
          : undefined
        recoveryNoticeCreated ||= recovery?.created === true
        return {
          ...prev,
          task: nextTask,
          incarnations,
          ...(recovery ? { recovery_notices: recovery.notices } : {}),
          updated_at: now,
        }
      })
      settledCurrentExit = state === 'exited' && committed !== undefined
      if (committed && !preserveTaskForStop && this.deps.personalTasks) {
        if (h.impl === 'builtin' && state === 'idle' && committed.task.status === 'running') {
          await this.deps.personalTasks.observeBuiltinIdle(h.worker_id)
        } else this.deps.personalTasks.observe(h.worker_id, state === 'running')
      }
      const turnOutcome = shouldCreateTurn && committed
        ? await this.createPendingTurn(managerKey, {
            ...h,
            ...(target.incarnation_id ? { incarnation_id: target.incarnation_id } : {}),
            session_ref: h.session_ref || target.session_ref,
          }, report, now, {
            to: state,
            ...(wakeText ? { text: wakeText } : {}),
            ...(wakeSummary ? { summary: wakeSummary } : {}),
            taskStatus: committed.task.status,
          })
        : undefined
      const turn = turnOutcome?.turn
      // 主线分支是 task 状态机的主要推进点——事件必须自带落账后的状态,否则订阅方现读台账
      // 时若已经有下一次落账(如 §5.3 透明接续把终态拉回 running),这次迁移(含 completed
      // 这类终态)会被整条吞掉。见 worker-events.ts `HarnessEvent.task_status`。
      const mainlineEventDetail = {
        ...(report?.notification ? cliReportDetail(state, report) : { to: state, ...wakeDetail }),
        ...uiSnapshotDetail(uiSnapshot),
        ...(turn ? { turn_id: turn.turn_id, turn_pending: true } : {}),
      }
      if (endReason === 'superseded' || endReason === 'killed' || (endReason === 'crashed' && !preserveTaskForStop)) {
        // 只落审计的三类退出（一次物理事实 = manager 只醒一次）：
        // - superseded：handoff 进度节点，唤醒由新化身就位的 lifecycle_changed 承载；
        // - killed：我方 stop，唤醒由 operation_settled 承载（一次停止一张回执）；
        // - crashed（非停止核验途中）：唤醒由 durable 的 worker_recovery_required 承载
        //   （一次崩溃只醒一次，协议 §5.5.3）。停止核验途中崩溃（preserveTaskForStop）
        //   不建恢复通知，state_changed 保留唤醒作为唯一事实通道。
        // 审计事件仍自带落账后 task_status，供 trace/排查还原状态迁移。
        await this.appendAuditEvent(h.worker_id, h.seq, cliReportEventKind(report), mainlineEventDetail, committed?.task.status)
      } else if (turnOutcome?.notificationPersisted) {
        // enriched turn_completed 是本拍完成回合边界对 manager 的唯一唤醒（协议 §6.3，
        // durable 通道），同拍不再另发 state_changed。持久化失败时走下方回退。
      } else {
        // 无 turn（普通状态跳动/交互通知）或回合通知持久化失败：fire-and-forget
        // state_changed/interaction_required 保在线送达。
        await this.appendEvent(
          h.worker_id,
          h.seq,
          cliReportEventKind(report),
          mainlineEventDetail,
          committed?.task.status
        )
      }
    })
    await this.deliverNativeActivityNotifications(h.worker_id)
    if (recoveryNoticeCreated) {
      void this.deliverRecoveryNotices().catch((error) => {
        console.error(`[WorkerHarness] recovery notice delivery failed after crash of ${h.worker_id}#${h.seq}:`, error)
      })
    }
    if (state === 'exited') this.fireIncarnationTerminal(h)
    if (queryNotificationReady) {
      // Manager routing can read the worker ledger and may therefore need the same worker lock.
      // Keep it outside the critical section to avoid a self-deadlock.
      await this.deliverQueryOperationNotificationForWorker(h.worker_id)
    }

    if (!report?.notification && settledCurrentExit) {
      this.bumpInputOwnershipRevision(h.worker_id)
      const inbox = this.getInbox(h.worker_id)
      inbox.requeueConsumed()
      inbox.release()
      await this.flushInbox(h.worker_id)
    } else if (!report?.notification && (state === 'idle' || state === 'running')) {
      const inbox = this.getInbox(h.worker_id)
      inbox.release('waiting_action')
      await this.flushInbox(h.worker_id)
    }
  }

  private async settleQueryExecution(
    queryId: string,
    h: IncarnationHandle,
    endReason: IncarnationEndReason | undefined,
    wakeDetail: Record<string, string>,
  ): Promise<boolean> {
    const receipt = await this.queryReceiptStore.get(h.worker_id, queryId)
    if (!receipt || receipt.state !== 'running') return false
    if (endReason === 'completed') {
      await this.queryReceiptStore.settleCompleted(h.worker_id, queryId, this.deps.now())
      await this.appendAuditEvent(h.worker_id, h.seq, 'query_completed', {
        query_id: queryId,
        fork_seq: h.seq,
        ...wakeDetail,
      })
      return true
    }
    const failure: QueryFailure = {
      reason_code: 'query_execution_failed',
      reason: endReason ? `query fork exited with reason '${endReason}'` : 'query fork exited without a completion reason',
      phase: 'execution',
      certainty: 'failed',
    }
    await this.queryReceiptStore.settleFailed(h.worker_id, queryId, failure, this.deps.now())
    await this.appendAuditEvent(h.worker_id, h.seq, 'query_failed', {
      query_id: queryId,
      fork_seq: h.seq,
      ...failure,
      ...wakeDetail,
    })
    return true
  }

  /** Retention shares the normal Worker lock; it never stops or closes an execution. */
  async retireClosedWorker(workerId: string, cutoff: number, removeArtifacts: (worker: LedgerWorker) => Promise<boolean>): Promise<boolean> {
    return this.withLock(workerId, () => this.deps.ledger.removeClosedWorker(workerId, cutoff, removeArtifacts))
  }

  private withLock<T>(workerId: string, fn: () => Promise<T>): Promise<T> {
    let mutex = this.mutexes.get(workerId)
    if (!mutex) {
      mutex = new AsyncMutex()
      this.mutexes.set(workerId, mutex)
    }
    return mutex.run(fn)
  }

  private getInbox(workerId: string): WorkerInbox {
    let inbox = this.inboxes.get(workerId)
    if (!inbox) {
      inbox = new WorkerInbox(workerId)
      this.inboxes.set(workerId, inbox)
    }
    return inbox
  }

  private getEventLog(workerId: string): WorkerEventLog {
    let log = this.eventLogs.get(workerId)
    if (!log) {
      log = new WorkerEventLog(join(this.deps.workersDir, workerId))
      this.eventLogs.set(workerId, log)
    }
    return log
  }

  /**
   * `taskStatus`:只有**真正伴随一次 task 状态迁移**的调用点才传,值取自那次
   * `ledger.upsertWorker` 的返回值(`committed?.task.status`)——即真正写进台账的那份
   * worker,不是 harness 另算一遍,保证事件里的值与盘上的值同源。见 worker-events.ts
   * `HarnessEvent.task_status` 的字段注释(为什么必须由事件自带,以及缺席时的语义)。
   *
   * 本文件里带这个参数的调用点(8 处,均为 task 级迁移):spawnWorker 的失败/成功收尾、
   * reviveIncarnation 的 lifecycle_changed(resumed)、handoffIncarnation 第 4 步的
   * lifecycle_changed(spawned)、markCrashed 的 `exited`、realignAliveIncarnation 的
   * `state_changed`、kill 核验后化身退出的 `state_changed`、processStateChange 主线分支的
   * `state_changed`。其余调用点(化身级事件:input_sent / fork 分支 state_changed /
   * query_failed / dead-letter / handoff 进度节点 …)都不动 task.status,一律不传。
   *
   * upsert 的 mutator 返回 undefined(worker 已不在台账)时 `committed` 是 undefined,这里
   * 原样落成"不带该字段",订阅方退回现读台账兜底,不构造假状态。
   */
  private async appendEvent(
    workerId: string,
    seq: number,
    kind: HarnessEventKind,
    detail?: Record<string, unknown>,
    taskStatus?: TaskStatus
  ): Promise<void> {
    const event = this.buildEvent(workerId, seq, kind, kind === 'state_changed'
      ? { ...detail, execution: await this.getWorkerExecutionObservation(workerId) } : detail, taskStatus)
    await this.getEventLog(workerId).append(event)
    const delivery = this.deps.onEvent?.(event)
    if ((this.synchronousDeliveryWorkers.get(workerId) ?? 0) > 0) await delivery
    else void delivery
  }

  /**
   * 与 `appendEvent` 唯一的区别:**等**订阅方把这条事件投递完,并把结果交回调用方。
   *
   * 只有活性巡检用它(见 `sweepLiveness` 的去重与重报规则),且它跑在任何 per-worker 锁
   * 之外——在锁内等一整个 manager episode 会把同一个 worker 上的其它编排动作全部堵住,
   * 而 manager 的工具反过来又要调 harness,那就是自锁。
   */
  private async appendEventAwaitingDelivery(
    workerId: string,
    seq: number,
    kind: HarnessEventKind,
    detail?: Record<string, unknown>,
  ): Promise<HarnessEventDelivery | undefined> {
    const event = this.buildEvent(workerId, seq, kind, detail)
    await this.getEventLog(workerId).append(event)
    return (await this.deps.onEvent?.(event)) ?? undefined
  }

  /** Persist and route a previously prepared event without changing its audit timestamp or detail. */
  private async appendPreparedEventAwaitingDelivery(event: HarnessEvent): Promise<HarnessEventDelivery | undefined> {
    await this.getEventLog(event.worker_id).append(event)
    return (await this.deps.onEvent?.(event)) ?? undefined
  }

  /** Persist operation evidence without using the ordinary Manager route or affecting operation truth. */
  private async appendAuditEvent(
    workerId: string,
    seq: number,
    kind: HarnessEventKind,
    detail?: Record<string, unknown>,
    taskStatus?: TaskStatus
  ): Promise<void> {
    try {
      await this.getEventLog(workerId).append(this.buildEvent(workerId, seq, kind, kind === 'state_changed'
        ? { ...detail, execution: await this.getWorkerExecutionObservation(workerId) } : detail, taskStatus))
    } catch (error) {
      console.error(
        `[WorkerHarness] failed to append operation audit event ` +
          `(worker=${workerId}, seq=${seq}, kind=${kind}):`,
        error,
      )
    }
  }

  /** 化身终态收割钩子（P6-A §8.10）：fire-and-forget，异常只记不打断。 */
  /** P6-B：化身级 connection runtime 资源清理（workerId:seq → dispose）。 */
  private readonly connectionDisposers = new Map<string, () => Promise<void>>()

  private fireIncarnationTerminal(h: IncarnationHandle): void {
    const disposer = this.connectionDisposers.get(`${h.worker_id}:${h.seq}`)
    if (disposer) {
      this.connectionDisposers.delete(`${h.worker_id}:${h.seq}`)
      void disposer().catch(() => {})
    }
    if (h.impl !== 'builtin' && h.incarnation_id) {
      const id = h.incarnation_id
      void Promise.resolve().then(() => this.deps.getPersonalWorkerPresences?.()?.observeExit(h.worker_id, id)).catch(() => {})
    }
    try {
      this.deps.onIncarnationTerminal?.(h)
    } catch (error) {
      console.error(`[WorkerHarness] onIncarnationTerminal failed for ${h.worker_id}#${h.seq}:`,
        error instanceof Error ? error.message : String(error))
    }
  }

  /** 事件对象的组装收口(两条 append 路径共用),字段语义见 `HarnessEvent`。 */
  private buildEvent(
    workerId: string,
    seq: number,
    kind: HarnessEventKind,
    detail?: Record<string, unknown>,
    taskStatus?: TaskStatus
  ): HarnessEvent {
    const ts = this.deps.now()
    const base: HarnessEvent = { ts, kind, worker_id: workerId, seq }
    const withDetail: HarnessEvent = detail !== undefined ? { ...base, detail } : base
    return taskStatus !== undefined ? { ...withDetail, task_status: taskStatus } : withDetail
  }
}

/**
 * 主线化身链上的最新化身:排除所有 forked_from 有值的一次性侧问分支(protocol-agent-v3
 * §3、§5.3)。fork 出的化身会被 push 进同一个 incarnations 数组,若继续取"数组最后一个"
 * 当作当前化身,fork 之后 send_to_worker / kill_worker / get_worker_terminal / 化身自然结束
 * 的状态回调全部会被错误地转发到侧问分支——主线因此失联(实测复现:spawn → queryWorker →
 * sendToWorker/killWorker 都 target 到 fork 的 seq,而不是主线 seq)。
 *
 * 前提:worker.incarnations 非空(每个已注册的 worker 至少有 spawn 落下的 seq=1 主线化身)。
 *
 * P5 review 修复 additive:导出给 `get_worker_trace` 的 handler 复用——§8.3 两个按化身读的
 * 端点(terminal/trace)在调用方没给 seq 时必须落在**同一个**化身上；terminal 读取也使用
 * 本函数取缺省。trace 侧若自己再写一遍"排除 forked_from
 * 取最后一条",就会让"主线是哪个化身"出现第二处真相。
 */
export function mainlineIncarnation(worker: LedgerWorker): Incarnation | undefined {
  const mainline = worker.incarnations.filter((inc) => inc.forked_from === undefined)
  return mainline[mainline.length - 1]
}

function plusMs(now: string, durationMs: number): string {
  return new Date(Date.parse(now) + durationMs).toISOString()
}

function requireStableIncarnationId(incarnation: Incarnation, workerId: string) {
  if (!incarnation.incarnation_id) {
    throw new Error(`WorkerHarness: worker ${workerId} incarnation ${incarnation.impl}#${incarnation.seq} has no stable identity`)
  }
  return incarnation.incarnation_id
}

function ledgerHandoffEvidence(worker: LedgerWorker, source: Incarnation): HandoffEvidenceInput[] {
  const sourceId = requireStableIncarnationId(source, worker.worker_id)
  return [
    {
      source: 'ledger',
      reference: `task:${worker.task.id}`,
      summary: `Task: ${worker.task.title}`,
    },
    ...(worker.task.goal ? [{
      source: 'ledger' as const,
      reference: `task:${worker.task.id}:goal`,
      summary: `Goal: ${worker.task.goal}`,
    }] : []),
    {
      source: 'ledger',
      reference: `incarnation:${sourceId}:outcome`,
      summary: `Source outcome: ${worker.task.halt?.worker_self_report?.summary ?? worker.task.halt?.detail ?? source.ended_reason ?? worker.task.halt?.halt_reason ?? 'unknown'}`,
    },
    ...(worker.legacy_source?.kind === 'ambiguous_v3_ledger'
      ? worker.legacy_source.original_incarnations.map((incarnation, index) => ({
          source: 'ledger' as const,
          reference: `archive:${sourceId}:incarnation:${index + 1}`,
          summary: `Archived source: ${incarnation.impl}#${incarnation.seq} ${incarnation.state}` +
            (incarnation.forked_from === undefined ? '' : ` forked_from=${incarnation.forked_from}`),
        }))
      : []),
  ]
}

function traceHandoffEvidence(
  source: 'native_session' | 'persisted_activity',
  incarnationId: string,
  events: ReadonlyArray<Pick<NormalizedTraceEvent, 'ts' | 'kind' | 'role' | 'summary' | 'source_offset'>>,
): HandoffEvidenceInput[] {
  return events.flatMap((event, index) => {
    const summary = event.summary.trim()
    if (!summary) return []
    const role = event.role ? ` ${event.role}` : ''
    return [{
      source,
      reference: `incarnation:${incarnationId}:${event.source_offset ?? index}`,
      summary: `[${event.kind}${role}] ${summary}`,
    }]
  })
}

function ledgerEventHandoffEvidence(
  workerId: string,
  source: Incarnation,
  events: ReadonlyArray<HistoricalHarnessEvent>,
): HandoffEvidenceInput[] {
  const sourceId = requireStableIncarnationId(source, workerId)
  return events.map((event, index) => ({
    source: 'ledger' as const,
    reference: `event:${sourceId}:${index}`,
    summary: `Harness lifecycle: ${event.kind}`,
  }))
}

function requireMainlineIncarnation(worker: LedgerWorker): Incarnation {
  const mainline = mainlineIncarnation(worker)
  if (!mainline) throw new WorkerHasNoIncarnationError(worker.worker_id)
  return mainline
}

function requireExecutableIncarnation(incarnation: Incarnation): ExecutableIncarnation {
  if (!isExecutableIncarnation(incarnation)) {
    throw new Error('WorkerHarness: legacy worker continuation is not available')
  }
  return incarnation
}

/**
 * 该 worker 名下是否已经存在过某个 impl 的化身——不限主线/fork、不限存活/终态,只要
 * `worker.incarnations` 里出现过一条 `impl` 匹配的记录就算"用过"。供 handoffIncarnation
 * 的 pre-flight(ImplAlreadyUsedError)与 pickUnusedImpl 共用同一判定。
 */
function implAlreadyUsed(worker: LedgerWorker, impl: WorkerImplId): boolean {
  return worker.incarnations.some((inc) => inc.impl === impl)
}

/**
 * continueTerminalWorker 的 revive:false 分支(自动 handoff)选目标 impl:旧逻辑"原 impl
 * 若仍可用则沿用"在加了 ImplAlreadyUsedError 守卫之后必然自绝——mainline.impl 本身必然
 * 已经用过(它就是正在办理接续的这条化身所在的 impl)。改为挑一个这个 worker 尚未用过的
 * 已注册实现:defaultImpl 优先(未用过就直接用),否则按 `deps.adapters` 的插入顺序取第一个
 * 未用过的。若全都用过,原样返回 defaultImpl——不在这里重复判断/提前抛错,交给
 * handoffIncarnation 唯一的 pre-flight 把关点统一抛 ImplAlreadyUsedError。
 */
function pickUnusedImpl(
  worker: LedgerWorker,
  adapters: ReadonlyMap<WorkerImplId, WorkerAdapter>,
  defaultImpl: WorkerImplId
): WorkerImplId {
  if (adapters.has(defaultImpl) && !implAlreadyUsed(worker, defaultImpl)) return defaultImpl
  for (const impl of adapters.keys()) {
    if (!implAlreadyUsed(worker, impl)) return impl
  }
  return defaultImpl
}

/**
 * 按 (impl, seq) 精确定位一个活跃的化身条目(取最后一条匹配,代表当前活跃化身)。
 *
 * 只按 seq 匹配是不够的(protocol-agent-v3 §6.1"已知限制"):IncarnationHandle.seq 由各
 * adapter 自行分配,只保证同一个 adapter 实例内递增不重复,不保证跨 adapter 实例(跨实现
 * 切换、进程重启后新建的 adapter 实例)全局唯一——(impl, seq) 相同的记录可能因此在同一
 * 台账里出现不止一条(旧的已归档,新的是当前活跃化身)。化身按时间顺序追加进数组,所以
 * (impl, seq) 相同的多条记录里,数组下标最大的那条才是当前活跃的。
 *
 * processStateChange 的读路径和 patchIncarnationBySeq 的写路径都必须使用同一原则,
 * 确保定位的是同一条活跃化身,避免读写分离导致的语义错位。
 */
function findIncarnation(worker: LedgerWorker, impl: WorkerImplId, seq: number): Incarnation | undefined {
  let lastMatch: Incarnation | undefined
  for (const inc of worker.incarnations) {
    if (inc.impl === impl && inc.seq === seq) lastMatch = inc
  }
  return lastMatch
}

function legacyNativeOffset(value: string): number | undefined {
  if (!/^(0|[1-9]\d{0,15})$/.test(value)) return undefined
  const offset = Number(value)
  return Number.isSafeInteger(offset) ? offset : undefined
}

function reusesCliNativeSession(source: ExecutableIncarnation, target: IncarnationHandle): boolean {
  return (source.impl === 'claude-code' || source.impl === 'codex') &&
    target.impl === source.impl &&
    target.session_ref === source.session_ref
}

/**
 * `getWorkerTerminal(workerId, { seq })` 专用:按 seq 精确定位一个化身条目(不限
 * 主线/fork,取最后一条匹配——与 findIncarnation 的 (impl,seq) 判定同一"取最后一条"原则)。
 * 调用方(query_worker 触发的事件只给出 seq,不携带 impl)拿不到 impl 参与判定,因此只按
 * seq 匹配;实践中 fork 化身的 impl 恒等于其父化身(adapter.fork 与父化身共用同一个
 * adapter 实例),不会产生跨 impl 撞号的歧义——唯一的例外是该 worker 曾经历跨实现切换
 * 且新旧 adapter 实例恰好在 seq 计数上撞号(protocol-agent-v3 §6.1 已知限制),这种边缘
 * 情况下"取最后一条"与本文件其它同类查找函数保持一致的降级行为,不单独处理。
 *
 * P5 review 修复(第二轮)additive:导出给 `get_worker_trace` 的 handler 复用——两个按化身读的
 * 端点(terminal/trace)对"显式给的 seq 存不存在"必须用同一份判定,否则 trace 侧自己写一遍
 * 就会与 getWorkerTerminal 的"取最后一条匹配"原则漂移。纯可见性变更,零行为改动。
 */
export function findIncarnationBySeq(worker: LedgerWorker, seq: number): Incarnation | undefined {
  let lastMatch: Incarnation | undefined
  for (const inc of worker.incarnations) {
    if (inc.seq === seq) lastMatch = inc
  }
  return lastMatch
}

function handleForIncarnation(workerId: string, incarnation: ExecutableIncarnation): IncarnationHandle {
  return {
    worker_id: workerId,
    incarnation_id: incarnation.incarnation_id,
    seq: incarnation.seq,
    impl: incarnation.impl,
    session_ref: incarnation.session_ref,
    ...(incarnation.query_id ? { query_id: incarnation.query_id } : {}),
  }
}

/**
 * 按 (impl, seq) 精确定位并 patch 一个化身条目,不假设它是数组的最后一个——fork 之后数组
 * 末尾是 fork 化身,继续用"改最后一个"的旧写法会把主线的落定动作(如 kill 后的 exited)
 * 误写进 fork 条目,或反过来让 fork 化身自己的状态变化误写进主线条目,两个方向都是错的。
 *
 * 只按 seq 匹配是不够的(protocol-agent-v3 §6.1"已知限制"):`IncarnationHandle.seq` 由各
 * adapter 自行分配,只保证同一个 adapter 实例内递增不重复,不保证跨 adapter 实例(跨实现
 * 切换、进程重启后新建的 adapter 实例)全局唯一——`(impl, seq)` 相同的记录可能因此在同一
 * 台账里出现不止一条(旧的已归档,新的是当前活跃化身)。化身按时间顺序追加进数组,所以
 * `(impl, seq)` 相同的多条记录里,数组下标最大的那条才是当前活跃的;用 `.map` 对所有匹配
 * 项一视同仁地改写,会连带篡改已经归档的旧记录。这里只精确定位并改写最后一条匹配记录,
 * 更早的同键记录原样保留。
 */
function patchIncarnationBySeq(
  incarnations: Incarnation[],
  impl: Incarnation['impl'],
  seq: number,
  patch: Partial<Incarnation>
): Incarnation[] {
  let lastMatchIndex = -1
  for (let i = 0; i < incarnations.length; i++) {
    if (incarnations[i].impl === impl && incarnations[i].seq === seq) lastMatchIndex = i
  }
  if (lastMatchIndex === -1) return incarnations
  return incarnations.map((inc, i) => (i === lastMatchIndex ? { ...inc, ...patch } : inc)) as Incarnation[]
}

/**
 * §5.3 化身接续:把 task 的状态置回 running,供接续产出的新化身使用。
 *
 * 2026-08-31 状态机修正后,halted→running 是普通续办边(applyStatusTransition 正常校验,
 * 顺带清掉上一次停止的 halt evidence);唯一终态 closed 没有"接续复活"出边——send_to_worker
 * 入队前的把关已对 closed 硬拒绝,走不到这里。
 *
 * 已经是 running 的(如台账的终态回调还没追上 adapter 的真实状态,接续发生前 task.status
 * 本就还是 running)不需要任何迁移,直接原样返回。
 */
function reopenTaskForContinuation(task: LedgerWorker['task'], now: string): LedgerWorker['task'] {
  if (task.status === 'running') return task
  return applyStatusTransition(task, 'running', { now })
}

/**
 * reconcileOnStartup 专用:把 task 状态迁移到目标状态,目标不可从当前状态一步直达时先跳一步
 * running。VALID_TRANSITIONS 里 `queued` 只有到 `running`/`cancelled` 的边,没有到
 * `waiting_input`/`failed` 的直达边——但巡检可能在极窄的竞态窗口里撞见"task.status 仍是
 * queued、主线化身却已经真实 running/idle/判死"的台账(spawnWorker 落初始记录与落
 * spawn 成功后的第二次提交之间若进程崩溃,见 harness.ts 顶部锁纪律注释),此时直接
 * applyStatusTransition 会抛 InvalidTaskTransitionError。这里镜像 spawnWorker 失败路径
 * 已经用过的"queued→running→失败/目标状态"两跳写法,不新增状态机边、不绕开 canTransition
 * 校验(仍然全程只用 applyStatusTransition,只是必要时多套一层)。
 */
function transitionTaskTo(
  task: LedgerWorker['task'],
  to: TaskStatus,
  opts: { now: string; halt?: TaskHaltEvidence; closed?: { by: 'manager_stop' | 'admin' | 'system' | 'migration'; note?: string } }
): LedgerWorker['task'] {
  if (canTransition(task.status, to)) {
    return applyStatusTransition(task, to, opts)
  }
  const hopped = applyStatusTransition(task, 'running', { now: opts.now })
  return applyStatusTransition(hopped, to, opts)
}

// re-export for callers that only import from harness.ts
export type { HarnessEvent, HarnessEventKind } from './worker-events'
export type { InboxItem } from './inbox'

function executionState(running: boolean, unknown: boolean): 'running' | 'idle' | 'unknown' {
  return running ? 'running' : unknown ? 'unknown' : 'idle'
}
