import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError,controlUuid } from './execution-control-protocol.js'
import { ExecutionPlatformInstallJournal, executionInstallFile, assertExecutionInstallBinding,
  parseExecutionPlatformInstallRecord, type ExecutionInstallBinding, type ExecutionInstallFacts,
  type ExecutionPlatformInstallRecord } from './execution-platform-install.js'
import { activeExecutionPlatformInstall, ExecutionPlatformUpgradeJournal, executionPlatformUpgradeFile } from './execution-platform-upgrade.js'
import type { LinuxExecutionPoolPreparationRecord } from './execution-slot-pool-preparation-types.js'
import type { ExecutionPoolBootPlatformRecord,ExecutionPoolBootSlotSource } from './execution-pool-boot-types.js'

type Reader={read():ExecutionPlatformInstallRecord|null}
export type ExecutionPoolGeneration=ReturnType<typeof executionPoolGeneration>
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const sameRelease=(a:ExecutionInstallBinding,b:ExecutionInstallBinding)=>a.core_id===b.core_id&&a.profile_sha256===b.profile_sha256
function invalid():never {throw new ExecutionControlError('OUTCOME_UNKNOWN')}
const hash=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)

/** The caller already owns the verified initial/effective install readers. Physical provenance never grants old runtime authority. */
export function executionPoolGeneration(initial:Reader,effective:Reader,expected:ExecutionInstallBinding,assertOwner:()=>void){
  assertOwner();assertExecutionInstallBinding(expected)
  const first=initial.read(),active=effective.read()
  if(!first||!active||first.phase!=='prepared'||active.phase!=='prepared')invalid()
  const original=parseExecutionPlatformInstallRecord(first),current=parseExecutionPlatformInstallRecord(active),binding={...expected}
  if(!sameRelease(current.binding,binding))invalid()
  const facts=current.steps.find(row=>row.step==='state')!.facts!
  const changed=!sameRelease(original.binding,current.binding)
  if(changed&&['pool_preparation_sha256','pool_boot_source_record_sha256','pool_boot_source_attempt_sha256'].some(key=>!hash(facts[key])))invalid()
  const own=()=>{
    assertOwner()
    if(!isDeepStrictEqual(initial.read(),original)||!isDeepStrictEqual(effective.read(),current))invalid()
  }
  const assertPreparation=(preparation:LinuxExecutionPoolPreparationRecord):true=>{
    own()
    if(preparation.phase!=='prepared'||!isDeepStrictEqual(preparation.binding,original.binding)
      ||changed&&digest(preparation)!==facts.pool_preparation_sha256)invalid()
    return true
  }
  const assertRecord=(preparation:LinuxExecutionPoolPreparationRecord,record:ExecutionPoolBootPlatformRecord|null):true=>{
    assertPreparation(preparation)
    if(!record) {
      if(changed&&facts.pool_boot_source_record_sha256!==digest(null))invalid()
      return true
    }
    if(record.version!==1||record.initial_preparation_sha256!==digest(preparation))invalid()
    if(!sameRelease(record.current.context.binding,binding)) {
      if(!changed||digest(record)!==facts.pool_boot_source_record_sha256)invalid()
    } else if(record.previous&&!sameRelease(record.previous.context.binding,record.current.context.binding)) {
      if(!changed||digest(record.previous)!==facts.pool_boot_source_attempt_sha256)invalid()
    }
    own();return true
  }
  return {assertPreparation,assertRecord,databaseFacts:(preparation:LinuxExecutionPoolPreparationRecord,record:ExecutionPoolBootPlatformRecord|null):ExecutionInstallFacts=>{
    assertRecord(preparation,record)
    const {pool_preparation_sha256,pool_boot_source_record_sha256,pool_boot_source_attempt_sha256,...database}=facts
    return database
  },historicalNode:(node:string,source:ExecutionPoolBootSlotSource):string=>{
    own()
    const executable=source.core?.birth?.controller?.executable
    if(executable===undefined||executable===node)return node
    // Private old-kernel metadata only. This path is never returned to a launcher or a live SQL Core reader.
    const layout=node.match(/^(\/.+\/releases\/)[a-f0-9]{64}(\/\.product-runtime\/node\/bin\/node)$/)
    if(!layout||path.normalize(node)!==node||/[\0\r\n]/.test(node)
      ||!controlUuid(source.slot?.identity?.boot_id)||source.slot.identity.boot_id===binding.boot_id
      ||typeof executable!=='string'||!executable.startsWith(layout[1])||!executable.endsWith(layout[2]))invalid()
    const release=executable.slice(layout[1].length,-layout[2].length)
    if(!/^[a-f0-9]{64}$/.test(release)||!changed&&release!==current.binding.core_id)invalid()
    return executable
  },assertContext:(preparation:LinuxExecutionPoolPreparationRecord,target:ExecutionInstallBinding):true=>{
    assertPreparation(preparation);assertExecutionInstallBinding(target)
    if(!isDeepStrictEqual(target,binding))invalid()
    return true
  },facts:(preparation:LinuxExecutionPoolPreparationRecord,record:ExecutionPoolBootPlatformRecord|null):ExecutionInstallFacts=>{
    assertRecord(preparation,record)
    return {pool_preparation_sha256:digest(preparation),pool_boot_source_record_sha256:digest(record),
      pool_boot_source_attempt_sha256:digest(record?.current??null)}
  }}
}

/** Fixed Root state only, after its selected release and original OS write lease have been verified. */
export function readInstalledExecutionPoolGeneration(directory:string,binding:ExecutionInstallBinding,assertOwner:()=>void){
  const first=new ExecutionPlatformInstallJournal(path.join(path.dirname(directory),path.basename(executionInstallFile)),assertOwner)
  const upgrade=new ExecutionPlatformUpgradeJournal(path.join(directory,path.basename(executionPlatformUpgradeFile)),assertOwner)
  return executionPoolGeneration(first,activeExecutionPlatformInstall(first,upgrade,binding),binding,assertOwner)
}
