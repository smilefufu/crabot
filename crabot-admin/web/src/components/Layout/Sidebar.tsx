import { useTranslation } from 'react-i18next'
import { Link, useLocation } from 'react-router-dom'
import { useDialogApplications } from '../../contexts/DialogApplicationsContext'
import { useSystemVersion } from '../../hooks/useSystemVersion'
import { isDesktop, useDesktopState } from '../../services/desktop-host'
import { getNavigationGroups, navigationForPath } from './navigation'
import { CrabotLogo } from '../Common/CrabotLogo'
import { NavigationIcon } from './NavigationIcon'

export function Sidebar() {
  const { t } = useTranslation('nav')
  const { pathname } = useLocation()
  const { count } = useDialogApplications()
  const { state: version } = useSystemVersion()
  const desktop = useDesktopState()
  const groups = getNavigationGroups()
  const active = navigationForPath(pathname)
  const item = (id: string) => {
    const group = groups.find(entry => entry.id === id)!
    return <Link key={id} to={group.items[0].to} className={`sidebar-nav-item ${active?.id === id ? 'active' : ''}`}
      aria-current={active?.id === id ? 'page' : undefined}>
      <NavigationIcon name={id} />
      <span className="sidebar-nav-label">{group.label}<small>{group.hint}</small></span>
      {id === 'social' && count > 0 && <span className="sidebar-nav-badge" aria-label={t('aria.pendingApplications', { count })}>{count > 99 ? '99+' : count}</span>}
      {id === 'settings' && version?.upgrade_available && version.upgrade_capability !== 'system' && <span className="sidebar-nav-upgrade-dot" aria-label={t('aria.upgradeAvailable')} />}
    </Link>
  }
  return <aside className="sidebar">
    <Link className="sidebar-brand partner-identity" to="/companion" aria-current={pathname === '/companion' ? 'page' : undefined}>
      <CrabotLogo /><span><strong>{t('brand.name')}</strong><span className="sidebar-tagline">{t('brand.tagline')}</span><small>{t('brand.identityLink')}</small></span>
    </Link>
    <nav className="sidebar-nav" aria-label={t('aria.mainNav')}>
      <div className="sidebar-section"><div className="sidebar-section-label">{t('sections.daily')}</div>{['chat', 'tasks', 'workspace'].map(item)}</div>
      <div className="sidebar-section"><div className="sidebar-section-label">{t('sections.growth')}</div>{['memory', 'abilities', 'social'].map(item)}</div>
      <div className="partner-settings">{item('settings')}</div>
    </nav>
    <div className="sidebar-footer">{t('brand.name')}{isDesktop && desktop?.app_version ? ` ${desktop.app_version}` : ''}</div>
  </aside>
}
