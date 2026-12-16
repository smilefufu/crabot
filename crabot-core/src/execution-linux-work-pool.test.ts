import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'
import { stageExecutionWorkPoolDomain } from './execution-work-pool-domain-state.js'
import { LinuxExecutionSlots } from './execution-linux-slots.js'
import { LinuxExecutionWorkPool } from './execution-linux-work-pool.js'
import { ExecutionResourceAdmission } from './execution-resource-admission.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { executionAccountBinding } from './execution-account-binding.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionResourceCommitment } from './execution-resource-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'

// Real SQLite/slots/fair queue. Root UID/file ownership, NSS/actor and never-dispatched stopped evidence are seams.
const directories: string[] = [], stores: ExecutionPlatformState[] = [], queues: ExecutionResourceAdmission[] = []
const mib = 1048576, uuid = (n: number) => '30000000-0000-4000-8000-' + String(n).padStart(12, '0')
const fixed = (n: number): LinuxExecutionResourcePoolSlot => ({ baseline: { baseline_id: uuid(10 + n), pool_id: uuid(1), slot_id: n, kind: 'work',
  resources: { memory_bytes: 32 * mib, pids: 2 }, commitment_resources: { memory_bytes: 64 * mib, pids: 16 } },
  parent: { parent: 'crabot-w' + n + '.slice', cgroup_path: '/crabot.slice/crabot-w' + n + '.slice', memory_bytes: 32 * mib, pids: 2, nano_cpus: 1000000000 },
  identity: { boot_id: uuid(2), cgroup_inode: String(n), invocation_id: 'b'.repeat(32) } })
afterEach(() => {
  for (const q of queues.splice(0)) q.close()
  for (const s of stores.splice(0)) s.close()
  for (const d of directories.splice(0)) fs.rmSync(d, { recursive: true, force: true })
  vi.restoreAllMocks()
})
function fixture(count = 2) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-work-pool-')))
  directories.push(directory);fs.chmodSync(directory, 0o700)
  const accounts = [1, 2].map(n => ({ uid: 62000 + n, gid: 62000 + n, user: 'user' + n, home: '/home/user' + n,
    data_dir: '/home/user' + n + '/.crabot/data-' + n, port_offset: n * 100, enabled: true, autostart: false }))
  const instance = (n: number) => createHash('sha256').update(String(accounts[n - 1].uid) + '\0' + accounts[n - 1].data_dir).digest('hex')
  const owner = (n = 1) => ({ instance_id: instance(n), runtime_id: 'one' })
  const positions = Array.from({ length: count }, (_, i) => fixed(i + 1)), limits = new Map(accounts.map((_, i) => [instance(i + 1), { memory_bytes: 256 * mib, pids: 128 }]))
  const profile = { database_bytes: 131072, journal_bytes: 262144, record_bytes: 8192, records: 100,
    transaction_bytes: 65536, transaction_records: 20, cache_bytes: 8192, busy_ms: 20 }
  ExecutionPlatformState.initialize(directory, profile, [
    ...[...limits].map(([instance_id, limit]) => ({ kind: 'instance' as const, key: instance_id, before: null, after: { instance_id, limit } })),
    ...positions.flatMap(slot => [{ kind: 'pool_baseline' as const, key: slot.baseline.baseline_id, before: null, after: slot.baseline },
      { kind: 'pool_slot' as const, key: slot.baseline.baseline_id, before: null, after: slot }]),
  ], () => {})
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');vi.spyOn(process, 'getuid').mockReturnValue(0)
  const lstat = fs.lstatSync, fstat = fs.fstatSync
  vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
    const info = lstat(...args)
    return info && Object.assign(info, { uid: typeof info.uid === 'bigint' ? 0n : 0 })
  }) as typeof fs.lstatSync)
  vi.spyOn(fs, 'fstatSync').mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => {
    const info = fstat(...args)
    return Object.assign(info, { uid: typeof info.uid === 'bigint' ? 0n : 0 })
  }) as typeof fs.fstatSync)
  const account = vi.fn((id: string) => accounts.find((_, i) => instance(i + 1) === id)), verifyAccount = vi.fn(() => true), assertCurrent = vi.fn(() => {})
  const open = () => {
    const store = new ExecutionPlatformState(directory, profile, () => {});stores.push(store)
    const ledger = new SqliteExecutionResourceLedger(store, { memory_bytes: (32 * count + 64) * mib, pids: 128 }, limits, [], positions.map(p => p.baseline), undefined,
      (before, after, commitment) => stageExecutionWorkPoolDomain(store, positions.find(p => p.baseline.baseline_id === (after || before)!.baseline_id)!, before, after, commitment))
    const domains = new SqliteExecutionDomainRegistry(store, ledger), slots = new LinuxExecutionSlots(directory, ledger, [], 32768, store, uuid(2), undefined, positions)
    const pool = new LinuxExecutionWorkPool(slots, ledger, store, { assertOwner() {}, account, verifyAccount, assertCurrent })
    const queue = new ExecutionResourceAdmission(pool, 8, 4);queues.push(queue)
    const get = (n: number, execution: string, signal?: AbortSignal) => queue.acquire(owner(n), execution, { memory_bytes: 8 * mib, pids: 1 }, 10000, signal)
    const register = (commitment: ExecutionResourceCommitment) => { const record = domains.register(commitment);ledger.commit(commitment);return record }
    const stop = (record: ExecutionDomainRecord) => domains.confirmStopped({ ...record, state: 'stopped', creation_settled: true,
      ownership_verified: true, isolation_verified: false, resource_limits_verified: false, resources_reclaimed: true, resource_floor: null })
    return { store, ledger, domains, slots, pool, queue, get, register, stop }
  }
  return { ...open(), open, owner, account, accounts, verifyAccount, assertCurrent, database: path.join(directory, 'execution-state.sqlite') }
}

describe.skipIf(process.platform === 'win32')('Root work pool through the existing finite fair admission', () => {
  it('reads complete Work and Auxiliary capacity without changing SQL bytes, slots or commitments', () => {
    const f = fixture(3), owner = f.owner(), baseline = fixed(1).baseline
    const before = fs.readFileSync(f.database), snapshot = f.ledger.snapshot()
    const used = f.ledger.used()
    f.ledger.setCapacity({ memory_bytes: used.memory_bytes + 2 * baseline.commitment_resources.memory_bytes,
      pids: used.pids + 2 * baseline.commitment_resources.pids })
    expect(f.pool.turnCapacity(owner)).toEqual({ available: 2, canStart: true, reusable: false })
    f.ledger.setCapacity({ memory_bytes: used.memory_bytes + baseline.commitment_resources.memory_bytes - 1, pids: 128 })
    expect(f.pool.turnCapacity(owner).available).toBe(0)
    f.ledger.setCapacity({ memory_bytes: 512 * mib, pids: used.pids + baseline.commitment_resources.pids - 1 })
    expect(f.pool.turnCapacity(owner).available).toBe(0)
    f.ledger.setCapacity({ memory_bytes: 512 * mib, pids: 128 })
    f.ledger.setInstanceLimit(owner.instance_id, { memory_bytes: 96 * mib - 1, pids: 128 })
    expect(f.pool.turnCapacity(owner)).toEqual({ available: 3, canStart: false, reusable: false })
    f.ledger.setInstanceLimit(owner.instance_id, { memory_bytes: 96 * mib, pids: 17 })
    expect(f.pool.turnCapacity(owner).canStart).toBe(false)
    f.ledger.setInstanceLimit(owner.instance_id, { memory_bytes: 96 * mib, pids: 18 })
    expect(f.pool.turnCapacity(owner).canStart).toBe(true)
    expect(f.ledger.snapshot()).toEqual(snapshot)
    expect(f.slots.snapshot().slots).toEqual([])
    expect(fs.readFileSync(f.database)).toEqual(before)
  })

  it.each(['stop', 'unknown'] as const)('counts only the ready original MCP for its own current generation and preserves the charge after %s', async reason => {
    const f = fixture(1), owner = f.owner(), c = await f.get(1, 'mcp-' + uuid(20)), record = f.register(c)
    f.slots.claim(record)
    expect(f.pool.turnCapacity(owner)).toMatchObject({ available: 0, reusable: false })
    const attached = f.domains.attachSandbox(record, 'original-sandbox')
    const ready = f.domains.acceptReady({ ...attached, state: 'running', creation_settled: true, ownership_verified: true,
      isolation_verified: true, resource_limits_verified: true, resources_reclaimed: false, resource_floor: null })
    const charged = f.ledger.used(), before = fs.readFileSync(f.database)
    expect(f.pool.turnCapacity(owner)).toMatchObject({ available: 0, reusable: true })
    expect(f.pool.turnCapacity(f.owner(2)).reusable).toBe(false)
    expect(f.pool.turnCapacity({ ...owner, runtime_id: 'replacement' }).reusable).toBe(false)
    expect(fs.readFileSync(f.database)).toEqual(before)
    if (reason === 'stop') f.domains.requestStop(ready)
    else {
      f.ledger.markUnknown(c)
      expect(f.store.read('domain', ready.domain_id)?.state).toBe('ready')
    }
    expect(f.pool.turnCapacity(owner)).toMatchObject({ available: 0, reusable: false })
    expect(f.ledger.used()).toEqual(charged)
  })

  it('never treats two charged one-shot domains as reusable or grants another position to their owner', async () => {
    const f = fixture(3)
    f.ledger.setCapacity({ memory_bytes: 512 * mib, pids: 128 })
    for (const name of ['builtin-shell-', 'schedule-script-']) {
      const r = f.register(await f.get(1, name + uuid(1)))
      f.slots.claim(r)
      const attached = f.domains.attachSandbox(r, name + 'sandbox')
      f.domains.acceptReady({ ...attached, state: 'running', creation_settled: true, ownership_verified: true,
        isolation_verified: true, resource_limits_verified: true, resources_reclaimed: false, resource_floor: null })
    }
    expect(f.pool.turnCapacity(f.owner())).toEqual({ available: 1, canStart: false, reusable: false })
    expect(f.pool.turnCapacity(f.owner(2))).toEqual({ available: 1, canStart: true, reusable: false })
  })
  it('charges full fixed C and publishes the exact lease/domain together only when the queue grants', async () => {
    const f = fixture(), c = await f.get(1, 'small-profile'), lease = f.ledger.snapshot().leases[0]
    expect(c.resources).toEqual(fixed(1).baseline.commitment_resources)
    expect(lease).toMatchObject({ kind: 'work', owner: f.owner(), uid: 62001, gid: 62001, binding_sha256: executionAccountBinding(f.accounts[0]) })
    expect(f.store.list('domain')[0]).toMatchObject({ domain_id: 'domain_id' in lease ? lease.domain_id : '', commitment_id: c.commitment_id, state: 'preparing' })
    expect(f.slots.snapshot().slots).toEqual([]);expect(f.ledger.used()).toEqual({ memory_bytes: 128 * mib, pids: 20 })
    const cancelled = new AbortController(), waiting = f.get(2, 'waiting', cancelled.signal), rejected = expect(waiting).rejects.toThrow('cancelled')
    await Promise.resolve();expect(f.store.list('domain')).toHaveLength(1)
    cancelled.abort();await rejected;expect(f.ledger.snapshot().leases).toHaveLength(1)
  })

  it('rotates actual pooled SQL grants between instances instead of reserving positions while waiting', async () => {
    const f = fixture(), blocker = f.register(await f.get(1, 'blocker')), granted: ExecutionResourceCommitment[] = []
    const waits = [[1, 'a1'], [1, 'a2'], [2, 'b1'], [2, 'b2']].map(([n, execution]) => f.get(Number(n), String(execution)).then(c => { granted.push(c);return c }))
    await Promise.resolve();expect(f.store.list('domain')).toHaveLength(1)
    f.stop(blocker);f.queue.notifyCapacityChanged()
    for (let n = 0; n < 4; n++) {
      await vi.waitFor(() => expect(granted).toHaveLength(n + 1))
      expect(f.ledger.snapshot().leases).toHaveLength(1)
      f.stop(f.register(granted[n]));f.queue.notifyCapacityChanged()
    }
    await Promise.all(waits)
    expect(granted.map(c => c.execution_id)).toEqual(['a1', 'b1', 'a2', 'b2'])
    expect(f.ledger.used()).toEqual({ memory_bytes: 64 * mib, pids: 4 })
  })

  it('keeps unknown C charged and cancels only the ungranted request', async () => {
    const f = fixture(), c = await f.get(1, 'unknown');f.register(c);f.ledger.markUnknown(c)
    const signal = new AbortController(), waiting = f.get(2, 'next', signal.signal), rejected = expect(waiting).rejects.toThrow('cancelled')
    f.queue.notifyCapacityChanged();await Promise.resolve();expect(f.ledger.snapshot().leases).toHaveLength(1)
    signal.abort();await rejected;expect(f.ledger.snapshot().commitments[0].state).toBe('unknown')
  })

  it('does not reuse a returned-C position while its original work metadata remains sealed', () => {
    const f = fixture(1), held = f.pool.reserve(f.owner(), 'one', { memory_bytes: 8 * mib, pids: 1 })
    if (held.status !== 'reserved') throw new Error('Expected original work grant')
    const record = f.register(held.commitment), lease = f.slots.claim(record)!.lease!
    f.slots.reclaim(record, lease.lease_id)
    f.slots.seal(record, { baseline_id: fixed(1).baseline.baseline_id, lease_id: lease.lease_id, identity: fixed(1).identity,
      limit: fixed(1).baseline.resources, memory_current_bytes: 0 })
    const done = f.stop(record)
    expect(f.pool.turnCapacity(f.owner(2)).available).toBe(0)
    expect(f.pool.reserve(f.owner(2), 'blocked', { memory_bytes: mib, pids: 1 }).status).toBe('capacity_wait')
    f.slots.complete(done, lease.lease_id)
    expect(f.pool.turnCapacity(f.owner(2)).available).toBe(1)
    expect(f.pool.reserve(f.owner(2), 'allowed', { memory_bytes: mib, pids: 1 }).status).toBe('reserved')
  })

  it.each(['missing', 'disabled', 'binding', 'nss', 'actor', 'root_uid', 'invalid_gid'] as const)('refuses changed %s before reserving any SQL rows', issue => {
    const f = fixture()
    if (issue === 'missing') f.account.mockReturnValue(undefined)
    if (issue === 'disabled') f.accounts[0].enabled = false
    if (issue === 'binding') f.account.mockReturnValue({ ...f.accounts[0], data_dir: '/different' })
    if (issue === 'nss') f.verifyAccount.mockReturnValue(false)
    if (issue === 'actor') f.assertCurrent.mockImplementation(() => { throw new ExecutionControlError('STALE_INSTANCE') })
    if (issue === 'root_uid') f.accounts[0].uid = 0
    if (issue === 'invalid_gid') f.accounts[0].gid = -1
    expect(() => f.pool.reserve(f.owner(), 'denied', { memory_bytes: mib, pids: 1 })).toThrow('STALE_INSTANCE')
    expect(f.store.list('domain')).toEqual([]);expect(f.ledger.snapshot().leases).toEqual([])
  })

  it('rejects an impossible role profile without a lease or a waiting-position reservation', () => {
    const f = fixture()
    expect(() => f.pool.reserve(f.owner(), 'too-big', { memory_bytes: 65 * mib, pids: 1 })).toThrow('NOT_READY')
    expect(f.store.list('domain')).toEqual([]);expect(f.slots.availablePoolSlots()).toHaveLength(2)
  })

  it('restores the exact unknown charge after a reserve transaction acknowledgment is lost', () => {
    const f = fixture(), commit = f.store.commit.bind(f.store)
    vi.spyOn(f.store, 'commit').mockImplementation(changes => { commit(changes);throw new Error('controlled original reserve acknowledgment loss') })
    expect(() => f.pool.reserve(f.owner(), 'lost', { memory_bytes: mib, pids: 1 })).toThrow()
    expect(f.ledger.snapshot().leases).toEqual([]);f.store.close()
    const restored = f.open()
    expect(restored.ledger.snapshot().leases).toHaveLength(1);expect(restored.ledger.snapshot().commitments[0].state).toBe('unknown')
    expect(restored.store.list('domain')[0]).toMatchObject({ execution_id: 'lost', owner: f.owner() })
    expect(restored.pool.reserve(f.owner(2), 'next', { memory_bytes: mib, pids: 1 }).status).toBe('capacity_wait')
  })
})
