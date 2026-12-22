import React, { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router-dom'
import { Loading } from '../../components/Common/Loading'
import i18n from '../../i18n'
import { formatDate, formatDateTime } from '../../utils/format'
import { agentObservabilityService, type LedgerWorker, type WorkerTaskStatus } from '../../services/agent-observability'
import { describeWorkerTask, TONE_COLOR } from './worker-state'

function relativeTime(iso: string): string {
  const elapsed = Math.max(0, Date.now() - Date.parse(iso))
  if (elapsed < 60_000) return i18n.t('tasks:common.justNow')
  if (elapsed < 3_600_000) return i18n.t('tasks:common.minutesAgo', { count: Math.floor(elapsed / 60_000) })
  if (elapsed < 86_400_000) return i18n.t('tasks:common.hoursAgo', { count: Math.floor(elapsed / 3_600_000) })
  if (elapsed < 604_800_000) return i18n.t('tasks:common.daysAgo', { count: Math.floor(elapsed / 86_400_000) })
  return formatDate(iso)
}

function implementationLabel(worker: LedgerWorker): string {
  if (worker.legacy_source) return i18n.t('tasks:workers.impl.legacy')
  const labels: Record<string, string> = {
    builtin: i18n.t('tasks:workers.impl.builtin'),
    'claude-code': 'Claude Code',
    codex: 'Codex',
    legacy: i18n.t('tasks:workers.impl.legacy'),
  }
  const implementation = worker.incarnations.slice(-1)[0]?.impl
  return implementation ? labels[implementation] ?? implementation : '—'
}

export const WorkersView: React.FC = () => {
  const { t } = useTranslation('tasks')
  // 状态过滤是机器判据(4 态);行内展示由 describeWorkerTask 从 evidence 推导人话,
  // 专门的枚举→中文映射表已删除(spec §11 展示形态优化)。
  const statusOptions: Array<{ value: '' | WorkerTaskStatus; label: string }> = [
    { value: '', label: t('workers.statusFilter.all') },
    { value: 'queued', label: t('workers.statusFilter.queued') },
    { value: 'running', label: t('workers.statusFilter.running') },
    { value: 'halted', label: t('workers.statusFilter.halted') },
    { value: 'closed', label: t('workers.statusFilter.closed') },
  ]
  const [searchParams, setSearchParams] = useSearchParams()
  const workspaceId = searchParams.get('workspace_id') || undefined
  const [items, setItems] = useState<LedgerWorker[]>([])
  const [page, setPage] = useState(1)
  const [totalPages, setTotalPages] = useState(1)
  const [counts, setCounts] = useState({ running: 0, queued: 0, candidates: 0, attention: 0, terminal: 0, legacy: 0 })
  const [views, setViews] = useState<Record<string, string>>({})
  // 历史数据/旧下拉项仍可能携带旧状态值,过滤选择器放宽为 string
  const [status, setStatus] = useState<string>('')
  const [managerKey, setManagerKey] = useState('')
  const [query, setQuery] = useState('')
  const [includeTerminal, setIncludeTerminal] = useState(Boolean(workspaceId))
  const [includeLegacy, setIncludeLegacy] = useState(Boolean(workspaceId))
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    agentObservabilityService.listWorkers({
      ...(workspaceId ? { workspace_id: workspaceId } : {}),
      ...(status ? { status } : {}),
      ...(managerKey ? { manager_key: managerKey } : {}),
      ...(query.trim() ? { q: query.trim() } : {}),
      ...(includeTerminal || includeLegacy || status === 'closed' || status === 'completed' || status === 'failed' || status === 'cancelled'
        ? { include_terminal: true }  // closed 是唯一终态;旧终态键仅服务历史数据过滤
        : {}),
      ...(includeLegacy ? { include_legacy: true } : {}),
      page,
      page_size: 20,
    }).then((result) => {
      if (cancelled) return
      setItems(result.items)
      setTotalPages(Math.max(1, result.pagination.total_pages))
      setCounts({ running: result.total_running ?? 0, queued: result.total_queued ?? 0,
        candidates: result.total_candidates ?? 0, attention: result.total_attention ?? 0,
        terminal: result.total_terminal, legacy: result.total_legacy })
      setViews(result.worker_views ?? {})
    }).catch((err) => {
      if (cancelled) return
      setError(err instanceof Error ? err.message : String(err))
      setItems([])
    }).finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [page, status, managerKey, query, includeTerminal, includeLegacy, workspaceId])

  return (
    <section className="trace-list" aria-label={t('workers.listAria')}>
      {workspaceId && <p>{t('workers.workspaceFiltered')}<button onClick={() => { const next = new URLSearchParams(searchParams); next.delete('workspace_id'); setSearchParams(next); setPage(1) }}>{t('workers.clearWorkspaceFilter')}</button></p>}
      <div className="trace-filters">
        <input
          className="trace-control trace-control--search"
          value={query}
          onChange={(e) => { setQuery(e.target.value); setPage(1) }}
          placeholder={t('workers.searchPlaceholder')}
          aria-label={t('workers.searchAria')}
        />
        <select className="trace-control" value={status} onChange={(e) => { setStatus(e.target.value); setPage(1) }} aria-label={t('workers.statusAria')}>
          {statusOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
        <input
          className="trace-control trace-control--manager"
          value={managerKey}
          onChange={(e) => { setManagerKey(e.target.value); setPage(1) }}
          placeholder={t('workers.managerPlaceholder')}
          aria-label={t('workers.managerAria')}
        />
        <label className="trace-toggle">
          <input type="checkbox" checked={includeTerminal} onChange={(e) => { setIncludeTerminal(e.target.checked); setPage(1) }} /> {t('workers.showTerminal')}
        </label>
        <label className="trace-toggle">
          <input type="checkbox" checked={includeLegacy} onChange={(e) => { setIncludeLegacy(e.target.checked); setPage(1) }} /> {t('workers.showLegacy')}
        </label>
      </div>
      <div className="trace-list__summary">
        {t('workers.summary', counts)}
      </div>
      {loading ? <Loading /> : error ? (
        <div className="trace-list__empty">{t('workers.unavailable', { error })}</div>
      ) : items.length === 0 ? (
        <div className="trace-list__empty">{t('workers.empty')}</div>
      ) : (
        <div className="trace-list__table-wrap">
          <table className="trace-table trace-table--workers">
          <thead>
            <tr>
              <th>{t('workers.colTask')}</th>
              <th>{t('workers.colStatus')}</th>
              <th>{t('workers.colImplementation')}</th>
              <th>{t('workers.colManager')}</th>
              <th>{t('workers.colUpdatedAt')}</th>
            </tr>
          </thead>
          <tbody>
            {items.map((worker) => (
              <tr key={worker.worker_id}>
                <td className="trace-table__task">
                  <Link className="trace-table__primary-link" to={`/traces/workers/${encodeURIComponent(worker.worker_id)}`} title={worker.worker_id}>
                    {worker.task.title}
                  </Link>
                  <div className="trace-table__identifier">{worker.worker_id.slice(0, 12)}</div>
                </td>
                <td className="trace-table__status" style={{ color: TONE_COLOR[describeWorkerTask(worker.task).tone] }}>
                  {describeWorkerTask(worker.task).phrase}
                  {views[worker.worker_id] === 'candidate' && <div className="trace-table__identifier">{t('workers.viewCandidate')}</div>}
                  {views[worker.worker_id] === 'attention' && <div className="trace-table__identifier">{t('workers.viewAttention')}</div>}
                  {views[worker.worker_id] === 'retiring' && <div className="trace-table__identifier">{t('workers.viewRetiring')}</div>}
                </td>
                <td className="trace-table__implementation">{implementationLabel(worker)}</td>
                <td className="trace-table__manager">
                  <Link to={`/traces/managers/${encodeURIComponent(worker.manager_key)}`} title={worker.manager_key}>{worker.manager_key}</Link>
                </td>
                <td className="trace-table__updated" title={formatDateTime(worker.updated_at)}>
                  {relativeTime(worker.updated_at)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
      <div className="trace-pagination" aria-label={t('workers.paginationAria')}>
        <button disabled={page <= 1} onClick={() => setPage(page - 1)}>{t('common.prevPage')}</button>
        <span>{t('common.pageOf', { page, total: totalPages })}</span>
        <button disabled={page >= totalPages} onClick={() => setPage(page + 1)}>{t('common.nextPage')}</button>
      </div>
    </section>
  )
}
