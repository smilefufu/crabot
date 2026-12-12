import type { LinuxExecutionResourcePoolSlot, LinuxExecutionControlPoolRecord } from './execution-control-pool-types.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import type { LinuxExecutionResourceSlot, LinuxExecutionResourceOperationRecord } from './execution-opensandbox-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionResourcePoolLease, ExecutionResourceCommitment } from './execution-resource-types.js'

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
