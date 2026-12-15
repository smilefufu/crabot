import type { ExecutionControlContext, ExecutionControlOperations } from './execution-control-dispatch.js'
import type { ExecutionControlCreateRequest, ExecutionControlOutput, ExecutionControlRequest, ExecutionControlStatus } from './execution-control-types.js'
import type { ExecutionDomainEvidence, ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionResourceCommitment, ExecutionResourceVector } from './execution-resource-types.js'
import type { ExecutionResourceLedger } from './execution-resource-ledger.js'
import type { ExecutionDomainRegistry } from './execution-domain-registry.js'
import { ExecutionResourceAdmission } from './execution-resource-admission.js'
import type { ExecutionResourceAllocator } from './execution-resource-admission.js'
import { managedCodexWorkerPrefix } from 'crabot-shared/dist/agent-managed-codex-session.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { isDeepStrictEqual } from 'node:util'

/** Private factory plan, built from verified root policy. Never supplied by the IPC caller. */
export interface PreparedExecutionDomain {
  resources: ExecutionResourceVector
  allocator?: ExecutionResourceAllocator
  create(record: ExecutionDomainRecord, remember: (sandbox_id:string)=>ExecutionDomainRecord, begin:()=>void): Promise<string>
  releasePreparation(): void
}
export interface ExecutionDomainBackend {
  prepare(context: ExecutionControlContext, request: ExecutionControlCreateRequest): Promise<PreparedExecutionDomain>
  observe(record: ExecutionDomainRecord): Promise<ExecutionDomainEvidence>
  stop(record: ExecutionDomainRecord, remember: (sandbox_id: string) => ExecutionDomainRecord): Promise<ExecutionDomainEvidence>
  prepareResourceReturn(record: ExecutionDomainRecord): Promise<ExecutionDomainEvidence>
  write(context: ExecutionControlContext, record: ExecutionDomainRecord, data: Buffer): Promise<void>
  read(context: ExecutionControlContext, record: ExecutionDomainRecord, offset: number, max_bytes: number): Promise<ExecutionControlOutput>
  retire(record: ExecutionDomainRecord): Promise<void>
}
/** Trusted metadata inventory only. Pending entries are original durable GC intents. */
export interface ExecutionDomainRecordCapacity {
  per_instance: number
  personal?: boolean
  pending(instance_id: string): ReadonlyArray<Pick<ExecutionDomainRecord,'domain_id'|'owner'>>
}
/** Trusted metadata lifecycle; never a business stop or a capacity-return proof. */
interface Metadata {
  pending(instance:string):ExecutionDomainRecord[]
  retire(context:ExecutionControlContext,domain_id:string):Promise<void>
  beforeCreate(instance:string):Promise<void>
  resume(instance:string):Promise<void>
}
interface Creation {
  instance_id: string
  codex_worker?: string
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
  private readonly instanceStops=new Map<string,Promise<void>>()
  private admissionSuspended=false
  private readonly recordCapacity?:ExecutionDomainRecordCapacity
  private readonly reportedFull = new Set<string>()

  constructor(private readonly ledger: ExecutionResourceLedger & { readonly persistenceBlocked: boolean }, private readonly domains: ExecutionDomainRegistry,
    private readonly admission: ExecutionResourceAdmission, private readonly backend: ExecutionDomainBackend,
    private readonly checkPolicy:(context:ExecutionControlContext)=>Promise<Omit<ExecutionControlStatus,'owner'>>, private readonly waitMs:number,
    recordCapacity?:ExecutionDomainRecordCapacity,private readonly metadata?:Metadata,private readonly afterResourceReturn?:()=>void) {
    if(!Number.isSafeInteger(waitMs)||waitMs<1||waitMs>2147483647)throw new Error('Finite domain admission wait required')
    if(recordCapacity) {
      const limit=recordCapacity.per_instance
      if(!Number.isSafeInteger(limit)||limit<2||limit>128||limit%2||typeof recordCapacity.pending!=='function')throw new Error('Finite domain record capacity required')
      this.recordCapacity={per_instance:limit,personal:recordCapacity.personal,pending:instance=>recordCapacity.pending(instance)}
    }
  }

  async status(context:ExecutionControlContext):Promise<Omit<ExecutionControlStatus,'owner'>> {
    this.current(context)
    if(this.admissionSuspended)return {state:'not_ready',reason_codes:['CONTROL_UNVERIFIED']}
    if(this.instanceStops.has(context.owner.instance_id))return {state:'not_ready',reason_codes:['PRIOR_RUNTIME_UNSETTLED']}
    if(this.ledger.persistenceBlocked||this.domains.persistenceBlocked)return {state:'not_ready',reason_codes:['STORAGE_UNAVAILABLE']}
    const status=await this.checkPolicy(context);this.current(context)
    return this.admissionSuspended?{state:'not_ready',reason_codes:['CONTROL_UNVERIFIED']}:status
  }

  suspendAdmission():void {this.admissionSuspended=true}

  /** Root invokes this only after independently confirmed capacity return outside a work-domain stop. */
  notifyCapacityChanged():void {if(!this.admissionSuspended)this.admission.notifyCapacityChanged()}

  private capacityReturned():void {
    try{this.afterResourceReturn?.()}catch{this.admissionSuspended=true}
    if(!this.admissionSuspended)this.admission.notifyCapacityChanged()
  }

  async assertWorkAllowed(context:ExecutionControlContext):Promise<void> {
    if((await this.status(context)).state!=='ready')throw new ExecutionControlError('NOT_READY')
  }

  async create(context:ExecutionControlContext,request:ExecutionControlCreateRequest):Promise<ExecutionDomainRecord> {
    this.current(context)
    if(this.instanceStops.has(context.owner.instance_id))throw new ExecutionControlError('NOT_READY')
    const identity=key(context.owner.instance_id,context.owner.runtime_id,request.execution_id)
    if(this.creating.has(identity)||this.domains.snapshot().domains.some(record=>record.owner.instance_id===context.owner.instance_id
      &&record.owner.runtime_id===context.owner.runtime_id&&record.execution_id===request.execution_id))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    const instance = context.owner.instance_id
    const worker = request.profile_id === 'worker-codex-v1' ? request.task_workspace?.worker_id : undefined
    if (request.profile_id === 'worker-codex-v1' && !worker) throw new ExecutionControlError('INVALID_REQUEST')
    if (worker) {
      const prefix = managedCodexWorkerPrefix(worker)
      if ([...this.creating.values()].some(entry => entry.instance_id === instance && entry.codex_worker === worker)
        || this.domains.snapshot().domains.some(record => record.owner.instance_id === instance
          && record.execution_id.startsWith(prefix) && record.state !== 'stopped')
        || this.ledger.snapshot().commitments.some(record => record.owner.instance_id === instance
          && record.execution_id.startsWith(prefix))) throw new ExecutionControlError('CAPACITY_WAIT')
    }
    this.assertRecordCapacity(instance)
    let finish!:()=>void
    const creation:Creation={instance_id:instance,codex_worker:worker,abort:new AbortController(),dispatched:false,settled:new Promise(resolve=>{finish=resolve}),finish:()=>finish()}
    this.creating.set(identity,creation)
    let commitment:ExecutionResourceCommitment|undefined,registerAttempted=false,plan:PreparedExecutionDomain|undefined
    try {
      if(this.metadata){await this.metadata.beforeCreate(instance);this.current(context)}
      await this.assertWorkAllowed(context)
      plan=await this.backend.prepare(context,request);this.current(context)
      if(![plan.resources.memory_bytes,plan.resources.pids].every(value=>Number.isSafeInteger(value)&&value>0))throw new ExecutionControlError('NOT_READY')
      try {commitment=await this.admission.acquire(context.owner,request.execution_id,plan.resources,this.waitMs,creation.abort.signal,plan.allocator)}
      catch {
        this.current(context)
        if(this.ledger.persistenceBlocked||this.domains.persistenceBlocked)throw new ExecutionControlError('SERVICE_UNAVAILABLE')
        throw new ExecutionControlError('CAPACITY_WAIT')
      }
      const pooled = this.ledger.snapshot().leases.some(lease => lease.kind === 'work' && lease.commitment_id === commitment!.commitment_id)
      if (!pooled) this.current(context)
      registerAttempted=true
      creation.record=this.domains.register(commitment)
      this.createdRequests.set(request,creation.record)
      this.current(context)
      this.ledger.commit(commitment)
      await this.assertWorkAllowed(context);this.current(context)
      const sandbox=await plan.create(creation.record,id=>{
        creation.dispatched=true
        creation.record=this.domains.attachSandbox(creation.record!,id)
        return creation.record
      },()=>{
        this.current(context)
        if(this.admissionSuspended)throw new ExecutionControlError('NOT_READY')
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
          this.capacityReturned()
        }else this.uncertain(creation.record)
      }else if(commitment&&!registerAttempted) {
        this.ledger.release(commitment,'not_dispatched');this.capacityReturned()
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
    return this.stopRecorded(record)
  }

  async retire(context:ExecutionControlContext,domain_id:string):Promise<void> {
    this.current(context)
    if(!this.metadata)throw new ExecutionControlError('NOT_READY')
    await this.metadata.retire(context,domain_id);this.current(context)
  }

  assertMetadataQuiescent(record:ExecutionDomainRecord):true {
    if(this.creating.has(key(record.owner.instance_id,record.owner.runtime_id,record.execution_id))||this.stopping.has(record.domain_id)) {
      throw new ExecutionControlError('NOT_READY')
    }
    return true
  }

  hasWork(instance_id:string):boolean {
    return [...this.creating.values()].some(c=>c.instance_id===instance_id)||this.instanceStops.has(instance_id)
  }

  /** Root startup owner has already revoked this instance's Core. No forged Core context. */
  async stopInstance(instance_id:string,assertOwner:()=>void):Promise<void> {
    if(typeof instance_id!=='string'||!instance_id||instance_id.length>256||typeof assertOwner!=='function')throw new ExecutionControlError('NOT_READY')
    assertOwner()
    const existing=this.instanceStops.get(instance_id)
    if(existing)return existing
    const operation=(async()=>{
      const pending=[...this.creating.values()].filter(c=>c.instance_id===instance_id)
      for(const creation of pending)creation.abort.abort()
      await Promise.all(pending.map(c=>c.settled));assertOwner()
      // An original durable intent may already have consumed its plan. Resume that metadata only.
      let intent:ExecutionDomainRecord|undefined
      if(this.metadata) {
        try{intent=this.metadata.pending(instance_id)[0];await this.metadata.resume(instance_id)}catch{
          assertOwner();try{console.warn('[execution metadata] original intent remains pending for instance '+instance_id)}catch{}
        }
        assertOwner()
      }
      let unknown=false
      for(const record of this.domains.snapshot().domains.filter(r=>r.owner.instance_id===instance_id)) {
        assertOwner()
        if(record.state==='stopped'&&intent&&isDeepStrictEqual(record,intent))continue
        try{await this.stopRecorded(record)}catch{unknown=true}
        assertOwner()
      }
      if(unknown||this.ledger.snapshot().commitments.some(c=>c.owner.instance_id===instance_id))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    })().finally(()=>this.instanceStops.delete(instance_id))
    this.instanceStops.set(instance_id,operation)
    return operation
  }

  private stopRecorded(record:ExecutionDomainRecord):Promise<ExecutionDomainRecord> {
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
    let actual=this.lookup(record.domain_id)!
    if(actual.state==='stopped')return this.retireStopped(actual)
    try {
      const evidence=await this.backend.stop(actual,id=>{
        actual=this.domains.attachSandbox(actual,id)
        return actual
      })
      const result=this.domains.confirmStopped(evidence)
      return await this.retireStopped(result)
    }catch{this.uncertain(actual);throw new ExecutionControlError('OUTCOME_UNKNOWN')}
  }

  private async retireStopped(record:ExecutionDomainRecord):Promise<ExecutionDomainRecord> {
    try {
      const held=this.ledger.snapshot().commitments.some(value=>value.commitment_id===record.commitment_id)
      const released=held?this.domains.confirmStopped(await this.backend.prepareResourceReturn(record)):record
      this.capacityReturned()
      await this.backend.retire(released)
      return released
    }catch{throw new ExecutionControlError('OUTCOME_UNKNOWN')}
  }

  private assertRecordCapacity(instance:string):void {
    if(!this.recordCapacity)return
    const ids=new Set(this.domains.snapshot().domains.filter(record=>record.owner.instance_id===instance).map(record=>record.domain_id))
    for(const record of this.recordCapacity.pending(instance))if(record.owner.instance_id===instance)ids.add(record.domain_id)
    let anonymous=0
    for(const creation of this.creating.values())if(creation.instance_id===instance) {
      if(creation.record)ids.add(creation.record.domain_id)
      else anonymous++
    }
    if (ids.size + anonymous < this.recordCapacity.per_instance) {
      this.reportedFull.delete(instance)
      return
    }
    if (this.recordCapacity.personal && !this.reportedFull.has(instance)) {
      this.reportedFull.add(instance)
      try { console.warn('[crabot-execution] 个人工作记录已满，暂停新工作。请等待在途工作结束。若仍未恢复，请核对 crabot-execution.service 日志，修复后重试原实例的正常停止。instance=' + instance) } catch {}
    }
    throw new ExecutionControlError('CAPACITY_WAIT')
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
