import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { executionAccountBinding } from './execution-account-binding.js'
import { isOriginalExecutionPoolAccount } from './execution-installed-pool-accounts.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionInstanceProvision } from './execution-platform-state-types.js'
import type { SqliteExecutionResourceLedger } from './sqlite-execution-resource-ledger.js'
import type { LinuxExecutionPoolAccountPlan } from './execution-pool-account-types.js'
import type { ExecutionInstancePrepared } from './execution-startup-types.js'

interface Dependencies {
  assertOwner():void
  resolve(uid:number):LinuxExecutionPoolAccountPlan
  qualify():Promise<boolean>
  prepare(plan:LinuxExecutionPoolAccountPlan,original:ExecutionInstanceProvision,current:()=>void):Promise<void>
  /** Only original completed OS receipt plus fresh anchor. No absence-based redispatch. */
  observe(plan:LinuxExecutionPoolAccountPlan,original:ExecutionInstanceProvision,current:()=>void):Promise<boolean>
  /** Explicit administrator preparation only; never from ordinary start/observe or as C settlement. */
  repairWorkspace?(plan:LinuxExecutionPoolAccountPlan,original:ExecutionInstanceProvision,current:()=>void):Promise<void>
  stage(plan:LinuxExecutionPoolAccountPlan):()=>void
}
const fail=(code:'NOT_READY'|'OUTCOME_UNKNOWN'|'STALE_INSTANCE'|'CAPACITY_WAIT'):never=>{throw new ExecutionControlError(code)}

/** Account preparation only. The shared ledger still owns every actual control/work lease and C. */
export class ExecutionPoolAccountProvisioner {
  private readonly busy=new Set<number>()
  constructor(private readonly store:ExecutionPlatformState,private readonly ledger:SqliteExecutionResourceLedger,private readonly dependencies:Dependencies){}

  async prepare(uid:number,assertCurrent:()=>void):Promise<ExecutionInstancePrepared>{
    if(this.busy.has(uid))return fail('OUTCOME_UNKNOWN')
    this.busy.add(uid);let original:ExecutionInstanceProvision|null=null,verifiedOriginal=false
    try{
      const plan=this.plan(uid),current=()=>{
        this.dependencies.assertOwner();this.store.assertAvailable();assertCurrent()
        if(!isDeepStrictEqual(this.plan(uid),plan))fail('STALE_INSTANCE')
        if(verifiedOriginal)this.original(plan,original!)
      }
      current();if(await this.dependencies.qualify()!==true)return fail('NOT_READY');current()
      const rows=this.store.list('provision')
      if(rows.some(row=>row.uid===uid&&row.instance_id!==plan.instance_id))return fail('STALE_INSTANCE')
      original=this.store.read('provision',plan.instance_id)
      const instance=this.store.read('instance',plan.instance_id)
      if(!original){
        if(instance)return fail('OUTCOME_UNKNOWN')
        if(this.store.list('instance').length>=200)return fail('CAPACITY_WAIT')
        original={version:1,operation_id:randomUUID(),uid,instance_id:plan.instance_id,binding_sha256:executionAccountBinding(plan.account),
          profile_sha256:plan.profile_sha256,phase:'reserved'}
        if(this.ledger.registerProvision({instance_id:plan.instance_id,limit:plan.limit},[],original).status!=='registered')return fail('CAPACITY_WAIT')
      }else if(!instance)return fail('OUTCOME_UNKNOWN')
      this.original(plan,original);verifiedOriginal=true;current()
      if(original.phase==='reserved'){
        const next={...original,phase:'preparing' as const}
        this.store.commit([{kind:'provision',key:plan.instance_id,before:original,after:next}]);original=next
        current();await this.dependencies.prepare(structuredClone(plan),structuredClone(original),current);current()
      }
      if(original.phase==='prepared'&&this.dependencies.repairWorkspace){
        await this.dependencies.repairWorkspace(structuredClone(plan),structuredClone(original),current);current()
      }
      if(await this.dependencies.observe(structuredClone(plan),structuredClone(original),current)!==true)return fail('OUTCOME_UNKNOWN')
      current();const publish=this.dependencies.stage(structuredClone(plan));current()
      if(original.phase!=='prepared'){
        const next={...original,phase:'prepared' as const}
        this.store.commit([{kind:'provision',key:plan.instance_id,before:original,after:next}]);original=next
      }
      current();publish();return {uid,instance_id:plan.instance_id,prepared:true}
    }catch(error){
      if(original&&verifiedOriginal)try{
        this.dependencies.assertOwner()
        const actual=this.store.read('provision',original.instance_id)
        if(actual?.phase==='preparing'&&isDeepStrictEqual({...actual,phase:original.phase},original))this.store.commit([
          {kind:'provision',key:actual.instance_id,before:actual,after:{...actual,phase:'unknown'}},
        ])
      }catch{/* Preserve original intent/SQL uncertainty. Never roll back OS effects or release a lease. */}
      if(error instanceof ExecutionControlError)throw error
      return fail(original?'OUTCOME_UNKNOWN':'NOT_READY')
    }finally{this.busy.delete(uid)}
  }

  private plan(uid:number):LinuxExecutionPoolAccountPlan {
    this.dependencies.assertOwner();this.store.assertAvailable()
    if(this.ledger.persistenceBlocked||!this.ledger.snapshot().pool_baselines.length||this.store.list('baseline').length||this.store.list('control_slot').length)fail('NOT_READY')
    const plan=structuredClone(this.dependencies.resolve(uid)),a=plan.account,r=plan.resources
    if(!Number.isSafeInteger(uid)||uid<1||uid>0xfffffffe||a?.uid!==uid||a.registration_binding!==undefined||a.enabled!==true
      ||plan.instance_id!==createHash('sha256').update(uid+'\0'+a.data_dir).digest('hex')||!/^[a-f0-9]{64}$/.test(plan.profile_sha256)
      ||!plan.limit||Object.keys(plan.limit).sort().join(',')!=='memory_bytes,pids'||!Object.values(plan.limit).every(n=>Number.isSafeInteger(n)&&n>0)
      ||!r||r.uid!==uid||r.gid!==a.gid||!(r.workspaces instanceof Map)||'parent' in r)fail('NOT_READY')
    return plan
  }
  private original(plan:LinuxExecutionPoolAccountPlan,original:ExecutionInstanceProvision):void {
    if(!isOriginalExecutionPoolAccount(plan,original)||!isDeepStrictEqual(this.store.read('provision',plan.instance_id),original)
      ||!isDeepStrictEqual(this.store.read('instance',plan.instance_id),{instance_id:plan.instance_id,limit:plan.limit}))fail('NOT_READY')
  }
}
