import { createHash, randomUUID } from 'node:crypto'
import { executionAccountBinding } from './execution-account-binding.js'
import { isDeepStrictEqual } from 'node:util'
import path from 'node:path'
import type { LinuxExecutionManagedCoreLauncher } from './execution-managed-core-launcher.js'
import type { LinuxExecutionControlSlot } from './execution-control-reclaim-types.js'
import type { LinuxExecutionResourceSlot } from './execution-opensandbox-types.js'
import type { ExecutionResourceBaseline, ExecutionResourceVector } from './execution-resource-types.js'
import { hasExecutionInstanceProvisionShape, type ExecutionInstanceProvision } from './execution-platform-state-types.js'
import type { ExecutionInstancePrepared } from './execution-startup-types.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import type { LinuxExecutionAccount } from './execution-linux-resources.js'
import { copyExecutionControlSlot } from './execution-control-reclaim.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'

type Account = ConstructorParameters<typeof LinuxExecutionManagedCoreLauncher>[0]['account']
export interface LinuxExecutionInstancePlan {
  account: Account
  instance_id: string
  profile_sha256: string
  limit: ExecutionResourceVector
  baselines: ExecutionResourceBaseline[]
  control_baseline_id: string
  resources: LinuxExecutionAccount
  wait_ms: number
}
export interface LinuxExecutionPreparedInstance {
  control: LinuxExecutionControlSlot
  work_slots: LinuxExecutionResourceSlot[]
}
interface Dependencies {
  assertOwner(): void
  resolve(uid: number): LinuxExecutionInstancePlan
  qualify(): Promise<boolean>
  verifyWorkspaceSource?(plan: LinuxExecutionInstancePlan, assertCurrent: () => void): void
  prepare(plan: LinuxExecutionInstancePlan, original: ExecutionInstanceProvision, assertCurrent: () => void): Promise<LinuxExecutionPreparedInstance>
  /** Read-only original-effect observation. not_dispatched requires proof of no prior OS dispatch. */
  observe(plan: LinuxExecutionInstancePlan, original: ExecutionInstanceProvision, assertCurrent: () => void): Promise<LinuxExecutionPreparedInstance | 'not_dispatched' | null>
  repairBoot?(plan: LinuxExecutionInstancePlan, assertCurrent: () => void, stage: Dependencies['stage']): Promise<boolean>
  /** Validate the exact live catalog delta now; the returned synchronous closure publishes after SQL commit. */
  stage(plan: LinuxExecutionInstancePlan, prepared: LinuxExecutionPreparedInstance): () => void
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex')
const failure = (code: 'NOT_READY' | 'OUTCOME_UNKNOWN' | 'CAPACITY_WAIT' | 'STALE_INSTANCE'): never => { throw new ExecutionControlError(code) }
const immutable = (slot: LinuxExecutionResourceSlot) => ({ ...slot, lease: null })
export function executionInstanceBinding(plan: LinuxExecutionInstancePlan): string {
  const a = plan.account
  return executionAccountBinding(a)
}

/** Root-only state machine. SQL transactions never include OS preparation or live catalog callbacks. */
export class LinuxExecutionInstanceProvisioner {
  private readonly busy = new Set<number>()
  constructor(private readonly store: ExecutionPlatformState, private readonly ledger: SqliteExecutionResourceLedger, private readonly dependencies: Dependencies) {}

  async prepare(uid: number, assertCurrent: () => void): Promise<ExecutionInstancePrepared> {
    if (this.busy.has(uid)) return failure('OUTCOME_UNKNOWN')
    this.busy.add(uid)
    let original: ExecutionInstanceProvision | null = null
    try {
      const plan = this.plan(uid), current = () => {
        this.dependencies.assertOwner();this.store.assertAvailable();assertCurrent()
        if (!isDeepStrictEqual(this.plan(uid), plan)) failure('STALE_INSTANCE')
      }
      current()
      if (await this.dependencies.qualify() !== true) return failure('NOT_READY')
      current()
      if (this.store.list('provision').some(item => item.uid === uid && item.instance_id !== plan.instance_id)
        || this.store.list('control_slot').some(item => item.uid === uid && item.instance_id !== plan.instance_id)) return failure('STALE_INSTANCE')
      original = this.store.read('provision', plan.instance_id)
      if (!original) {
        this.dependencies.verifyWorkspaceSource?.(plan, current)
        current()
        original = { version: 1, operation_id: randomUUID(), uid, instance_id: plan.instance_id,
          binding_sha256: executionInstanceBinding(plan), profile_sha256: plan.profile_sha256, phase: 'reserved' }
        const reserved = this.ledger.registerProvision({ instance_id: plan.instance_id, limit: plan.limit }, plan.baselines, original)
        if (reserved.status === 'capacity_wait') return failure('CAPACITY_WAIT')
      }
      this.original(plan, original)
      if (original.phase === 'prepared' && this.dependencies.repairBoot
        && await this.dependencies.repairBoot(plan, current, this.dependencies.stage)) {
        current()
        return { uid, instance_id: plan.instance_id, prepared: true }
      }
      let prepared: LinuxExecutionPreparedInstance | 'not_dispatched' | null
      if (original.phase === 'reserved') prepared = 'not_dispatched'
      else { prepared = await this.dependencies.observe(structuredClone(plan), structuredClone(original), current);current() }
      if (original.phase === 'prepared') {
        if (!prepared || prepared === 'not_dispatched') return failure('OUTCOME_UNKNOWN')
        const value = this.prepared(plan, prepared)
        const core = this.store.read('core', value.control.baseline_id)
        if (!core || core.version !== 1 || core.uid !== uid || core.instance_id !== plan.instance_id
          || !['idle', 'starting', 'running', 'stopping'].includes(core.phase)) return failure('OUTCOME_UNKNOWN')
        if (!isDeepStrictEqual(this.store.read('control_slot', value.control.baseline_id), value.control)
          || value.work_slots.some(slot => {
            const row = this.store.read('work_slot', slot.baseline_id)
            return !row || !isDeepStrictEqual(immutable(row), immutable(slot))
          })) return failure('OUTCOME_UNKNOWN')
        const publish = this.dependencies.stage(structuredClone(plan), structuredClone(value));current();publish()
        return { uid, instance_id: plan.instance_id, prepared: true }
      }
      if (prepared === 'not_dispatched') {
        // The durable intent precedes the sole fixed OS preparation attempt, including an explicitly proven retry.
        const next = { ...original, phase: 'preparing' as const }
        this.store.commit([{ kind: 'provision', key: plan.instance_id, before: original, after: next }]);original = next
        current();prepared = await this.dependencies.prepare(structuredClone(plan), structuredClone(original), current);current()
      }
      if (!prepared) return failure('OUTCOME_UNKNOWN')
      const value = this.prepared(plan, prepared), publish = this.dependencies.stage(structuredClone(plan), structuredClone(value))
      current()
      const core = { version: 1 as const, baseline_id: value.control.baseline_id, instance_id: plan.instance_id, uid, phase: 'idle' as const, launch: null, birth: null }
      this.store.commit([
        { kind: 'control_slot', key: value.control.baseline_id, before: null, after: value.control },
        { kind: 'core', key: core.baseline_id, before: null, after: core },
        ...value.work_slots.map(after => ({ kind: 'work_slot' as const, key: after.baseline_id, before: null, after })),
        { kind: 'provision', key: plan.instance_id, before: original, after: { ...original, phase: 'prepared' } },
      ])
      publish()
      return { uid, instance_id: plan.instance_id, prepared: true }
    } catch (error) {
      if (original) {
        // A failed completion transaction can already have committed. Never downgrade a completed original.
        try {
          this.dependencies.assertOwner()
          const actual = this.store.read('provision', original.instance_id)
          if (actual && actual.operation_id === original.operation_id && actual.phase !== 'prepared' && actual.phase !== 'unknown') {
            this.store.commit([{ kind: 'provision', key: actual.instance_id, before: actual, after: { ...actual, phase: 'unknown' } }])
          }
        } catch { /* Retain the durable original and shared blocked state; never invent rollback of OS effects. */ }
      }
      if (error instanceof ExecutionControlError) throw error
      return failure(original ? 'OUTCOME_UNKNOWN' : 'NOT_READY')
    } finally { this.busy.delete(uid) }
  }

  private plan(uid: number): LinuxExecutionInstancePlan {
    this.dependencies.assertOwner();this.store.assertAvailable()
    const plan = structuredClone(this.dependencies.resolve(uid))
    if (!Number.isSafeInteger(uid) || uid < 1 || uid > 0xfffffffe || plan.account?.uid !== uid
      || plan.instance_id !== hash(uid + '\0' + plan.account.data_dir) || !/^[a-f0-9]{64}$/.test(plan.profile_sha256)
      || !controlUuid(plan.control_baseline_id) || !Array.isArray(plan.baselines) || plan.baselines.length < 2
      || new Set(plan.baselines.map(b => b.baseline_id)).size !== plan.baselines.length
      || !plan.baselines.some(b => b.baseline_id === plan.control_baseline_id)
      || plan.baselines.some(b => b.instance_id !== plan.instance_id || !controlUuid(b.baseline_id))
      || !Number.isSafeInteger(plan.wait_ms) || plan.wait_ms < 1 || plan.wait_ms > 2147483647
      || plan.resources?.uid !== uid || plan.resources.gid !== plan.account.gid || !(plan.resources.workspaces instanceof Map)) return failure('NOT_READY')
    const parent = plan.resources.parent
    if (!parent || Object.keys(parent).sort().join(',') !== 'cgroup_path,memory_bytes,nano_cpus,parent,pids'
      || typeof parent.cgroup_path !== 'string' || parent.cgroup_path !== path.resolve(parent.cgroup_path) || /[\0\r\n]/.test(parent.cgroup_path)
      || !/^[A-Za-z0-9_-]{1,220}\.slice$/.test(parent.parent) || path.basename(parent.cgroup_path) !== parent.parent
      || ![parent.memory_bytes, parent.pids, parent.nano_cpus].every(n => Number.isSafeInteger(n) && n > 0)
      || parent.memory_bytes > plan.limit.memory_bytes || parent.pids > plan.limit.pids) return failure('NOT_READY')
    return plan
  }

  private original(plan: LinuxExecutionInstancePlan, value: ExecutionInstanceProvision): void {
    if (!hasExecutionInstanceProvisionShape(value)
      || value.version !== 1 || !controlUuid(value.operation_id) || value.uid !== plan.account.uid || value.instance_id !== plan.instance_id
      || value.binding_sha256 !== executionInstanceBinding(plan) || value.profile_sha256 !== plan.profile_sha256
      || !['reserved', 'preparing', 'prepared', 'unknown'].includes(value.phase)
      || !isDeepStrictEqual(this.store.read('instance', plan.instance_id), { instance_id: plan.instance_id, limit: plan.limit })
      || plan.baselines.some(b => !isDeepStrictEqual(this.store.read('baseline', b.baseline_id), b)
        || !isDeepStrictEqual(this.ledger.getBaseline(b.baseline_id), b))) failure('NOT_READY')
  }

  private prepared(plan: LinuxExecutionInstancePlan, value: LinuxExecutionPreparedInstance): LinuxExecutionPreparedInstance {
    const control = copyExecutionControlSlot(value.control), baseline = plan.baselines.find(b => b.baseline_id === control.baseline_id)
    if (control.baseline_id !== plan.control_baseline_id || control.instance_id !== plan.instance_id || control.uid !== plan.account.uid
      || control.parent.memory_bytes !== baseline?.resources.memory_bytes || control.parent.pids !== baseline?.resources.pids
      || !Array.isArray(value.work_slots) || value.work_slots.length !== plan.baselines.length - 1
      || new Set(value.work_slots.map(slot => slot.baseline_id)).size !== value.work_slots.length
      || value.work_slots.some(slot => slot.instance_id !== plan.instance_id || slot.baseline_id === control.baseline_id || slot.lease !== null
        || path.dirname(slot.parent.cgroup_path) !== plan.resources.parent.cgroup_path
        || !plan.baselines.some(b => b.baseline_id === slot.baseline_id && b.resources.memory_bytes === slot.parent.memory_bytes && b.resources.pids === slot.parent.pids))) {
      return failure('NOT_READY')
    }
    return { control, work_slots: structuredClone(value.work_slots) }
  }
}
