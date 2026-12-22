import { Link } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { MainLayout } from '../components/Layout/MainLayout'
import { ComputerUseSetupCard } from './Settings/ComputerUseSetupCard'

export function DesktopPermissions() {
  const { t } = useTranslation('desktop')
  return <MainLayout>
    <h1>{t('permissions.title')}</h1>
    <p style={{ color: 'var(--text-secondary)', margin: '12px 0 24px', lineHeight: 1.7 }}>
      {t('permissions.description')}
    </p>
    <ComputerUseSetupCard />
    <section style={{ marginTop: 24 }}>
      <h2 style={{ fontSize: 18 }}>{t('permissions.taskPermissionsTitle')}</h2>
      <p style={{ color: 'var(--text-secondary)', margin: '12px 0', lineHeight: 1.7 }}>{t('permissions.taskPermissionsDescription')}</p>
      <Link to="/permission-templates">{t('permissions.manageTemplates')}</Link>
    </section>
  </MainLayout>
}
