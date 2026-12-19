import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ExecutionPlatformState, readExecutionPlatformRecord } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import type { ExecutionPlatformStoreLimits } from './execution-platform-state-types.js'

const profile: ExecutionPlatformStoreLimits = { database_bytes: 65536, journal_bytes: 131072, record_bytes: 4096,
  records: 50, transaction_bytes: 32768, transaction_records: 20, cache_bytes: 8192, busy_ms: 20 }
const capacity = { memory_bytes: 1000, pids: 20 }
const limits = new Map([['a', { memory_bytes: 700, pids: 10 }], ['b', { memory_bytes: 700, pids: 10 }]])
const baselines = ['a', 'b'].map(instance_id => ({ baseline_id: instance_id + '-control', instance_id, resources: { memory_bytes: 100, pids: 2 } }))
const directories: string[] = [], stores: ExecutionPlatformState[] = []
function create(p = profile) {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-sqlite-ledger-')))
  directories.push(state);fs.chmodSync(state, 0o700)
  ExecutionPlatformState.initialize(state, p, [
    ...[...limits].map(([instance_id, limit]) => ({ kind: 'instance' as const, key: instance_id, before: null, after: { instance_id, limit } })),
    ...baselines.map(after => ({ kind: 'baseline' as const, key: after.baseline_id, before: null, after })),
  ], () => {})
  const store = new ExecutionPlatformState(state, p, () => {});stores.push(store)
  return { state, store, ledger: new SqliteExecutionResourceLedger(store, capacity, limits, baselines) }
}
function reserve(ledger: SqliteExecutionResourceLedger, instance_id: string, execution_id = 'task') {
  const result = ledger.reserve({ instance_id, runtime_id: 'runtime' }, execution_id, { memory_bytes: 300, pids: 3 })
  if (result.status !== 'reserved') throw new Error('Expected capacity')
  return result.commitment
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) store.close()
  for (const state of directories.splice(0)) fs.rmSync(state, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('SQLite resource accounting before publication', () => {
  const provision = () => ({ version: 1 as const, operation_id: 'a0000000-0000-4000-8000-000000000001', uid: 62003,
    instance_id: 'c'.repeat(64), binding_sha256: 'd'.repeat(64), profile_sha256: 'e'.repeat(64), phase: 'reserved' as const })
  const pending = () => ({ instance_id: provision().instance_id, limit: { memory_bytes: 600, pids: 8 } })
  const floors = () => ['control', 'work'].map(name => ({ baseline_id: 'c-' + name, instance_id: pending().instance_id, resources: { memory_bytes: 100, pids: 2 } }))

  it('atomically registers an instance, all B and the original intent without restoring or changing live B work', () => {
    const { store, ledger } = create(), b = reserve(ledger, 'b');ledger.commit(b)
    const original = ledger.snapshot().commitments, commit = store.commit.bind(store)
    vi.spyOn(store, 'commit').mockImplementation(changes => {
      expect(ledger.getBaseline('c-control')).toBeNull()
      expect(() => ledger.reserve({ instance_id: pending().instance_id, runtime_id: 'new' }, 'early', { memory_bytes: 1, pids: 1 })).toThrow()
      commit(changes)
      expect(ledger.getBaseline('c-control')).toBeNull()
    })
    expect(ledger.registerProvision(pending(), floors(), provision())).toEqual({ status: 'registered' })
    expect(store.commit).toHaveBeenCalledOnce()
    expect(store.read('instance', pending().instance_id)).toEqual(pending())
    expect(store.read('provision', pending().instance_id)).toEqual(provision())
    expect(store.list('baseline')).toHaveLength(4)
    expect(ledger.used()).toEqual({ memory_bytes: 700, pids: 11 })
    expect(ledger.snapshot().commitments).toEqual(original)
    expect(store.read('commitment', b.commitment_id)?.state).toBe('committed')
  })

  it('refuses capacity before any SQL or in-memory publication', () => {
    const { store, ledger } = create();reserve(ledger, 'a');reserve(ledger, 'b')
    const commit = vi.spyOn(store, 'commit'), before = ledger.snapshot()
    expect(ledger.registerProvision(pending(), floors(), provision())).toEqual({ status: 'registered' })
    expect(ledger.used()).toEqual({ memory_bytes: 1000, pids: 14 })
    const other = { ...pending(), instance_id: 'f'.repeat(64) }, tooMuch = [{ ...floors()[0], baseline_id: 'f-control', instance_id: other.instance_id }]
    expect(ledger.registerProvision(other, tooMuch, { ...provision(), instance_id: other.instance_id, uid: 62004 })).toEqual({ status: 'capacity_wait', scope: 'platform' })
    expect(commit).toHaveBeenCalledOnce();expect(ledger.snapshot().commitments).toEqual(before.commitments)
    expect(store.read('provision', other.instance_id)).toBeNull()
  })

  it('does not publish any new B or instance when the atomic registration exceeds bounded storage', () => {
    const { store, ledger } = create({ ...profile, records: 6, transaction_records: 6 }), before = ledger.snapshot()
    expect(() => ledger.registerProvision(pending(), floors(), provision())).toThrow('Execution state unavailable')
    expect(ledger.snapshot()).toEqual(before);expect(ledger.getBaseline('c-control')).toBeNull()
    store.close()
    expect(readExecutionPlatformRecord(directories[0], { ...profile, records: 6, transaction_records: 6 }, 'instance', pending().instance_id)).toBeNull()
  })

  it('charges pending B after a new Root restores the original registration, without inventing a second intent', () => {
    const { store, ledger } = create(), b = reserve(ledger, 'b');ledger.commit(b)
    ledger.registerProvision(pending(), floors(), provision())
    const inventory = new Map([...limits, [pending().instance_id, pending().limit]]), fixed = [...baselines, ...floors()]
    const restored = new SqliteExecutionResourceLedger(store, capacity, inventory, fixed)
    expect(restored.used()).toEqual(ledger.used())
    expect(restored.snapshot().commitments).toEqual([{ ...b, state: 'unknown' }])
    expect(store.read('provision', pending().instance_id)).toEqual(provision())
    expect(() => restored.registerProvision(pending(), floors(), provision())).toThrow()
    expect(restored.used()).toEqual({ memory_bytes: 700, pids: 11 })
    expect(store.list('provision')).toHaveLength(1)
  })

  it('refuses instance capacity before SQL and rolls back all rows if the original intent already exists', () => {
    const { store, ledger } = create(), tiny = { ...pending(), limit: { memory_bytes: 100, pids: 2 } }
    expect(ledger.registerProvision(tiny, floors(), provision())).toEqual({ status: 'capacity_wait', scope: 'instance' })
    expect(store.list('provision')).toEqual([])
    store.commit([{ kind: 'provision', key: pending().instance_id, before: null, after: provision() }])
    expect(() => ledger.registerProvision(pending(), floors(), provision())).toThrow('Execution state unavailable')
    expect(ledger.used()).toEqual({ memory_bytes: 200, pids: 4 })
    expect(readExecutionPlatformRecord(directories[0], profile, 'instance', pending().instance_id)).toBeNull()
    expect(readExecutionPlatformRecord(directories[0], profile, 'baseline', 'c-control')).toBeNull()
    expect(readExecutionPlatformRecord(directories[0], profile, 'provision', pending().instance_id)).toEqual(provision())
  })

  it.each(['phase', 'identity', 'duplicate', 'baseline_owner'] as const)('refuses invalid registration %s before storing it', failure => {
    const { store, ledger } = create(), intent = provision(), instance = pending(), baselines = floors()
    if (failure === 'phase') intent.phase = 'prepared' as never
    if (failure === 'identity') intent.binding_sha256 = 'unsafe'
    if (failure === 'duplicate') baselines[1].baseline_id = baselines[0].baseline_id
    if (failure === 'baseline_owner') baselines[0].instance_id = 'b'
    expect(() => ledger.registerProvision(instance, baselines, intent)).toThrow()
    expect(store.list('instance')).toHaveLength(2);expect(store.list('provision')).toEqual([])
    expect(ledger.used()).toEqual({ memory_bytes: 200, pids: 4 })
  })
  it('persists individual commitments and exact returns, keeping every baseline charged', () => {
    const { state, ledger } = create(), a = reserve(ledger, 'a'), b = reserve(ledger, 'b')
    ledger.commit(a);ledger.commit(b);ledger.markUnknown(a)
    expect(ledger.used()).toEqual({ memory_bytes: 800, pids: 10 })
    expect(readExecutionPlatformRecord(state, profile, 'commitment', a.commitment_id)?.state).toBe('unknown')
    expect(() => ledger.release({ ...a, owner: b.owner }, 'stopped')).toThrow()
    expect(ledger.release(a, 'stopped')).toBe(true)
    expect(ledger.release(a, 'stopped')).toBe(false)
    expect(ledger.used()).toEqual({ memory_bytes: 500, pids: 7 })
    expect(readExecutionPlatformRecord(state, profile, 'commitment', a.commitment_id)).toBeNull()
    expect(readExecutionPlatformRecord(state, profile, 'commitment', b.commitment_id)?.state).toBe('committed')
  })

  it('restores old reservations as unknown without changing identities or replaying dispatch', () => {
    const { store, ledger } = create(), a = reserve(ledger, 'a'), b = reserve(ledger, 'b')
    ledger.commit(b)
    const restored = new SqliteExecutionResourceLedger(store, capacity, limits, baselines)
    expect(restored.snapshot().commitments.map(item => item.state)).toEqual(['unknown', 'unknown'])
    expect(restored.used()).toEqual(ledger.used())
    expect(() => restored.release(a, 'not_dispatched')).toThrow()
    restored.markUnknown(b)
    expect(restored.release(a, 'stopped')).toBe(true)
    expect(restored.used()).toEqual({ memory_bytes: 500, pids: 7 })
    expect(store.list('commitment').map(item => item.commitment_id)).toEqual([b.commitment_id])
  })

  it('does not publish a reservation when the real database record capacity is exhausted', () => {
    const p = { ...profile, records: 4, transaction_records: 4 }
    const { store, ledger } = create(p)
    expect(() => reserve(ledger, 'a')).toThrow('Execution state unavailable')
    expect(ledger.used()).toEqual({ memory_bytes: 200, pids: 4 })
    expect(ledger.snapshot().commitments).toEqual([])
    expect(ledger.persistenceBlocked).toBe(true)
    store.close()
  })

  it('keeps a reservation unpublished as committed when the bounded transaction cannot store the update', () => {
    const p = { ...profile, record_bytes: 512, transaction_bytes: 512 }
    const { state, ledger } = create(p), a = reserve(ledger, 'a', 'task'.repeat(40))
    expect(() => ledger.commit(a)).toThrow('Execution state unavailable')
    expect(ledger.snapshot().commitments[0].state).toBe('reserved')
    expect(ledger.used()).toEqual({ memory_bytes: 500, pids: 7 })
    expect(readExecutionPlatformRecord(state, p, 'commitment', a.commitment_id)?.state).toBe('reserved')
  })

  it('does not return capacity in memory when the original state file loses its privacy', () => {
    const { state, ledger } = create(), a = reserve(ledger, 'a'), b = reserve(ledger, 'b')
    ledger.commit(a);ledger.commit(b)
    fs.chmodSync(path.join(state, 'execution-state.sqlite'), 0o644)
    expect(() => ledger.release(a, 'stopped')).toThrow('Execution state unavailable')
    expect(ledger.used()).toEqual({ memory_bytes: 800, pids: 10 })
    expect(ledger.snapshot().commitments.find(item => item.commitment_id === b.commitment_id)?.state).toBe('committed')
    fs.chmodSync(path.join(state, 'execution-state.sqlite'), 0o600)
    expect(readExecutionPlatformRecord(state, profile, 'commitment', a.commitment_id)?.state).toBe('committed')
  })

  it('refuses changed baseline or instance inventory instead of recreating empty accounting', () => {
    const { store, ledger } = create(), before = ledger.snapshot()
    expect(() => new SqliteExecutionResourceLedger(store, capacity, new Map([['a', limits.get('a')!]]), baselines)).toThrow()
    expect(() => new SqliteExecutionResourceLedger(store, capacity, limits, baselines.slice(0, 1))).toThrow()
    expect(ledger.snapshot()).toEqual(before)
    expect(store.list('baseline')).toHaveLength(2)
  })
})
