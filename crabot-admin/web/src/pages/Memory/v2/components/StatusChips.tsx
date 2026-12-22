import React from 'react'
import { useTranslation } from 'react-i18next'
import type { MemoryStatus } from '../../../../services/memoryV2'

export interface StatusChipsProps {
  value: MemoryStatus
  onChange: (v: MemoryStatus) => void
}

const STATUS_VALUES: MemoryStatus[] = ['inbox', 'confirmed', 'trash']

export const StatusChips: React.FC<StatusChipsProps> = ({ value, onChange }) => {
  const { t } = useTranslation('memory')

  return (
    <div className="mem-filter-row">
      <span className="mem-filter-row__label">{t('graph.fieldStatus')}</span>
      {STATUS_VALUES.map(statusValue => {
        const active = statusValue === value
        return (
          <button
            key={statusValue}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(statusValue)}
            className={'mem-chip' + (active ? ' mem-chip--active' : '')}
          >
            {t(`status.${statusValue}`)}
          </button>
        )
      })}
    </div>
  )
}
