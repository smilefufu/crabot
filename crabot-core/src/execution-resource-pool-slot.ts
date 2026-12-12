import path from 'node:path'
import type { LinuxExecutionResourcePoolSlot, LinuxExecutionControlPoolSlot } from './execution-control-pool-types.js'
import { copyLinuxResourceIdentity } from './execution-resource-floor.js'
import { controlUuid } from './execution-control-protocol.js'
import { isDeepStrictEqual } from 'node:util'
import type { ExecutionControlPoolLease } from './execution-resource-types.js'
import type { LinuxExecutionPlannedPoolSlot } from './execution-slot-pool-preparation-types.js'

const closed = (value: unknown, fields: string) => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === fields
const positive = (value: number) => Number.isSafeInteger(value) && value > 0

/** Shape only: the Root owner must compare this fixed configuration with its original SQL/native identity. */
export function copyLinuxExecutionPlannedPoolSlot(value: LinuxExecutionPlannedPoolSlot): LinuxExecutionPlannedPoolSlot {
  const b = value?.baseline, p = value?.parent
  if (!closed(value, 'baseline,parent') || !closed(b, 'baseline_id,commitment_resources,kind,pool_id,resources,slot_id')
    || !controlUuid(b.baseline_id) || !controlUuid(b.pool_id) || !['control', 'work'].includes(b.kind)
    || !positive(b.slot_id) || b.slot_id > (b.kind === 'control' ? 200 : 201)
    || !closed(b.resources, 'memory_bytes,pids') || !closed(b.commitment_resources, 'memory_bytes,pids')
    || ![b.resources.memory_bytes, b.resources.pids, b.commitment_resources.memory_bytes, b.commitment_resources.pids,
      b.resources.memory_bytes + b.commitment_resources.memory_bytes, b.resources.pids + b.commitment_resources.pids].every(positive)
    || !closed(p, 'cgroup_path,memory_bytes,nano_cpus,parent,pids') || p.memory_bytes !== b.resources.memory_bytes || p.pids !== b.resources.pids
    || !positive(p.nano_cpus) || p.nano_cpus < 10000000 || p.nano_cpus % 10000 !== 0 || !/^[A-Za-z0-9_-]{1,220}\.slice$/.test(p.parent)
    || typeof p.cgroup_path !== 'string' || !path.isAbsolute(p.cgroup_path) || p.cgroup_path !== path.normalize(p.cgroup_path)
    || path.basename(p.cgroup_path) !== p.parent || /[\0\r\n]/.test(p.cgroup_path)) throw new Error('Invalid platform resource pool slot')
  return { baseline: { ...b, resources: { ...b.resources }, commitment_resources: { ...b.commitment_resources } },
    parent: { ...p } }
}

/** Shape only: native identity still comes from the original protected observation. */
export function copyLinuxExecutionPoolSlot(value: LinuxExecutionResourcePoolSlot): LinuxExecutionResourcePoolSlot {
  if (!closed(value, 'baseline,identity,parent')) throw new Error('Invalid platform resource pool slot')
  return { ...copyLinuxExecutionPlannedPoolSlot({ baseline: value.baseline, parent: value.parent }), identity: copyLinuxResourceIdentity(value.identity) }
}

export function copyLinuxExecutionControlPoolSlot(value: LinuxExecutionControlPoolSlot): LinuxExecutionControlPoolSlot {
  const slot = copyLinuxExecutionPoolSlot(value)
  if (slot.baseline.kind !== 'control') throw new Error('Invalid control pool slot role')
  return slot
}

export function copyControlPoolLease(value: ExecutionControlPoolLease): ExecutionControlPoolLease {
  if (!closed(value, 'baseline_id,binding_sha256,boot_id,gid,instance_id,kind,lease_id,pool_id,slot_id,startup_id,state,uid')
    || value.kind !== 'control' || ![value.lease_id, value.baseline_id, value.pool_id, value.boot_id, value.startup_id].every(controlUuid)
    || ![value.binding_sha256, value.instance_id].every(v => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v))
    || !positive(value.slot_id) || value.slot_id > 200 || !positive(value.uid) || value.uid > 0xfffffffe
    || !Number.isSafeInteger(value.gid) || value.gid < 0 || value.gid > 0xfffffffe
    || !['reserved', 'committed', 'unknown'].includes(value.state)) throw new Error('Invalid original control pool lease')
  return { ...value }
}

/** The current lease must be charged for execution; a captured reference's old state is not a new identity. */
export function assertCurrentControlPoolLease(value: ExecutionControlPoolLease, reference: ExecutionControlPoolLease): void {
  const current = copyControlPoolLease(value), original = copyControlPoolLease(reference)
  if (current.state === 'reserved'
    || !isDeepStrictEqual({ ...current, state: original.state }, original)) throw new Error('Original control pool lease changed')
}
