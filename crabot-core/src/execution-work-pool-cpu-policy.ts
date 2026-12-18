import { copyLinuxExecutionPoolSlot } from './execution-resource-pool-slot.js'
import { copyPoolLease } from './execution-resource-ledger.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionResourcePoolLease, ExecutionWorkPoolLease } from './execution-resource-types.js'

/** Policy calculation only. Root must separately verify original SQL and Native identity before writing. */
export function executionWorkPoolCpuWeights(positions: ReadonlyArray<LinuxExecutionResourcePoolSlot>, leases: ReadonlyArray<ExecutionResourcePoolLease>) {
  if (!positions.length || positions.length > 201) throw new Error('Invalid fixed work pool')
  const slots = positions.map(copyLinuxExecutionPoolSlot), fixed = new Map(slots.map(slot => [slot.baseline.baseline_id, slot]))
  if (fixed.size !== slots.length || new Set(slots.map(slot => slot.parent.cgroup_path)).size !== slots.length
    || new Set(slots.map(slot => slot.identity.boot_id)).size !== 1 || slots.some(slot => slot.baseline.kind !== 'work')) throw new Error('Invalid fixed work pool')
  const occupants = new Map<string, ExecutionWorkPoolLease>(), counts = new Map<string, number>()
  for (const value of leases) {
    const lease = copyPoolLease(value)
    if (lease.kind !== 'work') continue
    const slot = fixed.get(lease.baseline_id)
    if (!slot || lease.pool_id !== slot.baseline.pool_id || lease.slot_id !== slot.baseline.slot_id) throw new Error('Original work lease differs')
    if (lease.boot_id !== slot.identity.boot_id) continue
    if (occupants.has(lease.baseline_id)) throw new Error('Duplicate original work lease')
    const count = (counts.get(lease.owner.instance_id) || 0) + 1
    if (count > 2) throw new Error('Instance work position limit exceeded')
    occupants.set(lease.baseline_id, lease);counts.set(lease.owner.instance_id, count)
  }
  return slots.map(slot => {
    const lease = occupants.get(slot.baseline.baseline_id) || null
    return { slot, lease, weight: lease ? 100 / counts.get(lease.owner.instance_id)! : 100 }
  })
}
