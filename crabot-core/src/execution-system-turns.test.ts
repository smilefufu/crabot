import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { SystemExecutionTurns } from './execution-system-turns.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'

const hash = (value: number) => createHash('sha256').update(String(value)).digest('hex')
const owner = (i: number, generation = 1): ExecutionResourceOwner => ({ instance_id: hash(i), runtime_id: hash(generation) })
const id = (i: number) => '30000000-0000-4000-8000-' + String(i).padStart(12, '0')
function fixture(available = 0) {
  let clock = 1000
  const state = { available, canStart: true, reusable: false }
  const turnCapacity = vi.fn((_owner: ExecutionResourceOwner) => ({ ...state }))
  const service = new SystemExecutionTurns({ turnCapacity }, () => clock)
  const request = (i: number, ticket = i, generation = 1) => service.turn(owner(i, generation), { action: 'request', turn_id: id(ticket) })
  const finish = (i: number, ticket = i, generation = 1) => service.turn(owner(i, generation), { action: 'finish', turn_id: id(ticket) })
  return { state, turnCapacity, request, finish, service, advance: (ms: number) => { clock += ms } }
}

describe('authenticated system accounts waiting for an execution turn', () => {
  it('merges 200 waiting accounts, grants only two available opportunities and rotates a busy account behind the others', () => {
    const f = fixture()
    for (let i = 1; i <= 200; i++) {
      const result = f.request(i)
      expect(result).toMatchObject({ state: 'waiting', turn_id: id(i) })
      if (result.state !== 'waiting') throw Error('Expected waiting')
      expect(result.retry_after_ms).toBeGreaterThan(0)
      expect(result.retry_after_ms).toBeLessThanOrEqual(30_000)
    }
    expect(f.request(1).state).toBe('waiting')
    expect(() => f.request(1, 201)).toThrow()
    expect(() => f.request(201)).toThrow()
    f.state.available = 2
    f.advance(2000)
    expect(f.request(200).state).toBe('waiting')
    expect(f.request(2).state).toBe('ready')
    expect(f.request(1).state).toBe('ready')
    expect(f.request(3).state).toBe('waiting')
    expect(f.finish(1).state).toBe('finished')
    expect(f.request(1, 201).state).toBe('waiting')
    expect(f.request(4).state).toBe('waiting')
    expect(f.request(3).state).toBe('ready')
    expect(f.request(1, 201).state).toBe('waiting')
  })

  it('gives a shorter retry to the next account and leaves two chances to check a live tail before expiry', () => {
    const f = fixture()
    const waiting = (i: number) => {
      const r = f.request(i)
      if (r.state !== 'waiting') throw Error('Expected waiting')
      return r.retry_after_ms
    }
    const first = waiting(1)
    for (let i = 2; i < 200; i++) waiting(i)
    const tail = waiting(200)
    expect(tail).toBeGreaterThan(first + 1000)
    expect(tail).toBeLessThanOrEqual(15_000)
    f.advance(2 * (tail + 250))
    expect(waiting(200)).toBe(tail)
    f.state.available = 1
    expect(f.request(1).state).toBe('ready')
  })

  it('keeps the next check short while the last position is being taken, without granting it twice', () => {
    const f = fixture(1)
    expect(f.request(1).state).toBe('ready')
    f.state.available = 0
    const busy = f.request(2)
    if (busy.state !== 'waiting') throw Error('Expected the original debit to block this account')
    expect(busy.retry_after_ms).toBeLessThanOrEqual(1000)
    f.advance(busy.retry_after_ms)
    f.finish(1)
    const full = f.request(2)
    if (full.state !== 'waiting') throw Error('The work is still charged after the turn finishes')
    expect(full.retry_after_ms).toBeGreaterThan(busy.retry_after_ms)
    f.advance(full.retry_after_ms)
    f.state.available = 1
    expect(f.request(3).state).toBe('waiting')
    expect(f.request(2).state).toBe('ready')
  })

  it('does not renew a grant on a repeated request or let a late finish affect the next grant', () => {
    const f = fixture(1), first = f.request(1)
    if (first.state !== 'ready') throw Error('Expected first grant')
    expect(first.valid_for_ms).toBeLessThanOrEqual(5000)
    expect(f.request(2).state).toBe('waiting')
    f.advance(101)
    expect(f.request(1)).toEqual({ ...first, valid_for_ms: first.valid_for_ms - 101 })
    f.advance(first.valid_for_ms - 101)
    expect(f.request(2).state).toBe('ready')
    expect(f.finish(1).state).toBe('finished')
    expect(f.request(1, 3).state).toBe('waiting')
    expect(f.finish(1).state).toBe('finished')
    expect(f.request(1, 3).state).toBe('waiting')
    f.finish(2)
    expect(f.request(1, 3).state).toBe('ready')
  })

  it('prevents another account or Core generation from claiming or releasing the original turn', () => {
    const f = fixture(1)
    expect(f.request(1).state).toBe('ready')
    expect(() => f.request(2, 1)).toThrow()
    expect(() => f.finish(2, 1)).toThrow()
    expect(() => f.request(1, 1, 2)).toThrow()
    expect(f.request(1, 2, 2).state).toBe('ready')
    expect(() => f.finish(1, 2, 1)).toThrow()
    expect(f.request(1, 2, 2).state).toBe('ready')
  })

  it('deducts time spent checking capacity and does not give a late check a fresh five seconds', () => {
    const f = fixture(1)
    f.turnCapacity.mockImplementationOnce(() => { f.advance(5001); return { ...f.state } })
    expect(f.request(1).state).toBe('waiting')
    expect(f.request(1)).toEqual({ state: 'ready', turn_id: id(1), valid_for_ms: 5000 })
    f.advance(5000)
    expect(() => f.request(1)).toThrow('STALE_INSTANCE')
    expect(f.request(1, 2).state).toBe('ready')
  })

  it('preserves the original grant on an unverified change of Core and can finish it without new capacity', () => {
    const f = fixture(1)
    expect(f.request(1).state).toBe('ready')
    f.turnCapacity.mockImplementationOnce(() => { throw new Error('STALE_INSTANCE') })
    expect(() => f.request(1, 2, 2)).toThrow('STALE_INSTANCE')
    expect(f.request(1).state).toBe('ready')
    f.turnCapacity.mockClear()
    expect(f.finish(1).state).toBe('finished')
    expect(f.turnCapacity).not.toHaveBeenCalled()
  })

  it('may reuse its own newly ready MCP while a previously issued shared opportunity stays charged', () => {
    const f = fixture(1)
    expect(f.request(1).state).toBe('ready')
    f.advance(3000)
    f.state.available = 0
    f.turnCapacity.mockImplementation(who => ({ ...f.state, reusable: who.instance_id === hash(1) }))
    expect(f.request(1)).toEqual({ state: 'ready', turn_id: id(1), valid_for_ms: 2000 })
    f.state.available = 1
    expect(f.request(2).state).toBe('waiting')
    f.finish(1)
    expect(f.request(2).state).toBe('ready')
  })

  it('allows a proven owner-only reuse at saturation and skips an owner already at its limit', () => {
    const f = fixture()
    f.turnCapacity.mockImplementation(who => ({ available: f.state.available, canStart: who.instance_id !== hash(1), reusable: who.instance_id === hash(2) }))
    expect(f.request(1).state).toBe('waiting')
    expect(f.request(2).state).toBe('ready')
    expect(f.request(3).state).toBe('waiting')
    f.state.available = 1
    expect(f.request(3).state).toBe('ready')
    expect(f.request(4).state).toBe('waiting')
    f.state.available = 0
    expect(f.request(3).state).toBe('waiting')
    expect(f.request(2).state).toBe('ready')
  })

  it('does not leave an abandoned waiting account at the head indefinitely', () => {
    const f = fixture()
    expect(f.request(1).state).toBe('waiting')
    f.advance(20_000)
    expect(f.request(2).state).toBe('waiting')
    f.advance(20_000)
    f.state.available = 1
    expect(f.request(2).state).toBe('ready')
  })
})
