import React, { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Card } from '../../components/Common/Card'
import { Button } from '../../components/Common/Button'
import { useToast } from '../../contexts/ToastContext'
import { computerUseService, desktopCheckErrorText, desktopErrorText, desktopStatusText, setupRunning, type ComputerUseSetupStatus } from '../../services/computerUse'
import { formatDateTime } from '../../utils/format'
import './ComputerUseSetupCard.css'

const platformText: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }

export const ComputerUseSetupCard: React.FC = () => {
  const { t } = useTranslation('settings')
  const [status, setStatus] = useState<ComputerUseSetupStatus | null>(null)
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [checkTimedOut, setCheckTimedOut] = useState(false)
  const [checkRound, setCheckRound] = useState(0)
  const alive = useRef(true)
  const sequence = useRef(0)
  const polling = useRef(false)
  const setupId = useRef<string | undefined>(undefined)
  const toast = useToast()

  const accept = (value: ComputerUseSetupStatus, serial: number) => {
    if (!alive.current) {
      if (setupRunning(value)) void computerUseService.cancel(value.setup!.setup_id).catch(() => {})
      return
    }
    if (serial !== sequence.current) return
    setStatus(value)
    setupId.current = setupRunning(value) ? value.setup!.setup_id : undefined
    setError(undefined)
  }
  const check = async () => {
    if (polling.current) return
    polling.current = true
    const serial = ++sequence.current
    try { accept(await computerUseService.status(), serial) }
    catch (failure) { if (alive.current && serial === sequence.current) setError(desktopErrorText(failure instanceof Error ? failure.message : undefined)) }
    finally { polling.current = false }
  }
  useEffect(() => {
    alive.current = true
    void check()
    if (window.location.hash === '#computer-use') document.getElementById('computer-use')?.scrollIntoView?.()
    const exit = () => { if (setupId.current) void computerUseService.cancel(setupId.current, true).catch(() => {}) }
    window.addEventListener('pagehide', exit)
    return () => {
      window.removeEventListener('pagehide', exit)
      alive.current = false
      if (setupId.current) void computerUseService.cancel(setupId.current).catch(() => {})
    }
  }, [])
  const running = setupRunning(status)
  const checking = status?.runtime.reason === 'COMPUTER_USE_DIAGNOSTICS_PENDING'
  useEffect(() => {
    if (!running && !checking) return
    setCheckTimedOut(false)
    const deadline = Date.now() + 10000
    const timer = setInterval(() => {
      if (!running && Date.now() >= deadline) { clearInterval(timer); setCheckTimedOut(true); return }
      void check()
    }, 2000)
    return () => clearInterval(timer)
  }, [running, checking, checkRound])

  const start = async () => {
    setOpen(true); setLoading(true); setCheckTimedOut(false)
    const serial = ++sequence.current
    try { accept(await computerUseService.start(), serial) }
    catch (failure) { if (alive.current) setError(desktopErrorText(failure instanceof Error ? failure.message : undefined)) }
    finally { if (alive.current) setLoading(false) }
  }
  const close = async () => {
    setOpen(false)
    const id = setupId.current
    if (!id) return
    setLoading(true)
    const serial = ++sequence.current
    try { accept(await computerUseService.cancel(id), serial) }
    catch (failure) { if (alive.current) setError(desktopErrorText(failure instanceof Error ? failure.message : undefined)) }
    finally { if (alive.current) setLoading(false) }
  }

  const needsManagedDesktop = status?.reason === 'COMPUTER_USE_MANAGED_DESKTOP_REQUIRED'
  const blocked = needsManagedDesktop || !status?.enabled || !status.standard || status.host.session !== 'active' || status.runtime.state === 'quarantined'
  const failedCheck = status?.runtime.checks?.find(check => check.status === 'fail')
  const detail = error ?? (checkTimedOut ? t('computerUse.checkTimedOut') : undefined)
    ?? desktopErrorText(status?.setup?.reason ?? status?.reason ?? status?.runtime.reason ?? status?.capture.reason)
    ?? (failedCheck ? desktopCheckErrorText(failedCheck) : undefined)
  const nativeCheck = (name: string) => {
    const check = status?.runtime.checks?.find(item => item.name === name)
    return check?.status === 'pass'
      ? t('computerUse.nativeCheck.pass')
      : check?.status === 'fail'
        ? t('computerUse.nativeCheck.fail')
        : check?.status === 'skip'
          ? t('computerUse.nativeCheck.skip')
          : t('computerUse.nativeCheck.unknown')
  }
  const permissionLabel = (key: 'granted' | 'missing' | 'unknown' | 'not_applicable') => t(`computerUse.permission.${key}`)
  const captureLabel = (value: ComputerUseSetupStatus['capture']['status']) => value === 'verified'
    ? t('computerUse.capture.verified')
    : value === 'failed'
      ? t('computerUse.capture.failed')
      : t('computerUse.capture.pending')
  return (
    <Card title={t('computerUse.title')} className="settings-card">
      <section id="computer-use" className="computer-use-setup" aria-label={t('computerUse.ariaLabel')}>
        {!needsManagedDesktop && <p className="settings-card__hint">{t('computerUse.intro')}</p>}
        <p role="status">{status ? `${status.enabled ? t('computerUse.enabledPrefix') : ''}${desktopStatusText(status)}` : t('computerUse.loadingStatus')}</p>
        {status && !needsManagedDesktop && <p className="settings-card__hint">{t('computerUse.targetHost', { hostname: status.host.hostname, platform: platformText[status.host.platform] ?? status.host.platform })}</p>}
        <div className="browser-settings__actions">
          <Button onClick={start} disabled={blocked || loading || running}>{running ? t('computerUse.settingUp') : t('computerUse.setupButton')}</Button>
          <Button variant="secondary" onClick={() => { setCheckTimedOut(false); setCheckRound(round => round + 1); void check() }} disabled={loading}>{t('computerUse.recheck')}</Button>
          {open && <Button variant="secondary" onClick={close} disabled={loading}>{running ? t('computerUse.cancelSetup') : t('computerUse.collapse')}</Button>}
        </div>
        {!status?.enabled && status && <p><Link to="/mcp-servers">{t('computerUse.manageToggle')}</Link></p>}
        {detail && <p role="alert" className="settings-card__hint">{detail}</p>}
        {checking && status?.runtime.checks_at && <p className="settings-card__hint">{t('computerUse.previousCheckNote', { time: formatDateTime(status.runtime.checks_at) })}</p>}
        {open && status && !needsManagedDesktop && (
          <div className="computer-use-setup__steps">
            {status.host.platform === 'darwin' ? <>
              <p>{t('computerUse.darwin.intro')}</p>
              <div className="computer-use-setup__step"><strong>{t('computerUse.darwin.accessibilityTitle')}</strong><span>{permissionLabel(status.permissions.accessibility)}</span><p>{t('computerUse.darwin.accessibilityDesc')}</p></div>
              <div className="computer-use-setup__step"><strong>{t('computerUse.darwin.screenRecordingTitle')}</strong><span>{permissionLabel(status.permissions.screen_recording)}</span><p>{t('computerUse.darwin.screenRecordingDesc')}</p></div>
              <div className="computer-use-setup__step"><strong>{t('computerUse.darwin.captureTitle')}</strong><span>{captureLabel(status.capture.status)}</span><p>{t('computerUse.darwin.captureDesc')}</p></div>
            </> : <>
              <p>{status.host.platform === 'win32' ? t('computerUse.other.win32Intro') : t('computerUse.other.linuxIntro')}</p>
              <div className="computer-use-setup__step"><strong>{t('computerUse.other.graphicalSession')}</strong><span>{status.host.session === 'active' ? t('computerUse.other.sessionDetected') : t('computerUse.other.sessionUnknown')}</span></div>
              <div className="computer-use-setup__step"><strong>{t('computerUse.other.nativeAx')}</strong><span>{nativeCheck('ax_capability')}</span>
                {status.runtime.checks?.filter(check => check.name === 'ax_capability' && check.status === 'fail').map(check => <p key={check.name}>{desktopCheckErrorText(check)}</p>)}
              </div>
              <div className="computer-use-setup__step"><strong>{t('computerUse.other.captureTitle')}</strong><span>{captureLabel(status.capture.status)}</span></div>
            </>}
            {running && <p>{t('computerUse.autoRechecking')}</p>}
            {status.setup?.phase === 'ready' && <p>{t('computerUse.readyHint')}</p>}
            {status.host.platform === 'darwin' && status.app_path && <details>
              <summary>{t('computerUse.darwin.missingSummary')}</summary>
              <p>{t('computerUse.darwin.missingDesc')}</p>
              <div className="browser-settings__actions">
                <Button variant="secondary" onClick={() => { void computerUseService.reveal().catch(() => toast.error(t('computerUse.darwin.revealFailed'))) }}>{t('computerUse.darwin.revealButton')}</Button>
                <Button variant="secondary" onClick={() => { if (!navigator.clipboard) { toast.error(t('computerUse.darwin.copyPathFailed')); return }; void navigator.clipboard.writeText(status.app_path!).then(() => toast.success(t('computerUse.darwin.copyPathSuccess'))).catch(() => toast.error(t('computerUse.darwin.copyPathFailed'))) }}>{t('computerUse.darwin.copyPathButton')}</Button>
              </div>
              <code className="computer-use-setup__path">{status.app_path}</code>
            </details>}
          </div>
        )}
      </section>
    </Card>
  )
}
