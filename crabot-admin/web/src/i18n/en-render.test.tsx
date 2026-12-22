import { describe, expect, it, beforeEach, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import i18n, { syncLocaleAfterAuth } from './index'
import { api } from '../services/api'
import { Sidebar } from '../components/Layout/Sidebar'
import { Header } from '../components/Layout/Header'
import { DesktopWelcome } from '../pages/DesktopWelcome'
import { DesktopGate } from '../components/DesktopGate'
import { LanguageSettingsCard } from '../pages/Settings/LanguageSettingsCard'
import { ToastProvider } from '../contexts/ToastContext'
import { AuthProvider } from '../contexts/AuthContext'
import { DialogApplicationsProvider } from '../contexts/DialogApplicationsContext'

const CJK_RE = /[\u4e00-\u9fff]/

vi.mock('../services/api', () => ({
  api: {
    get: vi.fn().mockResolvedValue({ config: { locale: 'en' } }),
    patch: vi.fn().mockResolvedValue({ config: { locale: 'en' } }),
    put: vi.fn().mockResolvedValue({ config: { locale: 'en' } }),
  },
  getWebClient: () => ({
    request: vi.fn().mockResolvedValue({ items: [], configured: true, has_model: false }),
  }),
  fetchAdmin: vi.fn().mockResolvedValue(new Response('{}', { status: 200 })),
}))

vi.mock('../contexts/DialogApplicationsContext', () => ({
  DialogApplicationsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useDialogApplications: () => ({ count: 0, refresh: vi.fn() }),
}))

vi.mock('../hooks/useSystemVersion', () => ({
  useSystemVersion: () => ({ state: null }),
}))

describe('English locale rendering smoke tests', () => {
  beforeEach(async () => {
    await i18n.changeLanguage('en')
  })

  it('renders Sidebar with confirmed English glossary and no stray Chinese', () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/chat']}>
        <Sidebar />
      </MemoryRouter>,
    )
    const text = container.textContent ?? ''
    expect(text).toContain('Your AI Partner')
    expect(text).toContain('Daily')
    expect(text).toContain('Growth')
    expect(text).toContain('Capabilities')
    expect(text).toContain('Connections')
    expect(CJK_RE.test(text)).toBe(false)
  })

  it('renders Header in English without adding a header language switcher', () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/providers']}>
        <AuthProvider>
          <ToastProvider>
            <DialogApplicationsProvider>
              <Header />
            </DialogApplicationsProvider>
          </ToastProvider>
        </AuthProvider>
      </MemoryRouter>,
    )
    const text = container.textContent ?? ''
    expect(text).toContain('Model Providers')
    expect(screen.queryByRole('group', { name: 'Language' })).toBeNull()
    expect(CJK_RE.test(text)).toBe(false)
  })

  it('renders DesktopWelcome with LanguageSwitcher in English', async () => {
    const { container } = render(
      <MemoryRouter>
        <DesktopWelcome />
      </MemoryRouter>,
    )
    expect(screen.getByRole('group', { name: 'Language' })).toBeInTheDocument()
    expect(container.textContent ?? '').toContain('Your AI Partner')
  })

  it('renders DesktopGate in English on non-desktop browser mode', () => {
    const { container } = render(
      <DesktopGate>
        <div>Child Ready</div>
      </DesktopGate>,
    )
    expect(container.textContent).toContain('Child Ready')
  })

  it('renders LanguageSettingsCard in English with expected options', () => {
    render(
      <ToastProvider>
        <LanguageSettingsCard />
      </ToastProvider>,
    )
    expect(screen.getByText('Language')).toBeInTheDocument()
    expect(screen.getByText('Follow System')).toBeInTheDocument()
    expect(screen.getByText('简体中文')).toBeInTheDocument()
    expect(screen.getByText('English')).toBeInTheDocument()
  })

  it('does not write failed remote locale to Desktop and keeps previous language on save error', async () => {
    const setDesktopLocale = vi.fn().mockResolvedValue('zh-CN')
    window.crabotDesktop = { setLocale: setDesktopLocale } as never
    vi.mocked(api.patch).mockRejectedValueOnce(new Error('network error'))
    localStorage.setItem('crabot_locale', 'en')
    try {
      render(
        <ToastProvider>
          <LanguageSettingsCard />
        </ToastProvider>,
      )
      fireEvent.click(screen.getByDisplayValue('zh-CN'))
      await waitFor(() => {
        expect(screen.getByText('Failed to save language preference')).toBeInTheDocument()
      })
      expect(api.patch).toHaveBeenCalledWith('/model-config/global', { locale: 'zh-CN' })
      expect(i18n.language).toBe('en')
      expect(localStorage.getItem('crabot_locale')).toBe('en')
      expect(setDesktopLocale).not.toHaveBeenCalledWith('zh-CN')
    } finally {
      delete window.crabotDesktop
    }
  })

  it('uses GET /model-config/global when syncing locale after auth', async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ config: { locale: 'zh-CN' } })
    await syncLocaleAfterAuth()
    expect(api.get).toHaveBeenCalledWith('/model-config/global')
    expect(i18n.language).toBe('zh-CN')
  })
})
