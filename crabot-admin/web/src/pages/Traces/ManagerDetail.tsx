import React, { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useParams } from 'react-router-dom'
import { Loading } from '../../components/Common/Loading'
import { MainLayout } from '../../components/Layout/MainLayout'
import i18n from '../../i18n'
import { formatDateTime, formatTime } from '../../utils/format'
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

function triggerLabel(type: ManagerEpisodeTrace['trigger']['type']): string {
  return i18n.t(`tasks:managerDetail.trigger.${type}`)
}

function SpanRow({ span }: { span: ManagerEpisodeSpan }) {
  const { t } = useTranslation('tasks')
  const status = t(`managerDetail.spanStatus.${span.status}`)
  const duration = span.duration_ms !== undefined
    ? t('common.durationMs', { ms: span.duration_ms })
    : t('managerDetail.spanStatus.durationUnrecorded')
  return (
    <div className="manager-detail__span-row">
      <span style={{ color: SPAN_STATUS_COLOR[span.status] }}>●</span>
      <span>{span.type}</span>
      <span>{status} · {duration}</span>
      <span>{span.details === undefined ? '' : JSON.stringify(span.details)}</span>
    </div>
  )
}

function displayTime(iso: string): string {
  const date = new Date(iso)
  const today = new Date()
  return date.toDateString() === today.toDateString()
    ? formatTime(date, { hour: '2-digit', minute: '2-digit', hour12: false })
    : formatDateTime(date, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
}

function elapsedLabel(fromIso: string, snapshotIso: string): string {
  const parsedSeconds = Math.floor((Date.parse(snapshotIso) - Date.parse(fromIso)) / 1000)
  const elapsedSeconds = Number.isFinite(parsedSeconds) ? Math.max(0, parsedSeconds) : 0
  if (elapsedSeconds < 60) return i18n.t('tasks:common.durationSeconds', { seconds: elapsedSeconds })
  const minutes = Math.floor(elapsedSeconds / 60)
  if (minutes < 60) return i18n.t('tasks:common.durationMinutesSeconds', { minutes, seconds: elapsedSeconds % 60 })
  const hours = Math.floor(minutes / 60)
  return i18n.t('tasks:common.durationHoursMinutes', { hours, minutes: minutes % 60 })
}

function channelLabel(managerKey: string): string {
  if (managerKey.startsWith('feishu-') || managerKey.startsWith('feishu::')) return i18n.t('tasks:managerDetail.channel.feishu')
  if (managerKey.startsWith('wechat-') || managerKey.startsWith('wechat::')) return i18n.t('tasks:managerDetail.channel.wechat')
  return i18n.t('tasks:managerDetail.channel.default')
}

function managerTitle(managerKey: string, summary?: ManagerAdminSummary): string {
  const displayName = summary?.display_name?.trim()
  return displayName && displayName !== managerKey
    ? displayName
    : i18n.t('tasks:managerDetail.defaultTitle', { channel: channelLabel(managerKey) })
}

function triggerText(episode: ManagerEpisodeTrace): string {
  const summary = episode.trigger.summary
  const excerpt = summary.includes('：') ? summary.slice(summary.indexOf('：') + 1).replace(/（合并 \d+ 个唤醒）$/, '') : '' // i18n-ignore backend summary parsing
  switch (episode.trigger.type) {
    case 'human_message':
      return excerpt
        ? i18n.t('tasks:managerDetail.triggerText.humanExcerpt', { excerpt })
        : i18n.t('tasks:managerDetail.triggerText.humanNoSummary')
    case 'attention_flush':
      return excerpt
        ? i18n.t('tasks:managerDetail.triggerText.groupExcerpt', { excerpt })
        : i18n.t('tasks:managerDetail.triggerText.groupFlush')
    case 'schedule':
      return i18n.t('tasks:managerDetail.triggerText.schedule', { summary: summary.replace(/^定时任务:/, '') }) // i18n-ignore backend prefix
    case 'worker_event':
      return episode.worker_ref?.title
        ? (episode.worker_ref.state_to
          ? i18n.t('tasks:managerDetail.triggerText.workerProgressState', { title: episode.worker_ref.title, state: workerStateLabel(episode.worker_ref.state_to) })
          : i18n.t('tasks:managerDetail.triggerText.workerProgress', { title: episode.worker_ref.title }))
        : summary
    case 'sub_agent_call':
      return i18n.t('tasks:managerDetail.triggerText.subAgentCall', { summary })
    case 'system':
      return summary
  }
}

function workerStateLabel(status: string): string {
  const known = ['queued', 'running', 'halted', 'closed', 'waiting_input', 'completed', 'failed', 'cancelled']
  return known.includes(status) ? i18n.t(`tasks:managerDetail.workerState.${status}`) : status
}

function episodeStatusLabel(status: ManagerEpisodeTrace['status']): string {
  return i18n.t(`tasks:managerDetail.episodeStatus.${status}`)
}

function episodeActivityStatusLabel(status: ManagerEpisodeTrace['status']): string {
  return status === 'completed'
    ? i18n.t('tasks:managerDetail.episodeStatus.handled')
    : i18n.t(`tasks:managerDetail.episodeStatus.${status}`)
}

function spanLabel(span: ManagerEpisodeSpan): string {
  const details = span.details
  const name = details && typeof details === 'object' && 'name' in details && typeof details.name === 'string'
    ? details.name : ''
  return `${i18n.t(`tasks:managerDetail.span.${span.type}`)}${name ? ` ${name}` : ''}`
}

function latestExecutionRecord(episode: ManagerEpisodeTrace): { at: string; label: string } {
  const latestReplyAt = episode.latest_reply_at ?? episode.replies?.[episode.replies.length - 1]?.sent_at
  const records = [
    { at: episode.started_at, label: i18n.t('tasks:managerDetail.latestRecord.turnStart') },
    ...episode.spans.map(span => ({
      at: span.ended_at ?? span.started_at,
      label: `${spanLabel(span)} · ${i18n.t(`tasks:managerDetail.spanStatus.${span.status}`)}`,
    })),
    ...(episode.actions ?? []).flatMap(action => action.occurred_at ? [{ at: action.occurred_at, label: action.label }] : []),
    ...(latestReplyAt ? [{ at: latestReplyAt, label: i18n.t('tasks:managerDetail.latestRecord.replySent') }] : []),
  ]
  return records.reduce((a, b) => Date.parse(b.at) >= Date.parse(a.at) ? b : a)
}

function EpisodeExecution({ episode, now }: { episode: ManagerEpisodeTrace; now: string }) {
  const { t } = useTranslation('tasks')
  if (episode.status !== 'running') return null
  const openSteps = episode.spans.filter(span => span.status === 'running' && span.type !== 'agent_loop')
  const latest = latestExecutionRecord(episode)
  return (
    <div className="manager-detail__execution" aria-label={t('managerDetail.execution.ariaLabel')}>
      {openSteps.length > 0 ? openSteps.map(span => (
        <div key={span.span_id}>
          <strong>{t('managerDetail.execution.openStep', { step: spanLabel(span) })}</strong>
          <span>{t('managerDetail.execution.stepElapsed', { elapsed: elapsedLabel(span.started_at, now) })}</span>
        </div>
      )) : <strong>{t('managerDetail.execution.stepUnknown')}</strong>}
      <div>{t('managerDetail.execution.lastRecord', { label: latest.label })}</div>
      <div className="manager-detail__execution-time">
        <time dateTime={latest.at}>{displayTime(latest.at)}</time>
        <span>{t('managerDetail.execution.sinceLast', { elapsed: elapsedLabel(latest.at, now) })}</span>
        <span>{t('managerDetail.execution.turnElapsed', { elapsed: elapsedLabel(episode.started_at, now) })}</span>
      </div>
    </div>
  )
}

function TechnicalDetails({ episode }: { episode: ManagerEpisodeTrace }) {
  const { t } = useTranslation('tasks')
  const [open, setOpen] = useState(false)
  return (
    <div className="manager-detail__technical-details">
      <button className="manager-detail__technical-toggle" type="button" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? t('managerDetail.technical.toggleCollapse') : t('managerDetail.technical.toggleExpand')}
      </button>
      {open && (
        <div className="manager-detail__technical-body">
          <div className="manager-detail__technical-meta">
            {t('managerDetail.technical.meta', {
              traceId: episode.trace_id,
              duration: episode.duration_ms === undefined ? '—' : t('common.durationMs', { ms: episode.duration_ms }),
              status: episodeStatusLabel(episode.status),
            })}
          </div>
          <div>{t('managerDetail.technical.initialTrigger', { trigger: triggerText(episode) })}</div>
          {episode.outcome && <div>{t('managerDetail.technical.outcome', { summary: episode.outcome.summary })}{episode.outcome.error ? ` · ${episode.outcome.error}` : ''}</div>}
          {episode.total_usage && (
            <div>
              {t('managerDetail.technical.usage', { input: episode.total_usage.input_tokens, output: episode.total_usage.output_tokens })}
              {episode.total_usage.cache_read_tokens ? t('managerDetail.technical.usageCache', { cache: episode.total_usage.cache_read_tokens }) : ''}
            </div>
          )}
          {episode.spans.map((span) => <SpanRow key={span.span_id} span={span} />)}
        </div>
      )}
    </div>
  )
}

function actionLabel(kind: ManagerAction['kind']): string | undefined {
  if (kind === 'spawn_worker' || kind === 'send_to_worker' || kind === 'cancel_worker') {
    return i18n.t(`tasks:managerDetail.action.${kind}`)
  }
  return undefined
}

function actionWorkerTitle(action: ManagerAction): string {
  return action.label.replace(/^[^：:]+[：:]\s*/, '').trim() || action.worker_id || action.label
}

function EpisodeIdChip({ traceId }: { traceId: string }) {
  return <code>ep · {traceId.slice(0, 8)}</code>
}

function WorkerRefLink({ episode }: { episode: ManagerEpisodeTrace }) {
  const { t } = useTranslation('tasks')
  if (!episode.worker_ref) return null
  const name = episode.worker_ref.title ?? episode.worker_ref.worker_id
  return (
    <Link className="manager-detail__worker-ref-link" to={`/traces/workers/${encodeURIComponent(episode.worker_ref.worker_id)}`}>
      {episode.worker_ref.state_to
        ? t('managerDetail.workerRefState', { name, state: workerStateLabel(episode.worker_ref.state_to) })
        : t('managerDetail.workerRef', { name })}
    </Link>
  )
}

function InboundDetails({ item }: { item: ManagerInboundMessageSnapshot }) {
  const { t } = useTranslation('tasks')
  const [open, setOpen] = useState(false)
  return (
    <div className="manager-detail__inbound-details">
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}>
        {open ? t('managerDetail.inbound.toggleCollapse') : t('managerDetail.inbound.toggleExpand')}
      </button>
      {open && (
        <div className="manager-detail__inbound-detail-body">
          <span>{t('managerDetail.inbound.messageId', { id: item.platform_message_id })}</span>
          {item.episode_id && <span>{t('managerDetail.inbound.episodeId', { id: item.episode_id })}</span>}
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
  const { t } = useTranslation('tasks')
  const processing = item.status === 'processing'
  const statusLabel = processing ? t('managerDetail.inbound.processing') : t('managerDetail.inbound.queued')
  const statusMeta = processing
    ? elapsedLabel(item.platform_timestamp, snapshotAt)
    : t('managerDetail.inbound.queuePosition', { position: queuePosition ?? 1, elapsed: elapsedLabel(item.platform_timestamp, snapshotAt) })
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
          <span>{item.sender_display_name || t('managerDetail.inbound.unknownSender')}</span>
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
  const { t } = useTranslation('tasks')
  return (
    <article className={`manager-detail__event manager-detail__event--human${unreplied ? ' is-unreplied' : ''}${processing ? ' is-processing' : ''}`}>
      <time className="manager-detail__event-time" dateTime={item.platform_timestamp}>{displayTime(item.platform_timestamp)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span>{requiresReply ? t('managerDetail.human.humanMessage') : t('managerDetail.human.groupObserve')}</span>
            {processing && (
              <span className="manager-detail__event-status">
                <span className="manager-detail__status-dot" aria-hidden="true" />
                {t('managerDetail.human.processing')}
              </span>
            )}
            {unreplied && <span className="manager-detail__unreplied-badge">{t('managerDetail.human.unreplied')}</span>}
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        <div className="manager-detail__event-title">{item.preview}</div>
        <div className="manager-detail__message-meta">
          <span>{item.sender_display_name || t('managerDetail.inbound.unknownSender')}</span>
          <EpisodeIdChip traceId={episode.trace_id} />
          {partialNote && <span>{t('managerDetail.human.partialNote')}</span>}
        </div>
      </div>
    </article>
  )
}

function LegacyHumanEntry({ episode }: { episode: ManagerEpisodeTrace }) {
  const { t } = useTranslation('tasks')
  return (
    <article className="manager-detail__event manager-detail__event--human">
      <time className="manager-detail__event-time" dateTime={episode.started_at}>{displayTime(episode.started_at)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span>{triggerLabel(episode.trigger.type)}</span>
            <span className="manager-detail__episode-status">{episodeActivityStatusLabel(episode.status)}</span>
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        <div className="manager-detail__event-title">{triggerText(episode)}</div>
        <div className="manager-detail__message-meta">
          <span>{t('managerDetail.human.legacyNoDetail')}</span>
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
  const { t } = useTranslation('tasks')
  return (
    <article className="manager-detail__event manager-detail__event--reply">
      <time className="manager-detail__event-time" dateTime={sentAt}>{displayTime(sentAt)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span>{t('managerDetail.reply.label')}</span>
            {episode.trigger.type === 'worker_event' && <WorkerRefLink episode={episode} />}
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        <div className="manager-detail__reply">
          {reply.verified
            ? <><strong>{t('managerDetail.reply.verified')}</strong>{t('common.colon')}{reply.excerpt}</>
            : <><strong>{t('managerDetail.reply.legacyUnverified')}</strong>{t('common.colon')}{reply.excerpt}</>}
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
  const { t } = useTranslation('tasks')
  return (
    <article className="manager-detail__event manager-detail__event--action">
      <time className="manager-detail__event-time" dateTime={occurredAt}>{displayTime(occurredAt)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span>{t('managerDetail.actionEntry.label')}</span>
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        <div className="manager-detail__action">
          {action.worker_id ? (
            <>
              <span className="manager-detail__action-kind">{actionLabel(action.kind) ?? action.label}</span>
              <Link to={`/traces/workers/${encodeURIComponent(action.worker_id)}`}>{actionWorkerTitle(action)}</Link>
              <Link className="manager-detail__action-worker-id" to={`/traces/workers/${encodeURIComponent(action.worker_id)}`}>{action.worker_id}</Link>
              {runningWorkerIds.has(action.worker_id) && <span className="manager-detail__action-current">{t('managerDetail.actionEntry.currentRunning')}</span>}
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
  const { t } = useTranslation('tasks')
  const hasVerifiedReply = extractVerifiedReplies(episode).length > 0
  return (
    <article className="manager-detail__event is-processing">
      <time className="manager-detail__event-time" dateTime={timestamp}>{displayTime(timestamp)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span className="manager-detail__event-status">
              <span className="manager-detail__status-dot" aria-hidden="true" />
              {hasVerifiedReply ? t('managerDetail.executionEntry.repliedOpen') : t('managerDetail.executionEntry.open')}
            </span>
            <span>{triggerLabel(episode.trigger.type)}</span>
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
  const { t } = useTranslation('tasks')
  return (
    <article className="manager-detail__event is-failed">
      <time className="manager-detail__event-time" dateTime={timestamp}>{displayTime(timestamp)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span className="manager-detail__episode-status">{t('managerDetail.failure.label')}</span>
            <span>{triggerLabel(episode.trigger.type)}</span>
            {episode.trigger.type === 'worker_event' && <WorkerRefLink episode={episode} />}
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        {!hasHumanEntries && <div className="manager-detail__event-title">{triggerText(episode)}</div>}
        <div className="manager-detail__failure">{t('managerDetail.failure.reason', { reason: episode.outcome?.error ?? episode.outcome?.summary ?? t('managerDetail.failure.unknown') })}</div>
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
        : i18n.t('tasks:managerDetail.delegationReview.defaultError')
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
  const { t } = useTranslation('tasks')
  return (
    <article className="manager-detail__event is-warning">
      <time className="manager-detail__event-time" dateTime={review.timestamp}>{displayTime(review.timestamp)}</time>
      <div className="manager-detail__event-body">
        <div className="manager-detail__event-header">
          <div className="manager-detail__event-labels">
            <span className="manager-detail__episode-status">{t('managerDetail.delegationReview.badge')}</span>
            <span>{triggerLabel(episode.trigger.type)}</span>
          </div>
          <TechnicalDetails episode={episode} />
        </div>
        <div className="manager-detail__event-title">
          {review.callCount > 0
            ? t('managerDetail.delegationReview.titleCount', { count: review.callCount })
            : t('managerDetail.delegationReview.title')}
        </div>
        <div className="manager-detail__warning">
          {t('managerDetail.delegationReview.error', { error: review.error })}
          {review.reviewId && <div className="manager-detail__warning-detail">{t('managerDetail.delegationReview.reviewId', { id: review.reviewId })}</div>}
        </div>
        <div className="manager-detail__message-meta">
          <EpisodeIdChip traceId={episode.trace_id} />
        </div>
      </div>
    </article>
  )
}

function SilentWakeSummary({ episode, nested }: { episode: ManagerEpisodeTrace; nested: boolean }) {
  const { t } = useTranslation('tasks')
  const body = (
    <>
      <div className="manager-detail__event-header">
        <div className="manager-detail__event-labels">
          <span>{triggerLabel(episode.trigger.type)}</span>
          <span className="manager-detail__silent-tag">{t('managerDetail.silent.tag')}</span>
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
  if (counts.schedule > 0) parts.push(i18n.t('tasks:managerDetail.silent.breakdownSchedule', { count: counts.schedule }))
  if (counts.worker_event > 0) parts.push(i18n.t('tasks:managerDetail.silent.breakdownWorker', { count: counts.worker_event }))
  if (counts.system > 0) parts.push(i18n.t('tasks:managerDetail.silent.breakdownSystem', { count: counts.system }))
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
  const { t } = useTranslation('tasks')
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
            <span>{t('managerDetail.silent.groupSummary', { count: episodes.length })}{breakdown ? ` · ${breakdown}` : ''}</span>
            {episodes.length > 1 && <span className="manager-detail__silent-span">{timeSpan}</span>}
          </div>
          <button
            className="manager-detail__silent-group-toggle"
            type="button"
            onClick={() => onToggle(groupId)}
            aria-expanded={expanded}
          >
            {expanded ? t('managerDetail.silent.collapse') : t('managerDetail.silent.expand', { count: episodes.length })}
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
            <span>{triggerLabel(episode.trigger.type)}</span>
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
  const { t } = useTranslation('tasks')
  return (
    <div className="manager-detail__technical-list" role="tabpanel" aria-label={t('managerDetail.technical.listAria')}>
      {episodes.map((episode) => (
        <article className="manager-detail__technical-event" key={episode.trace_id}>
          <time>{displayTime(episode.started_at)}</time>
          <div>
            <div className="manager-detail__technical-event-header">
              <span>{triggerLabel(episode.trigger.type)}</span>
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
  const { t } = useTranslation('tasks')
  return (
    <div className="manager-detail__pagination">
      <button disabled={page <= 1} onClick={() => onPageChange(page - 1)}>{t('common.prevPage')}</button>
      <span>{t('common.pageOf', { page, total: totalPages })}</span>
      <button disabled={page >= totalPages} onClick={() => onPageChange(page + 1)}>{t('common.nextPage')}</button>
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
  const { t } = useTranslation('tasks')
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
          <Link to="/traces" className="manager-detail__back">{t('managerDetail.backToList')}</Link>
          <h1>{managerTitle(managerKey, manager)}</h1>
          <div className="manager-detail__session-id">{t('managerDetail.sessionId', { key: managerKey })}</div>
        </div>
        {manager?.last_activity_at && <div className="manager-detail__last-activity">{t('managerDetail.lastActivity', { time: displayTime(manager.last_activity_at) })}</div>}
      </header>
      {loading ? <Loading /> : (
        <>
          <div className="manager-detail__tabs" role="tablist" aria-label={t('managerDetail.viewsAria')}>
            <button className={view === 'conversation' ? 'is-active' : ''} type="button" role="tab" aria-selected={view === 'conversation'} onClick={() => setView('conversation')}>{t('managerDetail.tabConversation')}</button>
            <button className={view === 'technical' ? 'is-active' : ''} type="button" role="tab" aria-selected={view === 'technical'} onClick={() => setView('technical')}>{t('managerDetail.tabTechnical')}</button>
          </div>
          {view === 'conversation' ? (
            <div className="manager-detail__content-grid" role="tabpanel" aria-label={t('managerDetail.tabConversation')}>
              <section>
                <div className="manager-detail__stream-heading">
                  <div className="manager-detail__stream-title-group">
                    <strong>{t('managerDetail.streamTitle')}</strong>
                    {silentWakeCount > 0 && (
                      <button
                        className="manager-detail__silent-toggle"
                        type="button"
                        aria-pressed={showSilentWakes}
                        onClick={() => setShowSilentWakes((value) => !value)}
                      >
                        {t('managerDetail.silent.toggleShow', { count: silentWakeCount })}
                      </button>
                    )}
                  </div>
                  <span className={`manager-detail__live-state${error || inboundStatus.status === 'unknown' ? ' is-unknown' : ''}`}>
                    {error ? t('managerDetail.liveRefreshFailed') : inboundStatus.status === 'unknown' ? t('managerDetail.liveInboundUnknown') : t('managerDetail.liveLatestFirst')}
                    {episodesRefreshedAt && <time dateTime={episodesRefreshedAt}>{t('managerDetail.episodesRefreshedAt', { time: formatTime(episodesRefreshedAt, { hour12: false }) })}</time>}
                  </span>
                </div>
                {error && <div className="manager-detail__history-error">{t('managerDetail.historyError', { error })}</div>}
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
                      {inboundStatus.status === 'unknown' ? t('managerDetail.emptyUnknown') : t('managerDetail.empty')}
                    </div>
                  )}
                </div>
                <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />
              </section>
              <aside className="manager-detail__summary" aria-label={t('managerDetail.summary.ariaLabel')}>
                <section>
                  <h2>{t('managerDetail.summary.headingSession')}</h2>
                  <div className="manager-detail__summary-name">{managerTitle(managerKey, manager)}</div>
                  <div>{t('managerDetail.summary.recordSuffix', { channel: channelLabel(managerKey) })}</div>
                </section>
                <section>
                  <h2>{t('managerDetail.summary.headingState')}</h2>
                  <dl>
                    {processingCount !== undefined && <div><dt>{t('managerDetail.summary.inTurnMessages')}</dt><dd>{t('managerDetail.summary.countMessages', { count: processingCount })}</dd></div>}
                    {queuedCount !== undefined && <div><dt>{t('managerDetail.summary.queued')}</dt><dd>{t('managerDetail.summary.countMessages', { count: queuedCount })}</dd></div>}
                    {inboundStatus.status === 'unknown' && <div><dt>{t('managerDetail.summary.messageStatus')}</dt><dd className="is-unknown">{t('managerDetail.summary.unknown')}</dd></div>}
                    {manager && <div><dt>{t('managerDetail.summary.running')}</dt><dd>{t('managerDetail.summary.countWorkers', { count: manager.running_worker_count ?? 0 })}</dd></div>}
                    {manager && <div><dt>{t('managerDetail.summary.pending')}</dt><dd>{t('managerDetail.summary.countWorkers', { count: manager.queued_worker_count ?? 0 })}</dd></div>}
                    {manager && <div><dt>{t('managerDetail.summary.continuationCandidates')}</dt><dd>{manager.continuation_candidate_count ? t('managerDetail.summary.countWorkers', { count: manager.continuation_candidate_count }) : '—'}</dd></div>}
                    {manager?.worker_attention_count ? <div><dt>{t('managerDetail.summary.attention')}</dt><dd>{t('managerDetail.summary.countWorkers', { count: manager.worker_attention_count })}</dd></div> : null}
                    <div><dt>{t('managerDetail.summary.pageRecords')}</dt><dd>{t('managerDetail.summary.countMessages', { count: episodes.length })}</dd></div>
                    <div><dt>{t('managerDetail.summary.currentPage')}</dt><dd>{page} / {totalPages}</dd></div>
                  </dl>
                </section>
                <section>
                  <h2>{t('managerDetail.summary.headingRunning')}</h2>
                  {runningWorkers.status === 'loading' && <div className="manager-detail__running-state">{t('common.loading')}</div>}
                  {runningWorkers.status === 'unknown' && <div className="manager-detail__running-state is-unknown">{t('managerDetail.summary.runningUnknown')}</div>}
                  {runningWorkers.status === 'ready' && (runningWorkers.items.length > 0 ? (
                    <div className="manager-detail__running-list">
                      {runningWorkers.items.map((worker) => (
                        <div key={worker.worker_id} className="manager-detail__running-worker">
                          <span>{t('managerDetail.summary.runningBadge')}</span>
                          <Link to={`/traces/workers/${encodeURIComponent(worker.worker_id)}`}>{worker.task.title}</Link>
                          <code>{worker.worker_id}</code>
                        </div>
                      ))}
                    </div>
                  ) : <div className="manager-detail__running-state">{t('common.none')}</div>)}
                  <div className="manager-detail__running-note">{t('managerDetail.summary.runningNote')}</div>
                </section>
              </aside>
            </div>
          ) : (
            <>
              {error && <div className="manager-detail__history-error">{t('managerDetail.technical.unavailable', { error })}</div>}
              {episodes.length > 0
                ? <TechnicalEventList episodes={episodes} />
                : !error && <div className="manager-detail__empty">{t('managerDetail.technical.empty')}</div>}
              <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />
            </>
          )}
        </>
      )}
    </div>
  )
}

export const ManagerDetail: React.FC = () => <MainLayout><ManagerDetailContent /></MainLayout>
