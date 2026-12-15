import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isSystemExecutionTurnParams,
  type SystemExecutionTurnParams,
} from 'crabot-shared/dist/system-execution-turn.js'
import { SystemExecutionTurn } from './system-execution-turn.js'

function deferred<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

describe('one original Admin execution turn', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('does no idle polling and leaves a concurrent burst at the caller until the first finish is confirmed', async () => {
    const finished = deferred<void>()
    const send = vi.fn(async (p: SystemExecutionTurnParams) => {
      expect(isSystemExecutionTurnParams(p)).toBe(true)
      if (p.action === 'request') return { state: 'ready', turn_id: p.turn_id, valid_for_ms: 5000 }
      await finished.promise
      return { state: 'finished', turn_id: p.turn_id }
    })
    const turns = new SystemExecutionTurn(send)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(send).not.toHaveBeenCalled()
    const first = turns.tryStart()!
    for (let i = 0; i < 200; i++) expect(turns.tryStart()).toBeUndefined()
    expect(vi.getTimerCount()).toBe(1)
    expect(first.isCurrent()).toBe(false)
    await vi.advanceTimersToNextTimerAsync()
    expect(await first.ready).toBe(true)
    expect(first.isCurrent()).toBe(true)
    expect(turns.tryStart()).toBeUndefined()
    const release = first.finish()
    expect(first.isCurrent()).toBe(false)
    expect(turns.tryStart()).toBeUndefined()
    finished.resolve()
    await Promise.all([release, first.finish()])
    const second = turns.tryStart()!
    await vi.advanceTimersToNextTimerAsync()
    expect(await second.ready).toBe(true)
    await first.finish()
    expect(second.isCurrent()).toBe(true)
    await second.finish()
    const calls = send.mock.calls.map(([p]) => p)
    expect(calls.map(p => p.action)).toEqual(['request', 'finish', 'request', 'finish'])
    expect(calls[0].turn_id).toBe(calls[1].turn_id)
    expect(calls[2].turn_id).toBe(calls[3].turn_id)
    expect(calls[0].turn_id).not.toBe(calls[2].turn_id)
  })

  it('only polls after an explicit wait and never before its retry interval', async () => {
    const send = vi.fn(async (p: SystemExecutionTurnParams) => p.action === 'finish'
      ? { state: 'finished', turn_id: p.turn_id }
      : { state: 'waiting', turn_id: p.turn_id, retry_after_ms: 30_000 })
    const turns = new SystemExecutionTurn(send)
    const handle = turns.tryStart()!
    await vi.advanceTimersToNextTimerAsync()
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersToNextTimerAsync()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0])
    await handle.finish()
    expect(await handle.ready).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(send.mock.calls.map(([p]) => p.action)).toEqual(['request', 'request', 'finish'])
  })

  it('staggers the first short request and backs off repeated minimum waits within a bounded interval', async () => {
    const timestamps: number[] = []
    const turns = new SystemExecutionTurn(async p => {
      if (p.action === 'finish') return { state: 'finished', turn_id: p.turn_id }
      timestamps.push(performance.now())
      return { state: 'waiting', turn_id: p.turn_id, retry_after_ms: 1 }
    })
    const handle = turns.tryStart()!
    for (let i = 0; i < 11; i++) await vi.advanceTimersToNextTimerAsync()
    expect(timestamps).toHaveLength(11)
    expect(timestamps[0]).toBeLessThan(250)
    for (let i = 1; i < timestamps.length; i++) {
      const minimum = Math.min(250 * 2 ** (i - 1), 500)
      expect(timestamps[i] - timestamps[i - 1]).toBeGreaterThanOrEqual(minimum)
      expect(timestamps[i] - timestamps[i - 1]).toBeLessThan(minimum + 250)
    }
    await handle.finish()
    expect(await handle.ready).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('honors a long wait but checks promptly once the server moves the owner to the front', async () => {
    const stamps: number[] = []
    const turns = new SystemExecutionTurn(async p => {
      if (p.action === 'finish') return { state: 'finished', turn_id: p.turn_id }
      stamps.push(performance.now())
      return { state: 'waiting', turn_id: p.turn_id, retry_after_ms: stamps.length < 5 ? 15_000 : 250 }
    })
    const handle = turns.tryStart()!
    for (let i = 0; i < 6; i++) await vi.advanceTimersToNextTimerAsync()
    expect(stamps[4] - stamps[0]).toBeGreaterThanOrEqual(60_000)
    expect(stamps[5] - stamps[4]).toBeLessThan(750)
    await handle.finish()
  })

  it('deducts the original RPC flight time and rechecks expiry after asynchronous authorization', async () => {
    const response = deferred<void>()
    const send = vi.fn(async (p: SystemExecutionTurnParams) => {
      if (p.action === 'finish') return { state: 'finished', turn_id: p.turn_id }
      await response.promise
      return { state: 'ready', turn_id: p.turn_id, valid_for_ms: 100 }
    })
    const turns = new SystemExecutionTurn(send)
    const h = turns.tryStart()!
    await vi.advanceTimersToNextTimerAsync()
    await vi.advanceTimersByTimeAsync(70)
    response.resolve()
    expect(await h.ready).toBe(true)
    await vi.advanceTimersByTimeAsync(29)
    expect(h.isCurrent()).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(h.isCurrent()).toBe(false)
    await h.finish()
    expect(send.mock.calls.map(([p]) => p.action)).toEqual(['request', 'finish'])
  })

  it('rejects a ready reply whose entire lifetime elapsed in flight', async () => {
    const release = deferred<void>()
    const send = vi.fn(async (p: SystemExecutionTurnParams) => {
      if (p.action === 'finish') return { state: 'finished', turn_id: p.turn_id }
      await release.promise
      return { state: 'ready', turn_id: p.turn_id, valid_for_ms: 10 }
    })
    const turns = new SystemExecutionTurn(send)
    const h = turns.tryStart()!
    await vi.advanceTimersToNextTimerAsync()
    await vi.advanceTimersByTimeAsync(10)
    release.resolve()
    expect(await h.ready).toBe(false)
    expect(h.isCurrent()).toBe(false)
    await h.finish()
  })

  it('invalidates a stopped Admin immediately and finishes the same original ID after a late reply', async () => {
    const release = deferred<void>()
    const send = vi.fn(async (p: SystemExecutionTurnParams) => {
      if (p.action === 'finish') return { state: 'finished', turn_id: p.turn_id }
      await release.promise
      return { state: 'ready', turn_id: p.turn_id, valid_for_ms: 5000 }
    })
    const turns = new SystemExecutionTurn(send)
    const h = turns.tryStart()!
    await vi.advanceTimersToNextTimerAsync()
    const stopped = turns.stop()
    expect(await h.ready).toBe(false)
    expect(h.isCurrent()).toBe(false)
    expect(turns.tryStart()).toBeUndefined()
    release.resolve()
    await Promise.all([stopped, h.finish(), turns.stop()])
    expect(send.mock.calls.map(([p]) => p.action)).toEqual(['request', 'finish'])
    expect(send.mock.calls[0][0].turn_id).toBe(send.mock.calls[1][0].turn_id)
    expect(turns.tryStart()).toBeUndefined()
  })

  it('can cancel during the initial stagger without contacting Core', async () => {
    const send = vi.fn()
    const turns = new SystemExecutionTurn(send)
    const h = turns.tryStart()!
    await h.finish()
    expect(await h.ready).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(send).not.toHaveBeenCalled()
  })

  it.each(['wrong-id', 'unexpected-field', 'disconnected'])('ends an unverified request without replaying it (%s)', async kind => {
    const send = vi.fn(async (p: SystemExecutionTurnParams) => {
      if (p.action === 'finish') return { state: 'finished', turn_id: p.turn_id }
      if (kind === 'disconnected') throw new Error('connection closed')
      return kind === 'wrong-id' ? { state: 'ready', turn_id: 'other', valid_for_ms: 1000 }
        : { state: 'waiting', turn_id: p.turn_id, retry_after_ms: 1, extra: true }
    })
    const turns = new SystemExecutionTurn(send)
    const h = turns.tryStart()!
    const rejected = expect(h.ready).rejects.toThrow()
    await vi.advanceTimersToNextTimerAsync()
    await rejected
    await h.finish()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(h.isCurrent()).toBe(false)
    expect(send.mock.calls.map(([p]) => p.action)).toEqual(['request', 'finish'])
  })

  it('reports an invalid finish once and does not grant from it', async () => {
    const send = vi.fn(async (p: SystemExecutionTurnParams) => ({
      state: 'ready', turn_id: p.turn_id, valid_for_ms: 5000,
    }))
    const turns = new SystemExecutionTurn(send)
    const h = turns.tryStart()!
    await vi.advanceTimersToNextTimerAsync()
    expect(await h.ready).toBe(true)
    await expect(h.finish()).rejects.toThrow()
    expect(h.isCurrent()).toBe(false)
    await expect(h.finish()).rejects.toThrow()
    expect(send).toHaveBeenCalledTimes(2)
  })
})
