import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { ExecutionResourceLedger, type ExecutionResourcePoolChange } from './execution-resource-ledger.js'
import type { ExecutionResourceLedgerSnapshot, ExecutionResourcePoolBaseline } from './execution-resource-types.js'

const MiB = 1024 ** 2
const vector = (memory: number, pids: number) => ({ memory_bytes: memory * MiB, pids })
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const baselines = (): ExecutionResourcePoolBaseline[] => [
  ...Array.from({ length: 3 }, (_, i) => ({ baseline_id: id(10 + i), pool_id: id(1), slot_id: i + 1, kind: 'control' as const,
    resources: vector(128, 4), commitment_resources: vector(896, 252) })),
  ...Array.from({ length: 4 }, (_, i) => ({ baseline_id: id(20 + i), pool_id: id(2), slot_id: i + 1, kind: 'work' as const,
    resources: vector(32, 2), commitment_resources: vector(1408, 224) })),
]
const binding = (n: number) => ({ boot_id: id(3), uid: 1000 + n, gid: 1000 + n,
  binding_sha256: createHash('sha256').update('instance-' + n).digest('hex') })
const control = (n: number, startup = 1000 + n) => ({ ...binding(n), instance_id: 'i' + n, startup_id: id(startup) })
const work = (n: number, sequence = 0, runtime = 'r1') => ({ ...binding(n), owner: { instance_id: 'i' + n, runtime_id: runtime },
  domain_id: id(2000 + n * 10 + sequence), execution_id: 'execution-' + sequence })
function fixture(snapshot?: ExecutionResourceLedgerSnapshot, persist?: (change: ExecutionResourcePoolChange) => true) {
  const changes: ExecutionResourcePoolChange[] = []
  const ledger = new ExecutionResourceLedger(vector(5120, 1024),
    new Map(Array.from({ length: 200 }, (_, i) => ['i' + i, vector(4096, 768)])), snapshot, [], undefined, baselines(),
    persist ?? (change => { changes.push(structuredClone(change)); return true }))
  return { ledger, changes }
}
function takeControl(ledger: ExecutionResourceLedger, n: number, slot = 10, startup = 1000 + n) {
  const result = ledger.reserveControlSlot(id(slot), control(n, startup))
  if (result.status !== 'reserved') throw new Error('Expected control slot')
  return result.lease
}
function takeWork(ledger: ExecutionResourceLedger, n: number, slot = 20, sequence = 0) {
  const result = ledger.reserveWorkSlot(id(slot), work(n, sequence))
  if (result.status !== 'reserved') throw new Error('Expected work slot')
  return result
}

describe('platform pool accounting and original leases', () => {
  it.each(['memory_bytes', 'pids'] as const)('keeps one work available when another Core would exhaust %s', field => {
    const { ledger, changes } = fixture()
    const exact = vector(3712, 748) // fixed pool, two control increments and one work
    ledger.setCapacity({ ...exact, [field]: exact[field] - 1 })
    takeControl(ledger, 0)
    const before = ledger.snapshot()
    expect(ledger.reserveControlSlot(id(11), control(1))).toEqual({ status: 'capacity_wait', scope: 'platform' })
    expect(ledger.snapshot()).toEqual(before)
    expect(changes).toHaveLength(1)

    const work = takeWork(ledger, 0)
    ledger.commit(work.commitment)
    ledger.setCapacity(exact)
    const second = takeControl(ledger, 1, 11)
    expect(ledger.used()).toEqual(exact)
    ledger.releaseWorkSlot(work.lease, 'stopped')
    expect(takeWork(ledger, 1).lease.uid).toBe(second.uid)
  })

  it.each(['unknown', 'prior boot'] as const)('does not count %s work as usable or return its budget early', state => {
    const { ledger } = fixture()
    ledger.setCapacity(vector(3712, 748))
    takeControl(ledger, 0)
    const call = takeWork(ledger, 0)
    ledger.commit(call.commitment)
    if (state === 'unknown') ledger.markUnknown(call.commitment)
    const held = ledger.snapshot()
    const claim = control(1)
    if (state === 'prior boot') claim.boot_id = id(4)
    expect(ledger.reserveControlSlot(id(11), claim)).toEqual({ status: 'capacity_wait', scope: 'platform' })
    expect(ledger.snapshot()).toEqual(held)
    ledger.releaseWorkSlot(call.lease, 'stopped')
    expect(ledger.reserveControlSlot(id(11), claim).status).toBe('reserved')
    expect(ledger.reserveWorkSlot(id(20), { ...work(1), boot_id: claim.boot_id }).status).toBe('reserved')
    expect(ledger.used()).toEqual(vector(3712, 748))
  })

  it('charges 200 registrations no active peak, B once globally, and each occupied B+C to its owner', () => {
    const { ledger } = fixture()
    expect(ledger.used()).toEqual(vector(512, 20)); expect(ledger.used('i199')).toEqual(vector(0, 0))
    takeControl(ledger, 0); takeControl(ledger, 1, 11)
    takeWork(ledger, 0); takeWork(ledger, 1, 21)
    expect(ledger.used()).toEqual(vector(5120, 972))
    expect(ledger.used('i0')).toEqual(vector(2464, 482))
    expect(ledger.snapshot().commitments).toHaveLength(2)
    expect(ledger.snapshot().leases).toHaveLength(4)
    const before = ledger.snapshot()
    expect(ledger.reserveControlSlot(id(12), control(2))).toEqual({ status: 'capacity_wait', scope: 'platform' })
    expect(ledger.snapshot()).toEqual(before)
    expect(() => ledger.reserve(work(2).owner, 'bypass', vector(1, 1))).toThrow(/lease/)
  })

  it('preserves unknown work and controls, releases only the original role, and reuses the slot across UIDs', () => {
    const { ledger } = fixture(), core = takeControl(ledger, 0), call = takeWork(ledger, 0)
    ledger.commitControlSlot(core); ledger.markControlSlotUnknown(core)
    ledger.commit(call.commitment); ledger.markUnknown(call.commitment)
    const before = ledger.snapshot()
    expect(() => ledger.releaseControlSlot(core, 'not_dispatched')).toThrow()
    expect(() => ledger.releaseWorkSlot(call.lease, 'not_dispatched')).toThrow()
    expect(() => ledger.release(call.commitment, 'stopped')).toThrow(/lease/)
    expect(() => ledger.releaseWorkSlot(core as any, 'stopped')).toThrow(/role/)
    expect(() => ledger.releaseControlSlot(call.lease as any, 'stopped')).toThrow(/role/)
    expect(ledger.snapshot()).toEqual(before)
    expect(ledger.persistenceBlocked).toBe(false)
    const sibling = takeWork(ledger, 1, 21)
    expect(ledger.releaseWorkSlot(sibling.lease, 'not_dispatched')).toBe(true)
    expect(ledger.releaseWorkSlot(call.lease, 'stopped')).toBe(true)
    const next = takeWork(ledger, 1)
    expect(next.lease.uid).not.toBe(call.lease.uid); expect(next.lease.lease_id).not.toBe(call.lease.lease_id)
    const held = ledger.snapshot()
    expect(ledger.releaseWorkSlot(call.lease, 'stopped')).toBe(false)
    expect(() => ledger.releaseWorkSlot({ ...next.lease, boot_id: id(4) }, 'stopped')).toThrow(/identity/)
    expect(ledger.snapshot()).toEqual(held)
    expect(ledger.releaseControlSlot(core, 'stopped')).toBe(true)
    const newCore = takeControl(ledger, 2)
    const occupied = ledger.snapshot()
    expect(ledger.releaseControlSlot(core, 'stopped')).toBe(false)
    expect(() => ledger.commitControlSlot(core)).toThrow()
    expect(ledger.snapshot()).toEqual(occupied)
    expect(newCore.lease_id).not.toBe(core.lease_id)
  })

  it('counts all runtime generations toward one control and two work slots without blocking a healthy sibling', () => {
    const { ledger } = fixture()
    takeControl(ledger, 0); takeWork(ledger, 0); takeWork(ledger, 0, 21, 1)
    expect(ledger.reserveControlSlot(id(11), control(0, 200))).toEqual({ status: 'capacity_wait', scope: 'instance' })
    expect(ledger.reserveWorkSlot(id(22), work(0, 2, 'replacement'))).toEqual({ status: 'capacity_wait', scope: 'instance' })
    expect(ledger.reserveControlSlot(id(11), control(1)).status).toBe('reserved')
    expect(ledger.used()).toEqual(vector(5120, 972))
  })

  it('rejects a second lease for the same domain and does not accept caller-selected resources', () => {
    const { ledger } = fixture(), first = takeWork(ledger, 0), before = ledger.snapshot()
    expect(() => ledger.reserveWorkSlot(id(21), { ...work(1), domain_id: first.lease.domain_id })).toThrow()
    expect(() => ledger.reserveWorkSlot(id(21), { ...work(1), resources: vector(1, 1) } as any)).toThrow()
    expect(() => ledger.reserveWorkSlot(id(10), work(1))).toThrow(/role/)
    expect(ledger.snapshot()).toEqual(before)
  })

  it('does not publish occupancy, commitment or a return before the one synchronous transaction succeeds', () => {
    let fail = true
    const observed: ExecutionResourceLedgerSnapshot[] = []
    let ledger: ExecutionResourceLedger
    ledger = fixture(undefined, () => { observed.push(ledger.snapshot()); if (fail) throw new Error('SQL unavailable'); return true }).ledger
    expect(() => takeWork(ledger, 0)).toThrow('SQL unavailable')
    expect(ledger.used()).toEqual(vector(512, 20)); expect(ledger.snapshot().leases).toEqual([])
    expect(ledger.persistenceBlocked).toBe(true)
    fail = false
    expect(() => takeControl(ledger, 1)).toThrow(/blocked/)
    ledger = fixture(undefined, () => { observed.push(ledger.snapshot()); if (fail) throw new Error('SQL unavailable'); return true }).ledger
    const call = takeWork(ledger, 0)
    expect(observed[1].commitments).toEqual([]); expect(observed[1].leases).toEqual([])
    fail = true
    expect(() => ledger.commit(call.commitment)).toThrow('SQL unavailable')
    expect(ledger.snapshot().commitments[0].state).toBe('reserved')
    expect(() => ledger.releaseWorkSlot(call.lease, 'not_dispatched')).toThrow(/blocked/)
    expect(ledger.used()).toEqual(vector(1920, 244))
    fail = false
    ledger = fixture(undefined, () => { if (fail) throw new Error('SQL unavailable'); return true }).ledger
    const original = takeWork(ledger, 0)
    ledger.commit(original.commitment); ledger.markUnknown(original.commitment)
    fail = true
    expect(() => ledger.releaseWorkSlot(original.lease, 'stopped')).toThrow('SQL unavailable')
    expect(ledger.snapshot().commitments[0].state).toBe('unknown')
  })

  it('rejects missing, asynchronous and reentrant pool persistence without publishing a lease', () => {
    const limits = new Map([['i0', vector(4096, 768)]])
    const missing = new ExecutionResourceLedger(vector(5120, 1024), limits, undefined, [], undefined, baselines())
    expect(() => takeControl(missing, 0)).toThrow(/persistence/)
    const asynchronous = fixture(undefined, (() => Promise.resolve(true)) as any).ledger
    expect(() => takeControl(asynchronous, 0)).toThrow(/synchronously/)
    let reentrant: ExecutionResourceLedger
    reentrant = fixture(undefined, () => { takeControl(reentrant, 0); return true }).ledger
    expect(() => takeControl(reentrant, 0)).toThrow(/progress/)
    for (const ledger of [missing, asynchronous, reentrant]) expect(ledger.snapshot().leases).toEqual([])
  })

  it('restores all historical control and work charges as unknown without replay or a new lease', () => {
    const f = fixture(), core = takeControl(f.ledger, 0), call = takeWork(f.ledger, 0)
    f.ledger.commitControlSlot(core); f.ledger.commit(call.commitment)
    const snapshot = f.ledger.snapshot(), { ledger } = fixture(snapshot)
    expect(ledger.used()).toEqual(f.ledger.used())
    expect(ledger.snapshot().leases.find(row => row.kind === 'control')).toMatchObject({ state: 'unknown', lease_id: core.lease_id })
    expect(ledger.snapshot().commitments[0].state).toBe('unknown')
    expect(() => ledger.releaseControlSlot(core, 'not_dispatched')).toThrow()
    expect(() => ledger.releaseWorkSlot(call.lease, 'not_dispatched')).toThrow()
    expect(ledger.reserveWorkSlot(id(20), work(1))).toEqual({ status: 'capacity_wait', scope: 'platform' })
    snapshot.pool_baselines[0].resources.pids++
    expect(ledger.snapshot().pool_baselines[0].resources.pids).toBe(4)
  })

  it.each(['old-version', 'missing-pool', 'missing-lease', 'duplicate-slot', 'wrong-owner', 'wrong-role', 'wrong-C', 'extra-field'] as const)(
    'rejects %s recovery rather than filling an empty pool', change => {
      const f = fixture(), call = takeWork(f.ledger, 0), snapshot = f.ledger.snapshot()
      if (change === 'old-version') Object.assign(snapshot, { version: 2 })
      if (change === 'missing-pool') snapshot.pool_baselines.pop()
      if (change === 'missing-lease') snapshot.leases = []
      if (change === 'duplicate-slot') snapshot.leases.push({ ...call.lease, lease_id: id(999) })
      if (change === 'wrong-owner') snapshot.commitments[0].owner.instance_id = 'i1'
      if (change === 'wrong-role') (snapshot.leases[0] as any).kind = 'control'
      if (change === 'wrong-C') snapshot.commitments[0].resources.memory_bytes--
      if (change === 'extra-field') Object.assign(snapshot.leases[0], { command: 'no' })
      expect(() => fixture(snapshot)).toThrow()
    })
})
