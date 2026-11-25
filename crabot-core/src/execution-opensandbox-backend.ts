import path from 'node:path'
import type { ExecutionControlContext } from './execution-control-dispatch.js'
import type { ExecutionControlCreateRequest, ExecutionControlOutput } from './execution-control-types.js'
import type { ExecutionDomainBackend, PreparedExecutionDomain } from './execution-domain-coordinator.js'
import type { ExecutionDomainEvidence, ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionResourceVector } from './execution-resource-types.js'
import type { OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import { ExecutionBridgeClient } from './execution-bridge-client.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'

export interface PreparedOpenSandboxResources {
  resources:ExecutionResourceVector
  materialize(record:ExecutionDomainRecord):Promise<OpenSandboxExecutionPlan>
}
/** The Linux factory must read actual kernel/engine/storage facts; booleans from a workload are not evidence. */
export interface OpenSandboxResources {
  prepare(context:ExecutionControlContext,request:ExecutionControlCreateRequest):Promise<PreparedOpenSandboxResources>
  inspect(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,containers:ReadonlyArray<unknown>):Promise<ExecutionDomainEvidence>
  bridgeSocket(record:ExecutionDomainRecord):string
  waitBridge(record:ExecutionDomainRecord):Promise<void>
  verifyBridgePeer(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,fd:number):Promise<void>
  dispose(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void>
  retire(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void>
}
interface Creation {attempted:boolean;settled:boolean}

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
    return {resources:expected,create:async(record,remember)=>{
      const creation={attempted:false,settled:false};this.creations.set(record.domain_id,creation)
      const plan=await prepared.materialize(record)
      this.assertPlan(record,plan)
      const actual={memory_bytes:plan.roles.work.memory_bytes+plan.roles.auxiliary.memory_bytes,pids:plan.roles.work.pids+plan.roles.auxiliary.pids}
      if(actual.memory_bytes!==expected.memory_bytes||actual.pids!==expected.pids||plan.workload_uid!==context.uid)throw new ExecutionControlError('NOT_READY')
      const bytes=Buffer.from(JSON.stringify(plan))
      if(bytes.length>65536)throw new ExecutionControlError('NOT_READY')
      PrivateExecutionJournal.initialize(this.plans,this.filename(record),plan)
      this.assertOpen()
      if(!context.isCurrent())throw new ExecutionControlError('STALE_INSTANCE')
      const body=JSON.parse(plan.request_json)
      if(body.metadata!==undefined)throw new ExecutionControlError('NOT_READY')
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
    }}
  }

  async observe(record:ExecutionDomainRecord):Promise<ExecutionDomainEvidence> {
    const plan=this.load(record)
    const containers=await this.platform.containers(record.domain_id)
    const evidence=await this.resources.inspect(record,plan,containers)
    // A stored ID is only written after the original create response completed.
    const creation=this.creations.get(record.domain_id)
    const settled=creation?(!creation.attempted||creation.settled):record.sandbox_id!==null
    return {...evidence,creation_settled:settled}
  }

  async stop(record:ExecutionDomainRecord):Promise<ExecutionDomainEvidence> {
    const plan=this.load(record)
    if(record.sandbox_id)await this.platform.deleteSandbox(record.sandbox_id)
    const evidence=await this.observe(record)
    if(evidence.state==='stopped'&&evidence.creation_settled&&evidence.ownership_verified) {
      // A pending observer must settle before its late connection can be disposed.
      await this.observers.get(record.domain_id)?.catch(()=>{})
      this.bridges.get(record.domain_id)?.close();this.bridges.delete(record.domain_id)
      await this.resources.dispose(record,plan)
      return this.observe(record)
    }
    return evidence
  }

  async retire(record:ExecutionDomainRecord):Promise<void> {
    if(record.state!=='stopped')throw new ExecutionControlError('NOT_READY')
    let plan:OpenSandboxExecutionPlan
    try{plan=this.load(record)}catch(error){if(record.sandbox_id===null&&(error as NodeJS.ErrnoException).code==='ENOENT')return;throw error}
    await this.resources.retire(record,plan)
    this.creations.delete(record.domain_id)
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
