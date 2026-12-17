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

const off: ExecutionProtectionStatus = {
  deployment_mode: 'user', state: 'not_ready', reason_codes: [], core_version: '1.0.0',
  observed_at: '2026-12-03T03:00:00.000Z',
  user_sandbox: {
    platform: 'darwin', running_policy: 'disabled', desired_policy: 'enabled',
    settings_revision: 7, owner_verification: 'available',
  },
}
const on: ExecutionProtectionStatus = {
  ...off, state: 'ready', user_sandbox: { ...off.user_sandbox, running_policy: 'enabled', desired_policy: 'disabled' },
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
  const fault: ExecutionProtectionStatus = {
    deployment_mode: 'system', state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'],
    core_version: '1.0.0', observed_at: off.observed_at,
  }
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
  ['unverified', { deployment_mode: 'unverified', state: 'unknown', reason_codes: [], core_version: null, observed_at: off.observed_at }, false],
  ['unknown', { deployment_mode: 'system', state: 'unknown', reason_codes: [], core_version: null, observed_at: off.observed_at }, true],
  ['unauthorized', new ClientError('unauthorized', 'denied', 401), false],
  ['forbidden', new ClientError('forbidden', 'denied', 403), false],
] as const)('shows a neutral warning and retry link after browser history restoration (%s)', async (scenario, response, showWarning) => {
  const expiry = new Date(Date.now() + 60_000).toISOString()
  storage.setToken('first-login', expiry)
  request.mockResolvedValue(off)
  const view = render(<MemoryRouter><ExecutionProtectionNoticeProvider><ExecutionProtectionNotice /><ExecutionProtectionCard />
  </ExecutionProtectionNoticeProvider></MemoryRouter>)
  try {
    const header = () => view.container.querySelector('.sandbox-status')
    await waitFor(() => expect(header()).toHaveTextContent('沙盒已关闭'))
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
      expect(header()).not.toHaveTextContent(/上次|沙盒|凭据|重启/)
      expect(screen.getByRole('link', { name: '查看执行保护设置' })).toHaveAttribute('href', '/settings#execution-protection')
      expect(screen.queryByRole('button', { name: '关闭沙盒…' })).toBeNull()
      request.mockResolvedValue(on)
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

it('shows the actual off state despite a saved re-enable and links directly to execution settings', async () => {
  request.mockResolvedValue(off)
  renderNotice()
  fireEvent.click(await screen.findByText('沙盒已关闭'))
  expect(screen.getByText(/可以访问你的文件、凭据和本机服务/)).toBeVisible()
  const settings = screen.getByRole('link', { name: '查看执行保护设置' })
  expect(settings).toHaveAttribute('href', '/settings#execution-protection')
  fireEvent.click(settings)
  expect(screen.getByRole('heading', { name: '全局设置' })).toBeVisible()
  expect(warning).not.toHaveBeenCalled()
})

it('withdraws a restored unknown warning if the browser login clears in another document', async () => {
  storage.setToken('original-login', new Date(Date.now() + 60_000).toISOString())
  request.mockResolvedValue(off)
  const view = renderNotice()
  try {
    await screen.findByText('沙盒已关闭')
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

it('retains a warning on connection loss but clears it when the current instance reports no managed policy', async () => {
  request.mockResolvedValueOnce(off)
    .mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce({ deployment_mode: 'unverified', state: 'unknown', core_version: null, observed_at: off.observed_at, reason_codes: [] })
    .mockResolvedValueOnce(on)
  renderNotice()
  expect(await screen.findByText('沙盒已关闭')).toBeVisible()
  await refresh()
  expect(await screen.findByText('上次核验时沙盒已关闭')).toBeVisible()
  await refresh()
  await waitFor(() => expect(screen.queryByText(/沙盒已关闭/)).toBeNull())
  await refresh()
  await waitFor(() => expect(screen.queryByText(/沙盒已关闭/)).toBeNull())
  expect(warning).not.toHaveBeenCalled()
})

it('keeps a failed status refresh neutral after a personal installation reports no managed policy', async () => {
  const neutral = { deployment_mode: 'unverified', state: 'unknown', core_version: null, observed_at: off.observed_at, reason_codes: [] }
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
  expect(screen.queryByRole('button', { name: '关闭沙盒…' })).toBeNull()
  request.mockResolvedValue(on)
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

it('notifies once for an unchanged preparation failure and opens the repair section', async () => {
  const failure: ExecutionProtectionStatus = {
    ...on, state: 'not_ready', reason_codes: ['PROFILE_UNQUALIFIED'], user_sandbox: { ...on.user_sandbox, desired_policy: 'enabled' },
  }
  request.mockResolvedValue(failure)
  renderNotice()
  await waitFor(() => expect(warning).toHaveBeenCalledOnce())
  await refresh()
  expect(warning).toHaveBeenCalledOnce()
  expect(warning.mock.calls[0][0]).toContain('新任务暂时无法启动')
  act(() => warning.mock.calls[0][1].action.onClick())
  expect(screen.getByRole('heading', { name: '全局设置' })).toBeVisible()
  expect(screen.queryByText(/沙盒已关闭/)).toBeNull()
})

it('keeps ordinary settings usable after a system failure without prompting for a personal sandbox', async () => {
  warning.mockReturnValue('warning-id')
  const ordinary = { deployment_mode: 'unverified', state: 'unknown', reason_codes: [], core_version: null, observed_at: off.observed_at }
  request.mockResolvedValue({ ...ordinary, deployment_mode: 'system', state: 'not_ready', reason_codes: ['BACKEND_UNAVAILABLE'] })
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
    deployment_mode: 'system', core_version: off.core_version, observed_at: off.observed_at,
    reason_codes: ['BACKEND_UNAVAILABLE', 'CONTROL_UNVERIFIED'], state: 'not_ready',
  }
  request.mockResolvedValueOnce(on).mockResolvedValueOnce(failure)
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

it('uses the settings page status read and manual retry for the persistent warning', async () => {
  request.mockResolvedValueOnce(off)
    .mockRejectedValueOnce(new ClientError('http', 'unavailable', 503, { code: 'SERVICE_UNAVAILABLE' }))
    .mockResolvedValueOnce(off)
  const { container } = renderNotice(<ExecutionProtectionCard />)
  fireEvent.click(await screen.findByText('沙盒已关闭'))
  fireEvent.click(screen.getByRole('link', { name: '查看执行保护设置' }))
  expect(await screen.findByText(/管理后台已连接，本次无法读取本实例的执行保护状态/)).toBeVisible()
  expect(screen.queryByRole('button', { name: '关闭沙盒…' })).toBeNull()
  expect(await screen.findByText('上次核验时沙盒已关闭')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText(/Crabot 正以你的账号直接运行命令和工具/)).toBeVisible()
  await waitFor(() => expect(container.querySelector('.sandbox-status summary')?.textContent?.trim()).toBe('⚠ 沙盒已关闭'))
  expect(request.mock.calls.map(([route, , options]) => [route, options.method ?? 'GET'])).toEqual(
    Array(3).fill(['/execution-protection/status', 'GET']))
  request.mockResolvedValueOnce({
    deployment_mode: 'unverified', state: 'unknown', reason_codes: [], observed_at: off.observed_at, core_version: null,
  })
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '重新核验' })).toBeNull())
  expect(container.querySelector('.sandbox-status')).toBeNull()
  expect(request).toHaveBeenCalledTimes(4)
})

it('keeps a later successful settings recheck after an earlier background read returns off', async () => {
  let finishOld!: (status: ExecutionProtectionStatus) => void
  request.mockResolvedValueOnce(off).mockResolvedValueOnce(off)
    .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
    .mockResolvedValueOnce(on)
  const { container } = renderNotice(<ExecutionProtectionCard />)
  fireEvent.click(await screen.findByText('沙盒已关闭'))
  fireEvent.click(screen.getByRole('link', { name: '查看执行保护设置' }))
  expect(await screen.findByText(/Crabot 正以你的账号直接运行命令和工具/)).toBeVisible()
  let background!: Promise<void>
  act(() => {
    background = serverQueries.invalidateQueries({ queryKey: ['server', getServerScope(), 'execution-protection-notice'] })
  })
  await waitFor(() => expect(request).toHaveBeenCalledTimes(3))
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  await act(async () => { finishOld(off); await background })
  await waitFor(() => expect(container.querySelector('.sandbox-status')).toBeNull())
  expect(request).toHaveBeenCalledTimes(4)
})

it('discards a late settings result when the selected instance changes', async () => {
  const original = getServerScope()
  let finishOld!: (status: ExecutionProtectionStatus) => void
  request.mockResolvedValueOnce(off)
    .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
    .mockResolvedValueOnce(on)
  const view = renderNotice(<ExecutionProtectionCard />)
  try {
    fireEvent.click(await screen.findByText('沙盒已关闭'))
    fireEvent.click(screen.getByRole('link', { name: '查看执行保护设置' }))
    await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
    await act(async () => { setServerScope(original + '/replacement') })
    await waitFor(() => expect(request).toHaveBeenCalledTimes(3))
    await act(async () => { finishOld(off) })
    expect(view.container.querySelector('.sandbox-status')).toBeNull()
    expect(screen.queryByText(/Crabot 正以你的账号直接运行命令和工具/)).toBeNull()
    expect(request).toHaveBeenCalledTimes(3)
  } finally {
    view.unmount()
    setServerScope(original)
  }
})

async function openVerifiedPersonalSettings() {
  const view = renderNotice(<ExecutionProtectionCard />)
  fireEvent.click(await screen.findByText('沙盒已关闭'))
  fireEvent.click(screen.getByRole('link', { name: '查看执行保护设置' }))
  expect(await screen.findByRole('button', { name: '关闭沙盒…' })).toBeVisible()
  expect(screen.getByText(/Crabot 正以你的账号直接运行命令和工具/)).toBeVisible()
  return view
}

it('locks the already verified personal card when the subsequent header poll fails', async () => {
  request.mockResolvedValueOnce(off).mockResolvedValueOnce(off)
    .mockRejectedValueOnce(new ClientError('http', 'unavailable', 503, { code: 'SERVICE_UNAVAILABLE' }))
    .mockResolvedValueOnce(off)
  await openVerifiedPersonalSettings()
  fireEvent.click(screen.getByRole('button', { name: '关闭沙盒…' }))
  expect(screen.getByRole('dialog')).toBeVisible()
  await refresh()
  expect(await screen.findByText('上次核验时沙盒已关闭')).toBeVisible()
  expect(screen.queryByRole('button', { name: '关闭沙盒…' })).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText(/管理后台已连接，本次无法读取本实例的执行保护状态/)).toBeVisible()
  expect(screen.queryByText(/设置修订/)).toBeNull()
  await refresh()
  expect(await screen.findByRole('button', { name: '关闭沙盒…' })).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(request.mock.calls.map(([route, , options]) => [route, options.method ?? 'GET'])).toEqual(
    Array(4).fill(['/execution-protection/status', 'GET']))
})

it('replaces an already verified personal card when the mounted settings view switches to system', async () => {
  const original = getServerScope()
  request.mockResolvedValueOnce(off).mockResolvedValueOnce(off).mockResolvedValueOnce({
    deployment_mode: 'system', state: 'ready', reason_codes: [], core_version: '2.0.0', observed_at: off.observed_at,
  })
  const view = await openVerifiedPersonalSettings()
  try {
    await act(async () => { setServerScope(original + '/ready-system') })
    await waitFor(() => expect(view.container.querySelector('.sandbox-status')).toBeNull())
    expect(await screen.findByText('此安装要求使用沙盒。管理后台已连接。')).toBeVisible()
    expect(screen.getByText('基础执行保护已就绪')).toBeVisible()
    expect(screen.queryByRole('button', { name: '关闭沙盒…' })).toBeNull()
    expect(screen.queryByText(/Crabot 正以你的账号直接运行命令和工具/)).toBeNull()
    expect(screen.queryByText(/设置修订/)).toBeNull()
    expect(request.mock.calls.map(([route, , options]) => [route, options.method ?? 'GET'])).toEqual(
      Array(3).fill(['/execution-protection/status', 'GET']))
  } finally {
    view.unmount()
    setServerScope(original)
  }
})

it('keeps a card inside the notice provider from reading standalone while login verification is pending', async () => {
  auth.isTemp = null
  request.mockResolvedValue(off)
  try {
    render(<MemoryRouter><ExecutionProtectionNoticeProvider><ExecutionProtectionCard /></ExecutionProtectionNoticeProvider></MemoryRouter>)
    await act(async () => {})
    expect(request).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '关闭沙盒…' })).toBeNull()
  } finally {
    auth.isTemp = false
  }
})

it.each(['before', 'after'] as const)('keeps a cancelled setting on its original instance when it finishes %s the switch', async when => {
  const original = getServerScope()
  const system: ExecutionProtectionStatus = {
    deployment_mode: 'system', state: 'ready', reason_codes: [], core_version: '2.0.0', observed_at: off.observed_at,
  }
  let rejectSetting!: (reason: Error) => void
  let originalRequest!: AbortSignal
  request.mockImplementation(async (route, _schema, options) => {
    if (route !== '/execution-protection/user/setting') return getServerScope() === original ? off : system
    originalRequest = options.signal
    return new Promise((_resolve, reject) => { rejectSetting = reject })
  })
  const view = await openVerifiedPersonalSettings()
  const finishOriginal = () => act(async () => { rejectSetting(new ClientError('cancelled', 'Request cancelled')) })
  const unknown = /本次请求没有返回可核实的保存结果/
  try {
    fireEvent.click(screen.getByRole('button', { name: '关闭沙盒…' }))
    fireEvent.click(screen.getByRole('button', { name: '了解风险，关闭沙盒' }))
    await waitFor(() => expect(originalRequest).toBeDefined())
    if (when === 'before') {
      await finishOriginal()
      expect(await screen.findByText(unknown)).toBeVisible()
    }
    await act(async () => { setServerScope(original + '/next-desktop-generation') })
    expect(await screen.findByText('此安装要求使用沙盒。管理后台已连接。')).toBeVisible()
    if (when === 'after') {
      await finishOriginal()
      expect(originalRequest.aborted).toBe(true)
    }
    expect(screen.queryByText(unknown)).toBeNull()
    expect(request.mock.calls.filter(([route]) => route === '/execution-protection/user/setting')).toHaveLength(1)
  } finally {
    view.unmount()
    setServerScope(original)
  }
})
