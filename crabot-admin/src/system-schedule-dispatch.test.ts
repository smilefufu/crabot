import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import Database from 'better-sqlite3'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SystemExecutionTurnParams } from 'crabot-shared/dist/system-execution-turn.js'
import { SystemExecutionTurn } from './system-execution-turn.js'
import { SystemScheduleIntake } from './system-schedule-intake.js'
import { SystemScheduleDispatch } from './system-schedule-dispatch.js'
import type { Schedule } from './types.js'

type Item = NonNullable<ReturnType<SystemScheduleIntake['begin']>>

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

describe.skipIf(!process.getuid)('ordinary schedules wait in their original Admin before dispatch', () => {
  let dir: string
  let store: SystemScheduleIntake
  const plans = new Map<string, Schedule>()
  const limits = { records: 64, bytes: 128 * 1024, lifetimeMs: 60_000 }
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
    dir = mkdtempSync(join(realpathSync(tmpdir()), 'crabot-schedule-dispatch-'))
    store = new SystemScheduleIntake(dir, limits)
    plans.clear()
  })
  afterEach(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
    vi.useRealTimers()
  })

  function add(id: string, target = id) {
    const due = new Date().toISOString()
    const plan: Schedule = { id, name: id, enabled: true, execution_count: 0, created_at: due, updated_at: due,
      trigger: { type: 'once', execute_at: due }, task_template: { title: 'original ' + id, priority: 'normal', tags: [] },
      creator_friend_id: 'original', target_session: { channel_id: 'admin-web', session_id: target, type: 'private' } }
    const saved = store.admit(plan, due, Date.now())
    plans.set(id, saved.applied)
    return saved
  }
  function fixture() {
    const request = vi.fn(async (p: SystemExecutionTurnParams): Promise<unknown> => p.action === 'request'
      ? { state: 'ready', turn_id: p.turn_id, valid_for_ms: 5000 } : { state: 'finished', turn_id: p.turn_id })
    const wakeWaiting = vi.fn(() => {})
    const turns = new SystemExecutionTurn(request, wakeWaiting)
    const prepare = vi.fn(async (_plan: Schedule): Promise<number | undefined> => 19002)
    const send = vi.fn(async (_port: number, _item: Item): Promise<void> => {})
    const confirmed = vi.fn(), report = vi.fn()
    const pump = new SystemScheduleDispatch(store, turns, { current: id => plans.get(id), prepare, send, confirmed, report })
    wakeWaiting.mockImplementation(() => { void pump.wake() })
    return { pump, turns, request, prepare, send, confirmed, report, wakeWaiting }
  }

  it('scans only on demand, coalesces wakes, commits once immediately before the exact original RPC', async () => {
    const f = fixture()
    await f.pump.wake()
    await vi.advanceTimersByTimeAsync(61_000)
    expect(f.request).not.toHaveBeenCalled()
    const original = add('a')
    const begin = store.begin.bind(store)
    let afterCommit = false
    vi.spyOn(store, 'begin').mockImplementation((...args) => {
      const item = begin(...args)
      queueMicrotask(() => { afterCommit = true })
      return item
    })
    f.send.mockImplementation(async (p, item) => {
      expect(afterCommit).toBe(false)
      expect(p).toBe(19002)
      expect(item.trigger_id).toBe(original.trigger_id)
      expect(item.instruction).toEqual(original.instruction)
      expect(item.phase).toBe('attempted')
    })
    const run = f.pump.wake()
    for (let i = 0; i < 200; i++) expect(f.pump.wake()).toBe(run)
    await vi.advanceTimersByTimeAsync(500)
    await run
    expect(f.request.mock.calls.map(([p]) => p.action)).toEqual(['request', 'finish'])
    expect(f.send).toHaveBeenCalledTimes(1)
    expect(f.confirmed).toHaveBeenCalledTimes(1)
    expect(f.report).not.toHaveBeenCalled()
    await f.pump.wake()
    expect(f.send).toHaveBeenCalledTimes(1)
  })

  it('releases the turn on a clock rollback and restores only the unattempted occurrence', async () => {
    const prior = add('prior'), pending = add('pending')
    store.begin(prior.trigger_id, prior.applied, Date.now())
    const first = fixture()
    first.prepare.mockResolvedValueOnce(19002).mockImplementationOnce(async () => {
      vi.setSystemTime(pending.admitted_at - 76)
      return 19002
    })
    const run = first.pump.wake()
    await vi.advanceTimersByTimeAsync(500)
    await run
    expect(first.report.mock.calls).toEqual([['store']])
    expect(first.send).not.toHaveBeenCalled()
    expect(first.request.mock.calls.map(([p]) => p.action)).toEqual(['request', 'finish'])
    await first.pump.stop()
    store.close()

    vi.setSystemTime(pending.admitted_at + 1000)
    store = new SystemScheduleIntake(dir, limits)
    expect(store.restore(plans, Date.now()).attempted).toEqual([prior.trigger_id])
    expect(store.waiting(Date.now())).toEqual([pending])
    const restarted = fixture()
    const recovery = restarted.pump.wake()
    await vi.advanceTimersByTimeAsync(500)
    await recovery
    await restarted.pump.wake()
    expect(restarted.send.mock.calls.map(([, item]) => item.trigger_id)).toEqual([pending.trigger_id])
    expect(restarted.confirmed).toHaveBeenCalledTimes(1)
    expect(store.restore(plans, Date.now()).attempted).toEqual([prior.trigger_id])
  })

  it('holds the next occurrence in the same conversation while another conversation can move', async () => {
    const f = fixture()
    add('a1', 'a'); add('a2', 'a'); add('b', 'b')
    f.prepare.mockImplementation(async plan => plan.id === 'a1' ? undefined : 19002)
    const first = f.pump.wake()
    await vi.advanceTimersByTimeAsync(1000); await first
    expect(f.send.mock.calls.map(([, i]) => i.schedule.id)).toEqual(['b'])
    expect(f.prepare.mock.calls.every(([p]) => p.id !== 'a2')).toBe(true)
    expect(f.report).toHaveBeenCalledWith('prepare')
    expect(store.waiting(Date.now()).map(i => i.schedule.id)).toEqual(['a1', 'a2'])
    f.prepare.mockResolvedValue(19002)
    const later = f.pump.wake()
    await vi.advanceTimersByTimeAsync(1000); await later
    expect(f.send.mock.calls.map(([, i]) => i.schedule.id)).toEqual(['b', 'a1', 'a2'])
    expect(new Set(f.request.mock.calls.filter(([p]) => p.action === 'request').map(([p]) => p.turn_id)).size).toBe(3)
  })

  it('rejects a changed instruction between selection and the first attempt', async () => {
    const f = fixture(), a = add('a')
    f.request.mockImplementationOnce(async p => {
      const db = new Database(join(dir, 'system-intake', 'ordinary.sqlite'), { fileMustExist: true })
      try {
        db.prepare("UPDATE intake SET body=json_set(body,'$.instruction.title','changed') WHERE trigger_id=?").run(a.trigger_id)
      } finally { db.close() }
      return { state: 'ready', turn_id: p.turn_id, valid_for_ms: 5000 }
    })
    const done = f.pump.wake()
    await vi.advanceTimersByTimeAsync(1000)
    await done
    expect(f.send).not.toHaveBeenCalled()
    expect(f.report).toHaveBeenCalledWith('store')
    expect(f.confirmed).not.toHaveBeenCalled()
    const restarted = fixture()
    const reload = restarted.pump.wake()
    await vi.advanceTimersByTimeAsync(1000)
    await reload
    expect(restarted.send).not.toHaveBeenCalled()
    expect(store.restore(plans, Date.now()).attempted).toEqual([])
    expect(store.waiting(Date.now())[0].trigger_id).toEqual(a.trigger_id)
  })

  it('persists cancellation while waiting for a turn and permits an independent original', async () => {
    const f = fixture()
    const first = add('a'), second = add('b')
    let blocked = true
    f.request.mockImplementation(async p => p.action === 'finish' ? { state: 'finished', turn_id: p.turn_id }
      : blocked ? { state: 'waiting', turn_id: p.turn_id, retry_after_ms: 30_000 }
      : { state: 'ready', turn_id: p.turn_id, valid_for_ms: 5000 })
    const run = f.pump.wake()
    await vi.advanceTimersByTimeAsync(300)
    expect(f.send).not.toHaveBeenCalled()
    blocked = false
    await f.pump.cancel('a')
    expect(store.waiting(Date.now()).map(i => i.trigger_id)).toEqual([second.trigger_id])
    await vi.advanceTimersByTimeAsync(600); await run
    expect(f.send.mock.calls.map(([, i]) => i.trigger_id)).toEqual([second.trigger_id])
    expect(store.begin(first.trigger_id, plans.get('a'), Date.now())).toBeUndefined()
  })

  it('rechecks the live plan after slow authorization and never hands a changed target to the Agent', async () => {
    const f = fixture(), gate = deferred<number>()
    add('a')
    f.prepare.mockResolvedValueOnce(19002).mockImplementationOnce(() => gate.promise)
    const run = f.pump.wake()
    await vi.advanceTimersByTimeAsync(400)
    expect(f.prepare).toHaveBeenCalledTimes(2)
    const p = plans.get('a')!
    plans.set('a', { ...p, target_session: { ...p.target_session!, session_id: 'other' } })
    gate.resolve(19002); await run
    expect(f.send).not.toHaveBeenCalled()
    expect(store.waiting(Date.now())).toHaveLength(1)
  })

  it('keeps the original unattempted when the opportunity expires during reauthorization', async () => {
    const f = fixture(), gate = deferred<number>(), a = add('a')
    f.prepare.mockResolvedValueOnce(19002).mockImplementationOnce(() => gate.promise)
    const run = f.pump.wake()
    await vi.advanceTimersByTimeAsync(5500)
    expect(f.prepare).toHaveBeenCalledTimes(2)
    gate.resolve(19002)
    await run
    expect(f.send).not.toHaveBeenCalled()
    expect(store.waiting(Date.now()).map(i => i.trigger_id)).toEqual([a.trigger_id])
    const repeat = f.pump.wake()
    await vi.advanceTimersByTimeAsync(300)
    await repeat
    const ids = f.request.mock.calls.filter(([p]) => p.action === 'request').map(([p]) => p.turn_id)
    expect(new Set(ids).size).toBe(2)
    expect(f.send.mock.calls.map(([, item]) => item.trigger_id)).toEqual([a.trigger_id])
  })

  it.each(['turn', 'occurrence'])('never sends or replays if the %s expires while committing the attempt', async expiry => {
    const f = fixture(), original = add('a')
    const begin = store.begin.bind(store)
    vi.spyOn(store, 'begin').mockImplementationOnce((...args) => {
      const item = begin(...args)
      // The synchronous write can cross a deadline before any timeout callback runs.
      if (expiry === 'turn') vi.spyOn(performance, 'now').mockReturnValueOnce(performance.now() + 5000)
      else vi.setSystemTime(store.expiresAt(original))
      return item
    })
    const run = f.pump.wake()
    await vi.advanceTimersByTimeAsync(500)
    await run
    expect(f.send).not.toHaveBeenCalled()
    expect(f.confirmed).not.toHaveBeenCalled()
    expect(f.report.mock.calls).toEqual([['turn']])
    expect(f.request).toHaveBeenCalledTimes(2)
    const [{ turn_id }] = f.request.mock.calls[0]
    expect(f.request.mock.calls[1]).toEqual([{ action: 'finish', turn_id }])
    await f.pump.stop()
    store.close()

    store = new SystemScheduleIntake(dir, limits)
    expect(store.restore(plans, Date.now()).attempted).toEqual([original.trigger_id])
    const restarted = fixture()
    const recovery = restarted.pump.wake()
    await vi.advanceTimersByTimeAsync(500)
    await recovery
    expect(restarted.request).not.toHaveBeenCalled()
    expect(restarted.send).not.toHaveBeenCalled()
  })

  it('does not acquire a turn for an invalid route or attempt a route lost at handoff', async () => {
    const f = fixture(), a = add('a')
    f.prepare.mockResolvedValueOnce(-1)
    const initial = f.pump.wake()
    await vi.advanceTimersByTimeAsync(300)
    await initial
    expect(f.request).not.toHaveBeenCalled()
    f.prepare.mockResolvedValueOnce(19002).mockResolvedValueOnce(0)
    const retry = f.pump.wake()
    await vi.advanceTimersByTimeAsync(300)
    await retry
    expect(f.send).not.toHaveBeenCalled()
    expect(store.waiting(Date.now()).map(i => i.trigger_id)).toEqual([a.trigger_id])
  })

  it('resumes the stored original once when the other intake confirms its turn was released', async () => {
    const f = fixture(), original = add('queued')
    const other = f.turns.tryStart()!
    await vi.advanceTimersByTimeAsync(300)
    expect(await other.ready).toBe(true)
    for (let i = 0; i < 3; i++) await f.pump.wake()
    expect(f.send).not.toHaveBeenCalled()
    expect(store.waiting(Date.now())).toEqual([original])

    const released = deferred<void>()
    f.request.mockImplementationOnce(async p => {
      await released.promise
      return { state: 'finished', turn_id: p.turn_id }
    })
    const finish = other.finish()
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.wakeWaiting).not.toHaveBeenCalled()
    released.resolve()
    await finish
    await vi.advanceTimersByTimeAsync(500)

    expect(f.wakeWaiting).toHaveBeenCalledTimes(1)
    expect(f.send.mock.calls.map(([, item]) => item.trigger_id)).toEqual([original.trigger_id])
    expect(f.confirmed).toHaveBeenCalledTimes(1)
    expect(store.waiting(Date.now())).toEqual([])
    const calls = f.request.mock.calls.map(([p]) => p)
    expect(calls.map(p => p.action)).toEqual(['request', 'finish', 'request', 'finish'])
    expect(calls[2].turn_id).not.toBe(calls[0].turn_id)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(f.request).toHaveBeenCalledTimes(4)
  })

  it.each(['stop', 'unconfirmed finish'])('does not wake a blocked intake after %s', async failure => {
    const f = fixture(), original = add('queued')
    const other = f.turns.tryStart()!
    await vi.advanceTimersByTimeAsync(300)
    expect(await other.ready).toBe(true)
    await f.pump.wake()
    if (failure === 'stop') {
      await f.turns.stop()
    } else {
      f.request.mockResolvedValueOnce({ state: 'finished', turn_id: 'wrong' })
      await expect(other.finish()).rejects.toThrow()
    }
    await vi.advanceTimersByTimeAsync(10_000)
    expect(f.wakeWaiting).not.toHaveBeenCalled()
    expect(f.send).not.toHaveBeenCalled()
    expect(store.waiting(Date.now())).toEqual([original])
    expect(f.request).toHaveBeenCalledTimes(2)
  })

  it('leaves a turn owned by another intake alone, including on stop', async () => {
    const f = fixture()
    add('a')
    const other = f.turns.tryStart()!
    await vi.advanceTimersByTimeAsync(300)
    expect(await other.ready).toBe(true)
    await f.pump.wake()
    await f.pump.stop()
    expect(other.isCurrent()).toBe(true)
    expect(f.request).toHaveBeenCalledTimes(1)
    expect(f.send).not.toHaveBeenCalled()
    expect(store.waiting(Date.now())).toHaveLength(1)
    await other.finish()
  })

  it('expires a held original while Core is still answering waiting and leaves no idle poll', async () => {
    const f = fixture(), saved = add('a')
    f.request.mockImplementation(async p => p.action === 'finish' ? { state: 'finished', turn_id: p.turn_id }
      : { state: 'waiting', turn_id: p.turn_id, retry_after_ms: 30_000 })
    const run = f.pump.wake()
    await vi.advanceTimersByTimeAsync(limits.lifetimeMs + 1); await run
    expect(f.send).not.toHaveBeenCalled()
    expect(store.restore(plans, Date.now()).expired).toEqual([saved.trigger_id])
    const total = f.request.mock.calls.length
    await vi.advanceTimersByTimeAsync(90_000)
    expect(f.request).toHaveBeenCalledTimes(total)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps a rejected or lost business handoff attempted when waking again', async () => {
    const f = fixture(), a = add('a')
    f.send.mockRejectedValue(new Error('private synthetic receiver disconnect'))
    const run = f.pump.wake()
    await vi.advanceTimersByTimeAsync(500); await run
    expect(f.report.mock.calls).toEqual([['send']])
    expect(store.restore(plans, Date.now()).attempted).toEqual([a.trigger_id])
    await f.pump.wake(); expect(f.send).toHaveBeenCalledTimes(1)
    expect(f.confirmed).not.toHaveBeenCalled()
  })

  it('stops before a lost business reply, leaves the original attempted and ignores its late callback', async () => {
    const f = fixture(), completed = deferred<void>(), original = add('a')
    const confirm = vi.spyOn(store, 'confirm')
    f.send.mockImplementation(() => completed.promise)
    const run = f.pump.wake()
    await vi.advanceTimersByTimeAsync(500)
    expect(f.send).toHaveBeenCalledTimes(1)
    await f.pump.stop()
    expect(store.restore(plans, Date.now()).attempted).toEqual([original.trigger_id])
    completed.resolve(); await run
    expect(confirm).not.toHaveBeenCalled()
    expect(f.confirmed).not.toHaveBeenCalled()
    await f.pump.wake()
    expect(f.send).toHaveBeenCalledTimes(1)
  })
})
