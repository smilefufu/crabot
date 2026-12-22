import React from 'react'
import { useTranslation } from 'react-i18next'
import type { MemoryType } from '../../../../services/memoryV2'

export interface TypeChipsProps {
  value: MemoryType | null
  onChange: (v: MemoryType | null) => void
}

const TYPE_VALUES: Array<MemoryType | null> = ['fact', 'lesson', 'concept', null]

export const TypeChips: React.FC<TypeChipsProps> = ({ value, onChange }) => {
  const { t } = useTranslation('memory')

  return (
    <div className="mem-filter-row">
      <span className="mem-filter-row__label">{t('form.type')}</span>
      {TYPE_VALUES.map(typeValue => {
        const active = typeValue === value
        return (
          <button
            key={typeValue ?? 'all'}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(typeValue)}
            className={'mem-chip' + (active ? ' mem-chip--active' : '')}
          >
            {typeValue ? t(`types.${typeValue}`) : t('common.all')}
          </button>
        )
      })}
    </div>
  )
}
