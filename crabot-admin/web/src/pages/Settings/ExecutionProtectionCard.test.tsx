import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ExecutionProtectionStatus } from 'crabot-shared'
import { ClientError } from 'crabot-client'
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
  expect(screen.getByText(/请将「诊断详情」复制给系统管理员/)).toBeVisible()
  fireEvent.click(screen.getByText('诊断详情'))
  const details = screen.getByText(/PRIOR_RUNTIME_UNSETTLED/, { selector: 'pre' })
  expect(details).toHaveTextContent(/sudo crabot system status.*本账号.*执行设施待恢复/)
  expect(details).toHaveTextContent(/原任务退出.*user recover.*额度已归还.*user add/)
  expect(details).toHaveTextContent(/执行设施已准备.*原来运行.*重新核验/)
  expect(screen.queryByRole('button', { name: '关闭沙盒' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  expect(screen.queryByText('当前无法启动需要沙盒的新任务。')).toBeNull()
  expect(request.mock.calls.map(args => args[0])).toEqual(['/execution-protection/status', '/execution-protection/status'])
  expect(request.mock.calls.every(([, , options]) => !options?.method || options.method === 'GET')).toBe(true)
})

it('shows the verified repair order when the shared backend was replaced', async () => {
  request.mockResolvedValueOnce({ ...status, reason_codes: ['BACKEND_UNAVAILABLE'] })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('专用沙盒服务暂不可用')).toBeVisible()
  expect(screen.getByText('请系统管理员检查共享沙盒服务。使用同一服务的实例可能受影响。')).toBeVisible()
  fireEvent.click(screen.getByText('诊断详情'))
  expect(screen.getByText(/确认受影响的 Core 均已停止，再重启 crabot-execution\.service/)).toBeVisible()
  expect(screen.getByText(/保留原账本和额度.*再次执行 crabot stop.*确认旧工作域与额度已收口后，只恢复原来运行的实例/)).toBeVisible()
  expect(screen.getByText(/基础执行保护已就绪，再到该实例的「模块」页重启状态为 stopped 的 crabot-agent 或 memory-default/)).toBeVisible()
  expect(screen.getByRole('button', { name: '重新核验' })).toBeVisible()
})

it('keeps the stopped-module repair visible after protection becomes ready without restarting anything', async () => {
  request.mockResolvedValueOnce({ ...status, reason_codes: ['BACKEND_UNAVAILABLE'] })
    .mockResolvedValueOnce({ ...status, state: 'ready', reason_codes: [] })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('专用沙盒服务暂不可用')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  expect(screen.queryByText(/已执行的任务无需重做/)).toBeNull()
  expect(screen.getByText(/到「模块」页检查 crabot-agent 和 memory-default/)).toBeVisible()
  expect(screen.getByText(/只重启状态为 stopped 的模块.*crabot system status/)).toBeVisible()
  expect(request.mock.calls.map(args => args[0])).toEqual(['/execution-protection/status', '/execution-protection/status'])
})

it('gives system administrators a per-instance check without claiming an unknown cause', async () => {
  request.mockResolvedValueOnce({ ...status, state: 'unknown', reason_codes: [] })
    .mockResolvedValueOnce({ ...status, state: 'ready', reason_codes: [] })
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('当前执行保护状态暂无法核验')).toBeVisible()
  expect(screen.getByText(/未能确定原因.*复制脱敏诊断.*系统管理员/)).toBeVisible()
  fireEvent.click(screen.getByText('诊断详情'))
  expect(screen.getByText(/sudo crabot system status.*仅本实例.*CPU、内存和进程数.*多个实例/)).toBeVisible()
  expect(screen.queryByText(/BACKEND_UNAVAILABLE|RESOURCE_UNVERIFIED|PRIOR_RUNTIME_UNSETTLED/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  expect(screen.queryByText(/仅本实例/)).toBeNull()
  expect(request.mock.calls.map(args => args[0])).toEqual(['/execution-protection/status', '/execution-protection/status'])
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

it('explains a status service failure and recovers by GET alone', async () => {
  let failRead!: (error: Error) => void
  request.mockResolvedValueOnce({ ...status, reason_codes: ['BACKEND_UNAVAILABLE'] })
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { failRead = reject }))
    .mockResolvedValueOnce({ ...status, reason_codes: ['PROFILE_UNQUALIFIED'] })

  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('专用沙盒服务暂不可用')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(screen.getByRole('status')).toHaveTextContent('正在核验执行保护')
  expect(screen.queryByText('诊断详情')).toBeNull()

  failRead(new ClientError('http', 'private internal error', 503, { code: 'SERVICE_UNAVAILABLE' }))
  expect(await screen.findByText('当前执行保护状态暂无法核验')).toBeVisible()
  expect(screen.getByText(/管理后台已连接.*无法读取本实例的执行保护状态/))
    .toHaveTextContent(/重新核验.*复制脱敏诊断.*失败时间.*管理员/)
  expect(screen.queryByText(/请重新连接管理后台/)).toBeNull()
  fireEvent.click(screen.getByText('诊断详情'))
  const details = screen.getByText(/HTTP 503.*SERVICE_UNAVAILABLE/)
  expect(details).toBeVisible()
  expect(details).toHaveTextContent(/安装和启动服务.*Linux.*CPU、内存和进程数上限.*重新核验/)
  expect(details).not.toHaveTextContent(/已超限|RESOURCE_UNVERIFIED|BACKEND_UNAVAILABLE/)
  expect(screen.queryByText(/private internal error|基础执行保护已就绪/)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  expect(await screen.findByText('当前发行或宿主的保护配置待核验')).toBeVisible()
  expect(request.mock.calls.map(([path, , options]) => [path, options.method ?? 'GET'])).toEqual(
    Array.from({ length: 3 }, () => ['/execution-protection/status', 'GET']))
})

it('gives a mode-neutral next step when the current installation cannot be read', async () => {
  request.mockRejectedValueOnce(new Error('private socket'))
  render(<ExecutionProtectionCard />)
  expect(await screen.findByText('当前执行保护状态暂无法核验')).toBeVisible()
  expect(screen.getByText(/重新连接管理后台/)).toBeVisible()
  expect(screen.queryByText(/未能确定原因.*复制脱敏诊断.*系统管理员/)).toBeNull()
})
