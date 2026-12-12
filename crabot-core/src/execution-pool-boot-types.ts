import type { LinuxExecutionResourcePoolSlot, LinuxExecutionControlPoolRecord } from './execution-control-pool-types.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import type { LinuxExecutionResourceSlot, LinuxExecutionResourceOperationRecord } from './execution-opensandbox-types.js'
import type { ExecutionDomainRecord, LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import type { ExecutionResourcePoolLease, ExecutionResourceCommitment } from './execution-resource-types.js'
import type { ExecutionBootContext } from './execution-platform-boot.js'

/** Canonical fields: protocol-execution-control §1.12. Original SQL only, never an exit proof. */
export interface ExecutionPoolBootSlotSource {
  version: 1
  slot: LinuxExecutionResourcePoolSlot
  lease: ExecutionResourcePoolLease | null
  core: LinuxExecutionManagedCoreRecord | null
  work_slot: LinuxExecutionResourceSlot | null
  domain: ExecutionDomainRecord | null
  commitment: ExecutionResourceCommitment | null
  control_dispatch: LinuxExecutionControlPoolRecord | null
  work_dispatch: LinuxExecutionResourceOperationRecord | null
}

/** Canonical fields: protocol-execution-control §1.12. Host exit only, never backend deletion or credit return. */
export interface ExecutionPoolBootNativeExit {
  source_sha256: string
  source_boot_id: string
  boot_id: string
  absent_cgroups: string[]
  absent_runtime: string[]
  units: { Id: string; LoadState: string; ActiveState: string; FragmentPath: string; ControlGroup: string; InvocationID: string; Job: string }[]
  mountinfo_sha256: string
}

/** Canonical fields: protocol-execution-control §1.12. Native stock only; old C remains charged. */
export interface ExecutionPoolBootSlotAttempt {
  operation_id: string
  context: ExecutionBootContext
  predecessor: LinuxExecutionResourcePoolSlot
  source: ExecutionPoolBootSlotSource
  phase: 'captured' | 'proven' | 'dispatching' | 'observed' | 'applied'
  host_exit: ExecutionPoolBootNativeExit | null
  identity: LinuxExecutionResourceIdentity | null
}
export interface ExecutionPoolBootRetainedSource {
  source: ExecutionPoolBootSlotSource
  host_exit: ExecutionPoolBootNativeExit
  settlement_sha256: string | null
}
export interface ExecutionPoolBootSlotRecord {
  version: 1
  initial_preparation_sha256: string
  current: ExecutionPoolBootSlotAttempt
  previous: ExecutionPoolBootSlotAttempt | null
  retained: ExecutionPoolBootRetainedSource | null
}

export interface ExecutionPoolBootRegistryEntry {
  uid: number
  instance_id: string
  operation_id: string
  phase: 'pending' | 'blocked' | 'prepared'
  reason: 'MAINTENANCE' | 'DISABLED' | 'ACCOUNT_UNVERIFIED' | 'SOURCE_UNSETTLED' | 'WORKSPACE_UNVERIFIED' | null
  autostart: 'off' | 'pending' | 'attempted'
}
export interface ExecutionPoolBootPlatformAttempt {
  context: ExecutionBootContext
  autostart_invocation_id: string | null
  accounts: ExecutionPoolBootRegistryEntry[]
}
export interface ExecutionPoolBootPlatformRecord {
  version: 1
  initial_preparation_sha256: string
  current: ExecutionPoolBootPlatformAttempt
  previous: ExecutionPoolBootPlatformAttempt | null
}
