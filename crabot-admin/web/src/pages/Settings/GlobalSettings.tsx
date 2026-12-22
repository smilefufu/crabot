import React, { useState, useEffect, useCallback } from 'react'
import { useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { Loading } from '../../components/Common/Loading'
import { useToast } from '../../contexts/ToastContext'
import { api } from '../../services/api'
import { browserService } from '../../services/browser'
import { ObservabilityRetentionCard } from './ObservabilityRetentionCard'
import { ProxyConfigCard } from './ProxyConfigCard'
import { PublicBaseUrlCard } from './PublicBaseUrlCard'
import { VersionUpgradeCard } from './VersionUpgradeCard'
import { ComputerUseSetupCard } from './ComputerUseSetupCard'
import { ExecutionProtectionCard } from './ExecutionProtectionCard'
import { LanguageSettingsCard } from './LanguageSettingsCard'
import { EXECUTION_PROTECTION_SECTION } from '../../components/Layout/ExecutionProtectionNotice'

interface ConfigStatus {
  configured: boolean
  missing: string[]
  warnings: string[]
}

interface BrowserState {
  profile_mode: string
  cdp_port: number
  is_running: boolean
}

export const GlobalSettings: React.FC = () => {
  const { t } = useTranslation('settings')
  const [status, setStatus] = useState<ConfigStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [browser, setBrowser] = useState<BrowserState | null>(null)
  const [browserLoading, setBrowserLoading] = useState(true)
  const [browserActionLoading, setBrowserActionLoading] = useState(false)
  const toast = useToast()
  const { hash, key } = useLocation()

  useEffect(() => {
    if (!loading && hash === '#' + EXECUTION_PROTECTION_SECTION) {
      document.getElementById(EXECUTION_PROTECTION_SECTION)?.scrollIntoView?.()
    }
  }, [loading, hash, key])

  useEffect(() => {
    api.get<ConfigStatus>('/config/status')
      .then(setStatus)
      .catch(() => {})
      .finally(() => setLoading(false))
  }, [])

  const loadBrowserConfig = useCallback(() => {
    setBrowserLoading(true)
    browserService.getConfig()
      .then(setBrowser)
      .catch(() => {
        toast.error(t('global.browser.loadFailed'))
      })
      .finally(() => setBrowserLoading(false))
  }, [toast, t])

  useEffect(() => {
    loadBrowserConfig()
  }, [loadBrowserConfig])

  const handleProfileModeChange = (mode: string) => {
    if (!browser) return
    setBrowser({ ...browser, profile_mode: mode })
    browserService.updateConfig({ profile_mode: mode })
      .then(() => {
        toast.success(t('global.browser.profileModeUpdated'))
      })
      .catch(() => {
        toast.error(t('global.browser.updateFailed'))
        loadBrowserConfig()
      })
  }

  const handleBrowserStart = () => {
    setBrowserActionLoading(true)
    browserService.start()
      .then(() => {
        toast.success(t('global.browser.started'))
        loadBrowserConfig()
      })
      .catch(() => {
        toast.error(t('global.browser.startFailed'))
      })
      .finally(() => setBrowserActionLoading(false))
  }

  const handleBrowserStop = () => {
    setBrowserActionLoading(true)
    browserService.stop()
      .then(() => {
        toast.success(t('global.browser.stopped'))
        loadBrowserConfig()
      })
      .catch(() => {
        toast.error(t('global.browser.stopFailed'))
      })
      .finally(() => setBrowserActionLoading(false))
  }

  if (loading) return <MainLayout><Loading /></MainLayout>

  return (
    <MainLayout>
      <header className="settings-page__header">
        <h1 className="settings-page__title">{t('global.title')}</h1>
        <p className="settings-page__subtitle">{t('global.subtitle')}</p>
      </header>

      <LanguageSettingsCard />

      {status && !status.configured && (
        <Card variant="outlined" className="settings-warning-card">
          <div className="settings-warning__title">{t('global.checklistTitle')}</div>
          <ul className="settings-warning__list">
            {(status.missing ?? []).map(msg => (
              <li key={msg} className="settings-warning__item settings-warning__item--error">
                ❌ {msg}
              </li>
            ))}
            {(status.warnings ?? []).map(msg => (
              <li key={msg} className="settings-warning__item settings-warning__item--warn">
                ⚠️ {msg}
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card className="settings-card">
        <p className="settings-card__hint">
          {t('global.defaultModelMovedHint')}
        </p>
      </Card>

      <section id={EXECUTION_PROTECTION_SECTION} aria-label={t('global.executionProtectionAria')}><ExecutionProtectionCard /></section>
      <ComputerUseSetupCard />

      <Card title={t('global.browser.title')} className="settings-card">
        {browserLoading ? (
          <Loading />
        ) : browser ? (
          <div className="browser-settings">
            <fieldset className="browser-settings__group">
              <legend className="browser-settings__group-title">{t('global.browser.profileModeLegend')}</legend>

              <label className="browser-settings__option">
                <input
                  type="radio"
                  name="profile_mode"
                  value="isolated"
                  checked={browser.profile_mode === 'isolated'}
                  onChange={() => handleProfileModeChange('isolated')}
                />
                <div className="browser-settings__option-body">
                  <div className="browser-settings__option-title">{t('global.browser.isolatedTitle')}</div>
                  <div className="browser-settings__option-hint">
                    {t('global.browser.isolatedHint')}
                  </div>
                </div>
              </label>

              <label className="browser-settings__option">
                <input
                  type="radio"
                  name="profile_mode"
                  value="user"
                  checked={browser.profile_mode === 'user'}
                  onChange={() => handleProfileModeChange('user')}
                />
                <div className="browser-settings__option-body">
                  <div className="browser-settings__option-title">{t('global.browser.userTitle')}</div>
                  <div className="browser-settings__option-hint">
                    {t('global.browser.userHint')}
                  </div>
                </div>
              </label>

              {browser.profile_mode === 'user' && (
                <div className="browser-settings__warning" role="alert">
                  {t('global.browser.userWarning')}
                </div>
              )}
            </fieldset>

            <div className="browser-settings__status-row">
              <div className="browser-settings__status">
                <span
                  className={`browser-settings__dot${browser.is_running ? ' browser-settings__dot--running' : ''}`}
                  aria-hidden="true"
                />
                <span>
                  {browser.is_running
                    ? t('global.browser.runningStatus', { port: browser.cdp_port })
                    : t('global.browser.stoppedStatus')}
                </span>
              </div>

              <div className="browser-settings__actions">
                {browser.is_running ? (
                  <Button
                    variant="danger"
                    onClick={handleBrowserStop}
                    disabled={browserActionLoading}
                  >
                    {browserActionLoading ? t('global.browser.stopping') : t('global.browser.stop')}
                  </Button>
                ) : (
                  <Button
                    variant="success"
                    onClick={handleBrowserStart}
                    disabled={browserActionLoading}
                  >
                    {browserActionLoading ? t('global.browser.starting') : t('global.browser.start')}
                  </Button>
                )}
              </div>
            </div>
          </div>
        ) : (
          <p className="settings-card__hint">{t('global.browser.loadUnavailable')}</p>
        )}
      </Card>

      <div className="settings-card">
        <PublicBaseUrlCard />
      </div>

      <div className="settings-card">
        <ObservabilityRetentionCard />
      </div>

      <div className="settings-card">
        <ProxyConfigCard />
      </div>

      <div className="settings-card">
        <VersionUpgradeCard />
      </div>
    </MainLayout>
  )
}
