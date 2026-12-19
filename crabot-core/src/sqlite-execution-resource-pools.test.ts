import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ExecutionPlatformState, readExecutionPlatformRecord } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import type { ExecutionPlatformStoreLimits } from './execution-platform-state-types.js'
import type { ExecutionResourcePoolBaseline, ExecutionWorkPoolLease } from './execution-resource-types.js'
import type { LinuxExecutionControlPoolSlot } from './execution-control-pool-types.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import { stageExecutionControlPoolCore } from './execution-control-pool-core-state.js'

// Real SQL and accounting; native ownership/exit are fixture seams, not OS lifecycle qualification.
const MiB = 1024 ** 2, vector = (memory: number, pids: number) => ({ memory_bytes: memory * MiB, pids })
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const instance = (n: number) => String(n).repeat(64)
const limits = new Map([[instance(1), vector(4096, 768)], [instance(2), vector(4096, 768)]])
const profile: ExecutionPlatformStoreLimits = { database_bytes: 65536, journal_bytes: 131072, record_bytes: 4096,
  records: 50, transaction_bytes: 32768, transaction_records: 20, cache_bytes: 8192, busy_ms: 20 }
const pool = (): ExecutionResourcePoolBaseline[] => [
  ...Array.from({ length: 3 }, (_, i) => ({ baseline_id: id(10 + i), pool_id: id(1), slot_id: i + 1, kind: 'control' as const,
    resources: vector(128, 4), commitment_resources: vector(896, 252) })),
  ...Array.from({ length: 4 }, (_, i) => ({ baseline_id: id(20 + i), pool_id: id(2), slot_id: i + 1, kind: 'work' as const,
    resources: vector(32, 2), commitment_resources: vector(1408, 224) })),
]
const binding = (n: number) => ({ boot_id: id(3), uid: 62000 + n, gid: 62000 + n, binding_sha256: instance(n) })
const work = (n = 1) => ({ ...binding(n), owner: { instance_id: instance(n), runtime_id: 'runtime-' + n }, domain_id: id(100 + n), execution_id: 'work' })
const control = (n = 1) => ({ ...binding(n), instance_id: instance(n), startup_id: id(200 + n) })
const directories: string[] = [], stores: ExecutionPlatformState[] = []
function controlSlot(baseline_id: string): LinuxExecutionControlPoolSlot {
  const baseline = pool().find(b => b.baseline_id === baseline_id)!
  const parent = 'crabot-pool-c' + baseline.slot_id + '.slice'
  return { baseline, parent: { parent, cgroup_path: '/crabot.slice/crabot-pool.slice/' + parent,
    memory_bytes: baseline.resources.memory_bytes, pids: baseline.resources.pids, nano_cpus: 500000000 },
    identity: { boot_id: id(3), cgroup_inode: String(100 + baseline.slot_id), invocation_id: String.fromCharCode(96 + baseline.slot_id).repeat(32) } }
}
function open(state: string, p: ExecutionPlatformStoreLimits, withCore = false) {
  const store = new ExecutionPlatformState(state, p, () => {}); stores.push(store)
  const stage = withCore ? (before: Parameters<typeof stageExecutionControlPoolCore>[3], after: Parameters<typeof stageExecutionControlPoolCore>[4]) =>
    stageExecutionControlPoolCore(store, controlSlot((after || before)!.baseline_id), '/opt/crabot/node', before, after) : undefined
  return { state, store, profile: p, ledger: new SqliteExecutionResourceLedger(store, vector(5120, 1024), limits, [], pool(), stage) }
}
function fixture(p = profile, withCore = false) {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-pool-sqlite-')))
  directories.push(state); fs.chmodSync(state, 0o700)
  ExecutionPlatformState.initialize(state, p, [
    ...[...limits].map(([instance_id, limit]) => ({ kind: 'instance' as const, key: instance_id, before: null, after: { instance_id, limit } })),
    ...pool().map(after => ({ kind: 'pool_baseline' as const, key: after.baseline_id, before: null, after })),
  ], () => {})
  return open(state, p, withCore)
}
function takeWork(f: ReturnType<typeof fixture>, n = 1) {
  const result = f.ledger.reserveWorkSlot(id(20), work(n))
  if (result.status !== 'reserved') throw new Error('Expected work')
  return result
}
afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) store.close()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})

describe.skipIf(process.platform === 'win32')('one Root SQLite transaction for pool occupancy and resources', () => {
  it('publishes a work lease and C only after the same transaction, then restores the exact unknown pair', () => {
    const f = fixture(), commit = f.store.commit.bind(f.store)
    vi.spyOn(f.store, 'commit').mockImplementation(changes => {
      expect(f.ledger.snapshot().leases).toEqual([]); expect(f.ledger.snapshot().commitments).toEqual([])
      expect(changes.map(row => row.kind).sort()).toEqual(['commitment', 'pool_lease'])
      commit(changes)
      expect(f.ledger.snapshot().leases).toEqual([]); expect(f.ledger.snapshot().commitments).toEqual([])
      expect(f.store.list('pool_lease')).toHaveLength(1); expect(f.store.list('commitment')).toHaveLength(1)
    })
    const call = takeWork(f)
    expect(f.store.commit).toHaveBeenCalledOnce(); vi.restoreAllMocks()
    f.ledger.commit(call.commitment)
    f.store.close()
    const restored = open(f.state, f.profile)
    expect(restored.ledger.snapshot().leases).toEqual([call.lease])
    expect(restored.ledger.snapshot().commitments).toEqual([{ ...call.commitment, state: 'unknown' }])
    expect(restored.ledger.used()).toEqual(vector(1920, 244))
    expect(() => restored.ledger.release(call.commitment, 'stopped')).toThrow(/lease/)
    expect(restored.ledger.releaseWorkSlot(call.lease, 'stopped')).toBe(true)
    expect(restored.store.list('pool_lease')).toEqual([]); expect(restored.store.list('commitment')).toEqual([])
    expect(restored.store.list('pool_baseline')).toHaveLength(7)
    const next = takeWork(restored, 2), before = restored.ledger.snapshot()
    expect(restored.ledger.releaseWorkSlot(call.lease, 'stopped')).toBe(false)
    expect(restored.ledger.snapshot()).toEqual(before)
    expect(next.lease.lease_id).not.toBe(call.lease.lease_id)
  })

  it('keeps control C in its own original startup lease, with no fake work owner or work commitment', () => {
    const f = fixture(), result = f.ledger.reserveControlSlot(id(10), control())
    if (result.status !== 'reserved') throw new Error('Expected control')
    f.ledger.commitControlSlot(result.lease)
    expect(f.store.list('commitment')).toEqual([])
    expect(f.store.read('pool_lease', result.lease.lease_id)).toEqual({ ...result.lease, state: 'committed' })
    expect(f.ledger.used(instance(1))).toEqual(vector(1024, 256))
    f.store.close()
    const restored = open(f.state, f.profile)
    expect(restored.ledger.snapshot().leases).toEqual([{ ...result.lease, state: 'unknown' }])
    expect(() => restored.ledger.releaseControlSlot(result.lease, 'not_dispatched')).toThrow()
    expect(restored.ledger.releaseControlSlot(result.lease, 'stopped')).toBe(true)
    expect(restored.ledger.used()).toEqual(vector(512, 20))
  })

  it('registers another instance without permanent B and without changing any existing lease', () => {
    const f = fixture(), original = takeWork(f), before = f.ledger.snapshot()
    const target = { instance_id: instance(3), limit: vector(4096, 768) }, intent = { version: 1 as const, uid: 62003,
      instance_id: target.instance_id, operation_id: id(301), binding_sha256: instance(3), profile_sha256: instance(4), phase: 'reserved' as const }
    expect(f.ledger.registerProvision(target, [], intent)).toEqual({ status: 'registered' })
    expect(f.store.read('instance', target.instance_id)).toEqual(target)
    expect(f.store.list('baseline')).toEqual([]); expect(f.store.list('pool_baseline')).toHaveLength(7)
    expect(f.ledger.snapshot()).toEqual(before)
    expect(f.store.read('pool_lease', original.lease.lease_id)).toEqual(original.lease)
  })

  it('rolls back both rows on storage exhaustion and stops the old writer before any further admission', () => {
    const f = fixture({ ...profile, records: 10, transaction_records: 10 }), before = f.ledger.snapshot()
    expect(() => takeWork(f)).toThrow('Execution state unavailable')
    expect(f.ledger.snapshot()).toEqual(before); expect(f.ledger.persistenceBlocked).toBe(true)
    expect(() => f.ledger.reserveControlSlot(id(10), control(2))).toThrow(/blocked/)
    f.store.close()
    const restored = open(f.state, f.profile)
    expect(restored.store.list('pool_lease')).toEqual([]); expect(restored.store.list('commitment')).toEqual([])
    expect(restored.ledger.used()).toEqual(vector(512, 20))
  })

  it.each(['reserve', 'return'] as const)('does not continue from stale memory after a committed %s loses its acknowledgement', phase => {
    const f = fixture(), call = phase === 'return' ? takeWork(f) : null
    if (call) f.ledger.commit(call.commitment)
    const before = f.ledger.snapshot(), commit = f.store.commit.bind(f.store)
    vi.spyOn(f.store, 'commit').mockImplementation(changes => { commit(changes); throw new Error('acknowledgement lost') })
    expect(() => call ? f.ledger.releaseWorkSlot(call.lease, 'stopped') : takeWork(f)).toThrow('acknowledgement lost')
    expect(f.ledger.snapshot()).toEqual(before); expect(f.ledger.persistenceBlocked).toBe(true)
    expect(() => f.ledger.reserveControlSlot(id(10), control(2))).toThrow(/blocked/)
    vi.restoreAllMocks(); f.store.close()
    const restored = open(f.state, f.profile)
    expect(restored.ledger.used()).toEqual(phase === 'return' ? vector(512, 20) : vector(1920, 244))
    if (phase === 'reserve') {
      const original = restored.store.list('pool_lease')[0] as ExecutionWorkPoolLease
      expect(restored.ledger.snapshot().commitments[0].state).toBe('unknown')
      expect(restored.ledger.reserveWorkSlot(id(20), work(2))).toEqual({ status: 'capacity_wait', scope: 'platform' })
      expect(readExecutionPlatformRecord(f.state, f.profile, 'pool_lease', original.lease_id)).toEqual(original)
    } else expect(restored.store.list('pool_lease')).toEqual([])
  })
})

describe.skipIf(process.platform === 'win32')('atomic original control lease and Core metadata publication', () => {
  function takeControl(f: ReturnType<typeof fixture>, n = 1) {
    const value = f.ledger.reserveControlSlot(id(10), control(n))
    if (value.status !== 'reserved') throw new Error('Expected original control')
    return value.lease
  }
  function starting(f: ReturnType<typeof fixture>, startup_id: string) {
    const original = f.store.read('core', id(10))!, slot = controlSlot(id(10))
    const parent = { ...slot.parent, memory_bytes: 1024 * MiB, pids: 256 }
    const next: LinuxExecutionManagedCoreRecord = { ...original, phase: 'starting', launch: { startup_id,
      unit: 'crabot-core-' + startup_id.replace(/-/g, '') + '.service', parent, parent_identity: slot.identity,
      limits: { memory_bytes: parent.memory_bytes, pids: parent.pids, nano_cpus: parent.nano_cpus } } }
    f.store.commit([{ kind: 'core', key: id(10), before: original, after: next }])
    return next
  }

  it('commits the initial Core and lease together before publishing occupancy in memory', () => {
    const f = fixture(profile, true), commit = f.store.commit.bind(f.store)
    vi.spyOn(f.store, 'commit').mockImplementation(changes => {
      expect(changes.map(row => row.kind).sort()).toEqual(['core', 'pool_lease'])
      expect(f.ledger.snapshot().leases).toEqual([])
      commit(changes)
      expect(f.store.read('core', id(10))).toMatchObject({ phase: 'idle', instance_id: instance(1), uid: 62001 })
      expect(f.store.list('pool_lease')).toHaveLength(1); expect(f.ledger.snapshot().leases).toEqual([])
    })
    const lease = takeControl(f)
    expect(f.ledger.snapshot().leases).toEqual([lease]); expect(f.store.commit).toHaveBeenCalledOnce()
  })

  it('retains C for a non-idle Core and rolls back a premature return', () => {
    const f = fixture(profile, true), lease = takeControl(f)
    f.ledger.commitControlSlot(lease); starting(f, lease.startup_id)
    f.ledger.markControlSlotUnknown(lease)
    const before = f.ledger.snapshot()
    expect(() => f.ledger.releaseControlSlot(lease, 'stopped')).toThrow('Original control Core is not settled')
    expect(f.ledger.snapshot()).toEqual(before); expect(f.ledger.persistenceBlocked).toBe(true)
    expect(f.store.read('pool_lease', lease.lease_id)).toMatchObject({ state: 'unknown' })
    expect(f.store.read('core', id(10))).toMatchObject({ phase: 'starting' })
    expect(f.ledger.used()).toEqual(vector(1408, 272))
  })

  it('requires the original Core startup before marking unknown and never adopts a different generation', () => {
    const f = fixture(profile, true), lease = takeControl(f)
    f.ledger.commitControlSlot(lease); starting(f, id(987))
    expect(() => f.ledger.markControlSlotUnknown(lease)).toThrow('Original control Core is not settled')
    expect(f.store.read('pool_lease', lease.lease_id)).toMatchObject({ state: 'committed' })
    expect(f.store.read('core', id(10))!.launch!.startup_id).toBe(id(987))
  })

  it('does not commit a lease while a Core startup was already recorded under a reserved charge', () => {
    const f = fixture(profile, true), lease = takeControl(f)
    starting(f, lease.startup_id)
    expect(() => f.ledger.commitControlSlot(lease)).toThrow('Original control Core is not settled')
    expect(f.store.read('pool_lease', lease.lease_id)).toMatchObject({ state: 'reserved' })
  })

  it('rebinds only an idle previous occupant in the new lease transaction and ignores old credit callbacks', () => {
    const f = fixture(profile, true), lease = takeControl(f)
    f.ledger.commitControlSlot(lease); f.ledger.markControlSlotUnknown(lease)
    expect(f.ledger.releaseControlSlot(lease, 'stopped')).toBe(true)
    const previous = f.store.read('core', id(10))!
    expect(previous).toMatchObject({ instance_id: instance(1), phase: 'idle' })
    const next = takeControl(f, 2)
    expect(f.store.read('core', id(10))).toMatchObject({ instance_id: instance(2), uid: 62002, phase: 'idle' })
    const held = f.ledger.snapshot()
    expect(f.ledger.releaseControlSlot(lease, 'stopped')).toBe(false)
    expect(f.ledger.snapshot()).toEqual(held); expect(f.store.read('pool_lease', next.lease_id)).toEqual(next)
  })

  it('leaves neither half published when the Core row would exceed the fixed store bound', () => {
    const f = fixture({ ...profile, records: 10, transaction_records: 10 }, true), before = f.ledger.snapshot()
    expect(() => takeControl(f)).toThrow('Execution state unavailable')
    expect(f.ledger.snapshot()).toEqual(before); expect(f.ledger.persistenceBlocked).toBe(true)
    f.store.close()
    const reopened = open(f.state, f.profile, true)
    expect(reopened.store.read('core', id(10))).toBeNull(); expect(reopened.store.list('pool_lease')).toEqual([])
  })

  it.each(['non-idle', 'unknown-field'] as const)('does not overwrite a previous %s Core with a new reservation', issue => {
    const f = fixture(profile, true), lease = takeControl(f)
    f.ledger.releaseControlSlot(lease, 'not_dispatched')
    if (issue === 'non-idle') starting(f, lease.startup_id)
    else {
      const core = f.store.read('core', id(10))!
      f.store.commit([{ kind: 'core', key: id(10), before: core, after: { ...core, command: 'not-a-Core-field' } as any }])
    }
    const previous = f.store.read('core', id(10))!, used = f.ledger.used()
    expect(() => takeControl(f, 2)).toThrow()
    expect(f.store.read('core', id(10))).toEqual(previous); expect(f.store.list('pool_lease')).toEqual([])
    expect(f.ledger.used()).toEqual(used)
  })

  it('holds an original lease with missing Core metadata rather than committing another startup', () => {
    const f = fixture(profile, true), lease = takeControl(f), core = f.store.read('core', id(10))!
    f.store.commit([{ kind: 'core', key: id(10), before: core, after: null }])
    expect(() => f.ledger.commitControlSlot(lease)).toThrow('Original control Core record is missing')
    expect(f.store.read('pool_lease', lease.lease_id)).toEqual(lease)
    expect(f.ledger.used()).toEqual(vector(1408, 272))
  })

  it('keeps a bad original Core and its unknown charge while a reopened writer admits a healthy sibling on another slot', () => {
    const f = fixture(profile, true), lease = takeControl(f), core = f.store.read('core', id(10))!
    f.ledger.commitControlSlot(lease)
    f.store.commit([{ kind: 'core', key: id(10), before: core, after: { ...core, command: 'bad-private-metadata' } as any }])
    f.store.close()
    const next = open(f.state, f.profile, true), before = next.store.read('core', id(10))
    expect(next.ledger.snapshot().leases).toEqual([{ ...lease, state: 'unknown' }])
    expect(next.ledger.reserveControlSlot(id(11), control(2)).status).toBe('reserved')
    expect(next.store.read('core', id(10))).toEqual(before)
    expect(next.store.read('core', id(11))).toMatchObject({ instance_id: instance(2), uid: 62002, phase: 'idle' })
    expect(next.ledger.used()).toEqual(vector(2304, 524)); expect(next.ledger.persistenceBlocked).toBe(false)
  })

  it('does not let a Core staging callback change the original resource lease being committed', () => {
    const f = fixture(), ledger = new SqliteExecutionResourceLedger(f.store, vector(5120, 1024), limits, [], pool(), (before, after) => {
      const core = stageExecutionControlPoolCore(f.store, controlSlot((after || before)!.baseline_id), '/opt/crabot/node', before, after)
      if (after) { after.uid = 62002; after.instance_id = instance(2) }
      return core
    })
    const result = ledger.reserveControlSlot(id(10), control())
    if (result.status !== 'reserved') throw new Error('Expected original lease')
    expect(f.store.read('pool_lease', result.lease.lease_id)).toEqual(result.lease)
    expect(result.lease.uid).toBe(62001)
    expect(f.store.read('core', id(10))).toMatchObject({ instance_id: instance(1), uid: 62001 })
  })

  it('rejects a native plan whose pool budget differs from the original SQL baseline before publishing either binding', () => {
    const f = fixture(), slot = controlSlot(id(10)); slot.baseline.commitment_resources.memory_bytes++
    const ledger = new SqliteExecutionResourceLedger(f.store, vector(5120, 1024), limits, [], pool(), (before, after) =>
      stageExecutionControlPoolCore(f.store, slot, '/opt/crabot/node', before, after))
    expect(() => ledger.reserveControlSlot(id(10), control())).toThrow('Original control pool baseline differs')
    expect(ledger.snapshot().leases).toEqual([]); expect(ledger.used()).toEqual(vector(512, 20))
    expect(f.store.list('pool_lease')).toEqual([]); expect(f.store.read('core', id(10))).toBeNull()
  })

  it('reopens the exact Core/unknown lease pair after the real transaction commits but loses its acknowledgement', () => {
    const f = fixture(profile, true), commit = f.store.commit.bind(f.store)
    vi.spyOn(f.store, 'commit').mockImplementation(changes => { commit(changes); throw new Error('acknowledgement lost') })
    expect(() => takeControl(f)).toThrow('acknowledgement lost')
    expect(f.ledger.snapshot().leases).toEqual([]); expect(f.ledger.persistenceBlocked).toBe(true)
    vi.restoreAllMocks(); f.store.close()
    const next = open(f.state, f.profile, true), original = next.store.list('pool_lease')[0]
    expect(next.ledger.snapshot().leases).toEqual([{ ...original, state: 'unknown' }])
    expect(next.store.read('core', id(10))).toMatchObject({ phase: 'idle', instance_id: instance(1), uid: 62001 })
    expect(next.ledger.used()).toEqual(vector(1408, 272))
  })
})
