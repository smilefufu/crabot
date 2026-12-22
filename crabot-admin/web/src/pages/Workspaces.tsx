import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { ClientError, WorkspaceClient, type WorkspaceRecord, type WorkspaceSummary, type WorkspaceUsage, type WorkspaceRelocationPreviewResult, type WorkspaceRelocationIssue, type WorkspaceRelocationJobStage, type WorkspaceRelocationJobStatus, type WorkspaceRelocationRecoveryOffer } from 'crabot-client'
import i18n from '../i18n'
import { formatDateTime, formatNumber } from '../utils/format'
import { MainLayout } from '../components/Layout/MainLayout'
import { Button } from '../components/Common/Button'
import { Card } from '../components/Common/Card'
import { getWebClient } from '../services/api'
import { desktopBridge } from '../services/desktop-host'
import { serverQueries, useServerScope } from '../services/server-state'
import './Workspaces.css'

const statusLabel = (status: WorkspaceUsage['status']) => i18n.t(`workspaces:statuses.${status}`)
function bytes(value?: number) {
  if (value === undefined) return i18n.t('workspaces:common.unknown')
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'], level = Math.min(Math.floor(Math.log2(Math.max(1, value)) / 10), units.length - 1)
  return formatNumber(value / 1024 ** level, { maximumFractionDigits: 1 }) + ' ' + units[level]
}
function projectId() {
  const data = crypto.getRandomValues(new Uint8Array(16)); data[6] = (data[6] & 15) | 64; data[8] = (data[8] & 63) | 128
  const hex = Array.from(data, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}
const message = (error: unknown) => error instanceof ClientError ? error.message : i18n.t('workspaces:common.genericError')

const relocationIssueLabel = (reason: WorkspaceRelocationIssue['reason']) => i18n.t(`workspaces:relocationIssues.${reason}`)
function RelocationPreviewPanel({ client, source, revision, locked, canStart, rememberJob, refreshStatus }: { client: WorkspaceClient; source: string; revision: number; locked: boolean; canStart: boolean; rememberJob(id: string | null): void; refreshStatus(): void }) {
  const { t } = useTranslation('workspaces')
  const [target, setTarget] = useState(''), [result, setResult] = useState<WorkspaceRelocationPreviewResult>(), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const request = useRef<AbortController | undefined>(undefined), submitted = useRef(false), selecting = useRef(false), mounted = useRef(true)
  const [submitting, setSubmitting] = useState(false), [choosing, setChoosing] = useState(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    request.current?.abort(); setResult(undefined); setBusy(false); setChoosing(false)
    return () => request.current?.abort()
  }, [client, revision, locked])
  function edit(value: string) { request.current?.abort(); setBusy(false); setChoosing(false); setResult(undefined); setError(''); setTarget(value) }
  async function preview(event: React.FormEvent) {
    event.preventDefault(); if (locked || busy || submitting || choosing || !target.trim()) return
    const controller = new AbortController(); request.current?.abort(); request.current = controller
    setBusy(true); setResult(undefined); setError('')
    try {
      const next = await client.previewRelocation({ target: target.trim() }, { signal: controller.signal })
      if (!controller.signal.aborted) { submitted.current = false; setResult(next) }
    } catch (failure) { if (!controller.signal.aborted) setError(message(failure)) }
    finally { if (request.current === controller) setBusy(false) }
  }
  async function chooseDirectory() {
    if (!desktopBridge?.selectWorkspaceDirectory || locked || busy || submitting || selecting.current) return
    const controller = new AbortController(); request.current?.abort(); request.current = controller
    selecting.current = true; setChoosing(true); setError('')
    try {
      const selected = await desktopBridge.selectWorkspaceDirectory()
      if (!controller.signal.aborted && selected !== null) edit(selected)
    } catch { if (!controller.signal.aborted) setError(t('relocation.preview.chooseError')) }
    finally { selecting.current = false; if (request.current === controller) setChoosing(false) }
  }
  async function start() {
    if (!result || locked || choosing || !canStart || incomplete || !result.execution.ready || workerCount === undefined || result.mode === 'unchanged' || submitted.current) return
    submitted.current = true; setSubmitting(true); setError('')
    const intent_id = projectId()
    rememberJob(intent_id)
    try {
      const receipt = await client.startRelocation({ intent_id, target: result.target, expected_revision: result.revision, confirmed: true })
      if (!mounted.current) return
      if ('unchanged' in receipt) { rememberJob(null); setResult(undefined); setError(t('relocation.preview.unchangedError')) }
    } catch {
      if (mounted.current) setError(t('relocation.preview.receiptMissingError'))
    } finally {
      if (mounted.current) { setSubmitting(false); refreshStatus() }
    }
  }
  const available = result?.available_bytes
  const insufficient = result?.mode === 'copy' && result.usage?.logical_bytes !== undefined && available !== undefined && BigInt(result.usage.logical_bytes) > BigInt(available)
  const incomplete = result && result.mode !== 'unchanged' && (result.usage?.status !== 'complete' || result.usage.logical_bytes === undefined || result.issues.length > 0 || insufficient || result.mode === 'copy' && available === undefined)
  let summary = t('relocation.preview.summaryReady')
  if (result?.mode === 'unchanged') summary = t('relocation.preview.summaryUnchanged')
  else if (incomplete) summary = t('relocation.preview.summaryBlocked')
  const counts = result?.execution.ready ? Object.values(result.execution.items) : undefined
  const workerCount = counts?.every(item => item.worker_count !== undefined) ? counts.reduce((sum, item) => sum + item.worker_count!, 0) : undefined
  return <Card title={t('relocation.preview.cardTitle')}>
    <p className="workspace-path">{t('relocation.preview.currentLocation', { source })}</p>
    <form aria-label={t('relocation.preview.formAriaLabel')} onSubmit={preview} className="workspace-form">
      <label>{t('relocation.preview.targetLabel')}<input disabled={submitting} value={target} onChange={event => edit(event.target.value)} placeholder={t('relocation.preview.targetPlaceholder')} /></label>
      {desktopBridge?.selectWorkspaceDirectory && <Button type="button" variant="secondary" disabled={locked || busy || submitting || choosing} onClick={() => void chooseDirectory()}>{choosing ? t('relocation.preview.choosing') : t('relocation.preview.chooseLocal')}</Button>}
      <p className="workspace-note">{t('relocation.preview.note')}</p>
      <div className="workspace-actions"><Button type="submit" disabled={locked || busy || submitting || choosing || !target.trim()}>{busy ? t('relocation.preview.checking') : t('relocation.preview.checkButton')}</Button>
        {busy && <Button type="button" variant="secondary" onClick={() => { request.current?.abort(); setBusy(false) }}>{t('relocation.preview.cancelCheck')}</Button>}</div>
    </form>
    {error && <p role="alert">{error}</p>}
    {result && <section aria-label={t('relocation.preview.resultAriaLabel')}>
      <p>{summary}</p>
      <p className="workspace-path">{t('relocation.preview.previewSource', { source: result.source })}</p>
      <p className="workspace-path">{t('relocation.preview.previewTarget', { target: result.target })}</p>
      <p>{t('relocation.preview.countSummary', { moving: result.workspaces.length, retained: result.retained_workspaces.length })}</p>
      {result.workspaces.length > 0 && <ul>{result.workspaces.map(item => <li key={item.workspace_id}>{item.name}{t('common.colon')}<span className="workspace-path">{item.root}</span>{t('relocation.preview.movingSuffix')}</li>)}</ul>}
      {result.retained_workspaces.map(item => <p key={item.workspace_id}>{item.name}{t('common.colon')}<span className="workspace-path">{item.root}</span>{t('relocation.preview.retainedSuffix')}</p>)}
      <p>{workerCount === undefined ? t('relocation.preview.workerUnknown') : t('relocation.preview.workerCount', { count: workerCount })}</p>
      {result.usage && <p>{t('relocation.preview.sizeSummary', { size: bytes(result.usage.logical_bytes), status: statusLabel(result.usage.status), available: bytes(available === undefined ? undefined : Number(available)) })}</p>}
      {insufficient && <p role="alert">{t('relocation.preview.insufficientSpace')}</p>}
      {result.issues.length > 0 && <ul>{result.issues.map((issue, index) => <li key={index}>{issue.path || t('relocation.preview.defaultIssuePath')}{t('common.colon')}{relocationIssueLabel(issue.reason)}</li>)}</ul>}
      <p className="workspace-note">{t('relocation.preview.impactNote')}</p>
      {!incomplete && result.mode !== 'unchanged' && result.execution.ready && workerCount !== undefined && canStart && <Button disabled={locked || submitting || choosing} onClick={() => void start()}>{t('relocation.preview.startButton')}</Button>}
    </section>}
  </Card>
}

const relocationStageLabel = (stage: WorkspaceRelocationJobStage) => i18n.t(`workspaces:relocation.stages.${stage}`)
function useRelocationStatus(client: WorkspaceClient, maintenance: boolean, knownId: string | null) {
  const scope = useServerScope(), previous = useRef<WorkspaceRelocationJobStatus | undefined>(undefined)
  if (knownId && previous.current?.intent_id !== knownId) previous.current = undefined
  const status = useQuery({ queryKey: ['server', scope, 'workspaces', 'relocation', 'current', knownId], queryFn: async ({ signal }) => {
    if (knownId && !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(knownId)) throw new Error('Invalid relocation identity')
    let observed = knownId ? await client.relocationStatus(knownId, { signal }) : await client.currentRelocation({ signal }); signal.throwIfAborted()
    const id = knownId ?? previous.current?.intent_id
    if (!knownId && observed.available && !observed.job && id) observed = await client.relocationStatus(id, { signal })
    signal.throwIfAborted()
    if (observed.available && observed.job) previous.current = observed.job
    return observed
  }, refetchOnWindowFocus: true, refetchInterval: value => maintenance || ['preparing', 'running'].includes(value.state.data?.job?.state ?? previous.current?.state ?? '') ? 3000 : false }, serverQueries)
  const wasMaintaining = useRef(false)
  useEffect(() => {
    if (maintenance && !wasMaintaining.current && !status.isFetching) void status.refetch()
    wasMaintaining.current = maintenance
  }, [maintenance, status.refetch])
  const missing = !!knownId && status.data?.available === true && !status.data.job
  const uncertain = status.isError || status.data?.available === false || missing
  const job = uncertain ? previous.current : status.data?.job
  return { status, job, uncertain, missing }
}
function RelocationStatusPanel({ observation, knownId }: { observation: ReturnType<typeof useRelocationStatus>; knownId: string | null }) {
  const { t } = useTranslation('workspaces')
  const { status, job, uncertain, missing } = observation
  if (!job && !uncertain && !knownId) return null
  let title = t('relocation.status.uncertainTitle')
  if (missing || knownId && !job && !status.isError) title = t('relocation.status.missingTitle')
  let detail = t('relocation.status.defaultDetail')
  if (!uncertain && job) {
    if (job.state === 'completed') {
      title = job.outcome === 'source_restored' ? t('relocation.status.completedRestoredTitle') : t('relocation.status.completedMovedTitle')
      detail = job.outcome === 'source_restored' ? t('relocation.status.completedRestoredDetail') : t('relocation.status.completedMovedDetail')
    }
    else if (job.state === 'committed') {
      title = job.outcome === 'source_restored' ? t('relocation.status.committedRestoredTitle') : t('relocation.status.committedMovedTitle')
      detail = t('relocation.status.committedDetail')
    }
    else if (job.state === 'needs_attention') { title = t('relocation.status.needsAttentionTitle'); detail = t('relocation.status.needsAttentionDetail') }
    else { title = relocationStageLabel(job.stage); detail = job.state === 'preparing' ? t('relocation.status.preparingDetail') : t('relocation.status.runningDetail') }
  }
  return <Card><section aria-label={t('relocation.status.ariaLabel')}><h2>{t('relocation.status.heading')}</h2>
    <p role={uncertain || job?.state === 'needs_attention' ? 'alert' : 'status'}>{title}</p><p className="workspace-note">{detail}</p>
    {(job || knownId) && <p className="workspace-path">{t('relocation.status.jobId', { id: job?.intent_id ?? knownId })}</p>}
    {job && <><dl className="workspace-facts">
      <dt>{t('relocation.status.source')}</dt><dd className="workspace-path">{job.source ?? t('relocation.status.unverified')}</dd>
      <dt>{job.outcome === 'source_restored' ? t('relocation.status.plannedTarget') : t('relocation.status.target')}</dt><dd className="workspace-path">{job.target ?? t('relocation.status.unverified')}</dd>
      {uncertain && <><dt>{t('relocation.status.lastStage')}</dt><dd>{relocationStageLabel(job.stage)}</dd></>}
    </dl></>}
    <div className="workspace-actions"><Button variant="secondary" disabled={status.isFetching} onClick={() => void status.refetch()}>{t('relocation.status.refresh')}</Button>
      {job && ['committed', 'needs_attention'].includes(job.state) && <Link to="/modules">{t('relocation.status.viewModules')}</Link>}</div>
  </section></Card>
}

function RelocationRecoveryPanel({ client, observation, knownId, rememberJob }: {
  client: WorkspaceClient; observation: ReturnType<typeof useRelocationStatus>; knownId: string | null; rememberJob(id: string | null): void
}) {
  const { t } = useTranslation('workspaces')
  const { job, uncertain, status } = observation, intentId = knownId ?? job?.intent_id
  const [offer, setOffer] = useState<WorkspaceRelocationRecoveryOffer>(), [busy, setBusy] = useState(false), [notice, setNotice] = useState(''), [recoveryId, setRecoveryId] = useState('')
  const [submittedOffer, setSubmittedOffer] = useState<WorkspaceRelocationRecoveryOffer>()
  const request = useRef<AbortController | undefined>(undefined), submitted = useRef(false), mounted = useRef(true)
  const state = `${job?.state}:${job?.stage}:${uncertain}`, current = useRef(state); current.current = state
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; request.current?.abort() } }, [])
  useEffect(() => { request.current?.abort(); setOffer(undefined); setBusy(false) }, [client, state])
  const eligible = !!intentId && !['preparing', 'running', 'completed'].includes(job?.state ?? '')
  async function preview() {
    if (!eligible || submitted.current || busy) return
    const controller = new AbortController(), version = current.current
    request.current?.abort(); request.current = controller; setBusy(true); setOffer(undefined); setNotice('')
    try {
      const result = await client.previewRelocationRecovery(intentId!, { signal: controller.signal })
      if (controller.signal.aborted || current.current !== version) return
      setOffer(result.recovery ?? undefined)
      if (!result.recovery) setNotice(result.available ? t('relocation.recovery.noOffer') : t('relocation.recovery.unavailable'))
    } catch (error) { if (!controller.signal.aborted && current.current === version) setNotice(message(error)) }
    finally { if (request.current === controller && !controller.signal.aborted) setBusy(false) }
  }
  async function recover() {
    if (!offer || !eligible || submitted.current || busy) return
    submitted.current = true
    const recovery_id = projectId(), input = 'checkpoint_sha256' in offer
      ? { intent_id: offer.intent_id, checkpoint_sha256: offer.checkpoint_sha256, recovery_id, confirmed: true as const }
      : { ...offer, recovery_id, confirmed: true as const }
    setRecoveryId(recovery_id); setSubmittedOffer(offer); setBusy(true); setOffer(undefined); rememberJob(offer.intent_id)
    try {
      await client.startRelocationRecovery(input)
      if (mounted.current) setNotice(t('relocation.recovery.accepted'))
    } catch { if (mounted.current) setNotice(t('relocation.recovery.acceptUncertain')) }
    finally { if (mounted.current) { setBusy(false); void status.refetch() } }
  }
  if (!eligible && !recoveryId || job?.state === 'completed') return null
  const visibleOffer = offer ?? submittedOffer, action = visibleOffer && 'action' in visibleOffer ? visibleOffer.action : undefined
  let description = t('relocation.recovery.descDefault')
  if (visibleOffer) description = action === 'restore_source' ? t('relocation.recovery.descRestore')
    : t('relocation.recovery.descFinish')
  return <Card><section aria-label={t('relocation.recovery.ariaLabel')}><h2>{t('relocation.recovery.heading')}</h2>
    <p>{description}</p>
    {notice && <p role="status">{notice}</p>}
    {recoveryId && <p className="workspace-path">{t('relocation.recovery.recoveryId', { id: recoveryId })}</p>}
    <div className="workspace-actions"><Button variant="secondary" disabled={!eligible || busy || submitted.current} onClick={() => void preview()}>{t('relocation.recovery.verifyButton')}</Button>
      {offer && <Button disabled={busy || submitted.current} onClick={() => void recover()}>{action === 'restore_source' ? t('relocation.recovery.restoreButton') : action === 'finish_commit' ? t('relocation.recovery.finishButton') : t('relocation.recovery.continueButton')}</Button>}</div>
  </section></Card>
}

function WorkspaceEditor({ client, record, initialRevision, onSaved, locked }: {
  client: WorkspaceClient; record: WorkspaceRecord; initialRevision: number; onSaved(): void; locked: boolean
}) {
  const { t } = useTranslation('workspaces')
  const [name, setName] = useState(record.name), [description, setDescription] = useState(record.description)
  const [revision, setRevision] = useState(initialRevision), [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false), [latest, setLatest] = useState<WorkspaceRecord>()
  async function save(event: React.FormEvent) {
    event.preventDefault(); if (locked) return; setBusy(true); setError('')
    try {
      const result = await client.update(record.workspace_id, { expected_revision: revision, name, description })
      setRevision(result.revision); setName(result.workspace.name); setDescription(result.workspace.description); setLatest(undefined); onSaved()
    } catch (failure) { setError(message(failure)); setConflict(failure instanceof ClientError && failure.kind === 'conflict') }
    finally { setBusy(false) }
  }
  async function recheck() {
    setBusy(true)
    try { const result = await client.get(record.workspace_id); setLatest(result.item.workspace); setRevision(result.revision); setConflict(false); setError(t('editor.loadedLatest')) }
    catch (failure) { setError(message(failure)) } finally { setBusy(false) }
  }
  return <form onSubmit={save} className="workspace-form">
    <label>{t('editor.nameLabel')}<input value={name} onChange={event => setName(event.target.value)} required maxLength={120} /></label>
    <label>{t('editor.purposeLabel')}<textarea value={description} onChange={event => setDescription(event.target.value)} maxLength={2000} rows={3} /></label>
    {latest && <p>{t('editor.latestInfo', { name: latest.name, description: latest.description || t('editor.noDescription') })}</p>}
    {error && <p role="alert">{error}</p>}
    <div className="workspace-actions"><Button type="submit" disabled={busy || conflict || locked}>{t('editor.saveButton')}</Button>
      {conflict && <Button type="button" variant="secondary" disabled={busy} onClick={() => void recheck()}>{t('editor.recheckButton')}</Button>}</div>
  </form>
}
function WorkspaceDetails({ item, revision, client, refresh, onSaved, locked }: {
  item: WorkspaceSummary; revision: number; client: WorkspaceClient; refresh(id: string): void; onSaved(): void; locked: boolean
}) {
  const { t } = useTranslation('workspaces')
  const { workspace, usage, execution } = item
  const [opening, setOpening] = useState(false), [openError, setOpenError] = useState('')
  async function openFolder() {
    if (locked) return
    setOpening(true); setOpenError('')
    try { if (!await desktopBridge?.revealWorkspaceFolder(workspace.workspace_id)) setOpenError(t('details.openFailed')) }
    catch { setOpenError(t('details.openError')) }
    finally { setOpening(false) }
  }
  let executionLabel = t('details.executionUnknown')
  if (execution.status === 'running') executionLabel = t('details.executionRunning')
  else if (execution.status === 'idle') executionLabel = t('details.executionIdle')
  let sourceLabel = t('details.sourceDefault')
  if (workspace.kind === 'project') sourceLabel = workspace.source === 'managed' ? t('details.sourceManaged') : t('details.sourceExisting')
  return <Card title={workspace.kind === 'default' ? t('details.defaultTitle') : workspace.name}>
    <dl className="workspace-facts">
      <dt>{t('details.dirLabel')}</dt><dd className="workspace-path">{workspace.root}</dd>
      <dt>{t('details.sourceLabel')}</dt><dd>{sourceLabel}</dd>
      <dt>{t('details.dirStatusLabel')}</dt><dd>{item.directory_status === 'ready' ? t('details.dirReady') : item.directory_status === 'missing' ? t('details.dirMissing') : t('details.dirUnknown')}</dd>
      <dt>{t('details.allocatedLabel')}</dt><dd>{bytes(usage.allocated_bytes)}</dd><dt>{t('details.logicalLabel')}</dt><dd>{bytes(usage.logical_bytes)}</dd>
      <dt>{t('details.statusLabel')}</dt><dd>{statusLabel(usage.status)}{usage.measured_at && ' · ' + formatDateTime(usage.measured_at)}{usage.skipped_entries > 0 && ` · ${t('details.skippedEntries', { count: usage.skipped_entries })}`}</dd>
      <dt>{t('details.executionLabel')}</dt><dd>{executionLabel}{execution.worker_count !== undefined && ` · ${t('details.linkedWorkers', { count: execution.worker_count })}`}</dd>
      <dt>{t('details.observedAtLabel')}</dt><dd>{formatDateTime(execution.observed_at, undefined, t('common.unknown'))}</dd>
      <dt>{t('details.lastUsedLabel')}</dt><dd>{formatDateTime(workspace.last_used_at, undefined, t('common.unknown'))}</dd>
    </dl>
    <p className="workspace-note">{t('details.note')}</p>
    {desktopBridge?.revealWorkspaceFolder && <Button variant="secondary" disabled={locked || opening || item.directory_status !== 'ready'} onClick={() => void openFolder()}>{t('details.openInExplorer')}</Button>}
    {openError && <p role="alert">{openError}</p>}
    <p><Link to={`/traces?tab=workers&workspace_id=${encodeURIComponent(workspace.workspace_id)}`}>{t('details.viewWorkers')}</Link></p>
    <Button variant="secondary" disabled={locked || usage.status === 'measuring' || item.directory_status !== 'ready'} onClick={() => refresh(workspace.workspace_id)}>{t('details.refreshUsage')}</Button>
    {workspace.kind === 'project' && <WorkspaceEditor key={workspace.workspace_id} client={client} record={workspace} initialRevision={revision} onSaved={onSaved} locked={locked} />}
  </Card>
}

export function Workspaces() {
  const scope = useServerScope()
  return <WorkspacePage key={scope} scope={scope} />
}
function WorkspacePage({ scope }: { scope: string }) {
  const { t } = useTranslation('workspaces')
  const client = useMemo(() => new WorkspaceClient(getWebClient()), [scope])
  const maintenance = useQuery({ queryKey: ['server', scope, 'workspaces', 'maintenance'], queryFn: ({ signal }) => client.maintenance({ signal }),
    refetchOnWindowFocus: true, refetchInterval: 3000 }, serverQueries)
  const observedMaintenance = maintenance.isError ? true : maintenance.data?.maintenance
  const locked = observedMaintenance !== false

  const query = useQuery({ queryKey: ['server', scope, 'workspaces'], queryFn: ({ signal }) => client.list({ signal }),
    refetchOnWindowFocus: true, refetchInterval: value => value.state.data?.items.some(item => item.usage.status === 'measuring') ? 1000 : false }, serverQueries)
  const total = useQuery({ queryKey: ['server', scope, 'workspaces', 'usage'], queryFn: ({ signal }) => client.totalUsage({ signal }),
    refetchOnWindowFocus: true, refetchInterval: value => value.state.data?.status === 'measuring' ? 1000 : false }, serverQueries)
  const [totalRefreshing, setTotalRefreshing] = useState(false)
  const [searchParams, setSearchParams] = useSearchParams()
  const knownId = searchParams.get('relocation_id'), relocation = useRelocationStatus(client, observedMaintenance === true, knownId)
  const canStart = !relocation.status.isPending && !relocation.uncertain && relocation.status.data?.available === true && (!relocation.job || relocation.job.state === 'completed')
  const rememberJob = useCallback((id: string | null) => {
    setSearchParams(previous => { const next = new URLSearchParams(previous); if (id) next.set('relocation_id', id); else next.delete('relocation_id'); return next }, { replace: true })
  }, [setSearchParams])
  const refreshedJob = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (relocation.job?.state === 'completed' && !relocation.uncertain && refreshedJob.current !== relocation.job.intent_id) {
      refreshedJob.current = relocation.job.intent_id; void query.refetch(); void total.refetch()
    }
  }, [relocation.job, relocation.uncertain, query.refetch, total.refetch])
  const [selected, setSelected] = useState(searchParams.get('workspace_id') ?? ''), [search, setSearch] = useState(''), [sort, setSort] = useState('name')
  const [error, setError] = useState(''), [creating, setCreating] = useState(false), [saving, setSaving] = useState(false)
  const [name, setName] = useState(''), [purpose, setPurpose] = useState(''), [root, setRoot] = useState('')
  const createId = useRef(''), requested = useRef(new Set<string>())
  const previousMaintenance = useRef<boolean | undefined>(undefined)
  useEffect(() => {
    if (observedMaintenance === undefined) return
    if (previousMaintenance.current === true && !observedMaintenance) { void query.refetch(); void total.refetch() }
    previousMaintenance.current = observedMaintenance
  }, [observedMaintenance, query.refetch, total.refetch])

  useEffect(() => {
    if (locked) return
    const controller = new AbortController()
    const candidates = query.data?.items.filter(item => item.directory_status === 'ready' && item.usage.status === 'pending' && !requested.current.has(JSON.stringify([item.workspace.workspace_id, item.workspace.root]))) ?? []
    for (const item of candidates) requested.current.add(JSON.stringify([item.workspace.workspace_id, item.workspace.root]))
    if (candidates.length) void Promise.allSettled(candidates.map(item => client.refresh(item.workspace.workspace_id, { signal: controller.signal }))).then(() => {
      if (!controller.signal.aborted) void query.refetch()
    })
    return () => controller.abort()
  }, [client, query.data, locked])
  const items = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase()
    return [...(query.data?.items ?? [])].filter(item => [item.workspace.name, item.workspace.description, item.workspace.root].some(text => text.toLocaleLowerCase().includes(needle)))
      .sort((a, b) => {
        if (sort === 'space') return (b.usage.logical_bytes ?? -1) - (a.usage.logical_bytes ?? -1)
        return a.workspace.name.localeCompare(b.workspace.name)
      })
  }, [query.data, search, sort])
  const current = query.data?.items.find(item => item.workspace.workspace_id === selected)
  async function refresh(id: string) {
    if (locked) return
    try { await client.refresh(id); await query.refetch() } catch (failure) { setError(message(failure)) }
  }
  async function refreshTotal() {
    if (locked) return
    setTotalRefreshing(true)
    try { await client.refreshTotalUsage(); await total.refetch() } catch (failure) { setError(message(failure)) }
    finally { setTotalRefreshing(false) }
  }
  async function create(event: React.FormEvent) {
    event.preventDefault(); if (locked) return; setSaving(true); setError('')
    try {
      const result = await client.create({ workspace_id: createId.current, name, description: purpose, ...(root.trim() ? { root: root.trim() } : {}) })
      setCreating(false); setSelected(result.workspace.workspace_id); await query.refetch(); await total.refetch()
    } catch (failure) { setError(message(failure)) } finally { setSaving(false) }
  }
  return <MainLayout><div className="workspaces-page">
    <div className="workspace-heading"><div><h1>{t('page.title')}</h1><p>{t('page.subtitle')}</p></div>
      <div className="workspace-actions"><Button variant="secondary" disabled={query.isFetching} onClick={() => { void query.refetch(); void total.refetch(); void maintenance.refetch() }}>{t('page.refreshAll')}</Button>
        <Button disabled={locked} onClick={() => { createId.current = projectId(); setName(''); setPurpose(''); setRoot(''); setCreating(true) }}>{t('page.addProject')}</Button></div></div>
    {maintenance.isError ? <p role="alert">{t('page.maintenanceError')} <Button variant="secondary" onClick={() => void maintenance.refetch()}>{t('page.recheckMaintenance')}</Button></p>
      : locked && <p role="status">{observedMaintenance ? t('page.maintenanceActive') : t('page.maintenanceChecking')}</p>}
    <RelocationStatusPanel observation={relocation} knownId={knownId} />
    <RelocationRecoveryPanel key={knownId ?? relocation.job?.intent_id ?? 'none'} client={client} observation={relocation} knownId={knownId} rememberJob={rememberJob} />
    {query.data && <RelocationPreviewPanel client={client} source={query.data.storage_root} revision={query.data.revision} locked={locked} canStart={canStart} rememberJob={rememberJob} refreshStatus={() => void serverQueries.invalidateQueries({ queryKey: ['server', scope, 'workspaces', 'relocation'] })} />}
    {query.data && <p>{t('page.summaryCount', { projects: query.data.items.filter(item => item.workspace.kind === 'project').length, unverified: query.data.items.filter(item => item.directory_status !== 'ready').length })}</p>}
    <section aria-label={t('page.totalAriaLabel')}>
      <h2>{t('page.totalHeading')}</h2>
      <p>{t('page.totalSummary', { allocated: bytes(total.data?.allocated_bytes), logical: bytes(total.data?.logical_bytes), status: total.data ? statusLabel(total.data.status) : t('page.totalLoading') })}</p>
      {total.data?.status === 'partial' && <p>{t('page.totalPartial', { count: total.data.skipped_entries })}</p>}
      {total.data?.measured_at && <p>{t('page.totalMeasuredAt', { time: formatDateTime(total.data.measured_at) })}</p>}
      <p className="workspace-note">{t('page.totalNote')}</p>
      {total.error && <p role="alert">{message(total.error)}</p>}
      <Button variant="secondary" disabled={locked || totalRefreshing || total.data?.status === 'measuring'} onClick={() => void refreshTotal()}>{t('page.refreshTotal')}</Button>
    </section>
    {(error || query.error) && <p role="alert">{error || message(query.error)} <Button variant="secondary" onClick={() => void query.refetch()}>{t('page.retryLoad')}</Button></p>}
    {creating && <Card title={t('page.createTitle')}><form onSubmit={create} className="workspace-form">
      <label>{t('page.createNameLabel')}<input value={name} onChange={event => setName(event.target.value)} required maxLength={120} /></label>
      <label>{t('page.createPurposeLabel')}<textarea value={purpose} onChange={event => setPurpose(event.target.value)} maxLength={2000} /></label>
      <label>{t('page.createRootLabel')}<input value={root} onChange={event => setRoot(event.target.value)} placeholder={t('page.createRootPlaceholder')} /></label>
      <p className="workspace-note">{t('page.createNote')}</p>
      <div className="workspace-actions"><Button type="submit" disabled={saving || locked}>{t('page.saveWorkspace')}</Button><Button type="button" variant="secondary" disabled={saving} onClick={() => setCreating(false)}>{t('page.cancel')}</Button></div>
    </form></Card>}
    <div className="workspace-actions"><label>{t('page.searchLabel')}<input value={search} onChange={event => setSearch(event.target.value)} placeholder={t('page.searchPlaceholder')} /></label>
      <label>{t('page.sortLabel')}<select value={sort} onChange={event => setSort(event.target.value)}><option value="name">{t('page.sortName')}</option><option value="space">{t('page.sortSpace')}</option></select></label></div>
    {query.isPending ? <p role="status">{t('page.loadingList')}</p> : <div className="workspace-list">{items.map(item => <button key={item.workspace.workspace_id} className={`workspace-row${selected === item.workspace.workspace_id ? ' is-selected' : ''}`} onClick={() => setSelected(item.workspace.workspace_id)}>
      <strong>{item.workspace.kind === 'default' ? t('details.defaultTitle') : item.workspace.name}</strong>
      <span>{item.workspace.description || t('page.listNoDescription')}</span><span>{item.usage.allocated_bytes === undefined ? t('page.listLogicalSize', { size: bytes(item.usage.logical_bytes) }) : t('page.listAllocatedSize', { size: bytes(item.usage.allocated_bytes) })} · {statusLabel(item.usage.status)}</span>
      <span className="workspace-path">{item.workspace.root}</span></button>)}</div>}
    {!query.isPending && !query.error && !items.length && <p>{t('page.emptySearch')}</p>}
    {current && <WorkspaceDetails key={scope + ':' + current.workspace.workspace_id} item={current} revision={query.data!.revision} client={client} locked={locked} refresh={id => void refresh(id)} onSaved={() => void query.refetch()} />}
  </div></MainLayout>
}
