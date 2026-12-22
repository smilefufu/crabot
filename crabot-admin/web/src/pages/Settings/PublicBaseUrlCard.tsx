import React, { useState, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { useToast } from '../../contexts/ToastContext'
import { providerService } from '../../services/provider'
import type { GlobalModelConfig } from '../../types'

export const PublicBaseUrlCard: React.FC = () => {
  const { t } = useTranslation('settings')
  const [config, setConfig] = useState<GlobalModelConfig>({})
  const [publicBaseUrl, setPublicBaseUrl] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [filledFromCurrent, setFilledFromCurrent] = useState(false)
  const toast = useToast()

  useEffect(() => {
    providerService.getGlobalConfig()
      .then((cfg) => {
        setConfig(cfg)
        setPublicBaseUrl(cfg.public_base_url ?? '')
      })
      .catch(() => {
        toast.error(t('publicBaseUrl.loadFailed'))
      })
      .finally(() => setLoading(false))
  }, [toast, t])

  const handleReadCurrent = () => {
    setPublicBaseUrl(window.location.origin)
    setFilledFromCurrent(true)
  }

  const handleSave = () => {
    setSaving(true)
    const trimmed = publicBaseUrl.trim()
    providerService.updateGlobalConfig({
      ...config,
      public_base_url: trimmed || undefined,
    })
      .then((updated) => {
        setConfig(updated)
        setPublicBaseUrl(updated.public_base_url ?? '')
        toast.success(t('publicBaseUrl.saved'))
      })
      .catch(() => {
        toast.error(t('publicBaseUrl.saveFailed'))
      })
      .finally(() => setSaving(false))
  }

  if (loading) {
    return (
      <Card title={t('publicBaseUrl.title')}>
        <p className="settings-card__hint">{t('publicBaseUrl.loading')}</p>
      </Card>
    )
  }

  return (
    <Card title={t('publicBaseUrl.title')}>
      <div className="public-base-url">
        <p className="settings-card__hint">
          {t('publicBaseUrl.description')}
        </p>

        <div className="public-base-url__row">
          <input
            type="text"
            className="input public-base-url__input"
            value={publicBaseUrl}
            onChange={(e) => {
              setPublicBaseUrl(e.target.value)
              setFilledFromCurrent(false)
            }}
            placeholder="https://your-host.example.com"
            aria-label={t('publicBaseUrl.inputAria')}
          />
          <Button
            variant="secondary"
            onClick={handleReadCurrent}
            disabled={saving}
          >
            {t('publicBaseUrl.readCurrent')}
          </Button>
        </div>

        {filledFromCurrent && (
          <p className="public-base-url__warning" role="note">
            {t('publicBaseUrl.filledWarning')}
          </p>
        )}

        <div className="public-base-url__actions">
          <Button onClick={handleSave} disabled={saving}>
            {saving ? t('publicBaseUrl.saving') : t('publicBaseUrl.save')}
          </Button>
        </div>
      </div>
    </Card>
  )
}
