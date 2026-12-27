import { createHash, randomUUID } from 'node:crypto'
import { assertExecutionProtection, ExecutionProtectionError } from '../engine/execution-protection.js'
import { callNonStreaming, parseLlmJson } from '../engine/llm-adapter.js'
import {
  createUserMessage,
  type EngineMessage,
  type LLMRequestEvent,
  type ToolBatchContext,
  type ToolCallResult,
  type ToolDefinition,
} from '../engine/types.js'
import type { ChannelMessage } from '../types.js'
import type { ManagerKey } from './types.js'
import type { ManagerEpisodeUsage, ManagerTraceWriter } from './trace-types.js'
import type {
  ManagerSessionStore,
  PendingDelegationCallSummary,
  PendingDelegationRecord,
} from './session-store.js'
import { summarizeSpanInput, summarizeSpanOutput } from './span-summary.js'
import { runWithFrozenWorkerContext, type WorkerToolsContext } from './tools/worker-tools.js'
import { DELEGATION_REVIEW_PROMPT } from './delegation-review-prompt.js'

const DISPATCH_TOOLS = new Set(['spawn_worker', 'send_to_worker'])
/** 同一派工方案（批次内容指纹）被语义拒绝上限；仅计 revise/uncertain。 */
const MAX_REJECTS_PER_BATCH = 2
/** 同一派工目标连续被语义拒绝上限；任一涉及该目标的 allow 清零。 */
const MAX_CONSECUTIVE_REJECTS_PER_TARGET = 5
/** 近期已结算记录环缓冲区上限（仅用于 cancel_pending_delegation 状态精确反馈）。 */
const MAX_RECENT_SETTLED = 32
const MAX_SILENT_RECEIPTS = 16

const fingerprint = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** 派工复核门关闭原因（优先级：repeat_batch > target_stalled）。 */
export type GateClosedReason = 'repeat_batch' | 'target_stalled'

/** 跨异步回合共享的派工复核门控函数。 */
export type DelegationReviewGate = (context: ToolBatchContext) => Promise<ReadonlyArray<ToolDefinition>>

export interface ReviewIssue {
  readonly call_ids: string[]
  readonly source_quote: string
  readonly handoff_quote: string
  readonly impact: string
}

export interface ReviewVerdict {
  readonly verdict: 'allow' | 'revise' | 'uncertain'
  readonly issues: ReviewIssue[]
}

export type DelegationReviewOutcome =
  | 'allow'
  | 'failed_open'
  | 'dispatch_failed'
  | 'revise'
  | 'uncertain'
  | 'gate_closed'
  | 'cancelled'
  | 'interrupted_by_restart'

export interface DelegationReviewObservation {
  readonly reviewId?: string
  readonly originEpisodeId?: string
  readonly outcome: DelegationReviewOutcome
  readonly snapshotSha256: string
  readonly callIds: string[]
  readonly verdict?: ReviewVerdict
  readonly closed_reason?: GateClosedReason
  readonly technical_error?: string
  readonly dispatch_results?: ReadonlyArray<SettledDelegationDispatchResult>
}

export interface CancelPendingDelegationResult {
  readonly status: 'cancelled' | 'already_dispatching' | 'already_settled' | 'not_found' | 'unavailable'
  readonly review_id: string
  readonly phase?: 'reviewing' | 'dispatching'
  readonly message: string
}

export interface PendingDelegationSnapshot {
  readonly review_id: string
  readonly episode_id: string
  readonly phase: 'reviewing' | 'dispatching'
  readonly created_at: string
  readonly calls: ReadonlyArray<PendingDelegationCallSummary>
}

export interface SettledDelegationDispatchResult {
  readonly call_id: string
  readonly name: 'spawn_worker' | 'send_to_worker'
  readonly target: string
  readonly summary: string
  readonly dispatched: boolean
  readonly is_error: boolean
  readonly output: string
  readonly worker_id?: string
  readonly delivery_id?: string
}

export interface SettledDelegationReceipt {
  readonly review_id: string
  readonly settled_at: string
  readonly calls: ReadonlyArray<SettledDelegationDispatchResult>
}

export interface DelegationReviewWakePayload {
  readonly reviewId: string
  readonly outcome: Exclude<DelegationReviewOutcome, 'allow' | 'cancelled'>
  readonly reviewStatus: 'passed' | 'failed_open' | 'rejected' | 'gate_closed' | 'interrupted'
  readonly closedReason?: GateClosedReason
  readonly unlock?: { readonly requires_human_input: true }
  readonly reviewError?: string
  readonly issues?: ReadonlyArray<ReviewIssue>
  readonly calls: ReadonlyArray<PendingDelegationCallSummary | SettledDelegationDispatchResult>
  readonly interruptedPhase?: 'reviewing' | 'dispatching'
  readonly instruction: string
}

export function parseDelegationReview(text: string, callIds: ReadonlySet<string>): ReviewVerdict {
  const value = parseLlmJson(text) as ReviewVerdict
  if (!value || Array.isArray(value) || !['allow', 'revise', 'uncertain'].includes(value.verdict) || !Array.isArray(value.issues)
    || (value.verdict === 'allow') !== (value.issues.length === 0)) throw new Error('Invalid review verdict')
  for (const issue of value.issues) {
    if (!issue || !Array.isArray(issue.call_ids) || !issue.call_ids.length
      || issue.call_ids.some((id: unknown) => typeof id !== 'string' || !callIds.has(id))
      || !(['source_quote', 'handoff_quote', 'impact'] as const).every(key => typeof issue[key] === 'string')
      || !issue.source_quote || !issue.impact) throw new Error('Invalid review attribution/evidence')
  }
  return value
}

/** Match only host-rendered, visible human input. Retained sources follow the existing history lifetime. */
export function attachManagerHumanSources(
  messages: ReadonlyArray<EngineMessage>,
  sources: ReadonlyArray<{ text: string; messages: ReadonlyArray<ChannelMessage> }>,
): EngineMessage[] {
  return messages.map(message => {
    if (message.role !== 'user' || !('content' in message) || message.managerHumanSource) return message
    let text: string | undefined
    if (typeof message.content === 'string') text = message.content
    else if (message.content[0]?.type === 'text') text = message.content[0].text
    const source = sources.find(source => source.text === text)
    return source ? { ...message, managerHumanSource: structuredClone(source.messages) } : message
  })
}

// 剥离每轮随机生成的 id / timestamp 以及内部状态，保持跨回合滚动摘要前缀字节一致以命中前缀缓存。
function visibleMessages(messages: ReadonlyArray<EngineMessage>): unknown[] {
  return messages.map(message => {
    if (message.role === 'assistant') {
      return {
        role: 'assistant',
        content: message.content.filter(block => block.type !== 'raw_reasoning'),
        ...(message.stopReason !== undefined ? { stopReason: message.stopReason } : {}),
      }
    }
    if ('toolResults' in message) {
      return { role: message.role, toolResults: message.toolResults }
    }
    return { role: 'user', content: message.content }
  })
}

function dispatchTargetKey(call: ToolBatchContext['calls'][number]): string {
  if (call.name === 'spawn_worker') return 'spawn'
  const raw = call.input?.worker_id
  const workerId = typeof raw === 'string' ? raw.trim() : ''
  return workerId ? `worker:${workerId}` : 'send_unknown'
}

function previewText(value: unknown, max = 140): string {
  if (typeof value !== 'string') return ''
  const collapsed = value.replace(/\s+/g, ' ').trim()
  return collapsed.length > max ? `${collapsed.slice(0, max - 1)}…` : collapsed
}

export function summarizeDispatchCall(call: ToolBatchContext['calls'][number]): PendingDelegationCallSummary {
  const name = call.name === 'spawn_worker' ? 'spawn_worker' : 'send_to_worker'
  const target = dispatchTargetKey(call)
  const rawSummary = name === 'spawn_worker'
    ? [previewText(call.input?.title, 60), previewText(call.input?.prompt, 100)].filter(Boolean).join('：')
    : previewText(call.input?.text, 140)
  return {
    call_id: call.id,
    name,
    target,
    summary: rawSummary || name,
  }
}

// 固定将静态/主历史置于动态字段之前，避免新增人类消息或工具面变化击穿 300K 前缀缓存。
function buildSnapshot(context: ToolBatchContext, snapshotMessages: ReadonlyArray<EngineMessage>) {
  return {
    managerSystem: context.systemPrompt,
    managerMessages: visibleMessages(snapshotMessages),
    tools: context.tools.map(tool => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })),
    originalSource: snapshotMessages.flatMap(message => message.role === 'user' && 'managerHumanSource' in message ? message.managerHumanSource ?? [] : []),
    proposedCalls: structuredClone(context.calls),
  }
}

function rebindIssues(
  cached: ReadonlyArray<ReviewIssue>,
  callIds: ReadonlyArray<string>,
  fallbackSourceQuote: string,
  fallbackImpact: string,
  previousBatchCallIds?: ReadonlyArray<string>,
): ReviewIssue[] {
  if (cached.length > 0) {
    return cached.map(issue => {
      const mapped = previousBatchCallIds
        ? issue.call_ids.map(id => {
          const idx = previousBatchCallIds.indexOf(id)
          return idx >= 0 && idx < callIds.length ? callIds[idx] : undefined
        }).filter((id): id is string => id !== undefined)
        : []
      return { ...issue, call_ids: mapped.length > 0 ? mapped : [...callIds] }
    })
  }
  return [{ call_ids: [...callIds], source_quote: fallbackSourceQuote, handoff_quote: '', impact: fallbackImpact }]
}

export function sanitizeReviewError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const scrubbed = raw
    .replace(/\b(xox[abpr]-[A-Za-z0-9-]+|xapp-[A-Za-z0-9-]+|sk-[A-Za-z0-9_-]{12,}|Bearer\s+[^\s"']+)/gi, '[REDACTED]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[URL_REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
  return scrubbed.length > 300 ? `${scrubbed.slice(0, 297)}...` : (scrubbed || 'unknown review error')
}

const HUMAN_FACING_PAUSE_NOTE = '对外回复用户时一律从“我”的业务视角表达，严禁提及派工复核、目标暂停、复核门/闸门、熔断、派工通道、派工方案、执行器或内部状态字段；直接说清哪件事停下了、具体卡在哪个业务问题/冲突、明确这项不会自动继续（等你确认后才接着办，不暗示“通道恢复”），并给出可一句话拍板的下一步建议。'

function buildDeferredInstruction(params: {
  readonly closedReason?: GateClosedReason
  readonly verdict?: ReviewVerdict
  readonly hasOpenTargetsInBatch: boolean
}): string {
  const { closedReason, verdict, hasOpenTargetsInBatch } = params
  if (closedReason === 'repeat_batch') {
    return `该完全相同的派工方案已被语义复核拒绝 ${MAX_REJECTS_PER_BATCH} 次，不再重复提交且不会自动恢复（需用户新消息确认后才可重用原方案）。请针对上述具体问题实质修订后重派；若无法自行消除，请保留当前结果并向用户说明卡点请其拍板。${HUMAN_FACING_PAUSE_NOTE}`
  }
  if (closedReason === 'target_stalled') {
    return hasOpenTargetsInBatch
      ? `该派工目标已连续 ${MAX_CONSECUTIVE_REJECTS_PER_TARGET} 次未通过派工复核，当前目标已暂停且不会自动恢复（需用户新消息确认后解除）。请停止继续向该目标派工，也不要另开新执行器（spawn_worker）接替同一任务绕过暂停，保留当前结果并向用户说明这项任务反复卡在哪个具体业务问题上，请用户拍板下一步做法；同批其它未暂停的无关目标可拆出独立派发。${HUMAN_FACING_PAUSE_NOTE}`
      : `该派工目标已连续 ${MAX_CONSECUTIVE_REJECTS_PER_TARGET} 次未通过派工复核，当前目标已暂停且不会自动恢复（需用户新消息确认后解除）。请停止继续向该目标派工，也不要另开新执行器（spawn_worker）接替同一任务绕过暂停；保留当前结果，直接向用户说明这项任务反复卡在哪个具体业务问题上，请用户拍板下一步做法。其它无关任务仍可照常推进。${HUMAN_FACING_PAUSE_NOTE}`
  }
  if (verdict?.verdict === 'uncertain') {
    return '复核发现需由用户裁决的歧义，本次未派工；不要自行猜测重派，直接向用户确认。对外提问时只说业务上的分歧或待确认选项，不提及派工复核、未派工或其它内部校验机制。'
  }
  return '本批派工尚未执行。针对上述具体问题修订后重新派发；若与运行中执行器冲突，先停手或收窄旧执行器，再派新任务；若问题无法消除，直接向用户说明具体业务缺口与待拍板选项，不要向用户提及派工复核、熔断、通道或执行器等内部机制。'
}

/** 会话内存级派工复核熔断器：跨异步复核与多轮唤醒保留计数，目标 allow 或新直接人类输入时按规则清零。 */
export class DelegationCircuitBreaker {
  private readonly batchRejects = new Map<string, number>()
  private readonly lastBatchIssues = new Map<string, { readonly callIds: ReadonlyArray<string>; readonly issues: ReadonlyArray<ReviewIssue> }>()
  private readonly targetConsecutiveRejects = new Map<string, number>()
  private readonly lastTargetIssues = new Map<string, ReadonlyArray<ReviewIssue>>()
  /** 按目标维护单调递增拒绝代次，防止并发在途与跨 reset 迟到响应重复扣分。 */
  private readonly targetRejectEpoch = new Map<string, number>()

  snapshotTargetEpochs(batchTargets: ReadonlyArray<{ readonly target: string }>): ReadonlyMap<string, number> {
    return new Map(batchTargets.map(item => [item.target, this.targetRejectEpoch.get(item.target) ?? 0]))
  }

  checkPreClosed(
    batchKey: string,
    batchTargets: ReadonlyArray<{ readonly call: ToolBatchContext['calls'][number]; readonly target: string }>,
    allCallIds: ReadonlyArray<string>,
  ): { readonly closedReason: GateClosedReason; readonly issues: ReviewIssue[]; readonly hasOpenTargetsInBatch: boolean } | undefined {
    const stalledTargets = [...new Set(
      batchTargets.filter(item => (this.targetConsecutiveRejects.get(item.target) ?? 0) >= MAX_CONSECUTIVE_REJECTS_PER_TARGET).map(item => item.target),
    )]
    const closedReason: GateClosedReason | undefined = (this.batchRejects.get(batchKey) ?? 0) >= MAX_REJECTS_PER_BATCH
      ? 'repeat_batch'
      : stalledTargets.length > 0
        ? 'target_stalled'
        : undefined
    if (!closedReason) return undefined
    const issues = closedReason === 'repeat_batch'
      ? rebindIssues(
          this.lastBatchIssues.get(batchKey)?.issues ?? [],
          allCallIds,
          `同一派工方案已被拒绝 ${MAX_REJECTS_PER_BATCH} 次`,
          '该派工方案已暂停。',
          this.lastBatchIssues.get(batchKey)?.callIds,
        )
      : stalledTargets.flatMap(target => rebindIssues(
          this.lastTargetIssues.get(target) ?? [],
          batchTargets.filter(item => item.target === target).map(item => item.call.id),
          `派工目标 ${target} 已连续未通过复核`,
          '该派工目标已暂停。',
        ))
    const hasOpenTargetsInBatch = batchTargets.some(item => (this.targetConsecutiveRejects.get(item.target) ?? 0) < MAX_CONSECUTIVE_REJECTS_PER_TARGET)
    return { closedReason, issues, hasOpenTargetsInBatch }
  }

  recordAllow(batchTargets: ReadonlyArray<{ readonly target: string }>): void {
    for (const item of batchTargets) {
      this.targetConsecutiveRejects.delete(item.target)
      this.lastTargetIssues.delete(item.target)
    }
  }

  recordSemanticReject(
    batchKey: string,
    batchTargets: ReadonlyArray<{ readonly call: ToolBatchContext['calls'][number]; readonly target: string }>,
    allCallIds: ReadonlyArray<string>,
    verdict: ReviewVerdict,
    submittedTargetEpochs?: ReadonlyMap<string, number>,
  ): { readonly closedReason?: GateClosedReason; readonly hasOpenTargetsInBatch: boolean } {
    this.batchRejects.set(batchKey, (this.batchRejects.get(batchKey) ?? 0) + 1)
    this.lastBatchIssues.set(batchKey, { callIds: allCallIds, issues: verdict.issues })

    const attributedIds = new Set(verdict.issues.flatMap(issue => issue.call_ids))
    const attributedTargets = new Set(batchTargets.filter(item => attributedIds.has(item.call.id)).map(item => item.target))
    let anyTargetStalled = false
    for (const target of attributedTargets) {
      const currentCount = this.targetConsecutiveRejects.get(target) ?? 0
      const currentEpoch = this.targetRejectEpoch.get(target) ?? 0
      const submittedEpoch = submittedTargetEpochs?.get(target) ?? currentEpoch
      const isCurrentWave = submittedEpoch === currentEpoch
      let next = currentCount
      if (isCurrentWave) {
        next = currentCount + 1
        this.targetConsecutiveRejects.set(target, next)
        this.targetRejectEpoch.set(target, currentEpoch + 1)
      }
      if (isCurrentWave || !this.lastTargetIssues.has(target)) {
        const targetCallIds = new Set(batchTargets.filter(item => item.target === target).map(item => item.call.id))
        this.lastTargetIssues.set(target, verdict.issues.filter(issue => issue.call_ids.some(id => targetCallIds.has(id))))
      }
      if (next >= MAX_CONSECUTIVE_REJECTS_PER_TARGET) anyTargetStalled = true
    }
    const closedReason: GateClosedReason | undefined = anyTargetStalled ? 'target_stalled' : undefined
    const hasOpenTargetsInBatch = batchTargets.some(item => (this.targetConsecutiveRejects.get(item.target) ?? 0) < MAX_CONSECUTIVE_REJECTS_PER_TARGET)
    return { closedReason, hasOpenTargetsInBatch }
  }

  reset(): void {
    this.batchRejects.clear()
    this.lastBatchIssues.clear()
    this.targetConsecutiveRejects.clear()
    this.lastTargetIssues.clear()
  }
}

interface DeferredDispatchCall {
  readonly call: ToolBatchContext['calls'][number]
  readonly callId: string
  readonly tool: ToolDefinition
  readonly summary: PendingDelegationCallSummary
}

interface InFlightDelegationJob {
  readonly reviewId: string
  readonly key: ManagerKey
  readonly originEpisodeId: string
  readonly createdAt: string
  readonly calls: ReadonlyArray<PendingDelegationCallSummary>
  readonly abortController: AbortController
  phase: 'reviewing' | 'dispatching'
  cancelled: boolean
  cancelReason?: string
  shutdownAborted: boolean
  promise: Promise<void>
}

export interface DelegationReviewCoordinatorOptions {
  readonly store?: Pick<ManagerSessionStore, 'loadPendingDelegations' | 'upsertPendingDelegation' | 'removePendingDelegation' | 'listKeysWithPendingDelegations'>
  readonly traceWriter?: ManagerTraceWriter
  readonly managerKeyForTrace?: (key: ManagerKey) => ManagerKey
  readonly onWakeResult?: (key: ManagerKey, payload: DelegationReviewWakePayload) => void | Promise<void>
  readonly observe?: (observation: DelegationReviewObservation) => void
  readonly now?: () => Date
}

function parseDispatchResultMetadata(
  _name: 'spawn_worker' | 'send_to_worker',
  result: ToolCallResult,
): { readonly worker_id?: string; readonly delivery_id?: string; readonly failed: boolean } {
  if (result.isError) return { failed: true }
  try {
    const parsed = JSON.parse(result.output) as Record<string, unknown>
    const workerId = typeof parsed.worker_id === 'string' && parsed.worker_id ? parsed.worker_id : undefined
    const deliveryId = typeof parsed.delivery_id === 'string' && parsed.delivery_id ? parsed.delivery_id : undefined
    const statusFailed = parsed.status === 'failed' || parsed.error !== undefined || parsed.dispatched === false
    return { worker_id: workerId, delivery_id: deliveryId, failed: statusFailed }
  } catch {
    return { failed: false }
  }
}

/** 协调异步后台派工复核、会话级熔断、宿主代派发与两阶段崩溃恢复记录。 */
export class DelegationReviewCoordinator {
  private readonly breakers = new Map<ManagerKey, DelegationCircuitBreaker>()
  private readonly inFlight = new Map<ManagerKey, Map<string, InFlightDelegationJob>>()
  private readonly silentReceipts = new Map<ManagerKey, SettledDelegationReceipt[]>()
  private readonly recentSettled = new Map<ManagerKey, Map<string, 'completed' | 'cancelled'>>()
  private readonly ownedReviewIds = new Set<string>()
  private disposed = false

  constructor(private readonly options: DelegationReviewCoordinatorOptions = {}) {}

  private breakerFor(key: ManagerKey): DelegationCircuitBreaker {
    let breaker = this.breakers.get(key)
    if (!breaker) {
      breaker = new DelegationCircuitBreaker()
      this.breakers.set(key, breaker)
    }
    return breaker
  }

  private jobsFor(key: ManagerKey): Map<string, InFlightDelegationJob> {
    let jobs = this.inFlight.get(key)
    if (!jobs) {
      jobs = new Map()
      this.inFlight.set(key, jobs)
    }
    return jobs
  }

  private recordSettledState(key: ManagerKey, reviewId: string, state: 'completed' | 'cancelled'): void {
    let map = this.recentSettled.get(key)
    if (!map) {
      map = new Map()
      this.recentSettled.set(key, map)
    }
    if (map.has(reviewId)) map.delete(reviewId)
    map.set(reviewId, state)
    while (map.size > MAX_RECENT_SETTLED) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  hasInFlight(key: ManagerKey): boolean {
    return (this.inFlight.get(key)?.size ?? 0) > 0
  }

  listInFlight(key: ManagerKey): PendingDelegationSnapshot[] {
    const jobs = this.inFlight.get(key)
    if (!jobs || jobs.size === 0) return []
    return [...jobs.values()].map(job => ({
      review_id: job.reviewId,
      episode_id: job.originEpisodeId,
      phase: job.phase,
      created_at: job.createdAt,
      calls: job.calls,
    }))
  }

  takeSilentReceipts(key: ManagerKey): SettledDelegationReceipt[] {
    const receipts = this.silentReceipts.get(key)
    if (!receipts || receipts.length === 0) return []
    this.silentReceipts.delete(key)
    return receipts
  }

  resetForDirectHumanInput(key: ManagerKey): void {
    this.breakers.get(key)?.reset()
  }

  async waitForPending(key?: ManagerKey): Promise<void> {
    const waitKey = async (targetKey: ManagerKey): Promise<void> => {
      for (;;) {
        const jobs = [...(this.inFlight.get(targetKey)?.values() ?? [])]
        if (jobs.length === 0) break
        await Promise.allSettled(jobs.map(job => job.promise))
      }
    }
    if (key !== undefined) {
      await waitKey(key)
      return
    }
    for (const targetKey of [...this.inFlight.keys()]) {
      await waitKey(targetKey)
    }
  }

  async cancel(key: ManagerKey, reviewId: string, reason?: string): Promise<CancelPendingDelegationResult> {
    const job = this.inFlight.get(key)?.get(reviewId)
    if (!job) {
      const settled = this.recentSettled.get(key)?.get(reviewId)
      if (settled === 'cancelled') {
        return { status: 'already_settled', review_id: reviewId, message: '该派工复核此前已取消。' }
      }
      if (settled === 'completed') {
        return {
          status: 'already_settled',
          review_id: reviewId,
          message: '该派工复核已结算，无法从复核队列取消；请检查执行器状态或最新唤醒事件。',
        }
      }
      return { status: 'not_found', review_id: reviewId, message: '未找到对应的在途后台派工复核。' }
    }
    if (job.phase === 'dispatching') {
      return {
        status: 'already_dispatching',
        review_id: reviewId,
        phase: 'dispatching',
        message: '该派工已通过或故障直放行并进入实际派发阶段，无法取消复核；请在收到派发结果或 Worker 事件后使用 Worker 控制工具处理。',
      }
    }
    job.cancelled = true
    job.cancelReason = reason
    job.abortController.abort()
    this.inFlight.get(key)?.delete(reviewId)
    this.recordSettledState(key, reviewId, 'cancelled')
    await this.options.store?.removePendingDelegation(key, reviewId)
    this.ownedReviewIds.delete(reviewId)
    return {
      status: 'cancelled',
      review_id: reviewId,
      phase: 'reviewing',
      message: '已取消该在途后台派工复核，不会自动派发。',
    }
  }

  /** 启动恢复：清理重启前残留的 pending-delegations.json，并显式唤醒主控决定是否重派。 */
  async recoverInterruptedDelegations(): Promise<void> {
    if (!this.options.store || this.disposed) return
    const wakePromises: Array<Promise<void>> = []
    const keys = await this.options.store.listKeysWithPendingDelegations()
    for (const key of keys) {
      if (this.disposed) return
      const records = await this.options.store.loadPendingDelegations(key)
      for (const record of records) {
        if (this.disposed) return
        if (
          this.inFlight.get(key)?.has(record.review_id) ||
          this.ownedReviewIds.has(record.review_id) ||
          this.recentSettled.get(key)?.has(record.review_id)
        ) {
          continue
        }
        await this.options.store.removePendingDelegation(key, record.review_id)
        const instruction = record.phase === 'dispatching'
          ? '进程在后台派工执行阶段重启，不确定本次派工是否已送达执行器。请先使用 get_worker_state / list_workers 核实目标执行器状态，再决定是否补派或向人类说明；如需告知人类，只说“刚才服务重启中断了这项任务的推进，正在核对现状”，不要提及后台派工或执行器。'
          : '进程在后台派工复核阶段重启，本批派工确定尚未派发。请结合当前对话状态决定是否重新派发或向人类说明；如需告知人类，只说“刚才服务重启中断了这项任务的推进”，不要提及后台派工复核阶段或执行器。'
        if (this.options.onWakeResult) {
          wakePromises.push(Promise.resolve(this.options.onWakeResult(key, {
            reviewId: record.review_id,
            outcome: 'interrupted_by_restart',
            reviewStatus: 'interrupted',
            interruptedPhase: record.phase,
            calls: record.calls,
            instruction,
          })))
        }
      }
    }
    await Promise.allSettled(wakePromises)
  }

  /** 进程优雅关闭：仅中止内存中的后台复核请求，保留磁盘 pending-delegations.json 供下次启动恢复。 */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const jobs of this.inFlight.values()) {
      for (const job of jobs.values()) {
        job.shutdownAborted = true
        job.abortController.abort()
      }
    }
  }

  gateForSession(sessionOptions: {
    readonly key: ManagerKey
    readonly episodeId: string
    readonly sources: () => ReadonlyArray<{ text: string; messages: ReadonlyArray<ChannelMessage> }>
    readonly onPendingSpawnSubmitted?: () => void
    readonly captureWorkerContext?: () => WorkerToolsContext | undefined
  }): DelegationReviewGate {
    const key = sessionOptions.key
    const breaker = this.breakerFor(key)

    return async (context: ToolBatchContext): Promise<ReadonlyArray<ToolDefinition>> => {
      const dispatches = context.calls.filter(call => DISPATCH_TOOLS.has(call.name))
      if (!dispatches.length) return context.tools

      const allCallIds = dispatches.map(call => call.id)
      const batchKey = fingerprint(dispatches.map(call => [call.name, call.input]))
      const batchTargets = dispatches.map(call => ({ call, target: dispatchTargetKey(call) }))
      const snapshotMessages = attachManagerHumanSources(context.messages, sessionOptions.sources())
      const snapshot = buildSnapshot(context, snapshotMessages)
      const snapshotSha256 = fingerprint(snapshot)

      const preClosed = breaker.checkPreClosed(batchKey, batchTargets, allCallIds)
      if (preClosed) {
        const observation: DelegationReviewObservation = {
          originEpisodeId: sessionOptions.episodeId,
          outcome: 'gate_closed',
          snapshotSha256,
          callIds: allCallIds,
          verdict: { verdict: 'uncertain', issues: preClosed.issues },
          closed_reason: preClosed.closedReason,
        }
        this.options.observe?.(observation)
        this.recordOriginSpan(sessionOptions.episodeId, observation)
        const instruction = buildDeferredInstruction({
          closedReason: preClosed.closedReason,
          hasOpenTargetsInBatch: preClosed.hasOpenTargetsInBatch,
        })
        return context.tools.map(tool => !DISPATCH_TOOLS.has(tool.name) ? tool : {
          ...tool,
          call: async (_input, callContext) => {
            const call = dispatches.find(item => context.callIds.get(item.id) === callContext.toolCallId)
            const ids = call ? [call.id] : []
            return {
              isError: true,
              output: JSON.stringify({
                status: 'gate_closed',
                closed_reason: preClosed.closedReason,
                dispatched: false,
                unlock: { requires_human_input: true },
                affected_call_ids: ids,
                issues: preClosed.issues.filter(item => item.call_ids.some(id => ids.includes(id))),
                other_call_issues: preClosed.issues.filter(item => !item.call_ids.some(id => ids.includes(id))),
                instruction,
              }),
            }
          },
        })
      }

      const reviewId = randomUUID()
      const deferredCalls: DeferredDispatchCall[] = dispatches.map(call => {
        const tool = context.tools.find(item => item.name === call.name)
        if (!tool) throw new Error(`delegation_review: missing tool definition for ${call.name}`)
        return {
          call: structuredClone(call),
          callId: context.callIds.get(call.id) ?? call.id,
          tool,
          summary: summarizeDispatchCall(call),
        }
      })
      const callSummaries = deferredCalls.map(item => item.summary)
      const hasSpawnCall = deferredCalls.some(item => item.call.name === 'spawn_worker')
      const capturedWorkerContext = sessionOptions.captureWorkerContext?.()
      let submitPromise: Promise<void> | undefined

      const submitOnce = (): Promise<void> => {
        if (submitPromise) return submitPromise
        const submittedTargetEpochs = breaker.snapshotTargetEpochs(batchTargets)
        submitPromise = (async () => {
          if (this.disposed) return
          const createdAt = (this.options.now?.() ?? new Date()).toISOString()
          const record: PendingDelegationRecord = {
            review_id: reviewId,
            episode_id: sessionOptions.episodeId,
            phase: 'reviewing',
            created_at: createdAt,
            calls: callSummaries,
          }
          this.ownedReviewIds.add(reviewId)
          try {
            await this.options.store?.upsertPendingDelegation(key, record)
          } catch (error) {
            this.ownedReviewIds.delete(reviewId)
            throw error
          }
          if (this.disposed) return
          if (hasSpawnCall) sessionOptions.onPendingSpawnSubmitted?.()

          const abortController = new AbortController()
          const job: InFlightDelegationJob = {
            reviewId,
            key,
            originEpisodeId: sessionOptions.episodeId,
            createdAt,
            calls: callSummaries,
            abortController,
            phase: 'reviewing',
            cancelled: false,
            shutdownAborted: false,
            promise: Promise.resolve(),
          }
          this.jobsFor(key).set(reviewId, job)

          job.promise = this.runBackgroundReview({
            job,
            context,
            snapshot,
            snapshotSha256,
            allCallIds,
            batchKey,
            batchTargets,
            submittedTargetEpochs,
            deferredCalls,
            capturedWorkerContext,
            record,
          }).catch((error) => {
            console.error(`[DelegationReview] background job failed for ${reviewId}:`, error)
          }).finally(() => {
            const jobs = this.inFlight.get(key)
            if (jobs?.get(reviewId) === job) {
              jobs.delete(reviewId)
              if (jobs.size === 0) this.inFlight.delete(key)
            }
          })
        })()
        return submitPromise
      }

      const instruction = '本批派工已转入后台异步复核，不会阻塞当前对话。请直接向人类回复或结束本轮，不要重复提交相同派工；复核通过后宿主将自动派发，若复核故障直放行、要求修订或派发出错，系统会自动唤醒你处理。对外只需简述“已开始处理/安排推进”，不要向人类提及后台异步复核、派工复核或执行器。'
      return context.tools.map(tool => !DISPATCH_TOOLS.has(tool.name) ? tool : {
        ...tool,
        call: async (_input, callContext) => {
          await submitOnce()
          const call = dispatches.find(item => context.callIds.get(item.id) === callContext.toolCallId)
          const ids = call ? [call.id] : []
          return {
            isError: false,
            output: JSON.stringify({
              status: 'review_pending',
              review_id: reviewId,
              dispatched: false,
              async_background: true,
              affected_call_ids: ids,
              instruction,
            }),
          }
        },
      })
    }
  }

  private recordOriginSpan(episodeId: string, observation: DelegationReviewObservation): void {
    const writer = this.options.traceWriter
    if (!writer || !episodeId) return
    const now = (this.options.now?.() ?? new Date()).toISOString()
    try {
      writer.appendSpan(episodeId, {
        span_id: `delegation-review-${observation.reviewId ?? randomUUID()}`,
        parent_span_id: `root-${episodeId}`,
        type: 'decision',
        status: observation.technical_error ? 'failed' : 'completed',
        started_at: now,
        ended_at: now,
        duration_ms: 0,
        details: { kind: 'delegation_review', ...observation },
      })
    } catch { /* span persistence failure never blocks tool execution */ }
  }

  private async runBackgroundReview(params: {
    readonly job: InFlightDelegationJob
    readonly context: ToolBatchContext
    readonly snapshot: ReturnType<typeof buildSnapshot>
    readonly snapshotSha256: string
    readonly allCallIds: string[]
    readonly batchKey: string
    readonly batchTargets: ReadonlyArray<{ readonly call: ToolBatchContext['calls'][number]; readonly target: string }>
    readonly submittedTargetEpochs: ReadonlyMap<string, number>
    readonly deferredCalls: ReadonlyArray<DeferredDispatchCall>
    readonly capturedWorkerContext: WorkerToolsContext | undefined
    readonly record: PendingDelegationRecord
  }): Promise<void> {
    const { job, context, snapshot, snapshotSha256, allCallIds, batchKey, batchTargets, submittedTargetEpochs, deferredCalls, capturedWorkerContext, record } = params
    const key = job.key
    const startedAtMs = Date.now()
    const requestEvents: LLMRequestEvent[] = []
    let verdict: ReviewVerdict | undefined
    let technicalError: string | undefined

    try {
      const response = await callNonStreaming(context.adapter, {
        assertExecutionProtectionReady: context.assertExecutionProtectionReady,
        systemPrompt: DELEGATION_REVIEW_PROMPT,
        messages: [createUserMessage(JSON.stringify(snapshot))],
        model: context.model,
        thinking: context.thinking,
        tools: [],
        responseFormat: { type: 'json_object' },
        signal: job.abortController.signal,
        configChangedSignal: context.configChangedSignal,
        subscribeConfigChanged: context.subscribeConfigChanged,
        configGeneration: context.configGeneration,
        initialConfigGeneration: context.initialConfigGeneration,
        onConfigChanged: context.onConfigChanged,
        retryPolicy: { maxRetries: 1, disableConnectionRecovery: true },
        onRequestLifecycle: (event) => {
          requestEvents.push({ ...event, ...(event.usage ? { usage: { ...event.usage } } : {}) })
        },
      })
      if (job.cancelled || job.shutdownAborted || this.disposed) {
        await this.settleAbortedReview(job, startedAtMs, snapshotSha256, allCallIds, requestEvents)
        return
      }
      if (response.stopReason !== 'end_turn') {
        throw new Error(`Review response incomplete: ${response.stopReason}`)
      }
      const replyText = response.content.filter(block => block.type === 'text').map(block => block.text).join('')
      verdict = parseDelegationReview(replyText, new Set(allCallIds))
    } catch (error) {
      if (job.cancelled || job.shutdownAborted || this.disposed) {
        await this.settleAbortedReview(job, startedAtMs, snapshotSha256, allCallIds, requestEvents)
        return
      }
      if (error instanceof ExecutionProtectionError) {
        await this.cancel(key, job.reviewId, error.message)
        await this.settleAbortedReview(job, startedAtMs, snapshotSha256, allCallIds, requestEvents)
        return
      }
      technicalError = sanitizeReviewError(error)
    }

    const breaker = this.breakerFor(key)
    const shouldDispatch = technicalError !== undefined || verdict?.verdict === 'allow'
    if (shouldDispatch) {
      job.phase = 'dispatching'
      await this.options.store?.upsertPendingDelegation(key, { ...record, phase: 'dispatching' })
      if (job.shutdownAborted || this.disposed) return

      const reviewTraceId = `delegation-review-${job.reviewId}`
      const spawnedWorkerIds: string[] = []
      const dispatchResults: SettledDelegationDispatchResult[] = []
      const dispatchSpans: Array<{
        readonly call: DeferredDispatchCall
        readonly startedAtMs: number
        readonly endedAtMs: number
        readonly result: ToolCallResult
        readonly meta: ReturnType<typeof parseDispatchResultMetadata>
      }> = []

      const executeAll = async (): Promise<void> => {
        for (const item of deferredCalls) {
          const callStart = Date.now()
          let callResult: ToolCallResult
          try {
            if (context.assertExecutionProtectionReady) await assertExecutionProtection(context.assertExecutionProtectionReady)
            callResult = await item.tool.call(item.call.input, { toolCallId: item.callId })
          } catch (error) {
            callResult = {
              isError: true,
              output: error instanceof Error ? error.message : String(error),
            }
          }
          const callEnd = Date.now()
          const callName = item.call.name === 'spawn_worker' ? 'spawn_worker' : 'send_to_worker'
          const meta = parseDispatchResultMetadata(callName, callResult)
          if (callName === 'spawn_worker' && meta.worker_id && !callResult.isError && !spawnedWorkerIds.includes(meta.worker_id)) {
            spawnedWorkerIds.push(meta.worker_id)
          }
          dispatchSpans.push({ call: item, startedAtMs: callStart, endedAtMs: callEnd, result: callResult, meta })
          dispatchResults.push({
            call_id: item.call.id,
            name: callName,
            target: item.summary.target,
            summary: item.summary.summary,
            dispatched: !meta.failed,
            is_error: callResult.isError || meta.failed,
            output: callResult.output,
            ...(meta.worker_id ? { worker_id: meta.worker_id } : {}),
            ...(meta.delivery_id ? { delivery_id: meta.delivery_id } : {}),
          })
        }
      }

      if (capturedWorkerContext) {
        const frozenContext: WorkerToolsContext = {
          ...capturedWorkerContext,
          episodeId: reviewTraceId,
          onWorkerSpawned: (workerId: string) => {
            if (!spawnedWorkerIds.includes(workerId)) spawnedWorkerIds.push(workerId)
          },
        }
        await runWithFrozenWorkerContext(frozenContext, executeAll)
      } else {
        await executeAll()
      }

      await this.options.store?.removePendingDelegation(key, job.reviewId)
      this.recordSettledState(key, job.reviewId, 'completed')
      this.ownedReviewIds.delete(job.reviewId)

      const anyDispatchError = dispatchResults.some(item => item.is_error || !item.dispatched)
      if (!technicalError && verdict?.verdict === 'allow') {
        breaker.recordAllow(batchTargets)
      }

      const outcome: DelegationReviewOutcome = technicalError !== undefined
        ? 'failed_open'
        : anyDispatchError
          ? 'dispatch_failed'
          : 'allow'

      const observation: DelegationReviewObservation = {
        reviewId: job.reviewId,
        originEpisodeId: job.originEpisodeId,
        outcome,
        snapshotSha256,
        callIds: allCallIds,
        ...(verdict ? { verdict } : {}),
        ...(technicalError ? { technical_error: technicalError } : {}),
        dispatch_results: dispatchResults,
      }
      this.options.observe?.(observation)
      this.persistStandaloneTrace({
        key,
        reviewId: job.reviewId,
        originEpisodeId: job.originEpisodeId,
        startedAtMs,
        endedAtMs: Date.now(),
        outcome,
        observation,
        requestEvents,
        dispatchSpans,
        spawnedWorkerIds,
        technicalError,
      })

      if (outcome === 'allow') {
        const queue = this.silentReceipts.get(key) ?? []
        queue.push({
          review_id: job.reviewId,
          settled_at: (this.options.now?.() ?? new Date()).toISOString(),
          calls: dispatchResults,
        })
        while (queue.length > MAX_SILENT_RECEIPTS) queue.shift()
        this.silentReceipts.set(key, queue)
        return
      }

      const instruction = outcome === 'failed_open'
        ? '后台派工复核发生故障，本次按失败直放行策略尝试派发。请按实际回执核对派发结果和报错。若实际执行已正常发出，内部知悉即可，不要向人类提及复核故障或未经复核；执行保护不可用时，请先处理保护故障；仅在实际推进也失败时再重试、修正或以业务语言向人类说明失败原因。'
        : '后台派工复核已通过，但实际执行派工时发生错误。请核对上述失败回执并决定重试、修正参数或向人类报告；如需向人类说明，只说“这一步暂时没能启动/推进失败（具体原因）”，不要提及派工复核已通过或执行器派发等内部过程。'

      void Promise.resolve(this.options.onWakeResult?.(key, {
        reviewId: job.reviewId,
        outcome,
        reviewStatus: outcome === 'failed_open' ? 'failed_open' : 'passed',
        ...(technicalError ? { reviewError: technicalError } : {}),
        calls: dispatchResults,
        instruction,
      })).catch((error) => {
        console.error('[DelegationReview] wake result delivery failed:', error)
      })
      return
    }

    // revise / uncertain path
    const semanticVerdict = verdict!
    if (semanticVerdict.verdict === 'allow') return
    const rejectOutcome = semanticVerdict.verdict
    const { closedReason, hasOpenTargetsInBatch } = breaker.recordSemanticReject(
      batchKey,
      batchTargets,
      allCallIds,
      semanticVerdict,
      submittedTargetEpochs,
    )
    await this.options.store?.removePendingDelegation(key, job.reviewId)
    this.recordSettledState(key, job.reviewId, 'completed')
    this.ownedReviewIds.delete(job.reviewId)

    const outcome: Exclude<DelegationReviewOutcome, 'allow' | 'cancelled'> = closedReason ? 'gate_closed' : rejectOutcome
    const observation: DelegationReviewObservation = {
      reviewId: job.reviewId,
      originEpisodeId: job.originEpisodeId,
      outcome,
      snapshotSha256,
      callIds: allCallIds,
      verdict: semanticVerdict,
      ...(closedReason ? { closed_reason: closedReason } : {}),
    }
    this.options.observe?.(observation)
    this.persistStandaloneTrace({
      key,
      reviewId: job.reviewId,
      originEpisodeId: job.originEpisodeId,
      startedAtMs,
      endedAtMs: Date.now(),
      outcome,
      observation,
      requestEvents,
      dispatchSpans: [],
      spawnedWorkerIds: [],
    })

    const instruction = buildDeferredInstruction({
      closedReason,
      verdict: semanticVerdict,
      hasOpenTargetsInBatch,
    })
    void Promise.resolve(this.options.onWakeResult?.(key, {
      reviewId: job.reviewId,
      outcome,
      reviewStatus: closedReason ? 'gate_closed' : 'rejected',
      ...(closedReason ? { closedReason, unlock: { requires_human_input: true } } : {}),
      issues: semanticVerdict.issues,
      calls: job.calls,
      instruction,
    })).catch((error) => {
      console.error('[DelegationReview] wake result delivery failed:', error)
    })
  }

  private async settleAbortedReview(
    job: InFlightDelegationJob,
    startedAtMs: number,
    snapshotSha256: string,
    allCallIds: string[],
    requestEvents: ReadonlyArray<LLMRequestEvent>,
  ): Promise<void> {
    // 进程关闭/dispose 时保留 pending-delegations.json 与内存终结状态，留待启动恢复唤醒主控。
    if (job.shutdownAborted || this.disposed) return
    const observation: DelegationReviewObservation = {
      reviewId: job.reviewId,
      originEpisodeId: job.originEpisodeId,
      outcome: 'cancelled',
      snapshotSha256,
      callIds: allCallIds,
      ...(job.cancelReason ? { technical_error: `cancelled: ${job.cancelReason}` } : {}),
    }
    this.options.observe?.(observation)
    this.persistStandaloneTrace({
      key: job.key,
      reviewId: job.reviewId,
      originEpisodeId: job.originEpisodeId,
      startedAtMs,
      endedAtMs: Date.now(),
      outcome: 'cancelled',
      observation,
      requestEvents,
      dispatchSpans: [],
      spawnedWorkerIds: [],
    })
  }

  private persistStandaloneTrace(params: {
    readonly key: ManagerKey
    readonly reviewId: string
    readonly originEpisodeId: string
    readonly startedAtMs: number
    readonly endedAtMs: number
    readonly outcome: DelegationReviewOutcome
    readonly observation: DelegationReviewObservation
    readonly requestEvents: ReadonlyArray<LLMRequestEvent>
    readonly dispatchSpans: ReadonlyArray<{
      readonly call: DeferredDispatchCall
      readonly startedAtMs: number
      readonly endedAtMs: number
      readonly result: ToolCallResult
      readonly meta: ReturnType<typeof parseDispatchResultMetadata>
    }>
    readonly spawnedWorkerIds: ReadonlyArray<string>
    readonly technicalError?: string
  }): void {
    const writer = this.options.traceWriter
    if (!writer) return
    const { key, reviewId, originEpisodeId, startedAtMs, endedAtMs, outcome, observation, requestEvents, dispatchSpans, spawnedWorkerIds, technicalError } = params
    const reviewTraceId = `delegation-review-${reviewId}`
    const traceKey = this.options.managerKeyForTrace ? this.options.managerKeyForTrace(key) : key
    const summaryMap: Record<DelegationReviewOutcome, string> = {
      allow: '后台派工复核通过并已派发',
      failed_open: '派工复核失败（已放行）',
      dispatch_failed: '后台派工复核通过但派工执行失败',
      revise: '后台派工复核要求修订',
      uncertain: '后台派工复核发现待确认歧义',
      gate_closed: '后台派工复核触发熔断',
      cancelled: '后台派工复核已取消',
      interrupted_by_restart: '后台派工复核因重启中断',
    }
    const summary = summaryMap[outcome]
    try {
      writer.startEpisode(reviewTraceId, traceKey, {
        type: 'system',
        source: `delegation_review:${reviewId}`,
        summary,
      })
      writer.appendSpan(reviewTraceId, {
        span_id: `root-${reviewTraceId}`,
        type: 'agent_loop',
        started_at: new Date(startedAtMs).toISOString(),
        ended_at: new Date(endedAtMs).toISOString(),
        duration_ms: Math.max(0, endedAtMs - startedAtMs),
        status: 'completed',
        details: {
          kind: 'delegation_review_background',
          review_id: reviewId,
          origin_episode_id: originEpisodeId,
          outcome,
        },
      })
      const usage: { input_tokens: number; output_tokens: number; cache_creation_tokens?: number; cache_read_tokens?: number } = {
        input_tokens: 0,
        output_tokens: 0,
      }
      let hasUsage = false
      for (const ev of requestEvents) {
        writer.appendSpan(reviewTraceId, {
          span_id: `request-${reviewTraceId}-${ev.requestId}`,
          parent_span_id: `root-${reviewTraceId}`,
          type: 'rpc_call',
          status: ev.status,
          started_at: new Date(ev.startedAtMs).toISOString(),
          ...(ev.endedAtMs !== undefined ? {
            ended_at: new Date(ev.endedAtMs).toISOString(),
            duration_ms: ev.endedAtMs - ev.startedAtMs,
          } : {}),
          details: {
            kind: 'llm_request',
            request_observation_version: 1,
            purpose: 'delegation_review',
            request_id: ev.requestId,
            call_id: ev.callId,
            attempt: ev.attempt,
            provider_id: ev.providerId,
            model_id: ev.model,
            format: ev.format,
            visible_tool_count: ev.toolCount,
            first_chunk_ms: ev.firstChunkMs,
            chunk_count: ev.chunkCount,
            ...(ev.usage ? { usage: ev.usage } : {}),
            ...(ev.failureKind ? { failure_kind: ev.failureKind } : {}),
          },
        })
        if (!ev.phase && ev.usage) {
          hasUsage = true
          usage.input_tokens += ev.usage.inputTokens
          usage.output_tokens += ev.usage.outputTokens
          if (ev.usage.cacheCreationTokens !== undefined) {
            usage.cache_creation_tokens = (usage.cache_creation_tokens ?? 0) + ev.usage.cacheCreationTokens
          }
          if (ev.usage.cacheReadTokens !== undefined) {
            usage.cache_read_tokens = (usage.cache_read_tokens ?? 0) + ev.usage.cacheReadTokens
          }
        }
      }
      writer.appendSpan(reviewTraceId, {
        span_id: `delegation-review-${reviewId}`,
        parent_span_id: `root-${reviewTraceId}`,
        type: 'decision',
        status: outcome === 'failed_open' || outcome === 'dispatch_failed' ? 'failed' : 'completed',
        started_at: new Date(startedAtMs).toISOString(),
        ended_at: new Date(endedAtMs).toISOString(),
        duration_ms: Math.max(0, endedAtMs - startedAtMs),
        details: { kind: 'delegation_review', ...observation },
      })
      for (const item of dispatchSpans) {
        writer.appendSpan(reviewTraceId, {
          span_id: `tool-${reviewTraceId}-${item.call.callId}`,
          parent_span_id: `root-${reviewTraceId}`,
          type: 'tool_call',
          started_at: new Date(item.startedAtMs).toISOString(),
          ended_at: new Date(item.endedAtMs).toISOString(),
          duration_ms: Math.max(0, item.endedAtMs - item.startedAtMs),
          status: item.result.isError || item.meta.failed ? 'failed' : 'completed',
          details: {
            call_id: item.call.callId,
            tool_use_id: item.call.call.id,
            name: item.call.call.name,
            input_summary: summarizeSpanInput(item.call.call.input),
            output_summary: summarizeSpanOutput(item.result.output),
            is_error: item.result.isError || item.meta.failed,
            ...(item.result.traceMetadata ?? {}),
          },
        })
      }
      for (const workerId of spawnedWorkerIds) {
        writer.addSpawnedWorker(reviewTraceId, workerId)
      }
      writer.finishEpisode(reviewTraceId, {
        status: 'completed',
        outcome: {
          summary,
          ...(technicalError ? { error: technicalError } : {}),
        },
        ...(hasUsage ? { total_usage: usage as ManagerEpisodeUsage } : {}),
      })
    } catch (error) {
      console.warn(`[DelegationReview] standalone trace persistence failed for ${reviewId}:`, error)
    }
  }
}

/** 独立门控工厂（用于单测或未接入 ManagerRegistry 的轻量会话）。 */
export function createDelegationReview(options: {
  readonly key?: ManagerKey
  readonly episodeId?: string
  readonly sources: () => ReadonlyArray<{ text: string; messages: ReadonlyArray<ChannelMessage> }>
  readonly inputRevision?: () => string
  readonly observe?: (observation: DelegationReviewObservation) => void
  readonly onWakeResult?: (payload: DelegationReviewWakePayload) => void
  readonly onPendingSpawnSubmitted?: () => void
  readonly store?: DelegationReviewCoordinatorOptions['store']
  readonly traceWriter?: ManagerTraceWriter
}): DelegationReviewGate & {
  readonly coordinator: DelegationReviewCoordinator
  readonly waitForPending: () => Promise<void>
  readonly resetForDirectHumanInput: () => void
  readonly listInFlight: () => PendingDelegationSnapshot[]
  readonly cancel: (reviewId: string, reason?: string) => Promise<CancelPendingDelegationResult>
  readonly dispose: () => void
} {
  const key = options.key ?? ('default::session' as ManagerKey)
  const coordinator = new DelegationReviewCoordinator({
    store: options.store,
    traceWriter: options.traceWriter,
    observe: options.observe,
    onWakeResult: options.onWakeResult ? (_k, payload) => options.onWakeResult!(payload) : undefined,
  })
  const gate = coordinator.gateForSession({
    key,
    episodeId: options.episodeId ?? 'standalone-episode',
    sources: options.sources,
    onPendingSpawnSubmitted: options.onPendingSpawnSubmitted,
  })
  return Object.assign(gate, {
    coordinator,
    waitForPending: () => coordinator.waitForPending(key),
    resetForDirectHumanInput: () => coordinator.resetForDirectHumanInput(key),
    listInFlight: () => coordinator.listInFlight(key),
    cancel: (reviewId: string, reason?: string) => coordinator.cancel(key, reviewId, reason),
    dispose: () => coordinator.dispose(),
  })
}
