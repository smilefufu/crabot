import { isDeepStrictEqual } from 'node:util'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { installedExecutionPoolAccountPlan, isOriginalExecutionPoolAccount } from './execution-installed-pool-accounts.js'
import { copyLinuxExecutionPoolSlot } from './execution-resource-pool-slot.js'
import type { LinuxExecutionPoolAccountPlan } from './execution-pool-account-types.js'
import type { LinuxExecutionResourcePoolSlot } from './execution-control-pool-types.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'

function invalid():never {throw new ExecutionControlError('OUTCOME_UNKNOWN')}
type Account=LinuxExecutionPoolAccountPlan['account']

/** SQL provenance only. The upgrade owner separately proves this original stock and its actual Native retirement. */
export function readExecutionPoolUpgradeLedger(store:ExecutionPlatformState,accounts:ReadonlyArray<Account>,profile:LinuxExecutionInstalledProfile,
  boot:string,inventory:ReadonlyArray<LinuxExecutionResourcePoolSlot>,target?:LinuxExecutionInstalledProfile){
  store.assertAvailable()
  if(!controlUuid(boot)||accounts.length>200||new Set(accounts.map(a=>a.uid)).size!==accounts.length
    ||store.list('baseline').length||store.list('control_slot').length||store.list('control_dispatch').length
    ||store.list('commitment').length||store.list('pool_lease').length||store.list('domain').length
    ||store.list('core').some(row=>row.phase!=='idle'||row.birth!==null||row.launch!==null)
    ||store.list('work_slot').some(row=>row.lease!==null)
    ||store.list('pool_control_dispatch').some(row=>row.phase!=='retired')||store.list('work_dispatch').some(row=>row.phase!=='retired'))invalid()
  const slots=inventory.map(copyLinuxExecutionPoolSlot),ids=new Set(slots.map(slot=>slot.baseline.baseline_id))
  const controls=slots.filter(slot=>slot.baseline.kind==='control').length
  if(!controls||controls>200||slots.length!==2*controls+1||ids.size!==slots.length
    ||store.list('pool_slot').length!==slots.length||store.list('pool_baseline').length!==slots.length
    ||slots.some(slot=>slot.identity.boot_id!==boot||!isDeepStrictEqual(store.read('pool_slot',slot.baseline.baseline_id),slot)
      ||!isDeepStrictEqual(store.read('pool_baseline',slot.baseline.baseline_id),slot.baseline)))invalid()
  if(store.list('core').some(row=>!slots.some(slot=>slot.baseline.kind==='control'&&slot.baseline.baseline_id===row.baseline_id))
    ||store.list('work_slot').some(row=>!slots.some(slot=>slot.baseline.kind==='work'&&slot.baseline.baseline_id===row.baseline_id)))invalid()
  const provisions=new Map(store.list('provision').map(row=>[row.instance_id,row])),instances=new Map(store.list('instance').map(row=>[row.instance_id,row]))
  const rows=[]
  for(const account of accounts){
    const source=installedExecutionPoolAccountPlan(account,profile),next=target?installedExecutionPoolAccountPlan(account,target):source
    if(!isDeepStrictEqual(next,{...source,profile_sha256:next.profile_sha256}))invalid()
    const provision=provisions.get(source.instance_id),instance=instances.get(source.instance_id)
    if(!provision&&!instance&&!account.enabled)continue
    if(!instance||!isDeepStrictEqual(instance.limit,source.limit)||!provision||provision.phase!=='prepared')invalid()
    const plan=[source,next].find(candidate=>isOriginalExecutionPoolAccount(candidate,provision)
      &&(candidate.profile_sha256===source.profile_sha256||provision.prepared_profile_sha256!==undefined))
    if(!plan)invalid()
    provisions.delete(source.instance_id);instances.delete(source.instance_id);rows.push({plan,provision})
  }
  if(provisions.size||instances.size)invalid()
  store.assertAvailable();return rows
}

/** Same durable administrator handoff only. Each original account row atomically retains its first receipt reference. */
export function rebindExecutionPoolUpgradeLedger(store:ExecutionPlatformState,original:ReturnType<typeof readExecutionPoolUpgradeLedger>,
  target:LinuxExecutionInstalledProfile):void {
  for(const {plan,provision} of original){
    store.assertAvailable()
    const next=installedExecutionPoolAccountPlan(plan.account,target)
    if(!isDeepStrictEqual(next,{...plan,profile_sha256:next.profile_sha256})||!isDeepStrictEqual(store.read('provision',plan.instance_id),provision))invalid()
    if(next.profile_sha256===provision.profile_sha256)continue
    store.commit([{kind:'provision',key:plan.instance_id,before:provision,after:{...provision,profile_sha256:next.profile_sha256,
      prepared_profile_sha256:provision.prepared_profile_sha256??provision.profile_sha256}}])
  }
}
