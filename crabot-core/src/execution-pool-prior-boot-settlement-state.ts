import { createHash } from 'node:crypto'
import { ExecutionControlError } from './execution-control-protocol.js'
import { hasExecutionInstanceProvisionShape, type ExecutionPoolInstancePriorBootSettlement } from './execution-platform-state-types.js'
import type { ExecutionPlatformStateChange } from './execution-platform-state.js'
import type { ExecutionPoolInstancePriorBootSource } from './execution-pool-prior-boot-types.js'

const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }

/** Exact original-row CAS only. The trusted recovery owner must qualify original source and all exits before effects. */
export function executionPoolPriorBootSettlementChanges(input: ExecutionPoolInstancePriorBootSource,
  proof: ExecutionPoolInstancePriorBootSettlement): ExecutionPlatformStateChange[] {
  try {
    const source = structuredClone(input), evidence = structuredClone(proof), id = source.instance.instance_id
    const provision = { ...source.provision, pool_prior_boot_settlement: evidence }
    if (!hasExecutionInstanceProvisionShape(provision) || source.version !== 1 || !source.slots.length || source.slots.length > 401
      || source.provision.uid !== source.uid || source.provision.instance_id !== id
      || evidence.binding.profile_sha256 !== source.provision.profile_sha256
      || evidence.source_sha256 !== createHash('sha256').update(JSON.stringify(source)).digest('hex')
      || source.slots.some(row => row.stock.identity.boot_id !== evidence.binding.boot_id || row.source.slot.identity.boot_id === evidence.binding.boot_id)) return unknown()
    const changes: ExecutionPlatformStateChange[] = [
      { kind: 'instance', key: id, before: source.instance, after: source.instance },
      { kind: 'provision', key: id, before: source.provision, after: provision },
    ]
    for (const { stock, source: original } of source.slots) {
      const baseline = stock.baseline, key = baseline.baseline_id, lease = original.lease
      changes.push({ kind: 'pool_baseline', key, before: baseline, after: baseline }, { kind: 'pool_slot', key, before: stock, after: stock })
      if (lease) changes.push({ kind: 'pool_lease', key: lease.lease_id, before: lease, after: null })
      if (original.core) changes.push({ kind: 'core', key, before: original.core, after: { ...original.core, phase: 'idle', launch: null, birth: null } })
      if (original.work_slot) changes.push({ kind: 'work_slot', key, before: original.work_slot, after: original.work_slot.instance_id === id ? null : original.work_slot })
      if (original.domain) changes.push({ kind: 'domain', key: original.domain.domain_id, before: original.domain, after: { ...original.domain, state: 'stopped', stop_requested: true } })
      if (original.commitment) changes.push({ kind: 'commitment', key: original.commitment.commitment_id, before: original.commitment, after: null })
      const control = original.control_dispatch, work = original.work_dispatch
      if (control) changes.push({ kind: 'pool_control_dispatch', key, before: control, after: control.request.lease.instance_id === id ? null : control })
      if (work) changes.push({ kind: 'work_dispatch', key, before: work, after: work.request.slot.instance_id === id ? null : work })
    }
    if (new Set(changes.map(row => row.kind + ':' + row.key)).size !== changes.length) return unknown()
    return changes
  } catch { return unknown() }
}
