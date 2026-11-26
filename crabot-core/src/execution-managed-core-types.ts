import type { WorkerProcessIdentity } from 'crabot-shared'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'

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
