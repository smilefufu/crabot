import { getWebClient } from './api'
import { ComputerUseClient, type ComputerUseSetupStatus } from 'crabot-client'
import i18n from '../i18n'
export type { ComputerUseSetupStatus }

export const computerUseService = {
  status: async () => new ComputerUseClient(getWebClient()).status(),
  start: async () => new ComputerUseClient(getWebClient()).start(),
  cancel: async (setup_id: string, keepalive = false) => new ComputerUseClient(getWebClient()).cancel(setup_id, { keepalive }),
  reveal: async () => new ComputerUseClient(getWebClient()).reveal(),
}
export const setupRunning = (status?: ComputerUseSetupStatus | null): boolean =>
  ['permissions', 'capture', 'connecting'].includes(status?.setup?.phase ?? '')

export function desktopStatusText(status: ComputerUseSetupStatus): string {
  const t = (key: string) => i18n.t(`common:computerUse.status.${key}`)
  if (!status.standard) return t('customBackend')
  if (!status.enabled) return t('disabled')
  if (status.reason === 'COMPUTER_USE_MANAGED_DESKTOP_REQUIRED') return t('managedDesktopRequired')
  if (status.host.session !== 'active') return t('interactiveSessionRequired')
  if (status.runtime.state === 'quarantined') return t('quarantined')
  if (status.permissions.accessibility === 'missing') return t('accessibilityMissing')
  if (status.permissions.screen_recording === 'missing') return t('screenRecordingMissing')
  if (status.runtime.reason === 'COMPUTER_USE_DIAGNOSTICS_PENDING') return status.runtime.checks_at ? t('diagnosticsRechecking') : t('diagnosticsChecking')
  if (status.runtime.checks?.some(check => check.status === 'fail')) return t('diagnosticsFailed')
  if (status.runtime.reason === 'COMPUTER_USE_PERMISSIONS_PENDING') return t('permissionsPending')
  if (setupRunning(status)) return status.setup?.phase === 'permissions' ? t('waitingPermissions') : status.setup?.phase === 'capture' ? t('verifyingCapture') : t('connecting')
  if (status.setup?.phase === 'cancelled') return t('cancelled')
  if (status.capture.status === 'failed') return t('captureFailed')
  if (status.capture.status === 'unverified') return t('captureUnverified')
  return status.runtime.state === 'ready' ? t('ready') : t('notReady')
}

export function desktopErrorText(reason?: string): string | undefined {
  if (!reason) return undefined
  return i18n.t(`common:computerUse.errors.${reason}`, {
    defaultValue: i18n.t('common:computerUse.errors.fallback'),
  })
}

export function desktopCheckErrorText(check: NonNullable<ComputerUseSetupStatus['runtime']['checks']>[number]): string | undefined {
  if (check.status !== 'fail') return undefined
  const fallback: Record<string, string> = { ax_capability: 'COMPUTER_USE_AX_UNAVAILABLE',
    screen_capture_capability: 'COMPUTER_USE_SCREEN_CAPTURE_PREREQUISITE_FAILED', session_active: 'COMPUTER_USE_SESSION_UNAVAILABLE' }
  return desktopErrorText(check.reason ?? fallback[check.name] ?? 'COMPUTER_USE_NATIVE_CAPABILITY_UNAVAILABLE')
}
