import { createHash } from 'node:crypto'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { parseLinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import { sizeLinuxExecutionSlotPools } from './execution-slot-pool-plan.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionPlannedPoolSlot } from './execution-slot-pool-preparation-types.js'

const uuid = (text: string) => {
  const h = createHash('sha256').update(text).digest('hex')
  return h.slice(0,8)+'-'+h.slice(8,12)+'-4'+h.slice(13,16)+'-8'+h.slice(17,20)+'-'+h.slice(20,32)
}

/** Fixed material only: no native identity adoption, OS calls, instance registration or resource charge. */
export function installedExecutionSlotPoolPlan(profile: LinuxExecutionInstalledProfile, operation_id: string): LinuxExecutionPlannedPoolSlot[] {
  const p = parseLinuxExecutionInstalledProfile(profile)
  if (!controlUuid(operation_id)) throw new ExecutionControlError('NOT_READY')
  const sizing = sizeLinuxExecutionSlotPools({ capacity: p.capacity, core_peak: { memory_bytes: p.core_budget.memory_bytes, pids: p.core_budget.pids },
    work_baseline: p.work_baseline, work_commitment: { memory_bytes: p.workload.work.memory_bytes + p.workload.auxiliary.memory_bytes,
      pids: p.workload.work.pids + p.workload.auxiliary.pids } })
  const slots: LinuxExecutionPlannedPoolSlot[] = []
  for (const kind of ['control','work'] as const) {
    const pool_id = uuid(operation_id+'\0'+kind), count = kind === 'control' ? sizing.control_slots : sizing.work_slots
    for (let slot_id=1; slot_id<=count; slot_id++) {
      const resources = { ...kind === 'control' ? sizing.control_baseline : sizing.work_baseline }
      const parent = 'crabot-execution-'+(kind === 'control' ? 'cslot' : 'wslot')+slot_id+'.slice'
      slots.push({ baseline: { baseline_id: uuid(pool_id+'\0'+slot_id), pool_id, slot_id, kind, resources,
        commitment_resources: { ...kind === 'control' ? sizing.control_increment : sizing.work_commitment } },
        parent: { parent, cgroup_path: '/crabot.slice/crabot-execution.slice/'+parent, ...resources,
          nano_cpus: kind === 'control' ? p.core_budget.nano_cpus : p.work_parent.nano_cpus } })
    }
  }
  return slots
}
