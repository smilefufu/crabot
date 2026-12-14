import { createContext, useCallback, useContext, useEffect, useRef, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import { z } from 'crabot-client'
import { isExecutionProtectionStatus, type ExecutionProtectionStatus, type UserSandboxStatus } from 'crabot-shared/dist/execution-protection-status.js'
import { useAuth } from '../../contexts/AuthContext'
import { useToast } from '../../contexts/ToastContext'
import { getWebClient } from '../../services/api'
import { getServerScope, serverQueries, useServerScope } from '../../services/server-state'
import './ExecutionProtectionNotice.css'

export const EXECUTION_PROTECTION_SECTION = 'execution-protection'
const settingsUrl = '/settings#' + EXECUTION_PROTECTION_SECTION
type Notice = { user?: UserSandboxStatus; stale: boolean }

async function readStatus(signal: AbortSignal): Promise<ExecutionProtectionStatus | undefined> {
  const result = await getWebClient().request('/execution-protection/status', z.unknown(), { signal, timeoutMs: 5000 })
  return isExecutionProtectionStatus(result) ? result : undefined
}

const NoticeContext = createContext<Notice & { read: typeof readStatus }>({ stale: false, read: readStatus })
export function useReadExecutionProtectionStatus() {
  return useContext(NoticeContext).read
}

class UnverifiedDeployment extends Error {
  constructor(readonly status: ExecutionProtectionStatus) { super('Current execution protection unavailable') }
}

function CurrentExecutionProtectionNotice({ children }: { children: ReactNode }) {
  const scope = useServerScope()
  const navigate = useNavigate()
  const { warning } = useToast()
  const notified = useRef<string | undefined>(undefined)
  const observation = useQuery({
    queryKey: ['server', scope, 'execution-protection-notice'],
    queryFn: async ({ signal }) => {
      const result = await readStatus(signal)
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

  useEffect(() => {
    if (!status || observation.isError) return
    if (user?.running_policy === 'disabled' || status.state === 'ready') {
      notified.current = undefined
      return
    }
    if (status.state !== 'not_ready') return
    const incident = scope + '/' + status.deployment_mode + '/' + [...new Set(status.reason_codes)].sort().join(',')
    if (notified.current === incident) return
    notified.current = incident
    const message = status.deployment_mode === 'system'
      ? '本实例的沙盒未就绪，新任务暂时无法启动。请查看原因和管理员修复步骤。'
      : '沙盒未就绪，需要沙盒的新任务暂时无法启动。'
    warning(message, {
      id: status.deployment_mode + '-sandbox-preparation',
      action: { label: '查看原因', onClick: () => navigate(settingsUrl) },
    })
  }, [scope, status, user, observation.isError, warning, navigate])

  const { refetch } = observation
  const read = useCallback(async (signal: AbortSignal) => {
    const source = getServerScope()
    const result = await refetch({ cancelRefetch: true })
    if (signal.aborted || source !== getServerScope()) return
    if (result.isError) {
      if (result.error instanceof UnverifiedDeployment) return result.error.status
      throw result.error
    }
    return result.fetchStatus === 'idle' ? result.data : undefined
  }, [refetch])
  return <NoticeContext.Provider value={{ user, stale: observation.isError, read }}>
    {children}
  </NoticeContext.Provider>
}

export function ExecutionProtectionNoticeProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated, isTemp } = useAuth()
  if (!isAuthenticated || isTemp !== false) return <>{children}</>
  return <CurrentExecutionProtectionNotice>{children}</CurrentExecutionProtectionNotice>
}

export function ExecutionProtectionNotice() {
  const status = useContext(NoticeContext)
  if (status.user?.running_policy !== 'disabled') return null

  return <details className="sandbox-status">
    <summary>
      <span aria-hidden="true">⚠</span> {status.stale ? '上次核验时沙盒已关闭' : '沙盒已关闭'}
    </summary>
    <div className="sandbox-status__panel">
      <p>{status.stale
        ? '当前状态暂时无法核验。上次核验时，新任务直接在本机执行，可以访问你的文件、凭据和本机服务。'
        : '新任务直接在本机执行，可以访问你的文件、凭据和本机服务。'}</p>
      {!status.stale && status.user.desired_policy === 'enabled' &&
        <p>已保存开启沙盒，重启 Crabot 后生效。</p>}
      <Link to={settingsUrl} onClick={event => event.currentTarget.closest('details')?.removeAttribute('open')}>查看执行保护设置</Link>
    </div>
  </details>
}
