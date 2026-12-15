import { Cron } from 'croner'
import type { Schedule } from './types.js'

type ScheduleId = string

type TimerHandle = { type: 'cron'; cron: Cron } | { type: 'native'; id: ReturnType<typeof setInterval> }

export interface ScheduleEngineOptions {
  includeScheduledFor?: boolean
  onTrigger: (schedule: Schedule, scheduledFor?: string) => Promise<{ accepted: true } | void>
}

export class ScheduleEngine {
  private readonly timers = new Map<ScheduleId, TimerHandle>()
  private readonly onTrigger: ScheduleEngineOptions['onTrigger']
  private readonly includeScheduledFor: boolean

  constructor(options: ScheduleEngineOptions) {
    this.onTrigger = options.onTrigger
    this.includeScheduledFor = options.includeScheduledFor === true
  }

  /** 批量加载 — Admin 启动时调用 */
  startAll(schedules: Schedule[]): void {
    for (const schedule of schedules) {
      if (schedule.enabled) {
        this.createTimer(schedule)
      }
    }
  }

  /** 停止所有 timer */
  stop(): void {
    for (const [, handle] of this.timers) {
      this.destroyTimer(handle)
    }
    this.timers.clear()
  }

  add(schedule: Schedule): void {
    if (schedule.enabled) {
      this.createTimer(schedule)
    }
  }

  remove(id: ScheduleId): void {
    const handle = this.timers.get(id)
    if (handle) {
      this.destroyTimer(handle)
      this.timers.delete(id)
    }
  }

  update(id: ScheduleId, schedule: Schedule): void {
    this.remove(id)
    this.add(schedule)
  }

  enable(id: ScheduleId, schedule: Schedule): void {
    this.remove(id)
    this.createTimer(schedule)
  }

  disable(id: ScheduleId): void {
    this.remove(id)
  }

  triggerNow(_id: ScheduleId, schedule: Schedule): void {
    this.fireTrigger(schedule)
  }

  private createTimer(schedule: Schedule): void {
    if (this.includeScheduledFor && schedule.task_template && !schedule.script && !schedule.is_builtin
      && schedule.task_template.type !== 'memory_curate') {
      this.remove(schedule.id)
      this.createOrdinaryDueTimer(schedule)
      return
    }
    const { trigger } = schedule

    switch (trigger.type) {
      case 'cron': {
        const cron = new Cron(trigger.expression, { timezone: trigger.timezone }, () => {
          this.fireTrigger(schedule)
        })
        this.timers.set(schedule.id, { type: 'cron', cron })
        break
      }
      case 'interval': {
        const id = setInterval(() => {
          this.fireTrigger(schedule)
        }, trigger.seconds * 1000)
        this.timers.set(schedule.id, { type: 'native', id })
        break
      }
      case 'once': {
        const executeTime = new Date(trigger.execute_at).getTime()
        if (Number.isNaN(executeTime)) {
          console.error(`[ScheduleEngine] Invalid execute_at for schedule ${schedule.id}: "${trigger.execute_at}", skipping`)
          break
        }
        const delay = Math.max(0, executeTime - Date.now())
        const id = setTimeout(() => {
          this.fireTrigger(schedule)
        }, delay)
        this.timers.set(schedule.id, { type: 'native', id })
        break
      }
    }
  }

  private createOrdinaryDueTimer(schedule: Schedule): void {
    const { trigger } = schedule
    const cron = trigger.type === 'cron' ? new Cron(trigger.expression, { timezone: trigger.timezone }) : undefined
    const interval = trigger.type === 'interval' ? Math.max(1, Math.trunc(trigger.seconds * 1000)) : undefined
    if (trigger.type === 'interval' && (!Number.isFinite(trigger.seconds) || trigger.seconds <= 0)) {
      console.error(`[ScheduleEngine] Invalid interval for schedule ${schedule.id}, skipping`)
      return
    }

    // Croner checks the wall clock at most every 30 seconds. Node timers have a signed 32-bit delay.
    const maxDelay = cron ? 30_000 : 2 ** 31 - 1
    const wait = (fn: () => void, delay: number): void => {
      this.timers.set(schedule.id, { type: 'native', id: setTimeout(fn, delay) })
    }
    const armNext = (now: Date): void => {
      if (cron) {
        const due = cron.nextRun(now)
        if (!due) return
        // In a repeated local hour Croner can resolve the next civil time to an instant already past.
        if (due <= now) wait(() => armNext(new Date()), maxDelay)
        else arm(due)
      } else if (interval !== undefined) {
        arm(new Date(now.getTime() + interval))
      }
    }
    const arm = (due: Date): void => {
      const at = due.getTime()
      if (!Number.isFinite(at)) {
        console.error(`[ScheduleEngine] Invalid due time for schedule ${schedule.id}, skipping`)
        return
      }
      wait(() => {
        const now = new Date()
        if (now < due) return arm(due)
        // The callback may synchronously disable or update the next timer. Never catch up missed slots.
        armNext(now)
        this.fireTrigger(schedule, due.toISOString())
      }, Math.min(maxDelay, Math.max(0, at - Date.now())))
    }
    if (trigger.type === 'once') arm(new Date(trigger.execute_at))
    else armNext(new Date())
  }

  private destroyTimer(handle: TimerHandle): void {
    if (handle.type === 'cron') {
      handle.cron.stop()
    } else {
      clearInterval(handle.id)
      clearTimeout(handle.id)
    }
  }

  private fireTrigger(schedule: Schedule, ...scheduledFor: [] | [string]): void {
    this.onTrigger(schedule, ...scheduledFor).catch((error) => {
      const msg = error instanceof Error ? error.message : String(error)
      console.error(`[ScheduleEngine] Failed to trigger schedule ${schedule.id} (${schedule.name}): ${msg}`)
    })
  }
}
