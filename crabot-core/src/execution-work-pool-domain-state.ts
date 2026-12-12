import { isDeepStrictEqual } from 'node:util'
import { copyLinuxExecutionPoolSlot } from './execution-resource-pool-slot.js'
import { copyExecutionDomainRecord } from './execution-domain-registry.js'
import type { ExecutionPlatformState, ExecutionPlatformStateChange } from './execution-platform-state.js'
import type { ExecutionResourcePoolChange } from './execution-resource-ledger.js'
import type { ExecutionWorkPoolLease } from './execution-resource-types.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'

/** Pure original-domain staging only. It never supplies OS exit evidence or dispatches a backend. */
export function stageExecutionWorkPoolDomain(store: ExecutionPlatformState, configured: LinuxExecutionResourcePoolSlot,
  before: ExecutionWorkPoolLease | null, after: ExecutionWorkPoolLease | null,
  commitment: NonNullable<ExecutionResourcePoolChange['commitment']>): Extract<ExecutionPlatformStateChange, { kind: 'domain' }> {
  const slot = copyLinuxExecutionPoolSlot(configured), b = slot.baseline, lease = after || before
  if (!lease || lease.kind !== 'work' || b.kind !== 'work' || lease.baseline_id !== b.baseline_id || lease.pool_id !== b.pool_id
    || lease.slot_id !== b.slot_id || lease.boot_id !== slot.identity.boot_id || before && after && !isDeepStrictEqual(before, after)
    || !isDeepStrictEqual(store.read('pool_baseline', b.baseline_id), b) || !isDeepStrictEqual(store.read('pool_slot', b.baseline_id), slot)) throw new Error('Original work pool binding differs')
  for (const value of [commitment.before, commitment.after]) {
    if (value && (value.commitment_id !== lease.commitment_id || value.execution_id !== lease.execution_id
      || !isDeepStrictEqual(value.owner, lease.owner) || !isDeepStrictEqual(value.resources, b.commitment_resources))) throw new Error('Original work commitment differs')
  }
  const original = store.read('domain', lease.domain_id)
  let next: ExecutionDomainRecord
  if (!before) {
    if (!after || commitment.before || commitment.after?.state !== 'reserved' || original) throw new Error('Work domain reservation is not original')
    next = { domain_id: lease.domain_id, owner: { ...lease.owner }, execution_id: lease.execution_id,
      commitment_id: lease.commitment_id, sandbox_id: null, state: 'preparing', stop_requested: false }
  } else {
    if (!original || Object.keys(original).sort().join(',') !== 'commitment_id,domain_id,execution_id,owner,sandbox_id,state,stop_requested'
      || !original.owner || Object.keys(original.owner).sort().join(',') !== 'instance_id,runtime_id') throw new Error('Original work domain is missing or invalid')
    next = copyExecutionDomainRecord(original)
    if (next.domain_id !== lease.domain_id || next.commitment_id !== lease.commitment_id || next.execution_id !== lease.execution_id
      || !isDeepStrictEqual(next.owner, lease.owner) || !commitment.before) throw new Error('Original work domain binding differs')
    if (!after) {
      if (commitment.after || next.state !== 'stopped') throw new Error('Original work domain is not stopped')
    } else if (!commitment.after || commitment.before.state === 'reserved' && commitment.after.state === 'committed'
      && (next.state !== 'preparing' || next.sandbox_id !== null || next.stop_requested)) throw new Error('Original work domain cannot commit')
  }
  return { kind: 'domain', key: lease.domain_id, before: original, after: next }
}
