import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ScheduleEngine, type ScheduleEngineOptions } from './schedule-engine.js'
import type { Schedule } from './types.js'

function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sched-001',
    name: 'Test Schedule',
    enabled: true,
    trigger: { type: 'interval', seconds: 10 },
    task_template: {
      title: 'Test Task',
      priority: 'normal',
      tags: [],
    },
    execution_count: 0,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    ...overrides,
  }
}

describe('ScheduleEngine', () => {
  let engine: ScheduleEngine
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let onTrigger: any

  beforeEach(() => {
    vi.useFakeTimers()
    onTrigger = vi.fn().mockResolvedValue(undefined)
    engine = new ScheduleEngine({ onTrigger })
  })

  afterEach(() => {
    engine.stop()
    vi.useRealTimers()
  })

  // ---- interval ----

  it('fires interval trigger after each period', () => {
    const schedule = makeSchedule()
    engine.add(schedule)

    vi.advanceTimersByTime(10_000)
    expect(onTrigger).toHaveBeenCalledTimes(1)
    expect(onTrigger).toHaveBeenCalledWith(schedule)

    vi.advanceTimersByTime(10_000)
    expect(onTrigger).toHaveBeenCalledTimes(2)
  })

  // ---- once ----

  it('fires once trigger at the scheduled time', () => {
    const futureDate = new Date(Date.now() + 5_000).toISOString()
    const schedule = makeSchedule({
      id: 'sched-once',
      trigger: { type: 'once', execute_at: futureDate },
    })
    engine.add(schedule)

    vi.advanceTimersByTime(4_999)
    expect(onTrigger).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    expect(onTrigger).toHaveBeenCalledTimes(1)

    // should not fire again
    vi.advanceTimersByTime(10_000)
    expect(onTrigger).toHaveBeenCalledTimes(1)
  })

  it('fires immediately when once trigger execute_at is in the past', () => {
    const pastDate = new Date(Date.now() - 60_000).toISOString()
    const schedule = makeSchedule({
      id: 'sched-past',
      trigger: { type: 'once', execute_at: pastDate },
    })
    engine.add(schedule)

    // delay is Math.max(0, ...) so fires on next tick (0ms timeout)
    vi.advanceTimersByTime(0)
    expect(onTrigger).toHaveBeenCalledTimes(1)
  })

  // ---- disabled ----

  it('does not create timer for disabled schedule', () => {
    const schedule = makeSchedule({ enabled: false })
    engine.add(schedule)

    vi.advanceTimersByTime(30_000)
    expect(onTrigger).not.toHaveBeenCalled()
  })

  it('startAll skips disabled schedules', () => {
    const enabled = makeSchedule({ id: 'sched-a', enabled: true })
    const disabled = makeSchedule({ id: 'sched-b', enabled: false })
    engine.startAll([enabled, disabled])

    vi.advanceTimersByTime(10_000)
    expect(onTrigger).toHaveBeenCalledTimes(1)
    expect(onTrigger).toHaveBeenCalledWith(enabled)
  })

  // ---- remove ----

  it('stops firing after remove', () => {
    const schedule = makeSchedule()
    engine.add(schedule)

    vi.advanceTimersByTime(10_000)
    expect(onTrigger).toHaveBeenCalledTimes(1)

    engine.remove(schedule.id)

    vi.advanceTimersByTime(20_000)
    expect(onTrigger).toHaveBeenCalledTimes(1)
  })

  // ---- disable / enable ----

  it('disable stops timer, enable restarts it', () => {
    const schedule = makeSchedule()
    engine.add(schedule)

    vi.advanceTimersByTime(10_000)
    expect(onTrigger).toHaveBeenCalledTimes(1)

    engine.disable(schedule.id)
    vi.advanceTimersByTime(20_000)
    expect(onTrigger).toHaveBeenCalledTimes(1)

    engine.enable(schedule.id, schedule)
    vi.advanceTimersByTime(10_000)
    expect(onTrigger).toHaveBeenCalledTimes(2)
  })

  // ---- update ----

  it('update replaces the timer with new config', () => {
    const schedule = makeSchedule()
    engine.add(schedule)

    // original: 10s interval
    vi.advanceTimersByTime(10_000)
    expect(onTrigger).toHaveBeenCalledTimes(1)

    // update to 5s interval
    const updated = makeSchedule({ trigger: { type: 'interval', seconds: 5 } })
    engine.update(schedule.id, updated)

    vi.advanceTimersByTime(5_000)
    expect(onTrigger).toHaveBeenCalledTimes(2)
  })

  // ---- stop ----

  it('stop clears all timers', () => {
    engine.add(makeSchedule({ id: 'sched-x' }))
    engine.add(makeSchedule({ id: 'sched-y' }))

    engine.stop()

    vi.advanceTimersByTime(30_000)
    expect(onTrigger).not.toHaveBeenCalled()
  })

  // ---- triggerNow ----

  it('triggerNow fires immediately without affecting scheduled timer', () => {
    const schedule = makeSchedule()
    engine.add(schedule)

    engine.triggerNow(schedule.id, schedule)

    // triggerNow fires synchronously (the promise is fire-and-forget)
    expect(onTrigger).toHaveBeenCalledTimes(1)

    // scheduled timer still fires at its normal time
    vi.advanceTimersByTime(10_000)
    expect(onTrigger).toHaveBeenCalledTimes(2)
  })

  // ---- error handling ----

  it('does not crash when onTrigger rejects', () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTrigger.mockRejectedValueOnce(new Error('boom'))

    const schedule = makeSchedule()
    engine.add(schedule)

    vi.advanceTimersByTime(10_000)
    expect(onTrigger).toHaveBeenCalledTimes(1)

    // engine should still be alive for next tick
    onTrigger.mockResolvedValue(undefined)
    vi.advanceTimersByTime(10_000)
    expect(onTrigger).toHaveBeenCalledTimes(2)

    consoleErrorSpy.mockRestore()
  })
})

describe('automatic ordinary schedule due times', () => {
  const base = Date.parse('2026-01-01T00:00:00.000Z')
  const iso = (offset: number) => new Date(base + offset).toISOString()
  const onTrigger = vi.fn<Parameters<ScheduleEngineOptions['onTrigger']>, ReturnType<ScheduleEngineOptions['onTrigger']>>()
  let engine: ScheduleEngine

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(base)
    onTrigger.mockReset().mockResolvedValue(undefined)
    engine = new ScheduleEngine({ onTrigger, includeScheduledFor: true })
  })
  afterEach(() => {
    engine.stop()
    vi.useRealTimers()
  })

  it('preserves the original once instant on late delivery and timer reload', () => {
    const schedule = makeSchedule({ trigger: { type: 'once', execute_at: '2026-01-01T07:59:00+08:00' } })
    engine.startAll([schedule])
    vi.advanceTimersByTime(0)
    engine.stop()
    vi.setSystemTime(base + 60_000)
    engine.startAll([schedule])
    vi.advanceTimersByTime(0)
    expect(onTrigger.mock.calls).toEqual([[schedule, iso(-60_000)], [schedule, iso(-60_000)]])
  })

  it('reports only armed subsecond interval ticks while the first callback is still waiting', () => {
    onTrigger.mockReturnValue(new Promise(() => {}))
    const schedule = makeSchedule({ trigger: { type: 'interval', seconds: 0.125 } })
    engine.add(schedule)
    vi.setSystemTime(base + 5_000)
    vi.advanceTimersByTime(125)
    expect(onTrigger.mock.calls).toEqual([[schedule, iso(125)]])
    vi.advanceTimersByTime(125)
    expect(onTrigger.mock.calls).toEqual([[schedule, iso(125)], [schedule, iso(5_250)]])
  })

  it('keeps the cron slot selected before a late callback and skips missed wall-clock slots', () => {
    const schedule = makeSchedule({ trigger: { type: 'cron', expression: '*/10 * 8 * * *', timezone: 'Asia/Shanghai' } })
    vi.setSystemTime(base + 250)
    engine.add(schedule)
    vi.setSystemTime(base + 30_250)
    vi.advanceTimersByTime(9_750)
    expect(onTrigger.mock.calls).toEqual([[schedule, iso(10_000)]])
    vi.advanceTimersByTime(10_000)
    expect(onTrigger.mock.calls).toEqual([[schedule, iso(10_000)], [schedule, iso(50_000)]])
  })

  it('removes superseded timers and keeps manual, script and builtin calls on the original entry', () => {
    const old = makeSchedule({ trigger: { type: 'once', execute_at: iso(125) } })
    const updated = makeSchedule({ trigger: { type: 'interval', seconds: 0.25 } })
    const script = makeSchedule({ id: 'script', task_template: undefined, script: { source: 'true', source_sha256: '0'.repeat(64), timeout_seconds: 10, deliver_result: false }, trigger: { type: 'once', execute_at: iso(300) } })
    const builtin = makeSchedule({ id: 'builtin', is_builtin: true, trigger: { type: 'once', execute_at: iso(400) } })
    engine.add(old)
    engine.triggerNow(old.id, old)
    engine.update(old.id, updated)
    engine.add(script)
    engine.add(builtin)
    vi.advanceTimersByTime(250)
    engine.disable(updated.id)
    vi.advanceTimersByTime(750)
    expect(onTrigger.mock.calls).toEqual([[old], [updated, iso(250)], [script], [builtin]])
  })

  it('observes a clock jump on the same long cron wake-up as the original scheduler', () => {
    const legacy = vi.fn().mockResolvedValue(undefined)
    const original = new ScheduleEngine({ onTrigger: legacy })
    const schedule = makeSchedule({ trigger: { type: 'cron', expression: '0 5 * * * *', timezone: 'UTC' } })
    try {
      engine.add(schedule)
      original.add(schedule)
      vi.setSystemTime(base + 600_000)
      vi.advanceTimersByTime(30_000)
      expect(legacy.mock.calls).toEqual([[schedule]])
      expect(onTrigger.mock.calls).toEqual([[schedule, iso(300_000)]])
    } finally { original.stop() }
  })

  it('replaces an armed copy of the same occurrence and rejects a stored zero interval', () => {
    const schedule = makeSchedule({ trigger: { type: 'once', execute_at: iso(250) } })
    engine.startAll([schedule])
    engine.startAll([schedule])
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      engine.add(makeSchedule({ id: 'invalid', trigger: { type: 'interval', seconds: 0 } }))
      vi.advanceTimersByTime(250)
      expect(onTrigger.mock.calls).toEqual([[schedule, iso(250)]])
      expect(errors).toHaveBeenCalledOnce()
    } finally { errors.mockRestore() }
  })

  it('preserves original cron occurrences across the daylight-saving repeat', () => {
    const legacyTimes: string[] = []
    const original = new ScheduleEngine({ onTrigger: async () => { legacyTimes.push(new Date().toISOString()) } })
    const schedule = makeSchedule({ trigger: { type: 'cron', expression: '0 30 1 * * *', timezone: 'America/New_York' } })
    try {
      vi.setSystemTime(new Date('2026-11-01T05:29:58.000Z'))
      engine.add(schedule)
      original.add(schedule)
      vi.advanceTimersByTime(2_000)
      vi.setSystemTime(new Date('2026-11-01T07:30:00.000Z'))
      vi.advanceTimersByTime(30_000)
      expect(legacyTimes[0]).toBe('2026-11-01T05:30:00.000Z')
      expect(onTrigger.mock.calls.map(([, due]) => due)).toEqual(legacyTimes)
    } finally { original.stop() }
  })

  it('does not report a calendar occurrence that already passed before registration', () => {
    vi.setSystemTime(new Date('2026-11-01T06:15:00.000Z'))
    const schedule = makeSchedule({ trigger: { type: 'cron', expression: '0 30 1 * * *', timezone: 'America/New_York' } })
    engine.add(schedule)
    vi.advanceTimersByTime(2)
    expect(onTrigger).not.toHaveBeenCalled()
    vi.setSystemTime(new Date('2026-11-02T06:29:30.000Z'))
    vi.advanceTimersByTime(30_000)
    expect(onTrigger.mock.calls).toEqual([[schedule, '2026-11-02T06:30:00.000Z']])
  })

  it('normalizes a positive submillisecond interval and allows synchronous cancellation of the next tick', () => {
    onTrigger.mockImplementation(async schedule => { engine.disable(schedule.id) })
    const schedule = makeSchedule({ trigger: { type: 'interval', seconds: 0.0001 } })
    engine.add(schedule)
    vi.advanceTimersByTime(10)
    expect(onTrigger.mock.calls).toEqual([[schedule, iso(1)]])
  })

  it('keeps far-future native timers pending without reporting an early occurrence', () => {
    const beyondNativeDelay = 2 ** 31 + 1000
    const once = makeSchedule({ id: 'long-once', trigger: { type: 'once', execute_at: iso(beyondNativeDelay) } })
    const interval = makeSchedule({ id: 'long-interval', trigger: { type: 'interval', seconds: beyondNativeDelay / 1000 } })
    engine.add(once)
    engine.add(interval)
    vi.advanceTimersByTime(2)
    expect(onTrigger).not.toHaveBeenCalled()
    vi.advanceTimersByTime(beyondNativeDelay - 3)
    expect(onTrigger).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onTrigger.mock.calls).toEqual([[once, iso(beyondNativeDelay)], [interval, iso(beyondNativeDelay)]])
  })
})
