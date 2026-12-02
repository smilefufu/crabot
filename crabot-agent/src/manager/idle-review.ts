import type { EngineToolLifecycleEvent } from '../engine/types.js'
import type { ManagerWorkboard, WorkboardItemStatus, WorkboardObjective } from './workboard-store.js'
import { reviewFingerprint } from '../workers/harness/idle-review-facts.js'

const MS_PER_MINUTE = 60 * 1000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR

export interface WorkboardIdleReviewOverdueEntry {
  readonly kind: 'work_item' | 'objective'
  readonly id: string
  readonly title: string
  readonly status?: WorkboardItemStatus
  readonly staleDuration: string
}

export interface WorkboardIdleReviewSummary {
  readonly totalObjectives: number
  readonly totalWorkItems: number
  readonly overdueCount: number
  readonly oldest: ReadonlyArray<WorkboardIdleReviewOverdueEntry>
}

export function formatWorkboardStaleDuration(ageMs: number): string {
  const safeMs = Math.max(0, Number.isFinite(ageMs) ? ageMs : 0)
  if (safeMs < MS_PER_MINUTE) return '不足1分钟'
  if (safeMs < MS_PER_HOUR) return `${Math.floor(safeMs / MS_PER_MINUTE)}分钟`
  if (safeMs < MS_PER_DAY) return `${Math.floor(safeMs / MS_PER_HOUR)}小时`
  const days = Math.floor(safeMs / MS_PER_DAY)
  const hours = Math.floor((safeMs % MS_PER_DAY) / MS_PER_HOUR)
  return hours === 0 ? `${days}天` : `${days}天${hours}小时`
}

function sanitizeSummaryTitle(title: string): string {
  return title.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
}

export function buildIdleReviewSummary(
  board: ManagerWorkboard,
  nowMs: number,
  delayMs = MS_PER_HOUR,
  limit = 10,
): WorkboardIdleReviewSummary | undefined {
  const totalObjectives = board.objectives.length
  let totalWorkItems = 0
  const overdue: Array<Omit<WorkboardIdleReviewOverdueEntry, 'staleDuration'> & { readonly updatedAtMs: number }> = []

  for (const objective of board.objectives) {
    totalWorkItems += objective.work_items.length
    if (objective.work_items.length > 0) {
      for (const item of objective.work_items) {
        const updatedAtMs = Date.parse(item.updated_at)
        if (!Number.isFinite(updatedAtMs) || nowMs - updatedAtMs < delayMs) continue
        overdue.push({
          kind: 'work_item',
          id: item.work_item_id,
          title: sanitizeSummaryTitle(item.title),
          status: item.status,
          updatedAtMs,
        })
      }
      continue
    }
    const updatedAtMs = Date.parse(objective.updated_at)
    if (!Number.isFinite(updatedAtMs) || nowMs - updatedAtMs < delayMs) continue
    overdue.push({
      kind: 'objective',
      id: objective.objective_id,
      title: sanitizeSummaryTitle(objective.title),
      updatedAtMs,
    })
  }

  if (overdue.length === 0) return undefined
  overdue.sort((left, right) => left.updatedAtMs - right.updatedAtMs || left.id.localeCompare(right.id))
  return {
    totalObjectives,
    totalWorkItems,
    overdueCount: overdue.length,
    oldest: overdue.slice(0, Math.max(0, limit)).map(({ updatedAtMs, ...entry }) => ({
      ...entry,
      staleDuration: formatWorkboardStaleDuration(nowMs - updatedAtMs),
    })),
  }
}

function content(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(content)
    if (items.every(item => item && typeof item === 'object' && ('objective_id' in item || 'work_item_id' in item))) {
      items.sort((left, right) => {
        const a = left as Record<string, string>
        const b = right as Record<string, string>
        return (a.work_item_id ?? a.objective_id).localeCompare(b.work_item_id ?? b.objective_id)
      })
    }
    return items
  }
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([key]) => key !== 'updated_at').map(([key, item]) => [key, content(item)]))
  return value
}

export function boardReviewFingerprint(board: ManagerWorkboard): string {
  return reviewFingerprint(content(board))
}

/** Qualification comes from actual tool results, not a completed episode or a preflight read. */
export class IdleReviewRead {
  private readonly read = new Map<string, string>()
  private readonly expected: Map<string, string>
  private invalid = false

  constructor(board: ManagerWorkboard) {
    this.expected = new Map(board.objectives.map(item => [item.objective_id, reviewFingerprint(content(item))]))
  }

  record(event: Extract<EngineToolLifecycleEvent, { type: 'tool_finished' }>, readOnly: boolean): void {
    if (event.isError || !readOnly) this.invalid = true
    if (event.isError || event.name !== 'inspect_workboard'
      || event.input.query !== undefined
      || event.input.detail === 'summary'
      || event.input.work_item_ids !== undefined
      || (event.input.view !== undefined && event.input.view !== 'active')) return
    try {
      const result = JSON.parse(event.output.replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, '')) as { view: string; objectives: WorkboardObjective[] }
      if (result.view !== 'active' || !Array.isArray(result.objectives)) return
      for (const item of result.objectives) this.read.set(item.objective_id, reviewFingerprint(content(item)))
    } catch { this.invalid = true }
  }

  get complete(): boolean {
    return !this.invalid && this.expected.size > 0 && this.expected.size === this.read.size
      && [...this.expected].every(([id, fingerprint]) => this.read.get(id) === fingerprint)
  }
}
