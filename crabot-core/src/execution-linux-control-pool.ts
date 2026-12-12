import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { executionAccountBinding } from './execution-account-binding.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { copyLinuxExecutionControlPoolSlot } from './execution-resource-pool-slot.js'
import { copyExecutionManagedCoreRecord } from './execution-managed-core-record.js'
import type { LinuxExecutionControlPoolSlot } from './execution-control-pool-types.js'
import type { ExecutionControlPoolLease } from './execution-resource-types.js'
import type { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { LinuxExecutionManagedCoreLauncher } from './execution-managed-core-launcher.js'
import type { LinuxExecutionResourceSupervisor } from './execution-linux-resource-supervisor.js'
import type { ExecutionPoolBootSlotSource } from './execution-pool-boot-types.js'

type Account = ConstructorParameters<typeof LinuxExecutionManagedCoreLauncher>[0]['account']
interface Owner { lease: ExecutionControlPoolLease; core: LinuxExecutionManagedCoreLauncher }
interface Dependencies {
  assertOwner(): void
  account(uid: number): Account
  verifyAccount(account: Account): boolean
  /** Constructs the original fixed launcher only; no OS dispatch or business execution. */
  create(account: Account, slot: LinuxExecutionControlPoolSlot, lease: ExecutionControlPoolLease): LinuxExecutionManagedCoreLauncher
  assertWorkSettled(instance_id: string): void
  supervisor: Pick<LinuxExecutionResourceSupervisor, 'runControlPool' | 'verifyControlPoolParked'>
  source?(baseline_id: string): ExecutionPoolBootSlotSource
}
const fail = (code: 'NOT_READY' | 'CAPACITY_WAIT' | 'OUTCOME_UNKNOWN' | 'STALE_INSTANCE'): never => { throw new ExecutionControlError(code) }
const instance = (a: Account) => createHash('sha256').update(String(a.uid) + '\0' + a.data_dir).digest('hex')

/** Root-only control ownership. Registration and queries never acquire a platform position. */
export class LinuxExecutionControlPool {
  private readonly slots = new Map<string, LinuxExecutionControlPoolSlot>()
  private readonly owners = new Map<number, Owner>()
  private readonly settling = new Set<number>()

  constructor(slots: ReadonlyArray<LinuxExecutionControlPoolSlot>, private readonly node: string,
    private readonly store: ExecutionPlatformState, private readonly ledger: SqliteExecutionResourceLedger, private readonly dependencies: Dependencies) {
    this.available()
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || !Array.isArray(slots) || !slots.length || slots.length > 200) fail('NOT_READY')
    for (const value of slots) {
      const slot = copyLinuxExecutionControlPoolSlot(value), id = slot.baseline.baseline_id
      if (this.slots.has(id) || !isDeepStrictEqual(ledger.getPoolBaseline(id), slot.baseline)
        || !isDeepStrictEqual(store.read('pool_slot', id), slot)
        || [...this.slots.values()].some(other => slot.parent.cgroup_path === other.parent.cgroup_path
          || slot.parent.cgroup_path.startsWith(other.parent.cgroup_path + '/') || other.parent.cgroup_path.startsWith(slot.parent.cgroup_path + '/'))) fail('NOT_READY')
      this.slots.set(id, slot)
    }
    const original = ledger.snapshot().pool_baselines.filter(b => b.kind === 'control')
    if (original.length !== slots.length || original.some(b => !this.slots.has(b.baseline_id))) fail('NOT_READY')
  }

  get(uid: number): LinuxExecutionManagedCoreLauncher | undefined {
    const account = this.account(uid), lease = this.lease(account)
    if (!lease) { this.owners.delete(uid);return undefined }
    if (lease.state === 'reserved') return fail('NOT_READY')
    const stock = this.slot(lease.baseline_id), cached = this.owners.get(uid)
    let slot = stock
    if (lease.boot_id !== stock.identity.boot_id) {
      const source = this.dependencies.source?.(lease.baseline_id)
      if (!source || source.lease?.kind !== 'control' || !isDeepStrictEqual({...source.lease,state:lease.state},lease)
        || !isDeepStrictEqual({...source.slot,identity:stock.identity},stock) || source.slot.identity.boot_id !== lease.boot_id
        || !isDeepStrictEqual(source.core,this.store.read('core',lease.baseline_id))) return fail('OUTCOME_UNKNOWN')
      slot = copyLinuxExecutionControlPoolSlot(source.slot)
    }
    if (cached) {
      if (!isDeepStrictEqual({ ...lease, state: cached.lease.state }, cached.lease)) fail('STALE_INSTANCE')
      return cached.core
    }
    const core = this.dependencies.create(structuredClone(account), structuredClone(slot), structuredClone(lease))
    this.current(account, lease)
    this.owners.set(uid, { core, lease });return core
  }

  acquire(uid: number, assertCurrent: () => void): LinuxExecutionManagedCoreLauncher {
    if (this.settling.has(uid)) return fail('OUTCOME_UNKNOWN')
    assertCurrent()
    const account = this.account(uid)
    if (!account.enabled) return fail('NOT_READY')
    const held = this.lease(account)
    if (held && held.boot_id !== this.slot(held.baseline_id).identity.boot_id) return fail('OUTCOME_UNKNOWN')
    const original = this.get(uid)
    if (original) return original
    const occupied = new Set(this.ledger.snapshot().leases.map(row => row.baseline_id))
    for (const [id] of this.slots) {
      if (occupied.has(id)) continue
      const slot = this.slot(id), previous = this.store.read('core', id)
      // A malformed unleased Core is not permission to overwrite it or freeze the shared SQL writer.
      if (previous) {
        try {
          if (copyExecutionManagedCoreRecord(previous, { baseline_id: id, instance_id: previous.instance_id, uid: previous.uid,
            parent: this.peak(slot), identity: slot.identity }, this.node).phase !== 'idle') continue
        } catch { this.available();continue }
      }
      assertCurrent()
      if (!isDeepStrictEqual(this.account(uid), account)) return fail('STALE_INSTANCE')
      const reserved = this.ledger.reserveControlSlot(id, { instance_id: instance(account), uid, gid: account.gid,
        boot_id: slot.identity.boot_id, binding_sha256: executionAccountBinding(account), startup_id: randomUUID() })
      if (reserved.status !== 'reserved') continue
      const lease = this.ledger.commitControlSlot(reserved.lease)
      assertCurrent();this.current(account, lease)
      return this.get(uid) ?? fail('NOT_READY')
    }
    return fail('CAPACITY_WAIT')
  }

  /** Caller has stopped the original Core and work. This does not stop either on its behalf. */
  async settleStopped(uid: number, assertCurrent: () => void): Promise<void> {
    if (this.settling.has(uid)) return fail('OUTCOME_UNKNOWN')
    this.settling.add(uid)
    try {
      const account = this.account(uid), lease = this.lease(account)
      if (!lease) return
      if (lease.boot_id !== this.slot(lease.baseline_id).identity.boot_id) return fail('OUTCOME_UNKNOWN')
      const core = this.get(uid)
      if (!core) return fail('NOT_READY')
      const current = () => {
        assertCurrent();this.current(account, lease)
        if (this.owners.get(uid)?.core !== core || core.snapshot().phase !== 'idle') return fail('OUTCOME_UNKNOWN')
        this.dependencies.assertWorkSettled(lease.instance_id)
      }
      current()
      this.ledger.markControlSlotUnknown(lease)
      const parked = await this.dependencies.supervisor.runControlPool(lease, 'park_control', current)
      current()
      if (parked.state !== 'parked') return fail('OUTCOME_UNKNOWN')
      await this.dependencies.supervisor.verifyControlPoolParked(lease)
      current()
      if (!this.ledger.releaseControlSlot(lease, 'stopped')) return fail('OUTCOME_UNKNOWN')
      this.owners.delete(uid)
    } finally { this.settling.delete(uid) }
  }

  /** Cache retirement only, after the qualified owner has confirmed SQL and accounting. Never releases C or stops a process. */
  retireSettledOwner(original: ExecutionControlPoolLease): LinuxExecutionManagedCoreLauncher | undefined {
    this.available()
    if (original.kind !== 'control' || this.settling.has(original.uid) || !this.slots.has(original.baseline_id)
      || this.store.read('pool_lease', original.lease_id) !== null
      || this.ledger.snapshot().leases.some(row => row.lease_id === original.lease_id)) return fail('OUTCOME_UNKNOWN')
    const owner = this.owners.get(original.uid)
    if (!owner || owner.lease.lease_id !== original.lease_id) return undefined
    if (!isDeepStrictEqual({ ...owner.lease, state: original.state }, original)
      || this.store.read('core', original.baseline_id)?.launch?.startup_id === original.startup_id) return fail('OUTCOME_UNKNOWN')
    this.owners.delete(original.uid)
    return owner.core
  }

  private available(): void {
    this.dependencies.assertOwner();this.store.assertAvailable()
    if (this.ledger.persistenceBlocked) fail('NOT_READY')
  }
  private account(uid: number): Account {
    this.available()
    const account = structuredClone(this.dependencies.account(uid))
    if (!account || !Number.isSafeInteger(uid) || uid < 1 || account.uid !== uid || account.registration_binding !== undefined
      || this.dependencies.verifyAccount(account) !== true) return fail('STALE_INSTANCE')
    return account
  }
  private lease(account: Account): ExecutionControlPoolLease | undefined {
    const own = this.ledger.snapshot().leases.filter(row => row.kind === 'control' && (row.instance_id === instance(account) || row.uid === account.uid))
    if (own.length > 1) return fail('STALE_INSTANCE')
    const lease = own[0] as ExecutionControlPoolLease | undefined
    if (lease && (lease.instance_id !== instance(account) || lease.uid !== account.uid || lease.gid !== account.gid
      || lease.binding_sha256 !== executionAccountBinding(account))) return fail('STALE_INSTANCE')
    return lease
  }
  private slot(id: string): LinuxExecutionControlPoolSlot {
    this.available()
    const slot = this.slots.get(id)
    if (!slot || !isDeepStrictEqual(this.store.read('pool_slot', id), slot)
      || !isDeepStrictEqual(this.store.read('pool_baseline', id), slot.baseline)
      || !isDeepStrictEqual(this.ledger.getPoolBaseline(id), slot.baseline)) return fail('NOT_READY')
    return slot
  }
  private current(account: Account, lease: ExecutionControlPoolLease): void {
    const actual = this.account(account.uid), original = this.lease(actual)
    // The lease binds OS identity; mutable enabled/autostart policy does not replace that identity.
    if (!original || !isDeepStrictEqual({ ...original, state: lease.state }, lease)) fail('STALE_INSTANCE')
    this.slot(lease.baseline_id)
  }
  private peak(slot: LinuxExecutionControlPoolSlot) {
    return { ...slot.parent, memory_bytes: slot.baseline.resources.memory_bytes + slot.baseline.commitment_resources.memory_bytes,
      pids: slot.baseline.resources.pids + slot.baseline.commitment_resources.pids }
  }
}
