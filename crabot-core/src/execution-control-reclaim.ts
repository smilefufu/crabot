import path from 'node:path'
import type { LinuxExecutionControlSlot } from './execution-control-reclaim-types.js'
import type { LinuxExecutionManagedCoreRecord } from './execution-managed-core-types.js'
import { copyLinuxResourceIdentity } from './execution-resource-floor.js'
import { controlUuid } from './execution-control-protocol.js'

export function copyExecutionControlSlot(value: LinuxExecutionControlSlot): LinuxExecutionControlSlot {
  const p = value?.parent
  if (!value || Object.keys(value).sort().join(',') !== 'baseline_id,identity,instance_id,parent,uid'
    || !controlUuid(value.baseline_id) || !/^[a-f0-9]{64}$/.test(value.instance_id) || !Number.isSafeInteger(value.uid) || value.uid < 1 || value.uid > 0xfffffffe
    || !p || Object.keys(p).sort().join(',') !== 'cgroup_path,memory_bytes,nano_cpus,parent,pids'
    || ![p.memory_bytes, p.pids, p.nano_cpus].every(n => Number.isSafeInteger(n) && n > 0) || p.nano_cpus < 10000000 || p.nano_cpus % 10000 !== 0
    || !/^[A-Za-z0-9_-]{1,220}\.slice$/.test(p.parent) || typeof p.cgroup_path !== 'string' || p.cgroup_path !== path.resolve(p.cgroup_path)
    || path.basename(p.cgroup_path) !== p.parent || /[\0\r\n]/.test(p.cgroup_path)) throw new Error('Invalid fixed control slot')
  return { baseline_id: value.baseline_id, instance_id: value.instance_id, uid: value.uid, parent: { ...p }, identity: copyLinuxResourceIdentity(value.identity) }
}

/** Does not infer idle from a missing file or an absent process. */
export function assertIdleExecutionControlRecord(value: LinuxExecutionManagedCoreRecord, slot: Pick<LinuxExecutionControlSlot, 'baseline_id' | 'instance_id' | 'uid'>): void {
  if (!value || Object.keys(value).sort().join(',') !== 'baseline_id,birth,instance_id,launch,phase,uid,version'
    || value.version !== 1 || value.baseline_id !== slot.baseline_id || value.instance_id !== slot.instance_id || value.uid !== slot.uid
    || value.phase !== 'idle' || value.launch !== null || value.birth !== null) throw new Error('Control slot is not the original idle binding')
}
