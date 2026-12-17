import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { isExecutionTaskWorkspaceBinding, type WorkerProcessIdentity } from 'crabot-shared'
import { isManagedProviderHostname } from 'crabot-shared/dist/agent-worker-terminal.js'
import { EXECUTION_WORKER_RUNTIME_DIR, isExecutionWorkerRuntimeBinding, type ExecutionWorkerRuntimeBinding } from 'crabot-shared/dist/execution-terminal.js'
import type { ExecutionControlContext } from './execution-control-dispatch.js'
import type { ExecutionControlCreateRequest, ExecutionTaskWorkspaceBinding } from './execution-control-types.js'
import type { ExecutionDomainEvidence, ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionBackendRoleLimit, OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'
import type { OpenSandboxResources, PreparedOpenSandboxResources } from './execution-opensandbox-backend.js'
import { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import { isManagedProviderAddress, managedProviderHosts, MAX_MANAGED_PROVIDER_ADDRESSES, type LinuxExecutionProviderResolver } from './execution-linux-provider-egress.js'
import { LinuxExecutionObserver, linuxExecutionDomainLimit, type LinuxExecutionMount } from './execution-linux-observer.js'
import { controlUuid, ExecutionControlError, profileUsesPrivateWorkerRuntime, profileUsesTaskWorkspace, workspaceGitExecutionPrefix } from './execution-control-protocol.js'
import { LinuxExecutionSlots } from './execution-linux-slots.js'
import { LinuxExecutionEngineMounts } from './execution-linux-engine-mounts.js'
import type { LinuxExecutionManagementNetwork } from './execution-linux-network.js'
import { LinuxExecutionResourceSupervisor } from './execution-linux-resource-supervisor.js'
import type { ExecutionResourceAllocator } from './execution-resource-admission.js'
import type { LinuxExecutionControlBudget } from './execution-managed-core-types.js'
import { executionSystemdDirectory, executionShutdownConfig, executionShutdownDropIn,
  hasExecutionShutdownOrdering } from './execution-systemd-shutdown.js'
import { linuxExecutionWorkspaceAnchorSettled, observeLinuxExecutionTaskWorkspaceForCleanup, observeLinuxExecutionWorkspaceAnchor,
  prepareLinuxExecutionWorkspaceAnchor, verifyLinuxExecutionWorkspaceSource } from './execution-linux-workspace-anchor.js'

type RoleBudget = LinuxExecutionControlBudget
export interface LinuxExecutionProfile {
  work:LinuxExecutionControlBudget
  auxiliary:LinuxExecutionControlBudget
  runtime_bytes:number
}
export interface LinuxExecutionWorkspace {
  path:string
  volume:string
}
export interface LinuxExecutionWorkspaceAccount {
  uid:number
  gid:number
  workspaces:ReadonlyMap<string,LinuxExecutionWorkspace>
  taskWorkspacesRoot?:string
  workerRuntimeRoot?:string
}
export interface LinuxExecutionAccount extends LinuxExecutionWorkspaceAccount {
  parent:ExecutionBackendRoleLimit
}
interface LinuxExecutionInventory {
  account(instance_id:string):LinuxExecutionAccount|LinuxExecutionWorkspaceAccount|undefined
  profile(profile_id:string):LinuxExecutionProfile|undefined
}
interface NativeInspector {
  inspectPeer(fd:number):WorkerProcessIdentity|null
  inspectProcess(pid:number):WorkerProcessIdentity|null
}
interface FixedLinuxInstallation {
  runtime_directory:string
  image:string
  arch:'arm64'|'amd64'
  resolveProvider?:LinuxExecutionProviderResolver
}
const unitProperties = ['Id', 'Job', 'Transient', 'FragmentPath', 'ControlGroup', 'DefaultDependencies',
  'DropInPaths', 'Before', 'Conflicts', 'NeedDaemonReload'] as const
type LinuxUnitFacts = Record<typeof unitProperties[number], string>
interface PreparationScope {pending:number;uncertain:boolean;unstarted?:boolean}
const environment={PATH:'/usr/bin:/bin',LANG:'C',SYSTEMD_COLORS:'0',SYSTEMD_PAGER:'cat'}
const integer=(value:number)=>Number.isSafeInteger(value)&&value>0
class LinuxCommandFailure extends ExecutionControlError {
  readonly outcomeUnknown:boolean
  constructor(error:{code?:string|number|null;killed?:boolean;signal?:string|null}) {
    const known=!error.killed&&!error.signal&&(typeof error.code==='number'||['ENOENT','EACCES','ENOEXEC'].includes(String(error.code)))
    super('NOT_READY');this.outcomeUnknown=!known
  }
}

/** No shell, inherited environment, employee-selected executable or unbounded command output. */
async function command(file:string,args:string[]):Promise<string> {
  return new Promise((resolve,reject)=>execFile(file,args,{env:environment,timeout:5000,maxBuffer:16384,encoding:'utf8'},(error,stdout)=>{
    if(error)reject(new LinuxCommandFailure(error));else resolve(stdout.trim())
  }))
}
async function preparationCommand(scope:PreparationScope,file:string,args:string[]):Promise<string> {
  scope.pending++
  try{return await command(file,args)}
  catch(error){
    if(!(error instanceof LinuxCommandFailure)||error.outcomeUnknown){scope.uncertain=true;throw new ExecutionControlError('OUTCOME_UNKNOWN')}
    throw error
  }
  finally{scope.pending--}
}
function protectedDirectory(directory:string):void {
  if(!path.isAbsolute(directory)||directory==='/'||path.normalize(directory)!==directory||/[\0\r\n:]/.test(directory)||fs.realpathSync(directory)!==directory)throw new ExecutionControlError('NOT_READY')
  for(let current=directory;;current=path.dirname(current)) {
    const info=fs.lstatSync(current)
    if(!info.isDirectory()||info.uid!==0||info.mode&0o022)throw new ExecutionControlError('NOT_READY')
    if(current===path.dirname(current))break
  }
}
function boundedRead(file:string,max=1024*1024,rootConfiguration=false):string {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try {
    const info=fs.fstatSync(fd)
    if(!info.isFile()||rootConfiguration&&(info.uid!==0||info.mode&0o022||info.nlink!==1))throw new ExecutionControlError('NOT_READY')
    const bytes=Buffer.alloc(max+1);let size=0,count=0
    while(size<bytes.length&&(count=fs.readSync(fd,bytes,size,bytes.length-size,null))>0)size+=count
    if(size>max)throw new ExecutionControlError('NOT_READY')
    const value=bytes.subarray(0,size).toString('utf8')
    return rootConfiguration?value:value.trim()
  }finally{fs.closeSync(fd)}
}
function mountFact(directory:string):{device:string;root:string;type:string;options:string[]}|null {
  const decode=(value:string)=>value.replace(/\\(040|011|012|134)/g,(_match,octal)=>String.fromCharCode(parseInt(octal,8)))
  const entries=boundedRead('/proc/self/mountinfo').split('\n').map(line=>{
    const [left,right]=line.split(' - '),a=left.split(' '),b=(right??'').split(' ')
    return {point:decode(a[4]??''),device:a[2],root:decode(a[3]??''),type:b[0],options:[...(a[5]??'').split(','),...(b[2]??'').split(',')]}
  })
  const found=entries.filter(item=>item.point===directory)
  if(found.length>1||found.length===1&&found[0].root!=='/')throw new ExecutionControlError('NOT_READY')
  return found[0]??null
}
function boundedVolume(directory:string,bytes:number,inodes:number):void {
  if(!integer(bytes)||!integer(inodes))throw new ExecutionControlError('NOT_READY')
  const mounted=mountFact(directory),info=fs.statfsSync(directory,{bigint:true})
  if(!mounted)throw new ExecutionControlError('NOT_READY')
  if(mounted.type!=='tmpfs')throw new ExecutionControlError('NOT_READY')
  if(!mounted.options.includes('nodev')||!mounted.options.includes('nosuid')||!mounted.options.includes('rw')
    ||info.blocks<=0n||info.blocks*info.bsize>BigInt(bytes)||info.files<=0n||info.files>BigInt(inodes))throw new ExecutionControlError('NOT_READY')
}
function groupEmpty(role:ExecutionBackendRoleLimit):boolean {
  return boundedRead('/sys/fs/cgroup'+role.cgroup_path+'/cgroup.events',1024).split('\n').includes('populated 0')
}
function present(file:string):boolean {
  try{fs.lstatSync(file);return true}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return false;throw error}
}

/** Internal root inventory only. Storage is explicitly prepared; existing home/data are never migrated here. */
export class LinuxExecutionResources implements OpenSandboxResources {
  private readonly observer:LinuxExecutionObserver
  private readonly reservations=new Set<string>()
  private readonly preparationScopes=new Map<string,PreparationScope>()
  constructor(private readonly installation:FixedLinuxInstallation,private readonly inventory:LinuxExecutionInventory,
    private readonly platform:ExecutionOpenSandboxClient,native:NativeInspector,private readonly slots:LinuxExecutionSlots,
    private readonly supervisor:LinuxExecutionResourceSupervisor,private readonly poolAllocator?:ExecutionResourceAllocator,
    private readonly poolCpu?:{apply():void},
    private readonly engine?:Pick<LinuxExecutionManagementNetwork,'observeEngineMounts'>) {
    this.root();protectedDirectory(installation.runtime_directory)
    if(!slots||!supervisor)throw new ExecutionControlError('NOT_READY')
    if((slots.poolSlots?.().length??0)>0&&(!poolAllocator||!engine))throw new ExecutionControlError('NOT_READY')
    if(!/^sha256:[a-f0-9]{64}$/.test(installation.image)||!['arm64','amd64'].includes(installation.arch))throw new Error('Unqualified fixed workload image')
    if(Buffer.byteLength(path.join(installation.runtime_directory,'0'.repeat(36),'io/channel/control.sock'))>107)throw new Error('Execution socket directory exceeds Linux address limit')
    this.observer=new LinuxExecutionObserver(platform,native,(record,plan,role)=>this.mounts(record,plan,role),(record,plan)=>this.verifyStorage(record,plan),installation.arch)
  }

  async prepare(context:ExecutionControlContext,request:ExecutionControlCreateRequest):Promise<PreparedOpenSandboxResources> {
    this.root()
    const account=this.inventory.account(context.owner.instance_id),profile=this.inventory.profile(request.profile_id)
    if(!account||account.uid!==context.uid||account.uid<1||!Number.isSafeInteger(account.gid)||account.gid<0||!profile)throw new ExecutionControlError('NOT_READY')
    const workspace=account.workspaces.get(request.workspace_id)
    if(!workspace)throw new ExecutionControlError('UNAUTHORIZED')
    const binding=request.task_workspace
    const runtimeBinding=request.worker_runtime
    const readOnly = request.profile_id === 'workspace-git-v1'
    if (readOnly !== request.execution_id.startsWith(workspaceGitExecutionPrefix) || readOnly && !this.engine
      || profileUsesTaskWorkspace(request.profile_id) !== (binding !== undefined)
      || binding && (!isExecutionTaskWorkspaceBinding(binding) || request.workspace_id !== 'default' || !account.taskWorkspacesRoot)) {
      throw new ExecutionControlError('UNAUTHORIZED')
    }
    const privateWorker = profileUsesPrivateWorkerRuntime(request.profile_id)
    if (privateWorker !== (runtimeBinding !== undefined)
      || runtimeBinding && (!binding || !isExecutionWorkerRuntimeBinding(runtimeBinding) || !account.workerRuntimeRoot)) {
      throw new ExecutionControlError('UNAUTHORIZED')
    }
    const providerHostname = request.provider_hostname
    if (request.profile_id === 'worker-codex-v1' && providerHostname === undefined
      || providerHostname !== undefined && (!privateWorker || !isManagedProviderHostname(providerHostname))) {
      throw new ExecutionControlError('UNAUTHORIZED')
    }
    const task = binding && { ...binding }
    const workerRuntime = task && runtimeBinding && { workerId: task.worker_id, binding: { ...runtimeBinding } }
    const anchors = (domain: string) => ({
      task: task && this.taskWorkspaceMount(account, task, this.taskWorkspaceTarget(domain, task), readOnly),
      workerRuntime: workerRuntime && this.workerRuntimeMount(account, domain, workerRuntime.workerId, workerRuntime.binding),
    })
    this.workspace(account,workspace)
    const pool=this.slots.poolSlots?.()??[],parent='parent' in account?account.parent:undefined
    if(pool.length?parent!==undefined:!parent)throw new ExecutionControlError('NOT_READY')
    if(parent)this.role(parent)
    for(const role of [profile.work,profile.auxiliary]) {
      if(![role.memory_bytes,role.nano_cpus,role.pids].every(integer)||parent&&(role.memory_bytes>parent.memory_bytes||role.pids>parent.pids)
        ||role.nano_cpus%10000000!==0)throw new ExecutionControlError('NOT_READY')
    }
    const aggregate={memory_bytes:profile.work.memory_bytes+profile.auxiliary.memory_bytes,nano_cpus:profile.work.nano_cpus+profile.auxiliary.nano_cpus,pids:profile.work.pids+profile.auxiliary.pids}
    if(!Object.values(aggregate).every(integer)||parent&&(aggregate.memory_bytes>parent.memory_bytes||aggregate.pids>parent.pids)
      ||pool.length&&!pool.some(slot=>aggregate.memory_bytes<=slot.baseline.commitment_resources.memory_bytes
        &&aggregate.pids<=slot.baseline.commitment_resources.pids&&aggregate.nano_cpus<=slot.parent.nano_cpus))throw new ExecutionControlError('NOT_READY')
    if(!integer(profile.runtime_bytes)||profile.runtime_bytes>profile.auxiliary.memory_bytes)throw new ExecutionControlError('NOT_READY')
    // Capture trusted values before waiting for admission, rather than consulting a mutable caller later.
    const work={...profile.work},auxiliary={...profile.auxiliary},owner={...context.owner},execution=request.execution_id,uid=account.uid,gid=account.gid
    const captured={...profile,work,auxiliary},selected={...workspace},permanent=parent&&{...parent}
    let provider: { addresses: readonly string[]; hosts: string; filename: string } | undefined
    if (providerHostname !== undefined) {
      if (!this.installation.resolveProvider) throw new ExecutionControlError('NOT_READY')
      const current = () => {
        this.root()
        if (!context.isCurrent()) throw new ExecutionControlError('STALE_INSTANCE')
      }
      current()
      const addresses = [...await this.installation.resolveProvider(providerHostname, current)]
      current()
      if (!addresses.length || addresses.length > MAX_MANAGED_PROVIDER_ADDRESSES || new Set(addresses).size !== addresses.length
        || !addresses.every(isManagedProviderAddress)) throw new ExecutionControlError('NOT_READY')
      const hosts = managedProviderHosts(providerHostname, addresses)
      provider = { addresses, hosts, filename: 'provider-hosts.' + createHash('sha256').update(hosts).digest('hex') }
    }
    if(this.slots.persistenceBlocked||this.supervisor.persistenceBlocked)throw new ExecutionControlError('SERVICE_UNAVAILABLE')
    const slot=permanent&&this.slots.snapshot().slots.find(value=>value.instance_id===owner.instance_id&&value.lease===null&&!this.reservations.has(value.baseline_id))
    if(permanent) {
      if(!slot)throw new ExecutionControlError('CAPACITY_WAIT')
      if(path.dirname(slot.parent.cgroup_path)!==permanent.cgroup_path||slot.parent.memory_bytes+aggregate.memory_bytes>permanent.memory_bytes
        ||slot.parent.pids+aggregate.pids>permanent.pids||aggregate.nano_cpus>slot.parent.nano_cpus)throw new ExecutionControlError('NOT_READY')
      this.reservations.add(slot.baseline_id)
    }
    let released=false
    const anchorTargets = new Set<string>()
    const current=(record:ExecutionDomainRecord)=>{
      this.root()
      if(released||slot&&!this.reservations.has(slot.baseline_id))throw new ExecutionControlError('NOT_READY')
      if(record.owner.instance_id!==owner.instance_id||record.owner.runtime_id!==owner.runtime_id||record.execution_id!==execution
        ||!controlUuid(record.domain_id)||!context.isCurrent())throw new ExecutionControlError('STALE_INSTANCE')
      return slot??this.slots.poolAllocation(record)
    }
    const originalSlot=(record:ExecutionDomainRecord)=>{
      const assigned=current(record)
      if(slot)return assigned
      const fixed=pool.find(value=>value.baseline.baseline_id===assigned.baseline_id)
      if(!fixed||aggregate.memory_bytes>fixed.baseline.commitment_resources.memory_bytes||aggregate.pids>fixed.baseline.commitment_resources.pids
        ||aggregate.nano_cpus>fixed.parent.nano_cpus)throw new ExecutionControlError('NOT_READY')
      return assigned
    }
    const scope:PreparationScope={pending:0,uncertain:false}
    const allocator:ExecutionResourceAllocator|undefined=pool.length?{reserve:(requestedOwner,requestedExecution,resources)=>{
        this.root()
        if(released||!context.isCurrent())throw new ExecutionControlError('STALE_INSTANCE')
        if(requestedOwner.instance_id!==owner.instance_id||requestedOwner.runtime_id!==owner.runtime_id||requestedExecution!==execution
          ||resources.memory_bytes!==aggregate.memory_bytes||resources.pids!==aggregate.pids)throw new ExecutionControlError('UNAUTHORIZED')
        return this.poolAllocator!.reserve({...owner},execution,{...resources})
      }}:undefined
    return {resources:{memory_bytes:work.memory_bytes+auxiliary.memory_bytes,pids:work.pids+auxiliary.pids},...(allocator?{allocator}:{}),
      preparationSettled:()=>scope.pending===0&&!scope.uncertain&&[...anchorTargets].every(linuxExecutionWorkspaceAnchorSettled),
      releasePreparation:()=>{if(!released){released=true;if(slot)this.reservations.delete(slot.baseline_id)}},plan:record=>{
      const slot=originalSlot(record)
      this.workspace(account,selected);if(permanent)this.role(permanent)
      const domain=this.directory(record)
      const { task: taskMount, workerRuntime: runtimeMount } = anchors(domain)
      for (const anchor of [taskMount, runtimeMount]) {
        if (!anchor) continue
        // The per-domain target is created only in materialize, after the plan is persisted.
        verifyLinuxExecutionWorkspaceSource({ ...anchor, target: domain }, () => current(record))
        anchorTargets.add(anchor.target)
      }
      const io=path.join(domain,'io'),runtime=path.join(domain,'runtime')
      const unit=slot.parent.parent.slice(0,-6)+'-'+record.domain_id.replace(/-/g,'')
      const domainGroup=slot.parent.cgroup_path+'/'+unit+'.slice'
      const role=(name:'work'|'auxiliary',budget:RoleBudget):ExecutionBackendRoleLimit=>({...budget,parent:unit+'-'+name+'.slice',cgroup_path:domainGroup+'/'+unit+'-'+name+'.slice'})
      const token=randomBytes(32).toString('hex'),execdToken=randomBytes(32).toString('hex')
      const volume=(name:string,source:string,mountPath:string,readOnly=false)=>({name,host:{path:source},mountPath,readOnly})
      const body={image:{uri:this.installation.image},platform:{os:'linux',arch:this.installation.arch},
        resourceLimits:{memory:String(work.memory_bytes),cpu:String(work.nano_cpus/1000000000)},
        entrypoint:['/opt/crabot-runtime/bin/node','/opt/crabot-runtime/bridge/execution-bridge-main.js'],
        networkPolicy:{defaultAction:'deny',egress:provider?.addresses.map(target=>({action:'allow',target,ports:[443]}))??[] },
        env:{HOME:'/var/empty',PATH:'/opt/crabot-runtime/bin:/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8',EXECD_INIT:'1',EXECD_ENVS:'/tmp/crabot-execd.env',
          EXECD_ACCESS_TOKEN:execdToken,CRABOT_EXECD_TOKEN:execdToken,CRABOT_DOMAIN_ID:record.domain_id,CRABOT_BRIDGE_TOKEN:token,CRABOT_WORKLOAD_UID:String(uid),CRABOT_WORKLOAD_GID:String(gid)},
        volumes:[volume('workspace',taskMount?.target ?? selected.path,'/workspace',readOnly),volume('bridge',path.join(io,'channel'),'/run/crabot-bridge'),
          volume('passwd',path.join(io,'passwd'),'/etc/passwd',true),volume('group',path.join(io,'group'),'/etc/group',true),volume('runtime',runtime,'/opt/opensandbox'),
          ...(runtimeMount ? [volume('worker-runtime',runtimeMount.target,EXECUTION_WORKER_RUNTIME_DIR)] : []),
          ...(provider ? [volume('provider-hosts',path.join(io,provider.filename),'/etc/hosts',true)] : [])]}
      return {version:1,domain_id:record.domain_id,owner,execution_id:record.execution_id,commitment_id:record.commitment_id,request_json:JSON.stringify(body),
        workload_uid:uid,workload_gid:gid,roles:{work:role('work',work),auxiliary:role('auxiliary',auxiliary)}}
    },materialize:async(record,plan)=>{
      const slot=originalSlot(record)
      this.workspace(account,selected);if(permanent)this.role(permanent)
      if(path.dirname(linuxExecutionDomainLimit(plan).cgroup_path)!==slot.parent.cgroup_path)throw new ExecutionControlError('UNAUTHORIZED')
      const claimed=this.slots.claim(record,slot.baseline_id)
      if(!claimed)throw new ExecutionControlError('CAPACITY_WAIT')
      this.preparationScopes.set(record.domain_id,scope)
      scope.pending++
      scope.unstarted=true
      try {
        if(pool.length)this.role(claimed.parent)
        scope.unstarted=false
        const result=await this.supervisor.run(record,'activate')
        if(result.state!=='active')throw new ExecutionControlError('OUTCOME_UNKNOWN')
      }catch(error){
        if(error instanceof ExecutionControlError&&error.code==='CAPACITY_WAIT')scope.unstarted=true
        else if(!scope.unstarted)scope.uncertain=true
        throw error
      }
      finally{scope.pending--}
      current(record)
      if(this.poolCpu){this.poolCpu.apply();current(record)}
      const domain=this.directory(record),io=path.join(domain,'io'),runtime=path.join(domain,'runtime')
      fs.mkdirSync(domain,{mode:0o700})
      await this.createRole(linuxExecutionDomainLimit(plan),scope)
      await this.createRole(plan.roles.work,scope);await this.createRole(plan.roles.auxiliary,scope)
      fs.mkdirSync(io,{mode:0o700});fs.mkdirSync(runtime,{mode:0o700})
      await this.mountTmpfs(io,1048576,128,true,scope)
      await this.mountTmpfs(runtime,captured.runtime_bytes,2048,false,scope)
      fs.mkdirSync(path.join(io,'channel'),{mode:0o700});fs.chownSync(path.join(io,'channel'),uid,gid)
      fs.writeFileSync(path.join(io,'passwd'),'root:x:0:0:root:/var/empty:/bin/false\ncrabot:x:'+uid+':'+gid+':Crabot:/workspace:/bin/bash\n',{mode:0o444,flag:'wx'})
      fs.writeFileSync(path.join(io,'group'),'root:x:0:\ncrabot:x:'+gid+':\n',{mode:0o444,flag:'wx'})
      for(const name of ['passwd','group'])fs.chmodSync(path.join(io,name),0o444)
      if (provider) {
        const hosts=path.join(io,provider.filename)
        fs.writeFileSync(hosts,provider.hosts,{mode:0o444,flag:'wx'})
        fs.chmodSync(hosts,0o444)
      }
      // Docker distributes fixed execd into the bounded root-owned runtime before any business input.
      fs.chmodSync(runtime,0o755)
      const { task: taskMount, workerRuntime: runtimeMount } = anchors(domain)
      for (const anchor of [taskMount, runtimeMount]) {
        if (!anchor) continue
        current(record)
        fs.mkdirSync(anchor.target, { mode: 0o700 })
        await prepareLinuxExecutionWorkspaceAnchor(anchor, () => current(record), pool.length ? 'system' : 'user')
      }
      if(!this.engine)this.verifyStorage(record,plan)
      await this.assertPreparationIdle(plan)
      if(this.engine)this.verifyStorage(record,plan)
    }}
  }

  async inspect(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,containers:ReadonlyArray<unknown>) {
    this.root()
    this.originalSlot(record,plan)
    if(this.roles(plan).every(role=>this.unitCollected(role))) {
      if(containers.length!==0)throw new ExecutionControlError('OUTCOME_UNKNOWN')
      return this.stoppedEvidence(record)
    }
    await this.verifyActiveRoles(record,plan)
    const evidence=await this.observer.inspect(record,plan,containers)
    return {...evidence,resources_reclaimed:false,resource_floor:null}
  }
  async verifySandboxObjects(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<unknown[]> {
    this.root()
    this.originalSlot(record,plan)
    if(record.sandbox_id===null)throw new ExecutionControlError('OUTCOME_UNKNOWN')
    const objects=await this.platform.sandboxContainers(record.sandbox_id)
    const byDomain=await this.platform.containers(record.domain_id)
    const ids=(values:unknown[])=>values.map(value=>(value as {Id:string}).Id).sort()
    if(JSON.stringify(ids(objects))!==JSON.stringify(ids(byDomain)))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    if(objects.length)await this.verifyActiveRoles(record,plan)
    return this.observer.verifySandboxObjects(record,plan,objects)
  }
  async inspectPreparation(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,verifiedRollbackSandboxId?:string) {
    this.root()
    this.originalSlot(record,plan)
    if(record.sandbox_id!==(verifiedRollbackSandboxId??null)||verifiedRollbackSandboxId!==undefined&&!record.stop_requested)
      throw new ExecutionControlError('OUTCOME_UNKNOWN')
    await this.assertPreparationIdle(plan)
    if(this.roles(plan).every(role=>this.unitCollected(role)))return this.stoppedEvidence(record)
    const evidence=this.observer.inspectPreparation(record,plan,verifiedRollbackSandboxId)
    return {...evidence,resources_reclaimed:false,resource_floor:null}
  }
  async disposePreparation(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,verifiedRollbackSandboxId?:string):Promise<void> {
    const evidence=await this.inspectPreparation(record,plan,verifiedRollbackSandboxId)
    if(evidence.state!=='stopped'||!evidence.ownership_verified)throw new ExecutionControlError('OUTCOME_UNKNOWN')
    await this.disposeTemporaryVolumes(record,plan)
  }
  bridgeSocket(record:ExecutionDomainRecord):string {return path.join(this.directory(record),'io/channel/control.sock')}
  async waitBridge(record:ExecutionDomainRecord):Promise<void> {
    const target=this.bridgeSocket(record),deadline=Date.now()+10000
    while(Date.now()<deadline) {
      try {
        const info=fs.lstatSync(target)
        if(!info.isSocket()||info.mode&0o077)throw new ExecutionControlError('NOT_READY')
        return
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error}
      await new Promise(resolve=>setTimeout(resolve,50))
    }
    throw new ExecutionControlError('NOT_READY')
  }
  async verifyBridgePeer(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,fd:number):Promise<void> {
    if(this.engine)this.verifyStorage(record,plan)
    this.observer.verifyBridgePeer(record,plan,fd)
  }

  private inspectMounts(inspect:(view:LinuxExecutionEngineMounts)=>void, failure:'NOT_READY'|'OUTCOME_UNKNOWN'='OUTCOME_UNKNOWN'):void {
    if(!this.engine)return
    try {
      this.engine.observeEngineMounts(pid=>inspect(new LinuxExecutionEngineMounts(pid,
        boundedRead('/proc/self/mountinfo'),boundedRead('/proc/'+pid+'/mountinfo'))))
    } catch { throw new ExecutionControlError(failure) }
  }

  assertDomainRemoved(record:ExecutionDomainRecord):void {
    if(!this.engine)return
    const directory=this.directory(record)
    this.inspectMounts(view=>view.removed(directory))
  }

  async dispose(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void> {
    this.root()
    this.originalSlot(record,plan)
    if(this.roles(plan).every(role=>this.unitCollected(role))){await this.stoppedEvidence(record);return this.disposeTemporaryVolumes(record,plan)}
    // Recheck the complete domain tree before touching ephemeral mounts. Never remove a workspace or an unrelated scope.
    if(!groupEmpty(plan.roles.work)||!groupEmpty(plan.roles.auxiliary)||!groupEmpty(linuxExecutionDomainLimit(plan)))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    await this.disposeTemporaryVolumes(record,plan)
  }
  private async disposeTemporaryVolumes(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void> {
    const directory=this.directory(record)
    if(!present(directory))return this.assertDomainRemoved(record)
    protectedDirectory(directory)
    const anchors = [this.workerRuntimeBinding(record, plan), this.taskWorkspaceBinding(record, plan)]
    for (const anchor of anchors) {
      if (!anchor || !present(anchor.target)) continue
      if (observeLinuxExecutionTaskWorkspaceForCleanup(anchor.target, anchor.binding)) {
        this.inspectMounts(view=>view.workspace(anchor.target, anchor.readOnly))
        await preparationCommand(this.preparationScope(record), '/usr/bin/umount', ['--', anchor.target])
      }
      this.inspectMounts(view=>view.unmounted(anchor.target))
      fs.rmdirSync(anchor.target)
    }
    for(const [name,bytes,inodes] of [['runtime',this.runtimeBytes(plan),2048],['io',1048576,128]] as const) {
      const target=path.join(directory,name)
      if(!fs.existsSync(target))continue
      protectedDirectory(target)
      if(mountFact(target)) {
        boundedVolume(target,bytes,inodes)
        this.inspectMounts(view=>view.volume(target,bytes,inodes,name==='io'))
        const scope=this.preparationScope(record)
        await preparationCommand(scope,'/usr/bin/umount',['--',target])
      }
      this.inspectMounts(view=>view.unmounted(target))
      fs.rmdirSync(target)
    }
    this.inspectMounts(view=>view.unmounted(directory))
    fs.rmdirSync(directory)
    this.assertDomainRemoved(record)
    // The fixed slot remains charged while its task units are retired and C is sealed.
  }

  async reclaim(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<ExecutionDomainEvidence> {
    this.root()
    const slot=this.originalSlot(record,plan),scope=this.preparationScope(record)
    if(!record.stop_requested||!['stopping','unknown','stopped'].includes(record.state)||scope.pending!==0||scope.uncertain
      ||present(this.directory(record)))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    this.assertDomainRemoved(record)
    const previous=await this.supervisor.reconcile(record)
    if(!previous&&slot.lease!.state==='unknown')throw new ExecutionControlError('OUTCOME_UNKNOWN')
    if(previous)scope.unstarted=false
    await this.collectRoles(plan,scope)
    const actual=await this.stoppedEvidence(record)
    this.slots.reclaim(record,slot.lease!.lease_id)
    if(!actual.resource_floor){await this.supervisor.run(record,'reclaim');scope.unstarted=false}
    const evidence=await this.stoppedEvidence(record)
    this.assertDomainRemoved(record)
    if(evidence.resource_floor)this.slots.seal(record,evidence.resource_floor)
    return evidence
  }

  async reconcile(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void> {
    this.originalSlot(record,plan)
    const result=await this.supervisor.reconcile(record)
    const scope=this.preparationScopes.get(record.domain_id)
    if(result&&scope)scope.unstarted=false
  }

  async retire(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void> {
    this.root()
    if(record.state!=='stopped'||plan.domain_id!==record.domain_id||plan.owner.instance_id!==record.owner.instance_id||plan.owner.runtime_id!==record.owner.runtime_id
      ||plan.execution_id!==record.execution_id||plan.commitment_id!==record.commitment_id)throw new ExecutionControlError('NOT_READY')
    const slot=this.slots.lookup(record)
    if(!slot)return
    this.originalSlot(record,plan)
    this.assertDomainRemoved(record)
    if(!this.roles(plan).every(role=>this.unitCollected(role)&&!present(path.dirname(executionShutdownDropIn(role.parent)))))
      throw new ExecutionControlError('OUTCOME_UNKNOWN')
    await this.supervisor.reconcile(record)
    let actual=await this.waitForReusableFloor(record)
    if(!actual.reusable) {
      this.slots.reclaim(record,slot.lease!.lease_id)
      try { await this.supervisor.run(record,'reclaim') }
      catch(error) {
        if(!(error instanceof ExecutionControlError)||error.code!=='CAPACITY_WAIT')throw error
        await this.supervisor.reconcile(record)
      }
      actual=await this.waitForReusableFloor(record)
    }
    this.assertDomainRemoved(record)
    if(slot.lease!.state==='unknown')this.slots.reclaim(record,slot.lease!.lease_id)
    this.slots.seal(record,actual.floor)
    if(!actual.reusable)throw new ExecutionControlError('OUTCOME_UNKNOWN')
    this.slots.complete(record,slot.lease!.lease_id)
    this.preparationScopes.delete(record.domain_id)
  }

  /** Checks only the old domain. The shared parent may already belong to another renter. */
  async assertRetired(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan|null):Promise<void> {
    const roles=plan?this.roles(plan):[]
    if(plan&&(plan.domain_id!==record.domain_id||plan.owner.instance_id!==record.owner.instance_id||plan.owner.runtime_id!==record.owner.runtime_id
      ||plan.execution_id!==record.execution_id||plan.commitment_id!==record.commitment_id))throw new ExecutionControlError('NOT_READY')
    const current=()=>{
      this.root()
      const scope=this.preparationScopes.get(record.domain_id)
      if(record.state!=='stopped'||this.slots.persistenceBlocked||this.supervisor.persistenceBlocked||this.slots.lookup(record)
        ||scope&&(scope.pending!==0||scope.uncertain)||present(this.directory(record))
        ||roles.some(role=>!this.unitCollected(role)||present(path.dirname(executionShutdownDropIn(role.parent)))))throw new ExecutionControlError('OUTCOME_UNKNOWN')
      this.assertDomainRemoved(record)
    }
    current()
    await this.supervisor.assertRetired(record)
    current()
    if(roles.length) {
      const facts=await this.unitFacts(roles)
      current()
      if([...facts.values()].some(value=>value.Job!==''||value.ControlGroup!==''||value.FragmentPath!==''||value.DropInPaths!==''))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    }
  }

  /** Retire only settled in-memory preparation bookkeeping after Root consumed its original metadata. */
  forgetRetired(record:ExecutionDomainRecord):void {
    this.root()
    const scope=this.preparationScopes.get(record.domain_id)
    if(record.state!=='stopped'||this.slots.persistenceBlocked||this.supervisor.persistenceBlocked||this.slots.lookup(record)
      ||scope&&(scope.pending!==0||scope.uncertain)||present(this.directory(record)))throw new ExecutionControlError('NOT_READY')
    this.preparationScopes.delete(record.domain_id)
  }

  private async waitForReusableFloor(record:ExecutionDomainRecord) {
    const deadline=performance.now()+1500
    let proof=await this.supervisor.verifyFloor(record)
    while(!proof.reusable&&performance.now()<deadline) {
      await new Promise<void>(resolve=>setTimeout(resolve,100))
      proof=await this.supervisor.verifyFloor(record)
    }
    return proof
  }

  private roles(plan:OpenSandboxExecutionPlan):ExecutionBackendRoleLimit[] {return [plan.roles.work,plan.roles.auxiliary,linuxExecutionDomainLimit(plan)]}
  private async verifyActiveRoles(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):Promise<void> {
    await this.supervisor.verifyActive(record)
    const roles=[linuxExecutionDomainLimit(plan),plan.roles.work,plan.roles.auxiliary],facts=await this.unitFacts(roles)
    for(const role of roles)this.transientUnit(role,facts.get(role.parent)!)
  }
  private async collectRoles(plan:OpenSandboxExecutionPlan,scope:PreparationScope):Promise<void> {
    const roles=this.roles(plan)
    const affected=roles.map(role=>{
      const config=executionShutdownDropIn(role.parent)
      return {role,config,pending:!this.unitCollected(role),configured:present(path.dirname(config))}
    }).filter(item=>item.pending||item.configured)
    if(affected.length===0)return
    const facts=await this.unitFacts(affected.map(item=>item.role))
    for(const {role,pending} of affected) {
      const actual=facts.get(role.parent)!
      if(actual.Job!=='')throw new ExecutionControlError('OUTCOME_UNKNOWN')
      if(pending) {
        this.transientUnit(role,actual)
        if(present('/sys/fs/cgroup'+role.cgroup_path)&&!groupEmpty(role))throw new ExecutionControlError('OUTCOME_UNKNOWN')
      } else this.readShutdownConfig(role, true)
    }
    for(const {role,pending} of affected)if(pending)await preparationCommand(scope,'/usr/bin/systemctl',['stop',role.parent])
    const deadline=Date.now()+5000
    while(!roles.every(role=>this.unitCollected(role))) {
      if(Date.now()>=deadline)throw new ExecutionControlError('OUTCOME_UNKNOWN')
      await new Promise(resolve=>setTimeout(resolve,50))
    }
    for(const {role,config,configured} of affected) {
      if(!configured)continue
      if(this.readShutdownConfig(role,true))fs.unlinkSync(config)
      fs.rmdirSync(path.dirname(config))
    }
  }

  private originalSlot(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan) {
    if(plan.domain_id!==record.domain_id||plan.owner.instance_id!==record.owner.instance_id||plan.owner.runtime_id!==record.owner.runtime_id
      ||plan.execution_id!==record.execution_id||plan.commitment_id!==record.commitment_id)throw new ExecutionControlError('NOT_READY')
    const slot=this.slots.lookup(record)
    if(!slot||path.dirname(linuxExecutionDomainLimit(plan).cgroup_path)!==slot.parent.cgroup_path)throw new ExecutionControlError('OUTCOME_UNKNOWN')
    return slot
  }
  private preparationScope(record:ExecutionDomainRecord):PreparationScope {
    let scope=this.preparationScopes.get(record.domain_id)
    if(!scope){scope={pending:0,uncertain:false};this.preparationScopes.set(record.domain_id,scope)}
    return scope
  }
  private async stoppedEvidence(record:ExecutionDomainRecord):Promise<ExecutionDomainEvidence> {
    const scope=this.preparationScopes.get(record.domain_id)
    if(scope&&(scope.pending!==0||scope.uncertain))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    let floor=null
    if(scope?.unstarted)await this.supervisor.verifyUnstarted(record)
    else floor=(await this.supervisor.verifyStopped(record)).floor
    return {domain_id:record.domain_id,owner:{...record.owner},execution_id:record.execution_id,commitment_id:record.commitment_id,sandbox_id:record.sandbox_id,
      state:'stopped',creation_settled:false,ownership_verified:true,isolation_verified:false,resource_limits_verified:false,
      resources_reclaimed:floor!==null,resource_floor:floor}
  }

  private directory(record:ExecutionDomainRecord):string {
    if(!controlUuid(record.domain_id))throw new ExecutionControlError('UNAUTHORIZED')
    protectedDirectory(this.installation.runtime_directory)
    return path.join(this.installation.runtime_directory,record.domain_id)
  }
  private async createRole(role:ExecutionBackendRoleLimit,scope:PreparationScope):Promise<void> {
    const unit=role.parent
    if(![role.memory_bytes,role.nano_cpus,role.pids].every(integer)||role.nano_cpus%1000!==0)throw new ExecutionControlError('NOT_READY')
    const config=executionShutdownDropIn(unit)
    const locations=['/etc/systemd/system',executionSystemdDirectory,'/run/systemd/transient',
      '/usr/local/lib/systemd/system','/usr/lib/systemd/system','/lib/systemd/system']
    try {
      protectedDirectory(executionSystemdDirectory)
      if(!this.unitCollected(role)||locations.some(directory=>present(path.join(directory,unit))||present(path.join(directory,unit+'.d'))))
        throw new ExecutionControlError('OUTCOME_UNKNOWN')
      fs.mkdirSync(path.dirname(config),{mode:0o700})
      fs.writeFileSync(config,executionShutdownConfig,{flag:'wx',mode:0o600})
    } catch(error) {scope.uncertain=true;throw error}
    const properties=[['DefaultDependencies','b','false'],['MemoryAccounting','b','true'],['CPUAccounting','b','true'],['TasksAccounting','b','true'],
      ['MemoryMax','t',String(role.memory_bytes)],['MemorySwapMax','t','0'],['TasksMax','t',String(role.pids)],['CPUWeight','t','100'],
      ['CPUQuotaPerSecUSec','t',String(role.nano_cpus/1000)],['CPUQuotaPeriodUSec','t','100000'],['StopWhenUnneeded','b','false'],['CollectMode','s','inactive-or-failed']]
    await preparationCommand(scope,'/usr/bin/busctl',['--system','call','org.freedesktop.systemd1','/org/freedesktop/systemd1','org.freedesktop.systemd1.Manager',
      'StartTransientUnit','ssa(sv)a(sa(sv))',unit,'fail',String(properties.length),...properties.flat(),'0'])
    // StartTransientUnit queues a job; wait for the original unit before accepting its readback.
    await preparationCommand(scope,'/usr/bin/systemctl',['start',unit])
    this.transientUnit(role,(await this.unitFacts([role])).get(unit)!,true)
    this.role(role)
  }
  private async assertPreparationIdle(plan:OpenSandboxExecutionPlan):Promise<void> {
    const roles=[linuxExecutionDomainLimit(plan),plan.roles.work,plan.roles.auxiliary],facts=await this.unitFacts(roles)
    for(const role of roles) {
      const actual=facts.get(role.parent)!
      if(actual.Job!=='')throw new ExecutionControlError('OUTCOME_UNKNOWN')
      if(present('/sys/fs/cgroup'+role.cgroup_path)||present(this.unitFragment(role)))this.transientUnit(role,actual)
    }
  }
  private async unitFacts(roles:ReadonlyArray<ExecutionBackendRoleLimit>):Promise<Map<string,LinuxUnitFacts>> {
    const expected=new Set(roles.map(role=>role.parent)),facts=new Map<string,LinuxUnitFacts>()
    if(roles.length<1||roles.length>3||expected.size!==roles.length)throw new ExecutionControlError('NOT_READY')
    const output=await command('/usr/bin/systemctl',['show',...unitProperties.map(key=>'--property='+key),...expected])
    for(const block of output.split(/\n\s*\n/)) {
      const lines=block.split('\n'),value=Object.fromEntries(lines.map(line=>{const at=line.indexOf('=');return [line.slice(0,at),line.slice(at+1)]})) as unknown as LinuxUnitFacts
      if(lines.length!==unitProperties.length||Object.keys(value).length!==unitProperties.length
        ||!unitProperties.every(key=>Object.prototype.hasOwnProperty.call(value,key))||!expected.delete(value.Id))throw new ExecutionControlError('OUTCOME_UNKNOWN')
      facts.set(value.Id,value)
    }
    if(expected.size!==0)throw new ExecutionControlError('OUTCOME_UNKNOWN')
    return facts
  }
  private unitFragment(role:ExecutionBackendRoleLimit):string {return '/run/systemd/transient/'+role.parent}
  private unitCollected(role:ExecutionBackendRoleLimit):boolean {
    return !present('/sys/fs/cgroup'+role.cgroup_path)&&!present(this.unitFragment(role))&&!present(this.unitFragment(role)+'.d')
      &&!present('/run/systemd/system.control/'+role.parent+'.d')
  }
  private readShutdownConfig(role:ExecutionBackendRoleLimit, allowEmpty=false):boolean {
    const config=executionShutdownDropIn(role.parent), directory=path.dirname(config)
    if(!present(directory))return false
    try {
      protectedDirectory(directory)
      const names=fs.readdirSync(directory)
      if(allowEmpty&&names.length===0)return false
      if(names.length!==1||names[0]!==path.basename(config)
        ||boundedRead(config,Buffer.byteLength(executionShutdownConfig),true)!==executionShutdownConfig)
        throw new ExecutionControlError('OUTCOME_UNKNOWN')
      return true
    } catch {throw new ExecutionControlError('OUTCOME_UNKNOWN')}
  }
  private transientUnit(role:ExecutionBackendRoleLimit,facts:LinuxUnitFacts,requireShutdown=false):void {
    const fragment=this.unitFragment(role),groupExists=present('/sys/fs/cgroup'+role.cgroup_path)
    if(facts.Id!==role.parent||facts.Job!==''||facts.Transient!=='yes'||facts.FragmentPath!==fragment
      ||facts.ControlGroup!==role.cgroup_path&&(groupExists||facts.ControlGroup!=='')||present('/run/systemd/system.control/'+role.parent+'.d'))throw new ExecutionControlError('OUTCOME_UNKNOWN')
    protectedDirectory(path.dirname(fragment))
    const info=fs.lstatSync(fragment)
    if(!info.isFile()||info.uid!==0||info.mode&0o022||info.nlink!==1||info.size>16384)throw new ExecutionControlError('OUTCOME_UNKNOWN')
    const configured=this.readShutdownConfig(role)
    if((requireShutdown||configured||facts.DropInPaths!=='')&&(!configured
      ||facts.DropInPaths!==executionShutdownDropIn(role.parent)||facts.NeedDaemonReload!=='no'
      ||!hasExecutionShutdownOrdering(facts.DefaultDependencies,facts.Before,facts.Conflicts)))
      throw new ExecutionControlError('OUTCOME_UNKNOWN')
  }
  private role(role:ExecutionBackendRoleLimit):void {
    if(!/^[A-Za-z0-9_-]+\.slice$/.test(role.parent)||!path.isAbsolute(role.cgroup_path)||path.normalize(role.cgroup_path)!==role.cgroup_path||role.cgroup_path==='/')throw new ExecutionControlError('NOT_READY')
    const directory='/sys/fs/cgroup'+role.cgroup_path
    protectedDirectory(directory)
    if(boundedRead(directory+'/memory.max',128)!==String(role.memory_bytes)||boundedRead(directory+'/memory.swap.max',128)!=='0'
      ||boundedRead(directory+'/pids.max',128)!==String(role.pids))throw new ExecutionControlError('NOT_READY')
    const cpu=boundedRead(directory+'/cpu.max',128).split(' ')
    if(cpu.length!==2||!cpu.every(value=>/^[1-9][0-9]*$/.test(value))||BigInt(cpu[0])*1000000000n!==BigInt(role.nano_cpus)*BigInt(cpu[1]))throw new ExecutionControlError('NOT_READY')
  }
  private async mountTmpfs(directory:string,bytes:number,inodes:number,noexec:boolean,scope:PreparationScope):Promise<void> {
    await preparationCommand(scope,'/usr/bin/mount',['-t','tmpfs','-o','size='+bytes+',nr_inodes='+inodes+',mode=0700,nodev,nosuid'+(noexec?',noexec':''),'tmpfs',directory])
    protectedDirectory(directory);boundedVolume(directory,bytes,inodes)
  }
  private workspace(account:LinuxExecutionWorkspaceAccount,workspace:LinuxExecutionWorkspace):void {
    protectedDirectory(workspace.volume)
    if(!workspace.path.startsWith(workspace.volume+'/')||fs.realpathSync(workspace.path)!==workspace.path)throw new ExecutionControlError('NOT_READY')
    protectedDirectory(path.dirname(workspace.path))
    const info=fs.lstatSync(workspace.path)
    if(!info.isDirectory()||info.uid!==account.uid||info.gid!==account.gid||info.mode&0o077)throw new ExecutionControlError('NOT_READY')
  }
  private mounts(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,role:'work'|'auxiliary'):LinuxExecutionMount[] {
    const directory=this.directory(record),request=JSON.parse(plan.request_json)
    const volumes=request.volumes
    const readOnly = record.execution_id.startsWith(workspaceGitExecutionPrefix)
    if (readOnly && !this.taskWorkspaceBinding(record, plan, volumes)) throw new ExecutionControlError('NOT_READY')
    const runtime = this.workerRuntimeBinding(record, plan)
    const provider = this.providerHostsBinding(directory, request, runtime !== undefined)
    const volumeCount = 5 + Number(runtime !== undefined) + Number(provider !== undefined)
    if(!Array.isArray(volumes)||volumes.length!==volumeCount)throw new ExecutionControlError('NOT_READY')
    const expected=new Map([['/run/crabot-bridge',path.join(directory,'io/channel')],['/etc/passwd',path.join(directory,'io/passwd')],
      ['/etc/group',path.join(directory,'io/group')],['/opt/opensandbox',path.join(directory,'runtime')]])
    if(runtime)expected.set(EXECUTION_WORKER_RUNTIME_DIR,runtime.target)
    if(provider)expected.set('/etc/hosts',provider.source)
    const result:LinuxExecutionMount[]=[],seen=new Set<string>()
    for(const item of volumes) {
      if(!item||typeof item.mountPath!=='string'||typeof item.host?.path!=='string'||typeof item.readOnly!=='boolean'||seen.has(item.mountPath))throw new ExecutionControlError('NOT_READY')
      seen.add(item.mountPath)
      if(item.mountPath!=='/workspace'&&expected.get(item.mountPath)!==item.host.path
        ||item.mountPath==='/workspace'&&item.readOnly!==readOnly
        ||item.mountPath===EXECUTION_WORKER_RUNTIME_DIR&&item.readOnly||item.mountPath==='/etc/hosts'&&!item.readOnly)throw new ExecutionControlError('NOT_READY')
      if(role==='work'||item.mountPath==='/opt/opensandbox')result.push({source:item.host.path,destination:item.mountPath,writable:!item.readOnly})
    }
    return result
  }
  private taskWorkspaceTarget(domain: string, binding: ExecutionTaskWorkspaceBinding): string {
    return path.join(domain, ['task-workspace', binding.layout, binding.worker_id, binding.device, binding.inode].join('.'))
  }
  private taskWorkspaceMount(account: LinuxExecutionWorkspaceAccount, binding: ExecutionTaskWorkspaceBinding, target: string, readOnly: boolean) {
    const root = account.taskWorkspacesRoot
    if (!root) throw new ExecutionControlError('UNAUTHORIZED')
    const source = binding.layout === 'default_task'
      ? path.join(root, 'default', 'tasks', binding.worker_id) : path.join(root, binding.worker_id)
    return { source, target, uid: account.uid, gid: account.gid, identity: binding, readOnly }
  }
  private workerRuntimeTarget(domain: string, workerId: string, binding: ExecutionWorkerRuntimeBinding): string {
    return path.join(domain, ['worker-runtime', workerId, binding.device, binding.inode].join('.'))
  }
  private workerRuntimeMount(account: LinuxExecutionWorkspaceAccount, domain: string, workerId: string, binding: ExecutionWorkerRuntimeBinding) {
    if (!account.workerRuntimeRoot) throw new ExecutionControlError('UNAUTHORIZED')
    return { source: path.join(account.workerRuntimeRoot, workerId), target: this.workerRuntimeTarget(domain, workerId, binding),
      uid: account.uid, gid: account.gid, identity: binding, requirePrivateMode: true as const }
  }
  private taskWorkspaceBinding(record: ExecutionDomainRecord, plan: OpenSandboxExecutionPlan, volumes: unknown = JSON.parse(plan.request_json).volumes) {
    const directory = this.directory(record)
    const workspace = Array.isArray(volumes) ? volumes.find(volume => volume?.mountPath === '/workspace') : undefined
    const source: unknown = workspace?.host?.path
    const readOnly = record.execution_id.startsWith(workspaceGitExecutionPrefix)
    const prefix = directory + '/task-workspace.'
    if (typeof source !== 'string' || !source.startsWith(prefix)) return undefined
    const [layout, worker_id, device, inode] = source.slice(prefix.length).split('.')
    const binding = { layout, worker_id, device, inode }
    if (!isExecutionTaskWorkspaceBinding(binding) || source !== this.taskWorkspaceTarget(directory, binding) || workspace.readOnly !== readOnly) {
      throw new ExecutionControlError('NOT_READY')
    }
    return { target: source, binding, readOnly }
  }
  private workerRuntimeBinding(record: ExecutionDomainRecord, plan: OpenSandboxExecutionPlan) {
    const directory = this.directory(record)
    const volumes = JSON.parse(plan.request_json).volumes
    const matches = Array.isArray(volumes) ? volumes.filter(volume => volume?.mountPath === EXECUTION_WORKER_RUNTIME_DIR) : []
    if (!matches.length) return undefined
    const source: unknown = matches[0]?.host?.path
    const prefix = directory + '/worker-runtime.'
    const task = this.taskWorkspaceBinding(record, plan, volumes)
    if (matches.length !== 1 || matches[0].readOnly !== false || !task || task.readOnly || typeof source !== 'string' || !source.startsWith(prefix)) {
      throw new ExecutionControlError('NOT_READY')
    }
    const [workerId, device, inode] = source.slice(prefix.length).split('.')
    const binding = { device, inode }
    if (workerId !== task.binding.worker_id || !isExecutionWorkerRuntimeBinding(binding)
      || source !== this.workerRuntimeTarget(directory, workerId, binding)) throw new ExecutionControlError('NOT_READY')
    return { target: source, workerId, binding, readOnly: false }
  }
  private providerHostsBinding(directory:string, request: {
    volumes?: Array<{ mountPath?: unknown; name?: unknown; readOnly?: unknown; host?: { path?: unknown } }>
    networkPolicy?: { defaultAction?: unknown; egress?: unknown }
  }, terminal:boolean) {
    const policy = request.networkPolicy
    if (policy?.defaultAction !== 'deny' || !Array.isArray(policy.egress)) throw new ExecutionControlError('NOT_READY')
    const mappings = Array.isArray(request.volumes) ? request.volumes.filter(volume => volume?.mountPath === '/etc/hosts') : []
    if (!mappings.length && !policy.egress.length) return undefined

    const prefix = path.join(directory, 'io/provider-hosts.')
    const mapping = mappings[0], file = mapping?.host?.path
    if (!terminal || mappings.length !== 1 || mapping.name !== 'provider-hosts' || mapping.readOnly !== true
      || typeof file !== 'string' || !file.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(file.slice(prefix.length))
      || !policy.egress.length || policy.egress.length > MAX_MANAGED_PROVIDER_ADDRESSES) throw new ExecutionControlError('NOT_READY')
    const addresses = policy.egress.map(rule => {
      if (!rule || typeof rule !== 'object' || Object.keys(rule).sort().join(',') !== 'action,ports,target'
        || rule.action !== 'allow' || !Array.isArray(rule.ports) || rule.ports.length !== 1 || rule.ports[0] !== 443
        || !isManagedProviderAddress(rule.target)) throw new ExecutionControlError('NOT_READY')
      return rule.target
    })
    if (new Set(addresses).size !== addresses.length) throw new ExecutionControlError('NOT_READY')
    return { source: file, sha256: file.slice(prefix.length), addresses }
  }
  private verifyStorage(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):void {
    const account=this.inventory.account(record.owner.instance_id)
    if(!account||account.uid!==plan.workload_uid||account.gid!==plan.workload_gid)throw new ExecutionControlError('NOT_READY')
    const task = this.taskWorkspaceBinding(record, plan)
    const runtime = this.workerRuntimeBinding(record, plan)
    const directory=this.directory(record)
    if (task) {
      if (!observeLinuxExecutionWorkspaceAnchor(this.taskWorkspaceMount(account, task.binding, task.target, task.readOnly), () => this.root())) {
        throw new ExecutionControlError('NOT_READY')
      }
    } else {
      const mounts=this.mounts(record,plan,'work'),workspace=mounts.find(value=>value.destination==='/workspace')
      const registered=[...account.workspaces.values()].filter(value=>value.path===workspace?.source)
      if(registered.length!==1)throw new ExecutionControlError('NOT_READY')
      this.workspace(account,registered[0])
    }
    if (runtime && !observeLinuxExecutionWorkspaceAnchor(this.workerRuntimeMount(account, directory, runtime.workerId, runtime.binding), () => this.root())) {
      throw new ExecutionControlError('NOT_READY')
    }
    boundedVolume(path.join(directory,'io'),1048576,128)
    const provider = this.providerHostsBinding(directory, JSON.parse(plan.request_json), runtime !== undefined)
    if (provider) {
      const info = fs.lstatSync(provider.source)
      const hosts = boundedRead(provider.source, 4096, true)
      const hostname = hosts.split('\n')[2]?.split(' ')[1]
      if (!info.isFile() || info.uid !== 0 || info.nlink !== 1 || (info.mode & 0o7777) !== 0o444
        || !isManagedProviderHostname(hostname) || hosts !== managedProviderHosts(hostname, provider.addresses)
        || createHash('sha256').update(hosts).digest('hex') !== provider.sha256) throw new ExecutionControlError('NOT_READY')
    }
    boundedVolume(path.join(directory,'runtime'),this.runtimeBytes(plan),2048)
    this.inspectMounts(view=>view.active(directory,this.mounts(record,plan,'work'),account.uid,account.gid,this.runtimeBytes(plan)),'NOT_READY')
  }
  private runtimeBytes(plan:OpenSandboxExecutionPlan):number {
    // The fixed per-domain runtime volume cannot exceed its already committed auxiliary budget.
    return plan.roles.auxiliary.memory_bytes
  }
  private root():void {if(process.platform!=='linux'||process.getuid?.()!==0)throw new ExecutionControlError('NOT_READY')}
}
