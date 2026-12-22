/**
 * 消息气泡旁任务状态小图标
 * 运行中 → spinner；等待 → ⏸；完成 → ✓；失败 → ✗；无快照 → 灰色 ○
 * hover tooltip 显示标题 + 状态 + 当前步骤；点击跳 /traces?task_id=
 */
import React from 'react'
import { useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import i18n from '../../i18n'
import { Tooltip } from '../../components/Common/Tooltip'
import type { ChatTaskSnapshot } from '../../types/chat'

/**
 * 状态中文映射。上半段是 v2 存量任务的状态，下半段是 protocol-agent-v3 §5.2 的精简状态机
 * （cutover 之后 agent 事件推过来的就是这几个值）。两套并存：历史卡片仍要看得懂。
 */
function haltedPhrase(snapshot: ChatTaskSnapshot): string {
  const halt = snapshot.halt
  if (halt?.worker_self_report) {
    return i18n.t(
      halt.worker_self_report.outcome === 'failed'
        ? 'chat:taskStatus.haltedSelfReportFailed'
        : 'chat:taskStatus.haltedSelfReportCompleted',
      { summary: halt.worker_self_report.summary },
    )
  }
  if (halt?.stop_unverified) return i18n.t('chat:taskStatus.haltedUnverified')
  if (halt?.halt_reason === 'crashed') return i18n.t('chat:taskStatus.haltedCrashed')
  return i18n.t('chat:taskStatus.haltedDefault')
}

const KNOWN_STATUSES = new Set([
  'pending', 'planning', 'executing', 'waiting', 'waiting_human',
  'completed', 'failed', 'cancelled',
  // protocol-agent-v3 §5.2(2026-08-31 状态机修正:4 态)
  'queued', 'running', 'halted', 'closed',
  // 旧值兼容(历史数据)
  'waiting_input',
])

function getStatusLabel(status: string): string {
  return KNOWN_STATUSES.has(status) ? i18n.t(`chat:taskStatus.labels.${status}`) : status
}

/** 运行中状态（显示 spinner） */
const SPINNING_STATUSES = new Set(['pending', 'planning', 'executing', 'queued', 'running'])

/** 等待状态（显示 ⏸） */
const WAITING_STATUSES = new Set(['waiting', 'waiting_human', 'waiting_input', 'halted'])

interface TaskStatusIconProps {
  taskId: string
  snapshot?: ChatTaskSnapshot
}

export const TaskStatusIcon: React.FC<TaskStatusIconProps> = ({ taskId, snapshot }) => {
  const { t } = useTranslation('chat')
  const navigate = useNavigate()

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation()
    navigate(`/traces?task_id=${encodeURIComponent(taskId)}`)
  }

  // Tooltip 内容
  const tooltipContent = (
    <div style={{ fontSize: '0.8rem', lineHeight: 1.5, maxWidth: 220 }}>
      <div style={{ fontWeight: 600, marginBottom: 2 }}>
        {snapshot ? snapshot.title : taskId.slice(0, 12)}
      </div>
      {snapshot && (
        <div style={{ color: 'rgba(255,255,255,0.85)' }}>
          {t('taskStatus.statusLabel', {
            status: snapshot.status === 'halted' ? haltedPhrase(snapshot) : getStatusLabel(snapshot.status),
          })}
        </div>
      )}
      {snapshot?.step && (
        <div style={{ color: 'rgba(255,255,255,0.75)', marginTop: 2 }}>
          {t('taskStatus.progress', {
            current: snapshot.step.index + 1,
            total: snapshot.step.total,
            description: snapshot.step.description,
          })}
        </div>
      )}
    </div>
  )

  // 图标主体
  let icon: React.ReactNode
  if (!snapshot) {
    // 无快照：灰色空心圆
    icon = (
      <div
        style={{
          width: 16,
          height: 16,
          borderRadius: '50%',
          border: '1.5px solid var(--text-secondary)',
          opacity: 0.5,
        }}
      />
    )
  } else if (SPINNING_STATUSES.has(snapshot.status)) {
    icon = (
      <div className="spinner" style={{ width: 14, height: 14, borderWidth: 2, flexShrink: 0 }} />
    )
  } else if (WAITING_STATUSES.has(snapshot.status)) {
    icon = (
      <span
        style={{ fontSize: 14, lineHeight: 1, color: 'var(--warning)', userSelect: 'none' }}
        aria-label={t('taskStatus.aria.waiting')}
      >
        ⏸
      </span>
    )
  } else if (snapshot.status === 'completed') {
    icon = (
      <span
        style={{ fontSize: 13, lineHeight: 1, color: 'var(--success)', fontWeight: 700, userSelect: 'none' }}
        aria-label={t('taskStatus.aria.completed')}
      >
        ✓
      </span>
    )
  } else if (snapshot.status === 'closed') {
    icon = (
      <span
        style={{ fontSize: 13, lineHeight: 1, color: 'var(--text-secondary)', fontWeight: 700, userSelect: 'none' }}
        aria-label={t('taskStatus.aria.closed')}
      >
        ■
      </span>
    )
  } else if (snapshot.status === 'failed' || snapshot.status === 'cancelled') {
    icon = (
      <span
        style={{ fontSize: 13, lineHeight: 1, color: 'var(--error)', fontWeight: 700, userSelect: 'none' }}
        aria-label={t('taskStatus.aria.failed')}
      >
        ✗
      </span>
    )
  } else {
    // 未知状态：灰色空心圆
    icon = (
      <div
        style={{
          width: 16,
          height: 16,
          borderRadius: '50%',
          border: '1.5px solid var(--text-secondary)',
          opacity: 0.4,
        }}
      />
    )
  }

  return (
    <Tooltip content={tooltipContent} placement="top" size="md">
      <div
        onClick={handleClick}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          width: 20,
          height: 20,
          cursor: 'pointer',
          flexShrink: 0,
        }}
        role="button"
        aria-label={snapshot ? t('taskStatus.aria.taskWithTitle', { title: snapshot.title }) : t('taskStatus.aria.taskWithId', { id: taskId.slice(0, 8) })}
      >
        {icon}
      </div>
    </Tooltip>
  )
}
