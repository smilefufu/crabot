import path from 'node:path'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { ExecutionControlContext } from './execution-control-dispatch.js'
import type { ExecutionControlCreateRequest, ExecutionControlOutput } from './execution-control-types.js'
import type { ExecutionDomainBackend, PreparedExecutionDomain } from './execution-domain-coordinator.js'
import type { ExecutionResourceAllocator } from './execution-resource-admission.js'
import type { ExecutionDomainEvidence, ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionResourceVector } from './execution-resource-types.js'
import type { OpenSandboxCreateReceipt, OpenSandboxCreationBinding, OpenSandboxCreationRecord, OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { OpenSandboxCreationJournal, sameOpenSandboxCreationBinding, validOpenSandboxCreationBinding } from './execution-opensandbox-creation.js'
import { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import { ExecutionBridgeClient } from './execution-bridge-client.js'
import { controlErrorCode, controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { ExecutionDomainDeletionSource } from './execution-domain-deletion-source.js'
import type { DomainRetirementQualification } from './execution-domain-retirement-files.js'

export interface PreparedOpenSandboxResources {
  resources:ExecutionResourceVector
  allocator?:ExecutionResourceAllocator
  plan(record:ExecutionDomainRecord):OpenSandboxExecutionPlan
  materialize(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void>
  preparationSettled():boolean
  releasePreparation():void
}
/** The Linux factory must read actual kernel/engine/storage facts; booleans from a workload are not evidence. */
export interface OpenSandboxResources {
  prepare(context:ExecutionControlContext,request:ExecutionControlCreateRequest):Promise<PreparedOpenSandboxResources>
  inspect(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,containers:ReadonlyArray<unknown>):Promise<ExecutionDomainEvidence>
  verifySandboxObjects(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<unknown[]>
  inspectPreparation(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<ExecutionDomainEvidence>
  disposePreparation(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,verifiedRollbackSandboxId?:string):Promise<void>
  bridgeSocket(record:ExecutionDomainRecord):string
  waitBridge(record:ExecutionDomainRecord):Promise<void>
  verifyBridgePeer(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,fd:number):Promise<void>
  dispose(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void>
  reclaim(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<ExecutionDomainEvidence>
  reconcile(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void>
  retire(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void>
  assertRetired?(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan|null):Promise<void>
  forgetRetired?(record:ExecutionDomainRecord):void
}
interface Creation {active:boolean;owned:boolean;attempted:boolean;settled:boolean;preparationSettled():boolean}
type StopStage='verify_plan'|'observe_creation'|'observe_preparation'|'reconcile_slot'|'dispose_preparation'
  |'verify_created_sandbox'|'persist_deletion_source'|'delete_sandbox'|'observe_exit'|'dispose_volumes'|'reclaim_slot'|'retire_slot'

function reportDomainDiagnostic(record:ExecutionDomainRecord,stage:StopStage|'prepare_resources',error?:unknown):void {
  const code=error instanceof ExecutionControlError&&controlErrorCode(error.code)?error.code:'OUTCOME_UNKNOWN'
  const domain=controlUuid(record.domain_id)?record.domain_id:'unknown'
  const capacityHint='请检查原工作位和辅助进程组的对象容量。'
  const connectionRefused=stage==='delete_sandbox'&&error instanceof ExecutionControlError
    &&Object.getOwnPropertyDescriptor(error,'cause')?.value==='ECONNREFUSED'
  const hint=connectionRefused?'管理连接被拒绝（ECONNREFUSED）。服务可能仍在准备；请核对专用 OpenSandbox 原服务的状态、日志和实际管理接口，确认就绪后显式重试原实例的停止。保留原账本和额度，不重放业务。'
    :stage==='observe_creation'?'请管理员检查专用 OpenSandbox 和原创建回执，待原结果可核验后重试停止。'
    :stage==='persist_deletion_source'?'删除前的原对象身份尚未可靠保存；未派发删除，原额度保留。请管理员检查 Root 私有 plans 目录的可写性、可用空间及原记录一致性，修复后显式重试原实例的停止；不要手删记录。'
    :stage==='prepare_resources'?capacityHint+'容量恢复后，核对原域和额度状态。'
    :stage==='retire_slot'||(stage==='reclaim_slot'&&code==='CAPACITY_WAIT')?capacityHint+'容量恢复后，重试原实例的停止。'
    :'请核对原停止记录和实际资源状态。'
  const message=stage==='prepare_resources'?'工作域准备遇到容量等待。'
    :stage==='retire_slot'?'原工作位尚未完成归还。':'工作域停止尚未确认。'
  try {
    console.warn('[crabot-execution] '+message+'domain='+domain+' stage='+stage+' code='+code+'。'+hint)
  } catch { /* Diagnostic output does not determine settlement. */ }
}

/** Root holds the generic lifecycle client; the work domain holds all untrusted stream decoding. */
export class ExecutionOpenSandboxBackend implements ExecutionDomainBackend {
  private closed=false
  private readonly bridges=new Map<string,ExecutionBridgeClient>()
  private readonly observers=new Map<string,Promise<ExecutionBridgeClient>>()
  private readonly creations=new Map<string,Creation>()

  constructor(private readonly plans:string,private readonly platform:ExecutionOpenSandboxClient,private readonly resources:OpenSandboxResources,
    private readonly unknown:(record:ExecutionDomainRecord)=>void,
    private readonly captureServer?:()=>OpenSandboxCreationBinding,
    private readonly assertOriginal?:(record:ExecutionDomainRecord)=>void) {}

  async prepare(context:ExecutionControlContext,request:ExecutionControlCreateRequest):Promise<PreparedExecutionDomain> {
    this.assertOpen()
    const prepared=await this.resources.prepare(context,request)
    const expected={...prepared.resources}
    return {resources:expected,...(prepared.allocator?{allocator:prepared.allocator}:{}),releasePreparation:()=>prepared.releasePreparation(),create:async(record,remember,begin)=>{
      this.assertOpen()
      if(!context.isCurrent())throw new ExecutionControlError('STALE_INSTANCE')
      if(this.creations.has(record.domain_id))throw new ExecutionControlError('OUTCOME_UNKNOWN')
      const creation={active:true,owned:false,attempted:false,settled:false,preparationSettled:()=>prepared.preparationSettled()};this.creations.set(record.domain_id,creation)
      try {
        const plan=prepared.plan(record)
        this.assertPlan(record,plan)
        const actual={memory_bytes:plan.roles.work.memory_bytes+plan.roles.auxiliary.memory_bytes,pids:plan.roles.work.pids+plan.roles.auxiliary.pids}
        if(actual.memory_bytes!==expected.memory_bytes||actual.pids!==expected.pids||plan.workload_uid!==context.uid)throw new ExecutionControlError('NOT_READY')
        const bytes=Buffer.from(JSON.stringify(plan))
        if(bytes.length>65536)throw new ExecutionControlError('NOT_READY')
        const body=JSON.parse(plan.request_json)
        if(body.metadata!==undefined)throw new ExecutionControlError('NOT_READY')
        const server=this.captureServer?.()
        if(this.captureServer&&(!server||!validOpenSandboxCreationBinding(server)))throw new ExecutionControlError('NOT_READY')
        const creator=new OpenSandboxCreationJournal(this.plans,plan)
        PrivateExecutionJournal.initialize(this.plans,this.filename(record),plan)
        const journal=creator.initialize(server),stage=journal.initial
        creation.owned=true
        begin()
        try { await prepared.materialize(record,plan) }
        catch(error) {
          if(error instanceof ExecutionControlError&&error.code==='CAPACITY_WAIT')reportDomainDiagnostic(record,'prepare_resources',error)
          throw error
        }
        journal.write({...stage,phase:'prepared'})
        this.assertOpen()
        if(!context.isCurrent())throw new ExecutionControlError('STALE_INSTANCE')
        if(stage.version===2&&!sameOpenSandboxCreationBinding(stage.backend,this.captureServer!()))throw new ExecutionControlError('NOT_READY')
        const dispatch={...stage,phase:'dispatching' as const}
        journal.write(dispatch)
        creation.attempted=true
        const sandbox=await this.platform.createSandbox({...body,metadata:{'crabot.domain_id':record.domain_id}})
        if(dispatch.version===2) {
          const receipt=creator.receipt(dispatch)
          if(receipt?.initial.state!=='created'||receipt.initial.sandbox_id!==sandbox)throw new ExecutionControlError('OUTCOME_UNKNOWN')
          receipt.confirmDurable()
        }
        creation.settled=true
        const attached=remember(sandbox)
        if(attached.stop_requested||!context.isCurrent())return sandbox
        const evidence=await this.observe(attached)
        if(!this.running(attached,evidence))throw new ExecutionControlError('NOT_READY')
        await this.resources.waitBridge(attached)
        if(!context.isCurrent())return sandbox
        const token=this.bridgeToken(plan)
        const bridge=await ExecutionBridgeClient.connect(this.resources.bridgeSocket(record),fd=>this.resources.verifyBridgePeer(attached,plan,fd),
          record.domain_id,token,'owner',{frameBytes:65536,pendingBytes:131080,requestMs:15000,inFlight:2},()=>this.unknown(attached))
        if(this.closed){bridge.close();this.unknown(attached);throw new ExecutionControlError('OUTCOME_UNKNOWN')}
        this.bridges.set(record.domain_id,bridge)
        if(!context.isCurrent())this.unknown(attached)
        return sandbox
      }finally{creation.active=false}
    }}
  }

  async observe(record:ExecutionDomainRecord):Promise<ExecutionDomainEvidence> {
    const plan=this.load(record)
    const creator=new OpenSandboxCreationJournal(this.plans,plan),stage=creator.load(record).initial
    if(stage.phase==='retired')return this.uncertain(record)
    let settled=this.creationSettled(record,stage)
    if(this.preDispatch(record,stage)) {
      if(!settled)return this.uncertain(record)
      return {...await this.resources.inspectPreparation(record,plan),creation_settled:true}
    }
    if(stage.version===2) {
      const receipt=creator.receipt(stage)?.initial
      if(receipt?.state!=='created'||receipt.sandbox_id!==record.sandbox_id)return this.uncertain(record)
      settled=true
    }
    const containers=await this.platform.containers(record.domain_id)
    const evidence=await this.resources.inspect(record,plan,containers)
    return {...evidence,creation_settled:settled}
  }

  async stop(record:ExecutionDomainRecord,remember?:(sandbox_id:string)=>ExecutionDomainRecord):Promise<ExecutionDomainEvidence> {
    let stage:StopStage='verify_plan'
    try {
      const plan=this.load(record)
      const creator=new OpenSandboxCreationJournal(this.plans,plan),creation=creator.load(record).initial
      if(creation.phase==='retired')return this.uncertain(record)
      let preparing=this.preDispatch(record,creation),settled=this.creationSettled(record,creation)
      let verifiedRollbackSandboxId:string|undefined
      if(creation.version===2&&!preparing) {
        stage='observe_creation'
        const receipt=this.stopReceipt(record,creator,creation,true)
        if(!receipt) {
          reportDomainDiagnostic(record,stage)
          return this.uncertain(record)
        }
        if(receipt.state==='created'||receipt.state==='rolled_back') {
          if(receipt.state==='rolled_back') {
            await this.assertRollbackObjectsAbsent(record,receipt.sandbox_id)
            verifiedRollbackSandboxId=receipt.sandbox_id
            preparing=true
          }
          if(record.sandbox_id===null) {
            if(!remember)return this.uncertain(record)
            record=remember(receipt.sandbox_id)
          }
        } else {
          preparing=true
        }
        settled=true
      }
      if(preparing) {
        if(!settled) {
          reportDomainDiagnostic(record,'observe_preparation')
          return this.uncertain(record)
        }
        stage='reconcile_slot'
        await this.resources.reconcile(record,plan)
        stage='dispose_preparation'
        await this.resources.disposePreparation(record,plan,verifiedRollbackSandboxId)
      } else {
        stage='reconcile_slot'
        if(settled)await this.resources.reconcile(record,plan)
        if(creation.version===2&&record.sandbox_id) {
          stage='verify_created_sandbox'
          const objects=await this.resources.verifySandboxObjects(record,plan)
          stage='persist_deletion_source'
          const assertCurrent=()=>{this.assertOpen();this.assertOriginal?.(record)}
          const receipt=creator.receipt(creation)
          if(!receipt)throw new ExecutionControlError('OUTCOME_UNKNOWN')
          receipt.confirmDurable()
          const source=new ExecutionDomainDeletionSource(this.plans,record,plan,creation,receipt.initial,assertCurrent)
          const saved=source.capture(objects),present=new Set(objects.map(value=>(value as {Id:string}).Id))
          for(const original of saved.objects)if(!present.has(original.id)) {
            if(await this.platform.container(original.id)!==null)throw new ExecutionControlError('OUTCOME_UNKNOWN')
            assertCurrent()
          }
          source.read();assertCurrent()
        }
        stage='delete_sandbox'
        if(record.sandbox_id)await this.platform.deleteSandbox(record.sandbox_id)
        stage='observe_exit'
        const evidence=await this.observe(record)
        if(evidence.state!=='stopped'||!evidence.creation_settled||!evidence.ownership_verified) {
          reportDomainDiagnostic(record,stage)
          return evidence
        }
        // A pending observer must settle before its late connection can be disposed.
        await this.observers.get(record.domain_id)?.catch(()=>{})
        this.bridges.get(record.domain_id)?.close();this.bridges.delete(record.domain_id)
        stage='dispose_volumes'
        await this.resources.dispose(record,plan)
      }
      stage='reclaim_slot'
      return {...await this.resources.reclaim(record,plan),creation_settled:true}
    } catch(error) {
      reportDomainDiagnostic(record,stage,error)
      throw error
    }
  }

  async retire(record:ExecutionDomainRecord,late?:Extract<OpenSandboxCreateReceipt,{state:'created'}>):Promise<void> {
    if(record.state!=='stopped')throw new ExecutionControlError('NOT_READY')
    let plan:OpenSandboxExecutionPlan
    try{plan=this.load(record)}catch(error){
      if(!late&&record.sandbox_id===null&&(error as NodeJS.ErrnoException).code==='ENOENT')return
      throw error
    }
    const creator=new OpenSandboxCreationJournal(this.plans,plan),journal=creator.load(record),stage=journal.initial
    const receipt=stage.version===2?creator.receipt(stage):undefined
    if(late) {
      // Only the committed pool settlement can supply the receipt missed by SQL attachment.
      const {phase,...identity}=stage
      const consumed=phase==='retired'&&!receipt
      const expected={...identity,version:1,state:'created',sandbox_id:late.sandbox_id,reason_code:null}
      if(record.sandbox_id!==null||!record.stop_requested||stage.version!==2||!['dispatching','retired'].includes(phase)
        ||!controlUuid(late.sandbox_id)||!isDeepStrictEqual(late,expected)
        ||!consumed&&!isDeepStrictEqual(receipt?.initial,late))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    } else if(receipt&&(receipt.initial.state==='accepted'||receipt.initial.sandbox_id!==record.sandbox_id))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    if(stage.version===2) {
      if(stage.phase!=='retired')journal.write({...stage,phase:'retired'})
      else journal.confirmDurable()
    }
    try { await this.resources.retire(record,plan) }
    catch(error) {
      reportDomainDiagnostic(record,'retire_slot',error)
      throw error
    }
    receipt?.remove()
    this.creations.delete(record.domain_id)
  }

  /** Original producer closure only; neither a resource-return proof nor permission to remove metadata. */
  assertRetirementQuiescent(record:ExecutionDomainRecord):void {
    this.assertOpen()
    const creation=this.creations.get(record.domain_id)
    if(record.state!=='stopped'||!controlUuid(record.domain_id)||this.bridges.has(record.domain_id)||this.observers.has(record.domain_id)
      ||creation&&(creation.active||!creation.preparationSettled()))throw new ExecutionControlError('NOT_READY')
  }

  /** Root independently qualifies a stopped original. It never repeats a backend or helper operation. */
  async qualifyRetirement(record:ExecutionDomainRecord):Promise<DomainRetirementQualification> {
    record=structuredClone(record)
    this.assertRetirementQuiescent(record)
    if(!this.resources.assertRetired)throw new ExecutionControlError('NOT_READY')
    let plan:OpenSandboxExecutionPlan
    try{plan=this.load(record)}catch(error){
      const local=this.creations.get(record.domain_id)
      if((error as NodeJS.ErrnoException).code!=='ENOENT'||record.sandbox_id!==null||!local||local.active||local.attempted||!local.preparationSettled())throw new ExecutionControlError('NOT_READY')
      const absent=()=>{
        for(const role of ['domain','creation','create-receipt','deletion-source']) {
          try{fs.lstatSync(path.join(this.plans,role+'-'+record.domain_id+'.json'));throw new ExecutionControlError('NOT_READY')}
          catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
        }
      }
      absent()
      this.assertNoDeletionTemporary(record)
      await this.resources.assertRetired(record,null)
      this.assertRetirementQuiescent(record);absent()
      if(this.creations.get(record.domain_id)!==local||local.active||local.attempted)throw new ExecutionControlError('NOT_READY')
      return {sha256:createHash('sha256').update(JSON.stringify({original:record,not_attempted:true})).digest('hex'),absent:['domain','creation','create-receipt','deletion-source']}
    }
    const creator=new OpenSandboxCreationJournal(this.plans,plan),stage=creator.load(record).initial
    if(stage.version!==2||stage.phase!=='retired'||creator.receipt(stage))throw new ExecutionControlError('NOT_READY')
    await this.resources.assertRetired(record,plan)
    if((await this.platform.containers(record.domain_id)).length||record.sandbox_id&&(await this.platform.sandboxContainers(record.sandbox_id)).length)throw new ExecutionControlError('NOT_READY')
    this.assertRetirementQuiescent(record)
    if(!isDeepStrictEqual(this.load(record),plan)||!isDeepStrictEqual(creator.load(record).initial,stage)||creator.receipt(stage))throw new ExecutionControlError('NOT_READY')
    const source=new ExecutionDomainDeletionSource(this.plans,record,plan,stage,null,()=>{this.assertRetirementQuiescent(record)})
    const deletion=source.read()
    this.assertNoDeletionTemporary(record)
    return {sha256:createHash('sha256').update(JSON.stringify({original:record,plan,creation:stage,...(deletion?{deletion_source:deletion}:{})})).digest('hex'),
      absent:deletion?['create-receipt']:['create-receipt','deletion-source']}
  }

  private assertNoDeletionTemporary(record:ExecutionDomainRecord):void {
    try{fs.lstatSync(path.join(this.plans,'deletion-source-'+record.domain_id+'.json.tmp'));throw new ExecutionControlError('NOT_READY')}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
  }

  forgetRetired(record:ExecutionDomainRecord):void {
    this.assertRetirementQuiescent(record)
    this.resources.forgetRetired?.(record)
    this.creations.delete(record.domain_id)
  }

  async prepareResourceReturn(record:ExecutionDomainRecord):Promise<ExecutionDomainEvidence> {
    if(record.state!=='stopped')throw new ExecutionControlError('NOT_READY')
    const plan=this.load(record)
    const creator=new OpenSandboxCreationJournal(this.plans,plan),stage=creator.load(record).initial
    if(stage.phase==='retired')return this.uncertain(record)
    const needsReceipt=stage.version===2&&!this.preDispatch(record,stage)
    const receipt=needsReceipt ? this.stopReceipt(record,creator,stage,false) : undefined
    const settled=needsReceipt ? !!receipt : this.creationSettled(record,stage)
    if(!settled)return this.uncertain(record)
    if(receipt?.state==='rolled_back')await this.assertRollbackObjectsAbsent(record,receipt.sandbox_id)
    await this.resources.reconcile(record,plan)
    return {...await this.resources.reclaim(record,plan),creation_settled:true}
  }

  async write(context:ExecutionControlContext,record:ExecutionDomainRecord,data:Buffer):Promise<void> {
    this.assertOpen()
    if(!context.isCurrent()||record.owner.instance_id!==context.owner.instance_id||record.owner.runtime_id!==context.owner.runtime_id)throw new ExecutionControlError('STALE_INSTANCE')
    const bridge=this.bridges.get(record.domain_id)
    if(!bridge)throw new ExecutionControlError('OUTCOME_UNKNOWN')
    await bridge.write(data)
  }

  async read(context:ExecutionControlContext,record:ExecutionDomainRecord,offset:number,max_bytes:number):Promise<ExecutionControlOutput> {
    this.assertOpen()
    if(!context.isCurrent()||record.owner.instance_id!==context.owner.instance_id)throw new ExecutionControlError('STALE_INSTANCE')
    let bridge=this.bridges.get(record.domain_id)
    if(!bridge) {
      let pending=this.observers.get(record.domain_id)
      if(!pending) {
        pending=this.attachObserver(context,record).finally(()=>this.observers.delete(record.domain_id))
        this.observers.set(record.domain_id,pending)
      }
      bridge=await pending
    }
    if(!context.isCurrent())throw new ExecutionControlError('STALE_INSTANCE')
    return bridge.read(offset,max_bytes)
  }

  close():void {this.closed=true;for(const bridge of this.bridges.values())bridge.close();this.bridges.clear();this.platform.close()}

  private load(record:ExecutionDomainRecord):OpenSandboxExecutionPlan {
    const plan=new PrivateExecutionJournal<OpenSandboxExecutionPlan>(this.plans,this.filename(record),65536).initial
    this.assertPlan(record,plan);return plan
  }
  private async attachObserver(context:ExecutionControlContext,record:ExecutionDomainRecord):Promise<ExecutionBridgeClient> {
    const plan=this.load(record),evidence=await this.observe(record)
    if(!this.running(record,evidence))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    if(!context.isCurrent())throw new ExecutionControlError('STALE_INSTANCE')
    const bridge=await ExecutionBridgeClient.connect(this.resources.bridgeSocket(record),fd=>this.resources.verifyBridgePeer(record,plan,fd),
      record.domain_id,this.bridgeToken(plan),'observe',{frameBytes:65536,pendingBytes:131080,requestMs:15000,inFlight:2},()=>this.unknown(record))
    if(this.closed){bridge.close();throw new ExecutionControlError('SERVICE_UNAVAILABLE')}
    this.bridges.set(record.domain_id,bridge)
    return bridge
  }
  private running(record:ExecutionDomainRecord,evidence:ExecutionDomainEvidence):boolean {
    return evidence.domain_id===record.domain_id&&evidence.owner.instance_id===record.owner.instance_id&&evidence.owner.runtime_id===record.owner.runtime_id
      &&evidence.execution_id===record.execution_id&&evidence.commitment_id===record.commitment_id&&evidence.sandbox_id===record.sandbox_id
      &&evidence.state==='running'&&evidence.creation_settled&&evidence.ownership_verified&&evidence.isolation_verified&&evidence.resource_limits_verified
  }
  private filename(record:ExecutionDomainRecord):string {
    if(!controlUuid(record.domain_id))throw new ExecutionControlError('UNAUTHORIZED')
    return 'domain-'+record.domain_id+'.json'
  }
  private async assertRollbackObjectsAbsent(record:ExecutionDomainRecord,sandbox_id:string):Promise<void> {
    const [bySandbox,byDomain]=await Promise.all([this.platform.sandboxContainers(sandbox_id),this.platform.containers(record.domain_id)])
    if(bySandbox.length||byDomain.length)throw new ExecutionControlError('OUTCOME_UNKNOWN')
  }
  private stopReceipt(record:ExecutionDomainRecord,creator:OpenSandboxCreationJournal,stage:Extract<OpenSandboxCreationRecord,{version:2}>,stopping:boolean) {
    const local=this.creations.get(record.domain_id)
    if(local?.active&&!local.settled)return
    const recovering=stopping&&record.stop_requested&&record.sandbox_id===null
    let journal=creator.receipt(stage)
    if(!journal&&recovering)journal=creator.closeBeforeAcceptance(stage)
    if(!journal||journal.initial.state==='accepted')return
    const value=journal.initial
    if(value.state==='rolled_back'&&!record.stop_requested)return
    if(!recovering&&record.sandbox_id!==value.sandbox_id)throw new ExecutionControlError('OUTCOME_UNKNOWN')
    journal.confirmDurable()
    return value
  }
  private creationSettled(record:ExecutionDomainRecord,stage:OpenSandboxCreationRecord):boolean {
    const local=this.creations.get(record.domain_id)
    if(local?.active&&!local.settled)return false
    if(this.locallyUnattempted(record))return true
    if(stage.phase==='prepared')return true
    return stage.phase==='dispatching'&&(local?.settled===true||record.sandbox_id!==null)
  }
  private preDispatch(record:ExecutionDomainRecord,stage:OpenSandboxCreationRecord):boolean {
    return stage.phase!=='dispatching'||this.locallyUnattempted(record)
  }
  private locallyUnattempted(record:ExecutionDomainRecord):boolean {
    const local=this.creations.get(record.domain_id)
    // A rejected duplicate does not own the earlier lifecycle attempt.
    return !!local?.owned&&!local.active&&!local.attempted&&local.preparationSettled()
  }
  private uncertain(record:ExecutionDomainRecord):ExecutionDomainEvidence {
    return {domain_id:record.domain_id,owner:{...record.owner},execution_id:record.execution_id,commitment_id:record.commitment_id,sandbox_id:record.sandbox_id,
      state:'unknown',creation_settled:false,ownership_verified:false,isolation_verified:false,resource_limits_verified:false,resources_reclaimed:false,resource_floor:null}
  }
  private assertPlan(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):void {
    if(!plan||plan.version!==1||plan.domain_id!==record.domain_id||plan.owner?.instance_id!==record.owner.instance_id||plan.owner.runtime_id!==record.owner.runtime_id
      ||plan.execution_id!==record.execution_id||plan.commitment_id!==record.commitment_id||!Number.isSafeInteger(plan.workload_uid)||plan.workload_uid<1||plan.workload_uid>0xfffffffe
      ||!Number.isSafeInteger(plan.workload_gid)||plan.workload_gid<0||plan.workload_gid>0xfffffffe||typeof plan.request_json!=='string'||Buffer.byteLength(plan.request_json)>49152)throw new ExecutionControlError('UNAUTHORIZED')
    for(const role of [plan.roles?.work,plan.roles?.auxiliary]) {
      if(!role||![role.memory_bytes,role.nano_cpus,role.pids].every(value=>Number.isSafeInteger(value)&&value>0)
        ||!path.isAbsolute(role.cgroup_path)||path.normalize(role.cgroup_path)!==role.cgroup_path||role.cgroup_path==='/'||!/^[-A-Za-z0-9_]+\.slice$/.test(role.parent))throw new ExecutionControlError('NOT_READY')
    }
    this.bridgeToken(plan)
  }
  private bridgeToken(plan:OpenSandboxExecutionPlan):string {
    const token=JSON.parse(plan.request_json)?.env?.CRABOT_BRIDGE_TOKEN
    if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token))throw new ExecutionControlError('NOT_READY')
    return token
  }
  private assertOpen():void {if(this.closed)throw new ExecutionControlError('SERVICE_UNAVAILABLE')}
}
