import type { WorkerProcessIdentity } from 'crabot-shared'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import type { ExecutionBackendRoleLimit } from './execution-opensandbox-types.js'

/** Canonical fields: protocol-execution-control §1.1. Trusted startup facts only. */
export interface LinuxExecutionControlBudget {
  memory_bytes: number
  nano_cpus: number
  pids: number
}

export interface LinuxExecutionManagedCoreBirth {
  instance_id: string
  uid: number
  startup_id: string
  unit: string
  cgroup_path: string
  identity: LinuxExecutionResourceIdentity
  limits: LinuxExecutionControlBudget
  controller: WorkerProcessIdentity
}

/** Canonical fields: protocol-execution-control §1.2. Root-only fixed control slot. */
export interface LinuxExecutionManagedCoreLaunch {
  startup_id: string
  unit: string
  parent: ExecutionBackendRoleLimit
  parent_identity: LinuxExecutionResourceIdentity
  limits: LinuxExecutionControlBudget
}

export interface LinuxExecutionManagedCoreRecord {
  version: 1
  baseline_id: string
  instance_id: string
  uid: number
  phase: 'idle' | 'starting' | 'running' | 'stopping'
  launch: LinuxExecutionManagedCoreLaunch | null
  birth: LinuxExecutionManagedCoreBirth | null
}
