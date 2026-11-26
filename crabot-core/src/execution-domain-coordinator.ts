import type { ExecutionControlContext, ExecutionControlOperations } from './execution-control-dispatch.js'
import type { ExecutionControlCreateRequest, ExecutionControlOutput, ExecutionControlRequest, ExecutionControlStatus } from './execution-control-types.js'
import type { ExecutionDomainEvidence, ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionResourceCommitment, ExecutionResourceVector } from './execution-resource-types.js'
import { DurableExecutionResourceLedger } from './durable-execution-resource-ledger.js'
import { DurableExecutionDomainRegistry } from './durable-execution-domain-registry.js'
import { ExecutionResourceAdmission } from './execution-resource-admission.js'
import { ExecutionControlError } from './execution-control-protocol.js'

/** Private factory plan, built from verified root policy. Never supplied by the IPC caller. */
export interface PreparedExecutionDomain {
  resources: ExecutionResourceVector
  create(record: ExecutionDomainRecord, remember: (sandbox_id:string)=>ExecutionDomainRecord, begin:()=>void): Promise<string>
  releasePreparation(): void
}
export interface ExecutionDomainBackend {
  prepare(context: ExecutionControlContext, request: ExecutionControlCreateRequest): Promise<PreparedExecutionDomain>
  observe(record: ExecutionDomainRecord): Promise<ExecutionDomainEvidence>
  stop(record: ExecutionDomainRecord): Promise<ExecutionDomainEvidence>
  prepareResourceReturn(record: ExecutionDomainRecord): Promise<ExecutionDomainEvidence>
  write(context: ExecutionControlContext, record: ExecutionDomainRecord, data: Buffer): Promise<void>
  read(context: ExecutionControlContext, record: ExecutionDomainRecord, offset: number, max_bytes: number): Promise<ExecutionControlOutput>
  retire(record: ExecutionDomainRecord): Promise<void>
}
interface Creation {
  abort: AbortController
  record?: ExecutionDomainRecord
  dispatched: boolean
  settled: Promise<void>
  finish(): void
}
const key=(instance:string,runtime:string,execution:string)=>JSON.stringify([instance,runtime,execution])

/** The unique service owns ordering, durable commitments and exact-domain cleanup. */
export class ExecutionDomainCoordinator implements ExecutionControlOperations {
  private readonly creating=new Map<string,Creation>()
  private readonly createdRequests=new WeakMap<ExecutionControlCreateRequest,ExecutionDomainRecord>()
  private readonly stopping=new Map<string,Promise<ExecutionDomainRecord>>()
  private readonly retirementFailed=new Map<string,string>()

  constructor(private readonly ledger: DurableExecutionResourceLedger, private readonly domains: DurableExecutionDomainRegistry,
    private readonly admission: ExecutionResourceAdmission, private readonly backend: ExecutionDomainBackend,
    private readonly checkPolicy:(context:ExecutionControlContext)=>Promise<Omit<ExecutionControlStatus,'owner'>>, private readonly waitMs:number) {
    if(!Number.isSafeInteger(waitMs)||waitMs<1||waitMs>2147483647)throw new Error('Finite domain admission wait required')
  }

  async status(context:ExecutionControlContext):Promise<Omit<ExecutionControlStatus,'owner'>> {
    this.current(context)
    if(this.ledger.persistenceBlocked||this.domains.persistenceBlocked)return {state:'not_ready',reason_codes:['STORAGE_UNAVAILABLE']}
    if([...this.retirementFailed.values()].includes(context.owner.instance_id))return {state:'not_ready',reason_codes:['RESOURCE_UNVERIFIED']}
    const status=await this.checkPolicy(context);this.current(context)
    return status
  }

  async assertWorkAllowed(context:ExecutionControlContext):Promise<void> {
    if((await this.status(context)).state!=='ready')throw new ExecutionControlError('NOT_READY')
  }

  async create(context:ExecutionControlContext,request:ExecutionControlCreateRequest):Promise<ExecutionDomainRecord> {
    this.current(context)
    const identity=key(context.owner.instance_id,context.owner.runtime_id,request.execution_id)
    if(this.creating.has(identity)||await this.findExecution(context,request.execution_id))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    // Recheck after the Promise turn: another connection may have claimed this execution.
    if(this.creating.has(identity))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    let finish!:()=>void
    const creation:Creation={abort:new AbortController(),dispatched:false,settled:new Promise(resolve=>{finish=resolve}),finish:()=>finish()}
    this.creating.set(identity,creation)
    let commitment:ExecutionResourceCommitment|undefined,registerAttempted=false,plan:PreparedExecutionDomain|undefined
    try {
      await this.assertWorkAllowed(context)
      plan=await this.backend.prepare(context,request);this.current(context)
      if(![plan.resources.memory_bytes,plan.resources.pids].every(value=>Number.isSafeInteger(value)&&value>0))throw new ExecutionControlError('NOT_READY')
      try {commitment=await this.admission.acquire(context.owner,request.execution_id,plan.resources,this.waitMs,creation.abort.signal)}
      catch {
        this.current(context)
        if(this.ledger.persistenceBlocked||this.domains.persistenceBlocked)throw new ExecutionControlError('SERVICE_UNAVAILABLE')
        throw new ExecutionControlError('CAPACITY_WAIT')
      }
      this.current(context)
      registerAttempted=true
      creation.record=this.domains.register(commitment)
      this.createdRequests.set(request,creation.record)
      this.ledger.commit(commitment)
      await this.assertWorkAllowed(context);this.current(context)
      const sandbox=await plan.create(creation.record,id=>{
        creation.dispatched=true
        creation.record=this.domains.attachSandbox(creation.record!,id)
        return creation.record
      },()=>{
        this.current(context)
        const actual=this.lookup(creation.record!.domain_id)
        if(!actual||actual.state!=='preparing'||actual.stop_requested)throw new ExecutionControlError('NOT_READY')
        creation.dispatched=true
      })
      creation.dispatched=true
      // A late response still belongs to its original durable domain. Never lose its ID.
      if(creation.record.sandbox_id!==sandbox)creation.record=this.domains.attachSandbox(creation.record,sandbox)
      const current=this.lookup(creation.record.domain_id)!
      if(!context.isCurrent()||current.state!=='preparing'||current.stop_requested) {
        this.uncertain(current);return this.lookup(current.domain_id)!
      }
      const evidence=await this.backend.observe(current)
      if(!context.isCurrent()){this.uncertain(current);return this.lookup(current.domain_id)!}
      return this.domains.acceptReady(evidence)
    }catch(error){
      if(creation.record) {
        if(!creation.dispatched && !this.domains.persistenceBlocked) {
          // This owner knows no backend operation was attempted; a null domain has no payload.
          this.domains.confirmStopped({...creation.record,state:'stopped',creation_settled:true,ownership_verified:true,isolation_verified:false,resource_limits_verified:false,resources_reclaimed:true,resource_floor:null})
          this.admission.notifyCapacityChanged()
        }else this.uncertain(creation.record)
      }else if(commitment&&!registerAttempted) {
        this.ledger.release(commitment,'not_dispatched');this.admission.notifyCapacityChanged()
      }
      if(error instanceof ExecutionControlError)throw error
      throw new ExecutionControlError(creation.dispatched?'OUTCOME_UNKNOWN':'SERVICE_UNAVAILABLE')
    }finally{
      try{plan?.releasePreparation()}
      finally{creation.finish();this.creating.delete(identity)}
    }
  }

  async findDomain(domain_id:string):Promise<ExecutionDomainRecord|null> {return this.lookup(domain_id)}
  async findExecution(context:ExecutionControlContext,execution_id:string):Promise<ExecutionDomainRecord|null> {
    return this.domains.snapshot().domains.find(record=>record.owner.instance_id===context.owner.instance_id
      &&record.owner.runtime_id===context.owner.runtime_id&&record.execution_id===execution_id)??null
  }

  async stop(context:ExecutionControlContext,record:ExecutionDomainRecord):Promise<ExecutionDomainRecord> {
    this.current(context);this.owned(context,record)
    const running=this.stopping.get(record.domain_id)
    if(running)return running
    const intent=this.domains.requestStop(record)
    const operation=(intent.state==='stopped'?this.retireStopped(intent):this.stopOriginal(intent)).finally(()=>this.stopping.delete(record.domain_id))
    this.stopping.set(record.domain_id,operation)
    return operation
  }

  async write(context:ExecutionControlContext,record:ExecutionDomainRecord,data:Buffer):Promise<void> {
    this.owned(context,record)
    await this.assertWorkAllowed(context)
    const actual=this.lookup(record.domain_id)!
    if(actual.owner.runtime_id!==context.owner.runtime_id||actual.state!=='ready'||actual.stop_requested)throw new ExecutionControlError('NOT_READY')
    const evidence=await this.backend.observe(actual);this.current(context)
    if(evidence.domain_id!==actual.domain_id||evidence.owner.instance_id!==actual.owner.instance_id||evidence.owner.runtime_id!==actual.owner.runtime_id
      ||evidence.execution_id!==actual.execution_id||evidence.commitment_id!==actual.commitment_id||evidence.sandbox_id!==actual.sandbox_id
      ||evidence.state!=='running'||!evidence.creation_settled||!evidence.ownership_verified||!evidence.isolation_verified||!evidence.resource_limits_verified) {
      this.uncertain(actual);throw new ExecutionControlError('NOT_READY')
    }
    const latest=this.lookup(record.domain_id)!
    if(latest.state!=='ready'||latest.stop_requested)throw new ExecutionControlError('NOT_READY')
    await this.backend.write(context,latest,data)
  }

  async read(context:ExecutionControlContext,record:ExecutionDomainRecord,offset:number,max_bytes:number):Promise<ExecutionControlOutput> {
    this.current(context);this.owned(context,record)
    return this.backend.read(context,this.lookup(record.domain_id)!,offset,max_bytes)
  }

  unknown(context:ExecutionControlContext,request:ExecutionControlRequest):void {
    if(request.method==='create_domain') {
      const creation=this.creating.get(key(context.owner.instance_id,context.owner.runtime_id,request.execution_id))
      creation?.abort.abort()
      const record=creation?.record??this.createdRequests.get(request)
      if(record)this.uncertain(record)
      return
    }
    if(request.method==='stop_domain'||request.method==='write_input') {
      const record=this.lookup(request.domain_id)
      if(record?.owner.instance_id===context.owner.instance_id)this.uncertain(record)
    }
  }

  disconnected(context:ExecutionControlContext,domain_ids:ReadonlyArray<string>):void {
    for(const id of domain_ids) {
      const record=this.lookup(id)
      if(record?.owner.instance_id===context.owner.instance_id&&record.owner.runtime_id===context.owner.runtime_id)this.uncertain(record)
    }
  }

  private async stopOriginal(record:ExecutionDomainRecord):Promise<ExecutionDomainRecord> {
    const pending=this.creating.get(key(record.owner.instance_id,record.owner.runtime_id,record.execution_id))
    if(pending)await pending.settled
    const actual=this.lookup(record.domain_id)!
    if(actual.state==='stopped')return this.retireStopped(actual)
    try {
      const evidence=await this.backend.stop(actual)
      const result=this.domains.confirmStopped(evidence)
      return await this.retireStopped(result)
    }catch{this.uncertain(actual);throw new ExecutionControlError('OUTCOME_UNKNOWN')}
  }

  private async retireStopped(record:ExecutionDomainRecord):Promise<ExecutionDomainRecord> {
    try {
      const held=this.ledger.snapshot().commitments.some(value=>value.commitment_id===record.commitment_id)
      const released=held?this.domains.confirmStopped(await this.backend.prepareResourceReturn(record)):record
      this.admission.notifyCapacityChanged()
      await this.backend.retire(released)
      this.retirementFailed.delete(record.domain_id)
      return released
    }catch{this.retirementFailed.set(record.domain_id,record.owner.instance_id);throw new ExecutionControlError('OUTCOME_UNKNOWN')}
  }

  private lookup(id:string):ExecutionDomainRecord|null {return this.domains.snapshot().domains.find(record=>record.domain_id===id)??null}
  private owned(context:ExecutionControlContext,record:ExecutionDomainRecord):void {
    const actual=this.lookup(record.domain_id)
    if(!actual||actual.owner.instance_id!==context.owner.instance_id||actual.owner.runtime_id!==record.owner.runtime_id
      ||actual.execution_id!==record.execution_id||actual.commitment_id!==record.commitment_id)throw new ExecutionControlError('UNAUTHORIZED')
  }
  private current(context:ExecutionControlContext):void {if(!context.isCurrent())throw new ExecutionControlError('STALE_INSTANCE')}
  private uncertain(record:ExecutionDomainRecord):void {
    const actual=this.lookup(record.domain_id)
    if(!actual||actual.state==='stopped')return
    try{this.domains.markUnknown(actual)}finally{
      const held=this.ledger.snapshot().commitments.find(item=>item.commitment_id===actual.commitment_id)
      if(held&&held.state!=='reserved')this.ledger.markUnknown(actual)
    }
  }
}
