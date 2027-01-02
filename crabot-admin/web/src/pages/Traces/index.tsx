/**
 * P6-A §10：/traces 主入口 —— v3 Managers / Workers 双 tab。
 * legacy raw trace 清理入口已退役；磁盘生命周期由 Agent 统一 retention 负责。
 */
import React, { useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { MainLayout } from '../../components/Layout/MainLayout'
import { ManagersView } from './ManagersView'
import { WorkersView } from './WorkersView'
import { UsagePersonaView } from './UsagePersonaView'
import './TraceOverview.css'

type Tab = 'managers' | 'workers' | 'usage'

function resolveInitialTab(raw: string | null): Tab {
  if (raw === 'workers') return 'workers'
  if (raw === 'usage') return 'usage'
  return 'managers'
}

export const Traces: React.FC = () => {
  const { t } = useTranslation('tasks')
  const [searchParams] = useSearchParams()
  const [tab, setTab] = useState<Tab>(() => resolveInitialTab(searchParams.get('tab')))

  const activeLabel =
    tab === 'managers'
      ? t('overview.tabManagers')
      : tab === 'workers'
        ? t('overview.tabWorkers')
        : t('overview.tabUsage')

  return (
    <MainLayout>
      <div className="trace-overview">
        <header className="trace-overview__heading">
          <h1>{t('overview.title')}</h1>
        </header>
        <div className="trace-overview__tabs" role="tablist" aria-label={t('overview.tabsAria')}>
          <button className={tab === 'managers' ? 'is-active' : ''} type="button" role="tab" aria-selected={tab === 'managers'} onClick={() => setTab('managers')}>
            {t('overview.tabManagers')}
          </button>
          <button className={tab === 'workers' ? 'is-active' : ''} type="button" role="tab" aria-selected={tab === 'workers'} onClick={() => setTab('workers')}>
            {t('overview.tabWorkers')}
          </button>
          <button className={tab === 'usage' ? 'is-active' : ''} type="button" role="tab" aria-selected={tab === 'usage'} onClick={() => setTab('usage')}>
            {t('overview.tabUsage')}
          </button>
        </div>
        <div className="trace-overview__content" role="tabpanel" aria-label={activeLabel}>
          {tab === 'managers' ? <ManagersView /> : tab === 'workers' ? <WorkersView /> : <UsagePersonaView />}
        </div>
      </div>
    </MainLayout>
  )
}

export default Traces
