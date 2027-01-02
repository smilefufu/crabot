import React, { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loading } from '../../components/Common/Loading'
import {
  agentObservabilityService,
  type HarnessUsageSummary,
  type UsagePeriodPreset,
} from '../../services/agent-observability'
import './UsagePersonaView.css'

const PRESET_OPTIONS: ReadonlyArray<Exclude<UsagePeriodPreset, 'custom'>> = [
  'today',
  '7d',
  '30d',
  'year',
  'all',
]

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(2)}B`
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}K`
  return value.toLocaleString()
}

function formatPct(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`
}

export const UsagePersonaView: React.FC = () => {
  const { t } = useTranslation('tasks')
  const [period, setPeriod] = useState<UsagePeriodPreset>('30d')
  const [customStart, setCustomStart] = useState('')
  const [customEnd, setCustomEnd] = useState('')
  const [reloadNonce, setReloadNonce] = useState(0)
  const [summary, setSummary] = useState<HarnessUsageSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [recalculating, setRecalculating] = useState(false)
  const [recalcNotice, setRecalcNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)

    const queryParams =
      period === 'custom'
        ? {
            period: 'custom' as const,
            ...(customStart ? { start: customStart } : {}),
            ...(customEnd ? { end: customEnd } : {}),
          }
        : { period }

    agentObservabilityService
      .getHarnessUsage(queryParams)
      .then((res) => {
        if (cancelled) return
        setSummary(res)
        setError(null)
      })
      .catch((err) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [period, customStart, customEnd, reloadNonce])

  const selectPreset = (next: Exclude<UsagePeriodPreset, 'custom'>) => {
    setCustomStart('')
    setCustomEnd('')
    setPeriod(next)
  }

  const handleStartChange = (value: string) => {
    setCustomStart(value)
    setPeriod('custom')
  }

  const handleEndChange = (value: string) => {
    setCustomEnd(value)
    setPeriod('custom')
  }

  const handleRecalculate = async () => {
    if (recalculating) return
    setRecalculating(true)
    setRecalcNotice(null)
    try {
      const res = await agentObservabilityService.recalculateHarnessUsage()
      setRecalcNotice({
        kind: 'success',
        text: t('usage.recalculateDone', {
          traces: res.added_from_traces,
          external: res.added_from_external_workers,
          memory: res.memory_records_loaded,
          total: res.total_records,
        }),
      })
      setReloadNonce((n) => n + 1)
    } catch (err) {
      setRecalcNotice({
        kind: 'error',
        text: t('usage.recalculateFailed', {
          error: err instanceof Error ? err.message : String(err),
        }),
      })
    } finally {
      setRecalculating(false)
    }
  }

  const dailyPoints = summary ? summary.daily_series.slice(-30) : []
  const maxDailyTokens = dailyPoints.reduce((max, pt) => Math.max(max, pt.total_tokens), 0)
  const maxHourlyTokens = summary
    ? summary.hourly_rhythm.reduce((max, pt) => Math.max(max, pt.total_tokens), 0)
    : 0

  return (
    <section className="usage-persona" aria-label={t('usage.sectionAria')}>
      <div className="usage-persona__toolbar">
        <div className="usage-persona__presets" role="group" aria-label={t('usage.presetsAria')}>
          {PRESET_OPTIONS.map((preset) => (
            <button
              key={preset}
              type="button"
              className={`usage-persona__preset-btn${period === preset ? ' is-active' : ''}`}
              onClick={() => selectPreset(preset)}
            >
              {t(`usage.presets.${preset}`)}
            </button>
          ))}
        </div>

        <div className="usage-persona__dates">
          <input
            type="date"
            className="trace-control"
            aria-label={t('usage.startDateAria')}
            value={customStart}
            onChange={(e) => handleStartChange(e.target.value)}
          />
          <span className="usage-persona__date-sep">-</span>
          <input
            type="date"
            className="trace-control"
            aria-label={t('usage.endDateAria')}
            value={customEnd}
            onChange={(e) => handleEndChange(e.target.value)}
          />
          <button
            type="button"
            className="usage-persona__action-btn"
            disabled={recalculating}
            onClick={() => void handleRecalculate()}
          >
            {recalculating ? t('usage.recalculating') : t('usage.recalculate')}
          </button>
          <button
            type="button"
            className="usage-persona__action-btn"
            onClick={() => setReloadNonce((n) => n + 1)}
          >
            {t('common.refresh')}
          </button>
        </div>
      </div>

      {recalcNotice && (
        <div
          className={`usage-persona__recalc-notice${recalcNotice.kind === 'error' ? ' is-error' : ''}`}
          role="status"
        >
          {recalcNotice.text}
        </div>
      )}

      {loading && !summary ? (
        <Loading />
      ) : error && !summary ? (
        <div className="trace-list__empty">{t('usage.unavailable', { error })}</div>
      ) : summary ? (
        <>
          <div
            className={`usage-persona__precision-banner${summary.totals.precision.has_estimated ? ' is-estimated' : ''}`}
            role="status"
          >
            <span
              className={`usage-persona__badge ${
                summary.totals.precision.has_estimated
                  ? 'usage-persona__badge--estimated'
                  : 'usage-persona__badge--exact'
              }`}
            >
              {summary.totals.precision.has_estimated
                ? t('usage.badgeDualTrack')
                : t('usage.badgeExact')}
            </span>
            <span className="usage-persona__precision-text">
              {summary.totals.precision.has_estimated
                ? t('usage.precisionDualTrackNote', {
                    exact: formatCompactTokens(summary.totals.precision.exact_tokens),
                    estimated: formatCompactTokens(summary.totals.precision.estimated_tokens),
                    ratio: formatPct(summary.totals.precision.exact_token_ratio),
                  })
                : t('usage.precisionExactNote')}
            </span>
            <span className="usage-persona__window-meta">
              {summary.window.start_date && summary.window.end_date
                ? `${summary.window.start_date} ~ ${summary.window.end_date} (${summary.window.timezone})`
                : summary.window.timezone}
            </span>
          </div>

          {summary.totals.call_count === 0 ? (
            <div className="trace-list__empty">{t('usage.empty')}</div>
          ) : (
            <>
              <div className="usage-persona__kpis">
                <div className="usage-kpi-card">
                  <span className="usage-kpi-card__label">{t('usage.kpi.totalTokens')}</span>
                  <span className="usage-kpi-card__value">
                    {formatCompactTokens(summary.totals.total_tokens)}
                  </span>
                  <span className="usage-kpi-card__sub">
                    {t('usage.kpi.tokenBreakdown', {
                      input: formatCompactTokens(summary.totals.input_tokens),
                      cached: formatCompactTokens(summary.totals.cache_read_tokens),
                      output: formatCompactTokens(summary.totals.output_tokens),
                    })}
                  </span>
                </div>

                <div className="usage-kpi-card">
                  <span className="usage-kpi-card__label">{t('usage.kpi.cacheHitRate')}</span>
                  <span className="usage-kpi-card__value">
                    {formatPct(summary.totals.cache_hit_rate)}
                  </span>
                  <span className="usage-kpi-card__sub">
                    {t('usage.kpi.cacheSub', {
                      read: formatCompactTokens(summary.totals.cache_read_tokens),
                      write: formatCompactTokens(summary.totals.cache_creation_tokens),
                    })}
                  </span>
                </div>

                <div className="usage-kpi-card">
                  <span className="usage-kpi-card__label">{t('usage.kpi.calls')}</span>
                  <span className="usage-kpi-card__value">
                    {summary.totals.call_count.toLocaleString()}
                  </span>
                  <span className="usage-kpi-card__sub">
                    {t('usage.kpi.callsSub', {
                      tools: summary.totals.tool_call_count.toLocaleString(),
                    })}
                  </span>
                </div>

                <div className="usage-kpi-card">
                  <span className="usage-kpi-card__label">{t('usage.kpi.activeDays')}</span>
                  <span className="usage-kpi-card__value">{summary.totals.active_days}</span>
                  <span className="usage-kpi-card__sub">
                    {t('usage.kpi.streakSub', {
                      longest: summary.totals.longest_streak_days,
                      current: summary.totals.current_streak_days,
                    })}
                  </span>
                </div>
              </div>

              <div className="usage-persona__card">
                <div className="usage-persona__card-header">
                  <h2 className="usage-persona__card-title">{t('usage.persona.cardTitle')}</h2>
                  <span className="usage-persona__card-subtitle">
                    {t('usage.persona.cardSubtitle')}
                  </span>
                </div>

                <div className="usage-persona__hero">
                  <div className="usage-persona__archetype">
                    <span className="usage-persona__archetype-tag">
                      {t(`usage.persona.rhythmSlots.${summary.persona.rhythm_slot}`)}
                    </span>
                    <h3 className="usage-persona__archetype-name">
                      {t(`usage.persona.archetypes.${summary.persona.archetype}.title`)}
                    </h3>
                    <p className="usage-persona__archetype-desc">
                      {t(`usage.persona.archetypes.${summary.persona.archetype}.desc`)}
                    </p>
                  </div>

                  <div className="usage-persona__traits">
                    <div className="usage-trait">
                      <span className="usage-trait__label">{t('usage.persona.peakWindow')}</span>
                      <span className="usage-trait__value">
                        {summary.persona.peak_window ?? t('common.none')}
                      </span>
                    </div>
                    <div className="usage-trait">
                      <span className="usage-trait__label">{t('usage.persona.delegation')}</span>
                      <span className="usage-trait__value">
                        {formatPct(summary.persona.delegation_ratio)}
                      </span>
                    </div>
                    <div className="usage-trait">
                      <span className="usage-trait__label">{t('usage.persona.avgPerCall')}</span>
                      <span className="usage-trait__value">
                        {t('usage.persona.avgPerCallValue', {
                          tokens: formatCompactTokens(summary.persona.avg_tokens_per_call),
                          density: summary.persona.tool_density,
                        })}
                      </span>
                    </div>
                    <div className="usage-trait">
                      <span className="usage-trait__label">{t('usage.persona.primaryModel')}</span>
                      <span className="usage-trait__value">
                        {summary.persona.primary_model ?? t('common.none')}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="usage-persona__hint">{t('usage.selfCognitionHint')}</div>
              </div>

              <div className="usage-persona__charts-grid">
                <div className="usage-persona__card">
                  <div className="usage-persona__card-header">
                    <h2 className="usage-persona__card-title">{t('usage.charts.dailyTitle')}</h2>
                    <span className="usage-persona__card-subtitle">
                      {t('usage.charts.dailySubtitle', { count: dailyPoints.length })}
                    </span>
                  </div>
                  <div className="usage-bars" role="img" aria-label={t('usage.charts.dailyTitle')}>
                    {dailyPoints.map((pt, index) => {
                      const totalPct =
                        maxDailyTokens > 0
                          ? Math.min(100, Math.round((pt.total_tokens / maxDailyTokens) * 100))
                          : 0
                      let exactHeightPct = 0
                      let estHeightPct = 0
                      if (pt.exact_tokens > 0 && pt.estimated_tokens > 0) {
                        const clampedTotal = Math.min(100, Math.max(8, totalPct))
                        const rawExact = Math.round((pt.exact_tokens / pt.total_tokens) * clampedTotal)
                        exactHeightPct = Math.min(clampedTotal - 4, Math.max(4, rawExact))
                        estHeightPct = clampedTotal - exactHeightPct
                      } else if (pt.exact_tokens > 0) {
                        exactHeightPct = Math.min(100, Math.max(4, totalPct))
                      } else if (pt.estimated_tokens > 0) {
                        estHeightPct = Math.min(100, Math.max(4, totalPct))
                      }
                      const showLabel =
                        dailyPoints.length <= 10 ||
                        index === 0 ||
                        index === dailyPoints.length - 1 ||
                        index % Math.ceil(dailyPoints.length / 6) === 0
                      return (
                        <div
                          key={pt.date}
                          className="usage-bars__col"
                          title={`${pt.date}: ${formatCompactTokens(pt.total_tokens)} (${pt.call_count})`}
                        >
                          <div className="usage-bars__track">
                            {pt.total_tokens === 0 ? (
                              <div className="usage-bars__fill is-zero" />
                            ) : (
                              <>
                                {estHeightPct > 0 && (
                                  <div
                                    className="usage-bars__fill--estimated"
                                    style={{ height: `${estHeightPct}%` }}
                                  />
                                )}
                                {exactHeightPct > 0 && (
                                  <div
                                    className="usage-bars__fill"
                                    style={{ height: `${exactHeightPct}%` }}
                                  />
                                )}
                              </>
                            )}
                          </div>
                          <span className="usage-bars__label">
                            {showLabel ? pt.date.slice(5) : ''}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </div>

                <div className="usage-persona__card">
                  <div className="usage-persona__card-header">
                    <h2 className="usage-persona__card-title">{t('usage.charts.hourlyTitle')}</h2>
                    <span className="usage-persona__card-subtitle">{summary.window.timezone}</span>
                  </div>
                  <div className="usage-bars" role="img" aria-label={t('usage.charts.hourlyTitle')}>
                    {summary.hourly_rhythm.map((pt) => {
                      const heightPct =
                        maxHourlyTokens > 0 ? Math.round((pt.total_tokens / maxHourlyTokens) * 100) : 0
                      const isPeak = summary.persona.peak_hour === pt.hour && pt.total_tokens > 0
                      return (
                        <div
                          key={pt.hour}
                          className="usage-bars__col"
                          title={`${String(pt.hour).padStart(2, '0')}:00 — ${formatCompactTokens(pt.total_tokens)} (${pt.call_count})`}
                        >
                          <div className="usage-bars__track">
                            <div
                              className={`usage-bars__fill${pt.total_tokens === 0 ? ' is-zero' : ''}${isPeak ? ' is-peak' : ''}`}
                              style={{ height: `${Math.max(4, heightPct)}%` }}
                            />
                          </div>
                          <span className="usage-bars__label">
                            {pt.hour % 3 === 0 ? String(pt.hour).padStart(2, '0') : ''}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </div>
              </div>

              <div className="usage-persona__tables-grid">
                <div className="usage-persona__card">
                  <div className="usage-persona__card-header">
                    <h2 className="usage-persona__card-title">{t('usage.tables.modelsTitle')}</h2>
                  </div>
                  <div className="trace-list__table-wrap">
                    <table className="trace-table">
                      <thead>
                        <tr>
                          <th>{t('usage.tables.colModel')}</th>
                          <th>{t('usage.tables.colCalls')}</th>
                          <th>{t('usage.tables.colTokens')}</th>
                          <th>{t('usage.tables.colPrecision')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {summary.by_model.map((row) => (
                          <tr key={`${row.provider_id ?? ''}::${row.model_id}`}>
                            <td>
                              <span className="trace-table__primary-link">{row.model_id}</span>
                              {row.provider_name && (
                                <span className="trace-table__identifier">{row.provider_name}</span>
                              )}
                              <div className="usage-share-bar">
                                <div
                                  className="usage-share-bar__fill"
                                  style={{ width: `${Math.max(2, Math.round(row.share_ratio * 100))}%` }}
                                />
                              </div>
                            </td>
                            <td className="usage-table-num">{row.call_count.toLocaleString()}</td>
                            <td className="usage-table-num">
                              {formatCompactTokens(row.total_tokens)} ({formatPct(row.share_ratio)})
                            </td>
                            <td>
                              <span
                                className={`usage-persona__badge ${
                                  row.estimated_calls > 0
                                    ? 'usage-persona__badge--estimated'
                                    : 'usage-persona__badge--exact'
                                }`}
                              >
                                {row.estimated_calls === 0
                                  ? t('usage.tables.exactTag')
                                  : row.exact_calls === 0
                                    ? t('usage.tables.estimatedTag')
                                    : t('usage.tables.mixedTag')}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="usage-persona__card">
                  <div className="usage-persona__card-header">
                    <h2 className="usage-persona__card-title">{t('usage.tables.actorsTitle')}</h2>
                  </div>
                  <div className="trace-list__table-wrap">
                    <table className="trace-table">
                      <thead>
                        <tr>
                          <th>{t('usage.tables.colActor')}</th>
                          <th>{t('usage.tables.colCalls')}</th>
                          <th>{t('usage.tables.colTools')}</th>
                          <th>{t('usage.tables.colTokens')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {summary.by_actor.map((row) => (
                          <tr key={row.actor_kind}>
                            <td>
                              <span className="trace-table__primary-link">
                                {t(`usage.actors.${row.actor_kind}`)}
                              </span>
                              <div className="usage-share-bar">
                                <div
                                  className="usage-share-bar__fill"
                                  style={{ width: `${Math.max(2, Math.round(row.share_ratio * 100))}%` }}
                                />
                              </div>
                            </td>
                            <td className="usage-table-num">{row.call_count.toLocaleString()}</td>
                            <td className="usage-table-num">{row.tool_call_count.toLocaleString()}</td>
                            <td className="usage-table-num">
                              {formatCompactTokens(row.total_tokens)} ({formatPct(row.share_ratio)})
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              </div>
            </>
          )}
        </>
      ) : null}
    </section>
  )
}
