/**
 * Worker 任务状态的人话展示(spec 2026-08-31-worker-stop-oversight-design §11
 * 「Admin 任务页展示形态优化」)。
 *
 * 状态枚举只是机器判据(过滤/图标分支),给人看的文案一律由 evidence 推导:
 * 停因、worker 自报结论、时间,而不是一个干巴巴的状态词。
 */

import i18n from '../../i18n'
import type { WorkerTaskStatus } from '../../services/agent-observability'

export interface WorkerTaskEvidenceShape {
  status: WorkerTaskStatus | string
  halt?: {
    halted_at?: string
    halt_reason?: string
    worker_self_report?: { outcome: 'completed' | 'failed'; summary: string }
    stop_unverified?: boolean
    detail?: string
  }
  closed?: { at?: string; by?: string; note?: string }
}

export type WorkerStateTone = 'muted' | 'info' | 'warn' | 'muted-strong'

export const TONE_COLOR: Record<WorkerStateTone, string> = {
  muted: 'var(--text-muted)',
  'muted-strong': 'var(--text-secondary)',
  info: 'var(--info)',
  warn: 'var(--warning)',
}

export interface WorkerStatePhrase {
  /** 给人看的一句话(已含停因/自报/时间)。 */
  phrase: string
  /** 色调:在跑=info,停止待处置=warn,已关闭/排队=muted。 */
  tone: WorkerStateTone
}

function hhmm(iso: string | undefined): string {
  if (!iso || !Number.isFinite(Date.parse(iso))) return ''
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function haltReasonPhrase(reason: string | undefined, halt: NonNullable<WorkerTaskEvidenceShape['halt']>): string {
  switch (reason) {
    case 'worker_finalized': {
      const report = halt.worker_self_report
      if (report) {
        return i18n.t('tasks:workerState.halt.selfReport', {
          outcome: i18n.t(report.outcome === 'failed' ? 'tasks:workerState.halt.selfReportFailed' : 'tasks:workerState.halt.selfReportCompleted'),
          summary: report.summary,
        })
      }
      return i18n.t('tasks:workerState.halt.selfReportFinalized')
    }
    case 'crashed':
      return halt.detail
        ? i18n.t('tasks:workerState.halt.crashedDetail', { detail: halt.detail })
        : i18n.t('tasks:workerState.halt.crashed')
    case 'pre_migration':
      return i18n.t('tasks:workerState.halt.preMigration')
    case 'unknown':
      return i18n.t(halt.stop_unverified ? 'tasks:workerState.halt.stopUnverified' : 'tasks:workerState.halt.unknown')
    case 'turn_end':
      return i18n.t('tasks:workerState.halt.turnEnd')
    default:
      return i18n.t('tasks:workerState.halt.unknown')
  }
}

/** 组出给人看的状态短语。枚举只作判据,不出现在文案里。 */
export function describeWorkerTask(task: WorkerTaskEvidenceShape): WorkerStatePhrase {
  switch (task.status) {
    case 'running':
      return { phrase: i18n.t('tasks:workerState.running'), tone: 'info' }
    case 'queued':
      return { phrase: i18n.t('tasks:workerState.queued'), tone: 'muted' }
    case 'closed': {
      const at = hhmm(task.closed?.at)
      return {
        phrase: at ? i18n.t('tasks:workerState.closedAt', { time: at }) : i18n.t('tasks:workerState.closed'),
        tone: 'muted-strong',
      }
    }
    case 'halted': {
      const halt = task.halt ?? {}
      const at = hhmm(halt.halted_at)
      const time = at ? i18n.t('tasks:workerState.timeSuffix', { time: at }) : ''
      return {
        phrase: i18n.t('tasks:workerState.halted', {
          reason: haltReasonPhrase(halt.halt_reason, halt),
          time,
        }),
        tone: 'warn',
      }
    }
    default:
      return { phrase: String(task.status ?? ''), tone: 'muted' }
  }
}
