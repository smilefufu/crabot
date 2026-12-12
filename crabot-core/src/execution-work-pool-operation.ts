import { isDeepStrictEqual } from 'node:util'
import { copyPoolLease } from './execution-resource-ledger.js'
import { copyLinuxExecutionPoolSlot } from './execution-resource-pool-slot.js'
import { copyExecutionDomainRecord } from './execution-domain-registry.js'
import { copyResourceFloor } from './execution-resource-floor.js'
import type { LinuxExecutionResourceOperationRequest } from './execution-opensandbox-types.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionResourcePoolLease, ExecutionResourceCommitment, ExecutionWorkPoolLease } from './execution-resource-types.js'

const closed = (value: unknown, fields: string) => !!value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === fields

/** Captured identity shape only. Current SQL and Native evidence are separate required checks. */
export function copyWorkPoolOperationLease(request: LinuxExecutionResourceOperationRequest): ExecutionWorkPoolLease {
  const reference = request.pool_lease, work = request.slot?.lease
  if (!reference) throw new Error('Missing original work pool lease')
  const lease = copyPoolLease(reference)
  if (lease.kind !== 'work' || !work || lease.baseline_id !== request.slot.baseline_id || lease.boot_id !== request.slot.identity.boot_id
    || lease.lease_id !== work.lease_id || lease.domain_id !== work.domain_id || lease.commitment_id !== work.commitment_id
    || lease.execution_id !== work.execution_id || lease.owner.instance_id !== request.slot.instance_id
    || !isDeepStrictEqual(lease.owner, work.owner)) throw new Error('Original work operation binding differs')
  return lease
}

/** Original pool metadata only. No I/O, dispatch, OS exit proof or credit return. */
export function assertExecutionWorkPoolOperation(request: LinuxExecutionResourceOperationRequest, configured: LinuxExecutionResourcePoolSlot,
  leases: ReadonlyArray<ExecutionResourcePoolLease>, commitment: ExecutionResourceCommitment | null, original: ExecutionDomainRecord | null): void {
  const lease = copyWorkPoolOperationLease(request), slot = copyLinuxExecutionPoolSlot(configured), b = slot.baseline
  if (b.kind !== 'work' || b.baseline_id !== lease.baseline_id || b.pool_id !== lease.pool_id || b.slot_id !== lease.slot_id
    || !isDeepStrictEqual(slot.parent, request.slot.parent) || !isDeepStrictEqual(slot.identity, request.slot.identity)
    || !isDeepStrictEqual(request.slot.lease!.resources, b.commitment_resources)
    || !closed(original, 'commitment_id,domain_id,execution_id,owner,sandbox_id,state,stop_requested')
    || !closed(original?.owner, 'instance_id,runtime_id')) throw new Error('Original work pool slot differs')
  const domain = copyExecutionDomainRecord(original!)
  if (domain.domain_id !== lease.domain_id || domain.commitment_id !== lease.commitment_id || domain.execution_id !== lease.execution_id
    || !isDeepStrictEqual(domain.owner, lease.owner)) throw new Error('Original work domain differs')
  const occupants = leases.filter(row => row.baseline_id === b.baseline_id), current = occupants.find(row => row.lease_id === lease.lease_id)
  if (current) {
    if (occupants.length !== 1 || !isDeepStrictEqual(copyPoolLease(current), lease)
      || !closed(commitment, 'commitment_id,execution_id,owner,resources,state') || !commitment
      || !['committed', 'unknown'].includes(commitment.state) || commitment.commitment_id !== lease.commitment_id
      || commitment.execution_id !== lease.execution_id || !isDeepStrictEqual(commitment.owner, lease.owner)
      || !isDeepStrictEqual(commitment.resources, b.commitment_resources)) throw new Error('Original work pool charge differs')
  } else {
    if (occupants.length || commitment || request.kind !== 'reclaim' || domain.state !== 'stopped'
      || !request.slot.lease!.resource_floor) throw new Error('Original work cache is not retired')
    const floor = copyResourceFloor(request.slot.lease!.resource_floor, b)
    if (floor.lease_id !== lease.lease_id || !isDeepStrictEqual(floor.identity, slot.identity)) throw new Error('Original work cache floor differs')
  }
}
