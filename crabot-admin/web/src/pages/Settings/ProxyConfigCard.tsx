import React, { useState, useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { useToast } from '../../contexts/ToastContext'
import { proxyService, type ProxyConfig } from '../../services/proxy'

type ProxyMode = ProxyConfig['mode']

const MODE_VALUES: ReadonlyArray<ProxyMode> = ['system', 'custom', 'none']

export const ProxyConfigCard: React.FC = () => {
  const { t } = useTranslation('settings')
  const [mode, setMode] = useState<ProxyMode>('system')
  const [customUrl, setCustomUrl] = useState('')
  const [systemProxyUrl, setSystemProxyUrl] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const toast = useToast()

  useEffect(() => {
    proxyService.getConfig()
      .then(({ config, system_proxy_url }) => {
        setMode(config.mode)
        setCustomUrl(config.custom_url ?? '')
        setSystemProxyUrl(system_proxy_url)
      })
      .catch(() => {
        toast.error(t('proxy.loadFailed'))
      })
      .finally(() => setLoading(false))
  }, [toast, t])

  const handleSave = () => {
    if (mode === 'custom' && !customUrl.trim()) {
      toast.error(t('proxy.missingUrl'))
      return
    }
    if (mode === 'custom' && !/^(https?|socks5):\/\/.+/.test(customUrl.trim())) {
      toast.error(t('proxy.invalidUrl'))
      return
    }

    setSaving(true)
    const config: ProxyConfig = {
      mode,
      ...(mode === 'custom' ? { custom_url: customUrl.trim() } : {}),
    }

    proxyService.updateConfig(config)
      .then(async () => {
        toast.success(t('proxy.saved'))
        if (config.mode !== 'system') { setSystemProxyUrl(null); return }
        try {
          const current = await proxyService.getConfig()
          setSystemProxyUrl(current.system_proxy_url)
        } catch {
          setSystemProxyUrl(null)
          toast.error(t('proxy.detectFailed'))
        }
      })
      .catch(() => {
        toast.error(t('proxy.updateFailed'))
      })
      .finally(() => setSaving(false))
  }

  if (loading) {
    return (
      <Card title={t('proxy.title')}>
        <p className="proxy-config__status">{t('proxy.loading')}</p>
      </Card>
    )
  }

  return (
    <Card title={t('proxy.title')}>
      <div className="proxy-config" role="radiogroup" aria-label={t('proxy.modeAria')}>
        {MODE_VALUES.map((modeValue) => (
          <React.Fragment key={modeValue}>
            <label className={`proxy-config__option${mode === modeValue ? ' proxy-config__option--active' : ''}`}>
              <input
                type="radio"
                name="proxy_mode"
                value={modeValue}
                checked={mode === modeValue}
                onChange={() => setMode(modeValue)}
                className="proxy-config__radio"
              />
              <div className="proxy-config__option-body">
                <div className="proxy-config__option-title">{t(`proxy.modes.${modeValue}.title`)}</div>
                <div className="proxy-config__option-hint">{t(`proxy.modes.${modeValue}.hint`)}</div>
              </div>
            </label>

            {modeValue === 'system' && mode === 'system' && (
              <div className="proxy-config__detail">
                {systemProxyUrl
                  ? <>{t('proxy.currentSystemProxy')}<code>{systemProxyUrl}</code></>
                  : t('proxy.noSystemProxy')}
                <p>{t('proxy.systemProxyNote1')}</p>
                <p>{t('proxy.systemProxyNote2')}</p>
              </div>
            )}

            {modeValue === 'custom' && mode === 'custom' && (
              <div className="proxy-config__detail">
                <input
                  type="text"
                  className="input proxy-config__input"
                  value={customUrl}
                  onChange={(e) => setCustomUrl(e.target.value)}
                  placeholder="http://127.0.0.1:7890"
                  aria-label={t('proxy.customInputAria')}
                />
              </div>
            )}
          </React.Fragment>
        ))}

        <div className="proxy-config__actions">
          <Button onClick={handleSave} disabled={saving}>
            {saving ? t('proxy.saving') : t('proxy.save')}
          </Button>
        </div>
      </div>
    </Card>
  )
}
