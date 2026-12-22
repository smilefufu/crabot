import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { DesktopDiagnostics } from 'crabot-client'
import { desktopBridge } from '../services/desktop-host'
import { Button } from './Common/Button'
import './DesktopDiagnosticsPanel.css'

export function DesktopDiagnosticsPanel() {
  const { t } = useTranslation('desktop')
  const bridge = desktopBridge
  const [report, setReport] = useState<DesktopDiagnostics | null>(null)
  const [busy, setBusy] = useState(false), [notice, setNotice] = useState('')
  const request = useRef(0)
  const refresh = useCallback(async () => {
    if (!bridge) return
    const sequence = ++request.current
    setBusy(true); setNotice('')
    try { const value = await bridge.getDiagnostics(); if (sequence === request.current) setReport(value) }
    catch { if (sequence === request.current) setNotice(t('diagnostics.readError')) }
    finally { if (sequence === request.current) setBusy(false) }
  }, [bridge, t])
  useEffect(() => { void refresh(); return () => { request.current++ } }, [refresh])
  if (!bridge) return <p>{t('diagnostics.openInDesktopApp')}</p>
  const exportReport = async () => {
    if (!report) return
    setBusy(true); setNotice('')
    try { setNotice(await bridge.exportDiagnostics(report.report_id) ? t('diagnostics.exportSaved') : t('diagnostics.exportNotSaved')) }
    catch { setNotice(t('diagnostics.exportFailed')) }
    finally { setBusy(false) }
  }
  const openInstallHelp = async () => {
    setNotice('')
    try {
      const opened = await bridge.openExternal('https://github.com/smilefufu/crabot-docs/blob/main/guides/desktop-usage.md')
      if (!opened) setNotice(t('diagnostics.installHelpFailed'))
    } catch { setNotice(t('diagnostics.installHelpFailed')) }
  }
  return <section className="desktop-diagnostics" aria-label={t('diagnostics.ariaLabel')}>
    <h2>{t('diagnostics.title')}</h2>
    <p>{t('diagnostics.description')}</p>
    <div className="desktop-diagnostics-actions">
      <Button variant="secondary" disabled={busy} onClick={() => { void refresh() }}>{busy ? t('diagnostics.rechecking') : t('diagnostics.recheck')}</Button>
      <Button variant="secondary" disabled={busy || !report} onClick={() => { void exportReport() }}>{t('diagnostics.export')}</Button>
      <Button variant="secondary" onClick={() => { void bridge.revealDataFolder() }}>{t('diagnostics.openDataFolder')}</Button>
      <Button variant="secondary" onClick={() => { void openInstallHelp() }}>{t('diagnostics.installHelp')}</Button>
    </div>
    <p>{t('diagnostics.repairNote')}</p>
    {notice && <p role="status">{notice}</p>}
    {report && <>
      <dl>
        <dt>{t('diagnostics.labels.appVersion')}</dt><dd>{report.state.app_version}</dd>
        <dt>{t('diagnostics.labels.reportTime')}</dt><dd>{report.created_at}</dd>
        <dt>{t('diagnostics.labels.system')}</dt><dd>{report.system.platform} · {report.system.arch} · {report.system.os_release}</dd>
        <dt>{t('diagnostics.labels.phase')}</dt><dd>{report.state.phase}{'code' in report.state && report.state.code ? ` · ${report.state.code}` : ''}</dd>
        <dt>{t('diagnostics.labels.runtime')}</dt><dd>{report.runtime.status === 'entry_checked' ? t('diagnostics.runtimeChecked') : t('diagnostics.runtimeFailed')}</dd>
        {report.resources.map(resource => <div className="desktop-diagnostics-row" key={resource.name}><dt>{t(`diagnostics.resources.${resource.name}`)}</dt><dd>{resource.status === 'entry_checked' ? t('diagnostics.resourceChecked') : t('diagnostics.resourceFailed')}</dd></div>)}
      </dl>
      <p>{t('diagnostics.privacyNote')}</p>
      <details><summary>{t('diagnostics.previewSummary')}</summary><pre>{JSON.stringify(report, null, 2)}</pre></details>
    </>}
  </section>
}
