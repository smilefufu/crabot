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
