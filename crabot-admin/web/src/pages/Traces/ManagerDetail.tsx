import React, { useEffect, useMemo, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { Loading } from '../../components/Common/Loading'
import { MainLayout } from '../../components/Layout/MainLayout'
import {
  agentObservabilityService,
  type LedgerWorker,
  type ManagerAdminSummary,
  type ManagerEpisodeSpan,
  type ManagerEpisodeTrace,
  type ManagerEpisodeHumanInput,
  type ManagerInboundMessageSnapshot,
} from '../../services/agent-observability'
import './ManagerDetail.css'

type ViewMode = 'conversation' | 'technical'
type ManagerAction = NonNullable<ManagerEpisodeTrace['actions']>[number]
type RunningWorkers =
  | { status: 'loading' }
  | { status: 'ready'; items: LedgerWorker[] }
  | { status: 'unknown' }
type InboundStatus =
  | { status: 'loading'; items: [] }
  | { status: 'ready'; items: ManagerInboundMessageSnapshot[]; snapshotAt: string }
  | { status: 'unknown'; items: [] }

const SPAN_STATUS_COLOR: Record<ManagerEpisodeSpan['status'], string> = {
  running: 'var(--warning)', completed: 'var(--success)', failed: 'var(--error)',
}

const TRIGGER_LABEL: Record<ManagerEpisodeTrace['trigger']['type'], string> = {
  human_message: '你发来消息',
  attention_flush: '群聊消息',
  schedule: '定时触发',
  worker_event: '执行器进展',
  sub_agent_call: '子代理调用',
  system: '系统提示',
}

function SpanRow({ span }: { span: ManagerEpisodeSpan }) {
  return (
    <div className="manager-detail__span-row">
      <span style={{ color: SPAN_STATUS_COLOR[span.status] }}>●</span>
      <span>{span.type}</span>
      <span>{span.status === 'running' ? '未结束' : span.status === 'failed' ? '失败' : '已完成'} · {span.duration_ms !== undefined ? `${span.duration_ms} 毫秒` : '耗时未记录'}</span>
      <span>{span.details === undefined ? '' : JSON.stringify(span.details)}</span>
    </div>
  )
}

function displayTime(iso: string): string {
  const date = new Date(iso)
  const today = new Date()
  return date.toDateString() === today.toDateString()
    ? date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

function elapsedLabel(fromIso: string, snapshotIso: string): string {
  const parsedSeconds = Math.floor((Date.parse(snapshotIso) - Date.parse(fromIso)) / 1000)
  const elapsedSeconds = Number.isFinite(parsedSeconds) ? Math.max(0, parsedSeconds) : 0
  if (elapsedSeconds < 60) return `${elapsedSeconds} 秒`
  const minutes = Math.floor(elapsedSeconds / 60)
  if (minutes < 60) return `${minutes} 分 ${elapsedSeconds % 60} 秒`
  const hours = Math.floor(minutes / 60)
  return `${hours} 小时 ${minutes % 60} 分`
}

function channelLabel(managerKey: string): string {
  if (managerKey.startsWith('feishu-') || managerKey.startsWith('feishu::')) return '飞书'
  if (managerKey.startsWith('wechat-') || managerKey.startsWith('wechat::')) return '微信'
  return '会话'
}

function managerTitle(managerKey: string, summary?: ManagerAdminSummary): string {
  const displayName = summary?.display_name?.trim()
  return displayName && displayName !== managerKey ? displayName : `${channelLabel(managerKey)}会话`
}

function triggerText(episode: ManagerEpisodeTrace): string {
  const summary = episode.trigger.summary
  const excerpt = summary.includes('：') ? summary.slice(summary.indexOf('：') + 1).replace(/（合并 \d+ 个唤醒）$/, '') : ''
  switch (episode.trigger.type) {
    case 'human_message': return excerpt ? `你：「${excerpt}」` : '你发来一条消息（历史记录无摘要）'
    case 'attention_flush': return excerpt ? `群聊消息：「${excerpt}」` : '群聊注意力放行'
    case 'schedule': return `定时任务：${summary.replace(/^定时任务:/, '')}`
    case 'worker_event': return episode.worker_ref?.title
      ? `「${episode.worker_ref.title}」进展${episode.worker_ref.state_to ? `：${workerStateLabel(episode.worker_ref.state_to)}` : ''}`
      : summary
    case 'sub_agent_call': return `子代理调用：${summary}`
    case 'system': return summary
  }
}

function workerStateLabel(status: string): string {
  const labels: Record<string, string> = {
    queued: '排队', running: '执行中', halted: '已停止待处置', closed: '已关闭', waiting_input: '等输入',
    completed: '已完成', failed: '失败', cancelled: '已取消',
  }
  return labels[status] ?? status
}

function episodeStatusLabel(status: ManagerEpisodeTrace['status']): string {
  return status === 'running' ? '回合未结束' : status === 'failed' ? '失败' : '已完成'
}

function episodeActivityStatusLabel(status: ManagerEpisodeTrace['status']): string {
  return status === 'running' ? '回合未结束' : status === 'failed' ? '失败' : '已处理'
}

const SPAN_LABEL: Record<ManagerEpisodeSpan['type'], string> = {
  agent_loop: '主控循环', llm_call: '模型调用', tool_call: '工具调用', sub_agent_call: '子代理调用',
  decision: '决策', context_assembly: '上下文组装', memory_write: '记忆写入', rpc_call: '模块调用',
}

function spanLabel(span: ManagerEpisodeSpan): string {
  const details = span.details
  const name = details && typeof details === 'object' && 'name' in details && typeof details.name === 'string'
    ? details.name : ''
  return `${SPAN_LABEL[span.type]}${name ? ` ${name}` : ''}`
}

function latestExecutionRecord(episode: ManagerEpisodeTrace): { at: string; label: string } {
  const latestReplyAt = episode.latest_reply_at ?? episode.replies?.[episode.replies.length - 1]?.sent_at
  const records = [
    { at: episode.started_at, label: '回合开始' },
    ...episode.spans.map(span => ({
      at: span.ended_at ?? span.started_at,
      label: `${spanLabel(span)} · ${span.status === 'running' ? '未结束' : span.status === 'failed' ? '失败' : '已完成'}`,
    })),
    ...(episode.actions ?? []).flatMap(action => action.occurred_at ? [{ at: action.occurred_at, label: action.label }] : []),
    ...(latestReplyAt ? [{ at: latestReplyAt, label: '已发送回复' }] : []),
  ]
  return records.reduce((a, b) => Date.parse(b.at) >= Date.parse(a.at) ? b : a)
}

function EpisodeExecution({ episode, now }: { episode: ManagerEpisodeTrace; now: string }) {
  if (episode.status !== 'running') return null
  const openSteps = episode.spans.filter(span => span.status === 'running' && span.type !== 'agent_loop')
  const latest = latestExecutionRecord(episode)
  return (
    <div className="manager-detail__execution" aria-label="主控执行记录">
      {openSteps.length > 0 ? openSteps.map(span => (
        <div key={span.span_id}>
          <strong>未结束步骤：{spanLabel(span)}</strong>
          <span>步骤已持续 {elapsedLabel(span.started_at, now)}</span>
        </div>
      )) : <strong>当前执行步骤未知</strong>}
      <div>最后记录：{latest.label}</div>
      <div className="manager-detail__execution-time">
        <time dateTime={latest.at}>{displayTime(latest.at)}</time>
        <span>距最近记录 {elapsedLabel(latest.at, now)}</span>
        <span>回合已持续 {elapsedLabel(episode.started_at, now)}</span>
      </div>
    </div>
  )
}

function TechnicalDetails({ episode }: { episode: ManagerEpisodeTrace }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="manager-detail__technical-details">
      <button className="manager-detail__technical-toggle" type="button" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? '收起技术详情' : '查看技术详情'}
      </button>
      {open && (
        <div className="manager-detail__technical-body">
          <div className="manager-detail__technical-meta">
            运行标识：{episode.trace_id} · 耗时：{episode.duration_ms === undefined ? '—' : `${episode.duration_ms} 毫秒`} · 状态：{episodeStatusLabel(episode.status)}
          </div>
          <div>最初触发：{triggerText(episode)}</div>
          {episode.outcome && <div>处理结果：{episode.outcome.summary}{episode.outcome.error ? ` · ${episode.outcome.error}` : ''}</div>}
          {episode.total_usage && (
            <div>
              用量：输入 {episode.total_usage.input_tokens} / 输出 {episode.total_usage.output_tokens}
              {episode.total_usage.cache_read_tokens ? ` / 缓存读取 ${episode.total_usage.cache_read_tokens}` : ''}
            </div>
          )}
          {episode.spans.map((span) => <SpanRow key={span.span_id} span={span} />)}
        </div>
      )}
    </div>
  )
}

const ACTION_LABEL: Partial<Record<ManagerAction['kind'], string>> = {
  spawn_worker: '派给执行器',
  send_to_worker: '继续交给执行器',
  cancel_worker: '停止执行器',
}

function actionWorkerTitle(action: ManagerAction): string {
  return action.label.replace(/^[^：:]+[：:]\s*/, '').trim() || action.worker_id || action.label
}

function EpisodeIdChip({ traceId }: { traceId: string }) {
  return <code>ep · {traceId.slice(0, 8)}</code>
}

function WorkerRefLink({ episode }: { episode: ManagerEpisodeTrace }) {
  if (!episode.worker_ref) return null
  return (
    <Link className="manager-detail__worker-ref-link" to={`/traces/workers/${encodeURIComponent(episode.worker_ref.worker_id)}`}>
      来自执行器：{episode.worker_ref.title ?? episode.worker_ref.worker_id}
      {episode.worker_ref.state_to ? `（${workerStateLabel(episode.worker_ref.state_to)}）` : ''}
    </Link>
  )
}

function InboundDetails({ item }: { item: ManagerInboundMessageSnapshot }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="manager-detail__inbound-details">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? '收起消息详情' : '查看消息详情'}
      </button>
      {open && (
        <div className="manager-detail__inbound-detail-body">
          <span>消息标识：{item.platform_message_id}</span>
          {item.episode_id && <span>Episode：{item.episode_id}</span>}
        </div>
      )}
    </div>
  )
}

function InboundEntry({
  item,
  queuePosition,
  snapshotAt,
}: {
  item: ManagerInboundMessageSnapshot
  queuePosition?: number
  snapshotAt: string
}) {
  const processing = item.status === 'processing'
  const statusLabel = processing ? '处理中' : '排队中'
  const statusMeta = processing
    ? elapsedLabel(item.platform_timestamp, snapshotAt)
    : `第 ${queuePosition ?? 1} 位 · ${elapsedLabel(item.platform_timestamp, snapshotAt)}`
  return (
    <article className={`manager-detail__event manager-detail__event--inbound is-${item.status}`}>
      <time className="manager-detail__event-time" dateTime={item.platform_timestamp}>{displayTime(item.platform_timestamp)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span className="manager-detail__event-status">
              <span className="manager-detail__status-dot" aria-hidden="true" />
              {statusLabel}
            </span>
            <span className="manager-detail__status-meta">{statusMeta}</span>
          </div>
          <InboundDetails item={item} />
        </div>
        <div className="manager-detail__event-title">{item.preview}</div>
        <div className="manager-detail__message-meta">
          <span>{item.sender_display_name || '未知发送者'}</span>
          {item.episode_id && <EpisodeIdChip traceId={item.episode_id} />}
        </div>
      </div>
    </article>
  )
}

function HumanEntry({
  item,
  episode,
  requiresReply,
  unreplied,
  processing,
  partialNote,
}: {
  item: ManagerEpisodeHumanInput
  episode: ManagerEpisodeTrace
  requiresReply: boolean
  unreplied: boolean
  processing: boolean
  partialNote: boolean
}) {
  return (
    <article className={`manager-detail__event manager-detail__event--human${unreplied ? ' is-unreplied' : ''}${processing ? ' is-processing' : ''}`}>
      <time className="manager-detail__event-time" dateTime={item.platform_timestamp}>{displayTime(item.platform_timestamp)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span>{requiresReply ? '人类消息' : '群聊旁观'}</span>
            {processing && (
              <span className="manager-detail__event-status">
                <span className="manager-detail__status-dot" aria-hidden="true" />
                处理中
              </span>
            )}
            {unreplied && <span className="manager-detail__unreplied-badge">未回复</span>}
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        <div className="manager-detail__event-title">{item.preview}</div>
        <div className="manager-detail__message-meta">
          <span>{item.sender_display_name || '未知发送者'}</span>
          <EpisodeIdChip traceId={episode.trace_id} />
          {partialNote && <span>消息记录不完整</span>}
        </div>
      </div>
    </article>
  )
}

function LegacyHumanEntry({ episode }: { episode: ManagerEpisodeTrace }) {
  return (
    <article className="manager-detail__event manager-detail__event--human">
      <time className="manager-detail__event-time" dateTime={episode.started_at}>{displayTime(episode.started_at)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span>{TRIGGER_LABEL[episode.trigger.type]}</span>
            <span className="manager-detail__episode-status">{episodeActivityStatusLabel(episode.status)}</span>
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        <div className="manager-detail__event-title">{triggerText(episode)}</div>
        <div className="manager-detail__message-meta">
          <span>历史消息明细未记录</span>
          <EpisodeIdChip traceId={episode.trace_id} />
        </div>
      </div>
    </article>
  )
}

function ReplyEntry({
  reply,
  episode,
  sentAt,
}: {
  reply: TimelineReply
  episode: ManagerEpisodeTrace
  sentAt: string
}) {
  return (
    <article className="manager-detail__event manager-detail__event--reply">
      <time className="manager-detail__event-time" dateTime={sentAt}>{displayTime(sentAt)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span>主控回复</span>
            {episode.trigger.type === 'worker_event' && <WorkerRefLink episode={episode} />}
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        <div className="manager-detail__reply">
          {reply.verified
            ? <><strong>已发送回复</strong>：{reply.excerpt}</>
            : <><strong>历史首条回复摘要（投递状态未核实）</strong>：{reply.excerpt}</>}
        </div>
        <div className="manager-detail__message-meta">
          <EpisodeIdChip traceId={episode.trace_id} />
        </div>
      </div>
    </article>
  )
}

function ActionEntry({
  action,
  occurredAt,
  episode,
  runningWorkerIds,
}: {
  action: ManagerAction
  occurredAt: string
  episode: ManagerEpisodeTrace
  runningWorkerIds: ReadonlySet<string>
}) {
  return (
    <article className="manager-detail__event manager-detail__event--action">
      <time className="manager-detail__event-time" dateTime={occurredAt}>{displayTime(occurredAt)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span>主控操作</span>
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        <div className="manager-detail__action">
          {action.worker_id ? (
            <>
              <span className="manager-detail__action-kind">{ACTION_LABEL[action.kind] ?? action.label}</span>
              <Link to={`/traces/workers/${encodeURIComponent(action.worker_id)}`}>{actionWorkerTitle(action)}</Link>
              <Link className="manager-detail__action-worker-id" to={`/traces/workers/${encodeURIComponent(action.worker_id)}`}>{action.worker_id}</Link>
              {runningWorkerIds.has(action.worker_id) && <span className="manager-detail__action-current">当前：执行中</span>}
            </>
          ) : (
            <span className="manager-detail__action-kind">{action.label}</span>
          )}
        </div>
        <div className="manager-detail__message-meta">
          <EpisodeIdChip traceId={episode.trace_id} />
        </div>
      </div>
    </article>
  )
}

function ExecutionEntry({
  episode,
  timestamp,
  hasHumanEntries,
  now,
}: {
  episode: ManagerEpisodeTrace
  timestamp: string
  hasHumanEntries: boolean
  now: string
}) {
  const hasVerifiedReply = extractVerifiedReplies(episode).length > 0
  return (
    <article className="manager-detail__event is-processing">
      <time className="manager-detail__event-time" dateTime={timestamp}>{displayTime(timestamp)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span className="manager-detail__event-status">
              <span className="manager-detail__status-dot" aria-hidden="true" />
              {hasVerifiedReply ? '本轮已回复，回合未结束' : '回合未结束'}
            </span>
            <span>{TRIGGER_LABEL[episode.trigger.type]}</span>
            {episode.trigger.type === 'worker_event' && <WorkerRefLink episode={episode} />}
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        {!hasHumanEntries && <div className="manager-detail__event-title">{triggerText(episode)}</div>}
        <EpisodeExecution episode={episode} now={now} />
        <div className="manager-detail__message-meta">
          <EpisodeIdChip traceId={episode.trace_id} />
        </div>
      </div>
    </article>
  )
}

function FailureEntry({
  episode,
  timestamp,
  hasHumanEntries,
}: {
  episode: ManagerEpisodeTrace
  timestamp: string
  hasHumanEntries: boolean
}) {
  return (
    <article className="manager-detail__event is-failed">
      <time className="manager-detail__event-time" dateTime={timestamp}>{displayTime(timestamp)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span className="manager-detail__episode-status">失败</span>
            <span>{TRIGGER_LABEL[episode.trigger.type]}</span>
            {episode.trigger.type === 'worker_event' && <WorkerRefLink episode={episode} />}
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        {!hasHumanEntries && <div className="manager-detail__event-title">{triggerText(episode)}</div>}
        <div className="manager-detail__failure">失败原因：{episode.outcome?.error ?? episode.outcome?.summary ?? '未知原因'}</div>
        <div className="manager-detail__message-meta">
          <EpisodeIdChip traceId={episode.trace_id} />
        </div>
      </div>
    </article>
  )
}

interface FailedOpenDelegationReview {
  spanId: string
  reviewId?: string
  timestamp: string
  error: string
  callCount: number
}

function extractFailedOpenDelegationReviews(episode: ManagerEpisodeTrace): FailedOpenDelegationReview[] {
  return episode.spans
    .filter((span) => {
      if (span.type !== 'decision' || !span.details || typeof span.details !== 'object') return false
      const details = span.details as Record<string, unknown>
      return details.kind === 'delegation_review' && details.outcome === 'failed_open'
    })
    .map((span) => {
      const details = span.details as Record<string, unknown>
      const error = typeof details.technical_error === 'string' && details.technical_error.trim()
        ? details.technical_error
        : '派工复核服务异常，已按 failed-open 直放行'
      const reviewId = typeof details.reviewId === 'string' && details.reviewId
        ? details.reviewId
        : undefined
      const callIds = Array.isArray(details.callIds) ? details.callIds : []
      return {
        spanId: span.span_id,
        ...(reviewId ? { reviewId } : {}),
        timestamp: span.ended_at ?? span.started_at,
        error,
        callCount: callIds.length,
      }
    })
}

function DelegationReviewWarningEntry({
  episode,
  review,
}: {
  episode: ManagerEpisodeTrace
  review: FailedOpenDelegationReview
}) {
  return (
    <article className="manager-detail__event is-warning">
      <time className="manager-detail__event-time" dateTime={review.timestamp}>{displayTime(review.timestamp)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span className="manager-detail__episode-status">派工复核失败（已放行）</span>
            <span>{TRIGGER_LABEL[episode.trigger.type]}</span>
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        <div className="manager-detail__event-title">
          后台派工复核异常{review.callCount > 0 ? `（涉及 ${review.callCount} 个派工调用已直放行）` : '（已直放行）'}
        </div>
        <div className="manager-detail__warning">
          复核报错：{review.error}
          {review.reviewId && <div className="manager-detail__warning-detail">复核 ID：{review.reviewId}</div>}
        </div>
        <div className="manager-detail__message-meta">
          <EpisodeIdChip traceId={episode.trace_id} />
        </div>
      </div>
    </article>
  )
}

function SilentWakeSummary({ episode, nested }: { episode: ManagerEpisodeTrace; nested: boolean }) {
  const body = (
    <>
      <div className="manager-detail__event-header">
        <div className="manager-detail__event-labels">
          <span>{TRIGGER_LABEL[episode.trigger.type]}</span>
          <span className="manager-detail__silent-tag">静默唤醒</span>
          {episode.trigger.type === 'worker_event' && <WorkerRefLink episode={episode} />}
        </div>
        <TechnicalDetails episode={episode} />
      </div>
      <div className="manager-detail__silent-item-title">{triggerText(episode)}</div>
      <div className="manager-detail__message-meta">
        <EpisodeIdChip traceId={episode.trace_id} />
      </div>
    </>
  )
  if (nested) {
    return (
      <div className="manager-detail__silent-child">
        <time className="manager-detail__silent-child-time" dateTime={episode.started_at}>{displayTime(episode.started_at)}</time>
        <div className="manager-detail__silent-child-body">{body}</div>
      </div>
    )
  }
  return (
    <article className="manager-detail__event manager-detail__event--silent">
      <time className="manager-detail__event-time" dateTime={episode.started_at}>{displayTime(episode.started_at)}</time>
      <div className="manager-detail__event-body">{body}</div>
    </article>
  )
}

function silentBreakdownLabel(episodes: ReadonlyArray<ManagerEpisodeTrace>): string {
  const counts: Record<'schedule' | 'worker_event' | 'system', number> = { schedule: 0, worker_event: 0, system: 0 }
  for (const episode of episodes) {
    if (episode.trigger.type in counts) {
      counts[episode.trigger.type as keyof typeof counts] += 1
    }
  }
  const parts: string[] = []
  if (counts.schedule > 0) parts.push(`定时任务×${counts.schedule}`)
  if (counts.worker_event > 0) parts.push(`执行器进展×${counts.worker_event}`)
  if (counts.system > 0) parts.push(`系统唤醒×${counts.system}`)
  return parts.join(' · ')
}

function SilentWakeGroupEntry({
  groupId,
  episodes,
  expanded,
  onToggle,
}: {
  groupId: string
  episodes: ReadonlyArray<ManagerEpisodeTrace>
  expanded: boolean
  onToggle: (id: string) => void
}) {
  const newest = episodes[0]
  const oldest = episodes[episodes.length - 1]
  const breakdown = silentBreakdownLabel(episodes)
  const timeSpan = episodes.length > 1
    ? `${displayTime(oldest.started_at)} - ${displayTime(newest.started_at)}`
    : displayTime(newest.started_at)
  return (
    <article className="manager-detail__event manager-detail__event--silent-group">
      <time className="manager-detail__event-time" dateTime={newest.started_at}>{displayTime(newest.started_at)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__silent-group-row">
          <div className="manager-detail__silent-group-summary">
            <span>期间 {episodes.length} 次静默后台检查{breakdown ? ` · ${breakdown}` : ''}</span>
            {episodes.length > 1 && <span className="manager-detail__silent-span">{timeSpan}</span>}
          </div>
          <button
            className="manager-detail__silent-group-toggle"
            type="button"
            onClick={() => onToggle(groupId)}
            aria-expanded={expanded}
          >
            {expanded ? '收起明细' : `展开 ${episodes.length} 条明细`}
          </button>
        </div>
        {expanded && (
          <div className="manager-detail__silent-children">
            {episodes.map((episode) => <SilentWakeSummary key={episode.trace_id} episode={episode} nested />)}
          </div>
        )}
      </div>
    </article>
  )
}

function SystemEventEntry({ episode }: { episode: ManagerEpisodeTrace }) {
  return (
    <article className="manager-detail__event">
      <time className="manager-detail__event-time" dateTime={episode.started_at}>{displayTime(episode.started_at)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span>{TRIGGER_LABEL[episode.trigger.type]}</span>
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        <div className="manager-detail__event-title">{triggerText(episode)}</div>
        <div className="manager-detail__message-meta">
          <EpisodeIdChip traceId={episode.trace_id} />
        </div>
      </div>
    </article>
  )
}

function TechnicalEventList({ episodes }: { episodes: ManagerEpisodeTrace[] }) {
  return (
    <div className="manager-detail__technical-list" role="tabpanel" aria-label="技术事件">
      {episodes.map((episode) => (
        <article className="manager-detail__technical-event" key={episode.trace_id}>
          <time>{displayTime(episode.started_at)}</time>
          <div>
            <div className="manager-detail__technical-event-header">
              <span>{TRIGGER_LABEL[episode.trigger.type]}</span>
              <span>{episodeStatusLabel(episode.status)}</span>
            </div>
            <TechnicalDetails episode={episode} />
          </div>
        </article>
      ))}
    </div>
  )
}

function Pagination({ page, totalPages, onPageChange }: { page: number; totalPages: number; onPageChange: (page: number) => void }) {
  return (
    <div className="manager-detail__pagination">
      <button disabled={page <= 1} onClick={() => onPageChange(page - 1)}>上一页</button>
      <span>第 {page} / {totalPages} 页</span>
      <button disabled={page >= totalPages} onClick={() => onPageChange(page + 1)}>下一页</button>
    </div>
  )
}

interface TimelineReply {
  excerpt: string
  sentAt: string
  verified: boolean
  toolName?: string
}

type RawTimelineItem =
  | { kind: 'inbound'; id: string; timestamp: string; item: ManagerInboundMessageSnapshot; queuePosition?: number }
  | { kind: 'human'; id: string; timestamp: string; item: ManagerEpisodeHumanInput; episode: ManagerEpisodeTrace; requiresReply: boolean; unreplied: boolean; processing: boolean; partialNote: boolean }
  | { kind: 'human_legacy'; id: string; timestamp: string; episode: ManagerEpisodeTrace }
  | { kind: 'reply'; id: string; timestamp: string; reply: TimelineReply; episode: ManagerEpisodeTrace }
  | { kind: 'action'; id: string; timestamp: string; action: ManagerAction; episode: ManagerEpisodeTrace }
  | { kind: 'execution'; id: string; timestamp: string; episode: ManagerEpisodeTrace; hasHumanEntries: boolean }
  | { kind: 'failure'; id: string; timestamp: string; episode: ManagerEpisodeTrace; hasHumanEntries: boolean }
  | { kind: 'delegation_review_warning'; id: string; timestamp: string; episode: ManagerEpisodeTrace; review: FailedOpenDelegationReview }
  | { kind: 'system_event'; id: string; timestamp: string; episode: ManagerEpisodeTrace }
  | { kind: 'silent_wake'; id: string; timestamp: string; episode: ManagerEpisodeTrace }

type TimelineRow =
  | RawTimelineItem
  | { kind: 'silent_group'; id: string; timestamp: string; episodes: ManagerEpisodeTrace[] }

const TIMELINE_KIND_RANK: Record<RawTimelineItem['kind'], number> = {
  inbound: 6,
  execution: 5,
  failure: 5,
  delegation_review_warning: 5,
  action: 4,
  reply: 3,
  human: 2,
  human_legacy: 2,
  system_event: 1,
  silent_wake: 0,
}

function itemSortRank(item: RawTimelineItem): number {
  if (item.kind === 'inbound' && item.item.status === 'processing') return TIMELINE_KIND_RANK.human
  return TIMELINE_KIND_RANK[item.kind]
}

function compareIsoDesc(a: string, b: string): number {
  const timeA = Date.parse(a)
  const timeB = Date.parse(b)
  if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
    return timeB - timeA
  }
  return b.localeCompare(a)
}

function extractVerifiedReplies(episode: ManagerEpisodeTrace): TimelineReply[] {
  if (episode.replies?.length) {
    return episode.replies.map((reply) => ({
      excerpt: reply.excerpt,
      sentAt: reply.sent_at,
      verified: true,
      ...(reply.tool_name ? { toolName: reply.tool_name } : {}),
    }))
  }
  if (episode.latest_reply_excerpt) {
    return [{
      excerpt: episode.latest_reply_excerpt,
      sentAt: episode.latest_reply_at ?? episode.started_at,
      verified: true,
    }]
  }
  return []
}

function extractDisplayReplies(episode: ManagerEpisodeTrace): TimelineReply[] {
  const verified = extractVerifiedReplies(episode)
  if (verified.length > 0) return verified
  if (episode.reply_excerpt && !episode.human_inputs) {
    return [{ excerpt: episode.reply_excerpt, sentAt: episode.started_at, verified: false }]
  }
  return []
}

function isSilentBackgroundWake(episode: ManagerEpisodeTrace): boolean {
  if (episode.status !== 'completed') return false
  if (episode.trigger.type !== 'schedule' && episode.trigger.type !== 'system' && episode.trigger.type !== 'worker_event') {
    return false
  }
  if (episode.human_inputs?.items.length) return false
  if (episode.replies?.length || episode.latest_reply_excerpt || episode.reply_excerpt) return false
  if (episode.actions?.length) return false
  if (extractFailedOpenDelegationReviews(episode).length > 0) return false
  return true
}

function computeUnrepliedHumanIds(
  episodes: ReadonlyArray<ManagerEpisodeTrace>,
  page: number,
): Set<string> {
  const verifiedReplies: Array<{ episodeId: string; ts: number }> = []
  const requiredInputs: Array<{ id: string; episodeId: string; ended: boolean; ts: number }> = []

  for (const episode of episodes) {
    for (const reply of extractVerifiedReplies(episode)) {
      verifiedReplies.push({ episodeId: episode.trace_id, ts: Date.parse(reply.sentAt) })
    }
    if (!episode.human_inputs) continue
    for (const item of episode.human_inputs.items) {
      const requiresReply = item.requires_reply !== undefined
        ? item.requires_reply
        : episode.trigger.type === 'human_message'
      if (!requiresReply) continue
      requiredInputs.push({
        id: `${episode.trace_id}:${item.platform_message_id}`,
        episodeId: episode.trace_id,
        ended: episode.status !== 'running',
        ts: Date.parse(item.platform_timestamp),
      })
    }
  }

  requiredInputs.sort((a, b) => {
    if (Number.isFinite(a.ts) && Number.isFinite(b.ts) && a.ts !== b.ts) return a.ts - b.ts
    return a.id.localeCompare(b.id)
  })

  const repliedEpisodeIds = new Set(verifiedReplies.map((reply) => reply.episodeId))
  const unreplied = new Set<string>()
  for (const input of requiredInputs) {
    if (!input.ended || repliedEpisodeIds.has(input.episodeId) || !Number.isFinite(input.ts)) continue
    const nextBoundary = requiredInputs.find((other) => Number.isFinite(other.ts) && other.ts > input.ts)?.ts
    if (nextBoundary === undefined && page > 1) continue
    const repliedLater = verifiedReplies.some((reply) =>
      Number.isFinite(reply.ts)
      && reply.ts >= input.ts
      && (nextBoundary === undefined || reply.ts < nextBoundary),
    )
    if (!repliedLater) unreplied.add(input.id)
  }
  return unreplied
}

function currentInboundMessages(
  episodes: ReadonlyArray<ManagerEpisodeTrace>,
  inbound: ReadonlyArray<ManagerInboundMessageSnapshot>,
): ManagerInboundMessageSnapshot[] {
  const ended = new Map(episodes.filter(episode => episode.status !== 'running').map(episode => [episode.trace_id, episode]))
  return inbound.filter(item => {
    const episode = item.episode_id ? ended.get(item.episode_id) : undefined
    return item.status !== 'processing' || !episode || (episode.human_inputs !== undefined
      && !episode.human_inputs.items.some(input => input.platform_message_id === item.platform_message_id))
  })
}

function collapseSilentWakes(
  rawItems: ReadonlyArray<RawTimelineItem>,
  showSilentWakes: boolean,
): TimelineRow[] {
  if (showSilentWakes) return [...rawItems]
  const rows: TimelineRow[] = []
  let buffer: Extract<RawTimelineItem, { kind: 'silent_wake' }>[] = []

  const flush = () => {
    if (buffer.length === 0) return
    rows.push({
      kind: 'silent_group',
      id: `silent-group:${buffer[0].episode.trace_id}:${buffer[buffer.length - 1].episode.trace_id}`,
      timestamp: buffer[0].timestamp,
      episodes: buffer.map((item) => item.episode),
    })
    buffer = []
  }

  for (const item of rawItems) {
    if (item.kind === 'silent_wake') {
      buffer.push(item)
    } else {
      flush()
      rows.push(item)
    }
  }
  flush()
  return rows
}

function buildContinuousTimeline(
  episodes: ReadonlyArray<ManagerEpisodeTrace>,
  inbound: ReadonlyArray<ManagerInboundMessageSnapshot>,
  options: { page: number; showSilentWakes: boolean },
): { rows: TimelineRow[]; silentWakeCount: number } {
  const rawItems: RawTimelineItem[] = []
  const consumed = new Set<string>()
  const inboundKey = (item: ManagerInboundMessageSnapshot) => `${item.episode_id ?? ''}:${item.platform_message_id}`
  const unrepliedIds = computeUnrepliedHumanIds(episodes, options.page)
  let silentWakeCount = 0

  for (const episode of episodes) {
    if (isSilentBackgroundWake(episode)) {
      silentWakeCount += 1
      rawItems.push({
        kind: 'silent_wake',
        id: `silent:${episode.trace_id}`,
        timestamp: episode.started_at,
        episode,
      })
      continue
    }

    const live = inbound.filter(item => item.status === 'processing' && item.episode_id === episode.trace_id)
    let hasHumanEntries = false

    if (episode.human_inputs) {
      const messages = new Map(episode.human_inputs.items.map(item => [item.platform_message_id, item]))
      const processingIds = new Set<string>()
      for (const item of live) {
        if (!messages.has(item.platform_message_id)) messages.set(item.platform_message_id, item)
        processingIds.add(item.platform_message_id)
        consumed.add(inboundKey(item))
      }
      const ordered = [...messages.values()].sort((a, b) =>
        compareIsoDesc(a.platform_timestamp, b.platform_timestamp) || b.platform_message_id.localeCompare(a.platform_message_id))
      ordered.forEach((item, index) => {
        const entryId = `${episode.trace_id}:${item.platform_message_id}`
        const requiresReply = item.requires_reply !== undefined
          ? item.requires_reply
          : episode.trigger.type === 'human_message'
        rawItems.push({
          kind: 'human',
          id: entryId,
          timestamp: item.platform_timestamp,
          item,
          episode,
          requiresReply,
          unreplied: unrepliedIds.has(entryId),
          processing: episode.status === 'running' && processingIds.has(item.platform_message_id),
          partialNote: episode.human_inputs?.coverage === 'partial' && index === 0,
        })
      })
      hasHumanEntries = ordered.length > 0
    } else if (episode.status === 'running' && live.length > 0) {
      for (const item of live) {
        consumed.add(inboundKey(item))
        rawItems.push({ kind: 'inbound', id: inboundKey(item), timestamp: item.platform_timestamp, item })
      }
      hasHumanEntries = true
    } else if (episode.trigger.type === 'human_message' || episode.trigger.type === 'attention_flush') {
      rawItems.push({
        kind: 'human_legacy',
        id: `human-legacy:${episode.trace_id}`,
        timestamp: episode.started_at,
        episode,
      })
      hasHumanEntries = true
    }

    const displayReplies = extractDisplayReplies(episode)
    displayReplies.forEach((reply, index) => {
      rawItems.push({
        kind: 'reply',
        id: `${episode.trace_id}:reply:${index}:${reply.sentAt}`,
        timestamp: reply.sentAt,
        reply,
        episode,
      })
    })

    const actions = episode.actions ?? []
    actions.forEach((action, index) => {
      rawItems.push({
        kind: 'action',
        id: `${episode.trace_id}:action:${index}:${action.kind}:${action.worker_id ?? ''}`,
        timestamp: action.occurred_at ?? episode.started_at,
        action,
        episode,
      })
    })

    const failedOpenReviews = extractFailedOpenDelegationReviews(episode)
    failedOpenReviews.forEach((review, index) => {
      rawItems.push({
        kind: 'delegation_review_warning',
        id: `${episode.trace_id}:delegation-review-warning:${review.spanId}:${index}`,
        timestamp: review.timestamp,
        episode,
        review,
      })
    })

    if (episode.status === 'running') {
      rawItems.push({
        kind: 'execution',
        id: `execution:${episode.trace_id}`,
        timestamp: latestExecutionRecord(episode).at,
        episode,
        hasHumanEntries,
      })
    } else if (episode.status === 'failed') {
      rawItems.push({
        kind: 'failure',
        id: `failure:${episode.trace_id}`,
        timestamp: episode.ended_at ?? episode.started_at,
        episode,
        hasHumanEntries,
      })
    } else if (!hasHumanEntries && displayReplies.length === 0 && actions.length === 0 && failedOpenReviews.length === 0) {
      rawItems.push({
        kind: 'system_event',
        id: `system:${episode.trace_id}`,
        timestamp: episode.started_at,
        episode,
      })
    }
  }

  const queued = inbound.filter(item => item.status === 'queued')
    .sort((a, b) => -compareIsoDesc(a.platform_timestamp, b.platform_timestamp) || a.platform_message_id.localeCompare(b.platform_message_id))
  for (const item of inbound) {
    if (consumed.has(inboundKey(item))) continue
    rawItems.push({
      kind: 'inbound',
      id: `inbound:${inboundKey(item)}`,
      timestamp: item.platform_timestamp,
      item,
      ...(item.status === 'queued' ? { queuePosition: queued.indexOf(item) + 1 } : {}),
    })
  }

  rawItems.sort((a, b) =>
    compareIsoDesc(a.timestamp, b.timestamp)
    || (itemSortRank(b) - itemSortRank(a))
    || a.id.localeCompare(b.id),
  )

  return {
    rows: collapseSilentWakes(rawItems, options.showSilentWakes),
    silentWakeCount,
  }
}

/** 两个接口可能跨越回合收尾：已观察到的输入不能被较旧历史响应抹去。 */
function retainObservedInputs(
  episode: ManagerEpisodeTrace,
  previous: ManagerEpisodeTrace | undefined,
  inbound: ReadonlyArray<ManagerInboundMessageSnapshot>,
): ManagerEpisodeTrace {
  if (!episode.human_inputs) return episode
  const recorded = episode.human_inputs.items
  const observed = inbound.filter(item => item.status === 'processing' && item.episode_id === episode.trace_id)
  const items = new Map([...(previous?.human_inputs?.items ?? []), ...observed, ...recorded]
    .map(item => [item.platform_message_id, item]))
  return {
    ...episode,
    human_inputs: {
      coverage: items.size > recorded.length ? 'partial' : episode.human_inputs.coverage,
      items: [...items.values()],
    },
  }
}

async function listRunningWorkers(managerKey: string): Promise<LedgerWorker[]> {
  const items: LedgerWorker[] = []
  let page = 1

  while (true) {
    const result = await agentObservabilityService.listWorkers({
      manager_key: managerKey,
      status: 'running',
      page,
      page_size: 100,
    })
    items.push(...result.items)
    if (page >= result.pagination.total_pages) return items
    page += 1
  }
}

const ManagerDetailContent: React.FC = () => {
  const { managerKey = '' } = useParams()
  const [episodes, setEpisodes] = useState<ManagerEpisodeTrace[]>([])
  const [manager, setManager] = useState<ManagerAdminSummary | undefined>()
  const [page, setPage] = useState(1)
  const [totalPages, setTotalPages] = useState(1)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<ViewMode>('conversation')
  const [runningWorkers, setRunningWorkers] = useState<RunningWorkers>({ status: 'loading' })
  const [inboundStatus, setInboundStatus] = useState<InboundStatus>({ status: 'loading', items: [] })
  const [now, setNow] = useState(() => new Date().toISOString())
  const [episodesRefreshedAt, setEpisodesRefreshedAt] = useState<string>()
  const [showSilentWakes, setShowSilentWakes] = useState(false)
  const [expandedSilentGroups, setExpandedSilentGroups] = useState<ReadonlySet<string>>(() => new Set())
  const currentInbound = useMemo(
    () => currentInboundMessages(episodes, inboundStatus.status === 'ready' ? inboundStatus.items : []),
    [episodes, inboundStatus],
  )
  const { rows: timelineRows, silentWakeCount } = useMemo(
    () => buildContinuousTimeline(episodes, currentInbound, { page, showSilentWakes }),
    [episodes, currentInbound, page, showSilentWakes],
  )
  const queuedCount = inboundStatus.status === 'ready'
    ? currentInbound.filter((item) => item.status === 'queued').length
    : undefined
  const processingCount = inboundStatus.status === 'ready'
    ? currentInbound.filter((item) => item.status === 'processing' && !episodes.some(episode => episode.trace_id === item.episode_id && episode.status !== 'running')).length
    : undefined
  const runningWorkerIds = useMemo(
    () => new Set(runningWorkers.status === 'ready' ? runningWorkers.items.map((worker) => worker.worker_id) : []),
    [runningWorkers],
  )

  useEffect(() => {
    setPage(1)
    setShowSilentWakes(false)
    setExpandedSilentGroups(new Set())
  }, [managerKey])

  useEffect(() => {
    setExpandedSilentGroups(new Set())
  }, [page])

  const toggleSilentGroup = (id: string): void => {
    setExpandedSilentGroups((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  useEffect(() => {
    let cancelled = false
    let requestInFlight = false
    setLoading(true)
    setError(null)
    setEpisodesRefreshedAt(undefined)
    setInboundStatus({ status: 'loading', items: [] })

    const refresh = async (initial: boolean): Promise<void> => {
      if (cancelled || requestInFlight) return
      requestInFlight = true
      const refreshEpisodes = initial || page === 1
      try {
        const [inboundResult, episodeResult] = await Promise.allSettled([
          agentObservabilityService.getManagerInboundStatus(managerKey),
          refreshEpisodes
            ? agentObservabilityService.listManagerEpisodes(managerKey, page, 20)
            : Promise.resolve(null),
        ])
        if (cancelled) return

        if (inboundResult.status === 'fulfilled') {
          setInboundStatus({
            status: 'ready',
            items: inboundResult.value.items,
            snapshotAt: inboundResult.value.snapshot_at,
          })
        } else {
          setInboundStatus({ status: 'unknown', items: [] })
        }

        if (episodeResult.status === 'fulfilled' && episodeResult.value) {
          const received = episodeResult.value.items
          const live = inboundResult.status === 'fulfilled' ? inboundResult.value.items : []
          setEpisodes(previous => received.map(episode => retainObservedInputs(
            episode,
            previous.find(item => item.manager_key === managerKey && item.trace_id === episode.trace_id),
            live,
          )))
          setTotalPages(Math.max(1, episodeResult.value.pagination.total_pages))
          setEpisodesRefreshedAt(new Date().toISOString())
          setError(null)
        } else if (episodeResult.status === 'rejected') {
          setError(episodeResult.reason instanceof Error ? episodeResult.reason.message : String(episodeResult.reason))
          if (initial) setEpisodes([])
        }
      } finally {
        requestInFlight = false
        if (!cancelled && initial) setLoading(false)
      }
    }

    void refresh(true)
    const interval = window.setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        setNow(new Date().toISOString())
        void refresh(false)
      }
    }, 2_000)
    const handleVisibilityChange = (): void => {
      if (document.visibilityState !== 'hidden') {
        setNow(new Date().toISOString())
        void refresh(false)
      }
    }
    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => {
      cancelled = true
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', handleVisibilityChange)
    }
  }, [managerKey, page])

  useEffect(() => {
    let cancelled = false
    let requestInFlight = false
    setRunningWorkers({ status: 'loading' })
    setManager(undefined)
    const refresh = async (): Promise<void> => {
      if (cancelled || requestInFlight || document.visibilityState === 'hidden') return
      requestInFlight = true
      try {
        const [workersResult, managersResult] = await Promise.allSettled([
          listRunningWorkers(managerKey), agentObservabilityService.listManagers(1, 100),
        ])
        if (cancelled) return
        setRunningWorkers(workersResult.status === 'fulfilled'
          ? { status: 'ready', items: workersResult.value } : { status: 'unknown' })
        setManager(managersResult.status === 'fulfilled'
          ? managersResult.value.items.find(item => item.manager_key === managerKey) : undefined)
      } finally {
        requestInFlight = false
      }
    }
    void refresh()
    const interval = window.setInterval(() => { void refresh() }, 2_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      cancelled = true
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [managerKey])

  return (
    <div className="manager-detail">
      <header className="manager-detail__heading">
        <div>
          <Link to="/traces" className="manager-detail__back">返回会话列表</Link>
          <h1>{managerTitle(managerKey, manager)}</h1>
          <div className="manager-detail__session-id">会话标识：{managerKey}</div>
        </div>
        {manager?.last_activity_at && <div className="manager-detail__last-activity">最近活动：{displayTime(manager.last_activity_at)}</div>}
      </header>
      {loading ? <Loading /> : (
        <>
          <div className="manager-detail__tabs" role="tablist" aria-label="会话视图">
            <button className={view === 'conversation' ? 'is-active' : ''} type="button" role="tab" aria-selected={view === 'conversation'} onClick={() => setView('conversation')}>对话与操作</button>
            <button className={view === 'technical' ? 'is-active' : ''} type="button" role="tab" aria-selected={view === 'technical'} onClick={() => setView('technical')}>技术事件</button>
          </div>
          {view === 'conversation' ? (
            <div className="manager-detail__content-grid" role="tabpanel" aria-label="对话与操作">
              <section>
                <div className="manager-detail__stream-heading">
                  <div className="manager-detail__stream-title-group">
                    <strong>会话动态</strong>
                    {silentWakeCount > 0 && (
                      <button
                        className="manager-detail__silent-toggle"
                        type="button"
                        aria-pressed={showSilentWakes}
                        onClick={() => setShowSilentWakes((value) => !value)}
                      >
                        显示静默后台唤醒（{silentWakeCount}）
                      </button>
                    )}
                  </div>
                  <span className={`manager-detail__live-state${error || inboundStatus.status === 'unknown' ? ' is-unknown' : ''}`}>
                    {error ? '回合刷新失败' : inboundStatus.status === 'unknown' ? '在途状态暂不可用' : '最新在上'}
                    {episodesRefreshedAt && <time dateTime={episodesRefreshedAt}>回合数据刷新于 {new Date(episodesRefreshedAt).toLocaleTimeString('zh-CN', { hour12: false })}</time>}
                  </span>
                </div>
                {error && <div className="manager-detail__history-error">历史活动暂不可用：{error}</div>}
                <div className={`manager-detail__event-list${timelineRows.length === 0 ? ' is-empty' : ''}`} aria-live="polite">
                  {timelineRows.map((row) => {
                    switch (row.kind) {
                      case 'inbound':
                        return <InboundEntry
                          key={row.id}
                          item={row.item}
                          queuePosition={row.queuePosition}
                          snapshotAt={inboundStatus.status === 'ready' ? inboundStatus.snapshotAt : row.timestamp}
                        />
                      case 'human':
                        return <HumanEntry
                          key={row.id}
                          item={row.item}
                          episode={row.episode}
                          requiresReply={row.requiresReply}
                          unreplied={row.unreplied}
                          processing={row.processing}
                          partialNote={row.partialNote}
                        />
                      case 'human_legacy':
                        return <LegacyHumanEntry key={row.id} episode={row.episode} />
                      case 'reply':
                        return <ReplyEntry key={row.id} reply={row.reply} episode={row.episode} sentAt={row.timestamp} />
                      case 'action':
                        return <ActionEntry
                          key={row.id}
                          action={row.action}
                          occurredAt={row.timestamp}
                          episode={row.episode}
                          runningWorkerIds={runningWorkerIds}
                        />
                      case 'execution':
                        return <ExecutionEntry
                          key={row.id}
                          episode={row.episode}
                          timestamp={row.timestamp}
                          hasHumanEntries={row.hasHumanEntries}
                          now={now}
                        />
                      case 'failure':
                        return <FailureEntry
                          key={row.id}
                          episode={row.episode}
                          timestamp={row.timestamp}
                          hasHumanEntries={row.hasHumanEntries}
                        />
                      case 'delegation_review_warning':
                        return <DelegationReviewWarningEntry
                          key={row.id}
                          episode={row.episode}
                          review={row.review}
                        />
                      case 'silent_group':
                        return <SilentWakeGroupEntry
                          key={row.id}
                          groupId={row.id}
                          episodes={row.episodes}
                          expanded={expandedSilentGroups.has(row.id)}
                          onToggle={toggleSilentGroup}
                        />
                      case 'silent_wake':
                        return <SilentWakeSummary key={row.id} episode={row.episode} nested={false} />
                      case 'system_event':
                        return <SystemEventEntry key={row.id} episode={row.episode} />
                    }
                  })}
                  {timelineRows.length === 0 && (
                    <div className="manager-detail__empty">
                      {inboundStatus.status === 'unknown' ? '当前消息状态未知，且暂无可显示的历史活动。' : '该会话暂无动态。'}
                    </div>
                  )}
                </div>
                <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />
              </section>
              <aside className="manager-detail__summary" aria-label="会话摘要">
                <section>
                  <h2>会话</h2>
                  <div className="manager-detail__summary-name">{managerTitle(managerKey, manager)}</div>
                  <div>{channelLabel(managerKey)} · 会话记录</div>
                </section>
                <section>
                  <h2>当前状态</h2>
                  <dl>
                    {processingCount !== undefined && <div><dt>回合内消息</dt><dd>{processingCount} 条</dd></div>}
                    {queuedCount !== undefined && <div><dt>排队中</dt><dd>{queuedCount} 条</dd></div>}
                    {inboundStatus.status === 'unknown' && <div><dt>消息状态</dt><dd className="is-unknown">未知</dd></div>}
                    {manager && <div><dt>执行中</dt><dd>{manager.running_worker_count ?? 0} 个</dd></div>}
                    {manager && <div><dt>待执行</dt><dd>{manager.queued_worker_count ?? 0} 个</dd></div>}
                    {manager && <div><dt>续办候选</dt><dd>{manager.continuation_candidate_count ? `${manager.continuation_candidate_count} 个` : '—'}</dd></div>}
                    {manager?.worker_attention_count ? <div><dt>待核实</dt><dd>{manager.worker_attention_count} 个</dd></div> : null}
                    <div><dt>本页记录</dt><dd>{episodes.length} 条</dd></div>
                    <div><dt>当前页</dt><dd>{page} / {totalPages}</dd></div>
                  </dl>
                </section>
                <section>
                  <h2>正在执行</h2>
                  {runningWorkers.status === 'loading' && <div className="manager-detail__running-state">读取中…</div>}
                  {runningWorkers.status === 'unknown' && <div className="manager-detail__running-state is-unknown">暂不可用（unknown）</div>}
                  {runningWorkers.status === 'ready' && (runningWorkers.items.length > 0 ? (
                    <div className="manager-detail__running-list">
                      {runningWorkers.items.map((worker) => (
                        <div key={worker.worker_id} className="manager-detail__running-worker">
                          <span>执行中</span>
                          <Link to={`/traces/workers/${encodeURIComponent(worker.worker_id)}`}>{worker.task.title}</Link>
                          <code>{worker.worker_id}</code>
                        </div>
                      ))}
                    </div>
                  ) : <div className="manager-detail__running-state">无</div>)}
                  <div className="manager-detail__running-note">仅展示此刻状态为执行中的执行器；未结束包含排队与等待输入。</div>
                </section>
              </aside>
            </div>
          ) : (
            <>
              {error && <div className="manager-detail__history-error">技术事件暂不可用：{error}</div>}
              {episodes.length > 0
                ? <TechnicalEventList episodes={episodes} />
                : !error && <div className="manager-detail__empty">该会话暂无技术事件。</div>}
              <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />
            </>
          )}
        </>
      )}
    </div>
  )
}

export const ManagerDetail: React.FC = () => <MainLayout><ManagerDetailContent /></MainLayout>
