import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxExecutionControlPool } from './execution-linux-control-pool.js'
import { ExecutionPlatformState } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { stageExecutionControlPoolCore } from './execution-control-pool-core-state.js'
import { executionAccountBinding } from './execution-account-binding.js'
import type { LinuxExecutionControlPoolSlot } from './execution-control-pool-types.js'
import type { LinuxExecutionManagedCoreLauncher } from './execution-managed-core-launcher.js'

// Real SQLite/ledger/Core binding; Root UID, launcher construction and native park proof are explicit seams.
const directories: string[] = [], stores: ExecutionPlatformState[] = []
const uuid = (n: number) => '10000000-0000-4000-8000-' + String(n).padStart(12, '0')
const mib = 1048576
afterEach(() => {
  vi.restoreAllMocks()
  for (const store of stores.splice(0)) store.close()
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
})
function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-control-owner-')))
  directories.push(directory); fs.chmodSync(directory, 0o700)
  const lstat = fs.lstatSync, fstat = fs.fstatSync
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux'); vi.spyOn(process, 'getuid').mockReturnValue(0)
  vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
    const info = lstat(...args)
    return info && Object.assign(info, { uid: 0 })
  }) as typeof fs.lstatSync)
  vi.spyOn(fs, 'fstatSync').mockImplementation(((...args: Parameters<typeof fs.fstatSync>) => Object.assign(fstat(...args), { uid: 0 })) as typeof fs.fstatSync)
  const profile = { database_bytes: 1048576, journal_bytes: 2097152, record_bytes: 8192, records: 100,
    transaction_bytes: 65536, transaction_records: 20, cache_bytes: 8192, busy_ms: 20 }
  const accounts = [62001, 62002, 62003].map((uid, i) => ({ uid, gid: uid, user: 'qa' + uid, home: '/home/qa' + uid,
    data_dir: '/home/qa' + uid + '/.crabot/data-' + (i + 1) * 100, port_offset: (i + 1) * 100, enabled: true, autostart: false }))
  const instance = (uid: number) => {
    const a = accounts.find(a => a.uid === uid)!
    return createHash('sha256').update(uid + '\0' + a.data_dir).digest('hex')
  }
  const slots: LinuxExecutionControlPoolSlot[] = [1, 2].map(n => ({ baseline: { baseline_id: uuid(10 + n), pool_id: uuid(1), slot_id: n, kind: 'control',
    resources: { memory_bytes: 128 * mib, pids: 4 }, commitment_resources: { memory_bytes: 896 * mib, pids: 252 } },
    parent: { parent: 'crabot-c' + n + '.slice', cgroup_path: '/crabot.slice/crabot-c' + n + '.slice', memory_bytes: 128 * mib, pids: 4, nano_cpus: 1000000000 },
    identity: { boot_id: uuid(2), cgroup_inode: String(n), invocation_id: 'a'.repeat(32) } }))
  const limits = new Map(accounts.map(a => [instance(a.uid), { memory_bytes: 2048 * mib, pids: 512 }]))
  ExecutionPlatformState.initialize(directory, profile, [
    ...[...limits].map(([instance_id, limit]) => ({ kind: 'instance' as const, key: instance_id, before: null, after: { instance_id, limit } })),
    ...slots.flatMap(slot => [{ kind: 'pool_baseline' as const, key: slot.baseline.baseline_id, before: null, after: slot.baseline },
      { kind: 'pool_slot' as const, key: slot.baseline.baseline_id, before: null, after: slot }]),
  ], () => {})
  const trace: string[] = [], work = new Set<string>()
  let store: ExecutionPlatformState, ledger: SqliteExecutionResourceLedger
  const dependencies = {
    assertOwner: vi.fn(), account: vi.fn((uid: number) => accounts.find(a => a.uid === uid)!), verifyAccount: vi.fn(() => true),
    create: vi.fn((account, slot, lease) => ({ snapshot: () => store.read('core', slot.baseline.baseline_id)! } as unknown as LinuxExecutionManagedCoreLauncher)),
    assertWorkSettled: vi.fn((id: string) => { if (work.has(id)) throw new Error('original work not settled') }),
    supervisor: {
      runControlPool: vi.fn(async lease => {
        trace.push('park'); expect(ledger.snapshot().leases.find(l => l.lease_id === lease.lease_id)).toMatchObject({ kind: 'control', state: 'unknown' })
        return { version: 1 as const, operation_id: uuid(80), baseline_id: lease.baseline_id, lease_id: lease.lease_id,
          helper_invocation_id: 'b'.repeat(32), state: 'parked' as 'parked' | 'unknown' | 'reclaiming', memory_current_bytes: 0 }
      }),
      verifyControlPoolParked: vi.fn(async lease => {
        trace.push('fresh-native'); expect(store.read('pool_lease', lease.lease_id)).not.toBeNull()
      }),
    },
  } satisfies ConstructorParameters<typeof LinuxExecutionControlPool>[4]
  const open = () => {
    store = new ExecutionPlatformState(directory, profile, dependencies.assertOwner); stores.push(store)
    ledger = new SqliteExecutionResourceLedger(store, { memory_bytes: 4096 * mib, pids: 1024 }, limits, [], slots.map(s => s.baseline),
      (before, after) => stageExecutionControlPoolCore(store, slots.find(s => s.baseline.baseline_id === (after || before)!.baseline_id)!, '/opt/crabot/node', before, after))
    return new LinuxExecutionControlPool(slots, '/opt/crabot/node', store, ledger, dependencies)
  }
  const pool = open(), lease = (uid = 62001) => ledger.snapshot().leases.filter(row => row.kind === 'control').find(row => row.uid === uid)!
  return { pool, open, accounts, slots, limits, instance, lease, work, dependencies, trace,
    get store() { return store }, get ledger() { return ledger } }
}

describe('Root-owned finite control pool with actual SQL', () => {
  it('retires only the original cached owner after SQL and ledger have confirmed its return',()=>{
    const f=fixture(),core=f.pool.acquire(62001,()=>{}),lease=f.lease()
    if(lease.kind!=='control')throw new Error('fixture role')
    expect(()=>f.pool.retireSettledOwner(lease)).toThrow('OUTCOME_UNKNOWN')
    f.ledger.releaseControlSlot(lease,'stopped')
    expect(f.pool.retireSettledOwner(lease)).toBe(core);expect(f.pool.retireSettledOwner(lease)).toBeUndefined()
    expect(f.dependencies.supervisor.runControlPool).not.toHaveBeenCalled()
  })
  it.each([62001,62002])('does not drop the replacement owner for UID %s on a late original completion',uid=>{
    const f=fixture();f.pool.acquire(62001,()=>{});const original=f.lease()
    if(original.kind!=='control')throw new Error('fixture role')
    f.ledger.releaseControlSlot(original,'stopped');f.pool.retireSettledOwner(original)
    const current=f.pool.acquire(uid,()=>{}),lease=f.lease(uid),used=f.ledger.used()
    expect(f.pool.retireSettledOwner(original)).toBeUndefined();expect(f.pool.get(uid)).toBe(current)
    expect(f.lease(uid)).toEqual(lease);expect(f.ledger.used()).toEqual(used)
  })
  it('refuses a changed original binding without discarding the actual cached owner',()=>{
    const f=fixture(),core=f.pool.acquire(62001,()=>{}),original=f.lease()
    if(original.kind!=='control')throw new Error('fixture role')
    f.ledger.releaseControlSlot(original,'stopped')
    expect(()=>f.pool.retireSettledOwner({...original,binding_sha256:'f'.repeat(64)})).toThrow('OUTCOME_UNKNOWN')
    expect(f.pool.retireSettledOwner(original)).toBe(core)
  })
  it('queries registered accounts without creating leases, Core rows or extra baseline charges', () => {
    const f = fixture()
    for (const a of f.accounts) expect(f.pool.get(a.uid)).toBeUndefined()
    expect(f.store.list('pool_lease')).toEqual([]); expect(f.store.list('core')).toEqual([])
    expect(f.ledger.used()).toEqual({ memory_bytes: 256 * mib, pids: 8 })
    expect(f.dependencies.create).not.toHaveBeenCalled()
  })

  it('admits only actual free positions and preserves one original owner across repeated starts', () => {
    const f = fixture(), core = f.pool.acquire(62001, () => {}), first = f.lease()
    expect(f.pool.acquire(62001, () => {})).toBe(core)
    expect(first).toMatchObject({ instance_id: f.instance(62001), binding_sha256: executionAccountBinding(f.accounts[0]), state: 'committed' })
    expect(f.store.read('core', first.baseline_id)).toMatchObject({ uid: 62001, phase: 'idle' })
    f.pool.acquire(62002, () => {})
    expect(() => f.pool.acquire(62003, () => {})).toThrow('CAPACITY_WAIT')
    expect(f.store.list('pool_lease')).toHaveLength(2); expect(f.store.list('core')).toHaveLength(2)
    expect(f.ledger.used()).toEqual({ memory_bytes: 2048 * mib, pids: 512 })
    expect(f.dependencies.create).toHaveBeenCalledTimes(2)
  })

  it('reopens the exact unknown lease and Core without issuing a new startup or increment', () => {
    const f = fixture(); f.pool.acquire(62001, () => {}); const original = f.lease(), used = f.ledger.used()
    f.store.close(); const restored = f.open()
    expect(restored.get(62001)?.snapshot().phase).toBe('idle')
    expect(f.lease()).toEqual({ ...original, state: 'unknown' }); expect(f.ledger.used()).toEqual(used)
    expect(restored.acquire(62001, () => {})).toBe(restored.get(62001))
    expect(f.lease().lease_id).toBe(original.lease_id)
    expect(f.dependencies.supervisor.runControlPool).not.toHaveBeenCalled()
  })

  it.each(['core', 'work'])('retains the charge without park while original %s is unsettled', async pending => {
    const f = fixture(); f.pool.acquire(62001, () => {}); const original = f.lease(), used = f.ledger.used()
    if (pending === 'core') {
      const before = f.store.read('core', original.baseline_id)!
      f.store.commit([{ kind: 'core', key: original.baseline_id, before, after: { ...before, phase: 'starting' } }])
    } else f.work.add(f.instance(62001))
    await expect(f.pool.settleStopped(62001, () => {})).rejects.toThrow()
    expect(f.ledger.used()).toEqual(used); expect(f.lease()).toEqual(original)
    expect(f.dependencies.supervisor.runControlPool).not.toHaveBeenCalled()
  })

  it('returns only original control C after park and fresh native proof, keeping bounded Core metadata', async () => {
    const f = fixture(); f.pool.acquire(62001, () => {}); const original = f.lease()
    await f.pool.settleStopped(62001, () => {})
    expect(f.trace).toEqual(['park', 'fresh-native']); expect(f.ledger.snapshot().leases).toEqual([])
    expect(f.pool.get(62001)).toBeUndefined(); expect(f.store.list('core')).toHaveLength(1)
    expect(f.store.read('core', original.baseline_id)?.phase).toBe('idle')
    f.pool.acquire(62002, () => {})
    expect(f.lease(62002).baseline_id).toBe(original.baseline_id); expect(f.lease(62002).lease_id).not.toBe(original.lease_id)
    expect(f.store.list('core')).toHaveLength(1)
  })

  it.each(['unknown', 'reclaiming', 'proof_failure'])('retains unknown C for %s while a sibling uses another position', async fault => {
    const f = fixture(); f.pool.acquire(62001, () => {}); const used = f.ledger.used()
    if (fault === 'proof_failure') f.dependencies.supervisor.verifyControlPoolParked.mockRejectedValueOnce(new Error('native target changed'))
    else f.dependencies.supervisor.runControlPool.mockImplementationOnce(async lease => ({ version: 1, operation_id: uuid(80), baseline_id: lease.baseline_id,
      lease_id: lease.lease_id, helper_invocation_id: 'b'.repeat(32), state: fault, memory_current_bytes: fault === 'unknown' ? null : 129 * mib } as never))
    await expect(f.pool.settleStopped(62001, () => {})).rejects.toThrow()
    expect(f.ledger.used()).toEqual(used); expect(f.lease().state).toBe('unknown')
    f.pool.acquire(62002, () => {}); expect(f.ledger.snapshot().leases).toHaveLength(2)
    expect(f.ledger.persistenceBlocked).toBe(false)
  })

  it.each(['account', 'work', 'core', 'context'])('rechecks %s after native observation and does not release changed state', async fault => {
    const f = fixture(); f.pool.acquire(62001, () => {}); const used = f.ledger.used(); let valid = true
    f.dependencies.supervisor.verifyControlPoolParked.mockImplementationOnce(async () => {
      if (fault === 'account') f.accounts[0].home = '/home/replacement'
      if (fault === 'work') f.work.add(f.instance(62001))
      if (fault === 'context') valid = false
      if (fault === 'core') {
        const before = f.store.read('core', f.lease().baseline_id)!
        f.store.commit([{ kind: 'core', key: before.baseline_id, before, after: { ...before, phase: 'starting' } }])
      }
    })
    await expect(f.pool.settleStopped(62001, () => { if (!valid) throw new Error('actor gone') })).rejects.toThrow()
    expect(f.ledger.used()).toEqual(used); expect(f.lease().state).toBe('unknown')
  })

  it('serializes one owner settlement, while another UID can acquire a different position', async () => {
    const f = fixture(); f.pool.acquire(62001, () => {}); let entered!: () => void, release!: () => void
    const waiting = new Promise<void>(r => { entered = r })
    f.dependencies.supervisor.verifyControlPoolParked.mockImplementationOnce(async () => { entered(); await new Promise<void>(r => { release = r }) })
    const pending = f.pool.settleStopped(62001, () => {}); await waiting
    expect(() => f.pool.acquire(62001, () => {})).toThrow('OUTCOME_UNKNOWN')
    await expect(f.pool.settleStopped(62001, () => {})).rejects.toThrow('OUTCOME_UNKNOWN')
    f.pool.acquire(62002, () => {}); release(); await pending
    expect(f.ledger.snapshot().leases).toHaveLength(1); expect(f.lease(62002).state).toBe('committed')
  })

  it('skips malformed unleased Core metadata before any ledger mutation, preserving healthy admission', () => {
    const f = fixture(), first = f.slots[0].baseline.baseline_id
    const bad = { version: 1, baseline_id: first, instance_id: f.instance(62003), uid: 62003, phase: 'idle', launch: null, birth: null, surprise: true } as never
    f.store.commit([{ kind: 'core', key: first, before: null, after: bad }])
    f.pool.acquire(62001, () => {})
    expect(f.lease().baseline_id).toBe(f.slots[1].baseline.baseline_id)
    expect(f.store.read('core', first)).toEqual(bad); expect(f.ledger.persistenceBlocked).toBe(false)
  })

  it('rejects changed account binding before reserving any resource', () => {
    const f = fixture(); let calls = 0
    expect(() => f.pool.acquire(62001, () => { if (++calls === 2) f.accounts[0].home = '/home/changed' })).toThrow('STALE_INSTANCE')
    expect(f.store.list('pool_lease')).toEqual([]); expect(f.store.list('core')).toEqual([])
  })

  it('cannot return a replacement lease when a late original settlement completes', async () => {
    const f = fixture(); f.pool.acquire(62001, () => {}); const original = f.lease()
    f.dependencies.supervisor.verifyControlPoolParked.mockImplementationOnce(async () => {
      // Fault seam only: simulate another trusted writer replacing the original. This is not an OS exit proof.
      f.ledger.releaseControlSlot(original as never, 'stopped')
      f.pool.acquire(62002, () => {})
    })
    await expect(f.pool.settleStopped(62001, () => {})).rejects.toThrow('STALE_INSTANCE')
    expect(f.lease(62002)).toMatchObject({ state: 'committed', baseline_id: original.baseline_id })
    expect(f.store.read('core', original.baseline_id)?.uid).toBe(62002)
    expect(f.ledger.persistenceBlocked).toBe(false)
  })

  it('permits original cleanup after disable while denying a new acquisition', async () => {
    const f = fixture();f.pool.acquire(62001, () => {});f.accounts[0].enabled = false
    expect(() => f.pool.acquire(62001, () => {})).toThrow('NOT_READY')
    await f.pool.settleStopped(62001, () => {})
    expect(f.ledger.snapshot().leases).toEqual([])
  })

  it('keeps autostart policy outside the original OS account binding during cleanup', async () => {
    const f = fixture();f.pool.acquire(62001, () => {})
    f.dependencies.supervisor.verifyControlPoolParked.mockImplementationOnce(async () => { f.accounts[0].autostart = true })
    await expect(f.pool.settleStopped(62001, () => {})).resolves.toBeUndefined()
    expect(f.ledger.snapshot().leases).toEqual([])
  })

  it('rejects two budget identities that alias the same physical control parent', () => {
    const f = fixture(), before = f.slots[1]
    const duplicate = { ...before, parent: { ...f.slots[0].parent }, identity: { ...f.slots[0].identity } }
    f.store.commit([{ kind: 'pool_slot', key: before.baseline.baseline_id, before, after: duplicate }])
    expect(() => new LinuxExecutionControlPool([f.slots[0], duplicate], '/opt/crabot/node', f.store, f.ledger, f.dependencies)).toThrow('NOT_READY')
    expect(f.store.list('pool_lease')).toEqual([])
  })
})
