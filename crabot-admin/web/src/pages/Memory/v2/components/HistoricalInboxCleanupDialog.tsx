import React, { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../../../components/Common/Button'
import { Modal } from '../../../../components/Common/Modal'
import {
  memoryV2Service,
  type HistoricalInboxMigrationResult,
  type HistoricalInboxPreview,
} from '../../../../services/memoryV2'

interface HistoricalInboxCleanupDialogProps {
  open: boolean
  onClose: () => void
  onMigrated: (result: HistoricalInboxMigrationResult) => void | Promise<void>
}

const TYPE_KEYS = ['fact', 'lesson', 'concept'] as const
const AGE_KEYS = [
  'within_30_days',
  'days_31_to_90',
  'days_91_to_365',
  'over_365_days',
] as const

export const HistoricalInboxCleanupDialog: React.FC<HistoricalInboxCleanupDialogProps> = ({
  open,
  onClose,
  onMigrated,
}) => {
  const { t } = useTranslation('memory')
  const [preview, setPreview] = useState<HistoricalInboxPreview | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [lastResult, setLastResult] = useState<HistoricalInboxMigrationResult | null>(null)

  useEffect(() => {
    if (!open) return
    setConfirmed(false)
    setError(null)
    setLastResult(null)
    setLoading(true)
    memoryV2Service.previewHistoricalInbox()
      .then(setPreview)
      .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : t('historyCleanup.previewFailed')))
      .finally(() => setLoading(false))
  }, [open, t])

  async function migrateNextBatch() {
    if (!confirmed || !preview || preview.estimated_move_count === 0) return
    setLoading(true)
    setError(null)
    try {
      const result = await memoryV2Service.migrateHistoricalInboxBatch(preview.selection.cutoff)
      setLastResult(result)
      setPreview(await memoryV2Service.previewHistoricalInbox(preview.selection.cutoff))
      setConfirmed(false)
      await onMigrated(result)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('historyCleanup.migrateFailed'))
    } finally {
      setLoading(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={loading ? () => {} : onClose}
      title={t('historyCleanup.title')}
      description={t('historyCleanup.description')}
      size="md"
      dismissOnBackdrop={!loading}
      dismissOnEscape={!loading}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={loading}>{t('common.close')}</Button>
          <Button
            variant="danger"
            onClick={() => { void migrateNextBatch() }}
            disabled={loading || !confirmed || !preview || preview.estimated_move_count === 0}
          >
            {loading ? t('historyCleanup.processing') : t('historyCleanup.migrateNextBatch')}
          </Button>
        </>
      }
    >
      {loading && !preview ? <div className="mem-history__loading">{t('historyCleanup.generatingPreview')}</div> : null}
      {error ? <div className="mem-history__error" role="alert">{error}</div> : null}
      {preview ? (
        <div className="mem-history">
          <div className="mem-history__summary">
            <span>{t('historyCleanup.estimatedPrefix')}</span>
            <strong>{preview.estimated_move_count}</strong>
            <span>{t('historyCleanup.estimatedSuffix')}</span>
          </div>
          <div className="mem-history__grid" aria-label={t('historyCleanup.previewAria')}>
            <div>
              <h4>{t('historyCleanup.byType')}</h4>
              {TYPE_KEYS.map((key) => (
                <p key={key}><span>{t(`types.${key}`)}</span><strong>{preview.by_type[key]}</strong></p>
              ))}
            </div>
            <div>
              <h4>{t('historyCleanup.byAge')}</h4>
              {AGE_KEYS.map((key) => (
                <p key={key}><span>{t(`historyCleanup.ages.${key}`)}</span><strong>{preview.by_age[key]}</strong></p>
              ))}
            </div>
          </div>
          {preview.estimated_move_count > 0 ? (
            <label className="mem-history__confirm">
              <input
                type="checkbox"
                checked={confirmed}
                disabled={loading}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              <span>{t('historyCleanup.confirmCheckbox')}</span>
            </label>
          ) : <p className="mem-history__empty">{t('historyCleanup.empty')}</p>}
          {lastResult ? (
            <div className="mem-history__result">
              {t('historyCleanup.resultSummary', { moved: lastResult.moved, remaining: lastResult.remaining })}
              {lastResult.failed.length > 0 ? t('historyCleanup.resultFailed', { count: lastResult.failed.length }) : ''}
            </div>
          ) : null}
        </div>
      ) : null}
    </Modal>
  )
}
