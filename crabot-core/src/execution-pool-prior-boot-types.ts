import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { ExecutionPoolBootSlotSource } from './execution-pool-boot-types.js'
import type { ExecutionInstanceProvision, ExecutionPlatformInstance } from './execution-platform-state-types.js'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import type { ExecutionInstallBinding } from './execution-platform-install.js'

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
export interface ExecutionPoolInstancePriorBootSlotExit {
  baseline_id: string
  identity: LinuxExecutionResourceIdentity
  host: {
    source_boot_id: string
    boot_id: string
    absent_cgroups: string[]
    absent_runtime: string[]
    units: { Id: string; LoadState: string; ActiveState: string; FragmentPath: string; ControlGroup: string; InvocationID: string; Job: string }[]
    mountinfo_sha256: string
  }
}
export interface ExecutionPoolInstancePriorBootNativeExit {
  source_sha256: string
  binding: ExecutionInstallBinding
  slots: ExecutionPoolInstancePriorBootSlotExit[]
}
