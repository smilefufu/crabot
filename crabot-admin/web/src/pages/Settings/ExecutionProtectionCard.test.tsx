import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ExecutionProtectionStatus } from 'crabot-shared'
import { beforeEach, expect, it, vi } from 'vitest'
import { ExecutionProtectionCard } from './ExecutionProtectionCard'

const request = vi.hoisted(() => vi.fn())
vi.mock('../../services/api', () => ({ getWebClient: () => ({ request }) }))
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn() }) }))

const status: ExecutionProtectionStatus = {
  deployment_mode: 'system', state: 'not_ready', reason_codes: ['PRIOR_RUNTIME_UNSETTLED'],
  core_version: '1.0.0', observed_at: '2026-12-03T03:00:00.000Z',
}

beforeEach(() => request.mockReset())

it('explains the current instance problem and refreshes only the fresh observation', async () => {
  request.mockResolvedValueOnce(status).mockResolvedValueOnce({ ...status, state: 'ready', reason_codes: [] })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('本实例的上次工作仍待核对')).toBeVisible()
  expect(screen.getByText('当前无法启动需要沙盒的新任务。')).toBeVisible()
  expect(screen.getByText('请系统管理员核对本实例上次任务和额度。')).toBeVisible()
  expect(screen.getByText(/system status 查看本实例/)).not.toBeVisible()
  expect(screen.queryByRole('button', { name: '关闭沙盒' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  expect(screen.queryByText('当前无法启动需要沙盒的新任务。')).toBeNull()
  expect(request.mock.calls.map(args => args[0])).toEqual(['/execution-protection/status', '/execution-protection/status'])
})

it('shows the verified repair order when the shared backend was replaced', async () => {
  request.mockResolvedValueOnce({ ...status, reason_codes: ['BACKEND_UNAVAILABLE'] })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('专用沙盒服务暂不可用')).toBeVisible()
  expect(screen.getByText('请系统管理员检查共享沙盒服务。使用同一服务的实例可能受影响。')).toBeVisible()
  fireEvent.click(screen.getByText('诊断详情'))
  expect(screen.getByText(/确认在途工作已收口，再重启 crabot-execution\.service/)).toBeVisible()
  expect(screen.getByRole('button', { name: '重新核验' })).toBeVisible()
})

it('reports an unknown observation after a failed check and hides the system card for unverified modes', async () => {
  request.mockRejectedValueOnce(new Error('/private/raw-socket'))
    .mockResolvedValueOnce({ ...status, deployment_mode: 'unverified', state: 'unknown', reason_codes: [], core_version: null })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('当前执行保护状态暂无法核验')).toBeVisible()
  expect(screen.queryByText('/private/raw-socket')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: '重新核验' })).toBeNull())
})

it('copies the bounded diagnostics from the current result', async () => {
  request.mockResolvedValueOnce(status)
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
  try {
    render(<ExecutionProtectionCard />)
    fireEvent.click(await screen.findByText('诊断详情'))
    fireEvent.click(screen.getByRole('button', { name: '复制脱敏诊断' }))
    await waitFor(() => expect(writeText).toHaveBeenCalledOnce())
    expect(writeText.mock.calls[0][0]).toContain('PRIOR_RUNTIME_UNSETTLED')
    expect(writeText.mock.calls[0][0]).toContain(status.observed_at)
    expect(writeText.mock.calls[0][0]).toContain('crabot system status')
  } finally {
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard)
    else Reflect.deleteProperty(navigator, 'clipboard')
  }
})
