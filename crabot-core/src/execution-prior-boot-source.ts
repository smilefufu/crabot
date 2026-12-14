import { isDeepStrictEqual } from 'node:util'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { copyExecutionControlSlot } from './execution-control-reclaim.js'
import { installedExecutionInstanceParents } from './execution-installed-catalog.js'
import { copyExecutionManagedCoreRecord } from './execution-managed-core-record.js'
import { executionInstanceBinding, type LinuxExecutionInstancePlan } from './execution-linux-instance-provisioner.js'
import { copyLinuxResourceIdentity, copyResourceFloor } from './execution-resource-floor.js'
import { hasExecutionInstanceProvisionShape } from './execution-platform-state-types.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionResourceLease, LinuxExecutionResourceOperationRecord } from './execution-opensandbox-types.js'
import type { LinuxExecutionControlReclaimRecord } from './execution-control-reclaim-types.js'

type State = Pick<ExecutionPlatformState, 'read' | 'list' | 'assertAvailable'>
const invalid = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
function keys(value: unknown, expected: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== expected) invalid()
}
const identifier = (value: string) => typeof value === 'string' && value.length > 0 && value.length <= 256
  && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
const positive = (value: number) => Number.isSafeInteger(value) && value > 0
function dispatchRecord(row: LinuxExecutionResourceOperationRecord | LinuxExecutionControlReclaimRecord): void {
  keys(row, 'helper_exit,helper_invocation_id,observed_result,phase,request,version')
  if (row.version !== 1 || !['prepared', 'dispatching', 'confirmed', 'retired'].includes(row.phase)
    || row.request?.version !== 1 || !controlUuid(row.request.operation_id)) invalid()
}
const leaseBinding = (value: LinuxExecutionResourceLease) => ({
  lease_id: value.lease_id, domain_id: value.domain_id, owner: value.owner, execution_id: value.execution_id,
  commitment_id: value.commitment_id, resources: value.resources,
})

/** Captures old ownership and accounting; neither boot changes nor this snapshot prove exit. */
export function readExecutionPriorBootSource(store: State, plan: LinuxExecutionInstancePlan, profile: LinuxExecutionInstalledProfile,
  bootId: string, node: string) {
  store.assertAvailable()
  const id = plan.instance_id, provision = store.read('provision', id)
  if (!controlUuid(bootId) || !plan.account.enabled || !provision || !hasExecutionInstanceProvisionShape(provision)
    || provision.version !== 1 || provision.phase !== 'prepared' || !controlUuid(provision.operation_id)
    || provision.uid !== plan.account.uid || provision.instance_id !== id || provision.binding_sha256 !== executionInstanceBinding(plan)
    || provision.profile_sha256 !== plan.profile_sha256 || !isDeepStrictEqual(store.read('instance', id), { instance_id: id, limit: plan.limit })
    || plan.baselines.some(baseline => !isDeepStrictEqual(store.read('baseline', baseline.baseline_id), baseline))
    || store.list('provision').some(row => row.uid === plan.account.uid && row.instance_id !== id)
    || store.list('control_slot').some(row => row.uid === plan.account.uid && row.instance_id !== id)) return invalid()
  const parents = installedExecutionInstanceParents(plan, profile), rawControl = store.read('control_slot', plan.control_baseline_id)
  if (store.list('control_slot').filter(row => row.instance_id === id).length !== 1
    || store.list('baseline').filter(row => row.instance_id === id).length !== plan.baselines.length) return invalid()
  if (!rawControl) return invalid()
  const control = copyExecutionControlSlot(rawControl), source_boot_id = control.identity.boot_id
  if (source_boot_id === bootId || control.instance_id !== id || control.uid !== plan.account.uid
    || !isDeepStrictEqual(control.parent, parents.control)) return invalid()
  const rawCore = store.read('core', control.baseline_id)
  if (!rawCore) return invalid()
  const core = copyExecutionManagedCoreRecord(rawCore, control, node, plan.account.registration_binding)
  const slots = store.list('work_slot').filter(row => row.instance_id === id)
  if (slots.length !== parents.slots.length) return invalid()
  const work_slots = plan.baselines.filter(row => row.baseline_id !== plan.control_baseline_id).map((baseline, index) => {
    const slot = slots.find(row => row.baseline_id === baseline.baseline_id)
    keys(slot, 'baseline_id,identity,instance_id,lease,parent')
    if (!slot || !isDeepStrictEqual(slot.parent, parents.slots[index]) || copyLinuxResourceIdentity(slot.identity).boot_id !== source_boot_id) return invalid()
    if (slot.lease !== null) {
      const lease = slot.lease
      keys(lease, 'commitment_id,domain_id,execution_id,lease_id,owner,resource_floor,resources,state')
      keys(lease.owner, 'instance_id,runtime_id');keys(lease.resources, 'memory_bytes,pids')
      if (!controlUuid(lease.lease_id) || !controlUuid(lease.domain_id) || !identifier(lease.commitment_id) || !identifier(lease.execution_id)
        || lease.owner.instance_id !== id || !identifier(lease.owner.runtime_id)
        || !['assigned', 'reclaiming', 'sealed', 'unknown'].includes(lease.state) || !Object.values(lease.resources).every(positive)) return invalid()
      if (lease.resource_floor !== null) {
        const floor = copyResourceFloor(lease.resource_floor, baseline)
        if (floor.lease_id !== lease.lease_id || !isDeepStrictEqual(floor.identity, slot.identity)) return invalid()
      }
      if (lease.state === 'sealed' && !lease.resource_floor || lease.state === 'assigned' && lease.resource_floor) return invalid()
    }
    return slot
  })
  const commitments = store.list('commitment').filter(row => row.owner.instance_id === id)
  const leased = work_slots.filter(row => row.lease !== null)
  if (new Set(leased.map(row => row.lease!.domain_id)).size !== leased.length
    || new Set(leased.map(row => row.lease!.commitment_id)).size !== leased.length
    || new Set(leased.map(row => row.lease!.lease_id)).size !== leased.length) return invalid()
  const domains = store.list('domain').filter(row => row.owner.instance_id === id && (row.state !== 'stopped'
    || commitments.some(held => held.commitment_id === row.commitment_id) || leased.some(slot => slot.lease!.domain_id === row.domain_id)))
  for (const domain of domains) {
    keys(domain, 'commitment_id,domain_id,execution_id,owner,sandbox_id,state,stop_requested');keys(domain.owner, 'instance_id,runtime_id')
    if (!controlUuid(domain.domain_id) || !identifier(domain.execution_id) || !identifier(domain.commitment_id) || !identifier(domain.owner.runtime_id)
      || domain.sandbox_id !== null && !controlUuid(domain.sandbox_id)
      || !['preparing', 'ready', 'stopping', 'unknown', 'stopped'].includes(domain.state) || typeof domain.stop_requested !== 'boolean') return invalid()
    const held = commitments.find(row => row.commitment_id === domain.commitment_id)
    const slot = leased.find(row => row.lease!.domain_id === domain.domain_id), lease = slot?.lease
    if (held && (held.execution_id !== domain.execution_id || !isDeepStrictEqual(held.owner, domain.owner))) return invalid()
    if (held?.state === 'reserved' && (domain.state !== 'preparing' || lease)) return invalid()
    if (!held && (domain.state !== 'stopped' || !lease?.resource_floor)) return invalid()
    if (lease && (lease.commitment_id !== domain.commitment_id || lease.execution_id !== domain.execution_id
      || !isDeepStrictEqual(lease.owner, domain.owner) || held && !isDeepStrictEqual(lease.resources, held.resources))) return invalid()
  }
  for (const held of commitments) {
    keys(held, 'commitment_id,execution_id,owner,resources,state');keys(held.owner, 'instance_id,runtime_id');keys(held.resources, 'memory_bytes,pids')
    if (!identifier(held.commitment_id) || !identifier(held.execution_id) || !identifier(held.owner.runtime_id)
      || !['reserved', 'committed', 'unknown'].includes(held.state) || !Object.values(held.resources).every(positive)
      || domains.filter(domain => domain.commitment_id === held.commitment_id).length !== 1) return invalid()
  }
  if (leased.some(slot => !domains.some(domain => domain.domain_id === slot.lease!.domain_id))) return invalid()
  const control_dispatch = store.read('control_dispatch', control.baseline_id)
  if (control_dispatch) {
    dispatchRecord(control_dispatch)
    if (control_dispatch.request.kind !== 'reclaim_control' || !isDeepStrictEqual(control_dispatch.request.slot, control)) return invalid()
  }
  const work_dispatches = work_slots.flatMap(slot => {
    const row = store.read('work_dispatch', slot.baseline_id)
    if (!row) return []
    dispatchRecord(row)
    if (!['activate', 'reclaim'].includes(row.request.kind)
      || !isDeepStrictEqual({ ...row.request.slot, lease: null }, { ...slot, lease: null })
      || row.request.slot.lease === null || row.request.slot.lease.owner.instance_id !== id
      || slot.lease && !isDeepStrictEqual(leaseBinding(row.request.slot.lease), leaseBinding(slot.lease))) return invalid()
    return [row]
  })
  store.assertAvailable()
  return structuredClone({ source_boot_id, provision, core, control, work_slots, domains, commitments, control_dispatch, work_dispatches })
}
