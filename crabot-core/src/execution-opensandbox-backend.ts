import path from 'node:path'
import { createHash } from 'node:crypto'
import type { ExecutionControlContext } from './execution-control-dispatch.js'
import type { ExecutionControlCreateRequest, ExecutionControlOutput } from './execution-control-types.js'
import type { ExecutionDomainBackend, PreparedExecutionDomain } from './execution-domain-coordinator.js'
import type { ExecutionDomainEvidence, ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionResourceVector } from './execution-resource-types.js'
import type { OpenSandboxCreationRecord, OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import { ExecutionBridgeClient } from './execution-bridge-client.js'
import { controlErrorCode, controlUuid, ExecutionControlError } from './execution-control-protocol.js'

export interface PreparedOpenSandboxResources {
  resources:ExecutionResourceVector
  plan(record:ExecutionDomainRecord):OpenSandboxExecutionPlan
  materialize(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void>
  preparationSettled():boolean
  releasePreparation():void
}
/** The Linux factory must read actual kernel/engine/storage facts; booleans from a workload are not evidence. */
export interface OpenSandboxResources {
  prepare(context:ExecutionControlContext,request:ExecutionControlCreateRequest):Promise<PreparedOpenSandboxResources>
  inspect(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,containers:ReadonlyArray<unknown>):Promise<ExecutionDomainEvidence>
  inspectPreparation(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<ExecutionDomainEvidence>
  disposePreparation(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void>
  bridgeSocket(record:ExecutionDomainRecord):string
  waitBridge(record:ExecutionDomainRecord):Promise<void>
  verifyBridgePeer(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,fd:number):Promise<void>
  dispose(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void>
  reclaim(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<ExecutionDomainEvidence>
  reconcile(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void>
  retire(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void>
}
interface Creation {active:boolean;owned:boolean;attempted:boolean;settled:boolean;preparationSettled():boolean}
type StopStage='verify_plan'|'observe_preparation'|'reconcile_slot'|'dispose_preparation'
  |'delete_sandbox'|'observe_exit'|'dispose_volumes'|'reclaim_slot'

function reportUnsettledStop(record:ExecutionDomainRecord,stage:StopStage,error?:unknown):void {
  const code=error instanceof ExecutionControlError&&controlErrorCode(error.code)?error.code:'OUTCOME_UNKNOWN'
  const domain=controlUuid(record.domain_id)?record.domain_id:'unknown'
  try {
    console.warn('[crabot-execution] 工作域停止尚未确认。domain='+domain+' stage='+stage+' code='+code+'。请核对原停止记录和实际资源状态。')
  } catch { /* Diagnostic output does not determine settlement. */ }
}

/** Root holds the generic lifecycle client; the work domain holds all untrusted stream decoding. */
export class ExecutionOpenSandboxBackend implements ExecutionDomainBackend {
  private closed=false
  private readonly bridges=new Map<string,ExecutionBridgeClient>()
  private readonly observers=new Map<string,Promise<ExecutionBridgeClient>>()
  private readonly creations=new Map<string,Creation>()

  constructor(private readonly plans:string,private readonly platform:ExecutionOpenSandboxClient,private readonly resources:OpenSandboxResources,
    private readonly unknown:(record:ExecutionDomainRecord)=>void) {}

  async prepare(context:ExecutionControlContext,request:ExecutionControlCreateRequest):Promise<PreparedExecutionDomain> {
    this.assertOpen()
    const prepared=await this.resources.prepare(context,request)
    const expected={...prepared.resources}
    return {resources:expected,releasePreparation:()=>prepared.releasePreparation(),create:async(record,remember,begin)=>{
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
        PrivateExecutionJournal.initialize(this.plans,this.filename(record),plan)
        const stage:OpenSandboxCreationRecord={version:1,domain_id:record.domain_id,owner:{...record.owner},execution_id:record.execution_id,
          commitment_id:record.commitment_id,plan_sha256:this.planHash(plan),phase:'preparing'}
        PrivateExecutionJournal.initialize(this.plans,this.creationFilename(record),stage)
        creation.owned=true
        const journal=new PrivateExecutionJournal<OpenSandboxCreationRecord>(this.plans,this.creationFilename(record),4096)
        begin()
        await prepared.materialize(record,plan)
        journal.write({...stage,phase:'prepared'})
        this.assertOpen()
        if(!context.isCurrent())throw new ExecutionControlError('STALE_INSTANCE')
        journal.write({...stage,phase:'dispatching'})
        creation.attempted=true
        const sandbox=await this.platform.createSandbox({...body,metadata:{'crabot.domain_id':record.domain_id}})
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
    const stage=this.creation(record,plan)
    const settled=this.creationSettled(record,stage)
    if(this.preDispatch(record,stage)) {
      if(!settled)return this.uncertain(record)
      return {...await this.resources.inspectPreparation(record,plan),creation_settled:true}
    }
    const containers=await this.platform.containers(record.domain_id)
    const evidence=await this.resources.inspect(record,plan,containers)
    return {...evidence,creation_settled:settled}
  }

  async stop(record:ExecutionDomainRecord):Promise<ExecutionDomainEvidence> {
    let stage:StopStage='verify_plan'
    try {
      const plan=this.load(record)
      const creation=this.creation(record,plan)
      const preparing=this.preDispatch(record,creation)
      const settled=this.creationSettled(record,creation)
      if(preparing) {
        if(!settled) {
          reportUnsettledStop(record,'observe_preparation')
          return this.uncertain(record)
        }
        stage='reconcile_slot'
        await this.resources.reconcile(record,plan)
        stage='dispose_preparation'
        await this.resources.disposePreparation(record,plan)
      } else {
        stage='reconcile_slot'
        if(settled)await this.resources.reconcile(record,plan)
        stage='delete_sandbox'
        if(record.sandbox_id)await this.platform.deleteSandbox(record.sandbox_id)
        stage='observe_exit'
        const evidence=await this.observe(record)
        if(evidence.state!=='stopped'||!evidence.creation_settled||!evidence.ownership_verified) {
          reportUnsettledStop(record,stage)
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
      reportUnsettledStop(record,stage,error)
      throw error
    }
  }

  async retire(record:ExecutionDomainRecord):Promise<void> {
    if(record.state!=='stopped')throw new ExecutionControlError('NOT_READY')
    let plan:OpenSandboxExecutionPlan
    try{plan=this.load(record)}catch(error){if(record.sandbox_id===null&&(error as NodeJS.ErrnoException).code==='ENOENT')return;throw error}
    this.creation(record,plan)
    await this.resources.retire(record,plan)
    this.creations.delete(record.domain_id)
  }

  async prepareResourceReturn(record:ExecutionDomainRecord):Promise<ExecutionDomainEvidence> {
    if(record.state!=='stopped')throw new ExecutionControlError('NOT_READY')
    const plan=this.load(record),stage=this.creation(record,plan)
    if(!this.creationSettled(record,stage))return this.uncertain(record)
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
  private creationFilename(record:ExecutionDomainRecord):string {
    this.filename(record)
    return 'creation-'+record.domain_id+'.json'
  }
  private planHash(plan:OpenSandboxExecutionPlan):string {return createHash('sha256').update(JSON.stringify(plan)+'\n').digest('hex')}
  private creation(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):OpenSandboxCreationRecord {
    const value=new PrivateExecutionJournal<OpenSandboxCreationRecord>(this.plans,this.creationFilename(record),4096).initial
    if(!value||Object.keys(value).sort().join(',')!=='commitment_id,domain_id,execution_id,owner,phase,plan_sha256,version'
      ||value.version!==1||value.domain_id!==record.domain_id||value.owner?.instance_id!==record.owner.instance_id||value.owner.runtime_id!==record.owner.runtime_id
      ||Object.keys(value.owner).sort().join(',')!=='instance_id,runtime_id'||value.execution_id!==record.execution_id||value.commitment_id!==record.commitment_id
      ||value.plan_sha256!==this.planHash(plan)||!['preparing','prepared','dispatching'].includes(value.phase)
      ||value.phase!=='dispatching'&&record.sandbox_id!==null)throw new ExecutionControlError('OUTCOME_UNKNOWN')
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
