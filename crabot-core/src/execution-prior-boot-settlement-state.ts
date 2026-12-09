import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { hasExecutionInstanceProvisionShape, type ExecutionInstancePriorBootSettlement } from './execution-platform-state-types.js'
import type { ExecutionPlatformStateChange } from './execution-platform-state.js'
import type { readExecutionPriorBootSource } from './execution-prior-boot-source.js'

type Source = ReturnType<typeof readExecutionPriorBootSource>
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }

/** Exact original-row CAS plan only. Root must prove native/object exit and preflight bounds before effects. */
export function executionPriorBootSettlementChanges(source: Source, proof: ExecutionInstancePriorBootSettlement): ExecutionPlatformStateChange[] {
  try {
    const original = structuredClone(source), evidence = structuredClone(proof)
    const provision = { ...original.provision, prior_boot_settlement: evidence }
    if (!hasExecutionInstanceProvisionShape(provision) || evidence.source_boot_id !== original.source_boot_id
      || evidence.source_sha256 !== createHash('sha256').update(JSON.stringify(original)).digest('hex')
      || !isDeepStrictEqual(evidence.original_core, original.core)) return unknown()
    return [
      { kind: 'provision', key: original.control.instance_id, before: original.provision, after: provision },
      { kind: 'control_slot', key: original.control.baseline_id, before: original.control, after: original.control },
      { kind: 'core', key: original.core.baseline_id, before: original.core, after: { ...original.core, phase: 'idle', launch: null, birth: null } },
      ...original.work_slots.map(before => ({ kind: 'work_slot' as const, key: before.baseline_id, before, after: { ...before, lease: null } })),
      ...original.domains.map(before => ({ kind: 'domain' as const, key: before.domain_id, before,
        after: { ...before, state: 'stopped' as const, stop_requested: true } })),
      ...original.commitments.map(before => ({ kind: 'commitment' as const, key: before.commitment_id, before, after: null })),
      ...(original.control_dispatch ? [{ kind: 'control_dispatch' as const, key: original.control.baseline_id, before: original.control_dispatch, after: null }] : []),
      ...original.work_dispatches.map(before => ({ kind: 'work_dispatch' as const, key: before.request.slot.baseline_id, before, after: null })),
    ]
  } catch { return unknown() }
}
