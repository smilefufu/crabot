import React, { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useParams } from 'react-router-dom'
import { Loading } from '../../components/Common/Loading'
import { MainLayout } from '../../components/Layout/MainLayout'
import { agentObservabilityService, type WorkerSubagentSummary } from '../../services/agent-observability'
import { formatDateTime } from '../../utils/format'
import { Timeline } from './WorkerDetail'
import { ExecutionFacts } from './ExecutionFacts'

export const SubagentDetail: React.FC = () => {
  const { t } = useTranslation('tasks')
  const { workerId = '', subagentId = '' } = useParams()
  const [subagent, setSubagent] = useState<WorkerSubagentSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const implLabel: Record<WorkerSubagentSummary['executor_impl'], string> = {
    builtin: t('subagentDetail.impl.builtin'),
    'claude-code': 'Claude Code',
    codex: 'Codex',
  }
  const statusLabel: Record<WorkerSubagentSummary['status'], string> = {
    running: t('subagentDetail.status.running'),
    completed: t('subagentDetail.status.completed'),
    failed: t('subagentDetail.status.failed'),
    stopped: t('subagentDetail.status.stopped'),
    interrupted: t('subagentDetail.status.interrupted'),
    unknown: t('subagentDetail.status.unknown'),
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    agentObservabilityService.getWorkerSubagentDetail(workerId, subagentId)
      .then((result) => { if (!cancelled) setSubagent(result.subagent) })
      .catch((err) => { if (!cancelled) setError(err instanceof Error ? err.message : String(err)) })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [workerId, subagentId])

  const loadTrace = useCallback((cursor?: string) => agentObservabilityService.getWorkerSubagentTrace(workerId, subagentId, cursor), [workerId, subagentId])

  if (loading) return <MainLayout><Loading /></MainLayout>
  if (error || !subagent) return <MainLayout><div style={{ color: 'var(--text-muted)', padding: 24 }}>{t('subagentDetail.unavailable', { error: error ?? t('subagentDetail.notFound') })}</div></MainLayout>

  return (
    <MainLayout>
      <div style={{ maxWidth: 980 }}>
        <div style={{ marginBottom: 18 }}>
          <Link to={`/traces/workers/${encodeURIComponent(workerId)}`} style={{ color: 'var(--text-muted)', fontSize: 12 }}>{t('subagentDetail.backToWorker')}</Link>
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 16, marginTop: 8, flexWrap: 'wrap' }}>
            <div style={{ minWidth: 0 }}>
              <h1 style={{ fontSize: 22, lineHeight: 1.3, margin: 0 }}>{subagent.name}</h1>
              <div style={{ fontFamily: 'var(--font-mono)', fontSize: 11, color: 'var(--text-muted)', marginTop: 5 }}>{subagent.subagent_id}</div>
            </div>
            <span style={{ flex: '0 0 auto', padding: '4px 8px', border: '1px solid var(--border)', fontSize: 12, fontWeight: 700 }}>{statusLabel[subagent.status]}</span>
          </div>
        </div>

        <section aria-label={t('subagentDetail.overviewAria')} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', margin: '22px 0 28px', borderTop: '1px solid var(--border)', borderBottom: '1px solid var(--border)' }}>
          <div style={{ padding: '12px 14px 13px 0' }}><div style={{ color: 'var(--text-muted)', fontSize: 11, marginBottom: 3 }}>{t('subagentDetail.executor')}</div><div style={{ fontSize: 13, fontWeight: 600 }}>{implLabel[subagent.executor_impl]}</div></div>
          <div style={{ padding: '12px 14px 13px', borderLeft: '1px solid var(--border)' }}><div style={{ color: 'var(--text-muted)', fontSize: 11, marginBottom: 3 }}>{t('subagentDetail.type')}</div><div style={{ fontSize: 13, fontWeight: 600 }}>{subagent.type ?? t('subagentDetail.typeUnknown')}</div></div>
          <div style={{ padding: '12px 14px 13px', borderLeft: '1px solid var(--border)' }}><div style={{ color: 'var(--text-muted)', fontSize: 11, marginBottom: 3 }}>{t('subagentDetail.startedAt')}</div><div style={{ fontSize: 13 }}>{formatDateTime(subagent.started_at)}</div></div>
          <div style={{ padding: '12px 14px 13px', borderLeft: '1px solid var(--border)' }}><div style={{ color: 'var(--text-muted)', fontSize: 11, marginBottom: 3 }}>{t('subagentDetail.endedAt')}</div><div style={{ fontSize: 13 }}>{formatDateTime(subagent.ended_at)}</div></div>
        </section>

        {subagent.task && <section style={{ marginBottom: 28 }}><div style={{ color: 'var(--text-muted)', fontSize: 12, marginBottom: 5 }}>{t('subagentDetail.task')}</div><div style={{ padding: '10px 12px', background: 'var(--bg-muted)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 13 }}>{subagent.task}</div></section>}
        {subagent.unavailable_reason && <div style={{ color: 'var(--color-warning, #d97706)', fontSize: 12, marginBottom: 16 }}>{t('subagentDetail.partialUnavailable', { reason: subagent.unavailable_reason })}</div>}
        <ExecutionFacts observation={subagent.execution_observation} />
        <Timeline workerId={workerId} heading={t('subagentDetail.traceHeading')} actorLabel={t('subagentDetail.actorLabel')} isSubagentTrace loadTrace={loadTrace} />
      </div>
    </MainLayout>
  )
}
