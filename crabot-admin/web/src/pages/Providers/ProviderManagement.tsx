import React, { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from '../../i18n'
import { providerService } from '../../services/provider'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Drawer } from '../../components/Common/Drawer'
import { ConfirmModal } from '../../components/Common/ConfirmModal'
import { Tooltip } from '../../components/Common/Tooltip'
import { Button } from '../../components/Common/Button'
import { Input } from '../../components/Common/Input'
import { Select } from '../../components/Common/Select'
import { StatusBadge } from '../../components/Common/StatusBadge'
import { Loading } from '../../components/Common/Loading'
import { GlobalModelConfigCard } from './GlobalModelConfigCard'
import { ProviderDrawerDetail } from './ProviderDrawerDetail'
import { ProviderDrawerEdit } from './ProviderDrawerEdit'
import { ProviderDrawerCreate } from './ProviderDrawerCreate'
import { ProviderTestBadge, type ProviderTestState } from './ProviderTestBadge'
import { useToast } from '../../contexts/ToastContext'
import type { GlobalModelConfig, ModelProvider, ProviderStatus } from '../../types'
import { VendorLogo } from '../../components/Common/VendorLogo'
import { ModelCapabilities } from '../../components/Common/ModelCapabilities'
import { Link } from 'react-router-dom'

type DrawerMode = 'closed' | 'detail' | 'edit' | 'create'

/** 引导阶段：当前用户处于哪一步 */
type OnboardingStage = 'no_provider' | 'no_global' | 'ready'

const STEP_IDS: ReadonlyArray<OnboardingStage> = ['no_provider', 'no_global', 'ready']

export const ProviderManagement: React.FC = () => {
  const { t } = useTranslation('providers')
  const toast = useToast()

  const [providers, setProviders] = useState<ModelProvider[]>([])
  const [globalConfig, setGlobalConfig] = useState<GlobalModelConfig>({})
  const [loading, setLoading] = useState(true)
  const [providerReadError, setProviderReadError] = useState(false)
  const [configReadError, setConfigReadError] = useState(false)
  const [configLoaded, setConfigLoaded] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | ProviderStatus>('all')
  const [globalExpanded, setGlobalExpanded] = useState(false)

  const [drawerMode, setDrawerMode] = useState<DrawerMode>('closed')
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null)

  const [deleteTarget, setDeleteTarget] = useState<ModelProvider | null>(null)
  const [deleteWarning, setDeleteWarning] = useState<{ title: string; items: string[]; note: string } | null>(null)
  const [deleting, setDeleting] = useState(false)

  const [providerTestResults, setProviderTestResults] = useState<Record<string, ProviderTestState>>({})

  const refreshGlobalConfig = useCallback(async () => {
    try {
      const cfg = await providerService.getGlobalConfig()
      setGlobalConfig(cfg)
      setConfigReadError(false)
    } catch {
      setConfigReadError(true)
    } finally {
      setConfigLoaded(true)
    }
  }, [])

  const loadProviders = useCallback(async () => {
    try {
      setLoading(true)
      const response = await providerService.listProviders()
      setProviders(response.items)
      setProviderReadError(false)
    } catch (err) {
      setProviderReadError(true)
      toast.error(err instanceof Error ? err.message : i18n.t('providers:management.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [toast])

  useEffect(() => {
    loadProviders()
    refreshGlobalConfig()
  }, [loadProviders, refreshGlobalConfig])

  const selectedProvider = providers.find(p => p.id === selectedProviderId) || null

  const filtered = providers.filter(p => {
    if (statusFilter !== 'all' && p.status !== statusFilter) return false
    if (searchQuery && !p.name.toLowerCase().includes(searchQuery.toLowerCase())) return false
    return true
  })

  const stage: OnboardingStage =
    providers.length === 0
      ? 'no_provider'
      : !globalConfig.default_llm_provider_id || !globalConfig.default_llm_model_id
        ? 'no_global'
        : 'ready'

  const stageIndex = STEP_IDS.indexOf(stage)

  // 选择全局默认 LLM 时，下拉的 provider 仍然存在（避免悬空引用）
  const selectedGlobalProvider = providers.find(p => p.id === globalConfig.default_llm_provider_id)

  const handleCardClick = (provider: ModelProvider) => {
    setSelectedProviderId(provider.id)
    setDrawerMode('detail')
  }

  const handleTestProvider = async (e: React.MouseEvent, id: string) => {
    e.stopPropagation()
    setProviderTestResults(prev => ({ ...prev, [id]: { status: 'pending' } }))
    try {
      const result = await providerService.testProvider(id)
      setProviderTestResults(prev => ({
        ...prev,
        [id]: { status: result.success ? 'success' : 'error', latency_ms: result.latency_ms, error: result.error },
      }))
      await loadProviders()
    } catch (err) {
      setProviderTestResults(prev => ({
        ...prev,
        [id]: { status: 'error', error: err instanceof Error ? err.message : t('management.testFailed') },
      }))
    }
  }

  const handleDeleteRequest = async (provider: ModelProvider) => {
    setDeleteTarget(provider)
    try {
      const { references } = await providerService.getReferences(provider.id)
      if (references.length > 0) {
        setDeleteWarning({
          title: t('management.inUseTitle'),
          items: references,
          note: t('management.inUseNote'),
        })
      } else {
        setDeleteWarning(null)
      }
    } catch {
      setDeleteWarning(null)
    }
  }

  const handleDeleteConfirm = async () => {
    if (!deleteTarget) return
    const deletedId = deleteTarget.id
    const wasGlobalDefault = deletedId === globalConfig.default_llm_provider_id
    try {
      setDeleting(true)
      await providerService.deleteProvider(deletedId)
      toast.success(t('management.deleted'))
      if (selectedProviderId === deletedId) {
        setDrawerMode('closed')
        setSelectedProviderId(null)
      }
      // 测试结果按 id 索引，被删 provider 的条目永远查不到了，顺手清掉
      setProviderTestResults(prev => {
        const { [deletedId]: _removed, ...rest } = prev
        return rest
      })
      await loadProviders()
      // 全局默认指向自身已被删，引用悬空，需要重拉看 admin 是否清掉了
      if (wasGlobalDefault) await refreshGlobalConfig()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('management.deleteFailed'))
    } finally {
      setDeleting(false)
      setDeleteTarget(null)
      setDeleteWarning(null)
    }
  }

  const handleDeleteCancel = () => {
    setDeleteTarget(null)
    setDeleteWarning(null)
  }

  const handleDrawerClose = () => {
    setDrawerMode('closed')
    setSelectedProviderId(null)
  }

  const handleEditSave = async () => {
    await loadProviders()
    setDrawerMode('detail')
  }

  const handleCreated = async (providerId: string) => {
    await loadProviders()
    setSelectedProviderId(providerId)
    setDrawerMode('detail')
  }

  const handleGlobalConfigChanged = async () => {
    await refreshGlobalConfig()
    setGlobalExpanded(false)
  }

  const openCreateDrawer = () => {
    setSelectedProviderId(null)
    setDrawerMode('create')
  }

  if (!configLoaded || (loading && providers.length === 0)) return <MainLayout><Loading /></MainLayout>
  if (providerReadError || configReadError) return <MainLayout><h1>{t('title')}</h1><p role="alert">{t('management.readError')}</p><Button onClick={() => { void loadProviders(); void refreshGlobalConfig() }}>{t('management.recheck')}</Button></MainLayout>

  return (
    <MainLayout>
      <div className="provider-management">
        <div className="provider-list-area">
          <header className="provider-page-header">
            <div className="provider-page-title-row">
              <h1 className="provider-page-title">{t('title')}</h1>
            </div>
            <p className="provider-page-lede">
              {t('management.lede')}
            </p>
          </header>

          {/* 步骤导航：永远渲染，告知用户当前在第几步 */}
          {stage !== 'ready' && <Stepper currentIndex={stageIndex} />}

          {/* 阶段 A：尚无供应商 — 大幅引导，不渲染全局模型卡 */}
          {stage === 'no_provider' && (
            <NoProviderHero onCreate={openCreateDrawer} />
          )}

          {/* 阶段 B：已有供应商但未设全局默认 — 醒目招呼条 */}
          {stage === 'no_global' && (
            <ProviderCallout
              variant="attention"
              mark="[02]"
              title={t('management.nextStepTitle')}
              sub={t('management.nextStepSub')}
              collapsedHint="+"
              expanded={globalExpanded}
              onToggle={() => setGlobalExpanded(v => !v)}
              providers={providers}
              onChanged={handleGlobalConfigChanged}
            />
          )}

          {/* 阶段 C：完成态 — 紧凑摘要，可展开编辑 */}
          {stage === 'ready' && (
            <ProviderCallout
              variant="ready"
              mark=""
              title={
                <>
                  {t('management.defaultModelTitle')}
                  <span className="provider-callout-value">
                    {selectedGlobalProvider
                      ? `${selectedGlobalProvider.name} · ${globalConfig.default_llm_model_id ?? ''}`
                      : (globalConfig.default_llm_model_id ?? '')}
                  </span>
                </>
              }
              sub={t('management.defaultModelSub')}
              collapsedHint={t('management.changeModel')}
              expanded={globalExpanded}
              onToggle={() => setGlobalExpanded(v => !v)}
              providers={providers}
              onChanged={handleGlobalConfigChanged}
            />
          )}

          {stage === 'ready' && <><ModelCapabilities model={selectedGlobalProvider?.models.find(model => model.model_id === globalConfig.default_llm_model_id) ?? {}} /><Link to="/chat">{t('management.goChat')}</Link></>}

          {/* providers 列表 — 阶段 A 不显示（用户还没创建过任何 provider） */}
          {stage !== 'no_provider' && (
            <section className="provider-list-section">
              <div className="provider-list-section-header">
                <div>
                  <h2 className="provider-section-title">{t('management.connectedProviders')}</h2>
                  <span className="provider-section-count">{t('management.providerCount', { count: providers.length })}</span>
                </div>
                <Button variant="primary" onClick={openCreateDrawer}>{t('management.addProvider')}</Button>
              </div>

              <div className="provider-search-bar">
                <Input
                  placeholder={t('management.searchPlaceholder')}
                  value={searchQuery}
                  onChange={e => setSearchQuery(e.target.value)}
                />
                <Select
                  options={[
                    { value: 'all', label: t('management.filterAll') },
                    { value: 'active', label: t('management.filterActive') },
                    { value: 'inactive', label: t('management.filterInactive') },
                    { value: 'error', label: t('management.filterError') },
                  ]}
                  value={statusFilter}
                  onChange={e => setStatusFilter(e.target.value as 'all' | ProviderStatus)}
                />
              </div>

              <div className="provider-cards">
                {filtered.length === 0 ? (
                  <p className="provider-empty-search">{t('management.emptySearch')}</p>
                ) : (
                  filtered.map(provider => {
                    const testResult = providerTestResults[provider.id]
                    const isDefault = provider.id === globalConfig.default_llm_provider_id
                    return (
                      <div
                        key={provider.id}
                        className={`provider-card ${selectedProviderId === provider.id ? 'selected' : ''}`}
                        onClick={() => handleCardClick(provider)}
                      >
                        <div className="provider-card-header">
                          <div className="provider-card-name">
                            <VendorLogo vendorId={provider.preset_vendor} name={provider.name} />
                            <span>{provider.name}</span>
                            <span className="provider-card-type">{provider.type}</span>
                            <StatusBadge status={provider.status}>
                              {provider.status === 'active' ? t('management.statusActiveSaved') : provider.status === 'inactive' ? t('management.statusInactive') : t('management.statusError')}
                            </StatusBadge>
                            {isDefault && <span className="provider-card-default-tag">{t('management.defaultTag')}</span>}
                          </div>
                          <div className="provider-card-actions">
                            <span className="provider-card-models">
                              {t('management.modelCount', { count: provider.models.length })}
                            </span>
                            <ProviderTestBadge
                              result={testResult}
                              successTooltip={t('management.testSuccessTooltip')}
                              showErrorText
                              idleButton={
                                <Tooltip content={t('management.testIdleTooltip')}>
                                  <Button
                                    variant="secondary"
                                    size="sm"
                                    onClick={e => handleTestProvider(e, provider.id)}
                                  >
                                    {t('management.testButton')}
                                  </Button>
                                </Tooltip>
                              }
                            />
                          </div>
                        </div>
                        <div className="provider-card-meta">{provider.endpoint}</div>
                      </div>
                    )
                  })
                )}
              </div>
            </section>
          )}
        </div>

        <Drawer open={drawerMode !== 'closed'} onClose={handleDrawerClose}>
          {drawerMode === 'detail' && selectedProvider && (
            <ProviderDrawerDetail
              key={selectedProvider.id}
              provider={selectedProvider}
              onEdit={() => setDrawerMode('edit')}
              onDelete={() => handleDeleteRequest(selectedProvider)}
              onRefresh={loadProviders}
            />
          )}
          {drawerMode === 'edit' && selectedProvider && (
            <ProviderDrawerEdit
              provider={selectedProvider}
              onSave={handleEditSave}
              onCancel={() => setDrawerMode('detail')}
            />
          )}
          {drawerMode === 'create' && (
            <ProviderDrawerCreate
              onCreated={handleCreated}
              onCancel={handleDrawerClose}
            />
          )}
        </Drawer>
      </div>

      <ConfirmModal
        open={deleteTarget !== null}
        onConfirm={handleDeleteConfirm}
        onCancel={handleDeleteCancel}
        title={t('management.deleteTitle')}
        message={t('management.deleteMessage', { name: deleteTarget?.name ?? '' })}
        warning={deleteWarning || undefined}
        confirmText={t('management.deleteConfirm')}
        confirmVariant="danger"
        loading={deleting}
      />
    </MainLayout>
  )
}

// ============================================================================
// 子组件
// ============================================================================

const Stepper: React.FC<{ currentIndex: number }> = ({ currentIndex }) => {
  const { t } = useTranslation('providers')
  return (
    <ol className="provider-stepper" aria-label={t('steps.ariaLabel')}>
      {STEP_IDS.map((stepId, idx) => {
        const state = idx < currentIndex ? 'done' : idx === currentIndex ? 'active' : 'pending'
        return (
          <li key={stepId} className={`provider-step provider-step-${state}`}>
            <span className="provider-step-num">{`[${String(idx + 1).padStart(2, '0')}]`}</span>
            <div className="provider-step-text">
              <span className="provider-step-label">{t(`steps.${stepId}.label`)}</span>
              <span className="provider-step-sub">{t(`steps.${stepId}.sub`)}</span>
            </div>
            {idx < STEP_IDS.length - 1 && <span className="provider-step-rail" aria-hidden />}
          </li>
        )
      })}
    </ol>
  )
}

const NoProviderHero: React.FC<{ onCreate: () => void }> = ({ onCreate }) => {
  const { t } = useTranslation('providers')
  return (
    <section className="provider-hero">
      <div className="provider-hero-mark">[01]</div>
      <h2 className="provider-hero-title">{t('hero.title')}</h2>
      <p className="provider-hero-lede">{t('hero.lede')}</p>
      <ul className="provider-hero-bullets">
        <li>
          <span className="provider-hero-bullet-h">{t('hero.presetTitle')}</span>
          <span>{t('hero.presetDesc')}</span>
        </li>
        <li>
          <span className="provider-hero-bullet-h">{t('hero.manualTitle')}</span>
          <span>{t('hero.manualDesc')}</span>
        </li>
      </ul>
      <div className="provider-hero-cta-row">
        <Button variant="primary" onClick={onCreate}>{t('hero.startButton')}</Button>
        <span className="provider-hero-note">{t('hero.supportedNote')}</span>
      </div>
    </section>
  )
}

interface ProviderCalloutProps {
  /** 视觉变体：attention=脉冲招呼、ready=完成态摘要 */
  variant: 'attention' | 'ready'
  mark: string
  title: React.ReactNode
  sub: React.ReactNode
  /** 折叠态右侧小标，展开态会被 "−" 替换 */
  collapsedHint: string
  expanded: boolean
  onToggle: () => void
  providers: ModelProvider[]
  onChanged: () => void
}

const ProviderCallout: React.FC<ProviderCalloutProps> = ({
  variant, mark, title, sub, collapsedHint, expanded, onToggle, providers, onChanged,
}) => {
  return (
    <section className={`provider-callout provider-callout-${variant} ${expanded ? 'is-expanded' : ''}`}>
      <button type="button" className="provider-callout-summary" onClick={onToggle}>
        {mark && <span className="provider-callout-mark">{mark}</span>}
        <div className="provider-callout-text">
          <span className="provider-callout-title">{title}</span>
          <span className="provider-callout-sub">{sub}</span>
        </div>
        <span className="provider-callout-chevron">{expanded ? '−' : collapsedHint}</span>
      </button>
      {expanded && (
        <div className="provider-callout-body">
          <GlobalModelConfigCard providers={providers} onSaved={onChanged} embedded />
        </div>
      )}
    </section>
  )
}
