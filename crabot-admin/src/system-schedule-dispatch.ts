import type { SystemExecutionTurn, SystemExecutionTurnHandle } from './system-execution-turn.js'
import type { SystemScheduleIntake } from './system-schedule-intake.js'
import type { Schedule } from './types.js'

type Item = NonNullable<ReturnType<SystemScheduleIntake['begin']>>
export type SystemScheduleDispatchStage = 'store' | 'prepare' | 'turn' | 'send' | 'confirm' | 'event' | 'finish'

function usablePort(port: number | undefined): port is number {
  return port !== undefined && Number.isSafeInteger(port) && port > 0
}

interface Hooks {
  current(id: string): Schedule | undefined
  prepare(plan: Schedule): Promise<number | undefined>
  send(port: number, original: Item): Promise<void>
  confirmed(original: Item): void | Promise<void>
  report(stage: SystemScheduleDispatchStage): void
}

interface Active {
  id: string
  attempted: boolean
  cancelled: boolean
  handle?: SystemExecutionTurnHandle
  expiry?: NodeJS.Timeout
  release?: Promise<void>
}

export class SystemScheduleDispatch {
  private running?: Promise<void>
  private requested = false
  private stopped = false
  private candidates?: Set<string>
  private active?: Active

  constructor(private readonly store: SystemScheduleIntake, private readonly turns: SystemExecutionTurn, private readonly hooks: Hooks) {}

  wake(): Promise<void> {
    if (this.stopped) return Promise.resolve()
    this.requested = true
    return this.running ??= Promise.resolve().then(() => this.pump())
  }

  async cancel(scheduleId: string): Promise<void> {
    if (this.stopped) throw new Error('定时处理已停止，无法核实此次取消。')
    const active = this.active
    const waiting = active?.id === scheduleId && !active.attempted
    if (waiting) active.cancelled = true
    try {
      this.store.cancelWaiting(scheduleId)
      this.candidates?.delete(scheduleId)
    } catch (error) {
      this.hooks.report('store')
      throw error
    } finally {
      if (waiting) await this.finish(active)
    }
  }

  stop(): Promise<void> {
    this.stopped = true
    this.requested = false
    return this.active ? this.finish(this.active) : Promise.resolve()
  }

  private async pump(): Promise<void> {
    try {
      while (this.requested && !this.stopped) {
        this.requested = false
        const items = this.store.waiting(Date.now())
        this.candidates = new Set(items.map(item => item.schedule.id))
        const blocked = new Set<string>()
        for (const item of items) {
          if (this.stopped) return
          if (!this.candidates.has(item.schedule.id)) continue
          const target = item.schedule.target_session!
          const session = JSON.stringify([target.channel_id, target.session_id])
          if (blocked.has(session)) continue
          const result = await this.dispatch(item)
          if (result === 'busy') break
          if (result === 'blocked' && this.candidates.has(item.schedule.id)) blocked.add(session)
        }
      }
    } catch {
      this.hooks.report('store')
    } finally {
      this.candidates = undefined
      this.running = undefined
    }
  }

  private async dispatch(item: Item): Promise<'busy' | 'blocked' | 'confirmed'> {
    const plan = item.schedule
    const active: Active = { id: plan.id, attempted: false, cancelled: false }
    this.active = active
    let stage: SystemScheduleDispatchStage = 'prepare'
    try {
      const expires = this.store.expiresAt(item)
      const eligible = () => !this.stopped && !active.cancelled && Date.now() < expires
        && this.store.isEligible(item, this.hooks.current(plan.id))
      if (!eligible() || !usablePort(await this.hooks.prepare(plan)) || !eligible()) {
        if (!this.stopped && !active.cancelled) this.hooks.report('prepare')
        return 'blocked'
      }
      stage = 'turn'
      const handle = this.turns.tryStart()
      if (!handle) return 'busy'
      active.handle = handle
      this.expireAt(active, expires)
      if (!await handle.ready || !handle.isCurrent() || !eligible()) {
        if (!this.stopped && !active.cancelled) this.hooks.report('turn')
        return 'blocked'
      }
      stage = 'prepare'
      const port = await this.hooks.prepare(plan)
      if (!usablePort(port) || !eligible() || !handle.isCurrent()) {
        if (!this.stopped && !active.cancelled) this.hooks.report('prepare')
        return 'blocked'
      }
      stage = 'store'
      const original = this.store.begin(item.trigger_id, this.hooks.current(plan.id), Date.now(), item)
      if (!original) {
        this.hooks.report('store')
        return 'blocked'
      }
      active.attempted = true
      clearTimeout(active.expiry)
      // A synchronous durable commit can outlast the grant. Its attempted receipt must then remain for review.
      if (!handle.isCurrent() || Date.now() >= expires) {
        this.hooks.report('turn')
        return 'blocked'
      }
      stage = 'send'
      await this.hooks.send(port, original)
      if (this.stopped) return 'blocked'
      stage = 'confirm'
      this.store.confirm(original.trigger_id)
      stage = 'event'
      await this.hooks.confirmed(original)
      return 'confirmed'
    } catch {
      if (!this.stopped && !active.cancelled) this.hooks.report(stage)
      return 'blocked'
    } finally {
      await this.finish(active).catch(() => {})
      this.active = undefined
    }
  }

  private expireAt(active: Active, expires: number): void {
    const left = expires - Date.now()
    if (left <= 0) {
      void this.finish(active).catch(() => {})
      return
    }
    active.expiry = setTimeout(() => this.expireAt(active, expires), Math.min(left, 2 ** 31 - 1)).unref()
  }

  private finish(active: Active): Promise<void> {
    clearTimeout(active.expiry)
    if (!active.handle) return Promise.resolve()
    return active.release ??= active.handle.finish().catch(error => {
      this.hooks.report('finish')
      throw error
    })
  }
}
