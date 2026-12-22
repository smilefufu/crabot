import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useNavigate } from 'react-router-dom'
import { ModelClient, type ModelChoiceProvider } from 'crabot-client'
import { getWebClient } from '../services/api'
import { useServerScope } from '../services/server-state'
import { ProviderDrawerCreate } from './Providers/ProviderDrawerCreate'
import { Modal } from '../components/Common/Modal'
import { ExecutionProtectionNotice } from '../components/Layout/ExecutionProtectionNotice'
import { Button } from '../components/Common/Button'
import { Select } from '../components/Common/Select'
import { CrabotLogo } from '../components/Common/CrabotLogo'
import { ModelCapabilities } from '../components/Common/ModelCapabilities'
import { LanguageSwitcher } from '../components/Common/LanguageSwitcher'
import { isDesktop } from '../services/desktop-host'
import './DesktopWelcome.css'

export function DesktopWelcome() {
  const { t } = useTranslation('welcome')
  const navigate = useNavigate(), scope = useServerScope()
  const client = useMemo(() => new ModelClient(getWebClient()), [scope])
  const [phase, setPhase] = useState<'checking' | 'setup' | 'error'>('checking')
  const [providers, setProviders] = useState<ModelChoiceProvider[]>([])
  const [providerId, setProviderId] = useState(''), [modelId, setModelId] = useState('')
  const [creating, setCreating] = useState(false), [saving, setSaving] = useState(false)
  const [error, setError] = useState(''), [mustCheck, setMustCheck] = useState(false)
  const [needsSlotFix, setNeedsSlotFix] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const mounted = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    const abort = new AbortController()
    setPhase('checking'); setError(''); setNeedsSlotFix(false)
    void (async () => {
      if (await client.hasManagerModel({ signal: abort.signal })) { if (!abort.signal.aborted) navigate('/chat', { replace: true }); return }
      const choices = (await client.choices({ signal: abort.signal })).items.filter(provider => provider.status === 'active' && provider.models.some(model => model.type === 'llm'))
      if (abort.signal.aborted) return
      setProviders(choices); setPhase('setup'); setMustCheck(false)
      setProviderId(previous => choices.some(provider => provider.id === previous) ? previous : choices[0]?.id ?? '')
    })().catch(() => { if (!abort.signal.aborted) { setError(t('onboarding.readError')); setPhase('error') } })
    return () => abort.abort()
  }, [client, navigate, refresh, t])
  const selectingModel = providers.length > 0
  const modelCount = providers.reduce((total, provider) => total + provider.models.filter(model => model.type === 'llm').length, 0)
  const selected = providers.find(provider => provider.id === providerId)
  const models = selected?.models.filter(model => model.type === 'llm') ?? []
  const chosen = models.find(model => model.model_id === modelId)?.model_id ?? models[0]?.model_id ?? ''
  const save = useCallback(async () => {
    if (!providerId || !chosen || saving || mustCheck) return
    setSaving(true); setError('')
    try {
      await client.selectDefault({ provider_id: providerId, model_id: chosen })
      if (!mounted.current) return
      const ready = await client.hasManagerModel()
      if (!mounted.current) return
      if (ready) navigate('/chat')
      else {
        setMustCheck(true); setNeedsSlotFix(true)
        setError(t('onboarding.slotFixError'))
      }
    } catch {
      setMustCheck(true); setError(t('onboarding.saveUnconfirmedError'))
    } finally { setSaving(false) }
  }, [client, providerId, chosen, saving, mustCheck, navigate, t])
  return <main className="desktop-welcome" style={{ position: 'relative' }}>
    <div style={{ position: 'absolute', top: 16, right: 16, zIndex: 10 }}>
      <LanguageSwitcher />
    </div>
    <ExecutionProtectionNotice />
    <section className="desktop-welcome-card">
      <div className="model-setup-brand"><CrabotLogo /><span><strong>{t('onboarding.brandName')}</strong><small>{t('onboarding.brandTagline')}</small></span></div>
      <h1>{selectingModel ? t('onboarding.titleSelectModel') : t('onboarding.titleAddProvider')}</h1>
      <p>{selectingModel ? t('onboarding.subtitleSelectModel') : t('onboarding.subtitleAddProvider')}</p>
      <ol className="desktop-welcome-steps"><li aria-current={!selectingModel ? 'step' : undefined}>{selectingModel ? t('onboarding.stepConnectProviderDone') : t('onboarding.stepConnectProvider')}</li><li aria-current={selectingModel ? 'step' : undefined}>{t('onboarding.stepSelectModel')}</li><li>{t('onboarding.stepFirstMessage')}</li></ol>
      {phase === 'checking' ? <p role="status">{t('onboarding.checking')}</p> : <>
        {providers.length > 0 && phase === 'setup' && <div className="desktop-welcome-models">
          <p role="status">{t('onboarding.providerSummary', { providerCount: providers.length, modelCount })}</p>
          <Select label={t('onboarding.providerLabel')} value={providerId} options={providers.map(provider => ({ value: provider.id, label: provider.name }))}
            disabled={saving} onChange={event => { setProviderId(event.target.value); setModelId('') }} />
          <Select label={t('onboarding.defaultModelLabel')} value={chosen} options={models.map(model => ({ value: model.model_id, label: model.display_name }))}
            disabled={saving} onChange={event => setModelId(event.target.value)} />
          <ModelCapabilities model={models.find(model => model.model_id === chosen) ?? {}} />
          <p>{t('onboarding.autoDetectHint')}</p>
          <Button onClick={() => { void save() }} disabled={saving || mustCheck || !chosen}>{saving ? t('onboarding.saving') : t('onboarding.saveAndChat')}</Button>
        </div>}
        <div className="desktop-welcome-actions">
          {!selectingModel && <Button disabled={saving} onClick={() => setCreating(true)}>{t('onboarding.addProvider')}</Button>}
          {(phase === 'error' || mustCheck) && <Button variant="secondary" disabled={saving} onClick={() => setRefresh(value => value + 1)}>{t('onboarding.recheckConfig')}</Button>}
        </div>
      </>}
      {error && <p role="alert">{error}</p>}
      {needsSlotFix && <p><Link to="/agents/config">{t('onboarding.fixManagerModel')}</Link></p>}
      <p className="desktop-welcome-note">{t('onboarding.billingNote')}</p>
      <div className="desktop-welcome-links"><Link to="/chat">{t('onboarding.skipToApp')}</Link><Link to="/providers">{t('onboarding.fullProviderSettings')}</Link></div>
      <p className="desktop-welcome-note">{isDesktop ? t('onboarding.desktopNoPasswordNote') : ''}{t('onboarding.permissionsNote')}</p>
    </section>
    {creating && <Modal open title={t('onboarding.createModalTitle')} size="lg" onClose={() => setCreating(false)}>
      <ProviderDrawerCreate onCancel={() => setCreating(false)} onCreated={id => {
        setCreating(false); setProviderId(id); setModelId(''); setRefresh(value => value + 1)
      }} />
    </Modal>}
  </main>
}
