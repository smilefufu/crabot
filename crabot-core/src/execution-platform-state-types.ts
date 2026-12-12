import type { ExecutionResourceBaseline, ExecutionResourceCommitment, ExecutionResourceVector, ExecutionResourcePoolBaseline, ExecutionResourcePoolLease } from './execution-resource-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { LinuxExecutionResourceSlot, LinuxExecutionResourceOperationRecord } from './execution-opensandbox-types.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import type { LinuxExecutionControlReclaimRecord, LinuxExecutionControlSlot } from './execution-control-reclaim-types.js'
import type { ExecutionInstallBinding } from './execution-platform-install.js'
import type { LinuxExecutionResourcePoolSlot, LinuxExecutionControlPoolRecord } from './execution-control-pool-types.js'
import { assertExecutionInstallBinding } from './execution-platform-install.js'
import { controlUuid } from './execution-control-protocol.js'

/** Canonical fields: protocol-execution-control §1.5. Root-private, never an employee SQL API. */
export interface ExecutionPlatformStoreLimits {
  database_bytes: number
  journal_bytes: number
  record_bytes: number
  records: number
  transaction_bytes: number
  transaction_records: number
  cache_bytes: number
  busy_ms: number
}
export interface ExecutionPlatformInstance {
  instance_id: string
  limit: ExecutionResourceVector
}
export interface ExecutionInstancePriorBootSettlement {
  version: 1
  operation_id: string
  binding: ExecutionInstallBinding
  boot_operation_id: string
  source_boot_id: string
  source_sha256: string
  intent_sha256: string
  native_exit_sha256: string
  objects_exit_sha256: string
  original_core: LinuxExecutionManagedCoreRecord
}
export interface ExecutionPoolInstancePriorBootSettlement {
  version: 1
  operation_id: string
  binding: ExecutionInstallBinding
  boot_operation_id: string
  source_sha256: string
  intent_sha256: string
  native_exit_sha256: string
  objects_exit_sha256: string
}
export interface ExecutionInstanceProvision {
  version: 1
  operation_id: string
  uid: number
  instance_id: string
  binding_sha256: string
  profile_sha256: string
  prepared_profile_sha256?: string
  prior_boot_settlement?: ExecutionInstancePriorBootSettlement
  pool_prior_boot_settlement?: ExecutionPoolInstancePriorBootSettlement
  phase: 'reserved' | 'preparing' | 'prepared' | 'unknown'
}

export function hasExecutionInstanceProvisionShape(provision: ExecutionInstanceProvision): boolean {
  const optional = ['prepared_profile_sha256', 'prior_boot_settlement', 'pool_prior_boot_settlement']
  const fields = Object.keys(provision)
  if (fields.filter(key => !optional.includes(key)).sort().join(',') !== 'binding_sha256,instance_id,operation_id,phase,profile_sha256,uid,version') return false
  if (fields.includes('prepared_profile_sha256') && (provision.phase !== 'prepared' || typeof provision.prepared_profile_sha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(provision.prepared_profile_sha256))) return false
  if (fields.includes('pool_prior_boot_settlement')) {
    const proof = provision.pool_prior_boot_settlement
    try {
      if (fields.includes('prior_boot_settlement') || provision.phase !== 'prepared' || !proof
        || Object.keys(proof).sort().join(',') !== 'binding,boot_operation_id,intent_sha256,native_exit_sha256,objects_exit_sha256,operation_id,source_sha256,version'
        || proof.version !== 1 || !controlUuid(proof.operation_id) || !controlUuid(proof.boot_operation_id)
        || proof.operation_id === proof.boot_operation_id
        || ![proof.source_sha256, proof.intent_sha256, proof.native_exit_sha256, proof.objects_exit_sha256]
          .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) return false
      assertExecutionInstallBinding(proof.binding)
      return true
    } catch { return false }
  }
  if (!fields.includes('prior_boot_settlement')) return true
  // Shape only. Actual settlement authority also requires the original private intent and exact SQL outcome.
  const proof = provision.prior_boot_settlement, original = proof?.original_core
  try {
    if (!proof || Object.keys(proof).sort().join(',') !== 'binding,boot_operation_id,intent_sha256,native_exit_sha256,objects_exit_sha256,operation_id,original_core,source_boot_id,source_sha256,version'
      || provision.phase !== 'prepared' || proof.version !== 1 || !controlUuid(proof.operation_id) || !controlUuid(proof.boot_operation_id)
      || proof.operation_id === proof.boot_operation_id || !controlUuid(proof.source_boot_id)
      || ![proof.source_sha256, proof.intent_sha256, proof.native_exit_sha256, proof.objects_exit_sha256]
        .every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))) return false
    assertExecutionInstallBinding(proof.binding)
    if (proof.source_boot_id === proof.binding.boot_id || !original
      || Object.keys(original).sort().join(',') !== 'baseline_id,birth,instance_id,launch,phase,uid,version'
      || original.version !== 1 || original.instance_id !== provision.instance_id || original.uid !== provision.uid
      || !controlUuid(original.baseline_id) || !['idle', 'starting', 'running', 'stopping'].includes(original.phase)
      || (original.phase === 'idle' ? original.launch !== null || original.birth !== null : !original.launch)
      || ['running', 'stopping'].includes(original.phase) && !original.birth) return false
    return true
  } catch { return false }
}

export interface ExecutionPlatformRecordMap {
  instance: ExecutionPlatformInstance
  baseline: ExecutionResourceBaseline
  pool_baseline: ExecutionResourcePoolBaseline
  pool_lease: ExecutionResourcePoolLease
  pool_slot: LinuxExecutionResourcePoolSlot
  pool_control_dispatch: LinuxExecutionControlPoolRecord
  commitment: ExecutionResourceCommitment
  domain: ExecutionDomainRecord
  work_slot: LinuxExecutionResourceSlot
  control_slot: LinuxExecutionControlSlot
  core: LinuxExecutionManagedCoreRecord
  work_dispatch: LinuxExecutionResourceOperationRecord
  control_dispatch: LinuxExecutionControlReclaimRecord
  provision: ExecutionInstanceProvision
}
