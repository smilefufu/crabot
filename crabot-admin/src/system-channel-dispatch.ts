import {
  isSystemChannelHandoffResult, type SystemChannelHandoffParams, type SystemChannelHandoffResult
} from 'crabot-shared/dist/system-channel-intake.js'
import type { SystemExecutionTurn, SystemExecutionTurnHandle } from './system-execution-turn.js'
import type { SystemChannelIntake, SystemChannelWork } from './system-channel-intake.js'

type Stage = 'store' | 'active' | 'read' | 'append' | 'submit' | 'turn' | 'finish'
type Write = { action: 'submit' } | { action: 'append'; turn_id: string }
interface Slot {
  id: string
  handle: SystemExecutionTurnHandle
  ready: boolean
  expiry?: NodeJS.Timeout
  releasing?: Promise<void>
}

/** Wakes on a change to the original inbox, registered endpoints or local capacity. No idle polling. */
export class SystemChannelDispatch {
  private running?: Promise<void>
  private requested = false
  private stopped = false
  private slot?: Slot

  constructor(private readonly store: SystemChannelIntake, private readonly turns: Pick<SystemExecutionTurn, 'tryStart'>,
    private readonly handoff: (params: SystemChannelHandoffParams) => Promise<unknown>, private readonly report: (stage: Stage) => void) { }

  wake(): void {
    if (this.stopped) return
    this.requested = true
    this.running ??= Promise.resolve().then(async () => {
      try {
        while (this.requested && !this.stopped) {
          this.requested = false
          await this.scan()
        }
      } catch { if (!this.stopped) this.report('store') }
      finally { this.running = undefined }
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.requested = false
    if (this.slot) await this.release(this.slot)
    await this.running
  }

  private async scan(): Promise<void> {
    const pending = this.store.pendingWork()
    const slot = this.slot
    if (slot && !pending.some(w => w.id === slot.id && w.phase === 'waiting' && Date.now() < w.expires)) {
      await this.release(slot)
    }
    const blocked = new Set<string>()
    for (const work of pending) {
      if (this.stopped) return
      const ref = work.ref
      // The same platform chat may belong to multiple authenticated accounts. An unresolved original
      // holds only its own session. In-memory enqueue already establishes order for later mentions.
      const session = JSON.stringify([ref.channel_id, ref.account.platform_account_id, ref.account.platform_service_id,
        ref.account.platform_tenant_id, ref.account.platform_bot_id, ref.platform_tenant_id, ref.platform_session_id, ref.session_id])
      if (work.phase !== 'waiting') {
        const receipt = await this.exchange({ action: 'read', ref })
        if (this.stopped || !receipt) return
        this.store.observe(ref, receipt)
        if (work.phase === 'attempted' && receipt.state === 'unconfirmed') blocked.add(session)
      } else if (!blocked.has(session) && Date.now() < work.expires) {
        if (!await this.deliver(work)) blocked.add(session)
      }
    }
  }

  private async exchange(params: SystemChannelHandoffParams): Promise<SystemChannelHandoffResult | undefined> {
    try {
      const result = await this.handoff(params)
      if (!isSystemChannelHandoffResult(result, params)) throw Error('invalid original handoff response')
      return result
    } catch {
      if (!this.stopped) this.report(params.action)
    }
  }

  /** Returns true only when a later original in the same session may proceed. */
  private async deliver(work: SystemChannelWork): Promise<boolean> {
    const current = () => !this.stopped && Date.now() < work.expires
    const slot = this.slot?.id === work.id ? this.slot : undefined
    const active = await this.exchange({ action: 'active', ref: work.ref })
    if (!current() || !active || active.state === 'unconfirmed') {
      if (slot) await this.release(slot)
      return false
    }
    if (active.state === 'active') {
      const result = await this.send(work.id, { action: 'append', turn_id: active.turn_id }, current)
      if (result !== 'not_accepting') {
        if (slot) await this.release(slot)
        return result === 'enqueued' || result === 'recorded' || result === 'terminal'
      }
      // Only the response to that exact append proved it was never accepted.
    }
    if (!current()) return false
    if (!slot) {
      if (!this.slot) this.request(work)
      return false
    }
    if (!slot.ready) return false
    try {
      const allowed = () => current() && this.slot === slot && slot.handle.isCurrent()
      if (!allowed()) return false
      const result = await this.send(work.id, { action: 'submit' }, allowed)
      return result === 'enqueued' || result === 'recorded' || result === 'terminal'
    } finally { await this.release(slot) }
  }

  private async send(id: string, destination: Write, allowed: () => boolean): Promise<SystemChannelHandoffResult['state'] | undefined> {
    const attempt = await this.store.beginHandoff(id, destination, allowed)
    if (!attempt) return this.store.closedBeforeHandoff(id) ? 'terminal' : undefined
    if (!allowed()) return
    const receipt = await this.exchange(attempt.params)
    if (this.stopped || !receipt) return
    this.store.finishHandoff(attempt, receipt)
    return receipt.state
  }

  private request(work: SystemChannelWork): void {
    const handle = this.turns.tryStart()
    if (!handle) return
    const slot: Slot = { id: work.id, handle, ready: false }
    this.slot = slot
    const expire = () => {
      const left = work.expires - Date.now()
      if (left > 0) slot.expiry = setTimeout(expire, Math.min(left, 2 ** 31 - 1)).unref()
      else void this.release(slot).then(() => this.wake())
    }
    expire()
    void handle.ready.then(async ready => {
      if (this.stopped || this.slot !== slot || slot.releasing) return
      if (ready && handle.isCurrent()) {
        slot.ready = true
        this.wake()
      } else await this.release(slot)
    }).catch(async () => {
      if (!this.stopped) this.report('turn')
      await this.release(slot)
    })
  }

  private release(slot: Slot): Promise<void> {
    clearTimeout(slot.expiry)
    // The caller also shares this controller with scheduled tasks and Admin chat.
    return slot.releasing ??= slot.handle.finish().catch(() => { if (!this.stopped) this.report('finish') })
      .finally(() => { if (this.slot === slot) this.slot = undefined })
  }
}
