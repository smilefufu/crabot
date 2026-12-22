import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate, useSearchParams } from 'react-router-dom'
import i18n from '../../i18n'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Loading } from '../../components/Common/Loading'
import { Button } from '../../components/Common/Button'
import { channelService } from '../../services/channel'
import type { ChannelImplementation, ChannelPluginCatalogEntry } from '../../types'
import { ExperimentalChannels } from './ExperimentalChannels'
import { collaborationDescription, isExperimentalChannel } from './channel-presentation'
import './collaboration.css'

function configurationActions(impl: ChannelImplementation) {
  const actions = (impl.onboarding_methods ?? []).map(method => ({
    label: impl.id === 'channel-feishu' ? i18n.t('channels:newChannel.actions.scanFeishu') : method.name,
    to: `/channels/new/${encodeURIComponent(impl.id)}/${encodeURIComponent(method.id)}`,
  }))
  if (impl.id !== 'channel-feishu') actions.push({
    label: impl.id === 'channel-voice' ? i18n.t('channels:newChannel.actions.setupVoice') : i18n.t('channels:newChannel.actions.manualConfig'),
    to: impl.id === 'channel-voice' ? '/channels/new/voice' : `/channels/config?implementation_id=${encodeURIComponent(impl.id)}`,
  })
  return actions
}

export function NewChannel() {
  const { t } = useTranslation('channels')
  const navigate = useNavigate()
  const [search] = useSearchParams()
  const requested = search.get('implementation_id')
  const [impls, setImpls] = useState<ChannelImplementation[]>([])
  const [plugins, setPlugins] = useState<ChannelPluginCatalogEntry[]>([])
  const [catalogMeta, setCatalogMeta] = useState<Record<string, ChannelPluginCatalogEntry>>({})
  const [prepared, setPrepared] = useState<Record<string, ChannelImplementation>>({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [refreshingCatalog, setRefreshingCatalog] = useState(false)
  const [refreshNotice, setRefreshNotice] = useState('')
  const [refreshError, setRefreshError] = useState('')
  const [catalogOpen, setCatalogOpen] = useState(false)
  const [installing, setInstalling] = useState<Set<string>>(new Set())
  const pending = useRef(new Set<string>())
  const [installErrors, setInstallErrors] = useState<Record<string, string>>({})
  const [choosing, setChoosing] = useState<string | null>(null)
  const selected = useRef<HTMLElement>(null)
  const mounted = useRef(true)
  const refreshSeq = useRef(0)

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const applyCatalogItems = useCallback((items: ChannelPluginCatalogEntry[], installedImpls: ChannelImplementation[]) => {
    const meta: Record<string, ChannelPluginCatalogEntry> = {}
    for (const item of items) meta[item.implementation_id] = item
    setCatalogMeta(meta)
    setPlugins(items.filter(plugin => !plugin.installed && !installedImpls.some(impl => impl.id === plugin.implementation_id)))
  }, [])

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [implementations, catalog] = await Promise.all([channelService.listImplementations(), channelService.listPlugins()])
      if (!mounted.current) return
      setImpls(implementations.items)
      applyCatalogItems(catalog.items, implementations.items)
      setCatalogOpen(implementations.items.length === 0)

      const autoRefresh = channelService.refreshPluginCatalog?.({ force: false })
      if (autoRefresh && typeof autoRefresh.then === 'function') {
        const seq = ++refreshSeq.current
        const knownIds = new Set(catalog.items.map(item => item.implementation_id))
        setRefreshingCatalog(true)
        void autoRefresh
          .then(refreshed => {
            if (!mounted.current || refreshSeq.current !== seq || !Array.isArray(refreshed?.items)) return
            const discoveredNew = refreshed.items.some(
              item => !knownIds.has(item.implementation_id)
                && !item.installed
                && !implementations.items.some(impl => impl.id === item.implementation_id),
            )
            if (discoveredNew) setCatalogOpen(true)
            applyCatalogItems(refreshed.items, implementations.items)
          })
          .catch(() => {
            // 进页静默刷新失败时不阻塞也不弹错误，保留本地缓存目录
          })
          .finally(() => {
            if (mounted.current && refreshSeq.current === seq) setRefreshingCatalog(false)
          })
      }
    } catch (failure) {
      if (mounted.current) {
        setError(failure instanceof Error ? failure.message : t('newChannel.loadFailed'))
      }
    } finally {
      if (mounted.current) setLoading(false)
    }
  }, [applyCatalogItems])

  useEffect(() => { void load() }, [load])
  useEffect(() => {
    if (!loading && requested) {
      selected.current?.scrollIntoView?.({ block: 'center' })
      selected.current?.focus()
    }
  }, [loading, requested])

  const refreshCatalog = async () => {
    const seq = ++refreshSeq.current
    setRefreshingCatalog(true)
    setRefreshError('')
    setRefreshNotice('')
    try {
      const refreshed = await channelService.refreshPluginCatalog({ force: true })
      if (!mounted.current || refreshSeq.current !== seq) return
      applyCatalogItems(refreshed.items, impls)
      const unreadyCount = refreshed.items.filter(
        plugin => !plugin.installed && !impls.some(impl => impl.id === plugin.implementation_id),
      ).length
      if (unreadyCount > 0) setCatalogOpen(true)
      setRefreshNotice(t('newChannel.refreshNotice', { count: refreshed.items.length }))
    } catch (failure) {
      if (mounted.current && refreshSeq.current === seq) {
        setRefreshError(failure instanceof Error ? failure.message : t('newChannel.refreshFailed'))
      }
    } finally {
      if (mounted.current && refreshSeq.current === seq) setRefreshingCatalog(false)
    }
  }

  const install = async (id: string) => {
    if (pending.current.has(id)) return
    pending.current.add(id)
    setInstalling(new Set(pending.current))
    setInstallErrors(previous => ({ ...previous, [id]: '' }))
    try {
      const { implementation } = await channelService.installPlugin(id)
      setPrepared(previous => ({ ...previous, [id]: implementation }))
    } catch (failure) {
      setInstallErrors(previous => ({ ...previous, [id]: failure instanceof Error ? failure.message : t('newChannel.installFailed') }))
    } finally {
      pending.current.delete(id)
      setInstalling(new Set(pending.current))
    }
  }

  const actions = (impl: ChannelImplementation) => <div className="collaboration-actions" role="group" aria-label={t('newChannel.actions.groupAria', { name: impl.name })}>
    {configurationActions(impl).map((action, index) => <Button key={action.to} type="button" variant={index === 0 ? 'primary' : 'secondary'} onClick={() => navigate(action.to)}>{action.label}</Button>)}
  </div>

  const readyCard = (impl: ChannelImplementation) => {
    const meta = catalogMeta[impl.id]
    return <section key={impl.id} aria-label={t('newChannel.card.configAria', { name: impl.name })} ref={impl.id === requested ? selected : undefined} tabIndex={impl.id === requested ? -1 : undefined} className={`collaboration-card${impl.id === requested ? ' collaboration-card--selected' : ''}`}>
      <h3>{impl.name}</h3>
      <p className="collaboration-description">{collaborationDescription(impl.platform, meta?.description)}</p>
      <p className="collaboration-ready">{t('newChannel.card.readyHint')}</p>
      {actions(impl)}
    </section>
  }

  const pluginCard = (plugin: ChannelPluginCatalogEntry) => {
    const id = plugin.implementation_id
    const impl = prepared[id]
    const busy = installing.has(id)
    const failed = installErrors[id]
    let status = t('newChannel.card.needsPlugin')
    let label = id === 'channel-voice'
      ? t('newChannel.actions.setupVoice')
      : t(/^[A-Za-z]/.test(plugin.name) ? 'newChannel.card.connectSpaced' : 'newChannel.card.connect', { name: plugin.name })
    let accessibleLabel = label
    if (busy) {
      status = t('newChannel.card.installing')
      label = t('newChannel.card.preparing')
      accessibleLabel = t('newChannel.card.preparingAria', { name: plugin.name })
    } else if (impl) {
      status = t('newChannel.card.readyHint')
    } else if (failed) {
      label = t('newChannel.card.retryConnect')
      accessibleLabel = t('newChannel.card.retryConnectAria', { name: plugin.name })
    }
    return <article className="collaboration-card" key={id}>
      <h3>{plugin.name}</h3>
      <p className="collaboration-description">{collaborationDescription(plugin.platform, plugin.description)}</p>
      <p className={impl ? 'collaboration-ready' : 'collaboration-muted'} role="status">{status}</p>
      {failed && <p role="alert" className="error-message">{failed}</p>}
      <div className="collaboration-actions">
        {impl ? <Button type="button" aria-label={t('newChannel.card.continueSetupAria', { name: plugin.name })} onClick={() => {
          const options = configurationActions(impl)
          if (options.length === 1) navigate(options[0].to)
          else setChoosing(id)
        }}>{t('newChannel.card.continueSetup')}</Button> : <Button type="button" variant="secondary" disabled={busy} aria-label={accessibleLabel} onClick={() => void install(id)}>
          {label}
        </Button>}
      </div>
      {impl && choosing === id && actions(impl)}
    </article>
  }

  const ready = impls.filter(impl => !isExperimentalChannel(catalogMeta[impl.id] ?? impl.id))
  const experimentalReady = impls.filter(impl => isExperimentalChannel(catalogMeta[impl.id] ?? impl.id))
  const available = plugins.filter(plugin => !isExperimentalChannel(plugin))
  const experimentalAvailable = plugins.filter(plugin => isExperimentalChannel(plugin))

  return <MainLayout><div className="collaboration-page">
    <p className="collaboration-breadcrumb">{t('newChannel.breadcrumb')}</p>
    <header className="collaboration-header">
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: '1rem', flexWrap: 'wrap' }}>
        <div>
          <h1>{t('newChannel.title')}</h1>
          <p className="collaboration-description">{t('newChannel.subtitle')}</p>
        </div>
        {!loading && !error && (
          <Button type="button" variant="secondary" disabled={refreshingCatalog} onClick={() => void refreshCatalog()}>
            {refreshingCatalog ? t('newChannel.refreshingCatalog') : t('newChannel.refreshCatalog')}
          </Button>
        )}
      </div>
      {refreshNotice && <p role="status" className="collaboration-muted">{refreshNotice}</p>}
      {refreshError && <p role="alert" className="error-message">{refreshError}</p>}
    </header>
    {loading ? <Loading /> : error ? <div><p role="alert" className="error-message">{error}</p><Button variant="secondary" onClick={() => void load()}>{t('newChannel.reload')}</Button></div> : <>
      {requested && !impls.some(impl => impl.id === requested) && <p role="status" className="collaboration-muted">{t('newChannel.requestedNotReady')}</p>}
      {impls.length > 0 && <section aria-label={t('newChannel.readySectionAria')}>
        <h2>{t('newChannel.readySectionTitle')}</h2>
        <div className="collaboration-grid">{ready.map(readyCard)}</div>
        <ExperimentalChannels count={experimentalReady.length} initiallyOpen={experimentalReady.some(impl => impl.id === requested)}><div className="collaboration-grid">{experimentalReady.map(readyCard)}</div></ExperimentalChannels>
      </section>}
      {impls.length === 0 && <p className="collaboration-muted">{t('newChannel.emptyImplsHint')}</p>}
      {plugins.length > 0 && <>
        <button type="button" className="btn btn-secondary collaboration-discover" aria-expanded={catalogOpen} aria-controls="collaboration-catalog" onClick={() => setCatalogOpen(!catalogOpen)}>
          <span><strong>{t('newChannel.discoverTitle')}</strong><small>{catalogOpen ? t('newChannel.discoverCollapse') : t('newChannel.discoverExpand')}</small></span><span aria-hidden="true">{catalogOpen ? '⌃' : '⌄'}</span>
        </button>
        {catalogOpen && <section id="collaboration-catalog" className="collaboration-catalog" aria-label={t('newChannel.catalogSectionAria')}>
          <p className="collaboration-muted">{t('newChannel.catalogHint')}</p>
          <div className="collaboration-grid">{available.map(pluginCard)}</div>
          <ExperimentalChannels count={experimentalAvailable.length}><div className="collaboration-grid">{experimentalAvailable.map(pluginCard)}</div></ExperimentalChannels>
        </section>}
      </>}
    </>}
    <footer className="collaboration-footer"><p className="collaboration-muted">{t('newChannel.footerHint')}</p><Button type="button" variant="secondary" onClick={() => navigate('/channels/config')}>{t('newChannel.backToChannels')}</Button></footer>
  </div></MainLayout>
}
