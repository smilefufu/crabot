import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { ComputerUseSetupCard } from './ComputerUseSetupCard'
import { computerUseService, type ComputerUseSetupStatus } from '../../services/computerUse'
vi.mock('../../services/computerUse', async load => {
  const real: any = await load()
  return { ...real, computerUseService: { status: vi.fn(), start: vi.fn(), cancel: vi.fn(), reveal: vi.fn() } }
})
vi.mock('../../contexts/ToastContext', () => ({ useToast: () => ({ error: vi.fn(), success: vi.fn() }) }))
const status: ComputerUseSetupStatus = { enabled: true, standard: true, host: { platform: 'darwin', hostname: 'CRABOT 的电脑', session: 'active' },
  permissions: { accessibility: 'granted', screen_recording: 'missing' }, capture: { status: 'unverified' }, runtime: { state: 'uninitialized' }, app_path: '/fixture/CuaDriver.app' }
beforeEach(() => { vi.clearAllMocks(); vi.mocked(computerUseService.status).mockResolvedValue(structuredClone(status)); vi.mocked(computerUseService.cancel).mockResolvedValue(status) })
afterEach(() => { vi.useRealTimers() })
const show = () => render(<MemoryRouter><ComputerUseSetupCard /></MemoryRouter>)
describe('guided desktop setup UI', () => {
  it('explains a missing instance desktop and blocks host setup even with an active GUI session', async () => {
    vi.mocked(computerUseService.status).mockResolvedValue({ ...status, host: { ...status.host, platform: 'linux' },
      reason: 'COMPUTER_USE_MANAGED_DESKTOP_REQUIRED', app_path: undefined })
    show()
    expect(await screen.findByText('已启用 · 缺少受管桌面')).toBeTruthy()
    expect(screen.getByText(/请管理员在「执行保护」中检查本实例状态/)).toBeTruthy()
    expect(screen.queryByText(/运行 CRABOT 的电脑/)).toBeNull()
    expect((screen.getByRole('button', { name: '设置桌面控制' }) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '重新检查' }) as HTMLButtonElement).disabled).toBe(false)
    expect(computerUseService.start).not.toHaveBeenCalled()
  })
  it('explains a failed native check even when an old report has no reason field', async () => {
    vi.mocked(computerUseService.status).mockResolvedValue({ ...status, permissions: { accessibility: 'granted', screen_recording: 'granted' },
      runtime: { state: 'ready', checks: [{ name: 'ax_capability', status: 'fail' }] } })
    show()
    expect(await screen.findByText(/原生控件读取未通过/)).toBeTruthy()
  })
  it('bounds automatic diagnostic waiting without starting a human setup or claiming failure', async () => {
    vi.useFakeTimers()
    vi.mocked(computerUseService.status).mockResolvedValue({ ...status, runtime: { state: 'ready', reason: 'COMPUTER_USE_DIAGNOSTICS_PENDING' } })
    await act(async () => { show() })
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    const calls = vi.mocked(computerUseService.status).mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(10000) })
    expect(computerUseService.status).toHaveBeenCalledTimes(calls)
    expect(screen.getByText(/检查尚未完成/)).toBeTruthy()
    expect(computerUseService.start).not.toHaveBeenCalled()
  })
  it('explains Windows background checks and labels the dated previous report during refresh', async () => {
    const windows = { ...status, host: { ...status.host, platform: 'win32' }, permissions: { accessibility: 'not_applicable' as const, screen_recording: 'not_applicable' as const }, runtime: { state: 'ready' as const,
      reason: 'COMPUTER_USE_DIAGNOSTICS_PENDING', checks_at: new Date().toISOString(), checks: [{ name: 'ax_capability', status: 'pass' as const }] } }
    vi.mocked(computerUseService.status).mockResolvedValue(windows)
    vi.mocked(computerUseService.start).mockResolvedValue({ ...windows, setup: { setup_id: 'windows', phase: 'capture', expires_at: new Date(Date.now() + 180000).toISOString() } })
    const page = show(); await screen.findByText(/正在复查桌面能力/)
    fireEvent.click(screen.getByRole('button', { name: '设置桌面控制' }))
    expect(await screen.findByText(/通常不会弹出系统授权窗口/)).toBeTruthy()
    expect(screen.getByText(/下方为上次结果/)).toBeTruthy()
    expect(screen.getByText('待验证')).toBeTruthy()
    page.unmount()
  })
  it('shows actual missing permission separately from enabled and never requests on mount', async () => {
    vi.mocked(computerUseService.status).mockResolvedValue({ ...status, runtime: { state: 'uninitialized', checks: [{ name: 'ax_capability', status: 'fail' }] } })
    show()
    expect(await screen.findByText('已启用 · 尚需屏幕录制授权')).toBeTruthy()
    expect(screen.getByText(/运行 CRABOT 的电脑/)).toBeTruthy()
    expect(computerUseService.start).not.toHaveBeenCalled()
  })
  it('starts only from a human click and cancels its exact operation on leaving', async () => {
    vi.mocked(computerUseService.start).mockResolvedValue({ ...status, setup: { setup_id: 'current', phase: 'permissions', expires_at: new Date(Date.now() + 180000).toISOString() } })
    const page = show(); await screen.findByText(/尚需屏幕录制授权/)
    fireEvent.click(screen.getByRole('button', { name: '设置桌面控制' }))
    expect(await screen.findByText(/CuaDriver 是 CRABOT/)).toBeTruthy()
    expect(screen.getByText('1. 辅助功能')).toBeTruthy(); expect(screen.getByText('2. 屏幕与系统音频录制')).toBeTruthy()
    page.unmount()
    expect(computerUseService.cancel).toHaveBeenCalledWith('current')
  })
  it('cancels even when the accepted POST arrives after the page was closed', async () => {
    let finish!: (value: ComputerUseSetupStatus) => void
    vi.mocked(computerUseService.start).mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const page = show(); await screen.findByText(/尚需屏幕录制授权/)
    fireEvent.click(screen.getByRole('button', { name: '设置桌面控制' })); page.unmount()
    finish({ ...status, setup: { setup_id: 'late', phase: 'capture', expires_at: new Date().toISOString() } })
    await waitFor(() => expect(computerUseService.cancel).toHaveBeenCalledWith('late'))
  })
  it('requests cancellation with keepalive when the browser page exits', async () => {
    vi.mocked(computerUseService.start).mockResolvedValue({ ...status, setup: { setup_id: 'leaving', phase: 'permissions', expires_at: new Date(Date.now() + 180000).toISOString() } })
    show(); await screen.findByText(/尚需屏幕录制授权/)
    fireEvent.click(screen.getByRole('button', { name: '设置桌面控制' }))
    await screen.findByText(/CuaDriver 是 CRABOT/)
    fireEvent(window, new Event('pagehide'))
    expect(computerUseService.cancel).toHaveBeenCalledWith('leaving', true)
  })
  it('keeps disabled and no-GUI conditions visible without asking the user to find an App', async () => {
    vi.mocked(computerUseService.status).mockResolvedValue({ ...status, enabled: false })
    show()
    expect(await screen.findByText('已禁用')).toBeTruthy()
    expect(screen.getByRole('button', { name: '设置桌面控制' })).toBeDisabled()
  })
  it('shows non-mac native prerequisites without macOS grant instructions', async () => {
    const windows: ComputerUseSetupStatus = { ...status, host: { platform: 'win32', hostname: '测试电脑', session: 'active' },
      permissions: { accessibility: 'not_applicable', screen_recording: 'not_applicable' }, capture: { status: 'verified' },
      runtime: { state: 'ready', checks: [{ name: 'session_active', status: 'pass' }, { name: 'ax_capability', status: 'fail' }] } }
    vi.mocked(computerUseService.status).mockResolvedValue(windows)
    vi.mocked(computerUseService.start).mockResolvedValue(windows)
    show(); await screen.findByText('已启用 · 桌面环境检查未通过')
    fireEvent.click(screen.getByRole('button', { name: '设置桌面控制' }))
    expect(await screen.findByText('原生控件读取')).toBeTruthy()
    expect(screen.getByText('未通过')).toBeTruthy()
    expect(screen.queryByText('1. 辅助功能')).toBeNull()
    expect(screen.getByText(/Windows/)).toBeTruthy()
  })
})
