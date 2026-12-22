import React from 'react'
import type { LocalePreference } from 'crabot-client'
import { getLocalePreference, setLocalePreference, getCurrentLocale } from '../../i18n'
import { useTranslation } from 'react-i18next'

export interface LanguageSwitcherProps {
  persistRemote?: boolean
  className?: string
}

export const LanguageSwitcher: React.FC<LanguageSwitcherProps> = ({
  persistRemote = false,
  className,
}) => {
  const { i18n } = useTranslation()
  const preference = getLocalePreference()
  const effective = getCurrentLocale()

  const handleChange = (next: LocalePreference) => {
    void setLocalePreference(next, {
      persistRemote,
      userSelected: !persistRemote,
      syncDesktop: true,
    }).catch(() => {})
  }

  return (
    <div
      className={className ? `language-switcher ${className}` : 'language-switcher'}
      role="group"
      aria-label="Language"
      data-locale={i18n.language}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}
    >
      <button
        type="button"
        onClick={() => handleChange('zh-CN')}
        aria-pressed={effective === 'zh-CN'}
        style={{
          padding: '2px 8px',
          borderRadius: 6,
          border: '1px solid var(--border-color, #ccc)',
          background: effective === 'zh-CN' ? 'var(--accent-color, #4f46e5)' : 'transparent',
          color: effective === 'zh-CN' ? '#fff' : 'inherit',
          cursor: 'pointer',
          fontWeight: effective === 'zh-CN' ? 600 : 400,
        }}
        title={preference === 'auto' ? 'Auto (Chinese)' : '简体中文'} // i18n-ignore
      >
        中文 {/* i18n-ignore */}
      </button>
      <button
        type="button"
        onClick={() => handleChange('en')}
        aria-pressed={effective === 'en'}
        style={{
          padding: '2px 8px',
          borderRadius: 6,
          border: '1px solid var(--border-color, #ccc)',
          background: effective === 'en' ? 'var(--accent-color, #4f46e5)' : 'transparent',
          color: effective === 'en' ? '#fff' : 'inherit',
          cursor: 'pointer',
          fontWeight: effective === 'en' ? 600 : 400,
        }}
        title={preference === 'auto' ? 'Auto (English)' : 'English'}
      >
        EN
      </button>
    </div>
  )
}
