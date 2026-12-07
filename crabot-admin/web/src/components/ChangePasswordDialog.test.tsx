import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import { ChangePasswordDialog } from './ChangePasswordDialog'

const mocks = vi.hoisted(() => ({
  getMe: vi.fn(),
  changePassword: vi.fn(),
  reconnect: vi.fn(),
  openExternal: vi.fn(),
  logout: vi.fn(),
  success: vi.fn(),
  info: vi.fn(),
  desktopState: undefined as { phase: 'ready'; instance_id: string; generation: string; admin_url: string } | undefined,
}))
vi.mock('../services/auth', () => ({ authService: mocks }))
vi.mock('../services/desktop-host', () => ({
  isDesktop: true,
  desktopBridge: { reconnect: mocks.reconnect, openExternal: mocks.openExternal },
  useDesktopState: () => mocks.desktopState,
}))
vi.mock('../contexts/AuthContext', () => ({ useAuth: () => ({ logout: mocks.logout }) }))
vi.mock('../contexts/ToastContext', () => ({ useToast: () => ({ success: mocks.success, info: mocks.info }) }))
beforeEach(() => {
  vi.clearAllMocks()
  mocks.desktopState = undefined
  mocks.changePassword.mockResolvedValue(undefined)
  mocks.openExternal.mockResolvedValue(true)
})

it('first desktop browser password needs no old password and never quits the app', async () => {
  mocks.getMe.mockResolvedValue({ is_temp: false, password_configured: false, auth_method: 'desktop' })
  const close = vi.fn()
  render(<ChangePasswordDialog onClose={close} />)
  await waitFor(() => expect(mocks.getMe).toHaveBeenCalledOnce())
  expect(screen.queryByLabelText('旧密码')).toBeNull()
  fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'new-password' } })
  fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'new-password' } })
  await waitFor(() => expect(screen.getByRole('button', { name: '确定' })).not.toBeDisabled())
  fireEvent.click(screen.getByRole('button', { name: '确定' }))
  await waitFor(() => expect(close).toHaveBeenCalledOnce())
  expect(mocks.changePassword).toHaveBeenCalledWith({ new_password: 'new-password' })
  expect(mocks.reconnect).toHaveBeenCalledOnce()
  expect(mocks.logout).not.toHaveBeenCalled()
})

it('an existing browser password still requires the old password', async () => {
  mocks.getMe.mockResolvedValue({ is_temp: true, password_configured: true, auth_method: 'desktop' })
  render(<ChangePasswordDialog onClose={vi.fn()} />)
  const old = await screen.findByLabelText('旧密码')
  fireEvent.change(screen.getByLabelText('新密码'), { target: { value: 'new-password' } })
  fireEvent.change(screen.getByLabelText('确认新密码'), { target: { value: 'new-password' } })
  expect(screen.getByRole('button', { name: '确定' })).toBeDisabled()
  fireEvent.change(old, { target: { value: 'existing-password' } })
  fireEvent.click(screen.getByRole('button', { name: '确定' }))
  await waitFor(() => expect(mocks.changePassword).toHaveBeenCalledWith({ old_password: 'existing-password', new_password: 'new-password' }))
})

it('shows current desktop admin_url with copy and open actions when ready', async () => {
  mocks.desktopState = { phase: 'ready', instance_id: 'a'.repeat(64), generation: '11111111-1111-4111-8111-111111111111', admin_url: 'http://127.0.0.1:18300' }
  mocks.getMe.mockResolvedValue({ is_temp: false, password_configured: false, auth_method: 'desktop' })
  render(<ChangePasswordDialog onClose={vi.fn()} />)
  await waitFor(() => expect(mocks.getMe).toHaveBeenCalledOnce())
  expect(screen.getByText('http://127.0.0.1:18300')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '打开' }))
  expect(mocks.openExternal).toHaveBeenCalledWith('http://127.0.0.1:18300')
})
