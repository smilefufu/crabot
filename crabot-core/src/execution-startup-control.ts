import { createHash } from 'node:crypto'
import path from 'node:path'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { DurableExecutionDomainRegistry } from './durable-execution-domain-registry.js'
import type { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'
import type { ExecutionDomainCoordinator } from './execution-domain-coordinator.js'
import type { LinuxExecutionManagedCoreLauncher } from './execution-managed-core-launcher.js'
import type { LinuxExecutionSlots } from './execution-linux-slots.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { ExecutionInstancePrepared, ExecutionStartupRequest, ExecutionStartupResult, ExecutionStartupState } from './execution-startup-types.js'

interface Account { uid: number; data_dir: string; enabled: boolean }
export interface ExecutionStartupActor { uid: number; instance_id: string | null; peer: WorkerProcessIdentity }
export interface ExecutionStartupContext extends ExecutionStartupActor { isCurrent(): boolean }
interface Dependencies {
  native: { inspectProcess(pid: number): WorkerProcessIdentity | null }
  accounts(): ReadonlyArray<Account>
  launchers: Pick<ReadonlyMap<number, LinuxExecutionManagedCoreLauncher>, 'size' | 'get'>
  domains: Pick<DurableExecutionDomainRegistry, 'snapshot' | 'persistenceBlocked'>
  ledger: Pick<DurableExecutionResourceLedger, 'snapshot' | 'persistenceBlocked'>
  slots: Pick<LinuxExecutionSlots, 'snapshot' | 'persistenceBlocked'>
  coordinator: Pick<ExecutionDomainCoordinator, 'stopInstance' | 'hasWork'>
  assertOwner(): void
  assertControlProtection(): void
  assertAvailable(peer: WorkerProcessIdentity, uid: number, method: 'start_core' | 'stop_core' | 'prepare_instance'): void | Promise<void>
  prepareInstance?(uid: number, assertCurrent: () => void): Promise<ExecutionInstancePrepared>
}
const same = (a: WorkerProcessIdentity, b: WorkerProcessIdentity | null) => !!b && a.pid === b.pid && a.parent === b.parent
  && a.owner === b.owner && a.executable === b.executable && a.started === b.started
const fail = (code: 'UNAUTHORIZED' | 'STALE_INSTANCE' | 'NOT_READY' | 'OUTCOME_UNKNOWN'): never => { throw new ExecutionControlError(code) }
const instance = (account: Account) => createHash('sha256').update(String(account.uid) + '\0' + account.data_dir).digest('hex')

/** Root service composition only. Uses real launchers/domains, never caller-selected programs. */
export class ExecutionStartupControl {
  private readonly busy = new Set<number>()
  constructor(private readonly dependencies: Dependencies) {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || dependencies.launchers.size > 99
      || typeof dependencies.assertOwner !== 'function' || typeof dependencies.assertAvailable !== 'function'
      || typeof dependencies.assertControlProtection !== 'function') fail('NOT_READY')
    dependencies.assertOwner()
  }

  authorize(peer: WorkerProcessIdentity): ExecutionStartupActor {
    try {
      this.dependencies.assertOwner()
      if (!peer || !/^(0|[1-9][0-9]*)$/.test(peer.owner) || !Number.isSafeInteger(peer.pid) || peer.pid < 1
        || !Number.isSafeInteger(peer.parent) || peer.parent < 0 || !peer.started || !path.isAbsolute(peer.executable)
        || !same(peer, this.dependencies.native.inspectProcess(peer.pid))) return fail('UNAUTHORIZED')
      const uid = Number(peer.owner)
      if (!Number.isSafeInteger(uid) || uid > 0xfffffffe) return fail('UNAUTHORIZED')
      const account = uid === 0 ? null : this.account(uid)
      if (account && !account.enabled) return fail('UNAUTHORIZED')
      return Object.freeze({ uid, instance_id: account ? instance(account) : null, peer: Object.freeze({ ...peer }) })
    } catch { return fail('UNAUTHORIZED') }
  }
  revalidate(actor: ExecutionStartupActor): void {
    const current = this.authorize(actor.peer)
    if (current.uid !== actor.uid || current.instance_id !== actor.instance_id) fail('STALE_INSTANCE')
  }

  async call(context: ExecutionStartupContext, request: ExecutionStartupRequest): Promise<ExecutionStartupResult> {
    this.current(context)
    if (context.uid !== 0 && (context.uid !== request.uid || request.method === 'prepare_instance')) return fail('UNAUTHORIZED')
    const account = this.account(request.uid), id = instance(account)
    const current = () => {
      this.current(context)
      const actual = this.account(request.uid)
      if (instance(actual) !== id || actual.enabled !== account.enabled) fail('STALE_INSTANCE')
    }
    if (request.method === 'prepare_instance') {
      if (!this.dependencies.prepareInstance) return fail('NOT_READY')
      if (this.busy.has(account.uid)) return fail('OUTCOME_UNKNOWN')
      this.busy.add(account.uid)
      let dispatched = false
      const protectedCurrent = () => { this.dependencies.assertControlProtection();current() }
      try {
        await this.dependencies.assertAvailable(context.peer, account.uid, request.method);protectedCurrent()
        dispatched = true
        const result = await this.dependencies.prepareInstance(account.uid, protectedCurrent);protectedCurrent()
        if (!result || Object.keys(result).sort().join(',') !== 'instance_id,prepared,uid'
          || result.uid !== account.uid || result.instance_id !== id || result.prepared !== true) return fail('OUTCOME_UNKNOWN')
        return { ...result }
      } catch (error) {
        if (error instanceof ExecutionControlError) throw error
        return fail(dispatched ? 'OUTCOME_UNKNOWN' : 'NOT_READY')
      } finally { this.busy.delete(account.uid) }
    }
    const launcher = this.dependencies.launchers.get(account.uid)
    if (!launcher || launcher.snapshot().instance_id !== id || launcher.snapshot().uid !== account.uid) return fail('NOT_READY')
    if (request.method === 'get_core') return this.state(account, launcher)
    if (request.method === 'check_controller') {
      if (context.uid !== account.uid) return fail('UNAUTHORIZED')
      this.dependencies.assertControlProtection();current()
      const proof = launcher.checkController(context.peer);current()
      if (proof.instance_id !== id) return fail('UNAUTHORIZED')
      return proof
    }
    if (this.busy.has(account.uid)) return fail('OUTCOME_UNKNOWN')
    this.busy.add(account.uid)
    let dispatched = false
    try {
      await this.dependencies.assertAvailable(context.peer, account.uid, request.method);current()
      const before = this.state(account, launcher)
      if (request.method === 'start_core') {
        if (!account.enabled || before.phase !== 'idle' || !before.work_settled) return fail('NOT_READY')
        this.dependencies.assertControlProtection();current()
        dispatched = true
        await launcher.start(() => { this.dependencies.assertControlProtection();current() });current()
        const after = this.state(account, launcher)
        if (after.phase !== 'running' || !after.startup_id) return fail('OUTCOME_UNKNOWN')
        return after
      }
      if (request.method !== 'stop_core') return fail('NOT_READY')
      if (before.phase !== 'idle') {
        if (before.startup_id !== request.startup_id) return fail('STALE_INSTANCE')
        dispatched = true
        await launcher.stop(request.startup_id);current()
      }
      if (launcher.snapshot().phase !== 'idle') return fail('OUTCOME_UNKNOWN')
      // Core authority has been withdrawn. The neutral owner path settles old work without a fake Core peer.
      dispatched = true
      await this.dependencies.coordinator.stopInstance(id, () => this.dependencies.assertOwner());current()
      const after = this.state(account, launcher)
      if (after.phase !== 'idle' || !after.work_settled) return fail('OUTCOME_UNKNOWN')
      return after
    } catch (error) {
      if (error instanceof ExecutionControlError) throw error
      return fail(dispatched ? 'OUTCOME_UNKNOWN' : 'NOT_READY')
    } finally { this.busy.delete(account.uid) }
  }

  private state(account: Account, launcher: LinuxExecutionManagedCoreLauncher): ExecutionStartupState {
    this.dependencies.assertOwner()
    const record = launcher.snapshot(), id = instance(account), d = this.dependencies
    if (record.instance_id !== id || record.uid !== account.uid || d.domains.persistenceBlocked || d.ledger.persistenceBlocked || d.slots.persistenceBlocked) return fail('NOT_READY')
    const work_settled = !d.coordinator.hasWork(id) && !d.domains.snapshot().domains.some(r => r.owner.instance_id === id && r.state !== 'stopped')
      && !d.ledger.snapshot().commitments.some(c => c.owner.instance_id === id)
      && !d.slots.snapshot().slots.some(slot => slot.instance_id === id && slot.lease !== null)
    return { uid: account.uid, instance_id: id, phase: record.phase, startup_id: record.launch?.startup_id ?? null,
      controller: record.birth ? { ...record.birth.controller } : null, work_settled }
  }
  private account(uid: number): Account {
    const entries = this.dependencies.accounts().filter(a => a.uid === uid)
    if (entries.length !== 1 || !Number.isSafeInteger(uid) || uid < 1 || uid > 0xfffffffe) return fail('UNAUTHORIZED')
    const a = entries[0]
    if (typeof a.enabled !== 'boolean' || typeof a.data_dir !== 'string' || a.data_dir === '/' || path.resolve(a.data_dir) !== a.data_dir || /[\0\r\n]/.test(a.data_dir)) return fail('UNAUTHORIZED')
    return { uid: a.uid, data_dir: a.data_dir, enabled: a.enabled }
  }
  private current(context: ExecutionStartupContext): void {
    if (!context.isCurrent()) fail('STALE_INSTANCE')
    this.revalidate(context)
  }
}
