import { randomInt, randomUUID } from 'node:crypto'
import {
  isSystemExecutionTurnParams,
  isSystemExecutionTurnResult,
  type SystemExecutionTurnParams,
  type SystemExecutionTurnResult,
} from 'crabot-shared/dist/system-execution-turn.js'

type RequestTurn = (params: SystemExecutionTurnParams) => Promise<unknown>

export interface SystemExecutionTurnHandle {
  readonly ready: Promise<boolean>
  isCurrent(): boolean
  finish(): Promise<void>
}

const staggerMs = 250
// The server paces a full queue. A long local backoff can outlive its waiting entry after one busy reply.
const maxBackoffMs = 500

/** The caller keeps the original work in its own store and uses bounded sensitive RPCs. */
export class SystemExecutionTurn {
  private active?: SystemExecutionTurnHandle
  private stopped = false
  private contended = false

  constructor(private readonly request: RequestTurn, private readonly wakeWaiting?: () => void) {}

  tryStart(): SystemExecutionTurnHandle | undefined {
    if (this.stopped) return undefined
    if (this.active) {
      this.contended = true
      return undefined
    }
    this.active = new PendingTurn(this.request, confirmed => {
      this.active = undefined
      const wake = confirmed && this.contended && !this.stopped
      this.contended = false
      if (wake) this.wakeWaiting?.()
    })
    return this.active
  }

  stop(): Promise<void> {
    this.stopped = true
    return this.active?.finish() ?? Promise.resolve()
  }
}

class PendingTurn implements SystemExecutionTurnHandle {
  private readonly id = randomUUID()
  private resolveReady!: (ready: boolean) => void
  private rejectReady!: (error: unknown) => void
  readonly ready = new Promise<boolean>((resolve, reject) => {
    this.resolveReady = resolve
    this.rejectReady = reject
  })
  private timer?: NodeJS.Timeout
  private pending?: Promise<SystemExecutionTurnResult>
  private closing?: Promise<void>
  private deadline = 0
  private backoffMs = staggerMs

  constructor(private readonly request: RequestTurn, private readonly release: (confirmed: boolean) => void) {
    this.schedulePoll(randomInt(staggerMs))
  }

  isCurrent(): boolean {
    return performance.now() < this.deadline
  }

  finish(): Promise<void> {
    if (!this.closing) {
      clearTimeout(this.timer)
      this.deadline = 0
      this.resolveReady(false)
      this.closing = this.releaseOriginal()
    }
    return this.closing
  }

  private async releaseOriginal(): Promise<void> {
    let confirmed = false
    try {
      if (this.pending) {
        // The original short request can still register the turn after local cancellation.
        await this.pending.catch(() => undefined)
        await this.exchange('finish')
      }
      confirmed = true
    } finally {
      this.release(confirmed)
    }
  }

  private schedulePoll(delayMs: number): void {
    this.timer = setTimeout(() => { void this.poll() }, delayMs).unref()
  }

  private async poll(): Promise<void> {
    if (this.closing) return
    const started = performance.now()
    this.pending = this.exchange('request')
    try {
      const result = await this.pending
      if (this.closing) return
      if (result.state === 'waiting') {
        this.schedulePoll(Math.max(result.retry_after_ms, this.backoffMs) + randomInt(staggerMs))
        this.backoffMs = Math.min(this.backoffMs * 2, maxBackoffMs)
        return
      }
      if (result.state === 'ready') {
        this.deadline = started + result.valid_for_ms
        const remaining = this.deadline - performance.now()
        if (remaining > 0) {
          this.timer = setTimeout(() => { void this.finish().catch(() => undefined) }, Math.ceil(remaining)).unref()
          this.resolveReady(true)
          return
        }
      }
    } catch (error) {
      if (this.closing) return
      this.rejectReady(error)
    }
    // Keep the same finish result available to the caller after an error or expiry.
    void this.finish().catch(() => undefined)
  }

  private async exchange(action: SystemExecutionTurnParams['action']): Promise<SystemExecutionTurnResult> {
    const params: SystemExecutionTurnParams = { action, turn_id: this.id }
    if (!isSystemExecutionTurnParams(params)) throw new Error('执行机会请求无效。')
    const result = await this.request(params)
    if (!isSystemExecutionTurnResult(result, params)) throw new Error('无法核实本次执行机会的回执。')
    return result
  }
}
