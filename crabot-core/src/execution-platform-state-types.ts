import type { ExecutionResourceBaseline, ExecutionResourceCommitment, ExecutionResourceVector } from './execution-resource-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { LinuxExecutionResourceSlot, LinuxExecutionResourceOperationRecord } from './execution-opensandbox-types.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import type { LinuxExecutionControlReclaimRecord, LinuxExecutionControlSlot } from './execution-control-reclaim-types.js'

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
export interface ExecutionInstanceProvision {
  version: 1
  operation_id: string
  uid: number
  instance_id: string
  binding_sha256: string
  profile_sha256: string
  phase: 'reserved' | 'preparing' | 'prepared' | 'unknown'
}
export interface ExecutionPlatformRecordMap {
  instance: ExecutionPlatformInstance
  baseline: ExecutionResourceBaseline
  commitment: ExecutionResourceCommitment
  domain: ExecutionDomainRecord
  work_slot: LinuxExecutionResourceSlot
  control_slot: LinuxExecutionControlSlot
  core: LinuxExecutionManagedCoreRecord
  work_dispatch: LinuxExecutionResourceOperationRecord
  control_dispatch: LinuxExecutionControlReclaimRecord
  provision: ExecutionInstanceProvision
}
