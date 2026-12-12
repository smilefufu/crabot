import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState, type ExecutionPlatformStateChange } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'
import { stageExecutionWorkPoolDomain } from './execution-work-pool-domain-state.js'
import { ExecutionResourceAdmission } from './execution-resource-admission.js'
import { ExecutionDomainCoordinator } from './execution-domain-coordinator.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionPlatformStoreLimits } from './execution-platform-state-types.js'
import type { ExecutionWorkPoolLease } from './execution-resource-types.js'
import type { ExecutionControlContext } from './execution-control-dispatch.js'
import type { ExecutionControlCreateRequest } from './execution-control-types.js'

// Actual SQLite/ledger/domain/admission. Native execution and trusted exit proof are seams here.
const directories: string[] = [], stores: ExecutionPlatformState[] = [], admissions: ExecutionResourceAdmission[] = []
const uuid = (n: number) => '10000000-0000-4000-8000-' + String(n).padStart(12, '0')
const owner = (n = 1) => ({ instance_id: String(n).repeat(64), runtime_id: 'runtime-' + n })
const vector = { memory_bytes: 1408 * 1048576, pids: 224 }
const profile: ExecutionPlatformStoreLimits = { database_bytes: 131072, journal_bytes: 262144, record_bytes: 8192, records: 100,
  transaction_bytes: 65536, transaction_records: 20, cache_bytes: 8192, busy_ms: 20 }
const physical = (n: number): LinuxExecutionResourcePoolSlot => ({ baseline: { baseline_id: uuid(10 + n), pool_id: uuid(1), kind: 'work', slot_id: n,
  resources: { memory_bytes: 32 * 1048576, pids: 2 }, commitment_resources: { ...vector } },
  parent: { parent: 'crabot-work' + n + '.slice', cgroup_path: '/crabot.slice/crabot-work' + n + '.slice', memory_bytes: 32 * 1048576, pids: 2, nano_cpus: 2000000000 },
  identity: { boot_id: uuid(2), cgroup_inode: String(n), invocation_id: 'a'.repeat(32) } })
afterEach(() => {
  vi.restoreAllMocks()
  for (const a of admissions.splice(0)) a.close()
  for (const s of stores.splice(0)) s.close()
  for (const d of directories.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})
function fixture(p = profile, staged = true) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-work-domain-')))
  directories.push(directory);fs.chmodSync(directory, 0o700)
  const slots = [physical(1), physical(2)], limits = new Map([1, 2].map(n => [owner(n).instance_id, { memory_bytes: 4096 * 1048576, pids: 768 }]))
  const initial: ExecutionPlatformStateChange[] = [
    ...[...limits].map(([instance_id, limit]) => ({ kind: 'instance' as const, key: instance_id, before: null, after: { instance_id, limit } })),
    ...slots.flatMap(slot => [{ kind: 'pool_baseline' as const, key: slot.baseline.baseline_id, before: null, after: slot.baseline },
      { kind: 'pool_slot' as const, key: slot.baseline.baseline_id, before: null, after: slot }]),
  ]
  ExecutionPlatformState.initialize(directory, p, initial.length <= p.transaction_records ? initial : [], () => {})
  if (initial.length > p.transaction_records) {
    const setup = new ExecutionPlatformState(directory, p, () => {})
    try { for (let i = 0; i < initial.length; i += p.transaction_records) setup.commit(initial.slice(i, i + p.transaction_records)) }
    finally { setup.close() }
  }
  const open = () => {
    const store = new ExecutionPlatformState(directory, p, () => {});stores.push(store)
    const ledger = new SqliteExecutionResourceLedger(store, { memory_bytes: 5120 * 1048576, pids: 1024 }, limits, [], slots.map(s => s.baseline), undefined,
      staged ? (before, after, commitment) => stageExecutionWorkPoolDomain(store, slots.find(s => s.baseline.baseline_id === (after || before)!.baseline_id)!, before, after, commitment) : undefined)
    const domains = new SqliteExecutionDomainRegistry(store, ledger)
    return { store, ledger, domains }
  }
  const claim = (n = 1, execution = 'work') => ({ owner: owner(n), uid: 62000 + n, gid: 62000 + n,
    binding_sha256: String(n).repeat(64), boot_id: uuid(2), domain_id: randomUUID(), execution_id: execution })
  const take = (f: ReturnType<typeof open>, n = 1, slot = n, execution = 'work') => {
    const result = f.ledger.reserveWorkSlot(physical(slot).baseline.baseline_id, claim(n, execution))
    if (result.status !== 'reserved') throw new Error('Expected work reservation')
    return result
  }
  return { ...open(), open, take, slots, directory }
}
const stopped = (record: ExecutionDomainRecord) => ({ ...record, state: 'stopped' as const, creation_settled: true,
  ownership_verified: true, isolation_verified: false, resource_limits_verified: false, resources_reclaimed: true, resource_floor: null })

describe.skipIf(process.platform === 'win32')('original work lease/C/domain transaction', () => {
  it('accepts a complete pool floor only through the original held work lease, without an instance B', () => {
    const f = fixture(), r = f.take(f), record = f.domains.register(r.commitment);f.ledger.commit(r.commitment)
    const resource_floor = { baseline_id: r.lease.baseline_id, lease_id: r.lease.lease_id, identity: physical(1).identity,
      limit: physical(1).baseline.resources, memory_current_bytes: 0 }
    expect(f.ledger.getBaseline(resource_floor.baseline_id)).toBeNull()
    expect(f.domains.confirmStopped({ ...stopped(record), resource_floor }).state).toBe('stopped')
    expect(f.ledger.snapshot().leases).toEqual([]);expect(f.ledger.snapshot().commitments).toEqual([])
    expect(() => f.domains.confirmStopped({ ...stopped(record), resource_floor })).toThrow('Invalid resource floor owner')
    expect(f.domains.confirmStopped(stopped(record)).state).toBe('stopped')
  })

  it.each(['lease', 'baseline', 'boot', 'limit', 'other_owner'] as const)('rejects pool floor from %s without returning any C', issue => {
    const f = fixture(), r = f.take(f), record = f.domains.register(r.commitment);f.ledger.commit(r.commitment)
    const resource_floor = { baseline_id: r.lease.baseline_id, lease_id: r.lease.lease_id, identity: physical(1).identity,
      limit: physical(1).baseline.resources, memory_current_bytes: 0 }
    if (issue === 'lease') resource_floor.lease_id = randomUUID()
    if (issue === 'baseline') resource_floor.baseline_id = physical(2).baseline.baseline_id
    if (issue === 'boot') resource_floor.identity = { ...resource_floor.identity, boot_id: uuid(3) }
    if (issue === 'limit') resource_floor.limit = { ...resource_floor.limit, pids: 3 }
    const target = issue === 'other_owner' ? f.domains.register(f.take(f, 2).commitment) : record
    expect(() => f.domains.confirmStopped({ ...stopped(target), resource_floor })).toThrow()
    expect(f.ledger.snapshot().leases).toHaveLength(issue === 'other_owner' ? 2 : 1)
    expect(f.store.read('domain', target.domain_id)?.state).toBe('preparing')
  })

  it('publishes exactly three SQL rows before queue/domain memory and preserves the lease domain number', () => {
    const f = fixture(), commit = f.store.commit.bind(f.store)
    vi.spyOn(f.store, 'commit').mockImplementation(changes => {
      expect(changes.map(c => c.kind).sort()).toEqual(['commitment', 'domain', 'pool_lease'])
      expect(f.ledger.snapshot().leases).toEqual([]);expect(f.domains.snapshot().domains).toEqual([])
      commit(changes)
      expect(f.ledger.snapshot().leases).toEqual([]);expect(f.store.list('domain')).toHaveLength(1)
    })
    const r = f.take(f);vi.restoreAllMocks()
    const sql = fs.readFileSync(path.join(f.directory, 'execution-state.sqlite'))
    const record = f.domains.register(r.commitment)
    expect(record.domain_id).toBe(r.lease.domain_id);expect(record.owner).toEqual(owner())
    expect(fs.readFileSync(path.join(f.directory, 'execution-state.sqlite'))).toEqual(sql)
    expect(f.store.list('domain')).toHaveLength(1)
  })

  it('does not register a second domain when the atomic stage was omitted', () => {
    const f = fixture(profile, false), r = f.take(f), sql = fs.readFileSync(path.join(f.directory, 'execution-state.sqlite'))
    expect(() => f.domains.register(r.commitment)).toThrow()
    expect(f.store.list('domain')).toEqual([]);expect(f.ledger.snapshot().leases).toHaveLength(1)
    expect(fs.readFileSync(path.join(f.directory, 'execution-state.sqlite'))).toEqual(sql)
  })

  it('rolls back all three rows when their transaction exceeds its fixed bound', () => {
    const f = fixture({ ...profile, transaction_records: 2 })
    expect(() => f.take(f)).toThrow()
    expect(f.ledger.snapshot().leases).toEqual([]);expect(f.ledger.snapshot().commitments).toEqual([])
    f.store.close();const restored = f.open()
    expect(restored.store.list('domain')).toEqual([]);expect(restored.store.list('pool_lease')).toEqual([])
  })

  it('recovers all original identities from SQL after the commit acknowledgment is lost', () => {
    const f = fixture(), commit = f.store.commit.bind(f.store)
    vi.spyOn(f.store, 'commit').mockImplementation(changes => { commit(changes);throw new Error('controlled commit acknowledgment loss') })
    expect(() => f.take(f)).toThrow();expect(f.ledger.snapshot().leases).toEqual([])
    f.store.close();const restored = f.open(), lease = restored.ledger.snapshot().leases[0] as ExecutionWorkPoolLease
    const record = restored.domains.snapshot().domains[0]
    expect(record).toMatchObject({ domain_id: lease.domain_id, commitment_id: lease.commitment_id, owner: lease.owner, execution_id: lease.execution_id, state: 'unknown' })
    expect(restored.ledger.snapshot().commitments[0]).toMatchObject({ commitment_id: lease.commitment_id, state: 'unknown' })
    expect(() => restored.domains.register(restored.ledger.snapshot().commitments[0])).toThrow()
    expect(restored.store.list('domain')).toHaveLength(1)
  })

  it('requires original stopped metadata before returning the lease and C in one guarded transaction', () => {
    const f = fixture(), r = f.take(f), record = f.domains.register(r.commitment)
    f.ledger.commit(r.commitment)
    expect(() => f.ledger.releaseWorkSlot(r.lease, 'stopped')).toThrow()
    f.store.close();const restored = f.open(), lease = restored.ledger.snapshot().leases[0] as ExecutionWorkPoolLease
    const original = restored.domains.snapshot().domains[0], writes: string[][] = [], commit = restored.store.commit.bind(restored.store)
    vi.spyOn(restored.store, 'commit').mockImplementation(changes => { writes.push(changes.map(c => c.kind));commit(changes) })
    expect(restored.domains.confirmStopped(stopped(original)).state).toBe('stopped')
    expect(writes).toEqual([['domain'], ['pool_lease', 'commitment', 'domain']])
    expect(restored.ledger.snapshot().leases).toEqual([]);expect(restored.ledger.snapshot().commitments).toEqual([])
    expect(restored.store.read('domain', record.domain_id)?.state).toBe('stopped')
  })

  it('does not let a late stopped confirmation release another UID on the reused position', () => {
    const f = fixture(), r = f.take(f), record = f.domains.register(r.commitment)
    f.domains.confirmStopped(stopped(record))
    const next = f.take(f, 2, 1), replacement = f.domains.register(next.commitment), used = f.ledger.used()
    expect(f.domains.confirmStopped(stopped(record)).domain_id).toBe(record.domain_id)
    expect(f.ledger.used()).toEqual(used);expect(f.ledger.snapshot().leases[0]).toMatchObject({ lease_id: next.lease.lease_id, owner: owner(2) })
    expect(f.store.read('domain', replacement.domain_id)?.state).toBe('preparing')
  })

  it('restores the exact returned tuple when the release acknowledgment is lost after SQL commits', () => {
    const f = fixture(), r = f.take(f), record = f.domains.register(r.commitment), commit = f.store.commit.bind(f.store)
    vi.spyOn(f.store, 'commit').mockImplementation(changes => {
      commit(changes)
      if (changes.some(c => c.kind === 'pool_lease' && c.after === null)) throw new Error('controlled release acknowledgment loss')
    })
    expect(() => f.domains.confirmStopped(stopped(record))).toThrow()
    expect(f.ledger.snapshot().leases).toHaveLength(1);expect(f.ledger.snapshot().commitments).toHaveLength(1)
    f.store.close();const restored = f.open()
    expect(restored.ledger.snapshot().leases).toEqual([]);expect(restored.ledger.snapshot().commitments).toEqual([])
    expect(restored.domains.snapshot().domains[0]).toMatchObject({ domain_id: r.lease.domain_id, state: 'stopped' })
    expect(restored.ledger.used()).toEqual({ memory_bytes: 64 * 1048576, pids: 4 })
  })

  it.each(['domain', 'owner', 'execution', 'commitment', 'extra', 'stopping', 'sandbox'])('holds C on a changed original %s before commit', fault => {
    const f = fixture(), r = f.take(f), before = f.store.read('domain', r.lease.domain_id)!, after = { ...before, owner: { ...before.owner } }
    if (fault === 'domain') after.domain_id = randomUUID()
    if (fault === 'owner') after.owner.runtime_id = 'replacement'
    if (fault === 'execution') after.execution_id = 'replacement'
    if (fault === 'commitment') after.commitment_id = randomUUID()
    if (fault === 'extra') (after as any).surprise = true
    if (fault === 'stopping') after.stop_requested = true
    if (fault === 'sandbox') after.sandbox_id = 'unexpected-sandbox'
    if (fault === 'domain') {
      f.store.commit([{ kind: 'domain', key: before.domain_id, before, after: null }, { kind: 'domain', key: after.domain_id, before: null, after }])
    } else f.store.commit([{ kind: 'domain', key: before.domain_id, before, after }])
    const used = f.ledger.used()
    expect(() => f.ledger.commit(r.commitment)).toThrow();expect(f.ledger.used()).toEqual(used)
    expect(f.store.read('commitment', r.commitment.commitment_id)?.state).toBe('reserved')
  })

  it('cleans the already-persisted original tuple when its requester disappears before receiving the grant', async () => {
    const f = fixture();let current = true
    const admission = new ExecutionResourceAdmission({ reserve: (_owner, execution, resources) => {
      expect(resources).toEqual(vector)
      const r = f.ledger.reserveWorkSlot(physical(1).baseline.baseline_id, { owner: owner(), uid: 62001, gid: 62001,
        binding_sha256: '1'.repeat(64), boot_id: uuid(2), domain_id: randomUUID(), execution_id: execution })
      current = false;return r
    } }, 8, 4);admissions.push(admission)
    const context: ExecutionControlContext = { uid: 62001, peer: { pid: 100, parent: 1, owner: '62001', started: 'original', executable: '/opt/node' },
      owner: owner(), connection_id: 'original', isCurrent: () => current }
    const create = vi.fn()
    const backend = { prepare: vi.fn(async () => ({ resources: vector, releasePreparation: vi.fn(), create })), observe: vi.fn(),
      stop: vi.fn(), prepareResourceReturn: vi.fn(), read: vi.fn(), write: vi.fn(), retire: vi.fn() }
    const coordinator = new ExecutionDomainCoordinator(f.ledger, f.domains, admission, backend, async () => ({ state: 'ready', reason_codes: [] }), 1000)
    const request: ExecutionControlCreateRequest = { version: 1, id: 1, generation: uuid(70), method: 'create_domain', execution_id: 'original', profile_id: 'fixture', workspace_id: 'default' }
    await expect(coordinator.create(context, request)).rejects.toThrow()
    expect(create).not.toHaveBeenCalled();expect(f.ledger.snapshot().leases).toEqual([]);expect(f.ledger.snapshot().commitments).toEqual([])
    expect(f.domains.snapshot().domains).toHaveLength(1);expect(f.domains.snapshot().domains[0]).toMatchObject({ owner: owner(), execution_id: 'original', state: 'stopped' })
  })
})
