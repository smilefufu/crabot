import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ExecutionPlatformState, readExecutionPlatformCurrentRecord } from './execution-platform-state.js'
import { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import { LinuxExecutionSlots } from './execution-linux-slots.js'
import { LinuxExecutionInstanceProvisioner } from './execution-linux-instance-provisioner.js'
import type { LinuxExecutionInstancePlan, LinuxExecutionPreparedInstance } from './execution-linux-instance-provisioner.js'
import type { ExecutionPlatformStoreLimits } from './execution-platform-state-types.js'

const directories: string[] = [], stores: ExecutionPlatformState[] = []
const profile: ExecutionPlatformStoreLimits = { database_bytes: 262144, journal_bytes: 524288, record_bytes: 16384,
  records: 50, transaction_bytes: 65536, transaction_records: 20, cache_bytes: 8192, busy_ms: 20 }
const amount = { memory_bytes: 100, pids: 2 }, b = { instance_id: 'b'.repeat(64), limit: { memory_bytes: 700, pids: 16 } }
afterEach(() => { vi.restoreAllMocks();for (const s of stores.splice(0)) s.close();for (const p of directories.splice(0)) fs.rmSync(p, { recursive: true, force: true }) })
function fixture(options: { records?: number; memory?: number } = {}) {
  const state = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-online-instance-')))
  directories.push(state);fs.chmodSync(state, 0o700)
  const limits = { ...profile, records: options.records ?? 50, transaction_records: Math.min(20, options.records ?? 50) }, base = { baseline_id: 'b-control', instance_id: b.instance_id, resources: amount }
  ExecutionPlatformState.initialize(state, limits, [
    { kind: 'instance', key: b.instance_id, before: null, after: b },
    { kind: 'baseline', key: base.baseline_id, before: null, after: base },
  ], () => {})
  const store = new ExecutionPlatformState(state, limits, () => {});stores.push(store)
  const ledger = new SqliteExecutionResourceLedger(store, { memory_bytes: options.memory ?? 1000, pids: 30 }, new Map([[b.instance_id, b.limit]]), [base])
  const held = ledger.reserve({ instance_id: b.instance_id, runtime_id: 'original-b' }, 'live-b', amount)
  if (held.status !== 'reserved') throw new Error('B setup')
  ledger.commit(held.commitment)
  const slots = new LinuxExecutionSlots(state, ledger, [], 65536, store)
  const account = { uid: 62001, gid: 62001, user: 'fixture-a', home: '/home/fixture-a', data_dir: '/home/fixture-a/.crabot/data-100', port_offset: 100, enabled: true, autostart: false }
  const instance_id = createHash('sha256').update(account.uid + '\0' + account.data_dir).digest('hex')
  const ids = ['a0000000-0000-4000-8000-000000000001', 'a0000000-0000-4000-8000-000000000002']
  const plan: LinuxExecutionInstancePlan = { account, instance_id, profile_sha256: 'c'.repeat(64), limit: { memory_bytes: 600, pids: 12 },
    control_baseline_id: ids[0], baselines: ids.map(baseline_id => ({ baseline_id, instance_id, resources: amount })), wait_ms: 1000,
    resources: { uid: account.uid, gid: account.gid, workspaces: new Map(), parent: { parent: 'crabot-a-work.slice',
      cgroup_path: '/crabot.slice/crabot-a-work.slice', memory_bytes: 500, pids: 10, nano_cpus: 500000000 } } }
  const identity = { boot_id: 'b0000000-0000-4000-8000-000000000001', cgroup_inode: '101', invocation_id: 'd'.repeat(32) }
  const parent = (name: string) => ({ parent: name, cgroup_path: '/crabot.slice/' + name, ...amount, nano_cpus: 500000000 })
  const prepared: LinuxExecutionPreparedInstance = { control: { baseline_id: ids[0], instance_id, uid: account.uid, identity, parent: parent('crabot-a-control.slice') },
    work_slots: [{ baseline_id: ids[1], instance_id, identity: { ...identity, cgroup_inode: '102' }, parent: {
      ...parent('crabot-a-work-slot.slice'), cgroup_path: '/crabot.slice/crabot-a-work.slice/crabot-a-work-slot.slice',
    }, lease: null }] }
  const published: LinuxExecutionPreparedInstance[] = []
  const dependencies: ConstructorParameters<typeof LinuxExecutionInstanceProvisioner>[2] = {
    assertOwner: vi.fn(), resolve: vi.fn(() => structuredClone(plan)), qualify: vi.fn(async () => true),
    prepare: vi.fn(async (_plan, original, current) => {
      current();expect(original.phase).toBe('preparing');expect(store.read('provision', instance_id)).toEqual(original)
      expect(store.read('core', ids[0])).toBeNull();expect(store.read('work_slot', ids[1])).toBeNull()
      expect(slots.snapshot().slots).toEqual([]);expect(published).toEqual([])
      expect(ledger.used()).toEqual({ memory_bytes: 400, pids: 8 })
      return structuredClone(prepared)
    }),
    observe: vi.fn(async () => structuredClone(prepared)),
    stage: vi.fn((_plan, facts) => {
      const publish = slots.stageProvision(facts.work_slots)
      return () => {
        expect(store.read('provision', instance_id)?.phase).toBe('prepared')
        expect(store.read('control_slot', ids[0])).toEqual(prepared.control)
        expect(store.read('core', ids[0])?.instance_id).toBe(instance_id)
        publish();published.push(structuredClone(facts))
      }
    }),
  }
  const open = () => new LinuxExecutionInstanceProvisioner(store, ledger, dependencies)
  return { state, store, ledger, held: held.commitment, slots, plan, ids, prepared, dependencies, published, open,
    call: (current = () => {}) => open().prepare(account.uid, current) }
}

describe.skipIf(process.platform === 'win32')('online provisioning state and live slot publication; OS preparation is an explicit double', () => {
  it('reserves B before OS work and atomically publishes original control/work/Core without rebuilding healthy B', async () => {
    const f = fixture(), original = f.ledger.snapshot().commitments
    await expect(f.call()).resolves.toEqual({ uid: 62001, instance_id: f.plan.instance_id, prepared: true })
    expect(f.ledger.snapshot().commitments).toEqual(original)
    expect(f.store.read('commitment', f.held.commitment_id)?.state).toBe('committed')
    expect(f.slots.snapshot().slots).toEqual(f.prepared.work_slots)
    expect(f.store.read('core', f.ids[0])).toMatchObject({ phase: 'idle', launch: null, birth: null })
    expect(f.dependencies.prepare).toHaveBeenCalledOnce()
    // A newly published slot must keep its original SQL CAS source during the next real slot mutation.
    const reservation = f.ledger.reserve({ instance_id: f.plan.instance_id, runtime_id: 'a' }, 'new-a', amount)
    if (reservation.status !== 'reserved') throw new Error('A capacity')
    f.ledger.commit(reservation.commitment)
    const domain = { ...reservation.commitment, domain_id: 'e0000000-0000-4000-8000-000000000001', sandbox_id: null, state: 'preparing' as const, stop_requested: false }
    expect(f.slots.claim(domain)?.lease?.execution_id).toBe('new-a')
    expect(f.store.read('work_slot', f.ids[1])?.lease?.execution_id).toBe('new-a')
  })

  it('keeps capacity refusal and failed qualification free of new intents, B or OS preparation', async () => {
    const f = fixture({ memory: 300 })
    await expect(f.call()).rejects.toMatchObject({ code: 'CAPACITY_WAIT' })
    expect(f.store.list('provision')).toEqual([]);expect(f.ledger.used()).toEqual({ memory_bytes: 200, pids: 4 })
    expect(f.dependencies.prepare).not.toHaveBeenCalled()
    vi.mocked(f.dependencies.qualify).mockResolvedValue(false)
    await expect(f.call()).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.store.list('provision')).toEqual([])
  })

  it('keeps the original ledger intact when a new account has no eligible workspace', async () => {
    const f = fixture()
    const before = f.ledger.snapshot()
    f.dependencies.verifyWorkspaceSource = vi.fn(() => { throw new Error('missing original workspace') })
    await expect(f.call()).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(f.store.list('provision')).toEqual([])
    expect(f.ledger.snapshot()).toEqual(before)
    expect(f.dependencies.prepare).not.toHaveBeenCalled()
    f.dependencies.verifyWorkspaceSource = vi.fn()
    await expect(f.call()).resolves.toMatchObject({ prepared: true })
    f.dependencies.verifyWorkspaceSource = vi.fn(() => { throw new Error('existing operation must observe its original effects') })
    await expect(f.call()).resolves.toMatchObject({ prepared: true })
    expect(f.dependencies.verifyWorkspaceSource).not.toHaveBeenCalled()
    expect(f.dependencies.prepare).toHaveBeenCalledOnce()
  })

  it('retains an unknown dispatched attempt and B; a new owner observes it without replay', async () => {
    const f = fixture();vi.mocked(f.dependencies.prepare).mockRejectedValueOnce(new Error('private OS error'))
    await expect(f.call()).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    const original = f.store.read('provision', f.plan.instance_id)!
    expect(original.phase).toBe('unknown');expect(f.ledger.used()).toEqual({ memory_bytes: 400, pids: 8 })
    vi.mocked(f.dependencies.observe).mockResolvedValueOnce(null)
    await expect(f.call()).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.store.read('provision', f.plan.instance_id)).toEqual(original)
    await expect(f.call()).resolves.toMatchObject({ prepared: true })
    expect(f.store.read('provision', f.plan.instance_id)?.operation_id).toBe(original.operation_id)
    expect(f.dependencies.prepare).toHaveBeenCalledOnce();expect(f.dependencies.observe).toHaveBeenCalledTimes(2)
    expect(f.ledger.snapshot().commitments[0].state).toBe('committed')
  })

  it('retries only an original attempt explicitly proven not dispatched, retaining the same operation and B', async () => {
    const f = fixture();vi.mocked(f.dependencies.prepare).mockRejectedValueOnce(new Error('pre-dispatch failure'))
    await expect(f.call()).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    const original = f.store.read('provision', f.plan.instance_id)!
    vi.mocked(f.dependencies.observe).mockResolvedValueOnce('not_dispatched')
    await expect(f.call()).resolves.toMatchObject({ prepared: true })
    expect(f.store.read('provision', f.plan.instance_id)?.operation_id).toBe(original.operation_id)
    expect(f.ledger.used()).toEqual({ memory_bytes: 400, pids: 8 });expect(f.store.list('provision')).toHaveLength(1)
  })

  it('does not publish half-completion when the real bounded database refuses the completion transaction', async () => {
    const f = fixture({ records: 9 })
    await expect(f.call()).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.published).toEqual([]);expect(f.slots.snapshot().slots).toEqual([])
    expect(f.ledger.used()).toEqual({ memory_bytes: 400, pids: 8 });expect(f.store.persistenceBlocked).toBe(true)
    expect(readExecutionPlatformCurrentRecord(f.state, 'core', f.ids[0])).toBeNull()
    expect(readExecutionPlatformCurrentRecord(f.state, 'control_slot', f.ids[0])).toBeNull()
    expect(readExecutionPlatformCurrentRecord(f.state, 'work_slot', f.ids[1])).toBeNull()
    expect(readExecutionPlatformCurrentRecord(f.state, 'provision', f.plan.instance_id)?.phase).toBe('preparing')
  })

  it('retries catalog publication after SQL completion without resetting Core or duplicating fixed B', async () => {
    const f = fixture();vi.mocked(f.dependencies.stage).mockReturnValueOnce(() => { throw new Error('catalog unavailable') })
    await expect(f.call()).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    expect(f.store.read('provision', f.plan.instance_id)?.phase).toBe('prepared')
    const core = f.store.read('core', f.ids[0])!, starting = { ...core, phase: 'starting' as const,
      launch: { startup_id: 'f0000000-0000-4000-8000-000000000001' } as never }
    f.store.commit([{ kind: 'core', key: f.ids[0], before: core, after: starting }])
    await expect(f.call()).resolves.toMatchObject({ prepared: true })
    expect(f.store.read('core', f.ids[0])).toEqual(starting)
    expect(f.ledger.used()).toEqual({ memory_bytes: 400, pids: 8 })
    expect(f.dependencies.prepare).toHaveBeenCalledOnce();expect(f.slots.snapshot().slots).toHaveLength(1)
    await f.call();expect(f.slots.snapshot().slots).toHaveLength(1)
  })

  it('routes a confirmed prior-boot repair through the existing prepared instance and leaves its original charge intact', async () => {
    const f = fixture(), repair = vi.fn(async () => true)
    f.dependencies.repairBoot = repair
    await f.call()
    expect(repair).not.toHaveBeenCalled()
    const original = f.store.read('provision', f.plan.instance_id), ledger = f.ledger.snapshot()
    await expect(f.call()).resolves.toMatchObject({ prepared: true })
    expect(repair).toHaveBeenCalledWith(f.plan, expect.any(Function), f.dependencies.stage)
    expect(f.dependencies.observe).not.toHaveBeenCalled()
    expect(f.dependencies.prepare).toHaveBeenCalledOnce()
    expect(f.store.read('provision', f.plan.instance_id)).toEqual(original)
    expect(f.ledger.snapshot()).toEqual(ledger)
  })

  it('retains same-UID exclusion during OS awaits while healthy B can acquire another charged task', async () => {
    const f = fixture(), service = f.open();let finish!:(value: LinuxExecutionPreparedInstance) => void
    vi.mocked(f.dependencies.prepare).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = service.prepare(62001, () => {});for (let i = 0; i < 10; i++) await Promise.resolve()
    await expect(service.prepare(62001, () => {})).rejects.toMatchObject({ code: 'OUTCOME_UNKNOWN' })
    const next = f.ledger.reserve({ instance_id: b.instance_id, runtime_id: 'original-b' }, 'b-second', amount)
    expect(next.status).toBe('reserved');expect(f.ledger.snapshot().commitments[0].state).toBe('committed')
    finish(f.prepared);await pending;expect(f.dependencies.prepare).toHaveBeenCalledOnce()
  })

  it('rejects changed registration during dispatch and refuses a replacement instance for the same UID', async () => {
    const f = fixture(), originalId = f.plan.instance_id
    vi.mocked(f.dependencies.prepare).mockImplementationOnce(async (_plan, _original, current) => {
      f.plan.account.data_dir = '/home/fixture-a/replacement'
      f.plan.instance_id = createHash('sha256').update('62001\0' + f.plan.account.data_dir).digest('hex')
      f.plan.baselines = f.plan.baselines.map(value => ({ ...value, instance_id: f.plan.instance_id }))
      current();return f.prepared
    })
    await expect(f.call()).rejects.toMatchObject({ code: 'STALE_INSTANCE' })
    expect(f.store.read('provision', originalId)?.phase).toBe('unknown')
    await expect(f.call()).rejects.toMatchObject({ code: 'STALE_INSTANCE' })
    expect(f.dependencies.prepare).toHaveBeenCalledOnce();expect(f.store.list('provision')).toHaveLength(1)
  })

  it.each(['control_identity', 'duplicate_work', 'baseline_limit'] as const)('does not publish an invalid prepared %s', async failure => {
    const f = fixture(), facts = structuredClone(f.prepared)
    if (failure === 'control_identity') facts.control.uid = 62002
    if (failure === 'duplicate_work') facts.work_slots.push(facts.work_slots[0])
    if (failure === 'baseline_limit') facts.work_slots[0].parent.memory_bytes++
    vi.mocked(f.dependencies.prepare).mockResolvedValueOnce(facts)
    await expect(f.call()).rejects.toThrow()
    expect(f.store.read('core', f.ids[0])).toBeNull();expect(f.slots.snapshot().slots).toEqual([])
    expect(f.ledger.used()).toEqual({ memory_bytes: 400, pids: 8 })
    expect(f.store.read('provision', f.plan.instance_id)?.phase).toBe('unknown')
  })
})
