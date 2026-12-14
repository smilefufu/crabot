import type { WorkerProcessIdentity } from 'crabot-shared'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import type { ExecutionBackendRoleLimit } from './execution-opensandbox-types.js'

/** Canonical fields: protocol-execution-control §1.1. Root-private failure metadata. */
export interface LinuxExecutionManagedCoreDiagnostic {
  operation: 'start_core' | 'stop_core'
  uid: number
  startup_id: string | null
  phase: 'idle' | 'starting' | 'running' | 'stopping'
  stage: 'verify_installation' | 'verify_capacity' | 'prepare_parent' | 'verify_programs' | 'persist_starting'
    | 'dispatch_start' | 'observe_controller' | 'persist_controller' | 'observe_core' | 'persist_running'
    | 'persist_stopping' | 'observe_original' | 'dispatch_stop' | 'observe_stopped' | 'persist_idle'
  reason: 'NOT_READY' | 'CAPACITY_WAIT' | 'OUTCOME_UNKNOWN' | 'DEADLINE_EXCEEDED' | 'PERSISTENCE_FAILED'
    | 'IDENTITY_UNVERIFIED' | 'OPERATION_FAILED'
}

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
export interface LinuxUserCorePolicy {
  registration_binding: string
  policy: 'enabled' | 'disabled'
  settings_revision: number
}

export interface LinuxExecutionManagedCoreLaunch {
  startup_id: string
  unit: string
  parent: ExecutionBackendRoleLimit
  parent_identity: LinuxExecutionResourceIdentity
  limits: LinuxExecutionControlBudget
  user_sandbox?: LinuxUserCorePolicy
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
