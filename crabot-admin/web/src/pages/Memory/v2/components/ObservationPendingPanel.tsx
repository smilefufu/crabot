import React, { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { memoryV2Service, type ObservationPendingItem } from '../../../../services/memoryV2'
import { Tooltip } from '../../../../components/Common/Tooltip'

function daysLeft(promotedAt: string, windowDays: number, now: Date = new Date()): number {
  const start = new Date(promotedAt).getTime()
  if (Number.isNaN(start)) return windowDays
  const elapsedDays = Math.floor((now.getTime() - start) / (24 * 60 * 60 * 1000))
  return Math.max(0, windowDays - elapsedDays)
}

export const ObservationPendingPanel: React.FC = () => {
  const { t } = useTranslation('memory')
  const [items, setItems] = useState<ObservationPendingItem[]>([])
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true); setErr('')
    try {
      const r = await memoryV2Service.getObservationPending()
      setItems(r.items ?? [])
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  async function markPass(id: string) {
    setBusyId(id)
    try { await memoryV2Service.markObservationPass(id); await refresh() }
    finally { setBusyId(null) }
  }

  async function extend(id: string) {
    setBusyId(id)
    try { await memoryV2Service.extendObservationWindow(id); await refresh() }
    finally { setBusyId(null) }
  }

  async function drop(id: string) {
    if (!confirm(t('observation.confirmDelete'))) return
    setBusyId(id)
    try { await memoryV2Service.deleteEntry(id); await refresh() }
    finally { setBusyId(null) }
  }

  if (loading) return <div className="mem-observation-panel__state">{t('common.loading')}</div>
  if (err) return <div className="mem-observation-panel__state mem-observation-panel__state--error">{err}</div>
  if (items.length === 0) return <div className="mem-observation-panel__state">{t('observation.empty')}</div>

  return (
    <div className="mem-observation-panel">
      {items.map(item => {
        const left = daysLeft(item.promoted_at, item.observation_window_days)
        const busy = busyId === item.id
        return (
          <div key={item.id} className="mem-observation-card">
            <div>
              <div className="mem-observation-card__brief">{item.brief}</div>
              <div className="mem-observation-card__meta">
                <span>{t(`types.${item.type}`, { defaultValue: item.type })}</span>
                <span aria-hidden="true">·</span>
                <span>
                  {t('observation.remainingPrefix')} <em>{left}</em>{' '}
                  {t('observation.remainingMiddle', { total: item.observation_window_days })}
                </span>
                <span aria-hidden="true">·</span>
                <Tooltip content={t('observation.passTooltip')}>
                  <span>{t('observation.passLabel')} <em>{item.observation_pass_count ?? 0}</em></span>
                </Tooltip>
                <span aria-hidden="true">·</span>
                <Tooltip content={t('observation.failTooltip')}>
                  <span>{t('observation.failLabel')} <em>{item.observation_fail_count ?? 0}</em></span>
                </Tooltip>
              </div>
            </div>
            <div className="mem-observation-card__actions">
              <button
                type="button"
                disabled={busy}
                className="mem-observation-card__btn mem-observation-card__btn--pass"
                onClick={() => markPass(item.id)}
              >{t('observation.markPass')}</button>
              <button
                type="button"
                disabled={busy}
                className="mem-observation-card__btn"
                onClick={() => extend(item.id)}
              >{t('observation.extend')}</button>
              <button
                type="button"
                disabled={busy}
                className="mem-observation-card__btn mem-observation-card__btn--drop"
                onClick={() => drop(item.id)}
              >{t('common.delete')}</button>
            </div>
          </div>
        )
      })}
    </div>
  )
}
