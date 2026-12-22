import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { flushSync } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import { ClientError, z } from 'crabot-client'
import { isExecutionProtectionStatus, type ExecutionProtectionStatus } from 'crabot-shared/dist/execution-protection-status.js'
import { useAuth } from '../../contexts/AuthContext'
import { useToast } from '../../contexts/ToastContext'
import { getWebClient } from '../../services/api'
import { isDesktop } from '../../services/desktop-host'
import { serverQueries, useServerScope } from '../../services/server-state'
import { storage } from '../../utils/storage'
import './ExecutionProtectionNotice.css'

export const EXECUTION_PROTECTION_SECTION = 'execution-protection'
const settingsUrl = '/settings#' + EXECUTION_PROTECTION_SECTION
type CurrentProtection = {
  scope: string
  status?: ExecutionProtectionStatus
  error: unknown
  pending: boolean
  refetch: () => Promise<unknown>
}

async function readExecutionProtectionStatus(signal: AbortSignal): Promise<ExecutionProtectionStatus | undefined> {
  const result = await getWebClient().request('/execution-protection/status', z.unknown(), { signal, timeoutMs: 5000 })
  return isExecutionProtectionStatus(result) ? result : undefined
}

const NoticeContext = createContext<{
  stale: boolean
  restoredUnknown?: boolean
  current?: CurrentProtection
  standaloneRead?: typeof readExecutionProtectionStatus
}>({ stale: false, standaloneRead: readExecutionProtectionStatus })

export function useExecutionProtectionSource() {
  return useContext(NoticeContext)
}

export function hasErrorResponse(error: unknown, status: number, code: string): boolean {
  return error instanceof ClientError && error.status === status && !!error.body && typeof error.body === 'object'
    && 'code' in error.body && error.body.code === code
}

function CurrentExecutionProtectionNotice({ children }: { children: ReactNode }) {
  const { t } = useTranslation('common')
  const scope = useServerScope()
  const navigate = useNavigate()
  const { warning, dismiss } = useToast()
  const notified = useRef<{ incident: string; id: string } | undefined>(undefined)
  const clearNotice = useCallback(() => {
    if (!notified.current) return
    dismiss(notified.current.id)
    notified.current = undefined
  }, [dismiss])
  useEffect(() => clearNotice, [scope, clearNotice])
  const [historyView, setHistoryView] = useState<{ scope: string; phase: 'cached' | 'restored' }>()
  const suspended = historyView?.phase === 'cached'
  const restored = historyView?.scope === scope && historyView.phase === 'restored'
  const queryKey = useMemo(() => ['server', scope, 'execution-protection-notice'], [scope])
  useEffect(() => {
    if (isDesktop) return
    const hide = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      // Clear this diagnosis before the browser freezes the rendered page for history.
      flushSync(() => setHistoryView({ scope, phase: 'cached' }))
      serverQueries.removeQueries({ queryKey, exact: true })
    }
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted && storage.isAuthenticated()) setHistoryView({ scope, phase: 'restored' })
    }
    const loginChanged = (event: StorageEvent) => {
      if (event.storageArea === localStorage && !storage.isAuthenticated()) {
        setHistoryView(view => view?.scope === scope && view.phase === 'restored' ? { scope, phase: 'cached' } : view)
      }
    }
    window.addEventListener('pagehide', hide)
    window.addEventListener('pageshow', restore)
    window.addEventListener('storage', loginChanged)
    return () => {
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('pageshow', restore)
      window.removeEventListener('storage', loginChanged)
    }
  }, [queryKey, scope])
  const observation = useQuery({
    queryKey,
    enabled: !suspended,
    queryFn: async ({ signal }) => {
      const result = await readExecutionProtectionStatus(signal)
      if (!result) throw new Error('Invalid execution protection status')
      return result
    },
    staleTime: 5000,
    refetchOnWindowFocus: true,
  }, serverQueries)
  const status = observation.data
  const historyDenied = restored && (!storage.isAuthenticated() || observation.error instanceof ClientError
    && (observation.error.status === 401 || observation.error.status === 403))
  // A Core without managed protection reports an explicit neutral status, not an outage.
  const unmanaged = status?.deployment_mode === 'unverified'
  const restoredUnknown = restored && (observation.isError || !unmanaged && status?.state === 'unknown')
  useEffect(() => {
    if (restored && observation.isSuccess && !restoredUnknown) setHistoryView(undefined)
  }, [restored, observation.isSuccess, restoredUnknown])

  useEffect(() => {
    const readFailure = scope + '/status-unavailable'
    let incident: string, message: string
    if (hasErrorResponse(observation.error, 503, 'SERVICE_UNAVAILABLE') && !suspended && !restored) {
      incident = readFailure
      message = t('executionProtection.unavailable')
    } else {
      if (notified.current?.incident === readFailure && !observation.isPending) clearNotice()
      if (!status || observation.isError) return
      if (unmanaged || status.state === 'ready') {
        clearNotice()
        return
      }
      if (status.state !== 'not_ready') return
      incident = scope + '/' + status.deployment_mode + '/' + [...new Set(status.reason_codes)].sort().join(',')
      message = t('executionProtection.sandboxNotReady')
    }
    if (notified.current?.incident === incident) return
    clearNotice()
    const id = warning(message, {
      action: { label: t('executionProtection.viewReason'), onClick: () => { if (notified.current?.incident === incident) navigate(settingsUrl) } },
    })
    notified.current = { incident, id }
  }, [scope, status, unmanaged, observation.error, observation.isError, observation.isPending, suspended, restored, warning, clearNotice, navigate, t])

  const current = {
    scope, status: observation.isError ? undefined : status, error: observation.error, pending: observation.isPending, refetch: observation.refetch,
  }
  const source = suspended || historyDenied ? { stale: false } : { stale: observation.isError, restoredUnknown, current }
  return <NoticeContext.Provider value={source}>
    {children}
  </NoticeContext.Provider>
}

export function ExecutionProtectionNoticeProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated, isTemp } = useAuth()
  if (!isAuthenticated || isTemp !== false) {
    return <NoticeContext.Provider value={{ stale: false }}>{children}</NoticeContext.Provider>
  }
  return <CurrentExecutionProtectionNotice>{children}</CurrentExecutionProtectionNotice>
}

export function ExecutionProtectionNotice() {
  const { t } = useTranslation('common')
  const status = useContext(NoticeContext)
  if (!status.restoredUnknown) return null

  return <details className="sandbox-status">
    <summary>
      <span aria-hidden="true">⚠</span> {t('executionProtection.unverifiedSummary')}
    </summary>
    <div className="sandbox-status__panel">
      <p>{t('executionProtection.reverifyHint')}</p>
      <Link to={settingsUrl} onClick={event => event.currentTarget.closest('details')?.removeAttribute('open')}>{t('executionProtection.openSettings')}</Link>
    </div>
  </details>
}
