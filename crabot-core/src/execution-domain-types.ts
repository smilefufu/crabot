/** Canonical fields: protocol-execution-safety §11. */
import type { ExecutionResourceOwner, ExecutionResourceVector } from './execution-resource-types.js'

export interface ExecutionDomainRecord {
  domain_id: string
  owner: ExecutionResourceOwner
  execution_id: string
  commitment_id: string
  sandbox_id: string | null
  state: 'preparing' | 'ready' | 'stopping' | 'unknown' | 'stopped'
  stop_requested: boolean
}

export interface ExecutionDomainSnapshot {
  version: 1
  domains: ExecutionDomainRecord[]
}

export interface ExecutionDomainEvidence {
  domain_id: string
  owner: ExecutionResourceOwner
  execution_id: string
  commitment_id: string
  sandbox_id: string | null
  state: 'running' | 'stopped' | 'unknown'
  creation_settled: boolean
  ownership_verified: boolean
  isolation_verified: boolean
  resource_limits_verified: boolean
  resources_reclaimed: boolean
  resource_floor: ExecutionResourceFloorEvidence | null
}

export interface LinuxExecutionResourceIdentity {
  boot_id: string
  cgroup_inode: string
  invocation_id: string
}

export interface ExecutionResourceFloorEvidence {
  baseline_id: string
  lease_id: string
  identity: LinuxExecutionResourceIdentity
  limit: ExecutionResourceVector
  memory_current_bytes: number
}
