import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import type { ExecutionBackendRoleLimit, LinuxExecutionResourceHelper } from './execution-opensandbox-types.js'

/** Canonical fields: protocol-execution-control §1.3. Root-only control cleanup. */
export interface LinuxExecutionControlSlot {
  baseline_id: string
  instance_id: string
  uid: number
  parent: ExecutionBackendRoleLimit
  identity: LinuxExecutionResourceIdentity
}
export interface LinuxExecutionControlReclaimRequest {
  version: 1
  operation_id: string
  kind: 'reclaim_control'
  slot: LinuxExecutionControlSlot
  helper: LinuxExecutionResourceHelper
}
export interface LinuxExecutionControlReclaimResult {
  version: 1
  operation_id: string
  baseline_id: string
  helper_invocation_id: string | null
  state: 'pending' | 'ready' | 'reclaiming' | 'unknown'
  memory_current_bytes: number | null
}
export interface LinuxExecutionControlReclaimRecord {
  version: 1
  request: LinuxExecutionControlReclaimRequest
  phase: 'prepared' | 'dispatching' | 'confirmed' | 'retired'
  helper_invocation_id: string | null
  helper_exit: { code: number; status: number; result: string } | null
  observed_result: LinuxExecutionControlReclaimResult | null
}
