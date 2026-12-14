import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { copyExecutionControlSlot } from './execution-control-reclaim.js'
import { copyLinuxResourceIdentity } from './execution-resource-floor.js'
import type { LinuxExecutionControlSlot } from './execution-control-reclaim-types.js'
import type { LinuxExecutionManagedCoreLaunch, LinuxExecutionManagedCoreRecord, LinuxUserCorePolicy } from './execution-managed-core-types.js'

const invalid = (): never => { throw new ExecutionControlError('NOT_READY') }
const positive = (value: number) => Number.isSafeInteger(value) && value > 0
const canonical = (value: string) => typeof value === 'string' && path.isAbsolute(value)
  && path.normalize(value) === value && value !== '/' && !/[\0\r\n]/.test(value)

export function copyLinuxUserCorePolicy(value: LinuxUserCorePolicy | undefined, registrationBinding?: string): LinuxUserCorePolicy {
  if (!value || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'policy,registration_binding,settings_revision'
    || typeof registrationBinding !== 'string' || !/^[a-f0-9]{64}$/.test(registrationBinding) || value.registration_binding !== registrationBinding
    || !['enabled', 'disabled'].includes(value.policy) || !Number.isSafeInteger(value.settings_revision) || value.settings_revision < 0
    || value.settings_revision === 0 && value.policy !== 'enabled') return invalid()
  return { registration_binding: registrationBinding, policy: value.policy, settings_revision: value.settings_revision }
}

/** Shape and binding only. This function does not claim a process or prove its exit. */
export function assertExecutionManagedCoreLaunch(value: LinuxExecutionManagedCoreLaunch, named = true, registrationBinding?: string): void {
  const p = value?.parent, l = value?.limits
  const personal = value && Object.prototype.hasOwnProperty.call(value, 'user_sandbox')
  const keys = 'limits,parent,parent_identity,startup_id,unit' + (personal ? ',user_sandbox' : '')
  if (!value || Object.keys(value).sort().join(',') !== keys || !controlUuid(value.startup_id)
    || named && value.unit !== 'crabot-core-' + value.startup_id.replace(/-/g, '') + '.service'
    || !p || Object.keys(p).sort().join(',') !== 'cgroup_path,memory_bytes,nano_cpus,parent,pids'
    || !canonical(p.cgroup_path) || !/^[A-Za-z0-9_-]{1,220}\.slice$/.test(p.parent) || path.basename(p.cgroup_path) !== p.parent
    || !l || Object.keys(l).sort().join(',') !== 'memory_bytes,nano_cpus,pids' || !Object.values(l).every(positive)
    || ![p.memory_bytes, p.nano_cpus, p.pids].every(positive) || l.nano_cpus < 10000000 || l.nano_cpus % 10000 !== 0
    || l.memory_bytes !== p.memory_bytes || l.pids !== p.pids || l.nano_cpus !== p.nano_cpus) return invalid()
  if (personal) copyLinuxUserCorePolicy(value.user_sandbox, registrationBinding)
  copyLinuxResourceIdentity(value.parent_identity)
}

/** Original persisted Core metadata, shared by live launchers and read-only recovery inspection. */
export function copyExecutionManagedCoreRecord(value: LinuxExecutionManagedCoreRecord, original: LinuxExecutionControlSlot,
  node: string, registrationBinding?: string): LinuxExecutionManagedCoreRecord {
  const slot = copyExecutionControlSlot(original), r = value
  if (!canonical(node) || !r || Object.keys(r).sort().join(',') !== 'baseline_id,birth,instance_id,launch,phase,uid,version'
    || r.version !== 1 || r.baseline_id !== slot.baseline_id || r.instance_id !== slot.instance_id || r.uid !== slot.uid
    || !['idle', 'starting', 'running', 'stopping'].includes(r.phase)
    || (r.phase === 'idle' ? r.launch !== null || r.birth !== null : r.launch === null)
    || ['running', 'stopping'].includes(r.phase) && !r.birth) return invalid()
  if (r.launch) {
    assertExecutionManagedCoreLaunch(r.launch, true, registrationBinding)
    const limits = { memory_bytes: slot.parent.memory_bytes, pids: slot.parent.pids, nano_cpus: slot.parent.nano_cpus }
    if (!isDeepStrictEqual(r.launch.parent, slot.parent) || !isDeepStrictEqual(r.launch.parent_identity, slot.identity)
      || !isDeepStrictEqual(r.launch.limits, limits)) return invalid()
  }
  if (r.birth) {
    const b = r.birth, process = b.controller
    if (Object.keys(b).sort().join(',') !== 'cgroup_path,controller,identity,instance_id,limits,startup_id,uid,unit'
      || b.instance_id !== slot.instance_id || b.uid !== slot.uid || b.unit !== r.launch!.unit
      || b.startup_id !== r.launch!.startup_id || b.cgroup_path !== r.launch!.parent.cgroup_path + '/' + r.launch!.unit
      || !b.limits || Object.keys(b.limits).sort().join(',') !== 'memory_bytes,nano_cpus,pids'
      || (['memory_bytes', 'pids', 'nano_cpus'] as const).some(key => b.limits[key] !== r.launch!.limits[key])
      || copyLinuxResourceIdentity(b.identity).boot_id !== r.launch!.parent_identity.boot_id
      || !process || Object.keys(process).sort().join(',') !== 'executable,owner,parent,pid,started' || !positive(process.pid)
      || process.parent !== 1 || process.owner !== String(slot.uid) || process.executable !== node
      || typeof process.started !== 'string' || !process.started || process.started.length > 4096) return invalid()
  }
  return structuredClone(r)
}
