import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionPoolBootSlotSource } from './execution-pool-boot-types.js'
import type { ExecutionInstanceProvision, ExecutionPlatformInstance } from './execution-platform-state-types.js'

/** Canonical fields: protocol-execution-control §1.12. Neither graph is an exit proof. */
export interface ExecutionPoolInstancePriorBootSlotSource {
  stock: LinuxExecutionResourcePoolSlot
  source: ExecutionPoolBootSlotSource
}
export interface ExecutionPoolInstancePriorBootSource {
  version: 1
  uid: number
  gid: number
  instance: ExecutionPlatformInstance
  provision: ExecutionInstanceProvision
  slots: ExecutionPoolInstancePriorBootSlotSource[]
}
