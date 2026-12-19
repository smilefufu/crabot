import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { assertIdleExecutionControlRecord, copyExecutionControlSlot } from './execution-control-reclaim.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { copyLinuxResourceIdentity } from './execution-resource-floor.js'
import { installedExecutionInstanceParents } from './execution-installed-catalog.js'
import { executionInstanceBinding, type LinuxExecutionInstancePlan, type LinuxExecutionPreparedInstance } from './execution-linux-instance-provisioner.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionControlReclaimRecord, LinuxExecutionControlSlot } from './execution-control-reclaim-types.js'
import type { LinuxExecutionResourceOperationRecord, LinuxExecutionResourceSlot } from './execution-opensandbox-types.js'
import type { ExecutionPlatformState, ExecutionPlatformStateChange } from './execution-platform-state.js'
import { hasExecutionInstanceProvisionShape } from './execution-platform-state-types.js'

type BootDispatchChange = Extract<ExecutionPlatformStateChange, { kind: 'control_dispatch' | 'work_dispatch' }>
type InstanceState = Pick<ExecutionPlatformState, 'read' | 'list' | 'assertAvailable'>
type Dispatch = LinuxExecutionControlReclaimRecord | LinuxExecutionResourceOperationRecord
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const unsettled = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const notReady = (): never => { throw new ExecutionControlError('NOT_READY') }
const withoutLease = (slot: LinuxExecutionResourceSlot) => ({ ...slot, lease: null })

function verifyRetired(row: Dispatch, original: LinuxExecutionControlSlot | LinuxExecutionResourceSlot): void {
  const request = row?.request, work = 'lease' in original
  if (!request || row.version !== 1 || request.version !== 1 || row.phase !== 'retired' || !controlUuid(request.operation_id)
    || (work ? !('lease' in request.slot) || !request.slot.lease || !['activate', 'reclaim'].includes(request.kind)
      || !isDeepStrictEqual(withoutLease(request.slot), original)
      : request.kind !== 'reclaim_control' || !isDeepStrictEqual(request.slot, original))) return unsettled()
  const result = row.observed_result
  if (row.helper_invocation_id === null && row.helper_exit === null && result === null) return
  if (!result || !row.helper_exit || !/^[a-f0-9]{32}$/.test(row.helper_invocation_id ?? '')
    || result.version !== 1 || result.operation_id !== request.operation_id || result.baseline_id !== original.baseline_id
    || result.helper_invocation_id !== row.helper_invocation_id) return unsettled()
  if (work) {
    if (!('lease' in request.slot) || !('lease_id' in result) || result.lease_id !== request.slot.lease?.lease_id
      || !['active', 'reclaiming', 'sealed'].includes(result.state)) return unsettled()
  } else if (!['ready', 'reclaiming'].includes(result.state)) return unsettled()
}

/** Limited shared-boot continuation must have no outstanding work anywhere, including disabled accounts. */
export function assertExecutionBootLedgerSettled(store: InstanceState): void {
  store.assertAvailable()
  const controls = store.list('control_slot'), cores = store.list('core'), slots = store.list('work_slot')
  if (cores.length !== controls.length || store.list('commitment').length !== 0
    || store.list('domain').some(domain => domain.state !== 'stopped') || slots.some(slot => slot.lease !== null)) return unsettled()
  for (const control of controls) {
    const core = cores.find(row => row.baseline_id === control.baseline_id)
    if (!core) return unsettled()
    assertIdleExecutionControlRecord(core, copyExecutionControlSlot(control))
  }
  for (const row of store.list('control_dispatch')) {
    const control = controls.find(slot => slot.baseline_id === row.request.slot.baseline_id)
    if (!control) return unsettled()
    verifyRetired(row, control)
  }
  for (const row of store.list('work_dispatch')) {
    const slot = slots.find(value => value.baseline_id === row.request.slot.baseline_id)
    if (!slot) return unsettled()
    verifyRetired(row, slot)
  }
  store.assertAvailable()
}

/** Read the immutable registered baseline and prove there is no outstanding work to move. */
export function readExecutionBootInstance(store: InstanceState, plan: LinuxExecutionInstancePlan, profile: LinuxExecutionInstalledProfile, sourceBoot: string) {
  store.assertAvailable()
  if (!plan.account.enabled || !controlUuid(sourceBoot)) return notReady()
  const id = plan.instance_id, provision = store.read('provision', id)
  if (!provision || !hasExecutionInstanceProvisionShape(provision)
    || provision.version !== 1 || provision.phase !== 'prepared' || provision.uid !== plan.account.uid
    || provision.instance_id !== id || !controlUuid(provision.operation_id)
    || provision.binding_sha256 !== executionInstanceBinding(plan) || provision.profile_sha256 !== plan.profile_sha256
    || !isDeepStrictEqual(store.read('instance', id), { instance_id: id, limit: plan.limit })
    || plan.baselines.some(b => !isDeepStrictEqual(store.read('baseline', b.baseline_id), b))
    || store.list('provision').some(old => old.uid === plan.account.uid && old.instance_id !== id)
    || store.list('control_slot').some(old => old.uid === plan.account.uid && old.instance_id !== id)) return notReady()
  const parents = installedExecutionInstanceParents(plan, profile)
  const controlRecord = store.read('control_slot', plan.control_baseline_id)
  if (!controlRecord) return notReady()
  const control = copyExecutionControlSlot(controlRecord)
  if (control.baseline_id !== plan.control_baseline_id || control.instance_id !== id || control.uid !== plan.account.uid || control.identity.boot_id !== sourceBoot
    || !isDeepStrictEqual(control.parent, parents.control)) return notReady()
  const core = store.read('core', control.baseline_id)
  if (!core) return unsettled()
  try { assertIdleExecutionControlRecord(core, control) } catch { return unsettled() }
  const allWork = store.list('work_slot').filter(slot => slot.instance_id === id)
  if (allWork.length !== parents.slots.length) return notReady()
  const work_slots = plan.baselines.filter(b => b.baseline_id !== plan.control_baseline_id).map((baseline, index) => {
    const slot = allWork.find(row => row.baseline_id === baseline.baseline_id)
    if (!slot || Object.keys(slot).sort().join(',') !== 'baseline_id,identity,instance_id,lease,parent'
      || !isDeepStrictEqual(slot.parent, parents.slots[index]) || copyLinuxResourceIdentity(slot.identity).boot_id !== sourceBoot) return notReady()
    if (slot.lease !== null) return unsettled()
    return slot
  })
  const domains = store.list('domain').filter(d => d.owner.instance_id === id)
  const committed = new Set(domains.map(d => d.commitment_id))
  if (domains.some(d => d.state !== 'stopped')
    || store.list('commitment').some(c => c.owner.instance_id === id || committed.has(c.commitment_id))) return unsettled()
  const retired: BootDispatchChange[] = []
  const controlDispatch = store.read('control_dispatch', control.baseline_id)
  if (controlDispatch) {
    verifyRetired(controlDispatch, control)
    retired.push({ kind: 'control_dispatch', key: control.baseline_id, before: controlDispatch, after: null })
  }
  for (const slot of work_slots) {
    const row = store.read('work_dispatch', slot.baseline_id)
    if (!row) continue
    verifyRetired(row, slot)
    retired.push({ kind: 'work_dispatch', key: slot.baseline_id, before: row, after: null })
  }
  store.assertAvailable()
  return structuredClone({ provision, core, control, work_slots, retired })
}

type OriginalBootInstance = ReturnType<typeof readExecutionBootInstance>
export const executionBootInstanceDigest = (original: OriginalBootInstance) => hash(original)

/** The caller first persists the returned retirement proofs and the verified new OS identity. */
export function executionBootInstanceReplacement(original: OriginalBootInstance, prepared: LinuxExecutionPreparedInstance, bootId: string) {
  if (!controlUuid(bootId) || bootId === original.control.identity.boot_id) return notReady()
  const control = copyExecutionControlSlot(prepared.control)
  if (control.identity.boot_id !== bootId || !isDeepStrictEqual({ ...control, identity: original.control.identity }, original.control)
    || prepared.work_slots.length !== original.work_slots.length) return notReady()
  const work_slots = original.work_slots.map(old => {
    const slot = prepared.work_slots.find(value => value.baseline_id === old.baseline_id)
    if (!slot || copyLinuxResourceIdentity(slot.identity).boot_id !== bootId
      || !isDeepStrictEqual({ ...slot, identity: old.identity }, old)) return notReady()
    return slot
  })
  const changes: ExecutionPlatformStateChange[] = [
    { kind: 'control_slot', key: control.baseline_id, before: original.control, after: control },
    ...work_slots.map((slot, i) => ({ kind: 'work_slot' as const, key: slot.baseline_id, before: original.work_slots[i], after: slot })),
    ...original.retired,
  ]
  return { changes, before_sha256: executionBootInstanceDigest(original),
    after_sha256: executionBootInstanceDigest({ ...original, control, work_slots, retired: [] }),
    retirement_proofs: original.retired.map(({ kind, key, before }) => ({
      kind, key, sha256: hash(before), operation_id: before!.request.operation_id,
      helper_invocation_id: before!.helper_invocation_id,
    })) }
}
