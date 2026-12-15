import { createHash } from 'node:crypto'
import path from 'node:path'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { DurableExecutionDomainRegistry } from './durable-execution-domain-registry.js'
import type { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'
import type { ExecutionDomainCoordinator } from './execution-domain-coordinator.js'
import type { LinuxExecutionManagedCoreLauncher } from './execution-managed-core-launcher.js'
import type { ExecutionResourceOwner } from './execution-resource-types.js'
import type { LinuxExecutionControlPool } from './execution-linux-control-pool.js'
import type { LinuxExecutionSlots } from './execution-linux-slots.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import type { ExecutionInstancePrepared, ExecutionInstanceRecovered, ExecutionStartupRequest, ExecutionStartupResult, ExecutionStartupState } from './execution-startup-types.js'

interface Account { uid: number; data_dir: string; enabled: boolean }
interface StartGuard { assertOwner(): void; release(): void }
export interface ExecutionStartupActor { uid: number; instance_id: string | null; peer: WorkerProcessIdentity }
export interface ExecutionStartupContext extends ExecutionStartupActor { isCurrent(): boolean }
interface Dependencies {
  deployment_mode?: 'system' | 'user'
  native: { inspectProcess(pid: number): WorkerProcessIdentity | null }
  accounts(): ReadonlyArray<Account>
  launchers: Pick<ReadonlyMap<number, LinuxExecutionManagedCoreLauncher>, 'size' | 'get'>
  controlPool?: Pick<LinuxExecutionControlPool, 'acquire' | 'settleStopped'>
  domains: Pick<DurableExecutionDomainRegistry, 'snapshot' | 'persistenceBlocked'>
  ledger: Pick<DurableExecutionResourceLedger, 'snapshot' | 'persistenceBlocked'>
  slots: Pick<LinuxExecutionSlots, 'snapshot' | 'persistenceBlocked'>
  coordinator: Pick<ExecutionDomainCoordinator, 'stopInstance' | 'hasWork' | 'notifyCapacityChanged'>
  assertOwner(): void
  assertControlProtection(): void
  acquireStartGuard?(): StartGuard
  assertAvailable(peer: WorkerProcessIdentity, uid: number, method: 'start_core' | 'stop_core' | 'prepare_instance' | 'recover_instance'): void | Promise<void>
  prepareInstance?(uid: number, assertCurrent: () => void): Promise<ExecutionInstancePrepared>
  recoverInstance?(uid: number, assertCurrent: () => void): Promise<ExecutionInstanceRecovered>
  retireMetadata?(uid:number,assertCurrent:()=>void):Promise<void>
}
const same = (a: WorkerProcessIdentity, b: WorkerProcessIdentity | null) => !!b && a.pid === b.pid && a.parent === b.parent
  && a.owner === b.owner && a.executable === b.executable && a.started === b.started
const fail = (code: 'UNAUTHORIZED' | 'STALE_INSTANCE' | 'NOT_READY' | 'OUTCOME_UNKNOWN'): never => { throw new ExecutionControlError(code) }
const instance = (account: Account) => createHash('sha256').update(String(account.uid) + '\0' + account.data_dir).digest('hex')

/** Lifecycle observes all work. Personal business admission excludes only its verified live runtime. */
export function hasUnsettledExecutionWork(records: Pick<Dependencies, 'domains' | 'ledger' | 'slots'>,
  instanceId: string, activeRuntime?: string): boolean {
  const outstanding = (owner: ExecutionResourceOwner) =>
    owner.instance_id === instanceId && (activeRuntime === undefined || owner.runtime_id !== activeRuntime)
  return records.domains.snapshot().domains.some(row => row.state !== 'stopped' && outstanding(row.owner))
    || records.ledger.snapshot().commitments.some(row => outstanding(row.owner))
    || records.slots.snapshot().slots.some(slot => slot.instance_id === instanceId && slot.lease !== null
      && (activeRuntime === undefined || slot.lease.owner.runtime_id !== activeRuntime))
}

function reportMetadataPending(uid:number,error:unknown):void {
  const code=error instanceof ExecutionControlError?error.code:'SERVICE_UNAVAILABLE'
  try{console.warn('[crabot-execution] 内部记录尚待整理，业务仍受原有准入检查。uid='+uid+' stage=retire_metadata code='+code
    +'。请核对 crabot-execution.service 日志，设施恢复后重试原实例的正常停止，不要手删状态或放宽限额。')}catch{}
}

/** Root service composition only. Uses real launchers/domains, never caller-selected programs. */
export class ExecutionStartupControl {
  private readonly busy = new Set<number>()
  private startsSuspended = false
  constructor(private readonly dependencies: Dependencies) {
    if (process.platform !== 'linux' || process.getuid?.() !== 0 || dependencies.launchers.size > 200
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

  suspendStarts(): void { this.startsSuspended = true }

  /** Only the local service lifecycle calls this with the OS shutdown gate closed. */
  async drainForShutdown(deadline: number, parallel: number, assertInstanceCurrent?: (uid: number)=>void): Promise<{ stopped: number; unsettled: number }> {
    if (!Number.isFinite(deadline) || !Number.isSafeInteger(parallel) || parallel < 1 || parallel > 256) return fail('NOT_READY')
    const d = this.dependencies
    const current = () => {
      d.assertOwner()
      if (!this.startsSuspended || performance.now() >= deadline) fail('NOT_READY')
    }
    current()
    const accounts = this.dependencies.accounts().slice()
    let stopped = 0, unsettled = 0, next = 0
    const drain = async () => {
      while (next < accounts.length && performance.now() < deadline) {
        const uid = accounts[next++].uid
        let held = false
        try {
          current()
          const launcher = d.launchers.get(uid)
          if (!launcher && !d.controlPool) continue
          const account = this.account(uid)
          const before = this.state(account, launcher)
          const occupied = d.controlPool && d.ledger.snapshot().leases.some(row => row.kind === 'control' && row.instance_id === before.instance_id)
          if (before.phase === 'idle' && before.work_settled && !occupied && !this.busy.has(uid)) continue
          assertInstanceCurrent?.(uid)
          if (this.busy.has(uid)) fail('OUTCOME_UNKNOWN')
          this.busy.add(uid);held = true
          await this.stopOwned(account, launcher, before, before.startup_id, current, current, true)
          stopped++
        } catch { unsettled++ }
        finally { if (held) this.busy.delete(uid) }
      }
    }
    await Promise.all(Array.from({ length: Math.min(accounts.length, parallel) }, drain))
    return { stopped, unsettled: unsettled + accounts.length - next }
  }

  async call(context: ExecutionStartupContext, request: ExecutionStartupRequest): Promise<ExecutionStartupResult> {
    this.current(context)
    if (context.uid !== 0 && (context.uid !== request.uid || request.method === 'prepare_instance' || request.method === 'recover_instance')) return fail('UNAUTHORIZED')
    const account = this.account(request.uid), id = instance(account)
    let startGuard: StartGuard | undefined
    const current = () => {
      this.current(context)
      startGuard?.assertOwner()
      const actual = this.account(request.uid)
      if (instance(actual) !== id || actual.enabled !== account.enabled) fail('STALE_INSTANCE')
    }
    const acceptStart = () => { if (this.startsSuspended) fail('NOT_READY') }
    if (request.method === 'prepare_instance' || request.method === 'recover_instance') {
      acceptStart()
      const recover = request.method === 'recover_instance'
      const handler = recover ? this.dependencies.recoverInstance?.bind(this.dependencies) : this.dependencies.prepareInstance?.bind(this.dependencies)
      if (!handler) return fail('NOT_READY')
      if (this.busy.has(account.uid)) return fail('OUTCOME_UNKNOWN')
      this.busy.add(account.uid)
      let dispatched = false
      const protectedCurrent = () => { acceptStart();this.dependencies.assertControlProtection();current() }
      try {
        await this.dependencies.assertAvailable(context.peer, account.uid, request.method);protectedCurrent()
        dispatched = true
        const result = await handler(account.uid, protectedCurrent);protectedCurrent()
        if (recover) {
          if (!result || Object.keys(result).sort().join(',') !== 'instance_id,prepared,settled,uid' || !('settled' in result)
            || result.uid !== account.uid || result.instance_id !== id || result.settled !== true || typeof result.prepared !== 'boolean') return fail('OUTCOME_UNKNOWN')
          return { ...result }
        }
        if (!result || Object.keys(result).sort().join(',') !== 'instance_id,prepared,uid'
          || result.uid !== account.uid || result.instance_id !== id || result.prepared !== true) return fail('OUTCOME_UNKNOWN')
        return { ...result }
      } catch (error) {
        if (error instanceof ExecutionControlError) throw error
        return fail(dispatched ? 'OUTCOME_UNKNOWN' : 'NOT_READY')
      } finally { this.busy.delete(account.uid) }
    }
    let launcher = this.dependencies.launchers.get(account.uid)
    if (!launcher && !this.dependencies.controlPool) return fail('NOT_READY')
    if (launcher && (launcher.snapshot().instance_id !== id || launcher.snapshot().uid !== account.uid)) return fail('NOT_READY')
    if (request.method === 'get_core') return this.state(account, launcher)
    if (request.method === 'check_controller') {
      if (context.uid !== account.uid || !launcher) return fail('UNAUTHORIZED')
      this.dependencies.assertControlProtection();current()
      const proof = launcher.checkController(context.peer);current()
      if (proof.instance_id !== id) return fail('UNAUTHORIZED')
      return proof
    }
    if (this.busy.has(account.uid)) return fail('OUTCOME_UNKNOWN')
    if (request.method === 'start_core') acceptStart()
    this.busy.add(account.uid)
    let dispatched = false
    try {
      if (request.method === 'start_core') {
        startGuard = this.dependencies.acquireStartGuard?.()
        current()
      }
      await this.dependencies.assertAvailable(context.peer, account.uid, request.method);current()
      const before = this.state(account, launcher)
      if (request.method === 'start_core') {
        acceptStart()
        if (!account.enabled || before.phase !== 'idle') return fail('NOT_READY')
        const personalManagement = this.dependencies.deployment_mode === 'user' && !this.dependencies.controlPool && !!launcher && !!startGuard
        if (!before.work_settled && (!personalManagement || this.dependencies.coordinator.hasWork(id))) return fail('NOT_READY')
        this.dependencies.assertControlProtection();current()
        if (before.work_settled && this.dependencies.retireMetadata) {
          try { await this.dependencies.retireMetadata(account.uid, current) }
          catch (error) {
            current();reportMetadataPending(account.uid, error)
            if (!personalManagement) return fail('NOT_READY')
            await this.dependencies.assertAvailable(context.peer, account.uid, 'start_core');current()
            if (this.dependencies.coordinator.hasWork(id)) return fail('NOT_READY')
          }
          acceptStart();this.dependencies.assertControlProtection();current()
        }
        dispatched = true
        launcher ??= this.dependencies.controlPool?.acquire(account.uid, () => { acceptStart();this.dependencies.assertControlProtection();current() })
        if (!launcher || this.state(account, launcher).phase !== 'idle') return fail('NOT_READY')
        await launcher.start(() => { acceptStart();this.dependencies.assertControlProtection();current() });current()
        const after = this.state(account, launcher)
        if (after.phase !== 'running' || !after.startup_id) return fail('OUTCOME_UNKNOWN')
        return after
      }
      if (request.method !== 'stop_core') return fail('NOT_READY')
      dispatched = true
      return await this.stopOwned(account, launcher, before, request.startup_id, current)
    } catch (error) {
      if (error instanceof ExecutionControlError) throw error
      return fail(dispatched ? 'OUTCOME_UNKNOWN' : 'NOT_READY')
    } finally {
      try { startGuard?.release() }
      catch { throw new ExecutionControlError(dispatched ? 'OUTCOME_UNKNOWN' : 'NOT_READY') }
      finally { this.busy.delete(account.uid) }
    }
  }

  private async stopOwned(account: Account, launcher: LinuxExecutionManagedCoreLauncher | undefined, before: ExecutionStartupState,
    startupId: string | null, current: () => void, verifyOwner = () => this.dependencies.assertOwner(),
    duringShutdown = false): Promise<ExecutionStartupState> {
    if (before.phase !== 'idle') {
      if (!launcher || !startupId || before.startup_id !== startupId) return fail('STALE_INSTANCE')
      if (duringShutdown) await launcher.stop(startupId, true)
      else await launcher.stop(startupId)
      current()
    }
    if (launcher && launcher.snapshot().phase !== 'idle') return fail('OUTCOME_UNKNOWN')
    // Core authority has been withdrawn. The neutral owner settles only this instance's work.
    await this.dependencies.coordinator.stopInstance(before.instance_id, verifyOwner);current()
    const after = this.state(account, launcher)
    if (after.phase !== 'idle' || !after.work_settled) return fail('OUTCOME_UNKNOWN')
    if(this.dependencies.retireMetadata) {
      try{await this.dependencies.retireMetadata(account.uid,current)}catch(error){
        current();reportMetadataPending(account.uid,error)
      }
      current()
    }
    if (this.dependencies.controlPool) {
      await this.dependencies.controlPool.settleStopped(account.uid, current)
      this.dependencies.assertOwner()
      this.dependencies.coordinator.notifyCapacityChanged()
      current()
      return this.state(account, this.dependencies.launchers.get(account.uid))
    }
    return after
  }

  private state(account: Account, launcher: LinuxExecutionManagedCoreLauncher | undefined): ExecutionStartupState {
    this.dependencies.assertOwner()
    const record = launcher?.snapshot(), id = instance(account), d = this.dependencies
    if (record && (record.instance_id !== id || record.uid !== account.uid)
      || !record && d.ledger.snapshot().leases.some(row => row.kind === 'control' && row.instance_id === id)
      || d.domains.persistenceBlocked || d.ledger.persistenceBlocked || d.slots.persistenceBlocked) return fail('NOT_READY')
    const work_settled = !d.coordinator.hasWork(id) && !hasUnsettledExecutionWork(d, id)
    return { uid: account.uid, instance_id: id, phase: record?.phase ?? 'idle', startup_id: record?.launch?.startup_id ?? null,
      controller: record?.birth ? { ...record.birth.controller } : null, work_settled }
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
