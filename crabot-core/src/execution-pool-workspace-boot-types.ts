import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionBootContext } from './execution-platform-boot.js'
import type { LinuxExecutionPoolAccountPlan, LinuxExecutionPoolAccountReceipt } from './execution-pool-account-types.js'

export interface ExecutionPoolWorkspaceBootRequest {
  context: ExecutionBootContext
  operation_id: string
  instance_id: string
  account: Pick<LinuxExecutionPoolAccountPlan['account'], 'uid' | 'gid' | 'user' | 'home' | 'data_dir' | 'port_offset'>
  source: LinuxExecutionPoolAccountReceipt
}
export interface ExecutionPoolWorkspaceBootOutput {
  version: 1
  request_sha256: string
  producer: WorkerProcessIdentity | null
  workspace: LinuxExecutionPoolAccountReceipt['workspace'] | null
}
export interface ExecutionPoolWorkspaceBootAttempt {
  request: ExecutionPoolWorkspaceBootRequest
  phase: 'prepared' | 'dispatching' | 'completed'
  parent: WorkerProcessIdentity | null
  prior_output: ExecutionPoolWorkspaceBootOutput | null
  output: ExecutionPoolWorkspaceBootOutput | null
}
export interface ExecutionPoolWorkspaceBootRecord {
  version: 1
  current: ExecutionPoolWorkspaceBootAttempt
  previous: ExecutionPoolWorkspaceBootAttempt | null
}
