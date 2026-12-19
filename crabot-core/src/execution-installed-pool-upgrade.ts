import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { installedExecutionPoolSlice } from './execution-installed-pool-slice.js'
import { installedExecutionPoolAccountWorkspace } from './execution-installed-pool-account-workspace.js'
import { installedExecutionPoolAccountPlan } from './execution-installed-pool-accounts.js'
import type { InstalledExecutionPoolWorkspaceBootContext } from './execution-installed-pool-workspace-boot.js'
import { readExecutionPoolUpgradeLedger } from './execution-platform-pool-upgrade.js'
import type { readExecutionPoolStock } from './execution-pool-stock.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'

/** Administrator handoff observation only. It never creates a slice, mounts a workspace or returns credit. */
export async function readInstalledExecutionPoolUpgrade(store:ExecutionPlatformState,source:LinuxExecutionInstalledProfile,
  provenance:ReturnType<typeof readExecutionPoolStock>,objects:LinuxExecutionObjectCapacityProfile,
  registry:Parameters<typeof installedExecutionPoolAccountWorkspace>[1],node:string,
  native:InstalledExecutionPoolWorkspaceBootContext['native'],
  assertOwner:()=>void,target?:LinuxExecutionInstalledProfile){
  const current=()=>{assertOwner();store.assertAvailable();provenance.assertCurrent()}
  current()
  const slots=provenance.inventory(store),boot=slots[0]?.identity.boot_id
  if(!boot)throw new ExecutionControlError('OUTCOME_UNKNOWN')
  const rows=readExecutionPoolUpgradeLedger(store,registry.read(),source,boot,slots,target)
  for(const slot of slots){
    const planned=provenance.first.slots.find(row=>row.slot.baseline.baseline_id===slot.baseline.baseline_id)!.slot
    const maximum=slot.baseline.kind==='control'?objects.control_max_descendants:objects.work_max_descendants
    const description=provenance.stock?'Crabot pool boot '+provenance.boot!.journal(planned).confirmDurable()!.current.operation_id+' '+slot.baseline.baseline_id
      :'Crabot pool '+provenance.first.operation_id+' '+slot.baseline.baseline_id
    const identity=await installedExecutionPoolSlice(planned,boot,maximum,description,current).observeParked(slot.identity)
    current();if(!isDeepStrictEqual(identity,slot.identity))throw new ExecutionControlError('OUTCOME_UNKNOWN')
  }
  for(const {plan,provision} of rows){
    if(!plan.account.enabled)continue
    const material=target&&plan.profile_sha256!==installedExecutionPoolAccountPlan(plan.account,source).profile_sha256?target:source
    const workspace=installedExecutionPoolAccountWorkspace(material,registry,current,provenance.boot?{
      context:provenance.boot.context,node,native,timeout_ms:material.helper_budget.timeout_ms}:undefined)
    if(await workspace.observe(plan,provision,current)!==true)throw new ExecutionControlError('OUTCOME_UNKNOWN')
    current()
  }
  return rows
}
