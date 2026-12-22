import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router-dom'
import { useAuth } from '../../contexts/AuthContext'
import { Button } from '../Common/Button'
import { ChangePasswordDialog } from '../ChangePasswordDialog'
import { ExecutionProtectionNotice } from './ExecutionProtectionNotice'
import { isDesktop } from '../../services/desktop-host'

const PAGE_NAME_KEYS: { path: string; key: string }[] = [
  { path: '/desktop/diagnostics', key: 'header.pages.desktopDiagnostics' },
  { path: '/desktop/permissions', key: 'header.pages.desktopPermissions' },
  { path: '/chat', key: 'header.pages.chat' },
  { path: '/providers', key: 'header.pages.providers' },
  { path: '/companion', key: 'header.pages.companion' },
  { path: '/modules', key: 'header.pages.modules' },
  { path: '/memory', key: 'header.pages.memory' },
  { path: '/dialog-objects', key: 'header.pages.dialogObjects' },
  { path: '/agents/workers', key: 'header.pages.workers' },
  { path: '/agents', key: 'header.pages.agents' },
  { path: '/mcp-servers', key: 'header.pages.mcpServers' },
  { path: '/skills', key: 'header.pages.skills' },
  { path: '/subagents', key: 'header.pages.subagents' },
  { path: '/channels', key: 'header.pages.channels' },
  { path: '/traces', key: 'header.pages.traces' },
  { path: '/settings', key: 'header.pages.settings' },
]

export const Header: React.FC = () => {
  const { t } = useTranslation('nav')
  const { logout } = useAuth()
  const location = useLocation()
  const [showDialog, setShowDialog] = useState(false)

  const match = PAGE_NAME_KEYS.find(p => location.pathname.startsWith(p.path))
  const pageName = match ? t(match.key) : t('brand.name')

  return (
    <>
      <header className="app-header">
        <span className="app-header-page">{pageName}</span>
        <div className="app-header__actions">
          <ExecutionProtectionNotice />
          <Button variant="secondary" onClick={() => setShowDialog(true)}>{isDesktop ? t('header.browserPassword') : t('header.changePassword')}</Button>
          <Button variant="secondary" onClick={logout}>{isDesktop ? t('header.quitDesktop') : t('header.logout')}</Button>
        </div>
      </header>
      {showDialog && <ChangePasswordDialog onClose={() => setShowDialog(false)} />}
    </>
  )
}
