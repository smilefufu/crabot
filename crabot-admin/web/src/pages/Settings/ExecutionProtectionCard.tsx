import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ExecutionControlReasonCode, ExecutionProtectionStatus } from 'crabot-shared/dist/execution-protection-status.js'
import { Button } from '../../components/Common/Button'
import { Card } from '../../components/Common/Card'
import { hasErrorResponse, useExecutionProtectionSource } from '../../components/Layout/ExecutionProtectionNotice'
import { useToast } from '../../contexts/ToastContext'
import { ManagedDesktopPanel } from './ManagedDesktopPanel'

export function ExecutionProtectionCard() {
  const { t } = useTranslation('settings')
  const { current, standaloneRead } = useExecutionProtectionSource()
  const refetch = current?.refetch
  const scope = current?.scope ?? 'standalone'
  const toast = useToast()
  const [standalone, setStandalone] = useState<{ status?: ExecutionProtectionStatus; error?: unknown }>({})
  const { status, error } = current ?? (standaloneRead ? standalone : {})
  const [reading, setReading] = useState(true)
  const checking = reading || current?.pending === true
  const [refreshCount, setRefreshCount] = useState(0)
  const [desktopOpen, setDesktopOpen] = useState(false)
  const recheck = useCallback(() => {
    setReading(true)
    setRefreshCount(count => count + 1)
  }, [])
  useEffect(() => {
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      recheck()
    }
    window.addEventListener('pageshow', restore)
    return () => {
      window.removeEventListener('pageshow', restore)
    }
  }, [recheck, scope])
  useEffect(() => {
    const controller = new AbortController()
    async function readStatus() {
      try {
        if (refetch) {
          await refetch()
        } else if (standaloneRead) {
          const status = await standaloneRead(controller.signal)
          if (!controller.signal.aborted) setStandalone({ status })
        }
      } catch (error) {
        if (standaloneRead && !controller.signal.aborted) setStandalone({ error })
      } finally {
        if (!controller.signal.aborted) setReading(false)
      }
    }
    void readStatus()
    return () => controller.abort()
  }, [refreshCount, refetch, standaloneRead])
  if ((!current && !standaloneRead) || status?.deployment_mode === 'unverified') return null

  const state = status?.state ?? 'unknown'
  const serviceUnavailable = hasErrorResponse(error, 503, 'SERVICE_UNAVAILABLE')
  const readFailureDetails = serviceUnavailable ? t('executionProtection.details.serviceUnavailable') : ''
  const readRepair = serviceUnavailable
    ? t('executionProtection.readRepairServiceUnavailable')
    : t('executionProtection.readRepairDefault')
  const actualMessage = t(`executionProtection.status.${state}`)
  const message = checking ? t('executionProtection.checking') : actualMessage
  const needsRepair = !checking && state !== 'ready'
  const reasons = [...new Set(status?.reason_codes ?? [])] as ExecutionControlReasonCode[]
  const repairTitle = (code: ExecutionControlReasonCode) => t(`executionProtection.repairs.${code}.title`)
  const repairSummary = (code: ExecutionControlReasonCode) => t(`executionProtection.repairs.${code}.summary`)
  const repairAction = (code: ExecutionControlReasonCode) => t(`executionProtection.repairs.${code}.action`)
  const details = status ? [
    actualMessage,
    t('executionProtection.details.deploymentMode'),
    t('executionProtection.details.currentRelease', { version: status.core_version ?? t('executionProtection.details.versionUnverified') }),
    t('executionProtection.details.observedAt', { time: status.observed_at }),
    ...reasons.map(code => code + '  ' + repairTitle(code) + '\n' + repairAction(code)),
    ...(state === 'unknown' && reasons.length === 0 ? [t('executionProtection.unknownSystemDetails')] : []),
  ].join('\n') : readFailureDetails

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(details)
      toast.success(t('executionProtection.copySuccess'))
    } catch { toast.error(t('executionProtection.copyFailed')) }
  }

  return (
    <Card title={t('executionProtection.title')} className="settings-card" actions={
      <Button variant="secondary" disabled={checking} onClick={recheck}>{t('executionProtection.recheck')}</Button>
    }>
      <p role="status" className="settings-card__hint">{message}</p>
      {status?.deployment_mode === 'system' && <p className="settings-card__hint">{t('executionProtection.systemModeHint')}</p>}
      {status?.deployment_mode === 'system' && !checking && state === 'ready' && <p className="settings-card__hint">
        {t('executionProtection.systemReadyHint')}
      </p>}
      {status?.deployment_mode === 'system' && <>
        <Button variant="secondary" aria-expanded={desktopOpen} onClick={() => setDesktopOpen(open => !open)}>{t('executionProtection.managedDesktopButton')}</Button>
        {desktopOpen && <ManagedDesktopPanel executionReady={state === 'ready' && !checking} />}
      </>}
      {needsRepair && <>
        {state === 'not_ready' && <p className="settings-card__hint">{t('executionProtection.cannotStartNewTask')}</p>}
        {reasons.length ? (
          <ul>
            {reasons.map(code => (
              <li key={code}>
                <strong>{repairTitle(code)}</strong>
                <p>{repairSummary(code)}</p>
              </li>
            ))}
          </ul>
        ) : <p className="settings-card__hint">{status ? t('executionProtection.unknownRepair') : readRepair}</p>}
        {status && <p className="settings-card__hint">{t('executionProtection.afterRepairHint')}</p>}
      </>}
      {!checking && details && <details>
        <summary>{t('executionProtection.diagnosticsSummary')}</summary>
        <pre style={{ whiteSpace: 'pre-wrap' }}>{details}</pre>
        <Button variant="secondary" onClick={() => void copy()}>{t('executionProtection.copySanitized')}</Button>
      </details>}
    </Card>
  )
}
