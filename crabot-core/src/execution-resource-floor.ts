import type { ExecutionResourceBaseline } from './execution-resource-types.js'
import type { ExecutionResourceFloorEvidence, LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import { controlUuid } from './execution-control-protocol.js'

/** Validates the trusted observer's data shape; this does not inspect or shrink a real cgroup. */
export function copyLinuxResourceIdentity(value: LinuxExecutionResourceIdentity): LinuxExecutionResourceIdentity {
  if (!value || Object.keys(value).sort().join(',') !== 'boot_id,cgroup_inode,invocation_id'
    || !controlUuid(value.boot_id) || typeof value.cgroup_inode !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value.cgroup_inode)
    || BigInt(value.cgroup_inode) > 18446744073709551615n || typeof value.invocation_id !== 'string' || !/^[a-f0-9]{32}$/.test(value.invocation_id)) {
    throw new Error('Invalid Linux resource identity')
  }
  return { boot_id: value.boot_id, cgroup_inode: value.cgroup_inode, invocation_id: value.invocation_id }
}

export function copyResourceFloor(value: ExecutionResourceFloorEvidence, baseline: Pick<ExecutionResourceBaseline, 'baseline_id' | 'resources'> | null): ExecutionResourceFloorEvidence {
  if (!value || Object.keys(value).sort().join(',') !== 'baseline_id,identity,lease_id,limit,memory_current_bytes'
    || !baseline || value.baseline_id !== baseline.baseline_id || !controlUuid(value.lease_id)
    || !value.limit || Object.keys(value.limit).sort().join(',') !== 'memory_bytes,pids'
    || value.limit.memory_bytes !== baseline.resources.memory_bytes || value.limit.pids !== baseline.resources.pids
    || !Number.isSafeInteger(value.memory_current_bytes) || value.memory_current_bytes < 0
    || value.memory_current_bytes > baseline.resources.memory_bytes) throw new Error('Invalid resource floor evidence')
  return { baseline_id: value.baseline_id, lease_id: value.lease_id, identity: copyLinuxResourceIdentity(value.identity),
    limit: { ...baseline.resources }, memory_current_bytes: value.memory_current_bytes }
}
