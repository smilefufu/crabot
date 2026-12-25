import { canProbeShrinkOnCompactionError, isContextWindowError } from './retry-utils.js'
import { isPlainTextReasoningData } from './stream-processor.js'
import { hasDanglingToolUse } from './tool-message-integrity.js'
import { resolveTimezone } from '../utils/time.js'
import {
  type EngineMessage,
  type EngineUserMessage,
  type EngineAssistantMessage,
  type EngineToolResultMessage,
  type ContentBlock,
  type ToolDefinition,
  createUserMessage,
  createAssistantMessage,
} from './types'
import { callNonStreaming, type LLMAdapter } from './llm-adapter'
import { assertExecutionProtection, ExecutionProtectionError } from './execution-protection.js'

export interface ContextManagerOptions {
  readonly assertExecutionProtectionReady?: () => Promise<void>
  readonly maxContextTokens: number
  readonly compactThreshold?: number    // 0-1, default 0.8
  readonly keepRecentMessages?: number  // default 6
  readonly compactSystemPrompt?: string
}

export interface KeyDirectiveExcerpt {
  readonly timestamp?: number
  readonly text: string
}

export interface CompactionState {
  readonly protectedHead: ReadonlyArray<EngineMessage>
  readonly previousSummary?: string
  readonly history: ReadonlyArray<EngineMessage>
  readonly protectedTail: ReadonlyArray<EngineMessage>
  readonly keyDirectiveExcerpts?: ReadonlyArray<KeyDirectiveExcerpt>
  readonly foldedThroughTimestamp?: number
}

export interface CompactionBatchApplication {
  readonly state: CompactionState
  readonly messages: ReadonlyArray<EngineMessage>
  readonly batchNumber: number
  readonly consumedMessages: number
  readonly totalConsumedMessages: number
}

export interface CompactionProfile {
  readonly kind: 'builtin' | 'manager'
  readonly preferredKeepRecent: number
  readonly mainRequestFixedTokens: number
  readonly summarySystemPrompt: string
  readonly summaryMessagePrefix: string
  /** Layer-3 single tool_result serialization char limit (default 1500). */
  readonly summaryToolResultMaxChars?: number
  /** Deterministic FIFO char budget for preserved key directive excerpts (default 6000; 0 disables). */
  readonly keyDirectiveBudgetChars?: number
  /** Optional recall hint appended to the summary header (e.g. Manager get_history guidance). */
  readonly summaryRecallHint?: string
  /** Optional Layer-2 shrinker for digested non-directive system events. */
  readonly pruneSystemEventMessage?: (message: EngineMessage) => string | undefined
  /** Optional Layer-2 key extractor for read-only snapshot tools whose older calls can be superseded. */
  readonly supersededToolKey?: (toolName: string, input: Record<string, unknown>) => string | undefined
  /** Optional extractor returning verbatim directive text to preserve FIFO when folded into summary. */
  readonly extractKeyDirective?: (message: EngineMessage) => string | undefined
  /** 优先原位保留这些输入；容量兜底可裁剪正文。仅用于本次调用，不持久化。 */
  readonly protectedMessageIds?: ReadonlySet<string>
  /** Host control instructions carried as messages must never be summarized or cropped. */
  readonly immutableMessageIds?: ReadonlySet<string>
  readonly onBatchApplied?: (batch: CompactionBatchApplication) => void | Promise<void>
}

export type CompactionTarget =
  | { readonly kind: 'preserve_recent' }
  | {
      readonly kind: 'fit_hard_cap'
      readonly hardCapTokens: number
      /** Provider 已明确报满窗口时，即使本地估算偏低也至少压缩一批。 */
      readonly force?: boolean
    }

export interface IncrementalCompactionResult {
  readonly state: CompactionState
  readonly messages: ReadonlyArray<EngineMessage>
  readonly batchesApplied: number
  readonly consumedMessages: number
  readonly prunedToolResults?: number
  readonly failedReason?: string
  readonly aborted?: boolean
  readonly cause?: unknown
}

export interface CompactionRetryOptions {
  readonly configChangedSignal?: AbortSignal
  readonly subscribeConfigChanged?: (listener: () => void) => () => void
  readonly configGeneration?: () => number
  readonly initialConfigGeneration?: number
  readonly onConfigChanged?: () => Promise<import('./llm-adapter-types.js').LLMConfigSwap | void>
  readonly onRetry?: import('./llm-adapter-types.js').LLMStreamParams['onRetry']
}

/**
 * shouldCompact 的触发上下文。spec: 2026-07-21-agent-token-efficiency-design.md 改动 3。
 *
 * 主路径：caller 每轮从 response.usage 算出全量 prompt 大小
 * （inputTokens + cacheReadTokens + cacheCreationTokens）并传入；
 * 其后新增的消息按 chars/4 估算增量累加。
 * usage 缺失（provider 不上报）时不传 lastObservedContextTokens，
 * 回退纯估算路径，但计入 system prompt 长度和 tools schema 估算。
 */
export interface ShouldCompactContext {
  /** 上一轮 LLM 响应 usage 推算出的全量 prompt token 数 */
  readonly lastObservedContextTokens?: number
  /** 记录 lastObservedContextTokens 时的 messages 长度；其后新增消息按估算增量计入 */
  readonly messageCountAtObservation?: number
  /** 当前 system prompt 文本（usage 缺失的估算路径下计入） */
  readonly systemPrompt?: string
  /** 当前工具定义（usage 缺失的估算路径下计入 schema 估算） */
  readonly tools?: ReadonlyArray<ToolDefinition>
}

interface CumulativeUsage {
  readonly inputTokens: number
  readonly outputTokens: number
}

/**
 * 容量处理仍无法继续（服务错误、持久化失败或必需控制上下文超窗）。
 * 有损兜底也必须严格缩小工作上下文，失败时宿主保留可恢复现场。
 *
 * 注意：abort 不包在这里——AbortError 原样穿透，让调用方以 aborted 收尾。
 */
export class CompactionFailedError extends Error {
  readonly batchesApplied: number
  readonly consumedMessages: number

  constructor(
    message: string,
    cause?: unknown,
    progress: { readonly batchesApplied: number; readonly consumedMessages: number } = {
      batchesApplied: 0,
      consumedMessages: 0,
    },
  ) {
    super(message)
    this.name = 'CompactionFailedError'
    this.batchesApplied = progress.batchesApplied
    this.consumedMessages = progress.consumedMessages
    if (cause !== undefined) {
      ;(this as Error & { cause?: unknown }).cause = cause
    }
  }
}

export const DEFAULT_COMPACT_THRESHOLD = 0.8
const DEFAULT_KEEP_RECENT = 6
const CHARS_PER_TOKEN = 4
const MESSAGE_OVERHEAD_TOKENS = 4
const IMAGE_TOKENS = 1000

/**
 * 第 3 层摘要序列化里单条 tool_result 的字符上限（普通工具收紧为 1500 字符头尾预览；
 * `get_worker_turn` 回包放宽至 3000 字符；tool_use.input 与人类关键指令全文保留，不截断）。
 */
const DEFAULT_SUMMARY_TOOL_RESULT_MAX_CHARS = 1500
const DEFAULT_SUMMARY_WORKER_TURN_MAX_CHARS = 3000
const DEFAULT_KEY_DIRECTIVE_BUDGET_CHARS = 6000

const PRUNE_PROTECT_MAX_TOKENS = 30_000
const PRUNE_PROTECT_WINDOW_RATIO = 0.15
const PRUNE_TOOL_RESULT_MIN_CHARS = 2000
const PRUNE_TOOL_RESULT_PREVIEW_CHARS = 800
const PRUNE_SHORT_CIRCUIT_RATIO = 0.85
const PRUNE_FORCE_MIN_REDUCTION_RATIO = 0.7
const PRUNE_MARKER_PREFIX = '[旧工具输出已按容量清理（'
const SYSTEM_EVENT_PRUNE_PREFIX = '[旧系统事件已瘦身'
const WORKER_EVENT_PRUNE_PREFIX = '[旧执行器事件已瘦身'
const DELEGATION_EVENT_PRUNE_PREFIX = '[旧派工复核事件已瘦身'
const SUPERSEDED_MARKER_PREFIX = '[旧 '
const SUPERSEDED_MARKER_SUFFIX = ' 快照已被更新调用覆盖（原长 '
const SUMMARY_TOOL_RESULT_OMISSION_PREFIX = '[工具输出已截断（省略中段），'
const BLOATED_PREVIOUS_SUMMARY_CHARS = 6000
const SUMMARY_EXCERPTS_HEADER =
  '\n\n[以下为已折叠历史中的近期高价值原话摘录（按时间正序，原样保留，未经摘要改写）]\n'

export const MANAGER_SUMMARY_RECALL_HINT =
  '如需核实早于此时间的原始口径、约定或细节，请调用 get_history(keyword=..., before=...) 回查聊天记录，或用 get_history(thread_id=...) 回查指定话题完整讨论；如需核实执行器运行状态或各轮历史汇报原文，请用 list_workers / get_worker_state / get_worker_turn 查询'

const SUMMARY_INPUT_BUDGET_RATIO = 0.8
const OMISSION_MARKER = '[内容已省略：上下文容量裁剪，不能视为完整证据]'
const MAX_UNKNOWN_ERROR_SHRINK_PROBES = 2
const COMPACTION_PROBE_RETRY_POLICY = {
  maxRetries: 0,
  disableConnectionRecovery: true,
} as const

function isPrunedSystemEventContent(text: string): boolean {
  return text.startsWith(SYSTEM_EVENT_PRUNE_PREFIX)
    || text.startsWith(WORKER_EVENT_PRUNE_PREFIX)
    || text.startsWith(DELEGATION_EVENT_PRUNE_PREFIX)
}

function isSupersededToolContent(text: string): boolean {
  return text.startsWith(SUPERSEDED_MARKER_PREFIX) && text.includes(SUPERSEDED_MARKER_SUFFIX)
}

function formatSupersededToolResult(toolName: string, originalLength: number): string {
  return `${SUPERSEDED_MARKER_PREFIX}${toolName}${SUPERSEDED_MARKER_SUFFIX}${originalLength} 字符）]`
}

function escapeDirectiveBody(text: string): string {
  return text.replace(/<\/?directive/gi, (tag) => tag.replace('<', '&lt;'))
}

function unescapeDirectiveBody(text: string): string {
  return text.replace(/&lt;(\/?directive)/gi, '<$1')
}

const foldedFormatterCache = new Map<string, Intl.DateTimeFormat>()

function formatFoldedTimestamp(timestampMs: number, timezone?: string): string {
  const tz = resolveTimezone(timezone)
  let fmt = foldedFormatterCache.get(tz)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
    foldedFormatterCache.set(tz, fmt)
  }
  const parts: Record<string, string> = {}
  for (const part of fmt.formatToParts(new Date(timestampMs))) {
    if (part.type !== 'literal') parts[part.type] = part.value
  }
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`
}

function parseFoldedTimestampLocal(formatted: string): number | undefined {
  const match = formatted.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/)
  if (!match) return undefined
  const [, y, m, d, hh, mm] = match
  const tz = resolveTimezone()
  // Guess UTC timestamp first, then adjust once by timezone offset at that instant.
  const naiveUtc = Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), 0, 0)
  const rendered = formatFoldedTimestamp(naiveUtc, tz)
  const rMatch = rendered.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/)
  if (!rMatch) return undefined
  const renderedUtc = Date.UTC(
    Number(rMatch[1]), Number(rMatch[2]) - 1, Number(rMatch[3]), Number(rMatch[4]), Number(rMatch[5]),
  )
  return naiveUtc - (renderedUtc - naiveUtc)
}

/** 构造统一格式的折叠摘要消息（前缀 + 截止时间/回查提示 + 摘要正文 + 确定性 FIFO 原话摘录）。 */
export function formatCompactionSummaryMessage(args: {
  readonly prefix: string
  readonly summary: string
  readonly foldedThroughTimestamp?: number
  readonly keyDirectiveExcerpts?: ReadonlyArray<KeyDirectiveExcerpt>
  readonly summaryRecallHint?: string
  readonly timezone?: string
}): string {
  const headerParts: string[] = []
  if (args.foldedThroughTimestamp !== undefined && Number.isFinite(args.foldedThroughTimestamp)) {
    headerParts.push(`已折叠至 ${formatFoldedTimestamp(args.foldedThroughTimestamp, args.timezone)}`)
  }
  if (args.summaryRecallHint) {
    headerParts.push(args.summaryRecallHint)
  }
  const header = headerParts.length > 0 ? `[${headerParts.join('；')}]\n\n` : ''
  let excerptsSection = ''
  if (args.keyDirectiveExcerpts && args.keyDirectiveExcerpts.length > 0) {
    const rendered = args.keyDirectiveExcerpts.map((item) => {
      const tsAttr = item.timestamp !== undefined && Number.isFinite(item.timestamp)
        ? ` ts="${new Date(item.timestamp).toISOString()}"`
        : ''
      return `<directive${tsAttr}>\n${escapeDirectiveBody(item.text)}\n</directive>`
    }).join('\n')
    excerptsSection = `${SUMMARY_EXCERPTS_HEADER}${rendered}`
  }
  return `${args.prefix}${header}${args.summary}${excerptsSection}`
}

/** 从完整摘要消息中逆解析出纯净 LLM 摘要、截止时间戳与 FIFO 关键原话摘录（兼容旧纯文本摘要）。 */
export function parseCompactionSummaryMessage(
  content: string,
  prefix: string,
): {
  readonly previousSummary: string
  readonly foldedThroughTimestamp?: number
  readonly keyDirectiveExcerpts?: ReadonlyArray<KeyDirectiveExcerpt>
} {
  let body = content.startsWith(prefix) ? content.slice(prefix.length) : content
  let foldedThroughTimestamp: number | undefined
  const headerMatch = body.match(
    /^\[(已折叠至 (\d{4}-\d{2}-\d{2} \d{2}:\d{2})(?:；[^\]]*)?|如需核实早于此时间的[^\]]*)\]\n\n/,
  )
  if (headerMatch) {
    if (headerMatch[2]) {
      foldedThroughTimestamp = parseFoldedTimestampLocal(headerMatch[2])
    }
    body = body.slice(headerMatch[0].length)
  }

  let keyDirectiveExcerpts: KeyDirectiveExcerpt[] | undefined
  const excerptIdx = body.lastIndexOf(SUMMARY_EXCERPTS_HEADER)
  if (excerptIdx >= 0) {
    const rawExcerpts = body.slice(excerptIdx + SUMMARY_EXCERPTS_HEADER.length)
    body = body.slice(0, excerptIdx)
    const parsed: KeyDirectiveExcerpt[] = []
    const tagRe = /<directive(?: ts="([^"]*)")?>\n([\s\S]*?)\n<\/directive>/g
    for (let m = tagRe.exec(rawExcerpts); m !== null; m = tagRe.exec(rawExcerpts)) {
      const ts = m[1] ? Date.parse(m[1]) : undefined
      parsed.push({
        ...(ts !== undefined && Number.isFinite(ts) ? { timestamp: ts } : {}),
        text: unescapeDirectiveBody(m[2]),
      })
    }
    if (parsed.length > 0) keyDirectiveExcerpts = parsed
  }

  return {
    previousSummary: body,
    ...(foldedThroughTimestamp !== undefined ? { foldedThroughTimestamp } : {}),
    ...(keyDirectiveExcerpts ? { keyDirectiveExcerpts } : {}),
  }
}

function fitKeyDirectiveExcerpts(
  excerpts: ReadonlyArray<KeyDirectiveExcerpt>,
  budgetChars: number,
): ReadonlyArray<KeyDirectiveExcerpt> | undefined {
  if (budgetChars <= 0 || excerpts.length === 0) return undefined
  const kept: KeyDirectiveExcerpt[] = []
  let totalChars = 0
  for (let i = excerpts.length - 1; i >= 0; i--) {
    const item = excerpts[i]
    let text = item.text
    if (text.length > budgetChars) {
      if (kept.length > 0) continue
      text = boundText(text, budgetChars)
    }
    if (totalChars + text.length > budgetChars) break
    kept.push({
      ...(item.timestamp !== undefined ? { timestamp: item.timestamp } : {}),
      text,
    })
    totalChars += text.length
  }
  if (kept.length === 0) return undefined
  kept.reverse()
  return kept
}

function extractConsumedDirectiveMetadata(
  consumedMessages: ReadonlyArray<EngineMessage>,
  existingExcerpts: ReadonlyArray<KeyDirectiveExcerpt> | undefined,
  existingFoldedTs: number | undefined,
  profile: CompactionProfile,
): {
  readonly keyDirectiveExcerpts?: ReadonlyArray<KeyDirectiveExcerpt>
  readonly foldedThroughTimestamp?: number
} {
  const budget = profile.keyDirectiveBudgetChars ?? DEFAULT_KEY_DIRECTIVE_BUDGET_CHARS
  let foldedThroughTimestamp = existingFoldedTs
  const appended: KeyDirectiveExcerpt[] = []
  for (const message of consumedMessages) {
    if (isInlineSummary(message)) continue
    if (typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)) {
      foldedThroughTimestamp = foldedThroughTimestamp === undefined
        ? message.timestamp
        : Math.max(foldedThroughTimestamp, message.timestamp)
    }
    if (budget <= 0 || !profile.extractKeyDirective) continue
    const extracted = profile.extractKeyDirective(message)?.trim()
    if (!extracted) continue
    appended.push({
      ...(typeof message.timestamp === 'number' && Number.isFinite(message.timestamp)
        ? { timestamp: message.timestamp }
        : {}),
      text: extracted.length > budget ? boundText(extracted, budget) : extracted,
    })
  }
  const combined = appended.length > 0
    ? [...(existingExcerpts ?? []), ...appended]
    : [...(existingExcerpts ?? [])]
  const fitted = fitKeyDirectiveExcerpts(combined, budget)
  return {
    ...(fitted ? { keyDirectiveExcerpts: fitted } : {}),
    ...(foldedThroughTimestamp !== undefined ? { foldedThroughTimestamp } : {}),
  }
}

function buildFoldedCompactionState(args: {
  readonly state: CompactionState
  readonly profile: CompactionProfile
  readonly regionStart: number
  readonly summary: string
  readonly consumedMessages: ReadonlyArray<EngineMessage>
  readonly nextHistory: ReadonlyArray<EngineMessage>
}): CompactionState {
  const { state, profile, regionStart, summary, consumedMessages, nextHistory } = args
  const meta = extractConsumedDirectiveMetadata(
    consumedMessages,
    state.keyDirectiveExcerpts,
    state.foldedThroughTimestamp,
    profile,
  )
  const metaFields: Pick<CompactionState, 'keyDirectiveExcerpts' | 'foldedThroughTimestamp'> = {
    ...(meta.keyDirectiveExcerpts ? { keyDirectiveExcerpts: meta.keyDirectiveExcerpts } : {}),
    ...(meta.foldedThroughTimestamp !== undefined ? { foldedThroughTimestamp: meta.foldedThroughTimestamp } : {}),
  }
  const baseState: CompactionState = {
    protectedHead: state.protectedHead,
    ...(state.previousSummary !== undefined ? { previousSummary: state.previousSummary } : {}),
    history: nextHistory,
    protectedTail: state.protectedTail,
  }
  if (regionStart === 0) {
    return { ...baseState, ...metaFields, previousSummary: summary }
  }
  const summaryMessage = createAssistantMessage(
    [{ type: 'text', text: profile.summaryMessagePrefix + summary }],
    'end_turn',
  )
  return {
    ...baseState,
    ...metaFields,
    history: [
      ...state.history.slice(0, regionStart),
      { ...summaryMessage, id: INLINE_SUMMARY_ID_PREFIX + summaryMessage.id },
      ...nextHistory,
    ],
  }
}

function defaultBuiltinExtractKeyDirective(message: EngineMessage): string | undefined {
  if (message.role !== 'user' || 'toolResults' in message || typeof message.content !== 'string') return undefined
  if (!message.content.startsWith('[manager input]')) return undefined
  const trimmed = message.content.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function defaultBuiltinPruneSystemEvent(message: EngineMessage): string | undefined {
  if (message.role !== 'user' || 'toolResults' in message || typeof message.content !== 'string') return undefined
  const text = message.content
  if (isPrunedSystemEventContent(text)) return undefined
  const match = text.match(/^<(bg-notification|sub_agent_notification)>/)
  if (!match) return undefined
  const tag = match[1]
  const innerLine = text
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0 && line !== `<${tag}>` && line !== `</${tag}>`)
    ?.replace(new RegExp(`</?${tag}>`, 'g'), '')
    .trim() ?? ''
  const preview = innerLine.length > 120 ? innerLine.slice(0, 120) + '...' : innerLine
  const replacement = `${SYSTEM_EVENT_PRUNE_PREFIX}（${tag}, 原长 ${text.length} 字符）]${preview ? ` ${preview}` : ''}`
  return replacement.length < text.length ? replacement : undefined
}

function defaultBuiltinSupersededToolKey(toolName: string, input: Record<string, unknown>): string | undefined {
  if (toolName === 'Read' && typeof input.file_path === 'string' && input.file_path.length > 0) {
    return `Read:${input.file_path}:${input.offset ?? ''}:${input.limit ?? ''}`
  }
  if (toolName === 'ListEntities') {
    return `ListEntities:${typeof input.filter === 'string' ? input.filter : ''}`
  }
  return undefined
}

const MANAGER_HUMAN_PREFIX_RE =
  /^(?:\[人类消息\]|\[收到人类消息\]|\[human occurred_at=|\[补齐:群聊注意力放行期间累积的人类消息\]|\[历史中已收到的人类指令\])/
const MANAGER_INTERNAL_LOCATOR_RE = /^\[系统核验的原始输入定位；[^\]]*\]\n[^\n]+\n?/gm

const TIMED_EVENT_ENVELOPE_RE = /^(?:\[event (?:received_at|occurred_at)=[^\n]*\]\n)+/

function stripTimedEventEnvelopeHeader(text: string): string {
  return text.replace(TIMED_EVENT_ENVELOPE_RE, '')
}

function defaultManagerExtractKeyDirective(message: EngineMessage): string | undefined {
  if (message.role !== 'user' || 'toolResults' in message || typeof message.content !== 'string') return undefined
  const body = stripTimedEventEnvelopeHeader(message.content)
  if (isPrunedSystemEventContent(body) || isPrunedSystemEventContent(message.content)) return undefined
  if (!body.includes('<message ') && !MANAGER_HUMAN_PREFIX_RE.test(body)) return undefined
  const cleaned = body.replace(MANAGER_INTERNAL_LOCATOR_RE, '').trim()
  return cleaned.length > 0 ? cleaned : undefined
}

function defaultManagerPruneSystemEvent(message: EngineMessage): string | undefined {
  if (message.role !== 'user' || 'toolResults' in message || typeof message.content !== 'string') return undefined
  const text = message.content
  const body = stripTimedEventEnvelopeHeader(text)
  if (isPrunedSystemEventContent(text) || isPrunedSystemEventContent(body) || body.includes('<message ')) return undefined
  if (body.startsWith('<crabot-event ')) {
    const kind = body.match(/\bkind="([^"]+)"/)?.[1]
    if (kind !== 'activity_available' && kind !== 'turn_completed') return undefined
    const workerId = body.match(/\bworker_id="([^"]+)"/)?.[1] ?? 'unknown'
    const turnId = kind === 'turn_completed' ? body.match(/"turn_id"\s*:\s*"([^"]+)"/)?.[1] : undefined
    const seq = body.match(/\bseq="([^"]+)"/)?.[1] ?? '?'
    const turnPart = turnId ? `, turn_id=${turnId}` : ''
    const replacement = `${WORKER_EVENT_PRUNE_PREFIX}（kind=${kind}, worker_id=${workerId}${turnPart}, seq=${seq}, 原长 ${text.length} 字符）]`
    return replacement.length < text.length ? replacement : undefined
  }
  const tagMatch = body.match(/^\[(后台派工复核结果|在途后台派工复核|后台派工已静默送达回执)\]/)
  if (!tagMatch) return undefined
  const tag = tagMatch[1]
  const restLines = body.split('\n').slice(1).map((line) => line.trim()).filter(Boolean)
  let detail = ''
  for (const line of restLines) {
    if (line.startsWith('{')) {
      try {
        const obj = JSON.parse(line) as Record<string, unknown>
        const fields = ['review_id', 'outcome', 'review_status']
          .filter((k) => typeof obj[k] === 'string')
          .map((k) => `${k}=${obj[k]}`)
        if (fields.length > 0) {
          detail = fields.join(', ')
          break
        }
      } catch {
        // Fallback to raw line snippet below.
      }
    }
    detail = line.length > 100 ? line.slice(0, 100) + '...' : line
    break
  }
  const replacement = `${DELEGATION_EVENT_PRUNE_PREFIX}（${tag}, 原长 ${text.length} 字符）]${detail ? ` ${detail}` : ''}`
  return replacement.length < text.length ? replacement : undefined
}

function defaultManagerSupersededToolKey(toolName: string, input: Record<string, unknown>): string | undefined {
  if (toolName === 'get_worker_state' && typeof input.worker_id === 'string' && input.worker_id) {
    return `get_worker_state:${input.worker_id}`
  }
  if (toolName === 'get_worker_activity' && typeof input.worker_id === 'string' && input.worker_id) {
    const inc = typeof input.incarnation_id === 'string' ? input.incarnation_id : ''
    const view = typeof input.view === 'string' ? input.view : ''
    const after = input.after !== undefined ? String(input.after) : ''
    return `get_worker_activity:${input.worker_id}:${inc}:${view}:${after}`
  }
  return undefined
}

function boundTextWithMarker(text: string, maxChars: number, marker: string): string {
  if (text.length <= maxChars) return text
  const available = Math.max(0, maxChars - marker.length - 2)
  const head = Math.ceil(available / 2)
  const tail = available - head
  return `${text.slice(0, head)}\n${marker}\n${tail > 0 ? text.slice(-tail) : ''}`
}

function boundText(text: string, maxChars: number): string {
  return boundTextWithMarker(text, maxChars, OMISSION_MARKER)
}

function boundSummaryToolResult(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const marker = `${SUMMARY_TOOL_RESULT_OMISSION_PREFIX}原长 ${text.length} 字符]`
  return boundTextWithMarker(text, maxChars, marker)
}

function pruneToolResultContent(text: string): string {
  const marker = `${PRUNE_MARKER_PREFIX}原长 ${text.length} 字符）；保留头尾片段，如需完整内容请重新查询]`
  const head = Math.ceil(PRUNE_TOOL_RESULT_PREVIEW_CHARS / 2)
  const tail = PRUNE_TOOL_RESULT_PREVIEW_CHARS - head
  return `${text.slice(0, head)}\n${marker}\n${tail > 0 ? text.slice(-tail) : ''}`
}

/** findSafeSplitIndex 的哨兵：整段没有任何合法切点（recent 段必然以孤儿 tool_result 打头）。 */
const NO_SAFE_SPLIT = -1

// Engine IDs 由宿主生成；正文中的同名标记不能把用户输入变成摘要。
const INLINE_SUMMARY_ID_PREFIX = 'compaction:'

function isInlineSummary(message: EngineMessage): message is EngineAssistantMessage {
  return message.role === 'assistant' && message.id.startsWith(INLINE_SUMMARY_ID_PREFIX)
}

const DEFAULT_COMPACT_SYSTEM_PROMPT = `你正在为一个长任务压缩上下文。你的目标不是复述聊天记录，而是保留后续继续执行任务所必需的、当前有效的高密度工作状态，而不是历史档案馆。

请输出结构化摘要，只输出摘要本身，不要写开场白或解释。摘要必须严格区分“当前仍有效的信息”和“已经被用户纠正、作废、替换的信息”。建议将总篇幅收敛在约 2000~4000 字。

请按以下结构输出；如果某一节没有内容，可以省略该节：

[任务连续性状态]

任务意图与范围:
- 用户当前请求的工作内容、范围、优先级，以及用户后来确认的范围变化。
- 这里只描述对话中已经出现的任务意图，不要把它当作系统 goal 状态。
- 如果对话中出现了系统 goal 的创建、更新或完成结果，只能按原文事实记录其状态；不要自行推断、改写或替代系统 goal。

当前方案:
- 当前采用的方案、实现方向、分析路径或执行顺序；已彻底完结的早期阶段合并为一两句背景结论。
- 已被用户批准的设计、计划或取舍。
- 如果当前方案仍只是建议或待确认，必须明确标注“待确认”。

用户决定与纠偏:
- 用户明确批准、拒绝、纠正、撤回或改变的内容。
- 如果用户指出之前的假设、结果、口径或实现方向有误，必须写清楚新的有效说法。
- 冲突时，以用户最后明确纠正或确认的内容为准。

约束:
- 必须遵守的硬性要求、禁止事项、兼容性要求、风格要求、预算/时间限制、安全/隐私限制。
- 对后续回复方式有影响的要求，例如必须先给证据、降低断言强度、不要展示某类内容。
- 只记录对后续行为仍有实际影响的约束；过时细节只留结论。
- 保留约束的来源和适用范围，区分用户要求、项目有效规则、实际工具限制，以及执行者的建议或假设。临时方法和未验证判断不能成为硬约束；摘要不提升原始来源的权威，后续用户纠偏也不撤销真实系统或工具限制。

定义与术语:
- 仅记录本任务中特定、易混淆且当前后续仍需用到的名称、指标、文件、组件、策略、编号或标签含义。
- 已退场或不再使用的旧概念清单不要继续占据篇幅。

产物与证据:
- 关键文件、命令、测试/验证结果、数据结论或决策依据；同主题只保留最新权威结果。
- 任务板、项目文档或代码仓库已有持久正文时，只记索引路径/ID 与关键结论，不要抄录大段原文或工具 JSON。
- 涉及执行器运行状态或历史汇报时，保留执行器 worker_id、关键回合 turn_id、当前状态与核心结论（只留指针与结论，不抄大段原文）。
- 涉及群内 Thread（话题）讨论时，保留活跃 thread_id、一句话主题与关联 worker_id 指针（不抄大段原文）。
- 工具调用只保留会改变后续判断的关键结果（含失败结果，避免重跑或误判成功），省略无关过程流水。

已作废或被替换的信息:
- 保留“仍可能被后续误用”的已作废/被替换结论、指标、方案或假设，并写明原因或替代方案。
- 已被后续实现完全覆盖且不太可能再被误用的陈旧废止细节可以合并简化或退场，不无限累积。

未解决问题与风险:
- 仍未确认的问题、已知风险、阻塞点、不确定性或需要继续验证的地方。
- 不要把尚未证明的内容写成结论。
- 如果摘要内容与系统中已有的结构化状态（例如 goal、todo、权限、任务来源）可能冲突，摘要只能记录对话事实，不得声称覆盖这些结构化状态；冲突或不确定时，写入本节。

下一步:
- 仅保留当前仍待执行的下一步、从哪里继续以及当下必要的防重提醒。
- 已经完成、取消或被用户否定的事项与已完结的旧提醒全部移出，不要堆砌历史“不要重复”清单。

压缩规则:
- 优先保留当前目标、用户纠偏、用户决定、硬约束及来源、仍易误用的作废信息、关键验证证据（含关键 worker_id / turn_id / thread_id 指针）和当前下一步。
- 主动控制篇幅（软目标约 2000~4000 字）：合并已完结里程碑、删除跨节重复表述、将持久状态收窄为索引，但绝不能为了缩短而丢失会改变后续决策的信息。
- 不要按时间线流水账复述对话。
- 不要把旧结论和新纠偏混在一起；冲突时，以用户最后明确纠正或确认的内容为准。
- 不要编造原对话中没有的信息；不确定就写成未解决问题或风险。`

export const BUILTIN_SUMMARY_MESSAGE_PREFIX = '[Earlier conversation summary]\n'
export const MANAGER_SUMMARY_MESSAGE_PREFIX =
  '[以下是本次对话更早历史的滚动摘要,不是用户刚发的话]\n\n'

interface CompactionProfileOptions {
  readonly preferredKeepRecent?: number
  readonly mainRequestFixedTokens?: number
  readonly summarySystemPrompt?: string
  readonly summaryToolResultMaxChars?: number
  readonly keyDirectiveBudgetChars?: number
  readonly summaryRecallHint?: string
  readonly pruneSystemEventMessage?: CompactionProfile['pruneSystemEventMessage']
  readonly supersededToolKey?: CompactionProfile['supersededToolKey']
  readonly extractKeyDirective?: CompactionProfile['extractKeyDirective']
  readonly protectedMessageIds?: ReadonlySet<string>
  readonly immutableMessageIds?: ReadonlySet<string>
  readonly onBatchApplied?: CompactionProfile['onBatchApplied']
}

export function createBuiltinCompactionProfile(
  options: CompactionProfileOptions = {},
): CompactionProfile {
  return {
    kind: 'builtin',
    preferredKeepRecent: options.preferredKeepRecent ?? DEFAULT_KEEP_RECENT,
    mainRequestFixedTokens: options.mainRequestFixedTokens ?? 0,
    summarySystemPrompt: options.summarySystemPrompt ?? DEFAULT_COMPACT_SYSTEM_PROMPT,
    summaryMessagePrefix: BUILTIN_SUMMARY_MESSAGE_PREFIX,
    summaryToolResultMaxChars: options.summaryToolResultMaxChars ?? DEFAULT_SUMMARY_TOOL_RESULT_MAX_CHARS,
    keyDirectiveBudgetChars: options.keyDirectiveBudgetChars ?? DEFAULT_KEY_DIRECTIVE_BUDGET_CHARS,
    pruneSystemEventMessage: options.pruneSystemEventMessage ?? defaultBuiltinPruneSystemEvent,
    supersededToolKey: options.supersededToolKey ?? defaultBuiltinSupersededToolKey,
    extractKeyDirective: options.extractKeyDirective ?? defaultBuiltinExtractKeyDirective,
    ...(options.summaryRecallHint !== undefined ? { summaryRecallHint: options.summaryRecallHint } : {}),
    ...(options.protectedMessageIds ? { protectedMessageIds: options.protectedMessageIds } : {}),
    ...(options.immutableMessageIds ? { immutableMessageIds: options.immutableMessageIds } : {}),
    ...(options.onBatchApplied ? { onBatchApplied: options.onBatchApplied } : {}),
  }
}

export function createManagerCompactionProfile(
  options: CompactionProfileOptions = {},
): CompactionProfile {
  return {
    kind: 'manager',
    preferredKeepRecent: options.preferredKeepRecent ?? DEFAULT_KEEP_RECENT,
    mainRequestFixedTokens: options.mainRequestFixedTokens ?? 0,
    summarySystemPrompt: options.summarySystemPrompt ?? DEFAULT_COMPACT_SYSTEM_PROMPT,
    summaryMessagePrefix: MANAGER_SUMMARY_MESSAGE_PREFIX,
    summaryToolResultMaxChars: options.summaryToolResultMaxChars ?? DEFAULT_SUMMARY_TOOL_RESULT_MAX_CHARS,
    keyDirectiveBudgetChars: options.keyDirectiveBudgetChars ?? DEFAULT_KEY_DIRECTIVE_BUDGET_CHARS,
    summaryRecallHint: options.summaryRecallHint ?? MANAGER_SUMMARY_RECALL_HINT,
    pruneSystemEventMessage: options.pruneSystemEventMessage ?? defaultManagerPruneSystemEvent,
    supersededToolKey: options.supersededToolKey ?? defaultManagerSupersededToolKey,
    extractKeyDirective: options.extractKeyDirective ?? defaultManagerExtractKeyDirective,
    ...(options.protectedMessageIds ? { protectedMessageIds: options.protectedMessageIds } : {}),
    ...(options.immutableMessageIds ? { immutableMessageIds: options.immutableMessageIds } : {}),
    ...(options.onBatchApplied ? { onBatchApplied: options.onBatchApplied } : {}),
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError'
}

export class ContextManager {
  private readonly assertExecutionProtectionReady?: () => Promise<void>
  private readonly maxContextTokens: number
  private readonly compactThreshold: number
  private readonly keepRecentMessages: number
  private readonly compactSystemPrompt: string
  private cumulativeUsage: CumulativeUsage
  private tokenEstimateRatio = 1

  constructor(options: ContextManagerOptions) {
    this.assertExecutionProtectionReady = options.assertExecutionProtectionReady
    this.maxContextTokens = options.maxContextTokens
    this.compactThreshold = options.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD
    this.keepRecentMessages = options.keepRecentMessages ?? DEFAULT_KEEP_RECENT
    this.compactSystemPrompt = options.compactSystemPrompt ?? DEFAULT_COMPACT_SYSTEM_PROMPT
    this.cumulativeUsage = { inputTokens: 0, outputTokens: 0 }
  }

  estimateMessageTokens(msg: EngineMessage): number {
    let charCount = 0

    if (msg.role === 'assistant') {
      charCount += msg.providerState?.format === 'gemini'
        ? JSON.stringify(msg.providerState.content).length
        : this.estimateContentBlocks(msg.content)
    } else if ('toolResults' in msg) {
      const toolMsg = msg as EngineToolResultMessage
      for (const result of toolMsg.toolResults) {
        charCount += result.content.length
        charCount += (result.images?.length ?? 0) * IMAGE_TOKENS * CHARS_PER_TOKEN
      }
    } else {
      const userMsg = msg as EngineUserMessage
      if (typeof userMsg.content === 'string') {
        charCount += userMsg.content.length
      } else {
        charCount += this.estimateContentBlocks(userMsg.content)
      }
    }

    return Math.ceil(charCount / CHARS_PER_TOKEN) + MESSAGE_OVERHEAD_TOKENS
  }

  estimateTotalTokens(messages: ReadonlyArray<EngineMessage>): number {
    return messages.reduce(
      (sum, msg) => sum + this.estimateMessageTokens(msg),
      0
    )
  }

  observeContextTokens(observedTokens: number, estimatedTokens: number): void {
    if (!Number.isFinite(observedTokens) || observedTokens <= 0
      || !Number.isFinite(estimatedTokens) || estimatedTokens <= 0) return
    const ratio = observedTokens / estimatedTokens
    // 保留本次执行已实测的低估偏差；压缩不能清掉它并重新提前收口。
    if (Number.isFinite(ratio)) this.tokenEstimateRatio = Math.max(this.tokenEstimateRatio, ratio)
  }

  resetTokenEstimate(): void {
    this.tokenEstimateRatio = 1
  }

  private calibrateTokenEstimate(tokens: number): number {
    return Math.ceil(tokens * this.tokenEstimateRatio)
  }

  shouldCompact(messages: ReadonlyArray<EngineMessage>, context?: ShouldCompactContext): boolean {
    const threshold = this.maxContextTokens * this.compactThreshold
    const observed = context?.lastObservedContextTokens
    const countAtObservation = context?.messageCountAtObservation
    if (
      observed !== undefined &&
      countAtObservation !== undefined &&
      countAtObservation <= messages.length
    ) {
      // 真实 usage 路径：观测值已是当时的全量 prompt 大小（含 system prompt + tools +
      // 全部消息），只需补上其后新增消息的估算增量。
      const delta = this.calibrateTokenEstimate(this.estimateTotalTokens(messages.slice(countAtObservation)))
      return observed + delta >= threshold
    }
    // 估算回退路径：usage 缺失，或观测已失效（compaction 后消息数回缩）。
    // 计入 system prompt 与 tools schema——此前漏算导致系统性低估。
    const staticTokens = this.estimateStaticPromptTokens(context?.systemPrompt, context?.tools)
    return this.calibrateTokenEstimate(staticTokens + this.estimateTotalTokens(messages)) >= threshold
  }

  getHardCapTokens(): number {
    return Math.floor(this.maxContextTokens * this.compactThreshold)
  }

  /** system prompt + tools schema 的 chars/4 估算。 */
  estimateStaticPromptTokens(
    systemPrompt?: string,
    tools?: ReadonlyArray<ToolDefinition>,
  ): number {
    let chars = systemPrompt?.length ?? 0
    for (const tool of tools ?? []) {
      chars += tool.name.length + tool.description.length + JSON.stringify(tool.inputSchema).length
    }
    return Math.ceil(chars / CHARS_PER_TOKEN)
  }

  /** 兼容原 builtin 调用形态；实际工作全部委托给统一的增量压缩循环。 */
  async compactWithLLM(
    messages: ReadonlyArray<EngineMessage>,
    adapter: LLMAdapter,
    model: string,
    signal?: AbortSignal,
  ): Promise<ReadonlyArray<EngineMessage>> {
    const result = await this.compactBuiltinMessages({
      messages,
      adapter,
      model,
      target: { kind: 'preserve_recent' },
      ...(signal ? { signal } : {}),
    })
    if (result.aborted) {
      throw result.cause ?? new DOMException('Aborted', 'AbortError')
    }
    if (result.failedReason !== undefined) {
      throw new CompactionFailedError(result.failedReason, result.cause, result)
    }
    return result.messages
  }

  async compactBuiltinMessages(args: {
    readonly messages: ReadonlyArray<EngineMessage>
    readonly adapter: LLMAdapter
    readonly model: string
    readonly target: CompactionTarget
    readonly mainRequestFixedTokens?: number
    readonly signal?: AbortSignal
    readonly onBatchApplied?: CompactionProfile['onBatchApplied']
    readonly protectedMessageIds?: ReadonlySet<string>
    readonly onRequestLifecycle?: import('./llm-adapter-types.js').LLMStreamParams['onRequestLifecycle']
  } & CompactionRetryOptions): Promise<IncrementalCompactionResult> {
    const state = this.projectBuiltinState(args.messages)
    const latestInput = [...state.history].reverse().find(message => message.role === 'user' && 'content' in message)
    const protectedMessageIds = new Set(args.protectedMessageIds)
    if (args.target.kind === 'fit_hard_cap' && latestInput) protectedMessageIds.add(latestInput.id)
    const result = await this.compactIncrementally({
      state,
      profile: createBuiltinCompactionProfile({
        preferredKeepRecent: this.keepRecentMessages,
        mainRequestFixedTokens: args.mainRequestFixedTokens,
        summarySystemPrompt: this.compactSystemPrompt,
        onBatchApplied: args.onBatchApplied,
        ...(protectedMessageIds.size > 0 ? { protectedMessageIds } : {}),
      }),
      target: args.target,
      adapter: args.adapter,
      model: args.model,
      onRequestLifecycle: args.onRequestLifecycle,
      ...(args.signal ? { signal: args.signal } : {}),
      ...(args.configChangedSignal ? { configChangedSignal: args.configChangedSignal } : {}),
      ...(args.subscribeConfigChanged ? { subscribeConfigChanged: args.subscribeConfigChanged } : {}),
      ...(args.configGeneration ? { configGeneration: args.configGeneration } : {}),
      ...(args.initialConfigGeneration !== undefined ? { initialConfigGeneration: args.initialConfigGeneration } : {}),
      ...(args.onConfigChanged ? { onConfigChanged: args.onConfigChanged } : {}),
      ...(args.onRetry ? { onRetry: args.onRetry } : {}),
    })
    return result.batchesApplied === 0
      ? { ...result, messages: [...args.messages] }
      : result
  }

  async compactIncrementally(args: {
    readonly state: CompactionState
    readonly profile: CompactionProfile
    readonly target: CompactionTarget
    readonly adapter: LLMAdapter
    readonly model: string
    readonly signal?: AbortSignal
    readonly onRequestLifecycle?: import('./llm-adapter-types.js').LLMStreamParams['onRequestLifecycle']
  } & CompactionRetryOptions): Promise<IncrementalCompactionResult> {
    if (this.assertExecutionProtectionReady) await assertExecutionProtection(this.assertExecutionProtectionReady)
    if (args.profile.immutableMessageIds) {
      args = { ...args, profile: { ...args.profile, protectedMessageIds: new Set([
        ...args.profile.protectedMessageIds ?? [], ...args.profile.immutableMessageIds,
      ]) } }
    }
    if (args.target.kind === 'fit_hard_cap'
      && this.calibrateTokenEstimate(args.profile.mainRequestFixedTokens) >= args.target.hardCapTokens) {
      return { state: args.state, messages: this.materializeCompactionState(args.state, args.profile),
        batchesApplied: 0, consumedMessages: 0, failedReason: '系统指令与工具固定开销超过上下文容量，请修正模型窗口配置' }
    }
    const runtime = {
      adapter: args.adapter,
      model: args.model,
      appliedConfigGeneration: args.initialConfigGeneration ?? args.configGeneration?.(),
    }
    const onConfigChanged = args.onConfigChanged
      ? async (): Promise<import('./llm-adapter-types.js').LLMConfigSwap | void> => {
          const nextGeneration = args.configGeneration?.()
          const update = await args.onConfigChanged!()
          if (nextGeneration !== undefined) runtime.appliedConfigGeneration = nextGeneration
          if (!update) return undefined
          if ((update.adapter && update.adapter !== runtime.adapter)
            || (update.model !== undefined && update.model !== runtime.model)) {
            this.resetTokenEstimate()
          }
          if (update.adapter) runtime.adapter = update.adapter
          if (update.model !== undefined) runtime.model = update.model
          // Keep compaction summaries free of main-turn maxTokens / thinking parameters.
          return {
            ...(update.adapter ? { adapter: update.adapter } : {}),
            ...(update.model !== undefined ? { model: update.model } : {}),
          }
        }
      : undefined
    const retryParams = (): CompactionRetryOptions => ({
      ...(args.configChangedSignal ? { configChangedSignal: args.configChangedSignal } : {}),
      ...(args.subscribeConfigChanged ? { subscribeConfigChanged: args.subscribeConfigChanged } : {}),
      ...(args.configGeneration ? { configGeneration: args.configGeneration } : {}),
      ...(runtime.appliedConfigGeneration !== undefined ? { initialConfigGeneration: runtime.appliedConfigGeneration } : {}),
      ...(onConfigChanged ? { onConfigChanged } : {}),
      ...(args.onRetry ? { onRetry: args.onRetry } : {}),
    })
    if (args.signal?.aborted) {
      return {
        state: args.state,
        messages: this.materializeCompactionState(args.state, args.profile),
        batchesApplied: 0,
        consumedMessages: 0,
        aborted: true,
        cause: new DOMException('Aborted', 'AbortError'),
      }
    }
    let workingState = args.state
    let effectiveTarget = args.target
    let prunedCount = 0
    let afterPruneTokens = 0
    if (args.target.kind === 'fit_hard_cap') {
      const beforeTokens = this.estimateCompactionStateTokens(args.state, args.profile)
      if (beforeTokens > args.target.hardCapTokens || args.target.force === true) {
        const pruned = this.pruneOldToolResults(args.state, args.profile)
        const candidateTokens = pruned.prunedCount > 0
          ? this.estimateCompactionStateTokens(pruned.state, args.profile)
          : beforeTokens
        if (pruned.prunedCount > 0 && candidateTokens < beforeTokens) {
          const shortCircuitCap = Math.floor(args.target.hardCapTokens * PRUNE_SHORT_CIRCUIT_RATIO)
          const canShortCircuit = candidateTokens <= shortCircuitCap && (
            beforeTokens > args.target.hardCapTokens
            || candidateTokens <= Math.floor(beforeTokens * PRUNE_FORCE_MIN_REDUCTION_RATIO)
          )
          if (canShortCircuit) {
            return this.commitPrunedState({
              originalState: args.state,
              prunedState: pruned.state,
              profile: args.profile,
              prunedCount: pruned.prunedCount,
              signal: args.signal,
            })
          }
          workingState = pruned.state
          prunedCount = pruned.prunedCount
          afterPruneTokens = candidateTokens
          if (beforeTokens > args.target.hardCapTokens && candidateTokens <= args.target.hardCapTokens) {
            effectiveTarget = { ...args.target, force: true }
          }
        }
      }
    }
    let result = await this.compactBatches({
      ...args,
      state: workingState,
      target: effectiveTarget,
      runtime,
      retryParams,
    })
    if (
      prunedCount > 0
      && result.batchesApplied === 0
      && !result.aborted
      && !result.cause
      && args.target.kind === 'fit_hard_cap'
      && !args.target.force
      && afterPruneTokens <= args.target.hardCapTokens
    ) {
      return this.commitPrunedState({
        originalState: args.state,
        prunedState: workingState,
        profile: args.profile,
        prunedCount,
        signal: args.signal,
      })
    }
    if (effectiveTarget.kind === 'fit_hard_cap' && result.failedReason && !result.aborted && !result.cause) {
      if (this.assertExecutionProtectionReady) await assertExecutionProtection(this.assertExecutionProtectionReady)
      result = await this.recoverCapacity({
        ...args,
        state: workingState,
        target: args.target,
        runtime,
        retryParams,
      }, result)
    }
    if (prunedCount > 0) {
      if (result.batchesApplied === 0) {
        return {
          ...result,
          state: args.state,
          messages: this.materializeCompactionState(args.state, args.profile),
        }
      }
      return { ...result, prunedToolResults: prunedCount }
    }
    return result
  }

  private pruneOldToolResults(
    state: CompactionState,
    profile: CompactionProfile,
  ): { readonly state: CompactionState; readonly prunedCount: number } {
    const protectTokens = Math.min(
      PRUNE_PROTECT_MAX_TOKENS,
      Math.floor(this.maxContextTokens * PRUNE_PROTECT_WINDOW_RATIO),
    )
    const toolUseById = new Map<string, { readonly name: string; readonly input: Record<string, unknown> }>()
    for (const message of [...state.history, ...state.protectedTail]) {
      if (message.role !== 'assistant') continue
      for (const block of message.content) {
        if (block.type === 'tool_use') {
          toolUseById.set(block.id, { name: block.name, input: block.input })
        }
      }
    }
    const seenSupersededKeys = new Set<string>()
    if (profile.supersededToolKey) {
      for (const message of state.protectedTail) {
        if (!('toolResults' in message)) continue
        for (const result of message.toolResults) {
          if (result.is_error) continue
          const tu = toolUseById.get(result.tool_use_id)
          const key = tu ? profile.supersededToolKey(tu.name, tu.input) : undefined
          if (key) seenSupersededKeys.add(key)
        }
      }
    }

    let seenAssistantAfter = state.protectedTail.some((msg) => msg.role === 'assistant')
    let protectedToolTokens = 0
    let prunedCount = 0
    const nextHistory = [...state.history]

    for (let i = nextHistory.length - 1; i >= 0; i--) {
      const msg = nextHistory[i]
      if (msg.role === 'assistant') {
        seenAssistantAfter = true
        continue
      }
      const isProtectedId = Boolean(profile.protectedMessageIds?.has(msg.id))
      if ('toolResults' in msg) {
        if (!seenAssistantAfter || isProtectedId) {
          if (profile.supersededToolKey) {
            for (const result of msg.toolResults) {
              if (result.is_error) continue
              const tu = toolUseById.get(result.tool_use_id)
              const key = tu ? profile.supersededToolKey(tu.name, tu.input) : undefined
              if (key) seenSupersededKeys.add(key)
            }
          }
          continue
        }

        let changed = false
        const updatedResults = [...msg.toolResults]
        for (let j = updatedResults.length - 1; j >= 0; j--) {
          const result = updatedResults[j]
          const tu = toolUseById.get(result.tool_use_id)
          const sKey = tu && profile.supersededToolKey ? profile.supersededToolKey(tu.name, tu.input) : undefined
          const superseded = sKey !== undefined && seenSupersededKeys.has(sKey)
          if (sKey && !result.is_error) seenSupersededKeys.add(sKey)

          if (protectedToolTokens < protectTokens) {
            protectedToolTokens += Math.ceil(result.content.length / CHARS_PER_TOKEN)
            continue
          }
          if (superseded && !isSupersededToolContent(result.content)) {
            const replacement = formatSupersededToolResult(tu!.name, result.content.length)
            if (replacement.length < result.content.length) {
              updatedResults[j] = { ...result, content: replacement }
              changed = true
              prunedCount++
              continue
            }
          }
          if (
            result.content.length > PRUNE_TOOL_RESULT_MIN_CHARS
            && !result.content.includes(PRUNE_MARKER_PREFIX)
            && !isSupersededToolContent(result.content)
          ) {
            updatedResults[j] = { ...result, content: pruneToolResultContent(result.content) }
            changed = true
            prunedCount++
          }
        }
        if (changed) {
          nextHistory[i] = { ...msg, toolResults: updatedResults }
        }
        continue
      }

      // Layer-2a: shrink digested non-directive system events outside the protection window.
      if (!seenAssistantAfter || isProtectedId) continue
      if (profile.extractKeyDirective?.(msg) !== undefined) continue
      const slimmed = profile.pruneSystemEventMessage?.(msg)
      if (slimmed !== undefined && typeof msg.content === 'string') {
        if (protectedToolTokens < protectTokens) {
          protectedToolTokens += Math.ceil(msg.content.length / CHARS_PER_TOKEN)
          continue
        }
        if (slimmed.length < msg.content.length) {
          nextHistory[i] = { ...msg, content: slimmed }
          prunedCount++
        }
      }
    }

    if (prunedCount === 0) return { state, prunedCount: 0 }
    return {
      state: { ...state, history: nextHistory },
      prunedCount,
    }
  }

  private async commitPrunedState(args: {
    readonly originalState: CompactionState
    readonly prunedState: CompactionState
    readonly profile: CompactionProfile
    readonly prunedCount: number
    readonly signal?: AbortSignal
  }): Promise<IncrementalCompactionResult> {
    const nextMessages = this.materializeCompactionState(args.prunedState, args.profile)
    try {
      await args.profile.onBatchApplied?.({
        state: args.prunedState,
        messages: nextMessages,
        batchNumber: 1,
        consumedMessages: 0,
        totalConsumedMessages: 0,
      })
    } catch (error) {
      const originalMessages = this.materializeCompactionState(args.originalState, args.profile)
      if (args.signal?.aborted || isAbortError(error)) {
        return {
          state: args.originalState,
          messages: originalMessages,
          batchesApplied: 0,
          consumedMessages: 0,
          aborted: true,
          cause: error,
        }
      }
      return {
        state: args.originalState,
        messages: originalMessages,
        batchesApplied: 0,
        consumedMessages: 0,
        failedReason: `压缩批次应用失败: ${String(error)}`,
        cause: error,
      }
    }
    return {
      state: args.prunedState,
      messages: nextMessages,
      batchesApplied: 1,
      consumedMessages: 0,
      prunedToolResults: args.prunedCount,
    }
  }

  private async compactBatches(args: {
    readonly state: CompactionState
    readonly profile: CompactionProfile
    readonly target: CompactionTarget
    readonly adapter: LLMAdapter
    readonly model: string
    readonly signal?: AbortSignal
    readonly onRequestLifecycle?: import('./llm-adapter-types.js').LLMStreamParams['onRequestLifecycle']
    readonly runtime: { adapter: LLMAdapter; model: string }
    readonly retryParams: () => CompactionRetryOptions
  }): Promise<IncrementalCompactionResult> {
    const { profile, target, signal, runtime, retryParams } = args
    let state = this.copyState(args.state)
    let messages = this.materializeCompactionState(state, profile)
    let batchesApplied = 0
    let consumedMessages = 0
    let forcedBatchPending = target.kind === 'fit_hard_cap' && target.force === true
    const exhaustedRegions = new Set<string>()
    let exhaustedReason: string | undefined
    let effectiveSummaryInputLimit = Math.floor(this.maxContextTokens * SUMMARY_INPUT_BUDGET_RATIO)

    const finish = (
      extra: Pick<IncrementalCompactionResult, 'failedReason' | 'aborted' | 'cause'> = {},
    ): IncrementalCompactionResult => ({
      state,
      messages,
      batchesApplied,
      consumedMessages,
      ...extra,
    })

    while (true) {
      if (signal?.aborted) {
        return finish({ aborted: true, cause: new DOMException('Aborted', 'AbortError') })
      }
      if (target.kind === 'preserve_recent') {
        if (state.history.length <= profile.preferredKeepRecent) return finish()
      } else if (!forcedBatchPending && this.estimateCompactionStateTokens(state, profile) <= target.hardCapTokens) {
        return finish()
      }

      const region = this.compactionRegions(state.history, profile.protectedMessageIds)
        .find(({ start }) => !exhaustedRegions.has(state.history[start].id))
      if (!region) {
        const reason = target.kind === 'fit_hard_cap'
          ? `主请求固定开销、受保护内容与最小安全消息组仍超过 hardCap ${target.hardCapTokens} token，历史压缩无法解决`
          : '找不到合法的压缩切点'
        return finish({ failedReason: exhaustedReason ?? reason })
      }
      const regionId = state.history[region.start].id
      const first = state.history[region.start]
      const inline = region.start > 0 && isInlineSummary(first) ? first : undefined
      const offset = inline ? 1 : 0
      let previousSummary: string | undefined
      if (region.start === 0) previousSummary = state.previousSummary
      else if (inline) previousSummary = this.extractText(inline).slice(profile.summaryMessagePrefix.length)
      const batchState: CompactionState = {
        protectedHead: [], protectedTail: [], previousSummary,
        history: state.history.slice(region.start + offset, region.end),
      }
      const allowConsumeAll = target.kind === 'fit_hard_cap' || region.end < state.history.length
      const laterHistory = state.history.slice(region.end).filter((message) => !profile.protectedMessageIds?.has(message.id)).length
      const keepRecent = Math.max(0, profile.preferredKeepRecent - laterHistory)
      const maxBatchMessages = this.maxConsumablePrefix(batchState.history, keepRecent, allowConsumeAll)
      if (maxBatchMessages <= 0) {
        if (
          target.kind === 'preserve_recent'
          && state.history.length > 0
          && !this.isToolResultMessage(state.history[0])
        ) {
          return finish()
        }
        exhaustedReason = target.kind === 'fit_hard_cap'
          && (state.history.length === 0 || !this.isToolResultMessage(state.history[0]))
          ? `主请求固定开销、受保护内容与最小安全消息组仍超过 hardCap ${target.hardCapTokens} token，历史压缩无法解决`
          : '找不到合法的压缩切点：必须保留至少一个安全消息组，且 remaining history 不能以孤儿 tool_result 开头'
        exhaustedRegions.add(regionId)
        continue
      }

      let candidateLimit = effectiveSummaryInputLimit
      let candidateMaxMessages = maxBatchMessages
      let retryReason: string | undefined
      let unknownProbeAttempts = 0
      let firstUnknownProbeError: unknown
      let pendingShrinkInputLimit: number | undefined

      while (true) {
        const candidate = this.selectLargestBatch(
          batchState,
          profile,
          candidateMaxMessages,
          candidateLimit,
          allowConsumeAll,
        )
        if (!candidate) {
          exhaustedReason = retryReason
            ? `${retryReason}；缩至最小安全消息组后仍无法继续`
            : `最小安全消息组的完整摘要请求仍超过输入上限 ${candidateLimit} token`
          exhaustedRegions.add(regionId)
          break
        }

        const adapterBefore = runtime.adapter
        const modelBefore = runtime.model
        let response
        try {
          response = await callNonStreaming(runtime.adapter, {
            assertExecutionProtectionReady: this.assertExecutionProtectionReady,
            messages: [createUserMessage(candidate.prompt)],
            systemPrompt: profile.summarySystemPrompt,
            tools: [],
            model: runtime.model,
            priority: 'low',
            onRequestLifecycle: args.onRequestLifecycle,
            ...retryParams(),
            ...(unknownProbeAttempts > 0 ? { retryPolicy: COMPACTION_PROBE_RETRY_POLICY } : {}),
            ...(signal ? { signal } : {}),
          })
        } catch (error) {
          if (error instanceof ExecutionProtectionError) throw error
          if (signal?.aborted || isAbortError(error)) {
            return finish({ aborted: true, cause: error })
          }
          if (runtime.adapter !== adapterBefore || runtime.model !== modelBefore) {
            effectiveSummaryInputLimit = Math.floor(this.maxContextTokens * SUMMARY_INPUT_BUDGET_RATIO)
          }
          if (isContextWindowError(error, true)) {
            unknownProbeAttempts = 0
            firstUnknownProbeError = undefined
            pendingShrinkInputLimit = undefined
            retryReason = `摘要请求超过 Provider 上下文窗口: ${String(error)}`
            const shrunk = this.shrinkCandidate(batchState, profile, candidate)
            effectiveSummaryInputLimit = Math.min(effectiveSummaryInputLimit, shrunk.inputLimit)
            candidateLimit = shrunk.inputLimit
            candidateMaxMessages = shrunk.maxMessages
            continue
          }
          const shrunk = canProbeShrinkOnCompactionError(error) && unknownProbeAttempts < MAX_UNKNOWN_ERROR_SHRINK_PROBES
            ? this.shrinkCandidate(batchState, profile, candidate)
            : undefined
          const probeCandidate = shrunk && shrunk.maxMessages > 0
            ? this.selectLargestBatch(batchState, profile, shrunk.maxMessages, shrunk.inputLimit, allowConsumeAll)
            : undefined
          if (!shrunk || !probeCandidate) {
            const reportedError = firstUnknownProbeError ?? error
            return finish({ failedReason: `摘要 LLM 调用失败: ${String(reportedError)}`, cause: reportedError })
          }
          if (firstUnknownProbeError === undefined) firstUnknownProbeError = error
          unknownProbeAttempts++
          pendingShrinkInputLimit = shrunk.inputLimit
          retryReason = `摘要请求返回未分类错误，试探缩批(${unknownProbeAttempts}/${MAX_UNKNOWN_ERROR_SHRINK_PROBES}): ${String(error)}`
          candidateLimit = shrunk.inputLimit
          candidateMaxMessages = shrunk.maxMessages
          continue
        }

        if (runtime.adapter !== adapterBefore || runtime.model !== modelBefore) {
          effectiveSummaryInputLimit = Math.floor(this.maxContextTokens * SUMMARY_INPUT_BUDGET_RATIO)
        } else if (unknownProbeAttempts > 0 && pendingShrinkInputLimit !== undefined) {
          effectiveSummaryInputLimit = Math.min(effectiveSummaryInputLimit, pendingShrinkInputLimit)
        }
        unknownProbeAttempts = 0
        firstUnknownProbeError = undefined
        pendingShrinkInputLimit = undefined

        if (response.stopReason === 'max_tokens') {
          retryReason = '摘要 LLM 输出因 max_tokens 截断'
          const shrunk = this.shrinkCandidate(batchState, profile, candidate)
          candidateLimit = shrunk.inputLimit
          candidateMaxMessages = shrunk.maxMessages
          continue
        }

        const summary = response.content
          .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
          .map((block) => block.text)
          .join('')
        if (summary.trim().length === 0) {
          return finish({ failedReason: '摘要 LLM 返回空摘要' })
        }

        const nextState = buildFoldedCompactionState({
          state,
          profile,
          regionStart: region.start,
          summary,
          consumedMessages: batchState.history.slice(0, candidate.messageCount),
          nextHistory: region.start === 0
            ? state.history.slice(candidate.messageCount)
            : state.history.slice(region.start + offset + candidate.messageCount),
        })
        const beforeTokens = this.estimateCompactionStateTokens(state, profile)
        const afterTokens = this.estimateCompactionStateTokens(nextState, profile)
        if (afterTokens >= beforeTokens) {
          retryReason = `压缩后 token 未下降（before=${beforeTokens}, after=${afterTokens}）`
          const shrunk = this.shrinkCandidate(batchState, profile, candidate)
          candidateLimit = shrunk.inputLimit
          candidateMaxMessages = shrunk.maxMessages
          continue
        }

        const nextMessages = this.materializeCompactionState(nextState, profile)
        const consumed = batchState.history.slice(0, candidate.messageCount).filter((message) => !isInlineSummary(message)).length
        try {
          await profile.onBatchApplied?.({
            state: nextState,
            messages: nextMessages,
            batchNumber: batchesApplied + 1,
            consumedMessages: consumed,
            totalConsumedMessages: consumedMessages + consumed,
          })
        } catch (error) {
          if (error instanceof ExecutionProtectionError) throw error
          if (signal?.aborted || isAbortError(error)) {
            return finish({ aborted: true, cause: error })
          }
          return finish({ failedReason: `压缩批次应用失败: ${String(error)}`, cause: error })
        }

        state = nextState
        messages = nextMessages
        batchesApplied++
        consumedMessages += consumed
        forcedBatchPending = false
        break
      }
    }
  }

  estimateCompactionStateTokens(state: CompactionState, profile: CompactionProfile): number {
    return this.calibrateTokenEstimate(profile.mainRequestFixedTokens
      + this.estimateTotalTokens(this.materializeCompactionState(state, profile)))
  }

  /** Only entered after ordinary safe-group compaction cannot make progress. */
  private async recoverCapacity(
    args: Parameters<ContextManager['compactBatches']>[0],
    previous: IncrementalCompactionResult,
  ): Promise<IncrementalCompactionResult> {
    const { profile, signal, target, runtime, retryParams } = args
    if (target.kind !== 'fit_hard_cap' || hasDanglingToolUse(previous.messages)) return previous
    let result = previous
    const apply = async (state: CompactionState, consumed: number): Promise<void> => {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      if (this.estimateCompactionStateTokens(state, profile) >= this.estimateCompactionStateTokens(result.state, profile)) return
      const messages = this.materializeCompactionState(state, profile)
      await profile.onBatchApplied?.({ state, messages, batchNumber: result.batchesApplied + 1,
        consumedMessages: consumed, totalConsumedMessages: result.consumedMessages + consumed })
      result = { state, messages, batchesApplied: result.batchesApplied + 1,
        consumedMessages: result.consumedMessages + consumed }
    }
    try {
      // Reverse application keeps earlier region indices valid and protected inputs in place.
      const regions = this.compactionRegions(result.state.history, profile.protectedMessageIds)
      for (const region of regions.reverse()) {
        const state = result.state
        const history = state.history.slice(region.start, region.end)
        const source = this.buildSummaryPrompt(region.start === 0 ? state.previousSummary : undefined, history, profile)
        const summary = await this.reduceOversizedText(source, profile, runtime, retryParams, signal, args.onRequestLifecycle)
        const next = buildFoldedCompactionState({
          state,
          profile,
          regionStart: region.start,
          summary,
          consumedMessages: history,
          nextHistory: state.history.slice(region.end),
        })
        await apply(next, history.filter(message => !isInlineSummary(message)).length)
      }
      if (result.state.previousSummary
        && this.estimateCompactionStateTokens(result.state, profile) > target.hardCapTokens) {
        await apply({ ...result.state, previousSummary: await this.reduceOversizedText(
          result.state.previousSummary, profile, runtime, retryParams, signal, args.onRequestLifecycle,
        ) }, 0)
      }
      // Protected input stays in its original role and position. Only its working body is shortened.
      if (this.assertExecutionProtectionReady) await assertExecutionProtection(this.assertExecutionProtectionReady)
      if (this.estimateCompactionStateTokens(result.state, profile) > target.hardCapTokens
        || (target.force && result.batchesApplied === 0)) {
        const before = this.estimateCompactionStateTokens(result.state, profile)
        const limit = Math.min(target.hardCapTokens, Math.floor(before * 0.75))
        let low = OMISSION_MARKER.length + 2
        let high = Math.max(low, Math.floor(target.hardCapTokens * CHARS_PER_TOKEN / this.tokenEstimateRatio))
        let selected: CompactionState | undefined
        while (low <= high) {
          const middle = Math.floor((low + high) / 2)
          const next = this.cropCompactionState(result.state, profile, middle)
          if (this.estimateCompactionStateTokens(next, profile) <= limit) {
            selected = next
            low = middle + 1
          } else high = middle - 1
        }
        if (selected) await apply(selected, 0)
      }
      if (this.estimateCompactionStateTokens(result.state, profile) > target.hardCapTokens
        || (target.force && result.batchesApplied === 0)) {
        return { ...result, failedReason: '必需控制上下文或未完成工具组无法容纳，已保留执行现场' }
      }
      return { ...result, failedReason: undefined }
    } catch (cause) {
      if (cause instanceof ExecutionProtectionError) throw cause
      if (signal?.aborted || isAbortError(cause)) return { ...result, aborted: true, cause }
      return { ...result, failedReason: `容量恢复失败: ${String(cause)}`, cause }
    }
  }

  private cropCompactionState(state: CompactionState, profile: CompactionProfile, maxChars: number): CompactionState {
    const project = (message: EngineMessage): EngineMessage => {
      if (profile.immutableMessageIds?.has(message.id) || 'toolResults' in message) return message
      if (message.role === 'assistant') {
        if (!isInlineSummary(message)) return message
        const summary = this.extractText(message).slice(profile.summaryMessagePrefix.length)
        return { ...message, content: [{ type: 'text', text: profile.summaryMessagePrefix + boundText(summary, maxChars) }] }
      }
      const text = typeof message.content === 'string'
        ? message.content : this.extractText(message) + '\n' + OMISSION_MARKER
      return { ...message, content: boundText(text, maxChars) }
    }
    const excerptBudget = Math.min(
      profile.keyDirectiveBudgetChars ?? DEFAULT_KEY_DIRECTIVE_BUDGET_CHARS,
      Math.max(0, maxChars - OMISSION_MARKER.length - 40),
    )
    const croppedExcerpts = state.keyDirectiveExcerpts
      ? fitKeyDirectiveExcerpts(state.keyDirectiveExcerpts, excerptBudget)
      : undefined
    return {
      protectedHead: state.protectedHead.map(project),
      protectedTail: state.protectedTail.map(project),
      history: state.history.map(project),
      ...(state.previousSummary === undefined ? {} : { previousSummary: boundText(state.previousSummary, maxChars) }),
      ...(croppedExcerpts ? { keyDirectiveExcerpts: croppedExcerpts } : {}),
      ...(state.foldedThroughTimestamp !== undefined ? { foldedThroughTimestamp: state.foldedThroughTimestamp } : {}),
    }
  }

  private async reduceOversizedText(
    source: string,
    profile: CompactionProfile,
    runtime: { adapter: LLMAdapter; model: string },
    retryParams: () => CompactionRetryOptions,
    signal?: AbortSignal,
    onRequestLifecycle?: import('./llm-adapter-types.js').LLMStreamParams['onRequestLifecycle'],
  ): Promise<string> {
    const ceiling = Math.floor(this.maxContextTokens * SUMMARY_INPUT_BUDGET_RATIO / this.tokenEstimateRatio)
    let maxFragmentChars = Number.POSITIVE_INFINITY
    let summary = ''
    for (let position = 0; position < source.length;) {
      const render = (fragment: string) => this.buildSummaryPrompt(summary || undefined, [createUserMessage(fragment)], profile)
      let length = Math.min(
        source.length - position,
        maxFragmentChars,
        Math.floor((ceiling - this.estimateSummaryRequestTokens(render(''), profile) - 16) * CHARS_PER_TOKEN),
      )
      let accepted = false
      let unknownProbeAttempts = 0
      let firstUnknownProbeError: unknown
      for (let attempt = 0; attempt < 3 && length > 0; attempt++, length = Math.floor(length / 2)) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
        const fragment = source.slice(position, position + length)
        try {
          const response = await callNonStreaming(runtime.adapter, {
            messages: [createUserMessage(render(fragment))],
            assertExecutionProtectionReady: this.assertExecutionProtectionReady,
            systemPrompt: profile.summarySystemPrompt,
            tools: [],
            model: runtime.model,
            priority: 'low',
            onRequestLifecycle,
            ...retryParams(),
            ...(unknownProbeAttempts > 0 ? { retryPolicy: COMPACTION_PROBE_RETRY_POLICY } : {}),
            ...(signal ? { signal } : {}),
          })
          unknownProbeAttempts = 0
          firstUnknownProbeError = undefined
          const text = response.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map(b => b.text).join('')
          if (response.stopReason !== 'max_tokens' && text.trim().length > 0
            && text.length < summary.length + fragment.length) {
            if (attempt > 0) {
              maxFragmentChars = Math.min(maxFragmentChars, length)
            }
            summary = text
            position += length
            accepted = true
            break
          }
        } catch (error) {
          if (error instanceof ExecutionProtectionError) throw error
          if (signal?.aborted || isAbortError(error)) throw error
          if (isContextWindowError(error, true)) {
            unknownProbeAttempts = 0
            firstUnknownProbeError = undefined
            continue
          }
          const nextLength = Math.floor(length / 2)
          if (
            canProbeShrinkOnCompactionError(error)
            && unknownProbeAttempts < MAX_UNKNOWN_ERROR_SHRINK_PROBES
            && attempt + 1 < 3
            && nextLength > 0
          ) {
            if (firstUnknownProbeError === undefined) firstUnknownProbeError = error
            unknownProbeAttempts++
            continue
          }
          throw firstUnknownProbeError ?? error
        }
      }
      if (!accepted) return boundText(source, Math.floor(source.length / 2))
    }
    return summary
  }

  updateFromUsage(usage: { readonly inputTokens: number; readonly outputTokens: number }): void {
    this.cumulativeUsage = {
      inputTokens: this.cumulativeUsage.inputTokens + usage.inputTokens,
      outputTokens: this.cumulativeUsage.outputTokens + usage.outputTokens,
    }
  }

  getCumulativeUsage(): CumulativeUsage {
    return this.cumulativeUsage
  }

  private copyState(state: CompactionState): CompactionState {
    return {
      protectedHead: [...state.protectedHead],
      ...(state.previousSummary !== undefined ? { previousSummary: state.previousSummary } : {}),
      ...(state.keyDirectiveExcerpts ? { keyDirectiveExcerpts: [...state.keyDirectiveExcerpts] } : {}),
      ...(state.foldedThroughTimestamp !== undefined ? { foldedThroughTimestamp: state.foldedThroughTimestamp } : {}),
      history: [...state.history],
      protectedTail: [...state.protectedTail],
    }
  }

  private projectBuiltinState(messages: ReadonlyArray<EngineMessage>): CompactionState {
    const protectedHead = messages.slice(0, 1)
    const possibleSummary = messages[1]
    if (
      possibleSummary?.role === 'user'
      && !('toolResults' in possibleSummary)
      && typeof possibleSummary.content === 'string'
      && possibleSummary.content.startsWith(BUILTIN_SUMMARY_MESSAGE_PREFIX)
    ) {
      const parsed = parseCompactionSummaryMessage(possibleSummary.content, BUILTIN_SUMMARY_MESSAGE_PREFIX)
      return {
        protectedHead,
        previousSummary: parsed.previousSummary,
        ...(parsed.foldedThroughTimestamp !== undefined ? { foldedThroughTimestamp: parsed.foldedThroughTimestamp } : {}),
        ...(parsed.keyDirectiveExcerpts ? { keyDirectiveExcerpts: parsed.keyDirectiveExcerpts } : {}),
        history: messages.slice(2),
        protectedTail: [],
      }
    }
    return { protectedHead, history: messages.slice(1), protectedTail: [] }
  }

  private materializeCompactionState(
    state: CompactionState,
    profile: CompactionProfile,
  ): ReadonlyArray<EngineMessage> {
    return [
      ...state.protectedHead,
      ...(state.previousSummary === undefined
        ? []
        : [createUserMessage(formatCompactionSummaryMessage({
            prefix: profile.summaryMessagePrefix,
            summary: state.previousSummary,
            foldedThroughTimestamp: state.foldedThroughTimestamp,
            keyDirectiveExcerpts: state.keyDirectiveExcerpts,
            summaryRecallHint: profile.summaryRecallHint,
          }))]),
      ...state.history,
      ...state.protectedTail,
    ]
  }

  private maxConsumablePrefix(
    history: ReadonlyArray<EngineMessage>,
    preferredKeepRecent: number,
    allowConsumeAll = false,
  ): number {
    const preferred = history.length - preferredKeepRecent
    if (preferred > 0) {
      for (let split = preferred; split > 0; split--) {
        if (this.isSafeSplit(history, split, allowConsumeAll)) return split
      }
      for (let split = preferred + 1; split <= history.length; split++) {
        if (this.isSafeSplit(history, split, allowConsumeAll)) return split
      }
      return NO_SAFE_SPLIT
    }

    // 容量需要时逐个消费最旧安全组，最后一组也可折叠。
    for (let split = 1; split <= history.length; split++) {
      if (this.isSafeSplit(history, split, allowConsumeAll)) return split
    }
    return NO_SAFE_SPLIT
  }

  private isSafeSplit(history: ReadonlyArray<EngineMessage>, split: number, allowConsumeAll = false): boolean {
    return split > 0
      && (split === history.length ? allowConsumeAll : split < history.length && !this.isToolResultMessage(history[split]))
      && !hasDanglingToolUse(history.slice(0, split))
  }

  /** 只在工具组完整结束处划分；组内插话保护该组，不让调用与结果跨摘要分离。 */
  private compactionRegions(history: ReadonlyArray<EngineMessage>, protectedIds?: ReadonlySet<string>): Array<{ start: number; end: number }> {
    const regions: Array<{ start: number; end: number }> = []
    const pending = new Set<string>()
    let start = 0
    let protectedGroup = false
    for (let index = 0; index < history.length; index++) {
      const message = history[index]
      protectedGroup ||= protectedIds?.has(message.id) === true
      if (message.role === 'assistant') {
        for (const block of message.content) if (block.type === 'tool_use') pending.add(block.id)
      } else if ('toolResults' in message) {
        for (const result of message.toolResults) {
          if (!pending.delete(result.tool_use_id) && protectedIds) protectedGroup = true
        }
      }
      if (pending.size > 0 || (index + 1 < history.length && this.isToolResultMessage(history[index + 1]))) continue
      if (!protectedGroup) {
        const previous = regions.at(-1)
        if (previous?.end === start) previous.end = index + 1
        else regions.push({ start, end: index + 1 })
      }
      start = index + 1
      protectedGroup = false
    }
    return regions
  }

  private selectLargestBatch(
    state: CompactionState,
    profile: CompactionProfile,
    maxMessages: number,
    inputLimit: number,
    allowConsumeAll = false,
  ): { readonly messageCount: number; readonly prompt: string; readonly inputTokens: number } | undefined {
    const safeCounts: number[] = []
    for (let count = 1; count <= maxMessages; count++) {
      if (this.isSafeSplit(state.history, count, allowConsumeAll)
        && state.history.slice(0, count).some((message) => !isInlineSummary(message))) safeCounts.push(count)
    }
    let low = 0
    let high = safeCounts.length - 1
    let selected: { messageCount: number; prompt: string; inputTokens: number } | undefined
    while (low <= high) {
      const middle = Math.floor((low + high) / 2)
      const messageCount = safeCounts[middle]
      const prompt = this.buildSummaryPrompt(
        state.previousSummary,
        state.history.slice(0, messageCount),
        profile,
      )
      const inputTokens = this.estimateSummaryRequestTokens(prompt, profile)
      if (inputTokens <= inputLimit) {
        selected = { messageCount, prompt, inputTokens }
        low = middle + 1
      } else {
        high = middle - 1
      }
    }
    return selected
  }

  private shrinkCandidate(
    state: CompactionState,
    profile: CompactionProfile,
    candidate: { readonly messageCount: number; readonly inputTokens: number },
  ): { readonly maxMessages: number; readonly inputLimit: number } {
    const fixedTokens = this.estimateSummaryRequestTokens(
      this.buildSummaryPrompt(state.previousSummary, [], profile),
      profile,
    )
    return {
      maxMessages: candidate.messageCount - 1,
      inputLimit: fixedTokens + Math.max(1, Math.floor((candidate.inputTokens - fixedTokens) / 2)),
    }
  }

  private estimateSummaryRequestTokens(prompt: string, profile: CompactionProfile): number {
    return this.estimateStaticPromptTokens(profile.summarySystemPrompt, [])
      + this.estimateMessageTokens(createUserMessage(prompt))
  }

  private isToolResultMessage(msg: EngineMessage): boolean {
    return 'toolResults' in msg
  }

  private estimateContentBlocks(blocks: ReadonlyArray<ContentBlock>): number {
    let chars = 0
    for (const block of blocks) {
      switch (block.type) {
        case 'text':
          chars += block.text.length
          break
        case 'image':
          // Images are estimated as a fixed token count; convert back to chars
          // so the final /CHARS_PER_TOKEN math yields ~IMAGE_TOKENS
          chars += IMAGE_TOKENS * CHARS_PER_TOKEN
          break
        case 'tool_use':
          chars += block.name.length + JSON.stringify(block.input).length
          break
        case 'tool_result':
          chars += block.content.length
          break
        case 'raw_reasoning':
          chars += isPlainTextReasoningData(block.data)
            ? block.data.reasoning_content.length
            : JSON.stringify(block.data).length
          break
      }
    }
    return chars
  }

  private buildSummaryPrompt(
    previousSummary: string | undefined,
    messages: ReadonlyArray<EngineMessage>,
    profile: CompactionProfile,
  ): string {
    const toolResultLimit = profile.summaryToolResultMaxChars ?? DEFAULT_SUMMARY_TOOL_RESULT_MAX_CHARS
    const slimmingNote = previousSummary !== undefined && previousSummary.length > BLOATED_PREVIOUS_SUMMARY_CHARS
      ? `注意：上方此前摘要已达 ${previousSummary.length} 字（明显臃肿）。请借本次更新主动瘦身收敛至约 2000~4000 字高密度状态：合并或退场已彻底完结的早期阶段详情、去除跨节重复条目、将任务板/文档中已有持久内容改写为简短引用；同时完整保留当前目标、最新用户纠偏、有效约束及来源、仍易误用的作废项、关键验证证据与当前下一步。`
      : undefined
    if (profile.kind === 'manager') {
      const toolNameByUseId = new Map<string, string>()
      for (const message of messages) {
        if (message.role !== 'assistant') continue
        for (const block of message.content) {
          if (block.type === 'tool_use') toolNameByUseId.set(block.id, block.name)
        }
      }
      const parts: string[] = []
      if (previousSummary !== undefined) parts.push(`此前摘要:\n${previousSummary}`)
      parts.push(`待折叠的新增对话:\n${messages.map((message) => this.renderManagerMessage(message, profile, toolResultLimit, toolNameByUseId)).join('\n\n')}`)
      if (slimmingNote) parts.push(slimmingNote)
      parts.push('请把以上内容(含此前摘要,若有)合并为一段更新后的摘要,只输出摘要正文本身,不要加任何前后缀说明、时间戳或计数。')
      return parts.join('\n\n')
    }

    const parts: string[] = []
    const toolNames = new Set<string>()
    for (const message of messages) {
      if (message.role === 'assistant') {
        for (const block of message.content) {
          if (block.type === 'tool_use') toolNames.add(block.name)
        }
      }
      const role = message.role === 'assistant' ? 'Assistant' : 'User'
      const directive = profile.extractKeyDirective?.(message)
      if (directive !== undefined) {
        parts.push(`User: [高优先级指令] ${directive}`)
        continue
      }
      const text = this.extractText(message, toolResultLimit)
      if (text) parts.push(`${role}: ${text}`)
    }

    const lines = ['以下是需要压缩的历史上下文。请生成后续继续执行任务所需的结构化摘要：']
    if (previousSummary !== undefined) {
      lines.push('', `此前摘要:\n${previousSummary}`)
    }
    lines.push('', ...parts)
    if (toolNames.size > 0) lines.push('', `使用过的工具: ${[...toolNames].join(', ')}`)
    if (slimmingNote) lines.push('', slimmingNote)
    return lines.join('\n')
  }

  private renderManagerMessage(
    message: EngineMessage,
    profile: CompactionProfile,
    toolResultLimit: number,
    toolNameByUseId: ReadonlyMap<string, string> = new Map(),
  ): string {
    if (message.role === 'assistant') {
      return `assistant: ${message.content.flatMap((block) => {
        if (block.type === 'text') return [block.text]
        if (block.type === 'tool_use') {
          return [`tool_use(${block.id}, ${block.name}): ${JSON.stringify(block.input)}`]
        }
        return []
      }).join('\n')}`
    }
    if ('toolResults' in message) {
      return message.toolResults
        .map((result) => {
          const limit = toolNameByUseId.get(result.tool_use_id) === 'get_worker_turn'
            ? Math.max(toolResultLimit, DEFAULT_SUMMARY_WORKER_TURN_MAX_CHARS)
            : toolResultLimit
          return `tool_result(${result.tool_use_id}, is_error=${result.is_error}): ${boundSummaryToolResult(result.content, limit)}`
        })
        .join('\n')
    }
    const directive = profile.extractKeyDirective?.(message)
    if (directive !== undefined) {
      return `user: [高优先级人类指令]\n${directive}`
    }
    return `user: ${this.extractText(message)}`
  }

  /**
   * @param maxToolResultChars 单条 tool_result 的字符上限（仅摘要输入路径传，
   *   纯文本折叠路径不传以保持原行为）
   */
  private extractText(msg: EngineMessage, maxToolResultChars?: number): string {
    if (msg.role === 'assistant') {
      const assistantMsg = msg as EngineAssistantMessage
      return assistantMsg.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join(' ')
    }

    if ('toolResults' in msg) {
      const toolMsg = msg as EngineToolResultMessage
      return toolMsg.toolResults
        .map((r) => (maxToolResultChars === undefined ? r.content : boundSummaryToolResult(r.content, maxToolResultChars)))
        .join(' ')
    }

    const userMsg = msg as EngineUserMessage
    if (typeof userMsg.content === 'string') {
      return userMsg.content
    }

    return userMsg.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join(' ')
  }
}
