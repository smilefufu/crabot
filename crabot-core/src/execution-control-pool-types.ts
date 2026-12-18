import type { ExecutionControlPoolLease, ExecutionResourcePoolBaseline } from './execution-resource-types.js'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import type { ExecutionBackendRoleLimit, LinuxExecutionResourceHelper } from './execution-opensandbox-types.js'

/** Canonical fields: protocol-execution-control §1.12. Root-only pool transitions. */
export interface LinuxExecutionResourcePoolSlot {
  baseline: ExecutionResourcePoolBaseline
  parent: ExecutionBackendRoleLimit
  identity: LinuxExecutionResourceIdentity
}
/** Canonical fields: protocol-execution-control §1.12. Root-only service composition. */
export interface LinuxExecutionSlotPoolConfiguration {
  slots: ReadonlyArray<LinuxExecutionResourcePoolSlot>
  core_wait_ms: number
}
export interface LinuxExecutionControlPoolSlot extends LinuxExecutionResourcePoolSlot {}
export interface LinuxExecutionControlPoolRequest {
  version: 1
  operation_id: string
  kind: 'activate_control' | 'park_control'
  slot: LinuxExecutionControlPoolSlot
  lease: ExecutionControlPoolLease
  helper: LinuxExecutionResourceHelper
}
export interface LinuxExecutionControlPoolResult {
  version: 1
  operation_id: string
  baseline_id: string
  lease_id: string
  helper_invocation_id: string | null
  state: 'pending' | 'active' | 'parked' | 'reclaiming' | 'unknown'
  memory_current_bytes: number | null
}
export interface LinuxExecutionControlPoolRecord {
  version: 1
  request: LinuxExecutionControlPoolRequest
  phase: 'prepared' | 'dispatching' | 'confirmed' | 'retired'
  helper_invocation_id: string | null
  helper_exit: { code: number; status: number; result: string } | null
  observed_result: LinuxExecutionControlPoolResult | null
}
