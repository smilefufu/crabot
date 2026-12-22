import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useParams } from 'react-router-dom'
import { Loading } from '../../components/Common/Loading'
import { MainLayout } from '../../components/Layout/MainLayout'
import { useToast } from '../../contexts/ToastContext'
import i18n from '../../i18n'
import { formatDateTime } from '../../utils/format'
import {
  agentObservabilityService,
  type ArchivedWorkboardItem,
  type ArchivedWorkboardObjective,
  type ChangeWorkboardMutation,
  type ChangeWorkboardResult,
  type ManagerAdminSummary,
  type ManagerWorkboardResult,
  type WorkboardArchiveOutcome,
  type WorkboardItem,
  type WorkboardItemDraft,
  type WorkboardItemStatus,
  type WorkboardObjective,
  type WorkboardObjectiveDraft,
} from '../../services/agent-observability'
import './ManagerWorkboard.css'

type WorkboardView = 'active' | 'archive'

type ObjectiveEditor =
  | { kind: 'objective'; mode: 'create'; draft: WorkboardObjectiveDraft }
  | { kind: 'objective'; mode: 'revise'; objectiveId: string; draft: WorkboardObjectiveDraft }

type WorkItemEditor =
  | { kind: 'work_item'; mode: 'create'; objectiveId: string; draft: WorkboardItemDraft }
  | {
      kind: 'work_item'
      mode: 'revise'
      workItemId: string
      currentObjectiveId: string
      targetObjectiveId: string
      draft: WorkboardItemDraft
    }

type ArchiveEditor =
  | { kind: 'objective'; mode: 'archive'; objectiveId: string; title: string }
  | { kind: 'work_item'; mode: 'archive'; workItemId: string; title: string }

type Editor = ObjectiveEditor | WorkItemEditor | ArchiveEditor

function statusLabel(status: WorkboardItemStatus): string {
  return i18n.t(`tasks:workboard.status.${status}`)
}

function archiveLabel(outcome: WorkboardArchiveOutcome): string {
  return i18n.t(`tasks:workboard.archiveOutcome.${outcome}`)
}

const STATUS_ORDER: Record<WorkboardItemStatus, number> = {
  ready: 0,
  in_progress: 1,
  blocked: 2,
}

function emptyObjectiveDraft(): WorkboardObjectiveDraft {
  return { title: '', completion_criteria: [''] }
}

function emptyWorkItemDraft(): WorkboardItemDraft {
  return { title: '', status: 'ready', next_action: '' }
}

function workItemDraftOf(item: WorkboardItem): WorkboardItemDraft {
  return {
    title: item.title,
    status: item.status,
    ...(item.project_root ? { project_root: item.project_root } : {}),
    ...(item.current_judgement ? { current_judgement: item.current_judgement } : {}),
    next_action: item.next_action,
    ...(item.blocker ? { blocker: item.blocker } : {}),
  }
}

function formatWorkboardTime(iso: string): string {
  return formatDateTime(iso, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function sortWorkItems(items: WorkboardItem[]): WorkboardItem[] {
  return [...items].sort((left, right) => (
    STATUS_ORDER[left.status] - STATUS_ORDER[right.status] || compareText(left.title, right.title)
  ))
}

function sortObjectives(objectives: WorkboardObjective[]): WorkboardObjective[] {
  return [...objectives]
    .sort((left, right) => compareText(left.title, right.title))
    .map((objective) => ({ ...objective, work_items: sortWorkItems(objective.work_items) }))
}

function projectLabels(objectives: WorkboardObjective[]): Map<string, string> {
  const roots = [...new Set(objectives.flatMap((objective) => (
    objective.work_items.flatMap((item) => item.project_root ? [item.project_root] : [])
  )))]
  const parts = new Map(roots.map((root) => [root, root.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean)]))
  const leafCounts = new Map<string, number>()
  for (const [root, segments] of parts) {
    const leaf = segments.slice(-1)[0] || root
    leafCounts.set(leaf, (leafCounts.get(leaf) ?? 0) + 1)
  }
  return new Map(roots.map((root) => {
    const segments = parts.get(root) ?? []
    const leaf = segments.slice(-1)[0] || root
    return [root, leafCounts.get(leaf) === 1 ? leaf : segments.slice(-2).join('/') || root]
  }))
}

function isArchivedWorkItem(
  entry: ArchivedWorkboardItem | ArchivedWorkboardObjective,
): entry is ArchivedWorkboardItem {
  return 'objective' in entry
}

function applyMutation(
  board: ManagerWorkboardResult,
  mutation: ChangeWorkboardMutation,
  result: ChangeWorkboardResult,
): ManagerWorkboardResult {
  if (board.view !== 'active') return { ...board, revision: result.revision, counts: result.counts }

  let objectives = board.objectives
  if (mutation.action === 'create_objective' && result.action === 'objective_created') {
    objectives = [...objectives, { ...result.objective, work_items: [] }]
  } else if (mutation.action === 'revise_objective' && result.action === 'objective_revised') {
    objectives = objectives.map((objective) => objective.objective_id === mutation.objective_id
      ? { ...result.objective, work_items: objective.work_items }
      : objective)
  } else if (mutation.action === 'archive_objective' && result.action === 'objective_archived') {
    objectives = objectives.filter((objective) => objective.objective_id !== mutation.objective_id)
  } else if (mutation.action === 'create_work_item' && result.action === 'work_item_created') {
    objectives = objectives.map((objective) => objective.objective_id === result.objective.objective_id
      ? {
          ...objective,
          updated_at: result.work_item.updated_at,
          work_items: [...objective.work_items, result.work_item],
        }
      : objective)
  } else if (mutation.action === 'revise_work_item' && result.action === 'work_item_revised') {
    objectives = objectives.map((objective) => {
      const withoutCurrent = objective.work_items.filter((item) => item.work_item_id !== mutation.work_item_id)
      const workItems = objective.objective_id === result.objective.objective_id
        ? [...withoutCurrent, result.work_item]
        : withoutCurrent
      return withoutCurrent.length !== objective.work_items.length || objective.objective_id === result.objective.objective_id
        ? { ...objective, updated_at: result.work_item.updated_at, work_items: workItems }
        : objective
    })
  } else if (mutation.action === 'archive_work_item' && result.action === 'work_item_archived') {
    objectives = objectives.map((objective) => {
      const workItems = objective.work_items.filter((item) => item.work_item_id !== mutation.work_item_id)
      return workItems.length !== objective.work_items.length ? {
          ...objective,
          updated_at: result.work_item.archived_at,
          work_items: workItems,
        }
        : objective
    })
  }

  return {
    ...board,
    revision: result.revision,
    objectives: sortObjectives(objectives),
    counts: result.counts,
    pagination: {
      ...board.pagination,
      total_items: result.counts.current_objectives,
      total_pages: Math.ceil(result.counts.current_objectives / board.pagination.page_size),
    },
  }
}

function WorkboardItemCard({ item, projectLabel, onEdit, onArchive }: {
  item: WorkboardItem
  projectLabel?: string
  onEdit: () => void
  onArchive: () => void
}) {
  const { t } = useTranslation('tasks')
  return (
    <article className={`manager-workboard__item manager-workboard__item--${item.status}`}>
      <header>
        <h4 title={item.title}>{item.title}</h4>
        <span className={`manager-workboard__status manager-workboard__status--${item.status}`}>{statusLabel(item.status)}</span>
      </header>
      {item.project_root && <span className="manager-workboard__project" title={item.project_root}>{projectLabel}</span>}
      <dl>
        {item.current_judgement && <div><dt>{t('workboard.currentJudgement')}</dt><dd title={item.current_judgement}>{item.current_judgement}</dd></div>}
        <div><dt>{t('workboard.nextAction')}</dt><dd title={item.next_action}>{item.next_action}</dd></div>
        {item.blocker && <div className="manager-workboard__blocker"><dt>{t('workboard.blocker')}</dt><dd title={item.blocker}>{item.blocker}</dd></div>}
      </dl>
      <footer>
        <time title={formatDateTime(item.updated_at)}>{t('workboard.updatedAt', { time: formatWorkboardTime(item.updated_at) })}</time>
        <div>
          <button type="button" onClick={onEdit}>{t('common.edit')}</button>
          <button type="button" className="manager-workboard__archive-action" onClick={onArchive}>{t('workboard.archive')}</button>
        </div>
      </footer>
    </article>
  )
}

function ObjectiveSection({ objective, labels, onEdit, onArchive, onCreateItem, onEditItem, onArchiveItem }: {
  objective: WorkboardObjective
  labels: ReadonlyMap<string, string>
  onEdit: () => void
  onArchive: () => void
  onCreateItem: () => void
  onEditItem: (item: WorkboardItem) => void
  onArchiveItem: (item: WorkboardItem) => void
}) {
  const { t } = useTranslation('tasks')
  const blocked = objective.work_items.filter((item) => item.status === 'blocked').length
  return (
    <section className="manager-workboard__objective">
      <header className="manager-workboard__objective-heading">
        <div>
          <h2>{objective.title}</h2>
          <div className="manager-workboard__objective-meta">
            {t('workboard.itemCount', { count: objective.work_items.length })}{blocked > 0 ? ` · ${t('workboard.itemBlocked', { count: blocked })}` : ''}
          </div>
        </div>
        <div className="manager-workboard__objective-actions">
          <button type="button" onClick={onCreateItem}>{t('workboard.newItem')}</button>
          <button type="button" onClick={onEdit}>{t('workboard.editObjective')}</button>
          <button type="button" onClick={onArchive}>{t('workboard.archiveObjective')}</button>
        </div>
      </header>
      <div className="manager-workboard__criteria">
        <h3>{t('workboard.criteria')}</h3>
        <ul>{objective.completion_criteria.map((criterion, index) => <li key={`${index}-${criterion}`}>{criterion}</li>)}</ul>
      </div>
      {objective.work_items.length === 0 ? (
        <div className="manager-workboard__objective-empty">{t('workboard.emptyItems')}</div>
      ) : (
        <div className="manager-workboard__columns">
          {(['ready', 'in_progress', 'blocked'] as const).map((status) => {
            const items = objective.work_items.filter((item) => item.status === status)
            return (
              <section key={status} className={`manager-workboard__column manager-workboard__column--${status}`}>
                <h3>{statusLabel(status)}<span>{items.length}</span></h3>
                <div>{items.map((item) => (
                  <WorkboardItemCard
                    key={item.work_item_id}
                    item={item}
                    projectLabel={item.project_root ? labels.get(item.project_root) : undefined}
                    onEdit={() => onEditItem(item)}
                    onArchive={() => onArchiveItem(item)}
                  />
                ))}</div>
              </section>
            )
          })}
        </div>
      )}
    </section>
  )
}

function DialogShell({ title, busy, onClose, children }: {
  title: string
  busy: boolean
  onClose: () => void
  children: React.ReactNode
}) {
  const { t } = useTranslation('tasks')
  return (
    <div className="manager-workboard__overlay" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose() }}>
      <section className="manager-workboard__dialog" role="dialog" aria-modal="true" aria-label={title}>
        <header><h2>{title}</h2><button type="button" aria-label={t('common.close')} onClick={onClose} disabled={busy}>{t('common.close')}</button></header>
        {children}
      </section>
    </div>
  )
}

function ObjectiveEditorDialog({ editor, busy, onClose, onSubmit }: {
  editor: ObjectiveEditor
  busy: boolean
  onClose: () => void
  onSubmit: (mutation: ChangeWorkboardMutation) => void
}) {
  const { t } = useTranslation('tasks')
  const [draft, setDraft] = useState(editor.draft)
  const title = editor.mode === 'create' ? t('workboard.newObjective') : t('workboard.editObjective')
  const submit = (event: React.FormEvent): void => {
    event.preventDefault()
    const objective = {
      title: draft.title.trim(),
      completion_criteria: draft.completion_criteria.map((line) => line.trim()).filter(Boolean),
    }
    onSubmit(editor.mode === 'create'
      ? { action: 'create_objective', objective }
      : { action: 'revise_objective', objective_id: editor.objectiveId, objective })
  }
  return (
    <DialogShell title={title} busy={busy} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="manager-workboard__form-grid">
          <label className="manager-workboard__form-wide">{t('workboard.form.objectiveTitle')}<input required maxLength={200} placeholder={t('workboard.form.objectiveTitlePlaceholder')} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} /></label>
          <label className="manager-workboard__form-wide">{t('workboard.form.criteria')}<textarea required placeholder={t('workboard.form.criteriaPlaceholder')} value={draft.completion_criteria.join('\n')} onChange={(event) => setDraft({ ...draft, completion_criteria: event.target.value.split('\n') })} /></label>
        </div>
        <DialogActions busy={busy} onClose={onClose} />
      </form>
    </DialogShell>
  )
}

function optionalValue(value: string): string | undefined {
  const normalized = value.trim()
  return normalized || undefined
}

function WorkItemEditorDialog({ editor, objectives, busy, onClose, onSubmit }: {
  editor: WorkItemEditor
  objectives: WorkboardObjective[]
  busy: boolean
  onClose: () => void
  onSubmit: (mutation: ChangeWorkboardMutation) => void
}) {
  const { t } = useTranslation('tasks')
  const [draft, setDraft] = useState(editor.draft)
  const [targetObjectiveId, setTargetObjectiveId] = useState(
    editor.mode === 'create' ? editor.objectiveId : editor.targetObjectiveId,
  )
  const title = editor.mode === 'create' ? t('workboard.newItem') : t('workboard.editItem')
  const submit = (event: React.FormEvent): void => {
    event.preventDefault()
    const projectRoot = optionalValue(draft.project_root ?? '')
    const currentJudgement = optionalValue(draft.current_judgement ?? '')
    const blocker = draft.status === 'blocked' ? optionalValue(draft.blocker ?? '') : undefined
    const workItem: WorkboardItemDraft = {
      title: draft.title.trim(),
      status: draft.status,
      ...(projectRoot ? { project_root: projectRoot } : {}),
      ...(currentJudgement ? { current_judgement: currentJudgement } : {}),
      next_action: draft.next_action.trim(),
      ...(blocker ? { blocker } : {}),
    }
    onSubmit(editor.mode === 'create'
      ? { action: 'create_work_item', objective_id: editor.objectiveId, work_item: workItem }
      : {
          action: 'revise_work_item',
          work_item_id: editor.workItemId,
          ...(targetObjectiveId === editor.currentObjectiveId ? {} : { target_objective_id: targetObjectiveId }),
          work_item: workItem,
        })
  }
  return (
    <DialogShell title={title} busy={busy} onClose={onClose}>
      <form onSubmit={submit}>
        <div className="manager-workboard__form-grid">
          <label>{t('workboard.form.itemTitle')}<input required maxLength={200} placeholder={t('workboard.form.itemTitlePlaceholder')} value={draft.title} onChange={(event) => setDraft({ ...draft, title: event.target.value })} /></label>
          <label>{t('workboard.form.status')}<select value={draft.status} onChange={(event) => setDraft({ ...draft, status: event.target.value as WorkboardItemStatus })}>
            <option value="ready">{statusLabel('ready')}</option><option value="in_progress">{statusLabel('in_progress')}</option><option value="blocked">{statusLabel('blocked')}</option>
          </select></label>
          {editor.mode === 'revise' && <label className="manager-workboard__form-wide">{t('workboard.form.parentObjective')}<select value={targetObjectiveId} onChange={(event) => setTargetObjectiveId(event.target.value)}>
            {objectives.map((objective) => <option key={objective.objective_id} value={objective.objective_id}>{objective.title}</option>)}
          </select></label>}
          <label className="manager-workboard__form-wide">{t('workboard.form.projectRoot')}<input placeholder={t('workboard.form.projectRootPlaceholder')} value={draft.project_root ?? ''} onChange={(event) => setDraft({ ...draft, project_root: event.target.value })} /></label>
          <label className="manager-workboard__form-wide">{t('workboard.currentJudgement')}{draft.status === 'ready' ? t('workboard.form.optionalSuffix') : ''}<textarea required={draft.status !== 'ready'} placeholder={t('workboard.form.currentJudgementPlaceholder')} value={draft.current_judgement ?? ''} onChange={(event) => setDraft({ ...draft, current_judgement: event.target.value })} /></label>
          <label className="manager-workboard__form-wide">{t('workboard.nextAction')}<textarea required placeholder={t('workboard.form.nextActionPlaceholder')} value={draft.next_action} onChange={(event) => setDraft({ ...draft, next_action: event.target.value })} /></label>
          {draft.status === 'blocked' && <label className="manager-workboard__form-wide">{t('workboard.blocker')}<textarea required placeholder={t('workboard.form.blockerPlaceholder')} value={draft.blocker ?? ''} onChange={(event) => setDraft({ ...draft, blocker: event.target.value })} /></label>}
        </div>
        <DialogActions busy={busy} onClose={onClose} />
      </form>
    </DialogShell>
  )
}

function DialogActions({ busy, onClose }: { busy: boolean; onClose: () => void }) {
  const { t } = useTranslation('tasks')
  return (
    <div className="manager-workboard__dialog-actions">
      <button type="button" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
      <button type="submit" className="is-primary" disabled={busy}>{busy ? t('common.saving') : t('common.save')}</button>
    </div>
  )
}

function ArchiveDialog({ editor, busy, onClose, onSubmit }: {
  editor: ArchiveEditor
  busy: boolean
  onClose: () => void
  onSubmit: (mutation: ChangeWorkboardMutation) => void
}) {
  const { t } = useTranslation('tasks')
  const isObjective = editor.kind === 'objective'
  const title = isObjective ? t('workboard.archiveObjective') : t('workboard.archiveItem')
  const target = editor.title
  const archive = (archivedAs: WorkboardArchiveOutcome): void => {
    onSubmit(isObjective
      ? { action: 'archive_objective', objective_id: editor.objectiveId, archived_as: archivedAs }
      : {
          action: 'archive_work_item',
          work_item_id: editor.workItemId,
          archived_as: archivedAs,
        })
  }
  return (
    <DialogShell title={title} busy={busy} onClose={onClose}>
      <p>{t('workboard.archiveDialog.confirm', { title: target })}</p>
      <div className="manager-workboard__dialog-actions">
        <button type="button" onClick={onClose} disabled={busy}>{t('common.cancel')}</button>
        <button type="button" onClick={() => archive('abandoned')} disabled={busy}>{t('workboard.archiveDialog.markAbandoned')}</button>
        <button type="button" className="is-primary" onClick={() => archive('completed')} disabled={busy}>{t('workboard.archiveDialog.markCompleted')}</button>
      </div>
    </DialogShell>
  )
}

function EditorDialog({ editor, objectives, busy, onClose, onSubmit }: {
  editor: Editor
  objectives: WorkboardObjective[]
  busy: boolean
  onClose: () => void
  onSubmit: (mutation: ChangeWorkboardMutation) => void
}) {
  if (editor.mode === 'archive') {
    return <ArchiveDialog editor={editor} busy={busy} onClose={onClose} onSubmit={onSubmit} />
  }
  if (editor.kind === 'objective') {
    return <ObjectiveEditorDialog editor={editor} busy={busy} onClose={onClose} onSubmit={onSubmit} />
  }
  return <WorkItemEditorDialog editor={editor} objectives={objectives} busy={busy} onClose={onClose} onSubmit={onSubmit} />
}

function ArchiveOutcome({ outcome }: { outcome: WorkboardArchiveOutcome }) {
  return <span className={`manager-workboard__archive-outcome manager-workboard__archive-outcome--${outcome}`}>{archiveLabel(outcome)}</span>
}

function ArchivedObjectiveView({ objective }: { objective: ArchivedWorkboardObjective }) {
  const { t } = useTranslation('tasks')
  return (
    <article>
      <header><h3>{objective.title}</h3><ArchiveOutcome outcome={objective.archived_as} /></header>
      <div className="manager-workboard__archive-criteria"><strong>{t('workboard.criteria')}</strong><ul>{objective.completion_criteria.map((line, index) => <li key={`${index}-${line}`}>{line}</li>)}</ul></div>
      <time>{t('workboard.archivedAt', { time: formatWorkboardTime(objective.archived_at) })}</time>
    </article>
  )
}

function ArchivedWorkItemView({ item }: { item: ArchivedWorkboardItem }) {
  const { t } = useTranslation('tasks')
  return (
    <article>
      <header><h3>{item.title}</h3><ArchiveOutcome outcome={item.archived_as} /></header>
      <p><strong>{t('workboard.originalObjective')}</strong>{item.objective.title}</p>
      <div className="manager-workboard__archive-criteria"><strong>{t('workboard.originalCriteria')}</strong><ul>{item.objective.completion_criteria.map((line, index) => <li key={`${index}-${line}`}>{line}</li>)}</ul></div>
      {item.current_judgement && <p><strong>{t('workboard.archivedJudgement')}</strong>{item.current_judgement}</p>}
      <p><strong>{t('workboard.archivedNextAction')}</strong>{item.next_action}</p>
      <time>{t('workboard.archivedAt', { time: formatWorkboardTime(item.archived_at) })}</time>
    </article>
  )
}

function editorKey(editor: Editor): string {
  if (editor.kind === 'objective') return `${editor.kind}-${editor.mode}-${editor.mode === 'create' ? 'new' : editor.objectiveId}`
  return `${editor.kind}-${editor.mode}-${editor.mode === 'create' ? editor.objectiveId : editor.workItemId}`
}

const ManagerWorkboardContent: React.FC = () => {
  const { t } = useTranslation('tasks')
  const { managerKey = '' } = useParams()
  const toast = useToast()
  const [view, setView] = useState<WorkboardView>('active')
  const [board, setBoard] = useState<ManagerWorkboardResult>()
  const [manager, setManager] = useState<ManagerAdminSummary>()
  const [loadError, setLoadError] = useState<string | null>(null)
  const [editor, setEditor] = useState<Editor>()
  const [saving, setSaving] = useState(false)
  const [remoteUpdate, setRemoteUpdate] = useState(false)
  const boardRef = useRef<ManagerWorkboardResult | undefined>(undefined)
  const editorRef = useRef<Editor | undefined>(undefined)
  const loadSequenceRef = useRef(0)

  useEffect(() => { boardRef.current = board }, [board])
  useEffect(() => { editorRef.current = editor }, [editor])

  const loadBoard = useCallback(async (preserveDraft: boolean): Promise<void> => {
    const loadSequence = ++loadSequenceRef.current
    const next = await agentObservabilityService.getManagerWorkboard(managerKey, view)
    if (loadSequence !== loadSequenceRef.current) return
    const current = boardRef.current
    if (preserveDraft && editorRef.current && current && current.revision !== next.revision) {
      setRemoteUpdate(true)
      return
    }
    if (!current
      || current.manager_key !== next.manager_key
      || current.view !== next.view
      || current.revision !== next.revision) setBoard(next)
    setLoadError(null)
  }, [managerKey, view])

  useEffect(() => {
    let cancelled = false
    agentObservabilityService.listManagers(1, 100)
      .then((result) => { if (!cancelled) setManager(result.items.find((item) => item.manager_key === managerKey)) })
      .catch(() => { if (!cancelled) setManager(undefined) })
    return () => { cancelled = true }
  }, [managerKey])

  useEffect(() => {
    let disposed = false
    let timer: number | undefined
    const poll = async (preserveDraft: boolean): Promise<void> => {
      if (disposed || document.visibilityState !== 'visible') return
      try {
        await loadBoard(preserveDraft)
      } catch (error) {
        if (!disposed) setLoadError(error instanceof Error ? error.message : String(error))
      } finally {
        if (!disposed && document.visibilityState === 'visible') timer = window.setTimeout(() => { void poll(true) }, 5_000)
      }
    }
    const onVisibilityChange = (): void => {
      if (document.visibilityState !== 'visible') return
      if (timer !== undefined) window.clearTimeout(timer)
      void poll(true)
    }
    void poll(false)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      disposed = true
      loadSequenceRef.current += 1
      if (timer !== undefined) window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [loadBoard])

  const save = async (mutation: ChangeWorkboardMutation): Promise<void> => {
    const current = boardRef.current
    if (!current) return
    loadSequenceRef.current += 1
    setSaving(true)
    try {
      const result = await agentObservabilityService.changeManagerWorkboard(managerKey, current.revision, mutation)
      loadSequenceRef.current += 1
      setBoard(applyMutation(current, mutation, result))
      setEditor(undefined)
      setRemoteUpdate(false)
      toast.success(t('workboard.toast.saved'))
    } catch (error) {
      const detail = error as Error & { status?: number }
      if (detail.status === 409) {
        setRemoteUpdate(true)
        try { await loadBoard(false) } catch { /* 保留现有草稿，下一次可见轮询会继续尝试读取。 */ }
        toast.warning(t('workboard.toast.conflict'))
      } else {
        toast.error(detail.message || t('workboard.toast.saveFailed'))
      }
    } finally {
      setSaving(false)
    }
  }

  const objectives = board?.view === 'active' ? board.objectives : []
  const labels = projectLabels(objectives)
  const archiveEntries = board?.view === 'archive' ? board.entries : []
  const archivedObjectives = archiveEntries.filter((entry): entry is ArchivedWorkboardObjective => !isArchivedWorkItem(entry))
  const archivedWorkItems = archiveEntries.filter(isArchivedWorkItem)
  const title = manager?.display_name && manager.display_name !== managerKey ? manager.display_name : t('workboard.defaultTitle')

  return (
    <div className="manager-workboard">
      <header className="manager-workboard__heading">
        <div>
          <Link to="/traces" className="manager-workboard__back">{t('workboard.backToList')}</Link>
          <h1>{title}</h1>
          <div className="manager-workboard__key">{t('workboard.sessionId', { key: managerKey })}</div>
        </div>
        <Link className="manager-workboard__detail-link" to={`/traces/managers/${encodeURIComponent(managerKey)}`}>{t('workboard.goToDetail')}</Link>
      </header>
      <div className="manager-workboard__toolbar">
        <div className="manager-workboard__tabs" role="tablist" aria-label={t('workboard.tabsAria')}>
          <button type="button" role="tab" aria-selected={view === 'active'} className={view === 'active' ? 'is-active' : ''} onClick={() => { setView('active'); setRemoteUpdate(false) }}>{board ? t('workboard.tabActiveCount', { count: board.counts.current_objectives }) : t('workboard.tabActive')}</button>
          <button type="button" role="tab" aria-selected={view === 'archive'} className={view === 'archive' ? 'is-active' : ''} onClick={() => { setView('archive'); setRemoteUpdate(false) }}>{board ? t('workboard.tabArchiveCount', { count: board.counts.archive_entries }) : t('workboard.tabArchive')}</button>
        </div>
        {view === 'active' && <button type="button" className="manager-workboard__new" onClick={() => setEditor({ kind: 'objective', mode: 'create', draft: emptyObjectiveDraft() })}>{t('workboard.newObjective')}</button>}
      </div>
      {remoteUpdate && <div className="manager-workboard__remote-update" role="status">{t('workboard.remoteUpdate')}</div>}
      {!board && !loadError && <Loading />}
      {loadError && !board && <div className="manager-workboard__empty">{t('workboard.unavailable', { error: loadError })}</div>}
      {board && view === 'active' && (
        objectives.length === 0 ? <div className="manager-workboard__empty">{t('workboard.emptyObjectives')}</div> :
          <div className="manager-workboard__objectives" role="tabpanel" aria-label={t('workboard.tabActive')}>
            {objectives.map((objective) => (
              <ObjectiveSection
                key={objective.objective_id}
                objective={objective}
                labels={labels}
                onEdit={() => setEditor({ kind: 'objective', mode: 'revise', objectiveId: objective.objective_id, draft: { title: objective.title, completion_criteria: objective.completion_criteria } })}
                onArchive={() => setEditor({ kind: 'objective', mode: 'archive', objectiveId: objective.objective_id, title: objective.title })}
                onCreateItem={() => setEditor({ kind: 'work_item', mode: 'create', objectiveId: objective.objective_id, draft: emptyWorkItemDraft() })}
                onEditItem={(item) => setEditor({ kind: 'work_item', mode: 'revise', workItemId: item.work_item_id, currentObjectiveId: objective.objective_id, targetObjectiveId: objective.objective_id, draft: workItemDraftOf(item) })}
                onArchiveItem={(item) => setEditor({ kind: 'work_item', mode: 'archive', workItemId: item.work_item_id, title: item.title })}
              />
            ))}
          </div>
      )}
      {board && view === 'archive' && (
        archiveEntries.length === 0 ? <div className="manager-workboard__empty">{t('workboard.emptyArchive')}</div> :
          <div className="manager-workboard__archive" role="tabpanel" aria-label={t('workboard.tabArchive')}>
            {archivedObjectives.length > 0 && <section><h2>{t('workboard.archivedObjectives')} <span>{archivedObjectives.length}</span></h2>{archivedObjectives.map((objective) => <ArchivedObjectiveView key={objective.objective_id} objective={objective} />)}</section>}
            {archivedWorkItems.length > 0 && <section><h2>{t('workboard.archivedItems')} <span>{archivedWorkItems.length}</span></h2>{archivedWorkItems.map((item) => <ArchivedWorkItemView key={item.work_item_id} item={item} />)}</section>}
          </div>
      )}
      {editor && <EditorDialog key={editorKey(editor)} editor={editor} objectives={objectives} busy={saving} onClose={() => setEditor(undefined)} onSubmit={(mutation) => { void save(mutation) }} />}
    </div>
  )
}

export const ManagerWorkboard: React.FC = () => <MainLayout><ManagerWorkboardContent /></MainLayout>
