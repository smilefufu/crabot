import type { LinuxExecutionInstancePlan } from './execution-linux-instance-provisioner.js'
import type { ExecutionResourceVector } from './execution-resource-types.js'
import type { LinuxExecutionWorkspaceAccount } from './execution-linux-resources.js'

/** Canonical fields: protocol-execution-control §1.12. Account files, never a physical resource position. */
export interface LinuxExecutionPoolAccountPlan {
  account: LinuxExecutionInstancePlan['account']
  instance_id: string
  profile_sha256: string
  limit: ExecutionResourceVector
  resources: LinuxExecutionWorkspaceAccount
}

/** Original same-boot completed workspace preparation, never a resource lease or runtime-ready claim. */
export interface LinuxExecutionPoolAccountReceipt {
  version: 1
  operation_id: string
  binding_sha256: string
  profile_sha256: string
  boot_id: string
  workspace: { device: string; inode: string }
}
