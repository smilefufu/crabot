import { describe, expect, it, beforeEach, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import i18n from './index'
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
})
