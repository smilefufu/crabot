import { randomUUID } from 'crypto'
import { promises as fs } from 'fs'
import { join } from 'path'
import { readJsonDurable, writeFileDurable, type DurableReadCorruptionEvent } from 'crabot-shared'
import { AsyncMutex } from '../async-mutex.js'
import type { IncarnationId, NormalizedTraceEvent, WorkerImplId } from '../types.js'
import type { ManagerKey } from './ledger-types.js'
import { WorkerFileCache } from './receipt-store-io.js'
import type { HarnessEvent } from './worker-events.js'

/** protocol-agent-v3 §4.1：无错误 activity 冷场监督间隔（非固定心跳）。 */
export const QUIET_SUPERVISION_MS = 15 * 60 * 1000

function quietRetryAfterAt(nowIso: string): string {
  return new Date(Date.parse(nowIso) + QUIET_SUPERVISION_MS).toISOString()
}

export interface NativeActivityCursor {
  readonly incarnation_id: IncarnationId
  readonly impl: WorkerImplId
  readonly seq: number
  readonly offset: number
}

export interface PendingActivityNotification {
  readonly notification_id: string
  readonly worker_id: string
  readonly manager_key: ManagerKey
  readonly incarnation_id: IncarnationId
  readonly impl: WorkerImplId
  readonly seq: number
  readonly activity_from: string
  readonly activity_through: string
  readonly preview: string
  readonly has_error?: boolean
  readonly event: HarnessEvent
  readonly event_written: boolean
  /** Number of attempts that did not produce a durable Manager consumption acknowledgement. */
  readonly attempts: number
  /** The earliest next attempt after an unconsumed delivery. Omitted means first delivery is due. */
  readonly retry_after_at?: string
  readonly consumed_at?: string
}

/**
 * A Harness-owned copy of the adapter's normalized, redacted activity projection. It is a
 * handoff fallback only; the native session remains the preferred source of truth.
 */
export interface PersistedNativeActivity {
  readonly incarnation_id: IncarnationId
  readonly impl: WorkerImplId
  readonly seq: number
  readonly ts: string
  readonly kind: NormalizedTraceEvent['kind']
  readonly role?: NormalizedTraceEvent['role']
  readonly summary: string
  readonly source_offset?: number
}

interface ActivityState {
  readonly version: 1
  readonly cursors: NativeActivityCursor[]
  readonly activities: PersistedNativeActivity[]
  readonly notifications: PendingActivityNotification[]
}

async function writeAtomic(path: string, contents: string): Promise<void> {
  await writeFileDurable(path, contents, { encoding: 'utf8', mode: 0o600, ensureDirMode: 0o700 })
}

/**
 * Durable native-trace high-water marks and activity delivery responsibilities.
 * The native session remains preferred; this store retains its normalized, redacted observations
 * for Manager notification recovery and handoff when the source becomes unreadable.
 */
export class NativeActivityStore {
  private readonly mutexes = new Map<string, AsyncMutex>()
  /** Cache only unconsumed notifications (not historical activities arrays). */
  private readonly pendingCache = new WorkerFileCache<PendingActivityNotification[]>()
  private onWarning?: (event: DurableReadCorruptionEvent) => void

  constructor(private readonly workersDir: string) {}

  setStorageWarningHandler(handler: (event: DurableReadCorruptionEvent) => void): void {
    this.onWarning = handler
  }

  async cursor(workerId: string, incarnationId: IncarnationId): Promise<number> {
    return this.mutex(workerId).run(async () =>
      (await this.read(workerId)).cursors.find((item) => item.incarnation_id === incarnationId)?.offset ?? 0,
    )
  }

  async hasCursor(workerId: string, incarnationId: IncarnationId): Promise<boolean> {
    return this.mutex(workerId).run(async () =>
      (await this.read(workerId)).cursors.some((item) => item.incarnation_id === incarnationId),
    )
  }

  async activities(workerId: string, incarnationId: IncarnationId): Promise<PersistedNativeActivity[]> {
    return this.mutex(workerId).run(async () =>
      (await this.read(workerId)).activities.filter((item) => item.incarnation_id === incarnationId),
    )
  }

  async trace(
    workerId: string,
    incarnationId: IncarnationId,
    offset: number,
  ): Promise<{ events: NormalizedTraceEvent[]; nextCursor: { offset: number } }> {
    return this.mutex(workerId).run(async () => {
      const state = await this.read(workerId)
      const nextOffset = state.cursors.find((item) => item.incarnation_id === incarnationId)?.offset ?? offset
      const events = state.activities
        .filter((item) =>
          item.incarnation_id === incarnationId &&
          item.source_offset !== undefined &&
          item.source_offset >= offset,
        )
        .map((item): NormalizedTraceEvent => ({
          ts: item.ts,
          kind: item.kind,
          ...(item.role ? { role: item.role } : {}),
          summary: item.summary,
          source: 'native',
          ...(item.source_offset === undefined ? {} : { source_offset: item.source_offset }),
        }))
      return { events, nextCursor: { offset: Math.max(offset, nextOffset) } }
    })
  }

  async record(params: Omit<PendingActivityNotification, 'notification_id' | 'event_written' | 'attempts' | 'retry_after_at' | 'consumed_at'>): Promise<PendingActivityNotification> {
    return this.mutex(params.worker_id).run(async () => {
      const state = await this.read(params.worker_id)
      const notification: PendingActivityNotification = {
        ...params,
        notification_id: randomUUID(),
        event_written: false,
        attempts: 0,
      }
      await this.write(params.worker_id, {
        ...state,
        notifications: [...state.notifications, notification],
      })
      return notification
    })
  }

  async commitObservation(params: {
    readonly worker_id: string
    readonly cursor: NativeActivityCursor
    readonly activity?: ReadonlyArray<NormalizedTraceEvent>
    readonly notification?: Omit<PendingActivityNotification, 'notification_id' | 'event_written' | 'attempts' | 'retry_after_at' | 'consumed_at'>
    /** 冷场监督计时锚点；有 activity_available 通知时必填。 */
    readonly now?: string
  }): Promise<PendingActivityNotification | undefined> {
    return this.mutex(params.worker_id).run(async () => {
      const state = await this.read(params.worker_id)
      const cursors = state.cursors.filter((item) => item.incarnation_id !== params.cursor.incarnation_id)
      cursors.push(params.cursor)
      const activities = mergeActivities(state.activities, params.cursor, params.activity ?? [])
      const incoming = params.notification
      if (!incoming) {
        await this.write(params.worker_id, { ...state, cursors, activities })
        return undefined
      }
      const nowIso = params.now
      if (!nowIso || !Number.isFinite(Date.parse(nowIso))) {
        throw new Error('NativeActivityStore.commitObservation requires a valid now for activity notifications')
      }
      const existingIndex = state.notifications.findIndex((item) =>
        item.consumed_at === undefined &&
        item.incarnation_id === incoming.incarnation_id &&
        item.event.kind === 'activity_available',
      )
      if (existingIndex >= 0) {
        const existing = state.notifications[existingIndex]
        const hasError = existing.has_error === true || incoming.has_error === true
        const { retry_after_at: _priorRetry, ...existingRest } = existing
        const notification: PendingActivityNotification = {
          ...existingRest,
          activity_through: incoming.activity_through,
          preview: incoming.preview,
          has_error: hasError,
          // 无错误：每次新进度刷新冷场时钟；有错误：立刻到期（清掉 defer / 失败退避）。
          ...(hasError ? {} : { retry_after_at: quietRetryAfterAt(nowIso), attempts: 0 }),
          event: {
            ...existing.event,
            detail: {
              ...existing.event.detail,
              from_cursor: existing.activity_from,
              through_cursor: incoming.activity_through,
              preview: incoming.preview,
              has_error: hasError,
            },
          },
        }
        const notifications = [...state.notifications]
        notifications[existingIndex] = notification
        await this.write(params.worker_id, { ...state, cursors, activities, notifications })
        return notification
      }
      const hasError = incoming.has_error === true
      const notification: PendingActivityNotification = {
        ...incoming,
        notification_id: randomUUID(),
        event_written: false,
        attempts: 0,
        ...(hasError ? {} : { retry_after_at: quietRetryAfterAt(nowIso) }),
      }
      await this.write(params.worker_id, {
        ...state,
        cursors,
        activities,
        notifications: [...state.notifications, notification],
      })
      return notification
    })
  }

  /**
   * 完成回合已立刻唤醒 Manager 并覆盖同化身进度时，结算尚未投递的无错误
   * `activity_available`，避免 15 分钟后再发一次冷场监督（spec 验收 #8）。
   */
  async consumeQuietPendingForIncarnation(
    workerId: string,
    incarnationId: IncarnationId,
    consumedAt: string,
  ): Promise<number> {
    return this.mutex(workerId).run(async () => {
      const state = await this.read(workerId)
      let consumed = 0
      const notifications = state.notifications.map((item) => {
        if (
          item.consumed_at !== undefined ||
          item.incarnation_id !== incarnationId ||
          item.event.kind !== 'activity_available' ||
          item.has_error === true
        ) {
          return item
        }
        consumed += 1
        return { ...item, consumed_at: consumedAt }
      })
      if (consumed === 0) return 0
      await this.write(workerId, { ...state, notifications })
      return consumed
    })
  }

  /**
   * 启动对账：为尚无 `retry_after_at` 的无错误 pending activity 武装冷场计时，
   * 避免升级后把历史未读立刻当成可投递。
   */
  async armQuietSupervision(workerId: string, nowIso: string): Promise<void> {
    if (!Number.isFinite(Date.parse(nowIso))) {
      throw new Error('NativeActivityStore.armQuietSupervision requires a valid now')
    }
    await this.mutex(workerId).run(async () => {
      const state = await this.read(workerId)
      let changed = false
      const notifications = state.notifications.map((item) => {
        if (
          item.consumed_at !== undefined ||
          item.event.kind !== 'activity_available' ||
          item.has_error === true ||
          item.retry_after_at !== undefined
        ) {
          return item
        }
        changed = true
        return { ...item, retry_after_at: quietRetryAfterAt(nowIso), attempts: 0 }
      })
      if (!changed) return
      await this.write(workerId, { ...state, notifications })
    })
  }

  async pending(workerId: string): Promise<PendingActivityNotification[]> {
    return this.mutex(workerId).run(() => this.readPendingCached(workerId))
  }

  async due(workerId: string, now: string): Promise<PendingActivityNotification[]> {
    const nowMs = Date.parse(now)
    return this.mutex(workerId).run(async () =>
      (await this.readPendingCached(workerId)).filter((item) =>
        item.consumed_at === undefined &&
        (item.retry_after_at === undefined || !Number.isFinite(Date.parse(item.retry_after_at)) || Date.parse(item.retry_after_at) <= nowMs),
      ),
    )
  }

  async markEventWritten(workerId: string, notificationId: string): Promise<void> {
    await this.patchNotification(workerId, notificationId, (item) => ({ ...item, event_written: true }))
  }

  /** Do not let an acknowledgement for an older activity range consume a merged newer range. */
  async markConsumedIfUnchanged(
    workerId: string,
    notificationId: string,
    activityThrough: string,
    consumedAt: string,
  ): Promise<boolean> {
    return this.mutex(workerId).run(async () => {
      const state = await this.read(workerId)
      const index = state.notifications.findIndex((item) => item.notification_id === notificationId)
      const notification = index < 0 ? undefined : state.notifications[index]
      if (!notification || notification.consumed_at !== undefined || notification.activity_through !== activityThrough) return false
      const notifications = [...state.notifications]
      notifications[index] = { ...notification, consumed_at: consumedAt }
      await this.write(workerId, { ...state, notifications })
      return true
    })
  }

  async markDeliveryAttempt(workerId: string, notificationId: string, attemptedAt: string): Promise<void> {
    await this.patchNotification(workerId, notificationId, (item) => {
      const attempts = (item.attempts ?? 0) + 1
      return {
        ...item,
        attempts,
        retry_after_at: new Date(Date.parse(attemptedAt) + retryDelayMs(attempts)).toISOString(),
      }
    })
  }

  /** Upgrade legacy native-offset cursor fields without overwriting a concurrently merged range. */
  async replaceActivityCursorsIfUnchanged(
    workerId: string,
    notificationId: string,
    expected: { readonly activity_from: string; readonly activity_through: string },
    replacement: { readonly activity_from: string; readonly activity_through: string },
  ): Promise<PendingActivityNotification | undefined> {
    return this.mutex(workerId).run(async () => {
      const state = await this.read(workerId)
      const index = state.notifications.findIndex((item) => item.notification_id === notificationId)
      const current = index < 0 ? undefined : state.notifications[index]
      if (!current || current.consumed_at !== undefined || current.event.kind !== 'activity_available') return undefined
      const activityFrom = current.activity_from === expected.activity_from
        ? replacement.activity_from
        : current.activity_from
      const activityThrough = current.activity_through === expected.activity_through
        ? replacement.activity_through
        : current.activity_through
      if (activityFrom === current.activity_from && activityThrough === current.activity_through) return current
      const notification: PendingActivityNotification = {
        ...current,
        activity_from: activityFrom,
        activity_through: activityThrough,
        event: {
          ...current.event,
          detail: {
            ...(current.event.detail ?? {}),
            from_cursor: activityFrom,
            through_cursor: activityThrough,
          },
        },
      }
      const notifications = [...state.notifications]
      notifications[index] = notification
      await this.write(workerId, { ...state, notifications })
      return notification
    })
  }

  private async patchNotification(
    workerId: string,
    notificationId: string,
    update: (item: PendingActivityNotification) => PendingActivityNotification,
  ): Promise<void> {
    await this.mutex(workerId).run(async () => {
      const state = await this.read(workerId)
      const notifications = state.notifications.map((item) => item.notification_id === notificationId ? update(item) : item)
      await this.write(workerId, { ...state, notifications })
    })
  }

  private mutex(workerId: string): AsyncMutex {
    let mutex = this.mutexes.get(workerId)
    if (!mutex) {
      mutex = new AsyncMutex()
      this.mutexes.set(workerId, mutex)
    }
    return mutex
  }

  private path(workerId: string): string {
    return join(this.workersDir, workerId, 'native-activity.json')
  }

  private async readPendingCached(workerId: string): Promise<PendingActivityNotification[]> {
    return this.pendingCache.read(
      workerId,
      this.path(workerId),
      () => [],
      async () => ({
        value: (await this.read(workerId)).notifications.filter((item) => item.consumed_at === undefined),
      }),
    )
  }

  private async read(workerId: string): Promise<ActivityState> {
    let quarantined = false
    const parsed = await readJsonDurable<Partial<ActivityState>>(this.path(workerId), {
      onCorrupt: 'quarantine',
      validate: (value) =>
        Boolean(
          value
          && typeof value === 'object'
          && !Array.isArray(value)
          && (value as Partial<ActivityState>).version === 1
          && Array.isArray((value as Partial<ActivityState>).cursors)
          && Array.isArray((value as Partial<ActivityState>).notifications),
        ),
      onWarning: (event) => {
        quarantined = true
        this.onWarning?.(event)
      },
    })
    if (quarantined) {
      this.pendingCache.invalidate(workerId)
    }
    if (!parsed) {
      return { version: 1, cursors: [], activities: [], notifications: [] }
    }
    return {
      version: 1,
      cursors: parsed.cursors as NativeActivityCursor[],
      activities: Array.isArray(parsed.activities) ? parsed.activities as PersistedNativeActivity[] : [],
      notifications: parsed.notifications as PendingActivityNotification[],
    }
  }

  private async write(workerId: string, state: ActivityState): Promise<void> {
    this.pendingCache.invalidate(workerId)
    await writeAtomic(this.path(workerId), JSON.stringify(state, null, 2) + '\n')
  }
}

function mergeActivities(
  existing: readonly PersistedNativeActivity[],
  cursor: NativeActivityCursor,
  events: ReadonlyArray<NormalizedTraceEvent>,
): PersistedNativeActivity[] {
  const next = [...existing]
  const known = new Set(existing.map(activityKey))
  for (const event of events) {
    if (event.source === 'harness' || !event.summary.trim()) continue
    const item: PersistedNativeActivity = {
      incarnation_id: cursor.incarnation_id,
      impl: cursor.impl,
      seq: cursor.seq,
      ts: event.ts,
      kind: event.kind,
      ...(event.role ? { role: event.role } : {}),
      summary: event.summary,
      ...(event.source_offset === undefined ? {} : { source_offset: event.source_offset }),
    }
    const key = activityKey(item)
    if (known.has(key)) continue
    known.add(key)
    next.push(item)
  }
  return next
}

function retryDelayMs(attempts: number): number {
  const schedule = [30_000, 60_000, 120_000, 300_000]
  return schedule[Math.min(Math.max(attempts - 1, 0), schedule.length - 1)]
}

function activityKey(item: PersistedNativeActivity): string {
  return item.source_offset === undefined
    ? `${item.incarnation_id}:${item.ts}:${item.kind}:${item.role ?? ''}:${item.summary}`
    : `${item.incarnation_id}:offset:${item.source_offset}:${item.kind}:${item.role ?? ''}:${item.summary}`
}
