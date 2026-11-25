import type { ExecutionResourceOwner } from './execution-resource-types.js'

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
