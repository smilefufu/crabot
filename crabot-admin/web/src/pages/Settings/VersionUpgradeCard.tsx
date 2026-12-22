import React, { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { useToast } from '../../contexts/ToastContext'
import { useSystemVersion, pollVersion } from '../../hooks/useSystemVersion'
import { versionService, type VersionState } from '../../services/version'
import { desktopBridge, isDesktop, useDesktopState } from '../../services/desktop-host'
import { formatDateTime } from '../../utils/format'

type Phase = 'idle' | 'starting' | 'upgrading' | 'restarting' | 'success' | 'failed' | 'timeout'

const POLL_INTERVAL = 3000
const TIMEOUT_MS = 5 * 60 * 1000

export const VersionUpgradeCard: React.FC = () => isDesktop ? <DesktopVersionUpgradeCard /> : <ServerVersionUpgradeCard />

const DesktopVersionUpgradeCard: React.FC = () => {
  const { t } = useTranslation('settings')
  const state = useDesktopState(), toast = useToast()
  const [opening, setOpening] = useState(false)
  const open = async () => {
    setOpening(true)
    try {
      if (!await desktopBridge?.openUpdateDialog()) throw new Error(t('versionUpgrade.desktop.openFailedRetry'))
    } catch (error) { toast.error(error instanceof Error ? error.message : t('versionUpgrade.desktop.openFailed')) }
    finally { setOpening(false) }
  }
  return <Card title={t('versionUpgrade.title')}><div className="version-card">
    <div className="version-card__row"><span className="version-card__label">{t('versionUpgrade.desktop.versionLabel')}</span><span className="version-card__value">{state?.app_version ?? t('versionUpgrade.desktop.reading')}</span></div>
    <p className="version-card__hint">{t('versionUpgrade.desktop.hint')}</p>
    <Button variant="secondary" onClick={open} disabled={opening}>{opening ? t('versionUpgrade.desktop.opening') : t('versionUpgrade.desktop.openButton')}</Button>
  </div></Card>
}

const ServerVersionUpgradeCard: React.FC = () => {
  const { t } = useTranslation('settings')
  const { state, refresh } = useSystemVersion()
  const toast = useToast()
  const [checking, setChecking] = useState(false)
  const [phase, setPhase] = useState<Phase>('idle')
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // 组件卸载时清理轮询定时器
  useEffect(() => () => {
    if (timerRef.current) clearInterval(timerRef.current)
  }, [])

  const handleCheck = () => {
    setChecking(true)
    refresh().finally(() => setChecking(false))
  }

  const startUpgradePolling = (expected: string | null) => {
    const startedAt = Date.now()
    setPhase('upgrading')
    timerRef.current = setInterval(async () => {
      if (Date.now() - startedAt > TIMEOUT_MS) {
        clearInterval(timerRef.current!)
        timerRef.current = null
        setPhase('timeout')
        return
      }
      try {
        const fresh: VersionState = await pollVersion()
        if (fresh.last_upgrade?.phase === 'failed') {
          clearInterval(timerRef.current!)
          timerRef.current = null
          setPhase('failed')
          return
        }
        // 接口恢复且版本已变 → 成功
        if (
          fresh.last_upgrade?.phase === 'done' ||
          (expected && fresh.current_version === expected)
        ) {
          clearInterval(timerRef.current!)
          timerRef.current = null
          setPhase('success')
          toast.success(t('versionUpgrade.server.upgradeDoneToast'))
        }
      } catch {
        // 请求失败 = MM 正在重启，标记 restarting 继续轮询
        setPhase('restarting')
      }
    }, POLL_INTERVAL)
  }

  const handleUpgrade = async () => {
    setPhase('starting')
    try {
      await versionService.startUpgrade()
      startUpgradePolling(state?.latest_version ?? null)
    } catch (err) {
      setPhase('idle')
      toast.error(err instanceof Error ? err.message : t('versionUpgrade.server.startFailed'))
    }
  }

  if (!state) {
    return <Card title={t('versionUpgrade.title')}><p className="settings-card__hint">{t('versionUpgrade.loading')}</p></Card>
  }

  const blockers = state.source_blockers ?? []
  const isSystem = state.deploy_mode === 'system'
  const inProgress = phase === 'starting' || phase === 'upgrading' || phase === 'restarting'
  const canUpgrade =
    !isSystem &&
    state.upgrade_available &&
    !(state.install_kind === 'source' && blockers.length > 0)

  return (
    <Card title={t('versionUpgrade.title')}>
      <div className="version-card">
        <div className="version-card__badges">
          <span className="version-card__badge">{state.deploy_mode === 'user' ? t('versionUpgrade.server.deployModeUser') : t('versionUpgrade.server.deployModeSystem')}</span>
          <span className="version-card__badge">{state.install_kind === 'source' ? t('versionUpgrade.server.installKindSource') : t('versionUpgrade.server.installKindRelease')}</span>
        </div>
        <div className="version-card__row">
          <span className="version-card__label">{t('versionUpgrade.server.currentVersion')}</span>
          <span className="version-card__value">{state.current_version ?? t('versionUpgrade.server.unknown')}</span>
        </div>
        <div className="version-card__row">
          <span className="version-card__label">{t('versionUpgrade.server.latestVersion')}</span>
          <span className="version-card__value">
            {state.latest_version ?? t('versionUpgrade.server.unknown')}
            {state.upgrade_available && <span className="version-card__tag">{t('versionUpgrade.server.updateAvailable')}</span>}
          </span>
        </div>
        {state.last_checked && (
          <div className="version-card__hint">
            {t('versionUpgrade.server.lastChecked', { time: formatDateTime(state.last_checked) })}
          </div>
        )}
        {state.error && <div className="version-card__error">{t('versionUpgrade.server.checkError', { error: state.error })}</div>}

        {!isSystem && state.install_kind === 'source' && blockers.length > 0 && (
          <div className="version-card__warning">
            {t('versionUpgrade.server.sourceBlocked', { blockers: blockers.join(t('versionUpgrade.server.sourceBlockerSeparator')) })}<code>git pull && ./dev.sh</code>{t('versionUpgrade.server.sourceBlockedSuffix')}
          </div>
        )}

        {inProgress && (
          <div className="version-card__progress">
            {phase === 'restarting' ? t('versionUpgrade.server.restarting') : t('versionUpgrade.server.upgrading')}
          </div>
        )}
        {phase === 'success' && <div className="version-card__ok">{t('versionUpgrade.server.success')}</div>}
        {phase === 'failed' && (
          <div className="version-card__error">{t('versionUpgrade.server.failedPrefix')}<code>crabot status</code>{t('versionUpgrade.server.failedSuffix')}</div>
        )}
        {phase === 'timeout' && (
          <div className="version-card__error">{t('versionUpgrade.server.timeoutPrefix')}<code>crabot status</code>{t('versionUpgrade.server.timeoutSuffix')}</div>
        )}

        {!isSystem && state.install_kind === 'source' && state.upgrade_available && (state.source_blockers?.length ?? 0) === 0 && (
          <div className="version-card__hint">{t('versionUpgrade.server.sourcePullHint')}</div>
        )}

        <div className="version-card__actions">
          <Button variant="secondary" onClick={handleCheck} disabled={checking || inProgress}>
            {checking ? t('versionUpgrade.server.checking') : t('versionUpgrade.server.checkButton')}
          </Button>
          {isSystem ? (
            <span className="version-card__sysnote">
              {t('versionUpgrade.server.systemNotePrefix')}<code>sudo crabot upgrade</code>
            </span>
          ) : (
            <Button
              variant="primary"
              onClick={handleUpgrade}
              disabled={!canUpgrade || inProgress}
            >
              {inProgress ? t('versionUpgrade.server.upgrading') : t('versionUpgrade.server.upgradeButton')}
            </Button>
          )}
        </div>
      </div>
    </Card>
  )
}
