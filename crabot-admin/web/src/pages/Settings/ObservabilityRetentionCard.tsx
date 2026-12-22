import React, { useState, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { useToast } from '../../contexts/ToastContext'
import { providerService } from '../../services/provider'

const DEFAULT_DAYS = 7

export const ObservabilityRetentionCard: React.FC = () => {
  const { t } = useTranslation('settings')
  const [days, setDays] = useState(String(DEFAULT_DAYS))
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const toast = useToast()

  useEffect(() => {
    providerService.getGlobalConfig()
      .then((cfg) => {
        setDays(String(cfg.observability_retention_days ?? DEFAULT_DAYS))
      })
      .catch(() => {
        toast.error(t('observabilityRetention.loadFailed'))
      })
      .finally(() => setLoading(false))
  }, [toast, t])

  const parsed = Number.parseInt(days, 10)
  const valid = Number.isFinite(parsed) && parsed >= 1 && parsed <= 365

  const handleSave = () => {
    if (!valid) return
    setSaving(true)
    // 服务端是合并语义；只发本字段，避免覆盖同页其它卡片刚保存的全局配置。
    providerService.updateGlobalConfig({ observability_retention_days: parsed })
      .then((updated) => {
        setDays(String(updated.observability_retention_days ?? DEFAULT_DAYS))
        toast.success(t('observabilityRetention.saved'))
      })
      .catch(() => {
        toast.error(t('observabilityRetention.saveFailed'))
      })
      .finally(() => setSaving(false))
  }

  if (loading) {
    return (
      <Card title={t('observabilityRetention.title')}>
        <p className="settings-card__hint">{t('observabilityRetention.loading')}</p>
      </Card>
    )
  }

  return (
    <Card title={t('observabilityRetention.title')}>
      <div className="public-base-url">
        <p className="settings-card__hint">
          {t('observabilityRetention.description', { defaultDays: DEFAULT_DAYS })}
        </p>
        <div className="public-base-url__row">
          <input
            type="number"
            min={1}
            max={365}
            className="input public-base-url__input"
            value={days}
            onChange={(e) => setDays(e.target.value)}
            aria-label={t('observabilityRetention.inputAria')}
          />
          <span className="settings-card__hint">{t('observabilityRetention.unitDays')}</span>
          <Button onClick={handleSave} disabled={saving || !valid}>
            {saving ? t('observabilityRetention.saving') : t('observabilityRetention.save')}
          </Button>
        </div>
      </div>
    </Card>
  )
}
