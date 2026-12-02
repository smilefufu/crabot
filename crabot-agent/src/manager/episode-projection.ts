/**
 * Manager episode 人话投影（protocol-agent-v3 3.2.0 §8.4）。
 *
 * 独立文件避免 read-model.ts 继续膨胀；纯函数不读盘、不抛畸形 span。
 */
import type { ManagerEpisodeTrace, ManagerEpisodeSpan } from './trace-types.js'

export interface EpisodeAction {
  kind: 'spawn_worker' | 'send_to_worker' | 'cancel_worker' | 'other'
  label: string
  worker_id?: string
  occurred_at?: string
}

export interface WorkerProjectionRef {
  worker_id: string
  title?: string
  state_to?: string
}

export interface EpisodeReply {
  excerpt: string
  sent_at: string
  tool_name?: string
}

export interface CausalParentProjection {
  trace_id: string
  started_at: string
  status: ManagerEpisodeTrace['status']
  trigger: ManagerEpisodeTrace['trigger']
  outcome?: ManagerEpisodeTrace['outcome']
  latest_reply_excerpt?: string
  latest_reply_at?: string
  replies?: EpisodeReply[]
  human_inputs?: ManagerEpisodeTrace['human_inputs']
  reply_excerpt?: string
  actions?: EpisodeAction[]
}

export interface ManagerEpisodeProjection extends ManagerEpisodeTrace {
  latest_reply_excerpt?: string
  latest_reply_at?: string
  replies?: EpisodeReply[]
  reply_excerpt?: string
  actions?: EpisodeAction[]
  worker_ref?: WorkerProjectionRef
  /** worker_event 的 spawn 父 episode 不在当前分页时，携带最小人话上下文。 */
  causal_parent?: CausalParentProjection
}

export interface EpisodeWorkerFact {
  worker_id: string
  title: string
  status: string
  spawned_by_episode?: string
}

export const REPLY_TOOLS = new Set([
  'send_message',
  'send_private_message',
  'send_master_private',
  'send_daily_reflection_summary',
])

export const WORKER_ACTION_TOOLS = new Set([
  'spawn_worker',
  'send_to_worker',
  'request_worker_stop',
  'request_worker_interrupt',
  'respond_to_worker_ui',
  'resolve_worker_turn',
  'kill_worker',
  'cancel_worker',
])

export function projectManagerEpisode(
  trace: ManagerEpisodeTrace,
  workerFacts: ReadonlyMap<string, EpisodeWorkerFact>,
): ManagerEpisodeProjection {
  let replyExcerpt: string | undefined
  let latestReply: { text: string; at: string } | undefined
  const replies: EpisodeReply[] = []
  const actions: EpisodeAction[] = []

  for (const span of trace.spans ?? []) {
    const detail = toolDetail(span)
    if (!detail) continue
    const { name, inputSummary, outputSummary } = detail
    if (REPLY_TOOLS.has(name)) {
      const content = extractStringField(inputSummary, 'content')
      if (content) {
        const excerpt = truncate(content, 120)
        if (!replyExcerpt) replyExcerpt = excerpt
        const at = deliveredAt(span, outputSummary)
        if (at) {
          replies.push({ excerpt, sent_at: at, tool_name: name })
          if (!latestReply || Date.parse(at) >= Date.parse(latestReply.at)) {
            latestReply = { text: excerpt, at }
          }
        }
      }
    }
    if (name === 'spawn_worker') {
      if (isDeferredOrFailedDispatch(span, outputSummary)) continue
      const workerId = extractWorkerIdField(outputSummary)
      const title = extractStringField(inputSummary, 'title')
        ?? (workerId ? workerFacts.get(workerId)?.title : undefined)
      actions.push({
        occurred_at: span.started_at,
        kind: 'spawn_worker',
        label: `派活：${title ?? workerId ?? '新 worker'}`,
        ...(workerId ? { worker_id: workerId } : {}),
      })
    } else if (name === 'send_to_worker') {
      if (isDeferredOrFailedDispatch(span, outputSummary)) continue
      const workerId = extractWorkerIdField(inputSummary) ?? extractWorkerIdField(outputSummary)
      const title = workerId ? workerFacts.get(workerId)?.title : undefined
      actions.push({
        occurred_at: span.started_at,
        kind: 'send_to_worker',
        label: `跟进：${title ?? workerId ?? 'worker'}`,
        ...(workerId ? { worker_id: workerId } : {}),
      })
    } else if (name === 'kill_worker' || name === 'cancel_worker') {
      const workerId = extractWorkerIdField(inputSummary) ?? extractWorkerIdField(outputSummary)
      const title = workerId ? workerFacts.get(workerId)?.title : undefined
      actions.push({
        occurred_at: span.started_at,
        kind: 'cancel_worker',
        label: `取消：${title ?? workerId ?? 'worker'}`,
        ...(workerId ? { worker_id: workerId } : {}),
      })
    } else if (name === 'request_worker_interrupt') {
      const workerId = extractWorkerIdField(inputSummary) ?? extractWorkerIdField(outputSummary)
      const title = workerId ? workerFacts.get(workerId)?.title : undefined
      actions.push({
        occurred_at: span.started_at,
        kind: 'other',
        label: `请求中断：${title ?? workerId ?? 'worker'}`,
        ...(workerId ? { worker_id: workerId } : {}),
      })
    }
  }

  const eventWorkerId = trace.trigger?.type === 'worker_event'
    ? workerIdFromTrigger(trace.trigger.source, trace.trigger.summary)
    : undefined
  const fact = eventWorkerId ? workerFacts.get(eventWorkerId) : undefined
  const workerRef = eventWorkerId ? {
    worker_id: eventWorkerId,
    ...(fact?.title ? { title: fact.title } : {}),
    ...(fact?.status ? { state_to: fact.status } : {}),
  } : undefined

  replies.sort((a, b) => {
    const timeA = Date.parse(a.sent_at)
    const timeB = Date.parse(b.sent_at)
    if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
      return timeA - timeB
    }
    return a.sent_at.localeCompare(b.sent_at)
  })

  return {
    ...trace,
    ...(replyExcerpt ? { reply_excerpt: replyExcerpt } : {}),
    ...(latestReply ? { latest_reply_excerpt: latestReply.text, latest_reply_at: latestReply.at } : {}),
    ...(replies.length > 0 ? { replies } : {}),
    ...(actions.length > 0 ? { actions } : {}),
    ...(workerRef ? { worker_ref: workerRef } : {}),
  }
}

export function withCausalParent(
  episode: ManagerEpisodeProjection,
  parent: ManagerEpisodeProjection | undefined,
): ManagerEpisodeProjection {
  if (!parent || episode.trigger.type !== 'worker_event') return episode
  return {
    ...episode,
    causal_parent: {
      trace_id: parent.trace_id,
      started_at: parent.started_at,
      status: parent.status,
      trigger: parent.trigger,
      ...(parent.outcome ? { outcome: parent.outcome } : {}),
      ...(parent.human_inputs ? { human_inputs: parent.human_inputs } : {}),
      ...(parent.latest_reply_excerpt ? { latest_reply_excerpt: parent.latest_reply_excerpt, latest_reply_at: parent.latest_reply_at } : {}),
      ...(parent.replies ? { replies: parent.replies } : {}),
      ...(parent.reply_excerpt ? { reply_excerpt: parent.reply_excerpt } : {}),
      ...(parent.actions ? { actions: parent.actions } : {}),
    },
  }
}

export function managerActivitySummary(trace: ManagerEpisodeProjection): string {
  const summary = trace.trigger?.summary ?? ''
  const excerpt = summary.includes('：') ? summary.slice(summary.indexOf('：') + 1).replace(/（合并 \d+ 个唤醒）$/, '') : ''
  switch (trace.trigger?.type) {
    case 'human_message': return excerpt ? `你：${excerpt}` : '收到一条人类消息'
    case 'attention_flush': return excerpt ? `群聊：${excerpt}` : '群聊注意力放行'
    case 'schedule': return summary.replace(/^定时任务:/, '定时：')
    case 'worker_event': return trace.worker_ref?.title
      ? `${trace.worker_ref.title}：${statusLabel(trace.worker_ref.state_to) ?? '有新进展'}`
      : summary
    case 'sub_agent_call': return `子代理：${summary}`
    default: return summary
  }
}

function statusLabel(status: string | undefined): string | undefined {
  if (!status) return undefined
  const labels: Record<string, string> = {
    queued: '排队', running: '执行中', halted: '已停止待处置',
    completed: '已完成', failed: '失败', cancelled: '已取消',
  }
  return labels[status] ?? status
}

function deliveredAt(span: ManagerEpisodeSpan, output: string): string | undefined {
  if (span.status !== 'completed' || (span.details as Record<string, unknown>).is_error === true) return undefined
  try {
    const receipt = JSON.parse(output.replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, ''))
    if (!receipt || receipt.buffered === true || receipt.sent_at === null || receipt.error) return undefined
    const at = typeof receipt.sent_at === 'string' ? receipt.sent_at
      : typeof receipt.platform_message_id === 'string' && receipt.platform_message_id ? span.ended_at : undefined
    return at && Number.isFinite(Date.parse(at)) ? at : undefined
  } catch {
    // 截断或不明回包只能保留旧摘要，不能推断投递成功。
    return undefined
  }
}

function toolDetail(span: ManagerEpisodeSpan): {
  name: string
  inputSummary: string
  outputSummary: string
} | undefined {
  if (span.type !== 'tool_call' || !span.details || typeof span.details !== 'object') return undefined
  const value = span.details as Record<string, unknown>
  if (typeof value.name !== 'string') return undefined
  return {
    name: value.name,
    inputSummary: typeof value.input_summary === 'string' ? value.input_summary : '',
    outputSummary: typeof value.output_summary === 'string' ? value.output_summary : '',
  }
}

/** 截断 JSON summary 也可提取：先 parse，失败后只扫描目标 JSON string token。 */
export function extractStringField(summary: string, field: string): string | undefined {
  if (!summary) return undefined
  try {
    const parsed = JSON.parse(summary) as Record<string, unknown>
    return typeof parsed[field] === 'string' ? parsed[field] : undefined
  } catch {
    // JSON.stringify 字符串 token（处理转义；目标值自身被截断时返回可用前缀）。
    const marker = `"${field}"`
    const markerAt = summary.indexOf(marker)
    if (markerAt < 0) return undefined
    const colon = summary.indexOf(':', markerAt + marker.length)
    if (colon < 0) return undefined
    let cursor = colon + 1
    while (/\s/.test(summary[cursor] ?? '')) cursor += 1
    // 目标字段不是 string 时不跨字段误取后一个引号。
    if (summary[cursor] !== '"') return undefined

    let output = ''
    for (let i = cursor + 1; i < summary.length; i += 1) {
      const char = summary[i]
      if (char === '"') return output
      if (char !== '\\') { output += char; continue }
      const escaped = summary[++i]
      if (escaped === undefined) break
      const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }
      if (simple[escaped] !== undefined) { output += simple[escaped]; continue }
      if (escaped === 'u') {
        const hex = summary.slice(i + 1, i + 5)
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) break
        output += String.fromCharCode(Number.parseInt(hex, 16))
        i += 4
      }
    }
    const partial = output.endsWith('…') ? output.slice(0, -1) : output
    return partial ? `${partial}…` : undefined
  }
}

function isDeferredOrFailedDispatch(span: ManagerEpisodeSpan, outputSummary: string): boolean {
  if ((span.details as Record<string, unknown> | undefined)?.is_error === true || span.status === 'failed') return true
  const status = extractStringField(outputSummary, 'status')
  if (status === 'review_pending' || status === 'gate_closed' || status === 'revise' || status === 'uncertain') return true
  try {
    const parsed = JSON.parse(outputSummary) as Record<string, unknown>
    if (parsed && parsed.dispatched === false) return true
  } catch {
    if (/"dispatched"\s*:\s*false/.test(outputSummary)) return true
  }
  return false
}

function workerIdFromTrigger(source: string | undefined, summary: string): string | undefined {
  if (source?.startsWith('worker:')) return source.slice('worker:'.length)
  const match = summary.match(/\((w-[^)]+)\)/)
  return match?.[1]
}

/**
 * worker_id 是精确标识符：以「…」结尾说明来源摘要被截断，前缀值不可用于 join/导航
 * （存量 300 字符硬截 span 的实测形态）。此时返回 undefined，调用方不产出假 ID；
 * 需要时由调用方用回执（output_summary）兜底。
 */
function extractWorkerIdField(summary: string): string | undefined {
  const value = extractStringField(summary, 'worker_id')
  if (value === undefined || value.endsWith('…')) return undefined
  return value
}

function truncate(text: string, max: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  return normalized.length > max ? `${normalized.slice(0, max)}…` : normalized
}
