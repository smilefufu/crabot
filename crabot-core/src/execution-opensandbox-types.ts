import type { ExecutionResourceOwner, ExecutionResourceVector, ExecutionWorkPoolLease } from './execution-resource-types.js'
import type { ExecutionResourceFloorEvidence, LinuxExecutionResourceIdentity } from './execution-domain-types.js'

export interface ExecutionBackendRoleLimit {
  parent: string
  cgroup_path: string
  memory_bytes: number
  nano_cpus: number
  pids: number
}
export interface OpenSandboxExecutionPlan {
  version: 1
  domain_id: string
  owner: ExecutionResourceOwner
  execution_id: string
  commitment_id: string
  request_json: string
  workload_uid: number
  workload_gid: number
  roles: {
    work: ExecutionBackendRoleLimit
    auxiliary: ExecutionBackendRoleLimit
  }
}
export interface OpenSandboxPlatformPolicy {
  version: 1
  docker_host: string
  plans_directory: string
  infrastructure: ExecutionBackendRoleLimit
  object_capacity_file: string
}

interface OpenSandboxCreationIdentity {
  domain_id: string
  owner: ExecutionResourceOwner
  execution_id: string
  commitment_id: string
  plan_sha256: string
}
export interface OpenSandboxCreationBinding {
  boot_id: string
  core_id: string
  server_pid: number
  server_start_ticks: string
}
export type OpenSandboxCreationRecord = OpenSandboxCreationIdentity & (
  | { version: 1; phase: 'preparing' | 'prepared' | 'dispatching' }
  | { version: 2; phase: 'preparing' | 'prepared' | 'dispatching' | 'retired'; backend: OpenSandboxCreationBinding }
)
export type OpenSandboxCreateReceipt = OpenSandboxCreationIdentity & { version: 1; backend: OpenSandboxCreationBinding } & (
  | { state: 'accepted' | 'closed_before_acceptance'; sandbox_id: null; reason_code: null }
  | { state: 'accepted'; sandbox_id: string; reason_code: 'backend_outcome_unknown' }
  | { state: 'created'; sandbox_id: string; reason_code: null }
  | { state: 'rejected_before_effect'; sandbox_id: null; reason_code: 'preflight_failed' }
  | { state: 'rolled_back'; sandbox_id: string; reason_code: 'backend_create_rolled_back' }
)

export interface LinuxExecutionResourceLease {
  lease_id: string
  domain_id: string
  owner: ExecutionResourceOwner
  execution_id: string
  commitment_id: string
  resources: ExecutionResourceVector
  state: 'assigned' | 'reclaiming' | 'sealed' | 'unknown'
  resource_floor: ExecutionResourceFloorEvidence | null
}
export interface LinuxExecutionResourceSlot {
  baseline_id: string
  instance_id: string
  parent: ExecutionBackendRoleLimit
  identity: LinuxExecutionResourceIdentity
  lease: LinuxExecutionResourceLease | null
}
export interface LinuxExecutionResourceSlotSnapshot {
  version: 1
  slots: LinuxExecutionResourceSlot[]
}

export interface LinuxExecutionResourceHelper {
  unit: string
  cgroup_path: string
  memory_bytes: number
  nano_cpus: number
  pids: number
  timeout_ms: number
}
export interface LinuxExecutionResourceOperationRequest {
  version: 1
  operation_id: string
  kind: 'activate' | 'reclaim'
  slot: LinuxExecutionResourceSlot
  helper: LinuxExecutionResourceHelper
  slots_max_bytes: number
  pool_lease?: ExecutionWorkPoolLease
}
export interface LinuxExecutionResourceOperationResult {
  version: 1
  operation_id: string
  baseline_id: string
  lease_id: string
  helper_invocation_id: string | null
  state: 'pending' | 'active' | 'reclaiming' | 'sealed' | 'unknown'
  memory_current_bytes: number | null
  resource_floor: ExecutionResourceFloorEvidence | null
}
export interface LinuxExecutionResourceHelperPolicy {
  parent: ExecutionBackendRoleLimit
  budget: Omit<LinuxExecutionResourceHelper, 'unit' | 'cgroup_path'>
  max_in_flight: number
  slots_max_bytes: number
  node_path: string
  node_sha256: string
  program_path: string
  program_sha256: string
}
export interface LinuxExecutionResourceOperationRecord {
  version: 1
  request: LinuxExecutionResourceOperationRequest
  phase: 'prepared' | 'dispatching' | 'confirmed' | 'retired'
  helper_invocation_id: string | null
  helper_exit: { code: number; status: number; result: string } | null
  observed_result: LinuxExecutionResourceOperationResult | null
}
