import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'
import { SqliteExecutionRecordJournal } from './sqlite-execution-record-journal.js'
import { LinuxExecutionSlots } from './execution-linux-slots.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { LinuxExecutionResourceSlot } from './execution-opensandbox-types.js'
import type { ExecutionPlatformStoreLimits } from './execution-platform-state-types.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'

const profile: ExecutionPlatformStoreLimits = { database_bytes: 262144, journal_bytes: 524288, record_bytes: 16384,
  records: 100, transaction_bytes: 65536, transaction_records: 20, cache_bytes: 8192, busy_ms: 20 }
const directories: string[] = [], stores: ExecutionPlatformState[] = []
afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const state of directories.splice(0)) fs.rmSync(state, { recursive: true, force: true })
})
function fixture() {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-sqlite-domains-')))
  directories.push(state);fs.chmodSync(state, 0o700)
  const capacity = { memory_bytes: 1000, pids: 20 }, limits = new Map(['a', 'b'].map(id => [id, { memory_bytes: 700, pids: 10 }]))
  const baselines = ['a', 'b'].map(instance_id => ({ baseline_id: 'slot-' + instance_id, instance_id, resources: { memory_bytes: 100, pids: 2 } }))
  const configuration = baselines.map((base, index) => ({ baseline_id: base.baseline_id, instance_id: base.instance_id,
    parent: { parent: 'crabot-' + base.instance_id + '.slice', cgroup_path: '/crabot.slice/crabot-' + base.instance_id + '.slice', ...base.resources, nano_cpus: 250000000 },
    identity: { boot_id: 'b0000000-0000-4000-8000-000000000001', cgroup_inode: String(index + 101), invocation_id: base.instance_id.repeat(32) } }))
  const core = (id: string): LinuxExecutionManagedCoreRecord => ({ version: 1, baseline_id: 'core-' + id, instance_id: id, uid: id === 'a' ? 62001 : 62002,
    phase: 'idle', launch: null, birth: null })
  ExecutionPlatformState.initialize(state, profile, [
    ...[...limits].map(([instance_id, limit]) => ({ kind: 'instance' as const, key: instance_id, before: null, after: { instance_id, limit } })),
    ...baselines.map(after => ({ kind: 'baseline' as const, key: after.baseline_id, before: null, after })),
    ...configuration.map(slot => ({ kind: 'work_slot' as const, key: slot.baseline_id, before: null, after: { ...slot, lease: null } })),
    ...['a', 'b'].map(id => ({ kind: 'core' as const, key: 'core-' + id, before: null, after: core(id) })),
  ], () => {})
  const store = new ExecutionPlatformState(state, profile, () => {});stores.push(store)
  const ledger = new SqliteExecutionResourceLedger(store, capacity, limits, baselines)
  const domains = new SqliteExecutionDomainRegistry(store, ledger), slots = new LinuxExecutionSlots(state, ledger, configuration, 65536, store)
  const create = (instance_id = 'a') => {
    const held = ledger.reserve({ instance_id, runtime_id: 'runtime-' + instance_id }, 'task', { memory_bytes: 200, pids: 3 })
    if (held.status !== 'reserved') throw new Error('Expected task capacity')
    const record = domains.register(held.commitment);ledger.commit(held.commitment)
    return record
  }
  const proof = (slot: LinuxExecutionResourceSlot) => ({ baseline_id: slot.baseline_id, lease_id: slot.lease!.lease_id,
    identity: slot.identity, limit: { memory_bytes: slot.parent.memory_bytes, pids: slot.parent.pids }, memory_current_bytes: 8 })
  const stopped = (record: ExecutionDomainRecord, slot: LinuxExecutionResourceSlot) => ({ ...record, state: 'stopped' as const,
    creation_settled: true, ownership_verified: true, isolation_verified: false, resource_limits_verified: false, resources_reclaimed: true, resource_floor: proof(slot) })
  return { state, store, capacity, limits, baselines, configuration, ledger, domains, slots, create, proof, stopped, core }
}

describe.skipIf(process.platform === 'win32')('SQLite domain and fixed-slot ownership', () => {
  it('seals A, persists its terminal state and returns only A increment while B retains its exact domain and lease', () => {
    const f = fixture(), a = f.create(), b = f.create('b'), sa = f.slots.claim(a)!, sb = f.slots.claim(b)!
    const bRow = f.store.read('domain', b.domain_id), bSlot = f.store.read('work_slot', sb.baseline_id)
    f.slots.reclaim(a, sa.lease!.lease_id);f.slots.seal(a, f.proof(sa))
    expect(() => f.slots.complete({ ...a, state: 'stopped' }, sa.lease!.lease_id)).toThrow()
    const stopped = f.domains.confirmStopped(f.stopped(a, sa))
    expect(f.slots.complete(stopped, sa.lease!.lease_id)).toBe(true)
    expect(f.slots.complete(stopped, sa.lease!.lease_id)).toBe(false)
    expect(f.ledger.used()).toEqual({ memory_bytes: 400, pids: 7 })
    expect(f.store.read('commitment', a.commitment_id)).toBeNull()
    expect(f.store.read('domain', a.domain_id)?.state).toBe('stopped')
    expect(f.store.read('domain', b.domain_id)).toEqual(bRow)
    expect(f.store.read('work_slot', sb.baseline_id)).toEqual(bSlot)
    expect(fs.readdirSync(f.state)).toEqual(['execution-state.sqlite'])
  })

  it.each(['claim', 'reclaim', 'seal', 'complete'] as const)('keeps the original in-memory lease when %s cannot persist', operation => {
    const f = fixture(), a = f.create(), b = f.create('b')
    f.slots.claim(b)
    let sa: LinuxExecutionResourceSlot | null = null, target = a
    if (operation !== 'claim') sa = f.slots.claim(a)!
    if (operation === 'seal' || operation === 'complete') f.slots.reclaim(a, sa!.lease!.lease_id)
    if (operation === 'complete') { f.slots.seal(a, f.proof(sa!));target = f.domains.confirmStopped(f.stopped(a, sa!)) }
    const oldSlots = f.slots.snapshot(), balance = f.ledger.used()
    fs.chmodSync(path.join(f.state, 'execution-state.sqlite'), 0o644)
    const execute = () => operation === 'claim' ? f.slots.claim(a) : operation === 'reclaim' ? f.slots.reclaim(a, sa!.lease!.lease_id)
      : operation === 'seal' ? f.slots.seal(a, f.proof(sa!)) : f.slots.complete(target, sa!.lease!.lease_id)
    expect(execute).toThrow('SERVICE_UNAVAILABLE')
    expect(f.slots.snapshot()).toEqual(oldSlots)
    expect(f.ledger.used()).toEqual(balance)
    fs.chmodSync(path.join(f.state, 'execution-state.sqlite'), 0o600)
  })

  it('does not publish stopped or return A capacity when the original domain cannot persist', () => {
    const f = fixture(), a = f.create(), b = f.create('b'), before = f.domains.snapshot(), balance = f.ledger.used()
    fs.chmodSync(path.join(f.state, 'execution-state.sqlite'), 0o644)
    expect(() => f.domains.confirmStopped({ ...a, state: 'stopped', creation_settled: true, ownership_verified: true,
      isolation_verified: false, resource_limits_verified: false, resources_reclaimed: true, resource_floor: null })).toThrow('admission is blocked')
    expect(f.domains.snapshot()).toEqual(before)
    expect(f.ledger.used()).toEqual(balance)
    expect(f.domains.snapshot().domains.find(item => item.domain_id === b.domain_id)).toEqual(b)
    fs.chmodSync(path.join(f.state, 'execution-state.sqlite'), 0o600)
  })

  it('recovers unknown original leases and changes only A row without normalizing B from its in-memory projection', () => {
    const f = fixture(), a = f.create(), b = f.create('b'), sa = f.slots.claim(a)!, sb = f.slots.claim(b)!
    const bDomain = f.store.read('domain', b.domain_id), bSlot = f.store.read('work_slot', sb.baseline_id)
    const ledger = new SqliteExecutionResourceLedger(f.store, f.capacity, f.limits, f.baselines)
    const domains = new SqliteExecutionDomainRegistry(f.store, ledger), slots = new LinuxExecutionSlots(f.state, ledger, f.configuration, 65536, f.store)
    expect(slots.lookup(a)?.lease).toMatchObject({ lease_id: sa.lease!.lease_id, state: 'unknown' })
    expect(domains.snapshot().domains.every(item => item.state === 'unknown')).toBe(true)
    domains.requestStop(a);slots.reclaim(a, sa.lease!.lease_id)
    expect(f.store.read('domain', b.domain_id)).toEqual(bDomain)
    expect(f.store.read('work_slot', sb.baseline_id)).toEqual(bSlot)
    expect(ledger.used()).toEqual({ memory_bytes: 600, pids: 10 })
  })

  it('never initializes missing Core rows and rejects a stale writer without replacing the original B record', () => {
    const f = fixture(), first = new SqliteExecutionRecordJournal(f.store, 'core', 'core-a'), old = new SqliteExecutionRecordJournal(f.store, 'core', 'core-a')
    expect(() => new SqliteExecutionRecordJournal(f.store, 'core', 'missing')).toThrow('record is missing')
    first.write({ ...f.core('a'), phase: 'starting', launch: {
      startup_id: 'd0000000-0000-4000-8000-000000000001', unit: 'crabot-core-d0000000000040008000000000000001.service',
      parent: f.configuration[0].parent, parent_identity: f.configuration[0].identity,
      limits: { memory_bytes: 100, pids: 2, nano_cpus: 250000000 },
    } })
    expect(f.store.read('core', 'core-b')).toEqual(f.core('b'))
    expect(() => old.write(f.core('a'))).toThrow('Execution state unavailable')
  })
})
