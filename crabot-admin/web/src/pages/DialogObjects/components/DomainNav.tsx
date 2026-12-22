import React from 'react'
import { useTranslation } from 'react-i18next'

export type DialogDomain = 'friends' | 'privatePool' | 'groups'

const DOMAIN_KEYS: Array<{ key: DialogDomain; labelKey: string }> = [
  { key: 'friends', labelKey: 'domain.friends' },
  { key: 'privatePool', labelKey: 'domain.privatePool' },
  { key: 'groups', labelKey: 'domain.groups' },
]

interface DomainNavProps {
  activeDomain: DialogDomain
  onChange: (domain: DialogDomain) => void
  counts?: Partial<Record<DialogDomain, number>>
}

export const DomainNav: React.FC<DomainNavProps> = ({ activeDomain, onChange, counts }) => {
  const { t } = useTranslation('social')
  return (
    <div className="dlg-domain-switch" role="tablist" aria-label={t('domain.ariaLabel')}>
      {DOMAIN_KEYS.map((option) => {
        const active = option.key === activeDomain
        const count = counts?.[option.key]
        return (
          <button
            key={option.key}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(option.key)}
            className={`dlg-domain-switch__btn${active ? ' is-active' : ''}`}
          >
            {t(option.labelKey)}
            {typeof count === 'number' && (
              <span className="dlg-domain-switch__count">{count}</span>
            )}
          </button>
        )
      })}
    </div>
  )
}
