import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { DesktopHostState } from 'crabot-client'
import i18n from '../i18n'
import { DesktopGate } from './DesktopGate'

const mocks = vi.hoisted(() => ({
  startService: vi.fn(),
  recoverStaleRuntime: vi.fn(),
  reconnect: vi.fn(),
  revealDataFolder: vi.fn(),
  desktopState: undefined as DesktopHostState | undefined,
}))

vi.mock('../services/desktop-host', () => ({
  isDesktop: true,
  desktopBridge: {
    startService: mocks.startService,
    recoverStaleRuntime: mocks.recoverStaleRuntime,
    reconnect: mocks.reconnect,
    revealDataFolder: mocks.revealDataFolder,
  },
  useDesktopState: () => mocks.desktopState,
}))

beforeEach(async () => {
  vi.clearAllMocks()
  await i18n.changeLanguage('zh-CN')
  mocks.desktopState = undefined
  mocks.startService.mockResolvedValue({})
  mocks.recoverStaleRuntime.mockResolvedValue({})
  mocks.reconnect.mockResolvedValue({})
  mocks.revealDataFolder.mockResolvedValue(true)
})

it('shows the stale runtime recovery action only on CRABOT_PROCESS_IDENTITY and calls recoverStaleRuntime', () => {
  mocks.desktopState = {
    phase: 'error',
    app_version: '1.0.0',
    platform: 'win32',
    code: 'CRABOT_PROCESS_IDENTITY',
    message: '系统无法查询进程 PID 4944：Cannot inspect process identity',
  }
  render(
    <DesktopGate>
      <div>App</div>
    </DesktopGate>,
  )
  const button = screen.getByRole('button', { name: '忽略旧运行记录并启动' })
  fireEvent.click(button)
  expect(mocks.recoverStaleRuntime).toHaveBeenCalledOnce()
})

it('renders the English stale runtime recovery action without stray CJK text', async () => {
  await i18n.changeLanguage('en')
  mocks.desktopState = {
    phase: 'error',
    app_version: '1.0.0',
    platform: 'win32',
    code: 'CRABOT_PROCESS_IDENTITY',
    message: 'Cannot inspect process identity (Windows error 5, pid 4944)',
  }
  const { container } = render(
    <DesktopGate>
      <div>App</div>
    </DesktopGate>,
  )
  expect(screen.getByRole('button', { name: 'Ignore Stale Record & Start' })).toBeInTheDocument()
  expect(/[\u4e00-\u9fff]/.test(container.textContent ?? '')).toBe(false)
})

it.each([
  { phase: 'error', code: 'CRABOT_INSTANCE_ELEVATED', message: 'Elevated instance running' },
  { phase: 'error', code: 'CRABOT_START_FAILED', message: 'Failed to start' },
  { phase: 'stopped', code: undefined, message: 'Service stopped' },
  { phase: 'migration_required', code: 'CRABOT_DESKTOP_TAKEOVER_REQUIRED', message: 'Takeover required' },
] as const)('hides the stale runtime recovery action for phase=$phase code=$code', ({ phase, code, message }) => {
  mocks.desktopState = {
    phase,
    app_version: '1.0.0',
    platform: 'win32',
    ...(code ? { code } : {}),
    message,
  }
  render(
    <DesktopGate>
      <div>App</div>
    </DesktopGate>,
  )
  expect(screen.queryByRole('button', { name: '忽略旧运行记录并启动' })).toBeNull()
})
