export const DEFAULT_PROVIDER_MAX_CONCURRENCY = 3
export const MAX_PROVIDER_MAX_CONCURRENCY = 64

export type LLMPriority = 'high' | 'low'

export interface ConcurrencyAcquireOptions {
  readonly priority: LLMPriority
  readonly signal?: AbortSignal
  readonly configChangedSignal?: AbortSignal
  readonly subscribeConfigChanged?: (listener: () => void) => () => void
  readonly hasPendingConfigChange?: () => boolean
}

export type ConcurrencyLease =
  | { readonly status: 'acquired'; readonly release: () => void }
  | { readonly status: 'config_changed' }

interface QueuedWaiter {
  readonly priority: LLMPriority
  readonly resolve: (lease: ConcurrencyLease) => void
  readonly reject: (err: unknown) => void
  readonly cleanup: () => void
}

interface ProviderBucket {
  limit: number
  activeHigh: number
  activeLow: number
  readonly highWaiters: QueuedWaiter[]
  readonly lowWaiters: QueuedWaiter[]
}

export function normalizeProviderMaxConcurrency(value: unknown): number {
  if (
    typeof value === 'number'
    && Number.isInteger(value)
    && value >= 1
    && value <= MAX_PROVIDER_MAX_CONCURRENCY
  ) {
    return value
  }
  return DEFAULT_PROVIDER_MAX_CONCURRENCY
}

function createAbortError(): DOMException {
  return new DOMException('Aborted', 'AbortError')
}

/**
 * Process-local per-Provider LLM request concurrency gate.
 *
 * - Default cap per provider is 3 (overridable via `LLMConnectionInfo.max_concurrency`).
 * - Priority fairness:
 *   - `'high'` can use any slot up to `limit` and always dequeues ahead of `'low'` (FIFO per tier).
 *   - `'low'` is capped at at most 1 concurrent slot regardless of `limit`, and may take the
 *     single slot when `limit === 1` and the provider is idle (anti-starvation).
 * - Queue wait happens before upstream connection / `withStreamTimeout` starts, wakes up on
 *   `AbortSignal` or runtime config hot-reload, and slots release before retry backoff sleep.
 */
export class ProviderConcurrencyGate {
  private readonly buckets = new Map<string, ProviderBucket>()
  private readonly syncedProviderIds = new Set<string>()

  configureProvider(providerId: string, maxConcurrency?: number): void {
    const id = providerId.trim()
    if (!id) return
    const bucket = this.getOrCreateBucket(id)
    bucket.limit = normalizeProviderMaxConcurrency(maxConcurrency)
    this.pump(bucket)
  }

  syncFromConnections(
    connections: Iterable<{ readonly provider_id?: string; readonly max_concurrency?: number } | undefined>,
  ): void {
    const nextLimits = new Map<string, number>()
    for (const conn of connections) {
      const id = conn?.provider_id?.trim()
      if (!id) continue
      nextLimits.set(id, normalizeProviderMaxConcurrency(conn?.max_concurrency))
    }

    for (const prevId of this.syncedProviderIds) {
      if (!nextLimits.has(prevId)) {
        this.configureProvider(prevId, undefined)
      }
    }
    this.syncedProviderIds.clear()
    for (const [id, limit] of nextLimits) {
      this.syncedProviderIds.add(id)
      this.configureProvider(id, limit)
    }
  }

  getLimit(providerId: string): number {
    return this.buckets.get(providerId.trim())?.limit ?? DEFAULT_PROVIDER_MAX_CONCURRENCY
  }

  getSnapshot(providerId: string): {
    readonly limit: number
    readonly activeTotal: number
    readonly activeHigh: number
    readonly activeLow: number
    readonly queuedHigh: number
    readonly queuedLow: number
  } {
    const bucket = this.buckets.get(providerId.trim())
    if (!bucket) {
      return {
        limit: DEFAULT_PROVIDER_MAX_CONCURRENCY,
        activeTotal: 0,
        activeHigh: 0,
        activeLow: 0,
        queuedHigh: 0,
        queuedLow: 0,
      }
    }
    return {
      limit: bucket.limit,
      activeTotal: bucket.activeHigh + bucket.activeLow,
      activeHigh: bucket.activeHigh,
      activeLow: bucket.activeLow,
      queuedHigh: bucket.highWaiters.length,
      queuedLow: bucket.lowWaiters.length,
    }
  }

  acquire(providerId: string, options: ConcurrencyAcquireOptions): Promise<ConcurrencyLease> {
    if (options.signal?.aborted) {
      return Promise.reject(createAbortError())
    }
    const id = providerId.trim()
    const bucket = this.getOrCreateBucket(id)

    if (this.canGrantImmediately(bucket, options.priority)) {
      return Promise.resolve({
        status: 'acquired',
        release: this.occupySlot(bucket, options.priority),
      })
    }

    if (options.hasPendingConfigChange?.()) {
      return Promise.resolve({ status: 'config_changed' })
    }

    return new Promise<ConcurrencyLease>((resolve, reject) => {
      const queue = options.priority === 'high' ? bucket.highWaiters : bucket.lowWaiters
      let settled = false
      let unsubscribeConfig: (() => void) | undefined

      const removeFromQueue = () => {
        const idx = queue.indexOf(waiter)
        if (idx !== -1) queue.splice(idx, 1)
      }

      const cleanup = () => {
        options.signal?.removeEventListener('abort', onAbort)
        options.configChangedSignal?.removeEventListener('abort', onConfigChanged)
        unsubscribeConfig?.()
        unsubscribeConfig = undefined
      }

      const onAbort = () => {
        if (settled) return
        settled = true
        removeFromQueue()
        cleanup()
        reject(createAbortError())
      }

      const onConfigChanged = () => {
        if (settled) return
        settled = true
        removeFromQueue()
        cleanup()
        resolve({ status: 'config_changed' })
      }

      const waiter: QueuedWaiter = {
        priority: options.priority,
        resolve: (lease) => {
          if (settled) return
          settled = true
          cleanup()
          resolve(lease)
        },
        reject,
        cleanup,
      }

      queue.push(waiter)
      options.signal?.addEventListener('abort', onAbort, { once: true })
      if (options.configChangedSignal && !options.configChangedSignal.aborted) {
        options.configChangedSignal.addEventListener('abort', onConfigChanged, { once: true })
      }
      if (options.subscribeConfigChanged) {
        unsubscribeConfig = options.subscribeConfigChanged(onConfigChanged)
      }

      // Re-check after subscribing in case config updated synchronously before subscription attached.
      if (!settled && options.hasPendingConfigChange?.()) {
        onConfigChanged()
      }
    })
  }

  private getOrCreateBucket(providerId: string): ProviderBucket {
    let bucket = this.buckets.get(providerId)
    if (!bucket) {
      bucket = {
        limit: DEFAULT_PROVIDER_MAX_CONCURRENCY,
        activeHigh: 0,
        activeLow: 0,
        highWaiters: [],
        lowWaiters: [],
      }
      this.buckets.set(providerId, bucket)
    }
    return bucket
  }

  private canGrantImmediately(bucket: ProviderBucket, priority: LLMPriority): boolean {
    const activeTotal = bucket.activeHigh + bucket.activeLow
    if (activeTotal >= bucket.limit) return false
    if (priority === 'high') {
      return bucket.highWaiters.length === 0
    }
    return bucket.highWaiters.length === 0 && bucket.lowWaiters.length === 0 && bucket.activeLow < 1
  }

  private occupySlot(bucket: ProviderBucket, priority: LLMPriority): () => void {
    if (priority === 'high') bucket.activeHigh += 1
    else bucket.activeLow += 1

    let released = false
    return () => {
      if (released) return
      released = true
      if (priority === 'high') {
        bucket.activeHigh = Math.max(0, bucket.activeHigh - 1)
      } else {
        bucket.activeLow = Math.max(0, bucket.activeLow - 1)
      }
      this.pump(bucket)
    }
  }

  private pump(bucket: ProviderBucket): void {
    while (bucket.activeHigh + bucket.activeLow < bucket.limit) {
      if (bucket.highWaiters.length > 0) {
        const next = bucket.highWaiters.shift()!
        const release = this.occupySlot(bucket, 'high')
        next.resolve({ status: 'acquired', release })
        continue
      }
      if (bucket.lowWaiters.length > 0 && bucket.activeLow < 1) {
        const next = bucket.lowWaiters.shift()!
        const release = this.occupySlot(bucket, 'low')
        next.resolve({ status: 'acquired', release })
        continue
      }
      break
    }
  }
}

export const defaultProviderConcurrencyGate = new ProviderConcurrencyGate()
