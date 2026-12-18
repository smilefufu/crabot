import type { ExecutionResourcePoolBaseline } from './execution-resource-types.js'
import type { ExecutionBackendRoleLimit } from './execution-opensandbox-types.js'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import type { ExecutionInstallBinding } from './execution-platform-install.js'

/** Canonical fields: protocol-execution-control §1.7. Sole Root preparation, never employee input. */
export interface LinuxExecutionPlannedPoolSlot {
  baseline: ExecutionResourcePoolBaseline
  parent: ExecutionBackendRoleLimit
}
export interface LinuxExecutionPoolPreparationEntry {
  slot: LinuxExecutionPlannedPoolSlot
  phase: 'reserved' | 'dispatching' | 'observed'
  identity: LinuxExecutionResourceIdentity | null
}
export interface LinuxExecutionPoolPreparationRecord {
  version: 1
  operation_id: string
  binding: ExecutionInstallBinding
  phase: 'preparing' | 'prepared'
  slots: LinuxExecutionPoolPreparationEntry[]
}
