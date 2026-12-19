import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError, controlUuid } from './execution-control-protocol.js'
import { copyPoolLease } from './execution-resource-ledger.js'
import { copyLinuxExecutionPoolSlot, copyControlPoolLease } from './execution-resource-pool-slot.js'
import { copyExecutionManagedCoreRecord } from './execution-managed-core-record.js'
import { copyExecutionDomainRecord } from './execution-domain-registry.js'
import { copyResourceFloor } from './execution-resource-floor.js'
import { copyWorkPoolOperationLease } from './execution-work-pool-operation.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionPoolBootSlotSource } from './execution-pool-boot-types.js'
import type { LinuxExecutionResourcePoolSlot, LinuxExecutionControlPoolRecord } from './execution-control-pool-types.js'
import type { LinuxExecutionResourceOperationRecord, LinuxExecutionResourceHelperPolicy } from './execution-opensandbox-types.js'

type Store = Pick<ExecutionPlatformState, 'read' | 'list' | 'assertAvailable'>
type HelperPolicy = Pick<LinuxExecutionResourceHelperPolicy, 'parent' | 'budget' | 'slots_max_bytes'>
type Dispatch = LinuxExecutionControlPoolRecord | LinuxExecutionResourceOperationRecord
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }
const closed = (value: unknown, fields: string) => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === fields
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256
  && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value)
const sameWork = (a: NonNullable<ExecutionPoolBootSlotSource['work_slot']>['lease'], b: NonNullable<ExecutionPoolBootSlotSource['lease']>) =>
  !!a && b.kind === 'work' && a.lease_id === b.lease_id && a.domain_id === b.domain_id && a.commitment_id === b.commitment_id
  && a.execution_id === b.execution_id && isDeepStrictEqual(a.owner, b.owner)
const exitResults = ['success','resources','protocol','timeout','exit-code','signal','core-dump','watchdog','start-limit-hit','oom-kill']

/** Immutable held subject only; shape comparison grants no source, SQL or settlement authority. */
export function executionPoolBootHeldIdentity(source: ExecutionPoolBootSlotSource) {
  if (source.lease) {
    const lease = source.lease.kind === 'control' ? {...source.lease,state:'unknown'} : source.lease
    return {slot:source.slot,lease}
  }
  const work = source.work_slot?.lease
  if (!work) return null
  const lease = Object.fromEntries(Object.entries(work).filter(([key])=>key!=='state'&&key!=='resource_floor'))
  return {slot:source.slot,work:{instance_id:source.work_slot!.instance_id,...lease}}
}

function workMetadata(value: NonNullable<ExecutionPoolBootSlotSource['work_slot']>, slot: LinuxExecutionResourcePoolSlot): void {
  const b = slot.baseline
  if (!closed(value,'baseline_id,identity,instance_id,lease,parent') || value.baseline_id !== b.baseline_id || !identifier(value.instance_id)
    || !isDeepStrictEqual(value.parent,slot.parent) || !isDeepStrictEqual(value.identity,slot.identity)) return unknown()
  const lease = value.lease
  if (lease === null) return
  if (!closed(lease,'commitment_id,domain_id,execution_id,lease_id,owner,resource_floor,resources,state')
    || !closed(lease.owner,'instance_id,runtime_id') || !controlUuid(lease.lease_id) || !controlUuid(lease.domain_id)
    || lease.owner.instance_id !== value.instance_id || !['assigned','reclaiming','sealed','unknown'].includes(lease.state)
    || !isDeepStrictEqual(lease.resources,b.commitment_resources)
    || lease.state === 'assigned' && lease.resource_floor !== null || lease.state === 'sealed' && lease.resource_floor === null) return unknown()
  if (lease.resource_floor !== null) {
    const floor = copyResourceFloor(lease.resource_floor,b)
    if (floor.lease_id !== lease.lease_id || !isDeepStrictEqual(floor.identity,slot.identity)) return unknown()
  }
}

/** Validate original effect identity; saved results are retained, never used here as fresh exit evidence. */
function dispatchIdentity(value: Dispatch, slot: LinuxExecutionResourcePoolSlot, policy: HelperPolicy) {
  if (!closed(value,'helper_exit,helper_invocation_id,observed_result,phase,request,version') || value.version !== 1
    || !['prepared','dispatching','confirmed','retired'].includes(value.phase)) return unknown()
  const r = value.request, control = slot.baseline.kind === 'control'
  if (!closed(r,control?'helper,kind,lease,operation_id,slot,version':'helper,kind,operation_id,pool_lease,slot,slots_max_bytes,version')
    || r.version !== 1 || !controlUuid(r.operation_id)) return unknown()
  const unit = 'crabot-resource-' + r.operation_id.replace(/-/g,'') + '.service'
  if (policy.parent.parent !== 'crabot-execution-helpers.slice'
    || policy.parent.cgroup_path !== '/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice'
    || !isDeepStrictEqual(r.helper,{...policy.budget,unit,cgroup_path:policy.parent.cgroup_path+'/'+unit})) return unknown()
  let reference
  if ('lease' in r) {
    if (!control || !['activate_control','park_control'].includes(r.kind) || !isDeepStrictEqual(copyLinuxExecutionPoolSlot(r.slot),slot)) return unknown()
    reference = copyControlPoolLease(r.lease)
    if (reference.state === 'reserved') return unknown()
  } else {
    if (control || !['activate','reclaim'].includes(r.kind) || r.slots_max_bytes !== policy.slots_max_bytes) return unknown()
    workMetadata(r.slot,slot);reference = copyWorkPoolOperationLease(r)
  }
  const b = slot.baseline
  if (reference.baseline_id !== b.baseline_id || reference.pool_id !== b.pool_id || reference.slot_id !== b.slot_id
    || reference.boot_id !== slot.identity.boot_id) return unknown()
  const unstarted = value.phase === 'retired' && value.helper_invocation_id === null && value.helper_exit === null && value.observed_result === null
  if (['prepared','dispatching'].includes(value.phase) || unstarted) {
    if (value.helper_invocation_id !== null || value.helper_exit !== null || value.observed_result !== null) return unknown()
  } else {
    const exit = value.helper_exit, result = value.observed_result
    if (!/^[a-f0-9]{32}$/.test(value.helper_invocation_id ?? '') || !closed(exit,'code,result,status') || !exit
      || ![1,2,3].includes(exit.code) || !Number.isInteger(exit.status) || exit.status < 0 || exit.status > 255 || !exitResults.includes(exit.result)
      || !result || !closed(result,control?'baseline_id,helper_invocation_id,lease_id,memory_current_bytes,operation_id,state,version'
        :'baseline_id,helper_invocation_id,lease_id,memory_current_bytes,operation_id,resource_floor,state,version')
      || result.version !== 1 || result.operation_id !== r.operation_id || result.baseline_id !== b.baseline_id
      || result.lease_id !== reference.lease_id || result.helper_invocation_id !== value.helper_invocation_id
      || !(control?['active','parked','reclaiming','unknown']:['active','sealed','reclaiming','unknown']).includes(result.state)
      || (result.state === 'unknown' ? result.memory_current_bytes !== null : !Number.isSafeInteger(result.memory_current_bytes) || result.memory_current_bytes! < 0)
      || result.state === 'active' && !['activate','activate_control'].includes(r.kind)
      || ['parked','reclaiming','sealed'].includes(result.state) && !['reclaim','park_control'].includes(r.kind)
      || result.state === 'parked' && result.memory_current_bytes! > b.resources.memory_bytes) return unknown()
    if ('resource_floor' in result) {
      if (result.state === 'sealed') {
        const floor = copyResourceFloor(result.resource_floor!, b)
        if (floor.lease_id !== reference.lease_id || !isDeepStrictEqual(floor.identity,slot.identity)) return unknown()
      } else if (result.resource_floor !== null) return unknown()
    }
  }
  return reference
}

/** Closed original graph shape only. It grants no SQL, OS, owner or settlement authority. */
export function copyExecutionPoolBootSource(source: ExecutionPoolBootSlotSource, node: string, helper: HelperPolicy): ExecutionPoolBootSlotSource {
  try {
    if (!closed(source,'commitment,control_dispatch,core,domain,lease,slot,version,work_dispatch,work_slot') || source.version !== 1) return unknown()
    for (const value of [source.lease,source.core,source.work_slot,source.domain,source.commitment,source.control_dispatch,source.work_dispatch]) {
      if (value !== null && (!value || typeof value !== 'object' || Array.isArray(value))) return unknown()
    }
    const slot = copyLinuxExecutionPoolSlot(source.slot), b = slot.baseline, id = b.baseline_id
    const lease = source.lease === null ? null : copyPoolLease(source.lease)
    if (lease && (lease.baseline_id !== id || lease.kind !== b.kind || lease.pool_id !== b.pool_id || lease.slot_id !== b.slot_id || lease.boot_id !== slot.identity.boot_id)) return unknown()
    let core = source.core
    const { work_slot, control_dispatch, work_dispatch } = source
    let domain = source.domain, commitment = source.commitment
    if (b.kind === 'control') {
      if (work_slot || work_dispatch || domain || commitment || lease && !core) return unknown()
      if (core) {
        for (const part of [core.launch,core.birth]) if (part !== null && (!part || typeof part !== 'object' || Array.isArray(part))) return unknown()
        const parent = {...slot.parent,memory_bytes:b.resources.memory_bytes+b.commitment_resources.memory_bytes,pids:b.resources.pids+b.commitment_resources.pids}
        // This is the real Core's peak/owner binding; no instance-owned baseline is synthesized.
        core = copyExecutionManagedCoreRecord(core,{baseline_id:id,instance_id:lease?.kind === 'control'?lease.instance_id:core.instance_id,
          uid:lease?.uid ?? core.uid,parent,identity:slot.identity},node)
        if (lease?.kind === 'control') {
          if (core.launch && core.launch.startup_id !== lease.startup_id || lease.state === 'reserved' && core.phase !== 'idle') return unknown()
        } else if (core.phase !== 'idle') return unknown()
      }
    } else {
      if (core || control_dispatch) return unknown()
      if (work_slot) workMetadata(work_slot,slot)
      const original = work_slot?.lease
      if (original && lease && !sameWork(original,lease)) return unknown()
      const work = lease?.kind === 'work' ? lease : original
      if (work) {
        const row = domain
        if (!closed(row,'commitment_id,domain_id,execution_id,owner,sandbox_id,state,stop_requested') || !row || !closed(row.owner,'instance_id,runtime_id')) return unknown()
        domain = copyExecutionDomainRecord(row)
        if (!controlUuid(domain.domain_id) || domain.sandbox_id !== null && !controlUuid(domain.sandbox_id)
          || domain.domain_id !== work.domain_id || domain.commitment_id !== work.commitment_id
          || domain.execution_id !== work.execution_id || !isDeepStrictEqual(domain.owner,work.owner)) return unknown()
        if (lease) {
          if (!closed(commitment,'commitment_id,execution_id,owner,resources,state') || !commitment || !['reserved','committed','unknown'].includes(commitment.state)
            || commitment.commitment_id !== work.commitment_id || commitment.execution_id !== work.execution_id
            || !isDeepStrictEqual(commitment.owner,work.owner) || !isDeepStrictEqual(commitment.resources,b.commitment_resources)
            || commitment.state === 'reserved' && (original || domain.state !== 'preparing' || domain.sandbox_id !== null || domain.stop_requested)) return unknown()
        } else if (commitment || domain.state !== 'stopped' || !original?.resource_floor) return unknown()
      } else if (domain !== null || commitment !== null) return unknown()
    }
    const dispatch = control_dispatch ?? work_dispatch
    if (dispatch) {
      const reference = dispatchIdentity(dispatch,slot,helper)
      if (lease?.lease_id === reference.lease_id && !isDeepStrictEqual(lease.kind === 'control' && reference.kind === 'control'
        ? {...lease,state:reference.state} : lease,reference)) return unknown()
      if (dispatch.phase !== 'retired') {
        if (reference.kind === 'control') {
          if (lease?.kind !== 'control' || core?.phase !== 'idle' || !isDeepStrictEqual({...lease,state:reference.state},reference)) return unknown()
        } else if (!sameWork(work_slot?.lease ?? null,reference) || (lease ? !isDeepStrictEqual(reference,lease) : dispatch.request.kind !== 'reclaim')) return unknown()
      }
    }
    return structuredClone({version:1,slot,lease,core,work_slot,domain,commitment,control_dispatch,work_dispatch})
  } catch { return unknown() }
}

/** Exact original SQL graph only. No OS observation, state transition, effect replay or resource return. */
export function readExecutionPoolBootSource(store: Store, configured: LinuxExecutionResourcePoolSlot, node: string,
  helper: HelperPolicy): ExecutionPoolBootSlotSource {
  return readExecutionPoolBootStockSource(store,configured,configured,node,helper)
}

/** Real SQL with separately qualified original Native identity. This grants no provenance or exit authority. */
export function readExecutionPoolBootStockSource(store: Store, stock: LinuxExecutionResourcePoolSlot, original: LinuxExecutionResourcePoolSlot,
  node: string, helper: HelperPolicy): ExecutionPoolBootSlotSource {
  store.assertAvailable()
  try {
    const slot = copyLinuxExecutionPoolSlot(original), current = copyLinuxExecutionPoolSlot(stock), b = slot.baseline, id = b.baseline_id
    if (!isDeepStrictEqual({...slot,identity:current.identity},current)
      || slot.identity.boot_id === current.identity.boot_id && !isDeepStrictEqual(slot.identity,current.identity)
      || !isDeepStrictEqual(store.read('pool_slot',id),current) || !isDeepStrictEqual(store.read('pool_baseline',id),b)
      || ['baseline','control_slot','control_dispatch'].some(kind => store.read(kind as 'baseline'|'control_slot'|'control_dispatch',id) !== null)) return unknown()
    const occupants = store.list('pool_lease').filter(row => row.baseline_id === id)
    if (occupants.length > 1) return unknown()
    const lease = occupants[0] ?? null, work_slot = store.read('work_slot',id), work = lease?.kind === 'work' ? lease : work_slot?.lease
    const source = copyExecutionPoolBootSource({version:1,slot,lease,core:store.read('core',id),work_slot,
      control_dispatch:store.read('pool_control_dispatch',id),work_dispatch:store.read('work_dispatch',id),
      domain:work?store.read('domain',work.domain_id):null,commitment:work?store.read('commitment',work.commitment_id):null},node,helper)
    store.assertAvailable();return source
  } catch { store.assertAvailable();return unknown() }
}
