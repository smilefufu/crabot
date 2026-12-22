import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { MainLayout } from '../../../components/Layout/MainLayout'
import { useToast } from '../../../contexts/ToastContext'
import {
  memoryV2Service,
  type MemoryType, type MemoryStatus, type MemoryEntryV2,
  type EvolutionMode, type CreateEntryParams, type MemoryGraphData,
} from '../../../services/memoryV2'
import { TypeChips } from './components/TypeChips'
import { StatusChips } from './components/StatusChips'
import { EvolutionModeBadge } from './components/EvolutionModeBadge'
import { EvolutionModeModal } from './components/EvolutionModeModal'
import { EntryListTable, type SortState } from './components/EntryListTable'
import { EntryDetailPanel } from './components/EntryDetailPanel'
import { MemoryDrawer } from './components/MemoryDrawer'
import { MemoryEntryForm } from './components/MemoryEntryForm'
import { ObservationPendingPanel } from './components/ObservationPendingPanel'
import { BatchActionBar } from './components/BatchActionBar'
import { MaintenanceDropdown, type MaintenanceScope } from './components/MaintenanceDropdown'
import { SearchBox, type SearchMode } from './components/SearchBox'
import { DiffReviewModal } from './components/DiffReviewModal'
import { MemoryGraphPanel } from './components/MemoryGraphPanel'
import { HistoricalInboxCleanupDialog } from './components/HistoricalInboxCleanupDialog'

type TopTab = 'all' | 'observation' | 'graph'
type DrawerState =
  | { kind: 'closed' }
  | { kind: 'view'; entry: MemoryEntryV2 }
  | { kind: 'edit'; entry: MemoryEntryV2 }
  | { kind: 'create' }

function readQuery(search: string) {
  const p = new URLSearchParams(search)
  return {
    tab: (p.get('tab') as TopTab) ?? 'all',
    type: (p.get('type') as MemoryType | null) ?? null,
    status: (p.get('status') as MemoryStatus) ?? 'confirmed',
    q: p.get('q') ?? '',
    mode: (p.get('mode') as SearchMode) ?? 'keyword',
  }
}

export const MemoryV2Page: React.FC = () => {
  const { t } = useTranslation('memory')
  const loc = useLocation()
  const nav = useNavigate()
  const toast = useToast()

  const initial = useMemo(() => readQuery(loc.search), [loc.search])
  const [tab, setTab] = useState<TopTab>(initial.tab)
  const [type, setType] = useState<MemoryType | null>(initial.type)
  const [status, setStatus] = useState<MemoryStatus>(initial.status)
  const [query, setQuery] = useState(initial.q)
  const [searchMode, setSearchMode] = useState<SearchMode>(initial.mode)
  const [sort, setSort] = useState<SortState>({ column: 'ingestion_time', direction: 'desc' })

  const [entries, setEntries] = useState<MemoryEntryV2[]>([])
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [drawer, setDrawer] = useState<DrawerState>({ kind: 'closed' })
  const [loading, setLoading] = useState(false)

  const [mode, setMode] = useState<EvolutionMode>('balanced')
  const [modeModalOpen, setModeModalOpen] = useState(false)

  const [observationCount, setObservationCount] = useState(0)

  const [compareOld, setCompareOld] = useState<{ version: number; body: string } | null>(null)

  const [rebuildingGraph, setRebuildingGraph] = useState(false)

  const [graphData, setGraphData] = useState<MemoryGraphData | null>(null)
  const [graphLoading, setGraphLoading] = useState(false)
  const [historicalCleanupOpen, setHistoricalCleanupOpen] = useState(false)

  useEffect(() => {
    const p = new URLSearchParams(loc.search)
    p.set('tab', tab)
    if (type) p.set('type', type); else p.delete('type')
    p.set('status', status)
    if (query) p.set('q', query); else p.delete('q')
    p.set('mode', searchMode)
    nav({ search: p.toString() }, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, type, status, query, searchMode])

  const refreshEntries = useCallback(async () => {
    if (tab !== 'all') return
    setLoading(true)
    try {
      let r: { items: MemoryEntryV2[] }
      if (query.trim() && searchMode === 'keyword') {
        r = await memoryV2Service.keywordSearch({ query: query.trim(), type: type ?? undefined, status, limit: 100 })
      } else {
        r = await memoryV2Service.listEntries({ type: type ?? undefined, status, limit: 100 })
      }
      const sorted = sortEntries(r.items, sort)
      setEntries(sorted)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('longTerm.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [tab, type, status, query, searchMode, sort, t, toast])

  const refreshMode = useCallback(async () => {
    try { const r = await memoryV2Service.getEvolutionMode(); setMode(r.mode) } catch { /* ignore */ }
  }, [])

  const refreshObservation = useCallback(async () => {
    try { const r = await memoryV2Service.getObservationPending(); setObservationCount(r.items.length) } catch { /* ignore */ }
  }, [])

  const refreshGraph = useCallback(async () => {
    setGraphLoading(true)
    try {
      const r = await memoryV2Service.getMemoryGraph()
      setGraphData(r)
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('longTerm.loadGraphFailed'))
    } finally {
      setGraphLoading(false)
    }
  }, [t, toast])

  useEffect(() => { refreshEntries() }, [refreshEntries])
  useEffect(() => { refreshMode(); refreshObservation() }, [refreshMode, refreshObservation])
  useEffect(() => { if (tab === 'graph') refreshGraph() }, [tab, refreshGraph])

  function toggleSelect(id: string) {
    setSelectedIds(prev => {
      if (id === '__all__') return prev.size === entries.length ? new Set() : new Set(entries.map(e => e.id))
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  async function openDetail(id: string) {
    try {
      const full = await memoryV2Service.getEntry(id, { include: 'full' })
      setDrawer({ kind: 'view', entry: full })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('longTerm.loadDetailFailed'))
    }
  }

  async function handleDelete(e: MemoryEntryV2) {
    if (!confirm(t('longTerm.confirmDelete', { brief: e.brief }))) return
    await memoryV2Service.deleteEntry(e.id)
    setDrawer({ kind: 'closed' })
    await refreshEntries()
  }

  async function handleRestore(e: MemoryEntryV2) {
    await memoryV2Service.restoreEntry(e.id)
    setDrawer({ kind: 'closed' })
    setStatus('confirmed')
  }

  async function handleBatchDelete() {
    const ids = Array.from(selectedIds)
    if (ids.length === 0) return
    if (!confirm(t('longTerm.confirmBatchDelete', { count: ids.length }))) return
    for (const id of ids) await memoryV2Service.deleteEntry(id)
    setSelectedIds(new Set())
    await refreshEntries()
    toast.success?.(t('longTerm.batchDeleted', { count: ids.length }))
  }

  async function handleMaintenance(scope: MaintenanceScope) {
    try {
      const { ran } = await memoryV2Service.runMaintenance(scope)
      toast.success?.(
        t('longTerm.maintenanceDone', {
          ran: ran.length > 0 ? ran.join(t('common.listSeparator')) : t('longTerm.maintenanceNone'),
        }),
      )
      await Promise.all([refreshEntries(), refreshObservation()])
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('longTerm.maintenanceFailed'))
    }
  }

  async function handleRebuildGraph() {
    if (!confirm(t('longTerm.confirmRebuildGraph'))) return
    setRebuildingGraph(true)
    try {
      await memoryV2Service.rebuildMemoryGraph()
      toast.success?.(t('longTerm.rebuildGraphTriggered'))
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('longTerm.rebuildGraphFailed'))
    } finally {
      setRebuildingGraph(false)
    }
  }

  async function handleHistoricalInboxMigrated(result: { moved: number; remaining: number; failed: Array<unknown> }) {
    await refreshEntries()
    toast.success?.(t('longTerm.historicalMigrated', { moved: result.moved, remaining: result.remaining }))
    if (result.failed.length > 0) toast.error?.(t('longTerm.historicalFailed', { count: result.failed.length }))
  }

  async function handleCreate(payload: CreateEntryParams) {
    await memoryV2Service.createEntry(payload)
    await refreshEntries()
    toast.success?.(t('longTerm.created'))
  }

  async function handleEdit(id: string, patch: { brief?: string; body?: string; tags?: string[] }) {
    await memoryV2Service.patchEntry(id, patch)
    await refreshEntries()
    const full = await memoryV2Service.getEntry(id, { include: 'full' })
    setDrawer({ kind: 'view', entry: full })
    toast.success?.(t('longTerm.editSaved'))
  }

  async function handleModeChange(m: EvolutionMode, reason: string) {
    await memoryV2Service.setEvolutionMode(m, reason)
    await refreshMode()
  }

  async function handleCompareVersion(prevVersionRef: string) {
    if (drawer.kind !== 'view') return
    const m = prevVersionRef.match(/^(.+)#v(\d+)$/)
    if (!m) {
      toast.error?.(t('longTerm.invalidVersionRef', { ref: prevVersionRef }))
      return
    }
    const id = m[1]
    const version = parseInt(m[2], 10)
    try {
      const old = await memoryV2Service.getEntryVersion(id, version)
      if ('error' in old) {
        toast.error?.(t('longTerm.fetchOldVersionFailed', { error: old.error }))
        return
      }
      setCompareOld({ version, body: old.body ?? '' })
    } catch (e) {
      toast.error?.(e instanceof Error ? e.message : t('longTerm.fetchOldVersionFallback'))
    }
  }

  const drawerMeta = (() => {
    switch (drawer.kind) {
      case 'view':   return { title: drawer.entry.brief, eyebrow: t('longTerm.drawerViewEyebrow') }
      case 'edit':   return { title: drawer.entry.brief || t('longTerm.drawerEditFallbackTitle'), eyebrow: t('longTerm.drawerEditEyebrow') }
      case 'create': return { title: t('longTerm.drawerCreateTitle'), eyebrow: t('longTerm.drawerCreateEyebrow') }
      default:       return { title: '', eyebrow: '' }
    }
  })()

  return (
    <MainLayout>
      <div className="mem-page">
        <header className="mem-page__header">
          <div>
            <div className="mem-page__eyebrow">
              <span>{t('longTerm.eyebrow')}</span>
              <span>·</span>
              <span>{t('longTerm.entriesCount', { count: entries.length })}</span>
            </div>
            <h1 className="mem-page__title">{t('longTerm.title')}</h1>
          </div>
          <div className="mem-page__actions">
            <EvolutionModeBadge mode={mode} onClick={() => setModeModalOpen(true)} />
            <MaintenanceDropdown onRun={handleMaintenance} />
            <button
              type="button"
              className="mem-maint__trigger"
              onClick={() => setHistoricalCleanupOpen(true)}
            >
              {t('longTerm.cleanupHistoricalInbox')}
            </button>
            <button
              type="button"
              className="mem-maint__trigger"
              onClick={handleRebuildGraph}
              disabled={rebuildingGraph}
            >
              {rebuildingGraph ? t('longTerm.rebuildingGraph') : t('longTerm.rebuildGraph')}
            </button>
            <button
              type="button"
              className="mem-page__btn-primary"
              onClick={() => setDrawer({ kind: 'create' })}
            >
              {t('longTerm.newMemory')}
            </button>
          </div>
        </header>

        <nav className="mem-tabs" aria-label={t('longTerm.tabsAria')}>
          <button
            type="button"
            className={'mem-tab ' + (tab === 'all' ? 'mem-tab--active' : '')}
            onClick={() => setTab('all')}
          >
            <span>{t('longTerm.tabAll')}</span>
            <span className="mem-tab__count">({entries.length})</span>
          </button>
          <button
            type="button"
            className={'mem-tab ' + (tab === 'observation' ? 'mem-tab--active' : '')}
            onClick={() => setTab('observation')}
          >
            <span>{t('longTerm.tabObservation')}</span>
            <span className={'mem-tab__count' + (observationCount > 0 ? ' mem-tab__count--warn' : '')}>({observationCount})</span>
          </button>
          <button
            type="button"
            className={'mem-tab ' + (tab === 'graph' ? 'mem-tab--active' : '')}
            onClick={() => setTab('graph')}
          >
            <span>{t('longTerm.tabGraph')}</span>
          </button>
        </nav>

        {tab === 'all' ? (
          <>
            <SearchBox value={query} mode={searchMode} onChange={setQuery} onModeChange={setSearchMode} />
            <div className="mem-filters">
              <TypeChips value={type} onChange={setType} />
              <StatusChips value={status} onChange={setStatus} />
            </div>
            <BatchActionBar
              count={selectedIds.size}
              onBatchDelete={handleBatchDelete}
              onBatchEditTags={() => toast.error?.(t('longTerm.batchEditTagsNotImplemented'))}
              onClear={() => setSelectedIds(new Set())}
            />
            <div className="mem-list-panel">
              {loading
                ? <div className="mem-list-panel__loading">{t('longTerm.loadingEntries')}</div>
                : entries.length === 0
                  ? <div className="mem-list-panel__empty">{t('longTerm.emptyEntries')}</div>
                  : <EntryListTable
                      entries={entries}
                      selectedIds={selectedIds}
                      onToggleSelect={toggleSelect}
                      onRowClick={openDetail}
                      sort={sort}
                      onSortChange={setSort}
                      trashMode={status === 'trash'}
                      onTrashRestore={async (id) => {
                        await memoryV2Service.restoreEntry(id)
                        setStatus('confirmed')
                      }}
                    />}
            </div>
          </>
        ) : tab === 'observation' ? (
          <ObservationPendingPanel />
        ) : (
          <div className="mem-list-panel">
            {graphLoading && !graphData
              ? <div className="mem-list-panel__loading">{t('longTerm.loadingGraph')}</div>
              : !graphData || graphData.nodes.length === 0
                ? <div className="mem-list-panel__empty">{t('longTerm.emptyGraph')}</div>
                : <MemoryGraphPanel data={graphData} />}
          </div>
        )}

        <MemoryDrawer
          open={drawer.kind !== 'closed'}
          title={drawerMeta.title}
          eyebrow={drawerMeta.eyebrow}
          onClose={() => setDrawer({ kind: 'closed' })}
          widthPx={drawer.kind === 'view' ? 720 : 760}
        >
          {drawer.kind === 'view' && (
            <EntryDetailPanel
              entry={drawer.entry}
              onEdit={(e) => setDrawer({ kind: 'edit', entry: e })}
              onDelete={handleDelete}
              onRestore={handleRestore}
              onPurge={handleDelete}
              onCompareVersion={handleCompareVersion}
            />
          )}
          {drawer.kind === 'edit' && (
            <MemoryEntryForm
              mode={{ kind: 'edit', entry: drawer.entry }}
              onCancel={() => setDrawer({ kind: 'view', entry: drawer.entry })}
              onSubmitEdit={handleEdit}
            />
          )}
          {drawer.kind === 'create' && (
            <MemoryEntryForm
              mode={{ kind: 'create', defaultType: type ?? 'fact' }}
              onCancel={() => setDrawer({ kind: 'closed' })}
              onSubmitCreate={handleCreate}
            />
          )}
        </MemoryDrawer>

        {modeModalOpen && (
          <EvolutionModeModal open current={mode} onClose={() => setModeModalOpen(false)} onSubmit={handleModeChange} />
        )}

        <HistoricalInboxCleanupDialog
          open={historicalCleanupOpen}
          onClose={() => setHistoricalCleanupOpen(false)}
          onMigrated={handleHistoricalInboxMigrated}
        />

        {compareOld && drawer.kind === 'view' && (() => {
          const currentVersion = drawer.entry.frontmatter?.version
          return (
            <DiffReviewModal
              open
              title={t('longTerm.diffTitle', { oldVersion: compareOld.version, currentVersion: currentVersion ?? '?' })}
              oldLabel={`v${compareOld.version}`}
              newLabel={t('longTerm.diffNewLabel', { version: currentVersion ?? '?' })}
              oldText={compareOld.body}
              newText={drawer.entry.body ?? ''}
              onClose={() => setCompareOld(null)}
            />
          )
        })()}
      </div>
    </MainLayout>
  )
}

function sortEntries(entries: MemoryEntryV2[], sort: SortState): MemoryEntryV2[] {
  const asc = sort.direction === 'asc' ? 1 : -1
  return [...entries].sort((a, b) => {
    if (sort.column === 'ingestion_time') {
      const ta = a.frontmatter?.ingestion_time ?? ''
      const tb = b.frontmatter?.ingestion_time ?? ''
      return asc * ta.localeCompare(tb)
    }
    const ca = (a.frontmatter?.source_trust ?? 0) * (a.frontmatter?.content_confidence ?? 0)
    const cb = (b.frontmatter?.source_trust ?? 0) * (b.frontmatter?.content_confidence ?? 0)
    return asc * (ca - cb)
  })
}
