import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { ClientError } from 'crabot-client'
import { ExecutionProtectionCard } from '../../pages/Settings/ExecutionProtectionCard'
import type { ExecutionProtectionStatus } from 'crabot-shared'
import { ExecutionProtectionNotice, ExecutionProtectionNoticeProvider } from './ExecutionProtectionNotice'
import { getServerScope, serverQueries, setServerScope } from '../../services/server-state'
import { storage } from '../../utils/storage'

const { request, warning, dismiss, auth } = vi.hoisted(() => ({
  request: vi.fn(), warning: vi.fn().mockReturnValue('warning-id'), dismiss: vi.fn(), auth: { isAuthenticated: true, isTemp: false as boolean | null },
}))
vi.mock('../../services/api', () => ({ getWebClient: () => ({ request }) }))
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => auth }))
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ warning, dismiss }) }))

const notReadySystem: ExecutionProtectionStatus = {
  deployment_mode: 'system', state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'], core_version: '1.0.0',
  observed_at: '2026-12-03T03:00:00.000Z',
}
const readySystem: ExecutionProtectionStatus = {
  ...notReadySystem, state: 'ready', reason_codes: [],
}
function renderNotice(settings = <h1>全局设置</h1>) {
  return render(<MemoryRouter initialEntries={['/chat']}><ExecutionProtectionNoticeProvider>
    <ExecutionProtectionNotice />
    <Routes><Route path="/chat" element={null} /><Route path="/settings" element={settings} /></Routes>
  </ExecutionProtectionNoticeProvider></MemoryRouter>)
}
async function refresh() {
  await act(async () => {
    await serverQueries.invalidateQueries({ queryKey: ['server', getServerScope(), 'execution-protection-notice'] })
    // Query observers publish on the next turn. Observe each response before starting another refresh.
    await new Promise<void>(resolve => setTimeout(resolve, 0))
  })
}
afterEach(() => { serverQueries.clear(); vi.resetAllMocks() })

it.each([true, false])('restores cached browser diagnostics only for a signed-in browser (signedIn=%s)', async signedIn => {
  const fault = notReadySystem
  storage.setToken('test-session', new Date(Date.now() + 60_000).toISOString())
  request.mockResolvedValue(fault)
  const view = render(<MemoryRouter><ExecutionProtectionNoticeProvider>
    <input aria-label="另一项设置" /><ExecutionProtectionCard />
  </ExecutionProtectionNoticeProvider></MemoryRouter>)
  try {
    expect(await screen.findByText('专用沙盒服务暂不可用')).toBeVisible()
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留' } })
    const reads = request.mock.calls.length
    fireEvent(window, Object.assign(new Event('pagehide'), { persisted: true }))
    if (!signedIn) storage.clearToken()
    expect(screen.queryByText('专用沙盒服务暂不可用')).toBeNull()
    let completeRead!: (value: ExecutionProtectionStatus) => void
    request.mockImplementation(() => new Promise(resolve => { completeRead = resolve }))
    fireEvent(window, Object.assign(new Event('pageshow'), { persisted: true }))
    if (signedIn) {
      await waitFor(() => expect(request).toHaveBeenCalledTimes(reads + 1))
      expect(screen.queryByText('专用沙盒服务暂不可用')).toBeNull()
      await act(async () => { completeRead({ ...fault, state: 'ready', reason_codes: [] }) })
      expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
    } else {
      await refresh()
    }
    expect(screen.queryByText('专用沙盒服务暂不可用')).toBeNull()
    expect(screen.getByRole('textbox')).toHaveValue('保留')
    expect(request.mock.calls.slice(reads).map(([route, , options]) => [route, options.method ?? 'GET']))
      .toEqual(signedIn ? [['/execution-protection/status', 'GET']] : [])
  } finally {
    view.unmount()
    storage.clearToken()
  }
})

it.each([
  ['outage', new ClientError('http', 'unavailable', 503), true],
  ['unverified', { deployment_mode: 'unverified', state: 'unknown', reason_codes: [], core_version: null, observed_at: notReadySystem.observed_at }, false],
  ['unknown', { deployment_mode: 'system', state: 'unknown', reason_codes: [], core_version: null, observed_at: notReadySystem.observed_at }, true],
  ['unauthorized', new ClientError('unauthorized', 'denied', 401), false],
  ['forbidden', new ClientError('forbidden', 'denied', 403), false],
] as const)('shows a neutral warning and retry link after browser history restoration (%s)', async (scenario, response, showWarning) => {
  const expiry = new Date(Date.now() + 60_000).toISOString()
  storage.setToken('first-login', expiry)
  request.mockResolvedValue(readySystem)
  const view = render(<MemoryRouter><ExecutionProtectionNoticeProvider><ExecutionProtectionNotice /><ExecutionProtectionCard />
  </ExecutionProtectionNoticeProvider></MemoryRouter>)
  try {
    const header = () => view.container.querySelector('.sandbox-status')
    expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
    expect(header()).toBeNull()
    fireEvent(window, Object.assign(new Event('pagehide'), { persisted: true }))
    expect(header()).toBeNull()
    if (scenario === 'unverified') storage.setToken('replacement-login', expiry)
    const reads = request.mock.calls.length
    if (response instanceof Error) request.mockRejectedValue(response)
    else request.mockResolvedValue(response)
    fireEvent(window, Object.assign(new Event('pageshow'), { persisted: true }))
    const key = ['server', getServerScope(), 'execution-protection-notice']
    await waitFor(() => {
      expect(request).toHaveBeenCalledTimes(reads + 1)
      expect(serverQueries.getQueryState(key)?.fetchStatus).toBe('idle')
    })
    if (showWarning) {
      fireEvent.click(await screen.findByText('执行保护状态暂时无法核验'))
      expect(header()).toHaveTextContent('重新核验')
      expect(screen.getByRole('link', { name: '查看执行保护设置' })).toHaveAttribute('href', '/settings#execution-protection')
      request.mockResolvedValue(readySystem)
      fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
      expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
      expect(header()).toBeNull()
      expect(request).toHaveBeenCalledTimes(reads + 2)
    } else {
      expect(header()).toBeNull()
      expect(screen.queryByRole('button', { name: '重新核验' })).toBeNull()
    }
  } finally {
    view.unmount()
    storage.clearToken()
  }
})

it('withdraws a restored unknown warning if the browser login clears in another document', async () => {
  storage.setToken('original-login', new Date(Date.now() + 60_000).toISOString())
  request.mockResolvedValue(readySystem)
  const view = renderNotice()
  try {
    await waitFor(() => expect(request).toHaveBeenCalledOnce())
    fireEvent(window, Object.assign(new Event('pagehide'), { persisted: true }))
    request.mockRejectedValue(new Error('unreachable'))
    fireEvent(window, Object.assign(new Event('pageshow'), { persisted: true }))
    expect(await screen.findByText('执行保护状态暂时无法核验')).toBeVisible()
    const reads = request.mock.calls.length
    storage.clearToken()
    fireEvent(window, new StorageEvent('storage', { storageArea: localStorage, key: 'crabot_admin_token' }))
    expect(screen.queryByText('执行保护状态暂时无法核验')).toBeNull()
    expect(request).toHaveBeenCalledTimes(reads)
  } finally {
    view.unmount()
    storage.clearToken()
  }
})

it('keeps a failed status refresh neutral after an installation reports no managed policy', async () => {
  const neutral = { deployment_mode: 'unverified', state: 'unknown', core_version: null, observed_at: notReadySystem.observed_at, reason_codes: [] }
  request.mockResolvedValueOnce(neutral)
    .mockRejectedValueOnce(new ClientError('http', 'unavailable', 503, { code: 'SERVICE_UNAVAILABLE' }))
    .mockResolvedValue(neutral)
  warning.mockReturnValue('read-notice')
  renderNotice()
  await waitFor(() => expect(serverQueries.getQueryState(['server', getServerScope(), 'execution-protection-notice'])?.status).toBe('success'))
  await refresh()
  await waitFor(() => expect(warning).toHaveBeenCalledOnce())
  expect(warning.mock.calls[0][0]).toBe('暂时无法核实本实例的执行保护状态。')
  await refresh()
  await waitFor(() => expect(dismiss).toHaveBeenCalledWith('read-notice'))
})

it('guides a signed-in user from a confirmed unavailable status read to a read-only retry', async () => {
  const unavailable = new ClientError('http', 'private failure', 503, { code: 'SERVICE_UNAVAILABLE' })
  request.mockRejectedValue(unavailable)
  warning.mockReturnValue('read-notice')
  renderNotice(<ExecutionProtectionCard />)
  await waitFor(() => expect(warning).toHaveBeenCalledOnce())
  expect(warning.mock.calls[0][0]).toBe('暂时无法核实本实例的执行保护状态。')
  await refresh()
  expect(warning).toHaveBeenCalledOnce()
  const action = warning.mock.calls[0][1].action
  expect(action.label).toBe('查看原因')
  act(() => action.onClick())
  expect(await screen.findByText(/管理后台已连接，本次无法读取本实例的执行保护状态/)).toBeVisible()
  expect(warning).toHaveBeenCalledOnce()
  expect(screen.queryByText(/private failure/)).toBeNull()
  request.mockResolvedValue(readySystem)
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  expect(dismiss).toHaveBeenCalledWith('read-notice')
  request.mockRejectedValue(unavailable)
  await refresh()
  await waitFor(() => expect(warning).toHaveBeenCalledTimes(2))
  expect(request.mock.calls.every(([route, , options]) => route === '/execution-protection/status'
    && (options.method ?? 'GET') === 'GET')).toBe(true)
})

it.each([
  ['an older server', 404, 'NOT_FOUND'], ['a different failure', 503, 'OTHER'],
  ['a missing error code', 503, undefined], ['an expired login', 401, 'SERVICE_UNAVAILABLE'],
  ['a rejected login', 403, 'SERVICE_UNAVAILABLE'],
] as const)('does not announce a sandbox status outage for %s', async (_scenario, status, code) => {
  request.mockRejectedValue(new ClientError('http', 'private failure', status, { code }))
  renderNotice()
  await waitFor(() => expect(serverQueries.getQueryState(['server', getServerScope(), 'execution-protection-notice'])?.status).toBe('error'))
  expect(warning).not.toHaveBeenCalled()
})

it('keeps ordinary settings usable after a system failure', async () => {
  warning.mockReturnValue('warning-id')
  const ordinary = { deployment_mode: 'unverified', state: 'unknown', reason_codes: [], core_version: null, observed_at: notReadySystem.observed_at }
  request.mockResolvedValue(notReadySystem)
  render(<MemoryRouter><ExecutionProtectionNoticeProvider>
    <ExecutionProtectionNotice /><input aria-label="其它设置" /><ExecutionProtectionCard />
  </ExecutionProtectionNoticeProvider></MemoryRouter>)
  expect(await screen.findByText('专用沙盒服务暂不可用')).toBeVisible()
  await waitFor(() => expect(warning).toHaveBeenCalledOnce())
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '保留' } })
  request.mockResolvedValue(ordinary)
  await refresh()
  await waitFor(() => expect(dismiss).toHaveBeenCalledWith('warning-id'))
  expect(screen.getByRole('textbox')).toHaveValue('保留')
  expect(screen.queryByText(/沙盒|执行保护|重新核验/)).toBeNull()
  expect(warning).toHaveBeenCalledOnce()
  for (const [route, , options] of request.mock.calls) {
    expect([route, options.method ?? 'GET']).toEqual(['/execution-protection/status', 'GET'])
  }
})

it('notifies the current system user once per observed outage and links to administrator repair instructions', async () => {
  const failure: ExecutionProtectionStatus = {
    deployment_mode: 'system', core_version: notReadySystem.core_version, observed_at: notReadySystem.observed_at,
    reason_codes: ['BACKEND_UNAVAILABLE', 'CONTROL_UNVERIFIED'], state: 'not_ready',
  }
  request.mockResolvedValueOnce(readySystem).mockResolvedValueOnce(failure)
    .mockResolvedValueOnce({ ...failure, reason_codes: [...failure.reason_codes].reverse() })
    .mockResolvedValueOnce({ ...failure, state: 'ready', reason_codes: [] })
    .mockResolvedValueOnce(failure)
  renderNotice()
  await waitFor(() => expect(request).toHaveBeenCalledOnce())
  expect(warning).not.toHaveBeenCalled()
  await refresh()
  await waitFor(() => expect(warning).toHaveBeenCalledOnce())
  expect(warning.mock.calls[0][0]).toContain('管理员')
  expect(screen.queryByText(/沙盒已关闭/)).toBeNull()
  await refresh()
  expect(warning).toHaveBeenCalledTimes(1)
  await refresh()
  await refresh()
  await waitFor(() => expect(warning).toHaveBeenCalledTimes(2))
  act(() => warning.mock.calls[1][1].action.onClick())
  expect(screen.getByRole('heading', { name: '全局设置' })).toBeVisible()
})

it('keeps a later successful settings recheck after an earlier background read returns not_ready', async () => {
  let finishOld!: (status: ExecutionProtectionStatus) => void
  request.mockResolvedValueOnce(notReadySystem).mockResolvedValueOnce(notReadySystem)
    .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
    .mockResolvedValueOnce(readySystem)
  renderNotice(<ExecutionProtectionCard />)
  await waitFor(() => expect(warning).toHaveBeenCalledOnce())
  act(() => warning.mock.calls[0][1].action.onClick())
  expect(await screen.findByText('专用沙盒服务暂不可用')).toBeVisible()
  let background!: Promise<void>
  act(() => {
    background = serverQueries.invalidateQueries({ queryKey: ['server', getServerScope(), 'execution-protection-notice'] })
  })
  await waitFor(() => expect(request).toHaveBeenCalledTimes(3))
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  await act(async () => { finishOld(notReadySystem); await background })
  expect(screen.getByText('基础执行保护已就绪')).toBeVisible()
  expect(request).toHaveBeenCalledTimes(4)
})

it('discards a late settings result when the selected instance changes', async () => {
  const original = getServerScope()
  let finishOld!: (status: ExecutionProtectionStatus) => void
  request.mockResolvedValueOnce(notReadySystem)
    .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
    .mockResolvedValueOnce(readySystem)
  const view = renderNotice(<ExecutionProtectionCard />)
  try {
    await waitFor(() => expect(warning).toHaveBeenCalledOnce())
    act(() => warning.mock.calls[0][1].action.onClick())
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    await act(async () => { setServerScope(original + '/replacement') })
    await waitFor(() => expect(request).toHaveBeenCalledTimes(3))
    await act(async () => { finishOld(notReadySystem) })
    expect(screen.queryByText('专用沙盒服务暂不可用')).toBeNull()
    expect(request).toHaveBeenCalledTimes(3)
  } finally {
    view.unmount()
    setServerScope(original)
  }
})

it('keeps a card inside the notice provider from reading standalone while login verification is pending', async () => {
  auth.isTemp = null
  request.mockResolvedValue(notReadySystem)
  try {
    render(<MemoryRouter><ExecutionProtectionNoticeProvider><ExecutionProtectionCard /></ExecutionProtectionNoticeProvider></MemoryRouter>)
    await act(async () => {})
    expect(request).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '重新核验' })).toBeNull()
  } finally {
    auth.isTemp = false
  }
})
