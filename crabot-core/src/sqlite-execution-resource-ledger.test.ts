import { afterEach, describe, expect, it } from 'vitest'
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
  for (const store of stores.splice(0)) store.close()
  for (const state of directories.splice(0)) fs.rmSync(state, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('SQLite resource accounting before publication', () => {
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
