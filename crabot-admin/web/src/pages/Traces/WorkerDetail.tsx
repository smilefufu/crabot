import type { ExecutionObservation } from 'crabot-shared/dist/execution-observation.js'
/**
 * Worker 详情：以主线化身为默认视角，把已归一化的 trace 投影为人能理解的活动流。
 * 默认隐藏的协议事件仍可在「技术事件」模式查看，cursor 与读接口语义不变。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useParams } from 'react-router-dom'
import { Loading } from '../../components/Common/Loading'
import { MainLayout } from '../../components/Layout/MainLayout'
import i18n from '../../i18n'
import { formatDateTime, formatTime } from '../../utils/format'
import {
  agentObservabilityService,
  type LedgerWorker,
  type WorkerIncarnation,
  type WorkerTerminalView,
  type WorkerTraceEvent,
  type WorkerSubagentSummary,
  type WorkerRuntimeSnapshot,
} from '../../services/agent-observability'
import { describeWorkerTask, TONE_COLOR } from './worker-state'
import { WorkerRuntime, runtimeEvent, runtimeEventText } from './WorkerRuntime'
import { ExecutionFacts } from './ExecutionFacts'
import { RequestAuthority } from './RequestAuthority'
import type { WorkerRequestAuthorityView } from '../../services/agent-observability'

function implLabel(impl: WorkerIncarnation['impl']): string {
  switch (impl) {
    case 'builtin': return i18n.t('tasks:workerDetail.impl.builtin')
    case 'claude-code': return 'Claude Code'
    case 'codex': return 'Codex'
    case 'legacy': return i18n.t('tasks:workerDetail.impl.legacy')
  }
}

function incarnationStateLabel(state: string): string {
  switch (state) {
    case 'running':
    case 'idle':
    case 'exited':
      return i18n.t(`tasks:workerDetail.incarnationState.${state}`)
    default:
      return state
  }
}

function sourceLabel(source: string): string {
  switch (source) {
    case 'harness':
    case 'native':
    case 'legacy':
      return i18n.t(`tasks:workerDetail.source.${source}`)
    default:
      return source
  }
}

function originLabel(triggerType: LedgerWorker['origin']['trigger_type']): string {
  return i18n.t(`tasks:workerDetail.origin.${triggerType}`)
}

function kindLabel(kind: WorkerTraceEvent['kind']): string {
  return i18n.t(`tasks:workerDetail.kind.${kind}`)
}

function subagentStatusLabel(status: WorkerSubagentSummary['status']): string {
  return i18n.t(`tasks:workerDetail.subagentStatus.${status}`)
}
const ACTIVITY_TONE_COLOR: Record<ActivityTone, string> = {
  manager: 'var(--info)', worker: 'var(--success)', tool: 'var(--warning)', status: 'var(--text-muted)', failure: 'var(--error)',
}
const ACTIVITY_PAGE_SIZE = 20

type DetailRecord = Record<string, unknown>
type ActivityTone = 'manager' | 'worker' | 'tool' | 'status' | 'failure'

interface ActivityEntry {
  event: WorkerTraceEvent
  label: string
  tone: ActivityTone
  body: string
  title?: string
  result?: string
  subagentId?: string
}

function asRecord(value: unknown): DetailRecord | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as DetailRecord : undefined
}

function textBlocks(content: unknown): string | undefined {
  if (typeof content === 'string' && content.trim()) return content
  if (!Array.isArray(content)) return undefined
  const text = content
    .flatMap((item) => {
      const block = asRecord(item)
      return typeof block?.text === 'string' ? [block.text] : []
    })
    .filter(Boolean)
    .join('\n')
  return text || undefined
}

function messageText(event: WorkerTraceEvent): string {
  const detail = asRecord(event.detail)
  return textBlocks(detail?.content) ?? textBlocks(asRecord(detail?.message)?.content) ?? event.summary
}

function toolName(event: WorkerTraceEvent): string | undefined {
  const name = asRecord(event.detail)?.name
  return typeof name === 'string' && name.trim() ? name : undefined
}

function toolArguments(event: WorkerTraceEvent): string {
  const detail = asRecord(event.detail)
  if (typeof detail?.arguments === 'string' && detail.arguments.trim()) return detail.arguments
  if (typeof detail?.input === 'string' && detail.input.trim()) return detail.input
  const input = asRecord(detail?.input)
  return input ? JSON.stringify(input) : event.summary
}

function toolResult(event: WorkerTraceEvent): string {
  const detail = asRecord(event.detail)
  const output = detail?.output
  if (typeof output === 'string' && output.trim()) return output
  if (typeof detail?.content === 'string' && detail.content.trim()) return detail.content
  if (typeof event.detail === 'string' && event.detail.trim()) return event.detail
  return event.summary
}

function callId(event: WorkerTraceEvent): string | undefined {
  const detail = asRecord(event.detail)
  const value = detail?.call_id
    ?? detail?.tool_use_id
    ?? detail?.tool_call_id
    ?? ((detail?.type === 'tool_use' || detail?.type === 'function_call') ? detail.id : undefined)
  if (typeof value !== 'string' || !value) return undefined
  // Responses API 的内部 tool id 可能编码为 call_id|item_id；结果只带 call_id。
  return value.split('|', 1)[0]
}

function hasExplicitCallId(event: WorkerTraceEvent): boolean {
  const value = asRecord(event.detail)?.call_id
  return typeof value === 'string' && value.length > 0
}

function subagentId(event: WorkerTraceEvent): string | undefined {
  if (typeof event.subagent_id === 'string' && event.subagent_id) return event.subagent_id
  const value = asRecord(event.detail)?.subagent_id
  return typeof value === 'string' && value ? value : undefined
}

function isUncorrelatedNativeToolCall(event: WorkerTraceEvent): boolean {
  return event.source === 'native' && asRecord(event.detail)?.type === 'tool_use'
}

function failureReason(detail: DetailRecord | undefined, fallback: string): string {
  if (typeof detail?.message === 'string' && detail.message) return detail.message
  if (typeof detail?.error === 'string' && detail.error) return detail.error
  if (typeof detail?.reason === 'string' && detail.reason) return detail.reason
  return fallback
}

function lifecycleActivity(event: WorkerTraceEvent): ActivityEntry | undefined {
  if (event.source !== 'harness') return undefined
  const detail = asRecord(event.detail)
  if (event.summary.startsWith('legacy_imported')) {
    return { event, label: i18n.t('tasks:workerDetail.lifecycle.history'), tone: 'status', body: i18n.t('tasks:workerDetail.lifecycle.legacyImported') }
  }
  if (event.summary.startsWith('spawned')) {
    const impl = typeof detail?.impl === 'string'
      ? (['builtin', 'claude-code', 'codex', 'legacy'].includes(detail.impl) ? implLabel(detail.impl as WorkerIncarnation['impl']) : detail.impl)
      : undefined
    return {
      event,
      label: i18n.t('tasks:workerDetail.lifecycle.taskState'),
      tone: 'status',
      body: impl ? i18n.t('tasks:workerDetail.lifecycle.spawnedWithImpl', { impl }) : i18n.t('tasks:workerDetail.lifecycle.spawned'),
    }
  }
  if (event.summary.startsWith('state_changed')) {
    const state = typeof detail?.to === 'string' ? incarnationStateLabel(detail.to) : undefined
    const reason = typeof detail?.reason === 'string' ? detail.reason : undefined
    if (detail?.to === 'exited' && reason && reason !== 'completed') {
      return { event, label: i18n.t('tasks:workerDetail.lifecycle.abnormalExit'), tone: 'failure', body: i18n.t('tasks:workerDetail.lifecycle.exitedReason', { reason }) }
    }
    return {
      event,
      label: i18n.t('tasks:workerDetail.lifecycle.taskState'),
      tone: 'status',
      body: state ? i18n.t('tasks:workerDetail.lifecycle.stateChanged', { state }) : event.summary,
    }
  }
  if (event.summary.startsWith('exited')) {
    const reason = failureReason(detail, event.summary)
    return { event, label: i18n.t('tasks:workerDetail.lifecycle.abnormalExit'), tone: 'failure', body: i18n.t('tasks:workerDetail.lifecycle.exitedReason', { reason }) }
  }
  if (event.summary.startsWith('killed')) {
    const reason = typeof detail?.reason === 'string' ? detail.reason : undefined
    return {
      event,
      label: i18n.t('tasks:workerDetail.lifecycle.taskState'),
      tone: 'status',
      body: reason ? i18n.t('tasks:workerDetail.lifecycle.killedWithReason', { reason }) : i18n.t('tasks:workerDetail.lifecycle.killed'),
    }
  }
  if (event.summary.startsWith('superseded')) {
    return { event, label: i18n.t('tasks:workerDetail.lifecycle.taskState'), tone: 'status', body: i18n.t('tasks:workerDetail.lifecycle.superseded') }
  }
  if (event.summary.startsWith('resumed')) {
    return {
      event,
      label: i18n.t('tasks:workerDetail.lifecycle.taskState'),
      tone: 'status',
      body: typeof detail?.from_seq === 'number'
        ? i18n.t('tasks:workerDetail.lifecycle.resumedFrom', { seq: detail.from_seq })
        : i18n.t('tasks:workerDetail.lifecycle.resumed'),
    }
  }
  if (event.summary.startsWith('input_delivery_failed')) {
    return { event, label: i18n.t('tasks:workerDetail.lifecycle.deliveryFailed'), tone: 'failure', body: failureReason(detail, event.summary) }
  }
  if (event.summary.startsWith('query_completed')) {
    return { event, label: i18n.t('tasks:workerDetail.lifecycle.queryCompleted'), tone: 'status', body: i18n.t('tasks:workerDetail.lifecycle.queryCompletedBody') }
  }
  if (event.summary.startsWith('query_failed')) {
    return { event, label: i18n.t('tasks:workerDetail.lifecycle.queryFailed'), tone: 'failure', body: failureReason(detail, event.summary) }
  }
  return undefined
}

function activityFor(event: WorkerTraceEvent, actorLabel: string, isSubagentTrace: boolean): ActivityEntry | undefined {
  const progress = runtimeEvent(event)
  if (progress) {
    // 快照可能携带旧错误；只有错误事件或本次压缩失败进入历史活动。
    const failed = event.kind === 'error' || (progress.event === 'compaction_finished' && !!progress.runtime.error)
    return failed ? { event, label: i18n.t('tasks:workerDetail.activity.runtimeError'), tone: 'failure', body: runtimeEventText(event)! } : undefined
  }
  if (event.source === 'legacy') {
    return { event, label: i18n.t('tasks:workerDetail.activity.history'), tone: 'status', body: event.summary }
  }
  if (event.kind === 'message' && event.role === 'user') {
    return {
      event,
      label: !isSubagentTrace && event.source === 'native'
        ? i18n.t('tasks:workerDetail.activity.input')
        : i18n.t('tasks:workerDetail.activity.actorInstruction', { actor: actorLabel }),
      tone: 'manager',
      body: messageText(event),
    }
  }
  if (event.kind === 'message' && event.role === 'assistant') {
    return { event, label: i18n.t('tasks:workerDetail.activity.actorText', { actor: actorLabel }), tone: 'worker', body: messageText(event) }
  }
  if (event.kind === 'tool_call') {
    return { event, label: i18n.t('tasks:workerDetail.activity.toolCall'), tone: 'tool', title: toolName(event), body: toolArguments(event) }
  }
  if (event.kind === 'tool_result') {
    return { event, label: i18n.t('tasks:workerDetail.activity.toolResult'), tone: 'tool', body: toolResult(event) }
  }
  if (event.kind === 'error') {
    return { event, label: i18n.t('tasks:workerDetail.activity.executorError'), tone: 'failure', body: failureReason(asRecord(event.detail), event.summary) }
  }
  if (event.kind === 'lifecycle') return lifecycleActivity(event)
  return undefined
}

function projectTimeline(events: WorkerTraceEvent[], actorLabel: string, isSubagentTrace: boolean): { human: ActivityEntry[]; technical: WorkerTraceEvent[] } {
  const human: ActivityEntry[] = []
  const technical: WorkerTraceEvent[] = []
  const calls = new Map<string, ActivityEntry>()
  const uncorrelatedNativeCalls: ActivityEntry[] = []

  for (const event of events) {
    const activity = activityFor(event, actorLabel, isSubagentTrace)
    if (!activity) {
      technical.push(event)
      continue
    }
    if (event.kind === 'tool_result') {
      const id = callId(event)
      const pairedCall = id ? calls.get(id) : undefined
      // Claude Code 的 toolUseResult 不携带 tool_use id。其原生记录严格保持调用/结果顺序，
      // 因此仅在没有关联 ID 时按未结算的 tool_use FIFO 配对；带 ID 但找不到调用的结果仍单列。
      const fallbackCall = id === undefined ? uncorrelatedNativeCalls.shift() : undefined
      const targetCall = pairedCall ?? fallbackCall
      if (targetCall) {
        targetCall.result = activity.body
        targetCall.subagentId ??= subagentId(event)
        if (pairedCall) {
          const fallbackIndex = uncorrelatedNativeCalls.indexOf(pairedCall)
          if (fallbackIndex >= 0) uncorrelatedNativeCalls.splice(fallbackIndex, 1)
        }
        continue
      }
    }
    activity.subagentId = subagentId(event)
    human.push(activity)
    if (event.kind === 'tool_call') {
      const id = callId(event)
      if (id) calls.set(id, activity)
      if (isUncorrelatedNativeToolCall(event)) uncorrelatedNativeCalls.push(activity)
    }
  }
  return { human, technical }
}

function mainlineIncarnation(incarnations: WorkerIncarnation[]): WorkerIncarnation | undefined {
  for (let index = incarnations.length - 1; index >= 0; index -= 1) {
    if (incarnations[index].forked_from === undefined) return incarnations[index]
  }
  return incarnations[incarnations.length - 1]
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim() || i18n.t('tasks:workerDetail.activity.noSummary')
}

function formatDetail(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

function activityPreview(entry: ActivityEntry): string {
  if (entry.event.kind === 'tool_call') {
    const name = entry.title
      ? i18n.t('tasks:workerDetail.activity.callTool', { name: entry.title })
      : i18n.t('tasks:workerDetail.activity.toolCall')
    if (entry.result) return `${name} · ${i18n.t('tasks:workerDetail.activity.returnedResult')}`
    return hasExplicitCallId(entry.event) ? `${name} · ${i18n.t('tasks:workerDetail.activity.executing')}` : name
  }
  if (entry.event.kind === 'tool_result') return i18n.t('tasks:workerDetail.activity.toolResult')
  return oneLine(entry.body)
}

function DetailText({ children }: { children: string }) {
  return (
    <pre style={{ margin: 0, padding: '9px 10px', background: 'var(--bg-muted)', borderTop: '1px solid var(--border)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontFamily: 'var(--font-mono)', fontSize: 12 }}>
      {formatDetail(children)}
    </pre>
  )
}

function TimelineEvent({ entry, expanded, onToggle, workerId }: { entry: ActivityEntry; expanded: boolean; onToggle: () => void; workerId: string }) {
  const { t } = useTranslation('tasks')
  const preview = activityPreview(entry)
  const action = expanded ? t('workerDetail.activity.collapseDetail') : t('workerDetail.activity.expandDetail')
  return (
    <article style={{ borderBottom: '1px solid var(--border)' }}>
      <button type="button" aria-expanded={expanded} aria-label={t('workerDetail.activity.eventAria', { label: entry.label, preview, action })} onClick={onToggle} style={{ display: 'grid', gridTemplateColumns: 'minmax(44px, 62px) minmax(76px, 112px) minmax(0, 1fr) auto', gap: 10, alignItems: 'center', width: '100%', padding: '9px 0', border: 0, borderRadius: 0, background: 'transparent', color: 'inherit', font: 'inherit', fontSize: 13, textAlign: 'left', cursor: 'pointer' }}>
        <time style={{ color: 'var(--text-muted)', fontFamily: 'var(--font-mono)', fontSize: 12 }}>
          {entry.event.ts ? formatTime(entry.event.ts, { hour12: false }) : ''}
        </time>
        <span style={{ color: ACTIVITY_TONE_COLOR[entry.tone], fontSize: 12, fontWeight: 700 }}>{entry.label}</span>
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{preview}</span>
        <span aria-hidden="true" style={{ color: 'var(--text-muted)', fontSize: 12 }}>{expanded ? t('workerDetail.activity.collapse') : t('workerDetail.activity.expand')}</span>
      </button>
      {expanded && (
        <div style={{ padding: '0 0 12px 72px', minWidth: 0 }}>
          {entry.event.kind === 'tool_call' ? (
            <>
              <div style={{ color: 'var(--text-muted)', fontSize: 12, fontWeight: 600, marginBottom: 4 }}>{t('workerDetail.activity.inputLabel')}{entry.title ? ` · ${entry.title}` : ''}</div>
              <DetailText>{entry.body}</DetailText>
              {entry.result && (
                <>
                  <div style={{ color: 'var(--text-muted)', fontSize: 12, fontWeight: 600, margin: '10px 0 4px' }}>{t('workerDetail.activity.outputLabel')}</div>
                  <DetailText>{entry.result}</DetailText>
                </>
              )}
            </>
          ) : entry.event.kind === 'tool_result' ? (
            <>
              <div style={{ color: 'var(--text-muted)', fontSize: 12, fontWeight: 600, marginBottom: 4 }}>{t('workerDetail.activity.outputLabel')}</div>
              <DetailText>{entry.body}</DetailText>
            </>
          ) : (
            <><DetailText>{entry.body}</DetailText>{runtimeEvent(entry.event) && <DetailText>{entry.result ?? JSON.stringify(entry.event.detail)}</DetailText>}</>
          )}
          {entry.subagentId && (
            <Link to={`/traces/workers/${encodeURIComponent(workerId)}/subagents/${encodeURIComponent(entry.subagentId)}`} style={{ display: 'inline-block', marginTop: 10, color: 'var(--primary)', fontSize: 12 }}>
              {t('workerDetail.activity.viewSubagent')}
            </Link>
          )}
        </div>
      )}
    </article>
  )
}

function TechnicalEvent({ event, expanded, onToggle, workerId }: { event: WorkerTraceEvent; expanded: boolean; onToggle: () => void; workerId: string }) {
  const { t } = useTranslation('tasks')
  const source = event.source ? sourceLabel(event.source) : '—'
  const label = `${source} · ${kindLabel(event.kind)}`
  const action = expanded ? t('workerDetail.activity.collapseDetail') : t('workerDetail.activity.expandDetail')
  const childId = subagentId(event)
  return (
    <article style={{ borderBottom: '1px solid var(--border)', color: 'var(--text-muted)' }}>
      <button type="button" aria-expanded={expanded} aria-label={t('workerDetail.activity.eventAria', { label, preview: oneLine(event.summary), action })} onClick={onToggle} style={{ display: 'grid', gridTemplateColumns: 'minmax(44px, 62px) minmax(76px, 112px) minmax(0, 1fr) auto', gap: 10, alignItems: 'center', width: '100%', padding: '9px 0', border: 0, borderRadius: 0, background: 'transparent', color: 'inherit', fontFamily: 'var(--font-mono)', fontSize: 12, textAlign: 'left', cursor: 'pointer' }}>
        <time>{event.ts ? formatTime(event.ts, { hour12: false }) : ''}</time>
        <span>{label}</span>
        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{oneLine(event.summary)}</span>
        <span aria-hidden="true">{expanded ? t('workerDetail.activity.collapse') : t('workerDetail.activity.expand')}</span>
      </button>
      {expanded && (
        <div style={{ padding: '0 0 12px 72px' }}>
          {event.detail !== undefined && <DetailText>{JSON.stringify(event.detail)}</DetailText>}
          {childId && (
            <Link to={`/traces/workers/${encodeURIComponent(workerId)}/subagents/${encodeURIComponent(childId)}`} style={{ display: 'inline-block', marginTop: 10, color: 'var(--primary)', fontSize: 12 }}>
              {t('workerDetail.activity.viewSubagent')}
            </Link>
          )}
        </div>
      )}
    </article>
  )
}

export function Timeline({
  workerId,
  seq,
  heading,
  actorLabel = 'Worker',
  isSubagentTrace = false,
  loadTrace,
}: {
  workerId: string
  seq?: number
  heading?: string
  actorLabel?: string
  isSubagentTrace?: boolean
  loadTrace?: (cursor?: string) => Promise<{ events: WorkerTraceEvent[]; next_cursor?: string; unavailable_reason?: string }>
}) {
  const { t, i18n: i18nInstance } = useTranslation('tasks')
  const resolvedHeading = heading ?? t('workerDetail.timeline.defaultHeading')
  const [events, setEvents] = useState<WorkerTraceEvent[]>([])
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined)
  const [unavailableReason, setUnavailableReason] = useState<string | undefined>(undefined)
  const [cursorInvalid, setCursorInvalid] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [mode, setMode] = useState<'human' | 'technical'>('human')
  const [page, setPage] = useState(1)
  const [expandedEntry, setExpandedEntry] = useState<string | undefined>(undefined)
  const [refreshing, setRefreshing] = useState(false)
  const [runtime, setRuntime] = useState<WorkerRuntimeSnapshot>()
  const generation = useRef(0)
  const inFlight = useRef<number | undefined>(undefined)
  const cursorRef = useRef<string | undefined>(undefined)
  const invalidRef = useRef(false)
  const projected = useMemo(() => projectTimeline(events, actorLabel, isSubagentTrace), [events, actorLabel, isSubagentTrace, i18nInstance.language])

  const load = useCallback(async (cursor?: string) => {
    const current = generation.current
    if (inFlight.current === current) return
    inFlight.current = current
    try {
      const result = loadTrace
        ? await loadTrace(cursor)
        : await agentObservabilityService.getWorkerTrace(workerId, {
          ...(seq !== undefined ? { seq } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        })
      if (generation.current !== current) return
      setError(null)
      setRuntime('runtime' in result ? result.runtime as WorkerRuntimeSnapshot | undefined : undefined)
      setUnavailableReason(result.unavailable_reason)
      if (cursor === undefined) setEvents(result.events)
      else setEvents((previous) => [...previous, ...result.events])
      setNextCursor(result.next_cursor)
      cursorRef.current = result.next_cursor
    } catch (err) {
      if (generation.current !== current) return
      const message = err instanceof Error ? err.message : String(err)
      if (message.includes('INVALID_PARAMS') || message.includes('cursor')) {
        // cursor 失效（Agent restart/GC/化身变化）：显式提示，不静默拼接重复数据。
        setCursorInvalid(true)
        invalidRef.current = true
      } else {
        setError(message)
      }
    } finally {
      if (inFlight.current === current) inFlight.current = undefined
    }
  }, [workerId, seq, loadTrace])

  useEffect(() => {
    generation.current++
    cursorRef.current = undefined
    invalidRef.current = false
    setRuntime(undefined)
    setEvents([])
    setNextCursor(undefined)
    setUnavailableReason(undefined)
    setCursorInvalid(false)
    setError(null)
    setMode('human')
    setPage(1)
    setExpandedEntry(undefined)
    void load(undefined)
    const refresh = () => {
      if (!isSubagentTrace && document.visibilityState !== 'hidden' && !invalidRef.current) void load(cursorRef.current)
    }
    const timer = !isSubagentTrace ? setInterval(refresh, 5000) : undefined
    document.addEventListener('visibilitychange', refresh)
    return () => {
      generation.current++
      if (timer) clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [load, isSubagentTrace])

  const visibleEvents = mode === 'human' ? projected.human : projected.technical
  const pageCount = Math.max(1, Math.ceil(visibleEvents.length / ACTIVITY_PAGE_SIZE))
  const pageStart = (page - 1) * ACTIVITY_PAGE_SIZE
  const humanPageEvents = projected.human.slice(pageStart, pageStart + ACTIVITY_PAGE_SIZE)
  const technicalPageEvents = projected.technical.slice(pageStart, pageStart + ACTIVITY_PAGE_SIZE)
  const checkNewActivity = async () => {
    if (!nextCursor || refreshing) return
    setRefreshing(true)
    await load(nextCursor)
    setRefreshing(false)
  }
  const selectMode = (nextMode: 'human' | 'technical') => {
    setMode(nextMode)
    setPage(1)
    setExpandedEntry(undefined)
  }
  return (
    <section style={{ maxWidth: 930 }} aria-label={t('workerDetail.timeline.ariaLabel')}>
      {!isSubagentTrace && <WorkerRuntime runtime={runtime} stale={!!error || cursorInvalid} />}
      {error && <div role="status" style={{ color: 'var(--error)', padding: '8px 0' }}>{t('workerDetail.timeline.staleRefresh', { error })}</div>}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 11 }}>
        <h2 style={{ fontSize: 15, margin: 0 }}>{resolvedHeading}</h2>
        <div style={{ display: 'inline-flex', gap: 2, padding: 2, border: '1px solid var(--border-highlight)', borderRadius: 6, background: 'var(--bg-primary)' }}>
          <button type="button" aria-pressed={mode === 'human'} onClick={() => selectMode('human')} style={{ border: 0, borderRadius: 4, padding: '5px 9px', background: mode === 'human' ? 'var(--primary)' : 'transparent', color: mode === 'human' ? 'var(--text-on-primary)' : 'var(--text-secondary)', fontWeight: mode === 'human' ? 600 : 400, transition: 'background 0.15s ease, color 0.15s ease' }}>
            {t('workerDetail.timeline.modeHuman')}
          </button>
          <button type="button" aria-pressed={mode === 'technical'} onClick={() => selectMode('technical')} style={{ border: 0, borderRadius: 4, padding: '5px 9px', background: mode === 'technical' ? 'var(--primary)' : 'transparent', color: mode === 'technical' ? 'var(--text-on-primary)' : 'var(--text-secondary)', fontWeight: mode === 'technical' ? 600 : 400, transition: 'background 0.15s ease, color 0.15s ease' }}>
            {t('workerDetail.timeline.modeTechnical', { count: projected.technical.length })}
          </button>
        </div>
      </div>
      <div style={{ borderTop: '1px solid var(--border)' }}>
        {unavailableReason && <div style={{ fontSize: 12, color: 'var(--color-warning, #d97706)', padding: '4px 0' }}>{unavailableReason}</div>}
        {visibleEvents.length === 0 ? (
          <div style={{ color: 'var(--text-muted)', padding: 12 }}>{mode === 'human' ? t('workerDetail.timeline.emptyHuman') : t('workerDetail.timeline.emptyTechnical')}</div>
        ) : mode === 'human' ? (
          humanPageEvents.map((entry, index) => {
            const entryKey = `activity-${pageStart + index}-${entry.event.ts}-${entry.event.kind}-${callId(entry.event) ?? ''}`
            return <TimelineEvent key={entryKey} entry={entry} workerId={workerId} expanded={expandedEntry === entryKey} onToggle={() => setExpandedEntry((current) => current === entryKey ? undefined : entryKey)} />
          })
        ) : (
          technicalPageEvents.map((event, index) => {
            const entryKey = `technical-${pageStart + index}-${event.ts}-${event.kind}`
            return <TechnicalEvent key={entryKey} event={event} workerId={workerId} expanded={expandedEntry === entryKey} onToggle={() => setExpandedEntry((current) => current === entryKey ? undefined : entryKey)} />
          })
        )}
        {cursorInvalid && (
          <div style={{ fontSize: 12, color: 'var(--color-warning, #d97706)', padding: '8px 0' }}>
            {t('workerDetail.timeline.cursorInvalid')}
            <button type="button" onClick={() => { invalidRef.current = false; setCursorInvalid(false); setEvents([]); setPage(1); setExpandedEntry(undefined); void load(undefined) }} style={{ marginLeft: 8 }}>
              {t('workerDetail.timeline.reloadFromStart')}
            </button>
          </div>
        )}
        {!cursorInvalid && (visibleEvents.length > 0 || nextCursor) && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', paddingTop: 10 }}>
            <span style={{ color: 'var(--text-muted)', fontSize: 12 }}>{t('common.pageOf', { page, total: pageCount })}</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button type="button" disabled={page === 1} onClick={() => { setPage((current) => current - 1); setExpandedEntry(undefined) }}>{t('common.prevPage')}</button>
              <button type="button" disabled={page === pageCount} onClick={() => { setPage((current) => current + 1); setExpandedEntry(undefined) }}>{t('common.nextPage')}</button>
              {page < pageCount && <button type="button" onClick={() => setPage(pageCount)}>{t('workerDetail.timeline.latestActivity')}</button>}
              {nextCursor && <button type="button" disabled={refreshing} onClick={() => void checkNewActivity()}>{refreshing ? t('common.loading') : t('workerDetail.timeline.checkNew')}</button>}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

function formatSubagentStartedAt(value: string | undefined): string {
  if (!value) return i18n.t('tasks:workerDetail.subagents.startTimeUnknown')
  return formatDateTime(value, {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

function formatSubagentDuration(subagent: WorkerSubagentSummary): string | undefined {
  if (!subagent.started_at) return undefined
  const start = Date.parse(subagent.started_at)
  const end = Date.parse(subagent.ended_at ?? new Date().toISOString())
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined
  const minutes = Math.floor((end - start) / 60_000)
  if (minutes < 1) {
    return i18n.t(subagent.status === 'running' ? 'tasks:workerDetail.subagents.runningUnderMin' : 'tasks:workerDetail.subagents.elapsedUnderMin')
  }
  const hours = Math.floor(minutes / 60)
  const label = i18n.t(subagent.status === 'running' ? 'tasks:workerDetail.subagents.runningPrefix' : 'tasks:workerDetail.subagents.elapsedPrefix')
  return hours > 0
    ? i18n.t('tasks:workerDetail.subagents.hoursMinutes', { label, hours, minutes: minutes % 60 })
    : i18n.t('tasks:workerDetail.subagents.minutes', { label, minutes })
}

function WorkerSubagentsPanel({ workerId }: { workerId: string }) {
  const { t } = useTranslation('tasks')
  const [subagents, setSubagents] = useState<WorkerSubagentSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setSubagents((await agentObservabilityService.listWorkerSubagents(workerId)).subagents)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [workerId])

  useEffect(() => { void load() }, [load])

  if (!error && subagents.length === 0) return null

  return (
    <section aria-label={t('workerDetail.subagents.title')} style={{ maxWidth: 930, marginTop: 30 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, marginBottom: 10 }}>
        <div>
          <h2 style={{ fontSize: 15, margin: 0 }}>{t('workerDetail.subagents.title')}</h2>
          <div style={{ color: 'var(--text-muted)', fontSize: 12, marginTop: 3 }}>{t('workerDetail.subagents.subtitle')}</div>
        </div>
        <button type="button" onClick={() => void load()} disabled={loading}>{loading ? t('common.loading') : t('common.refresh')}</button>
      </div>
      {error && <div style={{ color: 'var(--color-warning, #d97706)', fontSize: 12, padding: '8px 0' }}>{t('workerDetail.subagents.unavailable', { error })}</div>}
      {subagents.length > 0 && (
        <div style={{ borderTop: '1px solid var(--border)' }}>
          {subagents.map((subagent) => {
            const duration = formatSubagentDuration(subagent)
            return (
              <Link key={subagent.subagent_id} to={`/traces/workers/${encodeURIComponent(workerId)}/subagents/${encodeURIComponent(subagent.subagent_id)}`} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(126px, .55fr) minmax(70px, auto) auto', gap: 12, alignItems: 'center', padding: '12px 0', borderBottom: '1px solid var(--border)', color: 'inherit', textDecoration: 'none' }}>
                <span style={{ minWidth: 0 }}>
                  <strong style={{ display: 'block', overflowWrap: 'anywhere' }}>{subagent.name}</strong>
                  <span style={{ display: 'block', color: 'var(--text-muted)', fontSize: 12, marginTop: 3, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{subagent.task ?? subagent.subagent_id}</span>
                </span>
                <span style={{ minWidth: 0, color: 'var(--text-muted)', fontSize: 12 }}>
                  <span style={{ display: 'block', whiteSpace: 'nowrap' }}>{formatSubagentStartedAt(subagent.started_at)}</span>
                  {duration && <span style={{ display: 'block', marginTop: 3 }}>{duration}</span>}
                </span>
                <span style={{ fontSize: 12 }}>{subagentStatusLabel(subagent.status)}</span>
                <span aria-hidden="true" style={{ color: 'var(--text-muted)' }}>{t('workerDetail.subagents.viewLink')}</span>
              </Link>
            )
          })}
        </div>
      )}
    </section>
  )
}

function terminalLabel(view: WorkerTerminalView): string {
  switch (view.kind) {
    case 'live_terminal': return i18n.t('tasks:workerDetail.terminal.live')
    case 'final_terminal': return i18n.t('tasks:workerDetail.terminal.final')
    case 'headless_text': return i18n.t('tasks:workerDetail.terminal.headless')
    case 'unavailable': return i18n.t('tasks:workerDetail.terminal.unavailable')
  }
}

function OutputPanel({ workerId, seq }: { workerId: string; seq?: number }) {
  const { t } = useTranslation('tasks')
  const [terminal, setTerminal] = useState<WorkerTerminalView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      setTerminal(await agentObservabilityService.getWorkerTerminal(workerId, seq === undefined ? {} : { seq }))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [workerId, seq])

  useEffect(() => {
    setTerminal(null)
    void load()
  }, [load])

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
        <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>{terminal ? terminalLabel(terminal) : t('workerDetail.terminal.loading')}</span>
        <button type="button" onClick={() => void load()} disabled={loading}>{loading ? t('workerDetail.terminal.refreshing') : t('workerDetail.terminal.refresh')}</button>
      </div>
      {error && <div style={{ color: 'var(--color-warning, #d97706)', fontSize: 12, marginBottom: 8 }}>{t('workerDetail.terminal.error', { error })}</div>}
      {terminal?.kind === 'unavailable' ? (
        <div style={{ color: 'var(--text-muted)', padding: 12 }}>{t('workerDetail.terminal.unavailableReason', { reason: terminal.unavailable_reason })}</div>
      ) : (
      <pre style={{ background: 'var(--bg-muted, #f6f6f6)', padding: 12, borderRadius: 8, maxHeight: 320, overflow: 'auto', fontSize: 12, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
        {terminal?.text || t('workerDetail.terminal.empty')}
      </pre>
      )}
    </div>
  )
}

function incarnationRole(incarnation: WorkerIncarnation, mainline: boolean): string {
  if (mainline) return i18n.t('tasks:workerDetail.role.mainline')
  if (incarnation.forked_from !== undefined) return i18n.t('tasks:workerDetail.role.sideQuery', { seq: incarnation.forked_from })
  return i18n.t('tasks:workerDetail.role.historical')
}

function OverviewFact({ label, children, accent = false, separated = false }: {
  label: string
  children: React.ReactNode
  accent?: boolean
  separated?: boolean
}) {
  return (
    <div style={{ minWidth: 0, padding: `12px 14px 13px ${separated ? 14 : 0}px`, borderLeft: separated ? '1px solid var(--border)' : undefined }}>
      <div style={{ color: 'var(--text-muted)', fontSize: 11, marginBottom: 3 }}>{label}</div>
      <div style={{ overflowWrap: 'anywhere', color: accent ? 'var(--info)' : undefined, fontSize: 13, fontWeight: 600 }}>{children}</div>
    </div>
  )
}

function IncarnationRow({ incarnation, mainline, onSelect, selected }: {
  incarnation: WorkerIncarnation
  mainline: boolean
  selected: boolean
  onSelect: () => void
}) {
  const { t } = useTranslation('tasks')
  const role = incarnationRole(incarnation, mainline)
  return (
    <button type="button" onClick={onSelect} aria-pressed={selected} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(118px, 1fr))', gap: 12, width: '100%', padding: '10px 12px', border: 0, borderTop: '1px solid var(--border)', borderRadius: 0, background: selected ? 'var(--bg-muted)' : 'transparent', color: 'inherit', font: 'inherit', fontSize: 12, textAlign: 'left', cursor: 'pointer' }}>
      <span style={{ fontWeight: 700 }}>#{incarnation.seq} · {role}</span>
      <span>{implLabel(incarnation.impl)}</span>
      <span style={{ color: 'var(--text-muted)' }}>{incarnationStateLabel(incarnation.state)}{incarnation.ended_reason ? ` · ${incarnation.ended_reason}` : ''}</span>
      <span style={{ color: 'var(--text-muted)' }}>{formatDateTime(incarnation.started_at)}{incarnation.ended_at ? ` → ${formatDateTime(incarnation.ended_at)}` : ` → ${t('workerDetail.now')}`}</span>
    </button>
  )
}

const WorkerDetailContent: React.FC = () => {
  const { t } = useTranslation('tasks')
  const { workerId = '' } = useParams()
  const [worker, setWorker] = useState<LedgerWorker | null>(null)
  const [observations, setObservations] = useState<ExecutionObservation[]>([])
  const [authority, setAuthority] = useState<WorkerRequestAuthorityView>()
  const [selectedSeq, setSelectedSeq] = useState<number | undefined>(undefined)
  const [managerDisplayName, setManagerDisplayName] = useState<string | null | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    let inFlight = false
    setLoading(true)
    setWorker(null)
    setAuthority(undefined)
    setManagerDisplayName(undefined)
    const managersRequest = agentObservabilityService.listManagers(1, 100).catch(() => undefined)
    const refresh = () => {
      if (inFlight || document.visibilityState === 'hidden') return
      inFlight = true
      agentObservabilityService
      .getWorkerDetail(workerId)
      .then((result) => {
        if (cancelled) return
        setError(null)
        setWorker(result.worker)
        setAuthority(result.request_authority)
        setObservations(result.execution_observations ?? [])
        setSelectedSeq((selected) => selected ?? mainlineIncarnation(result.worker.incarnations)?.seq)
        void managersRequest
          .then((managerResult) => {
            if (cancelled) return
            const displayName = managerResult?.items.find((item) => item.manager_key === result.worker.manager_key)?.display_name
            setManagerDisplayName(displayName && displayName !== result.worker.manager_key ? displayName : null)
          })
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => { inFlight = false; if (!cancelled) setLoading(false) })
    }
    setSelectedSeq(undefined)
    refresh()
    const timer = setInterval(refresh, 5000)
    document.addEventListener('visibilitychange', refresh)
    return () => { cancelled = true; clearInterval(timer); document.removeEventListener('visibilitychange', refresh) }
  }, [workerId])

  if (loading) return <Loading />
  if (!worker) return <div style={{ color: 'var(--text-muted)', padding: 24 }}>{t('workerDetail.unavailable', { error: error ?? t('workerDetail.notFound') })}</div>

  const statePhrase = describeWorkerTask(worker.task)

  const mainline = mainlineIncarnation(worker.incarnations)
  const mainlineSeq = mainline?.seq
  const selectedIncarnation = worker.incarnations.find((incarnation) => incarnation.seq === selectedSeq) ?? mainline
  return (
    <div style={{ maxWidth: 980 }}>
      {error && <div role="status" style={{ color: 'var(--error)', marginBottom: 12 }}>{t('workerDetail.staleState', { error })}</div>}
      <div style={{ marginBottom: 18 }}>
        <Link to="/traces" style={{ color: 'var(--text-muted)', fontSize: 12 }}>{t('workerDetail.backToList')}</Link>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, marginTop: 8, flexWrap: 'wrap' }}>
          <div style={{ minWidth: 0 }}>
            <h1 style={{ fontSize: 22, lineHeight: 1.3, margin: 0 }}>{worker.task.title}</h1>
            <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)', marginTop: 5 }}>{worker.worker_id}</div>
          </div>
          <span style={{ flex: '0 0 auto', color: TONE_COLOR[statePhrase.tone], border: `1px solid ${TONE_COLOR[statePhrase.tone]}`, padding: '4px 8px', fontSize: 12, fontWeight: 700 }}>
            {statePhrase.phrase}
          </span>
        </div>
        {worker.task.halt && (
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>
            {[
              t('workerDetail.haltedAt', { time: formatDateTime(worker.task.halt.halted_at) }),
              ...(worker.task.halt.worker_self_report
                ? [t('workerDetail.selfReport', {
                  outcome: worker.task.halt.worker_self_report.outcome === 'failed'
                    ? t('workerDetail.selfReportFailed')
                    : t('workerDetail.selfReportCompleted'),
                  summary: worker.task.halt.worker_self_report.summary,
                })]
                : []),
              ...(worker.task.halt.stop_unverified ? [t('workerDetail.stopUnverified')] : []),
              ...(worker.task.halt.detail ? [t('workerDetail.haltDetail', { detail: worker.task.halt.detail })] : []),
            ].join(' · ')}
          </div>
        )}
        {worker.task.closed && (
          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 6 }}>
            {`${t('workerDetail.closedAt', { time: formatDateTime(worker.task.closed.at), by: worker.task.closed.by })}${worker.task.closed.note ? ` · ${worker.task.closed.note}` : ''}`}
          </div>
        )}
      </div>

      <section aria-label={t('workerDetail.overviewAria')} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', margin: '22px 0 28px', borderTop: '1px solid var(--border)', borderBottom: '1px solid var(--border)' }}>
        <OverviewFact label={t('workerDetail.mainlineImpl')} accent>{mainline ? implLabel(mainline.impl) : '—'}</OverviewFact>
        <OverviewFact label={t('workerDetail.currentIncarnation')} separated>{selectedIncarnation ? `#${selectedIncarnation.seq} ${incarnationRole(selectedIncarnation, selectedIncarnation.seq === mainlineSeq)}` : '—'}</OverviewFact>
        <OverviewFact label={t('workerDetail.reportTarget')} separated>{worker.report_to.channel_id} / {worker.report_to.session_id}</OverviewFact>
        <OverviewFact label={t('workerDetail.recentActivity')} separated>{formatDateTime(worker.updated_at)}</OverviewFact>
      </section>

      {worker.legacy_source && (
        <div style={{ background: 'var(--warning-bg)', border: '1px solid var(--warning-border)', borderRadius: 6, padding: 10, margin: '-12px 0 24px', color: 'var(--warning-text)' }}>
          {t('workerDetail.legacyBanner')}
          {worker.legacy_source.trace_ids?.length ? ` ${t('workerDetail.legacyTraceCount', { count: worker.legacy_source.trace_ids.length })}` : ''}
        </div>
      )}

      <section aria-label={t('workerDetail.incarnationChain')} style={{ maxWidth: 930 }}>
        <h2 style={{ fontSize: 15, margin: '0 0 11px' }}>{t('workerDetail.incarnationChain')}</h2>
        <div style={{ borderBottom: '1px solid var(--border)' }}>
          {worker.incarnations.map((incarnation) => (
            <IncarnationRow key={incarnation.seq} incarnation={incarnation} mainline={incarnation.seq === mainlineSeq} selected={incarnation.seq === selectedSeq} onSelect={() => setSelectedSeq(incarnation.seq)} />
          ))}
        </div>
      </section>

      <RequestAuthority authority={authority} binding={worker.origin.request} />
      <ExecutionFacts observation={observations.find(item => item.incarnation_id === selectedIncarnation?.incarnation_id)} />

      <div style={{ marginTop: 30 }}>
        <Timeline workerId={worker.worker_id} seq={selectedSeq} />
      </div>

      <WorkerSubagentsPanel workerId={worker.worker_id} />

      <details style={{ maxWidth: 930, marginTop: 28, padding: '12px 14px', border: '1px solid var(--border)', background: 'var(--bg-muted)' }}>
        <summary style={{ cursor: 'pointer', fontSize: 13, fontWeight: 600 }}>{t('workerDetail.terminal.summary')}</summary>
        <div style={{ marginTop: 12 }}><OutputPanel workerId={worker.worker_id} seq={selectedSeq} /></div>
      </details>

      <details style={{ maxWidth: 930, marginTop: 14, color: 'var(--text-muted)', fontSize: 12 }}>
        <summary style={{ cursor: 'pointer' }}>{t('workerDetail.runtimeContext')}</summary>
        <div style={{ display: 'grid', gap: 4, marginTop: 10 }}>
          <div>{t('workerDetail.managerLabel')}<Link to={`/traces/managers/${encodeURIComponent(worker.manager_key)}`}>{managerDisplayName === undefined ? t('workerDetail.managerLoading') : managerDisplayName ?? t('workerDetail.managerUnavailable')}</Link></div>
          {mainline?.workspace && <div>{t('workerDetail.workspaceLabel')}{worker.workspace_id
            ? <Link to={`/workspaces?workspace_id=${encodeURIComponent(worker.workspace_id)}`}>{mainline.workspace}</Link>
            : <span style={{ fontFamily: 'var(--font-mono)' }}>{mainline.workspace}{t('workerDetail.workspaceUnlinked')}</span>}</div>}
          <div>{t('workerDetail.originLabel')}{originLabel(worker.origin.trigger_type)}{worker.origin.spawned_by_episode ? ` · ${t('workerDetail.originEpisode', { id: worker.origin.spawned_by_episode.slice(0, 8) })}` : ''}</div>
        </div>
      </details>
    </div>
  )
}

/** 详情页也包 MainLayout（不丢侧边导航）。 */
export const WorkerDetail: React.FC = () => (
  <MainLayout>
    <WorkerDetailContent />
  </MainLayout>
)
