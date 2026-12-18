import { isDeepStrictEqual } from 'node:util'
import type { ExecutionControlContext } from './execution-control-dispatch.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionPlatformState } from './execution-platform-state.js'
import type { ExecutionPlatformRecordMap } from './execution-platform-state-types.js'
import type { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { SqliteExecutionDomainRegistry } from './sqlite-execution-domain-registry.js'
import type { LinuxExecutionSlots } from './execution-linux-slots.js'
import type { ExecutionOpenSandboxBackend } from './execution-opensandbox-backend.js'
import { ExecutionDomainRetirementFiles, type DomainRetirementQualification } from './execution-domain-retirement-files.js'
import { referencesDomainWork } from './execution-domain-registry.js'
import { ExecutionControlError } from './execution-control-protocol.js'

type Configuration = { directory:string;plans:string;per_instance:number;maximum_records:number } &
  ({ personal:true } | { personal?:false;control_slots:number;work_slots:number })
interface Dependencies {
  store:Pick<ExecutionPlatformState,'assertAvailable'|'list'>
  ledger:Pick<ExecutionResourceLedger,'snapshot'|'persistenceBlocked'>
  domains:Pick<SqliteExecutionDomainRegistry,'snapshot'|'consumeStoppedDomain'|'persistenceBlocked'>
  slots:Pick<LinuxExecutionSlots,'snapshot'|'persistenceBlocked'>
  backend:Pick<ExecutionOpenSandboxBackend,'qualifyRetirement'|'assertRetirementQuiescent'|'forgetRetired'>
  assertOwner():true
  assertQuiescent(original:ExecutionDomainRecord):true
}

/** Root metadata ownership only. Authenticated ACKs and already authorized durable intents are separate entry points. */
export class ExecutionDomainMetadataOwner {
  private readonly files:ExecutionDomainRetirementFiles
  private readonly busy=new Set<string>()
  private readonly startupPending=new Set<string>()

  constructor(private readonly configuration:Configuration,private readonly dependencies:Dependencies) {
    const c=configuration
    const sizes=c.personal?[c.per_instance,c.maximum_records]:[c.per_instance,c.maximum_records,c.control_slots,c.work_slots]
    if(!sizes.every(n=>Number.isSafeInteger(n)&&n>0)
      ||c.per_instance<2||c.per_instance>128||c.per_instance%2||c.maximum_records>65536)throw new ExecutionControlError('NOT_READY')
    const instances=this.inventory()
    this.files=new ExecutionDomainRetirementFiles(c.directory,c.plans,instances,{
      assertCurrent:(record,digest)=>{this.current(record);if(!/^[a-f0-9]{64}$/.test(digest))throw new ExecutionControlError('NOT_READY');return true},
      findDomain:id=>this.lookup(id),
      consumeStoppedDomain:record=>{this.current(record);dependencies.domains.consumeStoppedDomain(record);return true},
    })
    for(const instance of instances) {
      try {if(this.files.pending(instance).length)this.startupPending.add(instance)}
      catch {this.startupPending.add(instance)}
    }
  }

  pending(instance:string):ExecutionDomainRecord[] {this.scope(instance);return this.files.pending(instance)}

  async retire(context:ExecutionControlContext,domain_id:string):Promise<void> {
    this.actor(context);this.scope(context.owner.instance_id)
    const intent=this.files.pending(context.owner.instance_id)[0],record=this.lookup(domain_id)??(intent?.domain_id===domain_id?intent:undefined)
    if(!record||!isDeepStrictEqual(record.owner,context.owner))throw new ExecutionControlError('UNAUTHORIZED')
    if(record.state!=='stopped'||intent&&intent.domain_id!==domain_id)throw new ExecutionControlError('NOT_READY')
    await this.exclusive(record.owner.instance_id,async()=>{
      let stage='verify_original'
      try {
        this.actor(context);this.current(record);stage='qualify_backend'
        const qualification=intent?undefined:await this.dependencies.backend.qualifyRetirement(record)
        this.actor(context);this.current(record);stage='consume_metadata'
        this.consume(record,qualification);this.report(record,'core_ack','complete')
      }catch(error){this.report(record,'core_ack',stage,error);throw error}
    })
  }

  /** A persisted intent already records the original consumed-stop authority; never creates new business permission. */
  async resume(instance:string):Promise<void> {
    this.scope(instance)
    await this.exclusive(instance,async()=>{
      const record=this.files.pending(instance)[0]
      if(record){this.current(record);this.consume(record)}
      this.startupPending.delete(instance)
    })
  }

  async beforeCreate(instance:string):Promise<void> {
    this.scope(instance)
    if(this.startupPending.has(instance))await this.resume(instance)
  }

  /** Caller must independently prove original Core/producer exit, not infer it from an idle record. */
  async afterCoreExit(instance:string,verifyExit:()=>true):Promise<void> {
    this.scope(instance)
    const current=()=>{this.owner();if(verifyExit()!==true)throw new ExecutionControlError('NOT_READY')}
    current();await this.resume(instance);current()
    for(const record of this.dependencies.domains.snapshot().domains.filter(row=>row.owner.instance_id===instance)) {
      if(record.state!=='stopped')throw new ExecutionControlError('NOT_READY')
      await this.exclusive(instance,async()=>{
        let stage='verify_original'
        try {
          current();this.current(record);stage='qualify_backend'
          const qualification=await this.dependencies.backend.qualifyRetirement(record)
          current();this.current(record);stage='consume_metadata'
          this.consume(record,qualification);this.report(record,'core_exit','complete')
        }catch(error){this.report(record,'core_exit',stage,error);throw error}
      })
    }
  }

  private consume(record:ExecutionDomainRecord,qualification?:DomainRetirementQualification):void {
    this.files.run(record,qualification)
    this.dependencies.backend.forgetRetired(record)
    this.startupPending.delete(record.owner.instance_id)
  }
  private lookup(id:string):ExecutionDomainRecord|null {return this.dependencies.domains.snapshot().domains.find(row=>row.domain_id===id)??null}
  private report(record:ExecutionDomainRecord,source:string,stage:string,error?:unknown):void {
    const code=error instanceof ExecutionControlError?error.code:error?'SERVICE_UNAVAILABLE':'none'
    try{console.info('[crabot-execution] 内部记录整理：instance='+record.owner.instance_id+' runtime='+record.owner.runtime_id
      +' domain='+record.domain_id+' source='+source+' stage='+stage+' code='+code
      +(error?'。原业务停止结果保持；请核对 crabot-execution.service 日志，设施恢复后重试原实例的正常停止，不要手删状态或放宽限额。':''))}catch{}
  }
  private owner():void {if(this.dependencies.assertOwner()!==true)throw new ExecutionControlError('NOT_READY')}
  private actor(context:ExecutionControlContext):void {
    this.owner()
    if(context.isCurrent()!==true)throw new ExecutionControlError('STALE_INSTANCE')
  }
  private current(record:ExecutionDomainRecord):void {
    const d=this.dependencies
    this.owner();d.store.assertAvailable()
    if(record.state!=='stopped'||d.ledger.persistenceBlocked||d.domains.persistenceBlocked||d.slots.persistenceBlocked)throw new ExecutionControlError('NOT_READY')
    if(d.assertQuiescent(record)!==true)throw new ExecutionControlError('NOT_READY')
    d.backend.assertRetirementQuiescent(record)
    const memory=d.ledger.snapshot()
    if(memory.commitments.some(row=>referencesDomainWork(record,row))||memory.leases.some(row=>row.kind==='work'&&referencesDomainWork(record,row))
      ||d.store.list('commitment').some(row=>referencesDomainWork(record,row))
      ||d.store.list('pool_lease').some(row=>row.kind==='work'&&referencesDomainWork(record,row))
      ||d.store.list('work_slot').some(row=>row.lease!==null&&referencesDomainWork(record,row.lease))
      ||d.slots.snapshot().slots.some(row=>row.lease!==null&&referencesDomainWork(record,row.lease)))throw new ExecutionControlError('NOT_READY')
  }
  private scope(instance:string):void {
    const instances=this.inventory()
    if(!instances.has(instance))throw new ExecutionControlError('UNAUTHORIZED')
    this.files.includeInstance(instance)
  }
  private inventory():Set<string> {
    const d=this.dependencies,c=this.configuration
    this.owner();d.store.assertAvailable()
    const instances=new Set(d.store.list('instance').map(row=>row.instance_id)),n=instances.size
    if(n>200||[...instances].some(id=>!/^[a-f0-9]{64}$/.test(id)))throw new ExecutionControlError('NOT_READY')
    const controls=c.personal?n:c.control_slots,work=c.personal?n*c.per_instance/2:c.work_slots
    const pooled=c.personal?0:controls+work,fixed=c.personal?controls:0
    const maxima:Record<keyof ExecutionPlatformRecordMap,number>={instance:n,provision:n,core:Math.max(n,controls),domain:n*c.per_instance,
      baseline:c.personal?controls+work:0,control_slot:fixed,control_dispatch:fixed,
      pool_baseline:pooled,pool_slot:pooled,pool_lease:pooled,pool_control_dispatch:c.personal?0:controls,
      work_slot:work,work_dispatch:work,commitment:work}
    if(Object.values(maxima).reduce((sum,value)=>sum+value,0)>c.maximum_records)throw new ExecutionControlError('NOT_READY')
    return instances
  }
  private async exclusive(instance:string,run:()=>Promise<void>):Promise<void> {
    if(this.busy.has(instance))throw new ExecutionControlError('NOT_READY')
    this.busy.add(instance)
    try {await run()}finally{this.busy.delete(instance)}
  }
}
