import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { executionAccountBinding } from './execution-account-binding.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { ExecutionResourceOwner, ExecutionResourceVector } from './execution-resource-types.js'
import type { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { LinuxExecutionSlots } from './execution-linux-slots.js'
import type { LinuxExecutionManagedCoreLauncher } from './execution-managed-core-launcher.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'

type Account = ConstructorParameters<typeof LinuxExecutionManagedCoreLauncher>[0]['account']
interface Dependencies {
  assertOwner(): void
  account(instance_id: string): Account | undefined
  verifyAccount(account: Account): boolean
  /** Root's original actor/runtime/Core gate, never an employee-provided callback. */
  assertCurrent(owner: ExecutionResourceOwner, account: Account): void
}

/** System-mode allocator for the existing fair queue; no C commit, Native dispatch or business execution. */
export class LinuxExecutionWorkPool {
  constructor(private readonly slots: LinuxExecutionSlots, private readonly ledger: SqliteExecutionResourceLedger,
    private readonly store: ExecutionPlatformState, private readonly dependencies: Dependencies) {
    this.available()
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || !slots.poolSlots().length) throw new ExecutionControlError('NOT_READY')
  }

  /** Read-only opportunity for an already authenticated Core. Actual execution still needs its original admission. */
  turnCapacity(owner: ExecutionResourceOwner): { available: number; canStart: boolean; reusable: boolean } {
    this.available()
    const account = this.account(owner), binding = executionAccountBinding(account)
    const fixed = this.slots.poolSlots(), { resources, commitment_resources: work } = fixed[0].baseline
    // The installed profile defines the same full Work+Auxiliary commitment for every position.
    if (fixed.some(({ baseline }) => !isDeepStrictEqual(baseline.resources, resources)
      || !isDeepStrictEqual(baseline.commitment_resources, work))) throw new ExecutionControlError('NOT_READY')
    const free = this.slots.availablePoolSlots(), platform = this.ledger.remaining()
    const available = Math.min(free.length, Math.floor(platform.memory_bytes / work.memory_bytes), Math.floor(platform.pids / work.pids))
    for (let i = 0; i < available; i++) this.verifySlot(free[i])

    const snapshot = this.ledger.snapshot(), own = snapshot.leases.filter(lease =>
      (lease.kind === 'control' ? lease.instance_id : lease.owner.instance_id) === owner.instance_id)
    if (own.some(lease => lease.uid !== account.uid || lease.gid !== account.gid || lease.binding_sha256 !== binding)) {
      throw new ExecutionControlError('STALE_INSTANCE')
    }
    const personal = this.ledger.remaining(owner.instance_id), assigned = own.filter(lease => lease.kind === 'work')
    const canStart = assigned.length < 2 && resources.memory_bytes + work.memory_bytes <= personal.memory_bytes
      && resources.pids + work.pids <= personal.pids
    const reusable = assigned.some(lease => {
      if (lease.kind !== 'work' || lease.owner.runtime_id !== owner.runtime_id
        || !/^mcp-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(lease.execution_id)) return false
      const commitment = snapshot.commitments.find(c => c.commitment_id === lease.commitment_id)
      const domain = this.store.read('domain', lease.domain_id)
      if (commitment?.state !== 'committed' || !domain || domain.state !== 'ready' || domain.stop_requested || !domain.sandbox_id) return false
      // poolAllocation rechecks the boot, full commitment, original domain identity and fixed position.
      const active = this.slots.poolAllocation(domain)
      return active.lease?.state === 'assigned' && isDeepStrictEqual(this.store.read('work_slot', lease.baseline_id), active)
        && isDeepStrictEqual(this.store.read('pool_lease', lease.lease_id), lease)
        && isDeepStrictEqual(this.store.read('commitment', commitment.commitment_id), commitment)
    })
    return { available, canStart, reusable }
  }

  reserve(owner: ExecutionResourceOwner, execution_id: string, resources: ExecutionResourceVector): ReturnType<SqliteExecutionResourceLedger['reserve']> {
    this.available()
    if (![resources?.memory_bytes, resources?.pids].every(value => Number.isSafeInteger(value) && value > 0)) throw new ExecutionControlError('NOT_READY')
    const account = this.account(owner)
    const fixed = this.slots.poolSlots(), fits = fixed.filter(slot => resources.memory_bytes <= slot.baseline.commitment_resources.memory_bytes
      && resources.pids <= slot.baseline.commitment_resources.pids)
    if (!fits.length) throw new ExecutionControlError('NOT_READY')
    const available = this.slots.availablePoolSlots(), ids = new Set(fits.map(slot => slot.baseline.baseline_id))
    for (const slot of available) {
      const id = slot.baseline.baseline_id
      if (!ids.has(id)) continue
      this.available()
      if (!isDeepStrictEqual(this.account(owner), account)) throw new ExecutionControlError('STALE_INSTANCE')
      this.verifySlot(slot)
      // The ledger reserves the fixed full C, lease and initial domain together, even for a smaller role profile.
      const result = this.ledger.reserveWorkSlot(id, { owner: { ...owner }, execution_id, domain_id: randomUUID(), uid: account.uid, gid: account.gid,
        binding_sha256: executionAccountBinding(account), boot_id: slot.identity.boot_id })
      if (result.status === 'reserved') return result
      if (result.scope === 'instance') return result
    }
    return { status: 'capacity_wait', scope: 'platform' }
  }

  private verifySlot(slot: LinuxExecutionResourcePoolSlot): void {
    const id = slot.baseline.baseline_id
    if (!isDeepStrictEqual(this.store.read('pool_slot', id), slot) || !isDeepStrictEqual(this.store.read('pool_baseline', id), slot.baseline)
      || !isDeepStrictEqual(this.ledger.getPoolBaseline(id), slot.baseline)) throw new ExecutionControlError('NOT_READY')
  }

  private available(): void {
    this.dependencies.assertOwner();this.store.assertAvailable()
    if (this.ledger.persistenceBlocked || this.slots.persistenceBlocked) throw new ExecutionControlError('SERVICE_UNAVAILABLE')
  }
  private account(owner: ExecutionResourceOwner): Account {
    const account = structuredClone(this.dependencies.account(owner.instance_id))
    if (!account || !Number.isSafeInteger(account.uid) || account.uid < 1 || account.uid > 0xfffffffe
      || !Number.isSafeInteger(account.gid) || account.gid < 0 || account.gid > 0xfffffffe
      || account.registration_binding !== undefined || !account.enabled || this.dependencies.verifyAccount(account) !== true
      || createHash('sha256').update(String(account.uid) + '\0' + account.data_dir).digest('hex') !== owner.instance_id) throw new ExecutionControlError('STALE_INSTANCE')
    this.dependencies.assertCurrent({ ...owner }, structuredClone(account))
    return account
  }
}
