import React from 'react'
import { useTranslation } from 'react-i18next'

export interface BatchActionBarProps {
  count: number
  onBatchDelete: () => void | Promise<void>
  onBatchEditTags: () => void
  onClear: () => void
}

export const BatchActionBar: React.FC<BatchActionBarProps> = ({
  count, onBatchDelete, onBatchEditTags, onClear,
}) => {
  const { t } = useTranslation('memory')
  if (count <= 0) return null
  return (
    <div className="mem-batch-bar">
      <span className="mem-batch-bar__count">
        {t('batch.selectedPrefix')} <b>{count}</b>{t('batch.selectedSuffix') ? ` ${t('batch.selectedSuffix')}` : ''}
      </span>
      <button
        type="button"
        className="mem-batch-bar__btn mem-batch-bar__btn--danger"
        onClick={() => void onBatchDelete()}
      >
        {t('batch.delete')}
      </button>
      <button type="button" className="mem-batch-bar__btn" onClick={onBatchEditTags}>
        {t('batch.editTags')}
      </button>
      <span className="mem-batch-bar__spacer" />
      <button type="button" className="mem-batch-bar__clear" onClick={onClear}>{t('batch.clear')}</button>
    </div>
  )
}
