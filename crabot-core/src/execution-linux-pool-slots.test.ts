import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'
import { stageExecutionWorkPoolDomain } from './execution-work-pool-domain-state.js'
import { LinuxExecutionSlots } from './execution-linux-slots.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionDomainRecord, ExecutionResourceFloorEvidence } from './execution-domain-types.js'

// Actual SQL, original pool lease and mutable work records. Native floor/exit proof is a seam, not an OS acceptance.
const directories: string[] = [], stores: ExecutionPlatformState[] = []
const mib = 1048576, uuid = (n: number) => '20000000-0000-4000-8000-' + String(n).padStart(12, '0')
const owner = (n = 1) => ({ instance_id: String(n).repeat(64), runtime_id: 'runtime-' + n })
const physical = (n: number): LinuxExecutionResourcePoolSlot => ({ baseline: { baseline_id: uuid(10 + n), pool_id: uuid(1), kind: 'work', slot_id: n,
  resources: { memory_bytes: 32 * mib, pids: 2 }, commitment_resources: { memory_bytes: 64 * mib, pids: 16 } },
  parent: { parent: 'crabot-w' + n + '.slice', cgroup_path: '/crabot.slice/crabot-w' + n + '.slice', memory_bytes: 32 * mib, pids: 2, nano_cpus: 1000000000 },
  identity: { boot_id: uuid(2), cgroup_inode: String(n), invocation_id: 'b'.repeat(32) } })
const stopped = (r: ExecutionDomainRecord) => ({ ...r, state: 'stopped' as const, creation_settled: true, ownership_verified: true,
  isolation_verified: false, resource_limits_verified: false, resources_reclaimed: true, resource_floor: null })
afterEach(() => {
  vi.restoreAllMocks()
  for (const s of stores.splice(0)) s.close()
  for (const d of directories.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-pool-work-slot-')))
  directories.push(directory);fs.chmodSync(directory, 0o700)
  const profile = { database_bytes: 131072, journal_bytes: 262144, record_bytes: 8192, records: 100,
    transaction_bytes: 65536, transaction_records: 20, cache_bytes: 8192, busy_ms: 20 }
  const fixed = [physical(1), physical(2)], limits = new Map([1, 2].map(n => [owner(n).instance_id, { memory_bytes: 512 * mib, pids: 128 }]))
  ExecutionPlatformState.initialize(directory, profile, [
    ...[...limits].map(([instance_id, limit]) => ({ kind: 'instance' as const, key: instance_id, before: null, after: { instance_id, limit } })),
    ...fixed.flatMap(slot => [{ kind: 'pool_baseline' as const, key: slot.baseline.baseline_id, before: null, after: slot.baseline },
      { kind: 'pool_slot' as const, key: slot.baseline.baseline_id, before: null, after: slot }]),
  ], () => {})
  const open = (boot = uuid(2), withheld?: ReadonlySet<string>) => {
    const store = new ExecutionPlatformState(directory, profile, () => {});stores.push(store)
    const ledger = new SqliteExecutionResourceLedger(store, { memory_bytes: 512 * mib, pids: 128 }, limits, [], fixed.map(s => s.baseline), undefined,
      (before, after, commitment) => stageExecutionWorkPoolDomain(store, fixed.find(s => s.baseline.baseline_id === (after || before)!.baseline_id)!, before, after, commitment))
    const domains = new SqliteExecutionDomainRegistry(store, ledger)
    const slots = new LinuxExecutionSlots(directory, ledger, [], 32768, store, boot, withheld, fixed)
    return { store, ledger, domains, slots }
  }
  const take = (f: ReturnType<typeof open>, n = 1, position = n) => {
    const r = f.ledger.reserveWorkSlot(physical(position).baseline.baseline_id, { owner: owner(n), uid: 62000 + n, gid: 62000 + n,
      binding_sha256: String(n).repeat(64), boot_id: uuid(2), domain_id: randomUUID(), execution_id: 'work-' + randomUUID() })
    if (r.status !== 'reserved') throw new Error('Expected original work lease')
    const record = f.domains.register(r.commitment);f.ledger.commit(r.commitment)
    return { ...r, record }
  }
  const floor = (r: ReturnType<typeof take>, position = 1): ExecutionResourceFloorEvidence => ({ baseline_id: physical(position).baseline.baseline_id,
    lease_id: r.lease.lease_id, identity: physical(position).identity, limit: physical(position).baseline.resources, memory_current_bytes: 0 })
  return { ...open(), open, take, floor, fixed, directory }
}

describe.skipIf(process.platform === 'win32')('platform work slot metadata without synthetic instance B', () => {
  it('keeps unused Native slots independent of any business instance or work record', () => {
    const f = fixture()
    expect(f.slots.poolSlots()).toEqual(f.fixed);expect(f.slots.snapshot().slots).toEqual([])
    expect(f.slots.availablePoolSlots()).toHaveLength(2);expect(f.store.list('work_slot')).toEqual([])
    expect(f.ledger.getBaseline(f.fixed[0].baseline.baseline_id)).toBeNull()
    expect(f.ledger.used()).toEqual({ memory_bytes: 64 * mib, pids: 4 })
    expect(f.ledger.used(owner().instance_id)).toEqual({ memory_bytes: 0, pids: 0 })
  })

  it('resolves the original committed assignment without a write, then claims its same lease generation', () => {
    const f = fixture(), r = f.take(f), before = fs.readFileSync(path.join(f.directory, 'execution-state.sqlite'))
    const view = f.slots.poolAllocation(r.record)
    expect(view).toMatchObject({ baseline_id: r.lease.baseline_id, instance_id: owner().instance_id, lease: null })
    expect(fs.readFileSync(path.join(f.directory, 'execution-state.sqlite'))).toEqual(before)
    const claimed = f.slots.claim(r.record)!
    expect(claimed.lease).toMatchObject({ lease_id: r.lease.lease_id, domain_id: r.lease.domain_id, owner: owner(), state: 'assigned' })
    expect(f.slots.availablePoolSlots().map(s => s.baseline.baseline_id)).toEqual([physical(2).baseline.baseline_id])
  })

  it('denies an uncommitted, wrong-domain or different physical assignment', () => {
    const f = fixture(), r = f.take(f)
    expect(() => f.slots.poolAllocation({ ...r.record, domain_id: randomUUID() })).toThrow('NOT_READY')
    expect(() => f.slots.claim(r.record, physical(2).baseline.baseline_id)).toThrow('UNAUTHORIZED')
    f.ledger.markUnknown(r.commitment)
    expect(() => f.slots.poolAllocation(r.record)).toThrow('NOT_READY')
    expect(f.store.list('work_slot')).toEqual([])
  })

  it('holds the old work record after C returns, and only after complete rebinds the original Native parent to another UID', () => {
    const f = fixture(), first = f.take(f), claimed = f.slots.claim(first.record)!
    f.slots.reclaim(first.record, first.lease.lease_id);f.slots.seal(first.record, f.floor(first))
    const done = f.domains.confirmStopped(stopped(first.record))
    expect(f.ledger.snapshot().leases).toEqual([])
    expect(f.slots.availablePoolSlots().map(s => s.baseline.baseline_id)).not.toContain(first.lease.baseline_id)
    expect(f.slots.complete(done, first.lease.lease_id)).toBe(true)
    const next = f.take(f, 2, 1), replacement = f.slots.claim(next.record)!
    expect(replacement.instance_id).toBe(owner(2).instance_id);expect(replacement.identity).toEqual(claimed.identity)
    expect(replacement.lease?.lease_id).toBe(next.lease.lease_id);expect(replacement.lease?.lease_id).not.toBe(first.lease.lease_id)
    const row = f.store.read('work_slot', first.lease.baseline_id)
    expect(() => f.slots.reclaim(first.record, first.lease.lease_id)).toThrow()
    expect(() => f.slots.seal(next.record, f.floor(first))).toThrow()
    expect(f.slots.complete(done, first.lease.lease_id)).toBe(false)
    expect(f.store.read('work_slot', first.lease.baseline_id)).toEqual(row)
    expect(f.ledger.snapshot().leases[0]).toMatchObject({ uid: 62002, lease_id: next.lease.lease_id })
  })

  it('does not complete before original C and pool occupancy have actually returned', () => {
    const f = fixture(), r = f.take(f);f.slots.claim(r.record)
    f.slots.reclaim(r.record, r.lease.lease_id);f.slots.seal(r.record, f.floor(r))
    expect(() => f.slots.complete({ ...r.record, state: 'stopped' }, r.lease.lease_id)).toThrow('OUTCOME_UNKNOWN')
    expect(f.slots.lookup(r.record)?.lease?.lease_id).toBe(r.lease.lease_id)
  })

  it('restores the exact charged lease and actual work row as unknown after lost work-row confirmation', () => {
    const f = fixture(), r = f.take(f), commit = f.store.commit.bind(f.store)
    vi.spyOn(f.store, 'commit').mockImplementation(changes => { commit(changes);if (changes.some(c => c.kind === 'work_slot')) throw new Error('controlled work row acknowledgment loss') })
    expect(() => f.slots.claim(r.record)).toThrow('SERVICE_UNAVAILABLE');expect(f.slots.snapshot().slots).toEqual([])
    f.store.close();const restored = f.open()
    expect(restored.slots.lookup(r.record)?.lease).toMatchObject({ lease_id: r.lease.lease_id, state: 'unknown' })
    expect(restored.ledger.snapshot().commitments[0].state).toBe('unknown')
    expect(() => restored.slots.poolAllocation(r.record)).toThrow('NOT_READY')
    expect(restored.slots.availablePoolSlots()).toHaveLength(1)
  })

  it('preserves returned sealed metadata across restart until exact completion', () => {
    const f = fixture(), r = f.take(f);f.slots.claim(r.record)
    f.slots.reclaim(r.record, r.lease.lease_id);f.slots.seal(r.record, f.floor(r))
    const done = f.domains.confirmStopped(stopped(r.record));f.store.close()
    const restored = f.open()
    expect(restored.slots.lookup(done)?.lease?.state).toBe('unknown')
    restored.slots.reclaim(done, r.lease.lease_id);restored.slots.seal(done, f.floor(r))
    expect(restored.slots.complete(done, r.lease.lease_id)).toBe(true)
    expect(restored.slots.availablePoolSlots()).toHaveLength(2)
  })

  it('never lets stale sealed metadata mutate a foreign replacement pool lease', () => {
    const f = fixture(), r = f.take(f);f.slots.claim(r.record)
    f.slots.reclaim(r.record, r.lease.lease_id);f.slots.seal(r.record, f.floor(r))
    const done = f.domains.confirmStopped(stopped(r.record))
    // Fault seam: bypass the occupancy selector to simulate another writer. Not a valid Native reuse proof.
    const next = f.take(f, 2, 1), row = f.store.read('work_slot', r.lease.baseline_id)
    expect(() => f.slots.reclaim(done, r.lease.lease_id)).toThrow()
    expect(() => f.slots.complete(done, r.lease.lease_id)).toThrow()
    expect(() => f.slots.claim(next.record)).toThrow('OUTCOME_UNKNOWN')
    expect(f.store.read('work_slot', r.lease.baseline_id)).toEqual(row)
  })

  it('keeps prior boot positions out of new admission and withheld work charged', () => {
    const f = fixture(), r = f.take(f);f.slots.claim(r.record);f.store.close()
    const nextBoot = f.open(uuid(3))
    expect(nextBoot.slots.snapshot().slots).toEqual([]);expect(nextBoot.slots.availablePoolSlots()).toEqual([])
    expect(nextBoot.ledger.snapshot().leases).toHaveLength(1);nextBoot.store.close()
    const withheld = f.open(uuid(2), new Set([owner().instance_id]))
    expect(withheld.slots.lookup(r.record)).toBeNull();expect(withheld.slots.availablePoolSlots()).toHaveLength(1)
    expect(withheld.ledger.snapshot().commitments).toHaveLength(1)
  })

  it('refuses the permanent-instance provisioner in pool mode', () => {
    const f = fixture()
    expect(() => f.slots.stageProvision([])).toThrow('NOT_READY')
  })
})
