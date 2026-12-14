import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import type { ExecutionProtectionStatus } from 'crabot-shared'
import { ExecutionProtectionNotice, ExecutionProtectionNoticeProvider } from './ExecutionProtectionNotice'
import { getServerScope, serverQueries } from '../../services/server-state'

const { request, warning } = vi.hoisted(() => ({ request: vi.fn(), warning: vi.fn() }))
vi.mock('../../services/api', () => ({ getWebClient: () => ({ request }) }))
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: true, isTemp: false }) }))
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ warning }) }))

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
function renderNotice() {
  render(<MemoryRouter initialEntries={['/chat']}><ExecutionProtectionNoticeProvider>
    <ExecutionProtectionNotice />
    <Routes><Route path="/chat" element={null} /><Route path="/settings" element={<h1>全局设置</h1>} /></Routes>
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

it('keeps the last verified off warning through a lost or unverified response, clearing it on a fresh running state', async () => {
  request.mockResolvedValueOnce(off)
    .mockRejectedValueOnce(new Error('connection lost'))
    .mockResolvedValueOnce({ deployment_mode: 'unverified', state: 'unknown', core_version: null, observed_at: off.observed_at, reason_codes: [] })
    .mockResolvedValueOnce(on)
  renderNotice()
  expect(await screen.findByText('沙盒已关闭')).toBeVisible()
  await refresh()
  expect(await screen.findByText('上次核验时沙盒已关闭')).toBeVisible()
  await refresh()
  expect(screen.getByText('上次核验时沙盒已关闭')).toBeVisible()
  await refresh()
  await waitFor(() => expect(screen.queryByText(/沙盒已关闭/)).toBeNull())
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
