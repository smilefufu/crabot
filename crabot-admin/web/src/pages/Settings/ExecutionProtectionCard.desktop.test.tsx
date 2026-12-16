import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import type { DesktopHostState } from 'crabot-client'
import { ExecutionProtectionNoticeProvider } from '../../components/Layout/ExecutionProtectionNotice'
import { DesktopGate } from '../../components/DesktopGate'
import { ToastProvider, useToast } from '../../contexts/ToastContext'
import { serverQueries } from '../../services/server-state'
import { ExecutionProtectionCard } from './ExecutionProtectionCard'

const host = vi.hoisted(() => {
  const listeners = new Set<(state: DesktopHostState) => void>()
  const ready = (key: string): DesktopHostState => ({ phase: 'ready', app_version: '1.0.0', platform: 'darwin',
    instance_id: key.repeat(64), generation: '12345678-1234-4234-8234-123456789abc', admin_url: 'http://127.0.0.1:12345' })
  let state = ready('a')
  Object.defineProperty(window, 'crabotDesktop', { configurable: true, value: {
    getState: async () => state, onStateChanged: (listener: (value: DesktopHostState) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  } })
  return { request: vi.fn(), select(key?: string) {
    state = key ? ready(key) : { phase: 'disconnected', app_version: '1.0.0', platform: 'darwin' }
    listeners.forEach(listener => listener(state))
  } }
})
vi.mock('../../services/api', () => ({ getWebClient: () => ({ request: host.request }) }))
vi.mock('../../contexts/AuthContext', () => ({ useAuth: () => ({ isAuthenticated: true, isTemp: false }) }))
afterEach(() => { serverQueries.clear(); host.request.mockReset() })

function IndependentNotice() {
  const { info } = useToast()
  return <button onClick={() => info('独立通知')}>显示其它通知</button>
}
const status = (revision: number) => ({
  deployment_mode: 'user', state: 'ready', reason_codes: [], core_version: '1.0.0', observed_at: '2026-12-15T01:00:00.000Z',
  user_sandbox: { platform: 'darwin', running_policy: 'enabled', desired_policy: revision ? 'disabled' : 'enabled',
    settings_revision: revision, owner_verification: 'available' },
})
function showSettings() {
  host.select('a')
  return render(<MemoryRouter><ToastProvider><IndependentNotice /><DesktopGate><ExecutionProtectionNoticeProvider>
    <ExecutionProtectionCard />
  </ExecutionProtectionNoticeProvider></DesktopGate></ToastProvider></MemoryRouter>)
}
const writes = () => host.request.mock.calls.filter(([route]) => route === '/execution-protection/user/setting')

it('removes the old risk warning during a disconnect and requires a fresh warning on the next personal installation', async () => {
  host.request.mockResolvedValue(status(0))
  showSettings()
  fireEvent.click(await screen.findByRole('button', { name: '关闭沙盒…' }))
  expect(within(screen.getByRole('dialog')).getByText(/需要在本机完成系统身份确认/)).toBeVisible()
  act(() => host.select())
  expect(await screen.findByText('与本机服务的连接已断开')).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  act(() => host.select('b'))
  const disable = await screen.findByRole('button', { name: '关闭沙盒…' })
  expect(screen.queryByRole('button', { name: '了解风险，关闭沙盒' })).toBeNull()
  expect(writes()).toHaveLength(0)
  fireEvent.click(disable)
  expect(within(screen.getByRole('dialog')).getByText(/需要在本机完成系统身份确认/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '保持开启（推荐）' }))
  expect(writes()).toHaveLength(0)
})

it('leaves only the current installation feedback after a completed change and preserves unrelated notifications', async () => {
  let revision = 0
  host.request.mockImplementation(async route => {
    if (route !== '/execution-protection/user/setting') return status(revision)
    revision++
    return { desired_policy: 'disabled', settings_revision: revision, restart_required: true }
  })
  showSettings()
  fireEvent.click(screen.getByRole('button', { name: '显示其它通知' }))
  fireEvent.click(await screen.findByRole('button', { name: '关闭沙盒…' }))
  fireEvent.click(screen.getByRole('button', { name: '了解风险，关闭沙盒' }))
  const success = '设置已保存，重启 Crabot 后生效。'
  const restart = '已保存关闭沙盒，重启 Crabot 后生效。'
  expect(await screen.findByText(success)).toBeVisible()
  expect(await screen.findByText(restart)).toBeVisible()
  expect(screen.getByText(/「退出 CRABOT」.*「停止服务并退出」/)).toBeVisible()
  expect(screen.queryByText('crabot restart')).toBeNull()
  revision = 0
  act(() => host.select('b'))
  expect(await screen.findByRole('button', { name: '关闭沙盒…' })).toBeVisible()
  expect(screen.queryByText(restart)).toBeNull()
  expect(screen.queryByText(/「退出 CRABOT」.*「停止服务并退出」/)).toBeNull()
  await waitFor(() => expect(screen.queryByText(success)).toBeNull(), { timeout: 800 })
  expect(screen.getByText('独立通知')).toBeVisible()
  expect(writes()).toHaveLength(1)
})

it.each(['retry', 'switch'] as const)('removes the preparation warning after the current installation is ready (%s)', async scenario => {
  let ready = false
  host.request.mockImplementation(async () => ({
    deployment_mode: 'system', state: ready ? 'ready' : 'not_ready', reason_codes: ready ? [] : ['BACKEND_UNAVAILABLE'],
    core_version: '1.0.0', observed_at: '2026-12-15T01:00:00.000Z',
  }))
  showSettings()
  expect(await screen.findByText('专用沙盒服务暂不可用')).toBeVisible()
  expect(await screen.findByRole('button', { name: '查看原因' })).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '显示其它通知' }))
  const prior = host.request.mock.calls.length
  ready = true
  if (scenario === 'retry') fireEvent.click(screen.getByRole('button', { name: '重新核验' }))
  else act(() => host.select('b'))
  expect(await screen.findByText('基础执行保护已就绪')).toBeVisible()
  await waitFor(() => expect(screen.queryByRole('button', { name: '查看原因' })).toBeNull(), { timeout: 900 })
  expect(screen.queryByText(/本实例的沙盒未就绪/)).toBeNull()
  expect(screen.getByText('独立通知')).toBeVisible()
  expect(host.request.mock.calls.slice(prior).map(([route, , options]) => [route, options?.method ?? 'GET']))
    .toEqual([['/execution-protection/status', 'GET']])
})
