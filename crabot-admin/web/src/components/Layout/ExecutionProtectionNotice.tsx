import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import { ClientError, z } from 'crabot-client'
import { isExecutionProtectionStatus, type ExecutionProtectionStatus, type UserSandboxStatus } from 'crabot-shared/dist/execution-protection-status.js'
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
  user?: UserSandboxStatus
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

class UnverifiedDeployment extends Error {
  constructor(readonly status: ExecutionProtectionStatus) { super('Current execution protection unavailable') }
}

function CurrentExecutionProtectionNotice({ children }: { children: ReactNode }) {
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
      if (result.deployment_mode === 'unverified') throw new UnverifiedDeployment(result)
      return result
    },
    staleTime: 5000,
    refetchOnWindowFocus: true,
    refetchInterval: query => query.state.data?.deployment_mode === 'user' ? 60_000 : false,
  }, serverQueries)
  const status = observation.data
  const user = status?.deployment_mode === 'user' ? status.user_sandbox : undefined
  const historyDenied = restored && (!storage.isAuthenticated() || observation.error instanceof ClientError
    && (observation.error.status === 401 || observation.error.status === 403))
  const restoredUnknown = restored && (observation.isError || status?.state === 'unknown')
  useEffect(() => {
    if (restored && observation.isSuccess && status && status.state !== 'unknown') setHistoryView(undefined)
  }, [restored, observation.isSuccess, status])

  useEffect(() => {
    const readFailure = scope + '/status-unavailable'
    let incident: string, message: string
    if (hasErrorResponse(observation.error, 503, 'SERVICE_UNAVAILABLE')
        && !suspended && !restored && user?.running_policy !== 'disabled') {
      incident = readFailure
      message = '暂时无法核实本实例的沙盒状态。'
    } else {
      if (notified.current?.incident === readFailure && !observation.isPending) clearNotice()
      if (!status || observation.isError) return
      if (user?.running_policy === 'disabled' || status.state === 'ready') {
        clearNotice()
        return
      }
      if (status.state !== 'not_ready') return
      incident = scope + '/' + status.deployment_mode + '/' + [...new Set(status.reason_codes)].sort().join(',')
      message = status.deployment_mode === 'system'
        ? '本实例的沙盒未就绪，新任务暂时无法启动。请查看原因和管理员修复步骤。'
        : '沙盒未就绪，需要沙盒的新任务暂时无法启动。'
    }
    if (notified.current?.incident === incident) return
    clearNotice()
    const id = warning(message, {
      action: { label: '查看原因', onClick: () => { if (notified.current?.incident === incident) navigate(settingsUrl) } },
    })
    notified.current = { incident, id }
  }, [scope, status, user, observation.error, observation.isError, observation.isPending, suspended, restored, warning, clearNotice, navigate])

  let currentStatus = status
  if (observation.isError) {
    currentStatus = observation.error instanceof UnverifiedDeployment && !restoredUnknown ? observation.error.status : undefined
  }
  const current = {
    scope, status: currentStatus, error: observation.error, pending: observation.isPending, refetch: observation.refetch,
  }
  const source = suspended || historyDenied ? { stale: false } : { user, stale: observation.isError, restoredUnknown, current }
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
  const status = useContext(NoticeContext)
  if (!status.restoredUnknown && status.user?.running_policy !== 'disabled') return null
  let title = '沙盒已关闭'
  let message = '新任务直接在本机执行，可以访问你的文件、凭据和本机服务。'
  if (status.restoredUnknown) {
    title = '沙盒状态暂时无法核验'
    message = '请在执行保护设置中点「重新核验」，查看当前沙盒状态。'
  } else if (status.stale) {
    title = '上次核验时沙盒已关闭'
    message = '当前状态暂时无法核验。上次核验时，新任务直接在本机执行，可以访问你的文件、凭据和本机服务。'
  }

  return <details className="sandbox-status">
    <summary>
      <span aria-hidden="true">⚠</span> {title}
    </summary>
    <div className="sandbox-status__panel">
      <p>{message}</p>
      {!status.restoredUnknown && !status.stale && status.user?.desired_policy === 'enabled' &&
        <p>已保存开启沙盒，重启 Crabot 后生效。</p>}
      <Link to={settingsUrl} onClick={event => event.currentTarget.closest('details')?.removeAttribute('open')}>查看执行保护设置</Link>
    </div>
  </details>
}
