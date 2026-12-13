import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { ExecutionPlatformRecordFile } from './execution-platform-record-file.js'
import { ExecutionSlotPoolPreparationJournal } from './execution-slot-pool-preparation.js'
import { ExecutionPlatformBootJournal,executionBootRecoveryFile } from './execution-platform-boot.js'
import { ExecutionPoolBootSlotJournal } from './execution-pool-boot-slot.js'
import { copyExecutionPoolBootPlatformRecord } from './execution-pool-boot-recovery.js'
import { readPreparedExecutionSlotPools } from './execution-slot-pool-preparation.js'
import { readExecutionPoolBootInventory } from './execution-pool-boot-inventory.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionPoolGeneration } from './execution-pool-generation.js'
import type { ExecutionPoolBootPlatformRecord } from './execution-pool-boot-types.js'
import type { ExecutionInstallBinding } from './execution-platform-install.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionPoolPreparationRecord,LinuxExecutionPlannedPoolSlot } from './execution-slot-pool-preparation-types.js'

const unknown=():never=>{throw new ExecutionControlError('OUTCOME_UNKNOWN')}

/** Read-only physical provenance. Neither a prior stock generation nor its receipt authorizes an old executable. */
export function readExecutionPoolStock(directory:string,profile:LinuxExecutionInstalledProfile,binding:ExecutionInstallBinding,
  generation:ExecutionPoolGeneration,node:string,assertOwner:()=>void){
  const raw=new PrivateExecutionJournal<LinuxExecutionPoolPreparationRecord>(directory,'pool-preparation.json',524288).initial
  generation.assertContext(raw,binding)
  const initial=createHash('sha256').update(JSON.stringify(raw)).digest('hex')
  const platform=new ExecutionPlatformRecordFile<ExecutionPoolBootPlatformRecord>(path.join(directory,'pool-boot.json'),1048576,assertOwner,
    value=>copyExecutionPoolBootPlatformRecord(value,initial),unknown,true)
  const stock=platform.confirmDurable();generation.assertRecord(raw,stock)
  const recovery=new ExecutionPlatformBootJournal(path.join(directory,path.basename(executionBootRecoveryFile)),assertOwner)
  const prepared=recovery.read()
  const current=()=>{
    assertOwner();generation.assertContext(raw,binding);generation.assertRecord(raw,stock)
    if(!isDeepStrictEqual(platform.read(),stock)||!isDeepStrictEqual(recovery.read(),prepared))unknown()
    if(stock){
      const actual=prepared?.current,expected=stock.current.context
      if(stock.current.context.binding.boot_id!==binding.boot_id||!actual||actual.phase!=='prepared'
        ||actual.operation_id!==expected.operation_id||actual.source_boot_id!==expected.source_boot_id
        ||!isDeepStrictEqual(actual.binding,expected.binding))unknown()
    }else if(raw.binding.boot_id!==binding.boot_id||prepared)unknown()
  }
  current()
  const journal=new ExecutionSlotPoolPreparationJournal(path.join(directory,'pool-preparation.json'),profile,raw.binding,assertOwner,
    (first,target)=>{
      current()
      if(!isDeepStrictEqual(first,raw)||!isDeepStrictEqual(target,stock?.current.context.binding??binding))unknown()
      return true
    })
  const first=journal.confirmDurable()
  if(!isDeepStrictEqual(first,raw))unknown()
  const helper={parent:{parent:'crabot-execution-helpers.slice',cgroup_path:'/crabot.slice/crabot-execution.slice/crabot-execution-helpers.slice',...profile.helpers},
    budget:profile.helper_budget,slots_max_bytes:profile.slots_max_bytes}
  const boot=stock?{context:stock.current.context,node,helper,assertPrepared:current,
    journal:(slot:LinuxExecutionPlannedPoolSlot)=>new ExecutionPoolBootSlotJournal(path.join(directory,'pool-boot-slots/slot-'+slot.baseline.baseline_id+'.json'),
      slot,stock.current.context,initial,node,helper,assertOwner,undefined,source=>generation.historicalNode(node,source))}:undefined
  const inventory=(store:ExecutionPlatformState)=>{
    current()
    return boot?first!.slots.map(row=>readExecutionPoolBootInventory(journal,store,boot.context,boot.journal(row.slot),node,helper,current).slot)
      :readPreparedExecutionSlotPools(journal,store)
  }
  return {journal,first:first!,stock,boot,assertCurrent:current,inventory}
}
