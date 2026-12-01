import { createHash } from 'node:crypto'
import { callNonStreaming } from '../engine/llm-adapter.js'
import { createUserMessage, type EngineMessage, type ToolBatchContext, type ToolDefinition } from '../engine/types.js'
import type { ChannelMessage } from '../types.js'
import { DELEGATION_REVIEW_PROMPT } from './delegation-review-prompt.js'

const DISPATCH_TOOLS = new Set(['spawn_worker', 'send_to_worker'])
/** 同一派工方案（批次内容指纹）被语义拒绝上限；仅计 revise/uncertain，不含技术失败。 */
const MAX_REJECTS_PER_BATCH = 2
/** 同一派工目标连续被语义拒绝上限；任一涉及该目标的 allow 清零。 */
const MAX_CONSECUTIVE_REJECTS_PER_TARGET = 3
/** 单 episode 纯语义拒绝安全阀；不含 allow 与技术失败。 */
const MAX_SEMANTIC_REJECTS_PER_EPISODE = 8
/** 连续接口/解析/校验技术失败上限；输入变更或取消不计入。 */
const MAX_CONSECUTIVE_TECH_ERRORS = 3

const fingerprint = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/** 派工复核门关闭原因（优先级：interface_unavailable > episode_reject_limit > repeat_batch > target_stalled）。 */
export type GateClosedReason = 'repeat_batch' | 'target_stalled' | 'episode_reject_limit' | 'interface_unavailable'

/** 跨同 episode 内主 attempt 与 continuation 共享的派工复核门控函数。 */
export type DelegationReviewGate = (context: ToolBatchContext) => Promise<ReadonlyArray<ToolDefinition>>

interface ReviewIssue {
  call_ids: string[]
  source_quote: string
  handoff_quote: string
  impact: string
}

interface ReviewVerdict {
  verdict: 'allow' | 'revise' | 'uncertain'
  issues: ReviewIssue[]
}

export interface DelegationReviewObservation {
  snapshotSha256: string
  callIds: string[]
  verdict?: ReviewVerdict
  closed_reason?: GateClosedReason
  technical_error?: string
}

export function parseDelegationReview(text: string, callIds: ReadonlySet<string>): ReviewVerdict {
  const value = JSON.parse(text)
  if (!value || !['allow', 'revise', 'uncertain'].includes(value.verdict) || !Array.isArray(value.issues)
    || (value.verdict === 'allow') !== (value.issues.length === 0)) throw new Error('Invalid review verdict')
  for (const issue of value.issues) {
    if (!issue || !Array.isArray(issue.call_ids) || !issue.call_ids.length
      || issue.call_ids.some((id: unknown) => typeof id !== 'string' || !callIds.has(id))
      || !['source_quote', 'handoff_quote', 'impact'].every(key => typeof issue[key] === 'string')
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

function visibleMessages(messages: ReadonlyArray<EngineMessage>): unknown[] {
  return messages.map(message => {
    if (message.role === 'user' && 'content' in message) {
      const { managerHumanSource: _source, ...visible } = message
      return visible
    }
    if (message.role !== 'assistant') return message
    const { providerState: _nativeState, ...visible } = message
    return { ...visible, content: message.content.filter(block => block.type !== 'raw_reasoning') }
  })
}

function dispatchTargetKey(call: ToolBatchContext['calls'][number]): string {
  if (call.name === 'spawn_worker') return 'spawn'
  const raw = call.input?.worker_id
  const workerId = typeof raw === 'string' ? raw.trim() : ''
  return workerId ? `worker:${workerId}` : 'send_unknown'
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

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'APIUserAbortError')
}

function buildDeferredInstruction(params: {
  readonly closedReason?: GateClosedReason
  readonly verdict?: ReviewVerdict
  readonly failure?: string
  readonly hasOpenTargetsInBatch: boolean
}): string {
  const { closedReason, verdict, failure, hasOpenTargetsInBatch } = params
  if (closedReason === 'interface_unavailable') {
    return '复核接口连续技术失败，复核门已关闭。停止重试派工，保留当前结果并直接向用户报告复核接口故障。'
  }
  if (closedReason === 'episode_reject_limit') {
    return '本回合累计语义拒绝已达上限，复核门已关闭。停止重试派工，保留当前结果并直接向用户报告未解决的需求分歧。'
  }
  if (closedReason === 'repeat_batch') {
    return `该派工方案已被拒绝 ${MAX_REJECTS_PER_BATCH} 次，复核门已关闭。停止重试该方案，保留结果并直接向用户报告未解决的需求分歧。`
  }
  if (closedReason === 'target_stalled') {
    return hasOpenTargetsInBatch
      ? '该派工目标已连续多次未通过复核，该目标复核门已关闭。停止继续向该目标派工，直接向用户报告未解决的分歧；同批其它未关闭目标可拆出独立派发。'
      : '该派工目标已连续多次未通过复核，该目标复核门已关闭。停止继续向该目标派工，保留结果并直接向用户报告未解决的需求分歧。'
  }
  if (failure) return '复核接口技术失败，本次未派工；如实报告，不能宣称任务完成。'
  if (verdict?.verdict === 'uncertain') return '复核发现需由用户裁决的歧义，本次未派工；不要自行猜测重派，直接向用户确认。'
  return '本批派工尚未执行。针对上述具体问题修订后重新派发；若与运行中执行器冲突，先停手或收窄旧执行器，再派新任务；若问题无法消除，直接向用户报告真实缺口。'
}

/** One gate per Manager episode (shared across main attempt and post-send continuation). */
export function createDelegationReview(options: {
  readonly sources: () => ReadonlyArray<{ text: string; messages: ReadonlyArray<ChannelMessage> }>
  readonly inputRevision: () => string
  readonly observe: (observation: DelegationReviewObservation) => void
}): DelegationReviewGate {
  const batchRejects = new Map<string, number>()
  const lastBatchIssues = new Map<string, { readonly callIds: ReadonlyArray<string>; readonly issues: ReadonlyArray<ReviewIssue> }>()
  const targetConsecutiveRejects = new Map<string, number>()
  const lastTargetIssues = new Map<string, ReadonlyArray<ReviewIssue>>()
  let episodeSemanticRejects = 0
  let lastEpisodeIssues: ReadonlyArray<ReviewIssue> = []
  let consecutiveTechErrors = 0
  let lastTechError: string | undefined

  return async (context: ToolBatchContext): Promise<ReadonlyArray<ToolDefinition>> => {
    const dispatches = context.calls.filter(call => DISPATCH_TOOLS.has(call.name))
    if (!dispatches.length) return context.tools

    const allCallIds = dispatches.map(call => call.id)
    const batchKey = fingerprint(dispatches.map(call => [call.name, call.input]))
    const batchTargets = dispatches.map(call => ({ call, target: dispatchTargetKey(call) }))
    const stalledTargets = [...new Set(
      batchTargets.filter(item => (targetConsecutiveRejects.get(item.target) ?? 0) >= MAX_CONSECUTIVE_REJECTS_PER_TARGET).map(item => item.target),
    )]

    const preClosedReason: GateClosedReason | undefined = consecutiveTechErrors >= MAX_CONSECUTIVE_TECH_ERRORS ? 'interface_unavailable'
      : episodeSemanticRejects >= MAX_SEMANTIC_REJECTS_PER_EPISODE ? 'episode_reject_limit'
      : (batchRejects.get(batchKey) ?? 0) >= MAX_REJECTS_PER_BATCH ? 'repeat_batch'
      : stalledTargets.length > 0 ? 'target_stalled'
      : undefined

    const snapshotMessages = attachManagerHumanSources(context.messages, options.sources())
    const snapshot = buildSnapshot(context, snapshotMessages)
    const snapshotSha256 = fingerprint(snapshot)
    const revision = options.inputRevision()

    let verdict: ReviewVerdict | undefined
    let closedReason: GateClosedReason | undefined = preClosedReason
    let failure: string | undefined
    let inputInvalidated = false
    let synthesizedIssues: ReadonlyArray<ReviewIssue> | undefined

    if (preClosedReason) {
      const preIssues = preClosedReason === 'interface_unavailable'
        ? rebindIssues([], allCallIds, lastTechError ?? '复核接口连续技术失败', '复核接口连续技术失败，复核门已关闭。')
        : preClosedReason === 'episode_reject_limit'
          ? rebindIssues(lastEpisodeIssues, allCallIds, '本回合累计语义拒绝已达上限', '本回合累计语义拒绝已达上限，复核门已关闭。')
          : preClosedReason === 'repeat_batch'
            ? rebindIssues(
              lastBatchIssues.get(batchKey)?.issues ?? [],
              allCallIds,
              `同一派工方案已被拒绝 ${MAX_REJECTS_PER_BATCH} 次`,
              '复核门已关闭。',
              lastBatchIssues.get(batchKey)?.callIds,
            )
            : stalledTargets.flatMap(target => rebindIssues(
              lastTargetIssues.get(target) ?? [],
              batchTargets.filter(item => item.target === target).map(item => item.call.id),
              `派工目标 ${target} 已连续未通过复核`,
              '该派工目标已关闭，复核门已关闭。',
            ))
      verdict = { verdict: 'uncertain', issues: preIssues }
    } else {
      try {
        const response = await callNonStreaming(context.adapter, {
          systemPrompt: DELEGATION_REVIEW_PROMPT,
          messages: [createUserMessage(JSON.stringify(snapshot))],
          model: context.model, thinking: context.thinking, tools: [], signal: context.signal,
          configChangedSignal: context.configChangedSignal, subscribeConfigChanged: context.subscribeConfigChanged,
          configGeneration: context.configGeneration, initialConfigGeneration: context.initialConfigGeneration,
          onConfigChanged: context.onConfigChanged,
        })
        if (response.stopReason !== 'end_turn') throw new Error('Review response incomplete: ' + response.stopReason)
        const parsed = parseDelegationReview(response.content.filter(block => block.type === 'text').map(block => block.text).join(''), new Set(allCallIds))
        const latestMessages = attachManagerHumanSources(context.messages, options.sources())
        if (revision !== options.inputRevision() || context.signal?.aborted
          || fingerprint(buildSnapshot(context, latestMessages)) !== snapshotSha256) {
          inputInvalidated = true
          throw new Error('Review input changed or cancelled')
        }
        verdict = parsed
      } catch (error) {
        failure = String(error)
        if (revision !== options.inputRevision() || context.signal?.aborted || isAbortError(error)) inputInvalidated = true
      }

      if (failure) {
        if (!inputInvalidated) {
          consecutiveTechErrors++
          lastTechError = failure
          if (consecutiveTechErrors >= MAX_CONSECUTIVE_TECH_ERRORS) {
            closedReason = 'interface_unavailable'
            synthesizedIssues = rebindIssues([], allCallIds, failure, '复核接口连续技术失败，复核门已关闭。')
          }
        }
      } else if (verdict) {
        consecutiveTechErrors = 0
        lastTechError = undefined
        if (verdict.verdict === 'allow') {
          for (const item of batchTargets) {
            targetConsecutiveRejects.delete(item.target)
            lastTargetIssues.delete(item.target)
          }
          options.observe({ snapshotSha256, callIds: allCallIds, verdict })
          return context.tools
        }
        batchRejects.set(batchKey, (batchRejects.get(batchKey) ?? 0) + 1)
        lastBatchIssues.set(batchKey, { callIds: allCallIds, issues: verdict.issues })
        episodeSemanticRejects++
        lastEpisodeIssues = verdict.issues

        const attributedIds = new Set(verdict.issues.flatMap(issue => issue.call_ids))
        const attributedTargets = new Set(batchTargets.filter(item => attributedIds.has(item.call.id)).map(item => item.target))
        let anyTargetStalled = false
        for (const target of attributedTargets) {
          const next = (targetConsecutiveRejects.get(target) ?? 0) + 1
          targetConsecutiveRejects.set(target, next)
          const targetCallIds = new Set(batchTargets.filter(item => item.target === target).map(item => item.call.id))
          lastTargetIssues.set(target, verdict.issues.filter(issue => issue.call_ids.some(id => targetCallIds.has(id))))
          if (next >= MAX_CONSECUTIVE_REJECTS_PER_TARGET) anyTargetStalled = true
        }
        if (episodeSemanticRejects >= MAX_SEMANTIC_REJECTS_PER_EPISODE) closedReason = 'episode_reject_limit'
        else if (anyTargetStalled) closedReason = 'target_stalled'
      }
    }

    options.observe({
      snapshotSha256,
      callIds: allCallIds,
      verdict,
      ...(closedReason ? { closed_reason: closedReason } : {}),
      technical_error: failure,
    })

    const hasOpenTargetsInBatch = batchTargets.some(item => (targetConsecutiveRejects.get(item.target) ?? 0) < MAX_CONSECUTIVE_REJECTS_PER_TARGET)
    const instruction = buildDeferredInstruction({ closedReason, verdict, failure, hasOpenTargetsInBatch })
    const issuesSource = verdict?.issues ?? synthesizedIssues ?? []

    return context.tools.map(tool => !DISPATCH_TOOLS.has(tool.name) ? tool : {
      ...tool,
      call: async (_input, callContext) => {
        const call = dispatches.find(item => context.callIds.get(item.id) === callContext.toolCallId)
        const ids = call ? [call.id] : []
        return { isError: true, output: JSON.stringify({
          status: closedReason ? 'gate_closed' : failure ? 'review_unavailable' : verdict!.verdict,
          ...(closedReason ? { closed_reason: closedReason } : {}),
          dispatched: false,
          batch_deferred: true,
          affected_call_ids: ids,
          issues: issuesSource.filter(issue => issue.call_ids.some(id => ids.includes(id))),
          other_call_issues: issuesSource.filter(issue => !issue.call_ids.some(id => ids.includes(id))),
          technical_error: failure,
          instruction,
        }) }
      },
    })
  }
}
