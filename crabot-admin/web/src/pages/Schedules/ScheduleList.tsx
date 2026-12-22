import React, { useState, useEffect, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import i18n from '../../i18n'
import { formatDateTime } from '../../utils/format'
import {
  scheduleService,
  type CreateScheduleData,
  type UpdateScheduleData,
} from '../../services/schedule'
import { channelService } from '../../services/channel'
import { sessionService, type ChannelSession } from '../../services/session'
import { MainLayout } from '../../components/Layout/MainLayout'
import { Button } from '../../components/Common/Button'
import { Loading } from '../../components/Common/Loading'
import { ConfirmModal } from '../../components/Common/ConfirmModal'
import { Tooltip } from '../../components/Common/Tooltip'
import type {
  Schedule,
  ScheduleTrigger,
  ScheduleTriggerType,
  ScheduleScript,
  ScheduleScriptDeliverCondition,
  ScheduleScriptInput,
  ScheduleTaskTemplate,
  ChannelInstance,
} from '../../types'
import { useToast } from '../../contexts/ToastContext'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function formatTrigger(trigger: ScheduleTrigger): string {
  switch (trigger.type) {
    case 'cron':
      return i18n.t('tasks:schedules.trigger.cron', {
        expression: trigger.expression,
        timezone: trigger.timezone ? ` (${trigger.timezone})` : '',
      })
    case 'interval': {
      const s = trigger.seconds
      if (s >= 86400 && s % 86400 === 0) return i18n.t('tasks:schedules.trigger.days', { count: s / 86400 })
      if (s >= 3600 && s % 3600 === 0) return i18n.t('tasks:schedules.trigger.hours', { count: s / 3600 })
      if (s >= 60 && s % 60 === 0) return i18n.t('tasks:schedules.trigger.minutes', { count: s / 60 })
      return i18n.t('tasks:schedules.trigger.seconds', { count: s })
    }
    case 'once':
      return i18n.t('tasks:schedules.trigger.once', { time: formatDateTime(trigger.execute_at) })
  }
}

function triggerTypeLabel(type: ScheduleTriggerType): string {
  return i18n.t(`tasks:schedules.triggerType.${type}`)
}

function triggerTypeColor(type: ScheduleTriggerType): string {
  switch (type) {
    case 'cron': return '#8b5cf6'     // purple
    case 'interval': return '#3b82f6' // blue
    case 'once': return '#e8b44a'     // amber
  }
}

function priorityLabel(p: string): string {
  switch (p) {
    case 'urgent':
    case 'high':
    case 'normal':
    case 'low':
      return i18n.t(`tasks:schedules.priority.${p}`)
    default:
      return p
  }
}

function relativeTime(iso?: string): string {
  if (!iso) return i18n.t('tasks:schedules.never')
  const diff = Date.now() - new Date(iso).getTime()
  if (diff < 60_000) return i18n.t('tasks:common.justNow')
  if (diff < 3600_000) return i18n.t('tasks:common.minutesAgo', { count: Math.floor(diff / 60_000) })
  if (diff < 86400_000) return i18n.t('tasks:common.hoursAgo', { count: Math.floor(diff / 3600_000) })
  return i18n.t('tasks:common.daysAgo', { count: Math.floor(diff / 86400_000) })
}

// ---------------------------------------------------------------------------
// Form types
// ---------------------------------------------------------------------------

interface ScheduleFormState {
  name: string
  description: string
  enabled: boolean
  triggerType: ScheduleTriggerType
  cronExpression: string
  cronTimezone: string
  intervalSeconds: string
  onceAt: string
  contentType: 'instruction' | 'script'
  taskTitle: string
  taskDescription: string
  taskPriority: string
  taskTags: string
  scriptSource: string
  scriptTimeoutSeconds: string
  scriptDeliveryMode: ScriptDeliveryMode
  /** 目标 channel id；空串表示未配置 */
  targetChannelId: string
  /** 目标 session id；空串表示未配置 */
  targetSessionId: string
  /** 从选中 session 自动派生，UI 不暴露给用户编辑 */
  targetSessionType: '' | 'private' | 'group'
}

export type ScriptDeliveryMode = 'none' | ScheduleScriptDeliverCondition

export function formatScriptDeliveryLabel(
  script: Pick<ScheduleScript, 'deliver_result' | 'deliver_condition'>,
): string {
  if (!script.deliver_result) return i18n.t('tasks:schedules.delivery.none')
  switch (script.deliver_condition) {
    case 'non_empty':
      return i18n.t('tasks:schedules.delivery.non_empty')
    case 'on_error':
      return i18n.t('tasks:schedules.delivery.on_error')
    default:
      return i18n.t('tasks:schedules.delivery.always')
  }
}

const EMPTY_FORM: ScheduleFormState = {
  name: '',
  description: '',
  enabled: true,
  triggerType: 'interval',
  cronExpression: '0 9 * * *',
  cronTimezone: '',
  intervalSeconds: '3600',
  onceAt: '',
  contentType: 'instruction',
  taskTitle: '',
  taskDescription: '',
  taskPriority: 'normal',
  taskTags: '',
  scriptSource: '',
  scriptTimeoutSeconds: '120',
  scriptDeliveryMode: 'none',
  targetChannelId: '',
  targetSessionId: '',
  targetSessionType: '',
}

export function buildScheduleTargetSession(
  form: Pick<ScheduleFormState, 'targetChannelId' | 'targetSessionId' | 'targetSessionType'>,
  sessions: ChannelSession[],
  existingTargetSession?: Schedule['target_session'],
): Schedule['target_session'] | undefined {
  const targetSet = !!(form.targetChannelId && form.targetSessionId && form.targetSessionType)
  if (!targetSet) return undefined

  const targetSession = sessions.find((s) => s.id === form.targetSessionId)
  const platformSessionId = targetSession?.platform_session_id
    ?? (
      existingTargetSession?.channel_id === form.targetChannelId
      && existingTargetSession.session_id === form.targetSessionId
      && existingTargetSession.type === form.targetSessionType
        ? existingTargetSession.platform_session_id
        : undefined
    )

  return {
    channel_id: form.targetChannelId,
    session_id: form.targetSessionId,
    ...(platformSessionId ? { platform_session_id: platformSessionId } : {}),
    type: form.targetSessionType as 'private' | 'group',
  }
}

export function formToPayload(
  form: ScheduleFormState,
  sessions: ChannelSession[],
  existingSchedule?: Schedule | null,
): CreateScheduleData {
  let trigger: ScheduleTrigger
  switch (form.triggerType) {
    case 'cron':
      trigger = {
        type: 'cron',
        expression: form.cronExpression.trim(),
        ...(form.cronTimezone.trim() ? { timezone: form.cronTimezone.trim() } : {}),
      }
      break
    case 'interval':
      trigger = { type: 'interval', seconds: parseInt(form.intervalSeconds, 10) || 60 }
      break
    case 'once':
      trigger = { type: 'once', execute_at: new Date(form.onceAt).toISOString() }
      break
  }

  const content = form.contentType === 'instruction'
    ? {
        task_template: {
          title: form.taskTitle.trim(),
          description: form.taskDescription.trim() || undefined,
          priority: form.taskPriority as ScheduleTaskTemplate['priority'],
          tags: form.taskTags.split(',').map(s => s.trim()).filter(Boolean),
        },
      }
    : {
        script: {
          source: form.scriptSource,
          timeout_seconds: Number(form.scriptTimeoutSeconds),
          deliver_result: form.scriptDeliveryMode !== 'none',
          ...(form.scriptDeliveryMode !== 'none'
            ? { deliver_condition: form.scriptDeliveryMode }
            : {}),
        } satisfies ScheduleScriptInput,
      }

  const targetSession = buildScheduleTargetSession(
    {
      targetChannelId: form.targetChannelId,
      targetSessionId: form.targetSessionId,
      targetSessionType: form.targetSessionType,
    },
    sessions,
    existingSchedule?.target_session,
  )

  return {
    name: form.name.trim(),
    description: form.description.trim() || undefined,
    enabled: form.enabled,
    trigger,
    ...content,
    ...(targetSession ? { target_session: targetSession } : {}),
  } as CreateScheduleData
}

export function buildScheduleUpdateData(
  form: ScheduleFormState,
  existingSchedule: Schedule,
): UpdateScheduleData {
  const { target_session: _targetSession, ...payload } = formToPayload(form, [], existingSchedule)
  if (form.contentType === 'instruction' && existingSchedule.script) {
    return { ...payload, script: null }
  }
  if (form.contentType === 'script' && existingSchedule.task_template) {
    return { ...payload, task_template: null }
  }
  return payload
}

export function scheduleToForm(s: Schedule): ScheduleFormState {
  const task = s.task_template
  const base: ScheduleFormState = {
    ...EMPTY_FORM,
    name: s.name,
    description: s.description ?? '',
    enabled: s.enabled,
    triggerType: s.trigger.type,
    contentType: s.script ? 'script' : 'instruction',
    taskTitle: task?.title ?? '',
    taskDescription: task?.description ?? '',
    taskPriority: task?.priority ?? 'normal',
    taskTags: task?.tags.join(', ') ?? '',
    scriptSource: s.script?.source ?? '',
    scriptTimeoutSeconds: String(s.script?.timeout_seconds ?? 120),
    scriptDeliveryMode: !s.script?.deliver_result
      ? 'none'
      : (s.script.deliver_condition ?? 'always'),
    targetChannelId: s.target_session?.channel_id ?? '',
    targetSessionId: s.target_session?.session_id ?? '',
    targetSessionType: s.target_session?.type ?? '',
  }
  switch (s.trigger.type) {
    case 'cron':
      base.cronExpression = s.trigger.expression
      base.cronTimezone = s.trigger.timezone ?? ''
      break
    case 'interval':
      base.intervalSeconds = String(s.trigger.seconds)
      break
    case 'once':
      base.onceAt = s.trigger.execute_at.slice(0, 16) // datetime-local format
      break
  }
  return base
}

// ---------------------------------------------------------------------------
// Inline styles (follows codebase pattern — inline + CSS class hybrid)
// ---------------------------------------------------------------------------

const labelStyle: React.CSSProperties = {
  display: 'block',
  marginBottom: '0.25rem',
  fontSize: '0.8rem',
  color: 'var(--text-secondary)',
  fontWeight: 500,
  letterSpacing: '0.03em',
  textTransform: 'uppercase' as const,
  fontFamily: 'var(--font-mono)',
}

const sectionTitle: React.CSSProperties = {
  fontSize: '0.7rem',
  fontWeight: 600,
  color: 'var(--text-muted)',
  textTransform: 'uppercase' as const,
  letterSpacing: '0.1em',
  marginBottom: '0.75rem',
  fontFamily: 'var(--font-mono)',
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export const ScheduleList: React.FC = () => {
  const { t } = useTranslation('tasks')
  const toast = useToast()
  const [schedules, setSchedules] = useState<Schedule[]>([])
  const [loading, setLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [triggerFilter, setTriggerFilter] = useState<ScheduleTriggerType | ''>('')
  const [enabledFilter, setEnabledFilter] = useState<'' | 'true' | 'false'>('')

  // Form state
  const [showForm, setShowForm] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  /** 编辑模式下保留原 schedule，用于判断 target_session 是否需要显式清除（null） */
  const [editingSchedule, setEditingSchedule] = useState<Schedule | null>(null)
  const [form, setForm] = useState<ScheduleFormState>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)

  // Target session 选择器：channel + session 联动
  const [channels, setChannels] = useState<ChannelInstance[]>([])
  const [sessions, setSessions] = useState<ChannelSession[]>([])
  const [sessionsLoading, setSessionsLoading] = useState(false)

  // Delete
  const [deleteTarget, setDeleteTarget] = useState<Schedule | null>(null)
  const [deleting, setDeleting] = useState(false)

  // Trigger now
  const [triggering, setTriggering] = useState<string | null>(null)

  const loadSchedules = useCallback(async () => {
    try {
      setLoading(true)
      const result = await scheduleService.list({
        search: search || undefined,
        trigger_type: triggerFilter || undefined,
        enabled: enabledFilter === '' ? undefined : enabledFilter === 'true',
      })
      setSchedules(result.items)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('schedules.toast.loadFailed'))
    } finally {
      setLoading(false)
    }
  }, [toast, search, triggerFilter, enabledFilter, t])

  useEffect(() => {
    loadSchedules()
  }, [loadSchedules])

  // Auto-refresh every 30s
  useEffect(() => {
    const timer = setInterval(() => {
      scheduleService.list({
        search: search || undefined,
        trigger_type: triggerFilter || undefined,
        enabled: enabledFilter === '' ? undefined : enabledFilter === 'true',
      }).then(result => setSchedules(result.items)).catch(() => {})
    }, 30_000)
    return () => clearInterval(timer)
  }, [search, triggerFilter, enabledFilter])

  // 拉取 channel 列表（mount 一次）
  useEffect(() => {
    channelService.listInstances()
      .then(res => setChannels(res.items))
      .catch(() => { /* 静默：channel 模块未就绪时 dropdown 自然为空 */ })
  }, [])

  // 选中 channel 后拉取 session 列表（带 race 防护）
  useEffect(() => {
    if (!form.targetChannelId) {
      setSessions([])
      return
    }
    let cancelled = false
    setSessionsLoading(true)
    sessionService.listSessions(form.targetChannelId)
      .then(res => {
        if (!cancelled) setSessions(res.items)
      })
      .catch(() => {
        if (!cancelled) setSessions([])
      })
      .finally(() => {
        if (!cancelled) setSessionsLoading(false)
      })
    return () => { cancelled = true }
  }, [form.targetChannelId])

  const openCreate = () => {
    setEditingId(null)
    setEditingSchedule(null)
    setForm(EMPTY_FORM)
    setShowForm(true)
  }

  const openEdit = async (s: Schedule) => {
    try {
      const schedule = s.script ? (await scheduleService.get(s.id, true)).schedule : s
      setEditingId(schedule.id)
      setEditingSchedule(schedule)
      setForm(scheduleToForm(schedule))
      setShowForm(true)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('schedules.toast.loadScheduleFailed'))
    }
  }

  const handleSave = async () => {
    if (!form.name.trim()) { toast.error(t('schedules.toast.nameRequired')); return }
    if (form.contentType === 'instruction' && !form.taskTitle.trim()) {
      toast.error(t('schedules.toast.taskTitleRequired')); return
    }
    if (form.contentType === 'script') {
      const timeout = Number(form.scriptTimeoutSeconds)
      if (!form.scriptSource.trim()) { toast.error(t('schedules.toast.scriptRequired')); return }
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 600) {
        toast.error(t('schedules.toast.scriptTimeoutInvalid')); return
      }
    }
    if (form.triggerType === 'interval') {
      const s = parseInt(form.intervalSeconds, 10)
      if (!s || s < 1) { toast.error(t('schedules.toast.intervalInvalid')); return }
    }
    if (form.triggerType === 'once' && !form.onceAt) { toast.error(t('schedules.toast.executeAtRequired')); return }

    setSaving(true)
    try {
      if (editingId) {
        await scheduleService.update(editingId, buildScheduleUpdateData(form, editingSchedule!))
        toast.success(t('schedules.toast.updated'))
      } else {
        await scheduleService.create(formToPayload(form, sessions))
        toast.success(t('schedules.toast.created'))
      }
      setShowForm(false)
      setEditingId(null)
      setEditingSchedule(null)
      await loadSchedules()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('schedules.toast.saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  const handleToggleEnabled = async (s: Schedule) => {
    try {
      await scheduleService.update(s.id, { enabled: !s.enabled })
      toast.success(s.enabled ? t('schedules.toast.disabled') : t('schedules.toast.enabled'))
      await loadSchedules()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('schedules.toast.actionFailed'))
    }
  }

  const handleDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await scheduleService.delete(deleteTarget.id)
      toast.success(t('schedules.toast.deleted'))
      setDeleteTarget(null)
      await loadSchedules()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('schedules.toast.deleteFailed'))
    } finally {
      setDeleting(false)
    }
  }

  const handleTriggerNow = async (s: Schedule) => {
    setTriggering(s.id)
    try {
      await scheduleService.triggerNow(s.id)
      toast.success(t('schedules.toast.triggered'))
      await loadSchedules()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('schedules.toast.triggerFailed'))
    } finally {
      setTriggering(null)
    }
  }

  const updateForm = (patch: Partial<ScheduleFormState>) =>
    setForm(prev => ({ ...prev, ...patch }))

  if (loading) return <MainLayout><Loading /></MainLayout>

  return (
    <MainLayout>
      {/* Header */}
      <div style={{
        marginBottom: '1.5rem',
        display: 'flex',
        justifyContent: 'space-between',
        alignItems: 'center',
      }}>
        <div>
          <h1 style={{
            fontSize: '1.75rem',
            fontWeight: 700,
            fontFamily: 'var(--font-display)',
            letterSpacing: '-0.02em',
          }}>
            {t('schedules.title')}
          </h1>
          <p style={{
            fontSize: '0.85rem',
            color: 'var(--text-secondary)',
            marginTop: '0.25rem',
          }}>
            {schedules.filter(s => s.enabled).length > 0
              ? t('schedules.activeCount', { total: schedules.length, active: schedules.filter(s => s.enabled).length })
              : t('schedules.count', { total: schedules.length })}
          </p>
        </div>
        <Button variant="primary" onClick={openCreate}>
          {t('schedules.newButton')}
        </Button>
      </div>

      {/* Filters */}
      <div className="sched-filter-bar">
        <input
          className="input"
          placeholder={t('schedules.searchPlaceholder')}
          value={search}
          onChange={e => setSearch(e.target.value)}
          style={{ flex: 1, maxWidth: 280 }}
        />
        <select
          className="select"
          value={triggerFilter}
          onChange={e => setTriggerFilter(e.target.value as ScheduleTriggerType | '')}
        >
          <option value="">{t('schedules.allTypes')}</option>
          <option value="cron">{t('schedules.triggerType.cron')}</option>
          <option value="interval">{t('schedules.triggerType.interval')}</option>
          <option value="once">{t('schedules.triggerType.once')}</option>
        </select>
        <select
          className="select"
          value={enabledFilter}
          onChange={e => setEnabledFilter(e.target.value as '' | 'true' | 'false')}
        >
          <option value="">{t('schedules.allStatuses')}</option>
          <option value="true">{t('schedules.enabled')}</option>
          <option value="false">{t('schedules.disabled')}</option>
        </select>
      </div>

      {/* Create / Edit Form */}
      {showForm && (
        <div className="sched-form-panel">
          <div className="sched-form-header">
            <h3 style={{
              fontFamily: 'var(--font-display)',
              fontSize: '1.1rem',
              fontWeight: 600,
            }}>
              {editingId ? t('schedules.form.editTitle') : t('schedules.form.createTitle')}
            </h3>
            <button
              className="sched-form-close"
              onClick={() => { setShowForm(false); setEditingId(null); setEditingSchedule(null) }}
            >
              &times;
            </button>
          </div>

          <div className="sched-form-body">
            {/* Basic info */}
            <div style={sectionTitle}>{t('schedules.form.basicInfo')}</div>
            <div className="sched-form-grid-2">
              <div>
                <label style={labelStyle}>{t('schedules.form.name')}</label>
                <input
                  className="input"
                  value={form.name}
                  onChange={e => updateForm({ name: e.target.value })}
                  placeholder={t('schedules.form.namePlaceholder')}
                />
              </div>
              <div>
                <label style={labelStyle}>{t('schedules.form.description')}</label>
                <input
                  className="input"
                  value={form.description}
                  onChange={e => updateForm({ description: e.target.value })}
                  placeholder={t('schedules.form.descriptionPlaceholder')}
                />
              </div>
            </div>

            {/* Trigger config */}
            <div style={{ ...sectionTitle, marginTop: '1.25rem' }}>{t('schedules.form.triggerMethod')}</div>
            <div className="sched-trigger-tabs">
              {(['interval', 'cron', 'once'] as ScheduleTriggerType[]).map(type => (
                <button
                  key={type}
                  className={`sched-trigger-tab ${form.triggerType === type ? 'active' : ''}`}
                  onClick={() => updateForm({ triggerType: type })}
                >
                  <span
                    className="sched-trigger-dot"
                    style={{ background: triggerTypeColor(type) }}
                  />
                  {triggerTypeLabel(type)}
                </button>
              ))}
            </div>

            {form.triggerType === 'interval' && (
              <div style={{ marginTop: '0.75rem' }}>
                <label style={labelStyle}>{t('schedules.form.intervalSeconds')}</label>
                <input
                  className="input"
                  type="number"
                  min="1"
                  value={form.intervalSeconds}
                  onChange={e => updateForm({ intervalSeconds: e.target.value })}
                  style={{ maxWidth: 200 }}
                />
                <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
                  = {formatTrigger({ type: 'interval', seconds: parseInt(form.intervalSeconds, 10) || 0 })}
                </div>
              </div>
            )}

            {form.triggerType === 'cron' && (
              <div className="sched-form-grid-2" style={{ marginTop: '0.75rem' }}>
                <div>
                  <label style={labelStyle}>{t('schedules.form.cronExpression')}</label>
                  <input
                    className="input mono"
                    value={form.cronExpression}
                    onChange={e => updateForm({ cronExpression: e.target.value })}
                    placeholder="0 9 * * *"
                  />
                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
                    {t('schedules.form.cronHint')}
                  </div>
                </div>
                <div>
                  <label style={labelStyle}>{t('schedules.form.timezone')}</label>
                  <input
                    className="input"
                    value={form.cronTimezone}
                    onChange={e => updateForm({ cronTimezone: e.target.value })}
                    placeholder="Asia/Shanghai"
                  />
                </div>
              </div>
            )}

            {form.triggerType === 'once' && (
              <div style={{ marginTop: '0.75rem' }}>
                <label style={labelStyle}>{t('schedules.form.executeAt')}</label>
                <input
                  className="input"
                  type="datetime-local"
                  value={form.onceAt}
                  onChange={e => updateForm({ onceAt: e.target.value })}
                  style={{ maxWidth: 280 }}
                />
              </div>
            )}

            {/* Schedule content */}
            <div style={{ ...sectionTitle, marginTop: '1.25rem' }}>{t('schedules.form.content')}</div>
            <div className="sched-trigger-tabs">
              {(['instruction', 'script'] as const).map(type => (
                <button
                  key={type}
                  type="button"
                  className={`sched-trigger-tab ${form.contentType === type ? 'active' : ''}`}
                  onClick={() => updateForm({ contentType: type })}
                >
                  {t(`schedules.contentType.${type}`)}
                </button>
              ))}
            </div>

            {form.contentType === 'instruction' ? (
              <>
                <div className="sched-form-grid-2" style={{ marginTop: '0.75rem' }}>
                  <div>
                    <label style={labelStyle}>{t('schedules.form.taskTitle')}</label>
                    <input
                      className="input"
                      value={form.taskTitle}
                      onChange={e => updateForm({ taskTitle: e.target.value })}
                      placeholder={t('schedules.form.taskTitlePlaceholder', { vars: '{{date}} {{time}} {{schedule_name}}' })}
                    />
                  </div>
                  <div>
                    <label style={labelStyle}>{t('schedules.form.priority')}</label>
                    <select
                      className="select"
                      value={form.taskPriority}
                      onChange={e => updateForm({ taskPriority: e.target.value })}
                    >
                      <option value="low">{t('schedules.priority.low')}</option>
                      <option value="normal">{t('schedules.priority.normal')}</option>
                      <option value="high">{t('schedules.priority.high')}</option>
                      <option value="urgent">{t('schedules.priority.urgent')}</option>
                    </select>
                  </div>
                </div>
                <div style={{ marginTop: '0.75rem' }}>
                  <label style={labelStyle}>{t('schedules.form.taskDescription')}</label>
                  <textarea
                    className="input"
                    value={form.taskDescription}
                    onChange={e => updateForm({ taskDescription: e.target.value })}
                    rows={3}
                    placeholder={t('schedules.form.taskDescriptionPlaceholder')}
                    style={{ resize: 'vertical' }}
                  />
                </div>
                <div style={{ marginTop: '0.75rem' }}>
                  <label style={labelStyle}>{t('schedules.form.tags')}</label>
                  <input
                    className="input"
                    value={form.taskTags}
                    onChange={e => updateForm({ taskTags: e.target.value })}
                    placeholder={t('schedules.form.tagsPlaceholder')}
                  />
                </div>
              </>
            ) : (
              <>
                <div style={{ marginTop: '0.75rem' }}>
                  <label style={labelStyle}>{t('schedules.form.bashScript')}</label>
                  <textarea
                    className="input mono"
                    value={form.scriptSource}
                    onChange={e => updateForm({ scriptSource: e.target.value })}
                    rows={8}
                    spellCheck={false}
                    style={{ resize: 'vertical' }}
                  />
                </div>
                <div className="sched-form-grid-2" style={{ marginTop: '0.75rem' }}>
                  <div>
                    <label style={labelStyle}>{t('schedules.form.timeoutSeconds')}</label>
                    <input
                      className="input"
                      type="number"
                      min="1"
                      max="600"
                      value={form.scriptTimeoutSeconds}
                      onChange={e => updateForm({ scriptTimeoutSeconds: e.target.value })}
                    />
                  </div>
                  <div>
                    <label style={labelStyle}>{t('schedules.form.resultDelivery')}</label>
                    <select
                      className="select"
                      value={form.scriptDeliveryMode}
                      onChange={e => updateForm({ scriptDeliveryMode: e.target.value as ScriptDeliveryMode })}
                    >
                      <option value="none">{t('schedules.form.deliveryNone')}</option>
                      <option value="always">{t('schedules.form.deliveryAlways')}</option>
                      <option value="non_empty">{t('schedules.form.deliveryNonEmpty')}</option>
                      <option value="on_error">{t('schedules.form.deliveryOnError')}</option>
                    </select>
                  </div>
                </div>
                {editingSchedule?.script && (
                  <div className="mono" style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '0.5rem' }}>
                    SHA-256: {editingSchedule.script.source_sha256}
                  </div>
                )}
              </>
            )}

            {/* Target session */}
            <div style={{ ...sectionTitle, marginTop: '1.25rem' }}>{t('schedules.form.targetSession')}{editingId ? '' : t('schedules.form.optionalSuffix')}</div>
            {editingId ? (
              <div className="mono" style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                {form.targetChannelId}::{form.targetSessionId} [{form.targetSessionType}]
              </div>
            ) : <>
            <div style={{
              fontSize: '0.75rem',
              color: 'var(--text-muted)',
              marginBottom: '0.75rem',
              lineHeight: 1.5,
            }}>
              {t('schedules.form.targetSessionHint')}
            </div>
            <div className="sched-form-grid-2">
              <div>
                <label style={labelStyle}>{t('schedules.form.channel')}</label>
                <select
                  className="select"
                  value={form.targetChannelId}
                  onChange={e => updateForm({
                    targetChannelId: e.target.value,
                    targetSessionId: '',
                    targetSessionType: '',
                  })}
                >
                  <option value="">{t('schedules.form.noTarget')}</option>
                  {channels.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.platform})
                    </option>
                  ))}
                </select>
              </div>
              {form.targetChannelId && (
                <div>
                  <label style={labelStyle}>{t('schedules.form.session')}</label>
                  <select
                    className="select"
                    value={form.targetSessionId}
                    onChange={e => {
                      const sid = e.target.value
                      const sess = sessions.find(s => s.id === sid)
                      updateForm({
                        targetSessionId: sid,
                        targetSessionType: sess?.type ?? '',
                      })
                    }}
                    disabled={sessionsLoading}
                  >
                    <option value="">
                      {sessionsLoading ? t('schedules.form.loadingSessions') : t('schedules.form.selectPlaceholder')}
                    </option>
                    {sessions.map(s => (
                      <option key={s.id} value={s.id}>
                        {s.title} [{s.type}]
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>
            {form.targetChannelId && form.targetSessionId && (
              <div style={{ marginTop: '0.5rem' }}>
                <button
                  type="button"
                  className="sched-action-btn"
                  onClick={() => updateForm({
                    targetChannelId: '',
                    targetSessionId: '',
                    targetSessionType: '',
                  })}
                  style={{
                    fontSize: '0.75rem',
                    padding: '0.25rem 0.75rem',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {t('schedules.form.clearTarget')}
                </button>
              </div>
            )}
            </>}

            {/* Enabled toggle */}
            <div style={{ marginTop: '1.25rem', display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
              <label className="sched-toggle">
                <input
                  type="checkbox"
                  checked={form.enabled}
                  onChange={e => updateForm({ enabled: e.target.checked })}
                />
                <span className="sched-toggle-track" />
              </label>
              <span style={{ fontSize: '0.85rem', color: form.enabled ? 'var(--success)' : 'var(--text-muted)' }}>
                {form.enabled ? t('schedules.form.enableNow') : t('schedules.form.enableLater')}
              </span>
            </div>
          </div>

          <div className="sched-form-footer">
            <Button variant="secondary" onClick={() => { setShowForm(false); setEditingId(null); setEditingSchedule(null) }}>
              {t('common.cancel')}
            </Button>
            <Button variant="primary" onClick={handleSave} disabled={saving}>
              {saving ? t('schedules.form.saving') : editingId ? t('schedules.form.update') : t('schedules.form.create')}
            </Button>
          </div>
        </div>
      )}

      {/* Schedule List */}
      {schedules.length === 0 ? (
        <div className="sched-empty">
          <div className="sched-empty-icon">&#128197;</div>
          <p>{t('schedules.empty.title')}</p>
          <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
            {t('schedules.empty.hint')}
          </p>
        </div>
      ) : (
        <div className="sched-grid">
          {schedules.map(s => (
            <div
              key={s.id}
              className={`sched-card ${!s.enabled ? 'disabled' : ''}`}
            >
              {/* Left accent bar */}
              <div
                className="sched-card-accent"
                style={{
                  background: s.enabled
                    ? triggerTypeColor(s.trigger.type)
                    : 'var(--text-muted)',
                }}
              />

              <div className="sched-card-body">
                {/* Top row: name + badges */}
                <div className="sched-card-header">
                  <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flex: 1, minWidth: 0 }}>
                    <span className="sched-card-name">{s.name}</span>
                    <span
                      className="sched-badge"
                      style={{
                        background: `${triggerTypeColor(s.trigger.type)}20`,
                        color: triggerTypeColor(s.trigger.type),
                      }}
                    >
                      {triggerTypeLabel(s.trigger.type)}
                    </span>
                    <span className="sched-badge" style={{ background: 'var(--surface-raised)', color: 'var(--text-secondary)' }}>
                      {s.script ? t('schedules.contentType.script') : t('schedules.contentType.instruction')}
                    </span>
                    {s.is_builtin && (
                      <span className="sched-badge" style={{
                        background: 'rgba(139,92,246,0.15)',
                        color: '#8b5cf6',
                      }}>
                        {t('schedules.builtinBadge')}
                      </span>
                    )}
                    {!s.enabled && (
                      <span className="sched-badge" style={{
                        background: 'var(--error-glow)',
                        color: 'var(--error)',
                      }}>
                        {t('schedules.disabledBadge')}
                      </span>
                    )}
                  </div>
                  <div className="sched-card-actions">
                    <Tooltip content={s.enabled ? t('schedules.actions.disable') : t('schedules.actions.enable')}>
                    <button
                      className="sched-action-btn"
                      aria-label={s.enabled ? t('schedules.actions.disableAria') : t('schedules.actions.enableAria')}
                      onClick={() => handleToggleEnabled(s)}
                    >
                      {s.enabled ? '||' : '\u25B6'}
                      </button>
                    </Tooltip>
                    <Tooltip content={t('schedules.actions.triggerNow')}>
                      <button
                        className="sched-action-btn trigger"
                        aria-label={t('schedules.actions.triggerNowAria')}
                        disabled={triggering === s.id}
                        onClick={() => handleTriggerNow(s)}
                      >
                      {triggering === s.id ? '...' : '\u26A1'}
                    </button>
                    </Tooltip>
                    <Tooltip content={t('common.edit')}>
                      <button
                        className="sched-action-btn"
                        aria-label={t('schedules.actions.editAria')}
                        onClick={() => openEdit(s)}
                      >
                        &#9998;
                      </button>
                    </Tooltip>
                    {!s.is_builtin && (
                      <Tooltip content={t('common.delete')}>
                        <button
                          className="sched-action-btn danger"
                          aria-label={t('schedules.actions.deleteAria')}
                          onClick={() => setDeleteTarget(s)}
                        >
                          &times;
                        </button>
                      </Tooltip>
                    )}
                  </div>
                </div>

                {/* Description */}
                {s.description && (
                  <div className="sched-card-desc">{s.description}</div>
                )}

                {/* Trigger detail */}
                <div className="sched-card-trigger mono">
                  {formatTrigger(s.trigger)}
                </div>

                {/* Stats row */}
                <div className="sched-card-stats">
                  <div className="sched-stat">
                    <span className="sched-stat-label">{t('schedules.stats.executionCount')}</span>
                    <span className="sched-stat-value">{s.execution_count}</span>
                  </div>
                  <div className="sched-stat">
                    <span className="sched-stat-label">{t('schedules.stats.lastTriggered')}</span>
                    <span className="sched-stat-value">{relativeTime(s.last_triggered_at)}</span>
                  </div>
                  <div className="sched-stat">
                    <span className="sched-stat-label">{t('schedules.stats.nextTrigger')}</span>
                    <span className="sched-stat-value">
                      {s.enabled && s.next_trigger_at
                        ? formatDateTime(s.next_trigger_at)
                        : '--'}
                    </span>
                  </div>
                  {s.task_template ? (
                    <div className="sched-stat">
                      <span className="sched-stat-label">{t('schedules.stats.instruction')}</span>
                      <span className="sched-stat-value" style={{ fontSize: '0.75rem' }}>
                        {s.task_template.title.length > 30
                          ? s.task_template.title.slice(0, 30) + '...'
                          : s.task_template.title}
                        <span style={{ color: 'var(--text-muted)', marginLeft: '0.5rem' }}>
                          [{priorityLabel(s.task_template.priority)}]
                        </span>
                      </span>
                    </div>
                  ) : s.script && (
                    <div className="sched-stat">
                      <span className="sched-stat-label">{t('schedules.stats.script')}</span>
                      <span className="sched-stat-value mono" style={{ fontSize: '0.75rem' }}>
                        {s.script.source_sha256.slice(0, 12)} · {s.script.timeout_seconds}s · {formatScriptDeliveryLabel(s.script)}
                      </span>
                    </div>
                  )}
                </div>

                {/* Tags */}
                {s.task_template && s.task_template.tags.length > 0 && (
                  <div className="sched-card-tags">
                    {s.task_template.tags.map(tag => (
                      <span key={tag} className="sched-tag">{tag}</span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Delete confirm */}
      <ConfirmModal
        open={!!deleteTarget}
        title={t('schedules.deleteModal.title')}
        message={t('schedules.deleteModal.message', { name: deleteTarget?.name })}
        confirmVariant="danger"
        loading={deleting}
        onConfirm={handleDelete}
        onCancel={() => setDeleteTarget(null)}
      />
    </MainLayout>
  )
}
