import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { desktopBridge, isDesktop, useDesktopState } from '../services/desktop-host'
import './DesktopGate.css'
import { DesktopDiagnosticsPanel } from './DesktopDiagnosticsPanel'
import { CrabotLogo } from './Common/CrabotLogo'

export function DesktopGate({ children }: { children: ReactNode }) {
  const { t } = useTranslation('desktop')
  const state = useDesktopState(), opened = useRef(false)
  const [stalled, setStalled] = useState(false)
  const [diagnostics, setDiagnostics] = useState(false)
  useEffect(() => {
    if (!isDesktop || state) return
    const timer = setTimeout(() => setStalled(true), 6000)
    return () => clearTimeout(timer)
  }, [state])
  if (!isDesktop) return <>{children}</>
  if (state?.phase === 'ready') opened.current = true
  const phase = state?.phase ?? (!desktopBridge || stalled ? 'error' : 'discovering')
  const busy = ['discovering', 'starting', 'stopping', 'authenticating'].includes(phase)
  return <>
    {opened.current && <div hidden={phase !== 'ready'}>{children}</div>}
    {phase !== 'ready' && <main className="desktop-status" aria-live="polite">
      <section className="desktop-status-card">
        <div className="desktop-mark" aria-hidden="true"><CrabotLogo /></div>
        <h1>{t(`gate.titles.${phase}`)}</h1>
        <p>{!desktopBridge ? t('gate.bridgeUnavailable') : stalled && !state
          ? t('gate.stateUnreadable')
          : state?.phase !== 'ready' && state?.message || t('gate.defaultMessage')}</p>
        {!busy && desktopBridge && <div className="desktop-status-actions">
          {phase !== 'migration_required' && <button onClick={() => { void desktopBridge!.startService() }}>{t('gate.startService')}</button>}
          {phase === 'error' && state?.phase === 'error' && state.code === 'CRABOT_PROCESS_IDENTITY' && (
            <button className="secondary" onClick={() => { void desktopBridge!.recoverStaleRuntime() }}>{t('gate.recoverStaleRuntime')}</button>
          )}
          <button className="secondary" onClick={() => { void desktopBridge!.reconnect() }}>{t('gate.recheckConnection')}</button>
          <button className="secondary" onClick={() => { void desktopBridge!.revealDataFolder() }}>{t('gate.openDataFolder')}</button>
          <button className="secondary" onClick={() => setDiagnostics(value => !value)}>{t('gate.diagnostics')}</button>
        </div>}
        {state && state.phase !== 'ready' && state.code && <p className="desktop-status-code">{t('gate.codeLabel', { code: state.code })}</p>}
        <p className="desktop-status-hint">{t('gate.backgroundHint')}</p>
        {diagnostics && <DesktopDiagnosticsPanel />}
      </section>
    </main>}
  </>
}
