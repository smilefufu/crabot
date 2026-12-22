import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from '../../i18n'
import { formatDateTime, formatTime } from '../../utils/format'
import type { WorkerRuntimeSnapshot, WorkerTraceEvent } from '../../services/agent-observability'

export function runtimeEvent(event: WorkerTraceEvent): { event: string; runtime: WorkerRuntimeSnapshot } | undefined {
  const detail = event.detail as { kind?: string; version?: number; event?: string; runtime?: WorkerRuntimeSnapshot } | undefined
  return detail?.kind === 'worker_runtime' && detail.version === 1 && detail.event && detail.runtime
    ? { event: detail.event, runtime: detail.runtime } : undefined
}

function duration(start: string, end: string | number): string {
  const seconds = Math.max(0, Math.floor(((typeof end === 'number' ? end : Date.parse(end)) - Date.parse(start)) / 1000))
  return seconds < 60
    ? i18n.t('tasks:common.durationSeconds', { seconds })
    : i18n.t('tasks:common.durationMinutesSeconds', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 })
}

export function runtimeEventText(event: WorkerTraceEvent): string | undefined {
  const detail = runtimeEvent(event)
  if (!detail) return undefined
  const { runtime, event: kind } = detail
  const request = runtime.request
  const label: Record<string, string> = {
    preparing: i18n.t('tasks:workerRuntime.events.preparing'),
    request_started: i18n.t('tasks:workerRuntime.events.request_started'),
    first_response: i18n.t('tasks:workerRuntime.events.first_response'),
    request_completed: i18n.t('tasks:workerRuntime.events.request_completed'),
    request_failed: i18n.t('tasks:workerRuntime.events.request_failed'),
    retry_wait: runtime.retry?.retry_mode === 'connection_recovery'
      ? i18n.t('tasks:workerRuntime.events.connection_recovery')
      : i18n.t('tasks:workerRuntime.events.retry_wait'),
    compaction_started: i18n.t('tasks:workerRuntime.events.compaction_started'),
    compaction_finished: runtime.error
      ? i18n.t('tasks:workerRuntime.events.compaction_failed')
      : i18n.t('tasks:workerRuntime.events.compaction_finished'),
    input_queued: i18n.t('tasks:workerRuntime.events.input_queued'),
    input_injected: i18n.t('tasks:workerRuntime.events.input_injected'),
    idle: i18n.t('tasks:workerRuntime.events.idle'),
    ended: i18n.t('tasks:workerRuntime.events.ended'),
    interrupted: i18n.t('tasks:workerRuntime.events.interrupted'),
  }
  return [label[kind] ?? kind,
    request && (kind.startsWith('request_') || kind === 'first_response' || kind === 'retry_wait' || kind === 'interrupted')
      ? `${i18n.t('tasks:workerRuntime.requestSummary', {
        purpose: request.purpose === 'compaction'
          ? i18n.t('tasks:workerRuntime.purposeCompactionShort')
          : i18n.t('tasks:workerRuntime.purposeMain'),
        modelId: request.model_id,
        attempt: request.attempt,
      })}${request.ended_at ? ` · ${duration(request.started_at, request.ended_at)}` : ''}` : undefined,
    kind === 'input_queued' && runtime.pending_inputs
      ? i18n.t('tasks:workerRuntime.pendingInjectShort', { count: runtime.pending_inputs.normal + runtime.pending_inputs.priority })
      : undefined,
    kind === 'retry_wait' && runtime.retry
      ? i18n.t('tasks:workerRuntime.waitSeconds', { seconds: runtime.retry.delay_ms / 1000 })
      : undefined,
    runtime.error,
  ].filter(Boolean).join(' · ')
}

export function WorkerRuntime({ runtime, stale }: { runtime?: WorkerRuntimeSnapshot; stale?: boolean }) {
  const { t } = useTranslation('tasks')
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (stale || !runtime || ['ended', 'idle', 'unknown'].includes(runtime.phase)) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [runtime?.phase, stale])
  const current = stale ? Date.parse(runtime?.as_of ?? '') : now
  const request = runtime?.request
  const phase = runtime?.phase ?? 'unknown'
  const activeRequest = phase === 'llm_request' || phase === 'retry_wait'
  const phaseLabel = phase === 'retry_wait' && runtime?.retry?.retry_mode === 'connection_recovery'
    ? t('workerRuntime.phases.connectionRecoveryWait')
    : t(`workerRuntime.phases.${phase}`)
  return <section aria-label={t('workerRuntime.ariaLabel')} style={{ borderTop: '1px solid var(--border)', borderBottom: '1px solid var(--border)', padding: '14px 0', marginBottom: 22, fontSize: 13, overflowWrap: 'anywhere' }}>
    <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>{t('workerRuntime.title')}</h2>
    <div style={{ fontWeight: 600 }}>{phaseLabel}</div>
    {request && <div style={{ marginTop: 6 }}>{t('workerRuntime.requestSummary', {
      purpose: request.purpose === 'compaction' ? t('workerRuntime.purposeCompaction') : t('workerRuntime.purposeMain'),
      modelId: request.model_id,
      attempt: request.attempt,
    })}
      {activeRequest && phase === 'llm_request' ? ` · ${request.first_response_at ? t('workerRuntime.receivedPartial') : t('workerRuntime.waitingResponse')}` : ''}
      <div style={{ color: 'var(--text-muted)', marginTop: 4 }}>{t('workerRuntime.requestStartedAt', { time: formatDateTime(request.started_at) })}
        {request.ended_at
          ? ` · ${t('workerRuntime.durationCompleted', { duration: duration(request.started_at, request.ended_at) })}`
          : phase === 'llm_request'
            ? ` · ${t('workerRuntime.durationElapsed', { duration: duration(request.started_at, current) })}`
            : ''}</div>
    </div>}
    {phase === 'retry_wait' && runtime?.retry && <div style={{ marginTop: 6 }}>{t('workerRuntime.retryWaitDetail', {
      planned: runtime.retry.delay_ms / 1000,
      elapsed: duration(runtime.retry.started_at, current),
    })}{runtime.retry.max_attempts ? ` · ${t('workerRuntime.retryMaxAttempts', { max: runtime.retry.max_attempts })}` : ''}</div>}
    {runtime?.tools?.map(tool => <div key={tool.call_id} style={{ marginTop: 6 }}>{t('workerRuntime.toolRunning', { name: tool.name, duration: duration(tool.started_at, current) })}</div>)}
    {runtime?.pending_inputs && <div style={{ marginTop: 6 }}>{t('workerRuntime.pendingInputs', {
      total: runtime.pending_inputs.normal + runtime.pending_inputs.priority,
      priority: runtime.pending_inputs.priority,
      normal: runtime.pending_inputs.normal,
    })}</div>}
    {(runtime?.error || runtime?.retry?.error) && <div style={{ color: 'var(--error)', marginTop: 6 }}>{runtime.error ?? runtime.retry?.error}</div>}
    {runtime?.unavailable_reason && <div style={{ color: 'var(--warning)', marginTop: 6 }}>{t('workerRuntime.incompleteObservation', { reason: runtime.unavailable_reason })}</div>}
    <div style={{ color: 'var(--text-muted)', marginTop: 8, fontSize: 12 }}>{t('workerRuntime.lastObserved', {
      time: runtime?.last_observed_at ? formatDateTime(runtime.last_observed_at) : t('workerRuntime.noPhaseEvidence'),
    })}{runtime ? ` · ${t('workerRuntime.fetchedAt', { time: formatTime(runtime.as_of) })}` : ''}</div>
  </section>
}
