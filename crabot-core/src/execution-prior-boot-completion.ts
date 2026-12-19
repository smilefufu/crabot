import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { hasExecutionInstanceProvisionShape } from './execution-platform-state-types.js'
import { executionPriorBootSettlementChanges } from './execution-prior-boot-settlement-state.js'
import { executionPriorBootSettlementProof, type ExecutionPriorBootSettlementJournal } from './execution-prior-boot-settlement-journal.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'

type Store = Pick<ExecutionPlatformState, 'read' | 'list' | 'assertAvailable'>
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }

/** Verify unchanged completed history against the Root-resolved profile; later Core and work generations are never modified here. */
export function readExecutionPriorBootCompletion(store: Store, uid: number, instanceId: string,
  journal: Pick<ExecutionPriorBootSettlementJournal, 'read'>, profileSha256: string) {
  try {
    if (typeof profileSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(profileSha256)) return unknown()
    store.assertAvailable()
    const provision = store.read('provision', instanceId)
    if (!provision?.prior_boot_settlement) return null
    if (!hasExecutionInstanceProvisionShape(provision) || provision.uid !== uid || provision.instance_id !== instanceId || provision.phase !== 'prepared') return unknown()
    const record = journal.read()
    if (!record) return unknown()
    const candidates = [record.current, ...(record.previous ? [record.previous] : [])]
      .filter(row => ['committing', 'committed'].includes(row.phase) && row.origin.operation_id === provision.prior_boot_settlement!.operation_id)
    if (candidates.length !== 1) return unknown()
    const attempt = candidates[0], source = attempt.origin.source, proof = executionPriorBootSettlementProof(attempt)
    if (attempt.origin.uid !== uid || source.control.instance_id !== instanceId || !isDeepStrictEqual(proof, provision.prior_boot_settlement)) return unknown()
    const expected = { ...source.provision, profile_sha256: profileSha256, prior_boot_settlement: proof }
    if (Object.prototype.hasOwnProperty.call(provision, 'prepared_profile_sha256')) expected.prepared_profile_sha256 = provision.prepared_profile_sha256
    if (!isDeepStrictEqual(expected, provision)
      || source.commitments.some(row => store.read('commitment', row.commitment_id) !== null)
      || source.domains.some(row => !isDeepStrictEqual(store.read('domain', row.domain_id), { ...row, state: 'stopped', stop_requested: true }))) return unknown()
    const leases = new Set(source.work_slots.flatMap(row => row.lease ? [row.lease.lease_id] : []))
    if (store.list('work_slot').some(row => row.lease && leases.has(row.lease.lease_id))) return unknown()
    const oldControl = source.control_dispatch
    if (oldControl && store.read('control_dispatch', source.control.baseline_id)?.request.operation_id === oldControl.request.operation_id) return unknown()
    for (const row of source.work_dispatches) {
      if (store.read('work_dispatch', row.request.slot.baseline_id)?.request.operation_id === row.request.operation_id) return unknown()
    }
    const core = store.read('core', source.core.baseline_id), oldStartup = source.core.launch?.startup_id
    if (!core || core.uid !== uid || core.instance_id !== instanceId || !['idle', 'starting', 'running', 'stopping'].includes(core.phase)
      || oldStartup && core.launch?.startup_id === oldStartup) return unknown()
    store.assertAvailable()
    return structuredClone({ attempt, proof })
  } catch { return unknown() }
}

/** Only the exact settled before-facility result can bridge an older original boot into ordinary facility verification. */
export function readExecutionPriorBootCompletionSource(store: Store, uid: number, instanceId: string,
  journal: Pick<ExecutionPriorBootSettlementJournal, 'read'>, profileSha256: string): string | null {
  const completed = readExecutionPriorBootCompletion(store, uid, instanceId, journal, profileSha256)
  if (!completed) return null
  const changes = executionPriorBootSettlementChanges(completed.attempt.origin.source, completed.proof)
  if (changes.some(row => !isDeepStrictEqual(store.read(row.kind, row.key),
    row.kind === 'provision' ? { ...row.after, profile_sha256: profileSha256 } : row.after))) return unknown()
  return completed.attempt.origin.source.source_boot_id
}
