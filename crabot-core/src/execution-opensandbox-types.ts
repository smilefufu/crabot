import type { ExecutionResourceOwner, ExecutionResourceVector } from './execution-resource-types.js'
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
}

export interface OpenSandboxCreationRecord {
  version: 1
  domain_id: string
  owner: ExecutionResourceOwner
  execution_id: string
  commitment_id: string
  plan_sha256: string
  phase: 'preparing' | 'prepared' | 'dispatching'
}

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
