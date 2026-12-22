import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { LocalePreference } from 'crabot-client'
import { Card } from '../../components/Common/Card'
import { useToast } from '../../contexts/ToastContext'
import { getLocalePreference, setLocalePreference } from '../../i18n'

export const LanguageSettingsCard: React.FC = () => {
  const { t } = useTranslation('settings')
  const toast = useToast()
  const [preference, setPreference] = useState<LocalePreference>(() => getLocalePreference())
  const [saving, setSaving] = useState(false)

  const handleSelect = async (next: LocalePreference) => {
    const previous = preference
    setPreference(next)
    setSaving(true)
    try {
      await setLocalePreference(next, { persistRemote: true, syncDesktop: true })
      toast.success(t('language.saved'))
    } catch {
      setPreference(previous)
      await setLocalePreference(previous, { persistRemote: false, syncDesktop: false }).catch(() => {})
      toast.error(t('language.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Card title={t('language.title')} className="settings-card">
      <p className="settings-card__hint">{t('language.description')}</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 8 }}>
        {(['auto', 'zh-CN', 'en'] as const).map(option => (
          <label
            key={option}
            className="browser-settings__option"
            style={{ minWidth: 160, margin: 0, cursor: saving ? 'wait' : 'pointer' }}
          >
            <input
              type="radio"
              name="crabot_locale"
              value={option}
              checked={preference === option}
              disabled={saving}
              onChange={() => { void handleSelect(option) }}
            />
            <span className="browser-settings__option-title">
              {option === 'auto' ? t('language.auto') : option === 'zh-CN' ? t('language.zhCN') : t('language.en')}
            </span>
          </label>
        ))}
      </div>
    </Card>
  )
}
