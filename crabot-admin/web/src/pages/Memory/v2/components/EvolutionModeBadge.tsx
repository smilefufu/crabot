import React from 'react'
import { useTranslation } from 'react-i18next'
import type { EvolutionMode } from '../../../../services/memoryV2'

export interface EvolutionModeBadgeProps {
  mode: EvolutionMode
  onClick: () => void
}

const MODE_CLASS: Record<EvolutionMode, string> = {
  balanced: 'mem-evo-badge--balanced',
  innovate: 'mem-evo-badge--innovate',
  harden: 'mem-evo-badge--harden',
  'repair-only': 'mem-evo-badge--repair',
}

export const EvolutionModeBadge: React.FC<EvolutionModeBadgeProps> = ({ mode, onClick }) => {
  const { t } = useTranslation('memory')

  return (
    <button
      type="button"
      onClick={onClick}
      className={`mem-evo-badge ${MODE_CLASS[mode]}`}
    >
      {t('evolution.badge', { mode: t(`evolution.modes.${mode}.label`) })}
    </button>
  )
}
