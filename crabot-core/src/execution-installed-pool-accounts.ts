import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { executionAccountBinding } from './execution-account-binding.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import type { LinuxExecutionPoolAccountPlan } from './execution-pool-account-types.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionInstanceProvision } from './execution-platform-state-types.js'
import { hasExecutionInstanceProvisionShape } from './execution-platform-state-types.js'
import type { LinuxExecutionWorkspaceAccount } from './execution-linux-resources.js'

type Account=LinuxExecutionPoolAccountPlan['account']
const hash=(v:string)=>createHash('sha256').update(v).digest('hex')
const instance=(a:Account)=>hash(a.uid+'\0'+a.data_dir)
const invalid=():never=>{throw new ExecutionControlError('NOT_READY')}

/** Account-only material. Does not call the permanent-instance planner or create a placeholder parent. */
export function installedExecutionPoolAccountPlan(account:Account,profile:LinuxExecutionInstalledProfile):LinuxExecutionPoolAccountPlan {
  const id=instance(account),workspaceRoot='/run/crabot-execution-workspaces'
  return {account:structuredClone(account),instance_id:id,profile_sha256:hash(JSON.stringify(profile)),
    limit:{memory_bytes:profile.work_parent.memory_bytes+profile.core_budget.memory_bytes,pids:profile.work_parent.pids+profile.core_budget.pids},
    resources:{uid:account.uid,gid:account.gid,workspaces:new Map([['default',{path:path.join(workspaceRoot,id),volume:workspaceRoot}]]),
      taskWorkspacesRoot:path.join(account.data_dir,'workspaces'),workerRuntimeRoot:path.join(account.data_dir,'agent','worker-runtime')}}
}

export function isOriginalExecutionPoolAccount(plan:LinuxExecutionPoolAccountPlan,original:ExecutionInstanceProvision|null):original is ExecutionInstanceProvision {
  return !!original&&hasExecutionInstanceProvisionShape(original)&&!original.prior_boot_settlement
    &&original.version===1&&controlUuid(original.operation_id)&&original.uid===plan.account.uid&&original.instance_id===plan.instance_id
    &&original.binding_sha256===executionAccountBinding(plan.account)&&original.profile_sha256===plan.profile_sha256
    &&['reserved','preparing','prepared','unknown'].includes(original.phase)
}

/** SQL provenance only. Native workspace/mount and current platform protection are qualified separately. */
export function recoverInstalledExecutionPoolAccounts(store:ExecutionPlatformState,accounts:ReadonlyArray<Account>,profile:LinuxExecutionInstalledProfile,
  withheld:ReadonlySet<string>=new Set()):{instance_limits:Map<string,LinuxExecutionPoolAccountPlan['limit']>;resources:Map<string,LinuxExecutionWorkspaceAccount>}{
  store.assertAvailable()
  const instances=store.list('instance')
  if(instances.length>200||accounts.length>200||new Set(accounts.map(a=>a.uid)).size!==accounts.length
    ||new Set(accounts.map(instance)).size!==accounts.length||!store.list('pool_baseline').length||store.list('baseline').length||store.list('control_slot').length)invalid()
  const provisions=store.list('provision'),instance_limits=new Map(instances.map(row=>[row.instance_id,row.limit])),resources=new Map<string,LinuxExecutionWorkspaceAccount>()
  for(const a of accounts){
    if(a.registration_binding!==undefined)continue
    const plan=installedExecutionPoolAccountPlan(a,profile),original=provisions.find(row=>row.instance_id===plan.instance_id)??null
    if(withheld.has(plan.instance_id)||provisions.some(row=>row.uid===a.uid&&row.instance_id!==plan.instance_id)
      ||!isOriginalExecutionPoolAccount(plan,original)||original.phase!=='prepared'
      ||!isDeepStrictEqual(instance_limits.get(plan.instance_id),plan.limit))continue
    resources.set(plan.instance_id,plan.resources)
  }
  store.assertAvailable();return {instance_limits,resources}
}
