import React from 'react'
import { useTranslation } from 'react-i18next'

export type SearchMode = 'keyword' | 'semantic'

export interface SearchBoxProps {
  value: string
  mode: SearchMode
  onChange: (v: string) => void
  onModeChange: (m: SearchMode) => void
}

export const SearchBox: React.FC<SearchBoxProps> = ({ value, mode, onChange, onModeChange }) => {
  const { t } = useTranslation('memory')

  return (
    <div className="mem-search">
      <input
        type="text"
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={t('search.placeholder')}
        className="mem-search__input"
      />
      <div className="mem-search-toggle">
        <button
          type="button"
          aria-pressed={mode === 'keyword'}
          onClick={() => onModeChange('keyword')}
          className={'mem-search-toggle__btn' + (mode === 'keyword' ? ' mem-search-toggle__btn--active' : '')}
        >
          {t('search.keyword')}
        </button>
        <button
          type="button"
          aria-pressed={mode === 'semantic'}
          onClick={() => onModeChange('semantic')}
          className={'mem-search-toggle__btn' + (mode === 'semantic' ? ' mem-search-toggle__btn--active' : '')}
        >
          {t('search.semantic')}
        </button>
      </div>
    </div>
  )
}
