import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'

export interface LinuxExecutionObjectScope {
  parent: string
  cgroup_path: string
  identity: LinuxExecutionResourceIdentity
  max_descendants: number
}
export interface LinuxExecutionObjectCapacityProfile {
  version: 1
  producer: 'opensandbox-1.2.1-crabot-v1'
  max_work_slots: number
  max_control_slots: number
  max_helpers: number
  work_max_descendants: number
  control_max_descendants: number
  platform: LinuxExecutionObjectScope
  infrastructure: LinuxExecutionObjectScope
  helpers: LinuxExecutionObjectScope
}
