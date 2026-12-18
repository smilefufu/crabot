import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { installedExecutionSlotPoolPlan } from './execution-installed-slot-pool-plan.js'
import { installedExecutionPoolSlice } from './execution-installed-pool-slice.js'
import type { ExecutionSlotPoolPreparationJournal } from './execution-slot-pool-preparation.js'
import type { LinuxExecutionPlannedPoolSlot } from './execution-slot-pool-preparation-types.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'

const unknown=():never=>{throw new ExecutionControlError('OUTCOME_UNKNOWN')}

/** Initial platform creation only. Boot/recovery keeps its separate original operation records. */
export function installedExecutionSlotPoolNative(profile:LinuxExecutionInstalledProfile,objects:LinuxExecutionObjectCapacityProfile,
  journal:ExecutionSlotPoolPreparationJournal,assertOwner:()=>void){
  const original=(slot:LinuxExecutionPlannedPoolSlot,phase:'reserved'|'dispatching'|'observed',operation_id?:string)=>{
    assertOwner()
    if(process.platform!=='linux'||process.getuid?.()!==0||process.geteuid?.()!==0)unknown()
    const record=journal.read()
    if(!record||record.phase!=='preparing'||operation_id!==undefined&&operation_id!==record.operation_id) return unknown()
    const plan=installedExecutionSlotPoolPlan(profile,record.operation_id),index=plan.findIndex(p=>p.baseline.baseline_id===slot.baseline.baseline_id)
    if(index<0||!isDeepStrictEqual(plan[index],slot)||record.slots[index].phase!==phase
      ||!isDeepStrictEqual(record.slots[index].slot,slot)||objects.max_control_slots!==plan.filter(p=>p.baseline.kind==='control').length
      ||objects.max_work_slots!==plan.filter(p=>p.baseline.kind==='work').length)unknown()
    const current=()=>{assertOwner();if(!isDeepStrictEqual(journal.read(),record))unknown()}
    const maximum=slot.baseline.kind==='control'?objects.control_max_descendants:objects.work_max_descendants
    if(!Number.isSafeInteger(maximum)||maximum<1)unknown()
    return {record,current,maximum,description:'Crabot pool '+record.operation_id+' '+slot.baseline.baseline_id}
  }
  const native=(slot:LinuxExecutionPlannedPoolSlot,phase:'reserved'|'dispatching'|'observed',operation_id?:string)=>{
    const {record,current,maximum,description}=original(slot,phase,operation_id)
    return installedExecutionPoolSlice(slot,record.binding.boot_id,maximum,description,current)
  }
  return {
    assertFresh:async(slot:LinuxExecutionPlannedPoolSlot)=>native(slot,'reserved').assertFresh(),
    create:async(slot:LinuxExecutionPlannedPoolSlot,operation_id:string)=>native(slot,'dispatching',operation_id).create(),
    observe:async(slot:LinuxExecutionPlannedPoolSlot,operation_id:string)=>{
      const row=journal.read()?.slots.find(r=>r.slot.baseline.baseline_id===slot.baseline.baseline_id)
      if(row?.phase!=='dispatching'&&row?.phase!=='observed')return unknown()
      return native(slot,row.phase,operation_id).observe()
    },
  }
}
