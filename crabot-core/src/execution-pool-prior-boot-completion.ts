import { isDeepStrictEqual } from 'node:util'
import { createHash } from 'node:crypto'
import { ExecutionControlError } from './execution-control-protocol.js'
import { hasExecutionInstanceProvisionShape } from './execution-platform-state-types.js'
import { executionPoolPriorBootSettlementProof, executionPoolPriorBootSettlementSource,
  type ExecutionPoolPriorBootSettlementJournal } from './execution-pool-prior-boot-settlement-journal.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import { executionPoolBootHeldIdentity } from './execution-pool-boot-source.js'
import type { ExecutionPoolBootRetainedSource } from './execution-pool-boot-types.js'
import type { ExecutionInstallBinding } from './execution-platform-install.js'

type Store = Pick<ExecutionPlatformState, 'read' | 'list' | 'assertAvailable'>
const unknown = (): never => { throw new ExecutionControlError('OUTCOME_UNKNOWN') }

/** Exact original receipt and outcome only. A later tenant's Core/stock/metadata never becomes the old owner's launcher. */
export function readExecutionPoolPriorBootCompletion(store: Store, uid: number, instanceId: string,
  journal: Pick<ExecutionPoolPriorBootSettlementJournal, 'confirmDurable'>, profileSha256: string) {
  try {
    if (typeof profileSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(profileSha256)) return unknown()
    store.assertAvailable()
    const provision = store.read('provision', instanceId)
    if (!provision?.pool_prior_boot_settlement) return null
    if (!hasExecutionInstanceProvisionShape(provision) || provision.uid !== uid || provision.instance_id !== instanceId || provision.phase !== 'prepared') return unknown()
    const record = journal.confirmDurable()
    if (!record) return unknown()
    const candidates = [record.current, ...(record.previous ? [record.previous] : [])].filter(attempt =>
      ['committing', 'committed'].includes(attempt.phase) && attempt.origin.operation_id === provision.pool_prior_boot_settlement!.operation_id)
    if (candidates.length !== 1) return unknown()
    const attempt = candidates[0], source = executionPoolPriorBootSettlementSource(attempt), proof = executionPoolPriorBootSettlementProof(attempt)
    const expected={...source.provision,profile_sha256:profileSha256,pool_prior_boot_settlement:proof,
      ...(provision.prepared_profile_sha256===undefined?{}:{prepared_profile_sha256:source.provision.prepared_profile_sha256??source.provision.profile_sha256})}
    if (source.uid !== uid || source.instance.instance_id !== instanceId || !isDeepStrictEqual(proof, provision.pool_prior_boot_settlement)
      || !isDeepStrictEqual(store.read('instance', instanceId), source.instance)
      || !isDeepStrictEqual(provision, expected)) return unknown()
    const workIds = new Set(source.slots.flatMap(row => [
      ...(row.source.lease?.kind === 'work' ? [row.source.lease.lease_id] : []),
      ...(row.source.work_slot?.instance_id === instanceId && row.source.work_slot.lease ? [row.source.work_slot.lease.lease_id] : []),
    ]))
    if (store.list('work_slot').some(row => row.lease && workIds.has(row.lease.lease_id))) return unknown()
    for (const row of source.slots) {
      const original = row.source, id = row.stock.baseline.baseline_id, lease = original.lease
      const domain = original.domain ? store.read('domain', original.domain.domain_id) : null
      if (!isDeepStrictEqual(store.read('pool_baseline', id), row.stock.baseline)
        || lease && store.read('pool_lease', lease.lease_id) !== null
        || original.commitment && store.read('commitment', original.commitment.commitment_id) !== null
        || original.domain && domain !== null && !isDeepStrictEqual(domain, { ...original.domain, state: 'stopped', stop_requested: true })
        || original.control_dispatch && store.read('pool_control_dispatch', id)?.request.operation_id === original.control_dispatch.request.operation_id
        || original.work_dispatch && store.read('work_dispatch', id)?.request.operation_id === original.work_dispatch.request.operation_id) return unknown()
      // Pool rows may now belong to another UID. Only the old startup is forbidden, not a legitimate replacement.
      const core = store.read('core', id)
      if (original.core && !core || lease?.kind === 'control' && core?.launch?.startup_id === lease.startup_id) return unknown()
    }
    store.assertAvailable()
    return structuredClone({ attempt, source, proof })
  } catch { return unknown() }
}

/** Sole-writer qualification for a retained slot marker, including the SQL-committed/journal-unconfirmed crash window. */
export function readExecutionPoolPriorBootRetainedSettlement(store: Store, retained: Pick<ExecutionPoolBootRetainedSource, 'source'>,
  journal: Pick<ExecutionPoolPriorBootSettlementJournal, 'confirmDurable'>, binding: ExecutionInstallBinding, profileSha256: string): string | null {
  try {
    store.assertAvailable()
    const original = retained.source, id = original.lease?.kind === 'control' ? original.lease.instance_id
      : original.lease?.owner.instance_id ?? original.work_slot?.instance_id
    if (!id || !executionPoolBootHeldIdentity(original)) return unknown()
    const provision = store.read('provision', id), receipt = provision?.pool_prior_boot_settlement
    if (!receipt) return null
    const record = journal.confirmDurable()
    if (!record) return unknown()
    const candidate = [record.current, ...(record.previous ? [record.previous] : [])].find(row => row.origin.operation_id === receipt.operation_id)
    if (!candidate) return unknown()
    const source = executionPoolPriorBootSettlementSource(candidate)
    // A previous receipt for the same account does not settle a newer, different original lease.
    if (!source.slots.some(row => isDeepStrictEqual(executionPoolBootHeldIdentity(row.source), executionPoolBootHeldIdentity(original)))) return null
    const completed = readExecutionPoolPriorBootCompletion(store, provision.uid, id, journal, profileSha256)
    if (!completed || !isDeepStrictEqual(completed.proof, receipt) || receipt.binding.core_id !== binding.core_id
      || receipt.binding.profile_sha256 !== binding.profile_sha256) return unknown()
    return createHash('sha256').update(JSON.stringify(receipt)).digest('hex')
  } catch { return unknown() }
}
