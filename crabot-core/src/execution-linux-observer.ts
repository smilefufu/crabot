import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionDomainEvidence, ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionBackendRoleLimit, OpenSandboxExecutionPlan } from './execution-opensandbox-types.js'
import { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import { LINUX_EXECUTION_APPARMOR, verifyLinuxExecutionSecurity } from './execution-linux-security.js'

const { fixedExecutionImageAssets } = require('../../scripts/lib/execution-images.mjs')

interface LinuxPeerInspector {
  inspectPeer(fd:number):WorkerProcessIdentity|null
  inspectProcess(pid:number):WorkerProcessIdentity|null
}
export interface LinuxExecutionMount {
  source:string
  destination:string
  writable:boolean
}
interface ContainerFacts {
  original:unknown
  id:string
  pid:number
  running:boolean
  role:'work'|'auxiliary'
  network:string
  egressConfigured:boolean
}
type Json=Record<string,any>
const object=(value:unknown):Json=>{
  if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('invalid kernel observation')
  return value as Json
}
const equalProcess=(left:WorkerProcessIdentity|null,right:WorkerProcessIdentity|null)=>!!left&&!!right
  &&left.pid===right.pid&&left.owner===right.owner&&left.started===right.started&&left.executable===right.executable

/** Bounded root reads only. A malformed/vanished fact is unknown, never proof of exit. */
function read(file:string,max=8192):string {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try {
    const info=fs.fstatSync(fd)
    if(!info.isFile())throw new Error('invalid kernel file')
    const buffer=Buffer.alloc(max+1);let size=0,count=0
    while(size<buffer.length&&(count=fs.readSync(fd,buffer,size,buffer.length-size,null))>0)size+=count
    if(size>max)throw new Error('kernel observation exceeds bound')
    return buffer.subarray(0,size).toString('utf8').trim()
  }finally{fs.closeSync(fd)}
}
function membership(pid:number):string {
  const lines=read('/proc/'+pid+'/cgroup').split('\n')
  if(lines.length!==1||!lines[0].startsWith('0::/'))throw new Error('unqualified cgroup version')
  return lines[0].slice(3)
}
function kernelGroup(group:string):string {
  if(!path.isAbsolute(group)||path.normalize(group)!==group||group==='/')throw new Error('invalid resource parent')
  const target='/sys/fs/cgroup'+group
  if(fs.realpathSync(target)!==target)throw new Error('resource parent changed')
  return target
}
function emptyGroup(role:ExecutionBackendRoleLimit):boolean {
  const events=read(kernelGroup(role.cgroup_path)+'/cgroup.events')
  const populated=events.split('\n').filter(line=>line.startsWith('populated '))
  if(populated.length!==1||!/^populated [01]$/.test(populated[0]))throw new Error('missing domain population proof')
  return populated[0]==='populated 0'
}
function limits(group:string,role:ExecutionBackendRoleLimit):void {
  const directory=kernelGroup(group)
  if(read(directory+'/memory.max')!==String(role.memory_bytes)||read(directory+'/memory.swap.max')!=='0'
    ||read(directory+'/pids.max')!==String(role.pids))throw new Error('resource limits differ from plan')
  const cpu=read(directory+'/cpu.max').split(' ')
  if(cpu.length!==2||!cpu.every(value=>/^[1-9][0-9]*$/.test(value))
    ||BigInt(cpu[0])*1000000000n!==BigInt(role.nano_cpus)*BigInt(cpu[1]))throw new Error('CPU limit differs from plan')
}

/** The immutable plan binds both role groups to one exclusive aggregate domain. */
export function linuxExecutionDomainLimit(plan:OpenSandboxExecutionPlan):ExecutionBackendRoleLimit {
  const work=plan.roles.work,auxiliary=plan.roles.auxiliary
  const parent=work.parent.replace(/-work\.slice$/,'.slice'),group=path.dirname(work.cgroup_path)
  if(parent===work.parent||auxiliary.parent.replace(/-auxiliary\.slice$/,'.slice')!==parent
    ||!parent.endsWith('-'+plan.domain_id.replace(/-/g,'')+'.slice')||path.dirname(auxiliary.cgroup_path)!==group
    ||path.basename(group)!==parent||path.basename(work.cgroup_path)!==work.parent||path.basename(auxiliary.cgroup_path)!==auxiliary.parent)throw new Error('domain roles do not share their original exclusive parent')
  const result={parent,cgroup_path:group,memory_bytes:work.memory_bytes+auxiliary.memory_bytes,
    nano_cpus:work.nano_cpus+auxiliary.nano_cpus,pids:work.pids+auxiliary.pids}
  if(![result.memory_bytes,result.nano_cpus,result.pids].every(value=>Number.isSafeInteger(value)&&value>0))throw new Error('invalid aggregate domain limit')
  return result
}

function initialEvidence(record:ExecutionDomainRecord):ExecutionDomainEvidence {
  return {domain_id:record.domain_id,owner:{...record.owner},execution_id:record.execution_id,
    commitment_id:record.commitment_id,sandbox_id:record.sandbox_id,state:'unknown',creation_settled:false,
    ownership_verified:false,isolation_verified:false,resource_limits_verified:false,resources_reclaimed:false,resource_floor:null}
}

function matchesEgressEnvironment(env:unknown, sandboxId:string, requestJson:string):boolean {
  if (!Array.isArray(env) || env.length > 128) return false
  const settings = new Map<string,string>()
  for (const item of env) {
    if (typeof item !== 'string' || Buffer.byteLength(item) > 49152) return false
    if (!item.startsWith('OPENSANDBOX_EGRESS_')) continue
    const delimiter = item.indexOf('=')
    const key = item.slice('OPENSANDBOX_EGRESS_'.length, delimiter)
    if (delimiter < 0 || settings.has(key)) return false
    settings.set(key, item.slice(delimiter + 1))
  }
  if ([...settings.keys()].sort().join(',') !== 'MODE,RULES,SANDBOX_ID,TOKEN'
    || settings.get('MODE') !== 'dns+nft' || settings.get('SANDBOX_ID') !== sandboxId || !settings.get('TOKEN')) return false
  try {
    const planned = object(JSON.parse(requestJson)).networkPolicy
    return planned?.defaultAction === 'deny' && Array.isArray(planned.egress)
      && isDeepStrictEqual(JSON.parse(settings.get('RULES')!), planned)
  } catch { return false }
}

/** Actual Docker + /proc + cgroup observations. Labels select objects; they do not grant ownership. */
export class LinuxExecutionObserver {
  private readonly egressImage: string

  constructor(private readonly platform:ExecutionOpenSandboxClient,private readonly native:LinuxPeerInspector,
    private readonly mounts:(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,role:'work'|'auxiliary')=>ReadonlyArray<LinuxExecutionMount>,
    private readonly storage:(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan)=>void, arch:'arm64'|'amd64') {
    this.egressImage = fixedExecutionImageAssets(arch).egress.id
  }

  async inspect(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,inventory:ReadonlyArray<unknown>):Promise<ExecutionDomainEvidence> {
    const result=initialEvidence(record)
    try {
      const domain=this.originalDomain(record,plan)
      const facts=await this.containerFacts(record,plan,inventory)
      const workEmpty=emptyGroup(plan.roles.work),auxEmpty=emptyGroup(plan.roles.auxiliary),domainEmpty=emptyGroup(domain)
      if(facts.every(value=>!value.running)&&workEmpty&&auxEmpty&&domainEmpty) {
        result.state='stopped';result.ownership_verified=true
        result.resources_reclaimed=[domain,plan.roles.work,plan.roles.auxiliary].every(role=>read(kernelGroup(role.cgroup_path)+'/memory.current',128)==='0')
        return result
      }
      const work=facts.find(value=>value.role==='work'),aux=facts.find(value=>value.role==='auxiliary')
      if(facts.length!==2||!work?.running||!aux?.running||workEmpty||auxEmpty
        ||work.network!=='container:'+aux.id||aux.network!=='bridge')throw new Error('domain is not fully running')
      if (!aux.egressConfigured) throw new Error('Original egress configuration is unverified')
      if(fs.readlinkSync('/proc/'+work.pid+'/ns/net')!==fs.readlinkSync('/proc/'+aux.pid+'/ns/net'))throw new Error('network domain mismatch')
      limits(domain.cgroup_path,domain);limits(plan.roles.work.cgroup_path,plan.roles.work);limits(plan.roles.auxiliary.cgroup_path,plan.roles.auxiliary)
      this.storage(record,plan)
      result.state='running';result.ownership_verified=true;result.isolation_verified=true;result.resource_limits_verified=true
      return result
    }catch{return result}
  }

  async verifySandboxObjects(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,inventory:ReadonlyArray<unknown>):Promise<unknown[]> {
    this.originalDomain(record,plan)
    const facts=await this.containerFacts(record,plan,inventory)
    if(facts.length===2&&facts[0].role===facts[1].role)throw new Error('duplicate domain role')
    if(facts.some(fact=>fact.role==='auxiliary'&&object(fact.original).Image!==this.egressImage))throw new Error('auxiliary image changed')
    return facts.map(fact=>fact.original)
  }

  private async containerFacts(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,inventory:ReadonlyArray<unknown>):Promise<ContainerFacts[]> {
    if(inventory.length>2)throw new Error('unexpected domain objects')
    const facts:ContainerFacts[]=[]
    for(const summary of inventory) {
      const id=object(summary).Id
      if(typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id)||facts.some(value=>value.id===id))throw new Error('invalid original engine identity')
      const actual=await this.platform.container(id)
      if(actual===null)throw new Error('engine inventory changed')
      facts.push(this.container(record,plan,id,object(actual)))
    }
    return facts
  }

  /** Verify the groups after the lifecycle owner confirms preparation or rollback. */
  inspectPreparation(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,verifiedRollbackSandboxId?:string):ExecutionDomainEvidence {
    const result=initialEvidence(record)
    try {
      const domain=this.originalDomain(record,plan)
      if(record.sandbox_id!==(verifiedRollbackSandboxId??null)||verifiedRollbackSandboxId!==undefined&&!record.stop_requested
        ||!emptyGroup(domain))return result
      const present=[domain]
      for(const role of [plan.roles.work,plan.roles.auxiliary]) {
        try {
          if(!fs.lstatSync('/sys/fs/cgroup'+role.cgroup_path).isDirectory())throw new Error('invalid prepared group')
        }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error}
        if(!emptyGroup(role))return result
        present.push(role)
      }
      result.state='stopped';result.ownership_verified=true
      result.resources_reclaimed=present.every(role=>read(kernelGroup(role.cgroup_path)+'/memory.current',128)==='0')
      return result
    }catch{return result}
  }

  verifyBridgePeer(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,fd:number):void {
    this.root()
    if(plan.domain_id!==record.domain_id||plan.owner.instance_id!==record.owner.instance_id||plan.owner.runtime_id!==record.owner.runtime_id)throw new Error('wrong bridge owner')
    const peer=this.native.inspectPeer(fd)
    if(!peer||peer.owner!==String(plan.workload_uid)||!Number.isSafeInteger(peer.pid)||peer.pid<1)throw new Error('wrong bridge peer')
    const group=membership(peer.pid),parent=plan.roles.work.cgroup_path+'/'
    if(!group.startsWith(parent)||!/^docker-[a-f0-9]{64}\.scope$/.test(group.slice(parent.length)))throw new Error('bridge escaped original work parent')
    this.process(peer.pid,group,plan.workload_uid,plan.workload_gid)
    if(!equalProcess(peer,this.native.inspectProcess(peer.pid)))throw new Error('bridge process replaced')
  }

  private container(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan,id:string,actual:Json):ContainerFacts {
    const config=object(actual.Config),host=object(actual.HostConfig),state=object(actual.State),labels=object(config.Labels)
    const digest=createHash('sha256').update(JSON.stringify(plan)+'\n').digest('hex')
    const expected={'crabot.domain_id':record.domain_id,'crabot.plan_sha256':digest,'crabot.instance_id':record.owner.instance_id,
      'crabot.runtime_id':record.owner.runtime_id,'crabot.commitment_id':record.commitment_id}
    if(actual.Id!==id||Object.entries(expected).some(([key,value])=>labels[key]!==value))throw new Error('engine object owner changed')
    const auxiliary=labels['opensandbox.io/egress-sidecar-for']
    const role=auxiliary?'auxiliary':'work',limit=plan.roles[role]
    if(!record.sandbox_id||(auxiliary??labels['opensandbox.io/id'])!==record.sandbox_id)throw new Error('engine object is not the original sandbox')
    if(host.CgroupParent!==limit.parent||host.Memory!==limit.memory_bytes||host.MemorySwap!==limit.memory_bytes
      ||host.NanoCpus!==limit.nano_cpus||host.PidsLimit!==limit.pids||host.Privileged
      ||!['',undefined].includes(host.PidMode)||!['',undefined].includes(host.IpcMode)&&host.IpcMode!=='private'
      ||(host.Devices??[]).length||(host.DeviceRequests??[]).length||host.AutoRemove
      ||!['',undefined,'no'].includes(host.RestartPolicy?.Name))throw new Error('unqualified engine limits')
    const options=host.SecurityOpt??[],added=host.CapAdd??[],drops=host.CapDrop??[]
    verifyLinuxExecutionSecurity(role,options)
    if(!Array.isArray(added)||added.some(value=>role!=='auxiliary'||value!=='NET_ADMIN')||!Array.isArray(drops)||!drops.includes('SYS_ADMIN'))throw new Error('unqualified container permissions')
    const logs=object(host.LogConfig),logOptions=object(logs.Config)
    if(logs.Type!=='local'||Object.keys(logOptions).length!==2||logOptions['max-size']!=='1m'||logOptions['max-file']!=='2')throw new Error('unbounded engine logs')
    if(role==='work') {
      const request=JSON.parse(plan.request_json),disk=request.resourceLimits?.disk
      if(config.User!==plan.workload_uid+':'+plan.workload_gid||actual.Image!==request.image?.uri||String(host.StorageOpt?.size)!==String(disk))throw new Error('workload image/identity/storage mismatch')
    }
    this.checkMounts(actual.Mounts,this.mounts(record,plan,role))
    if(typeof state.Running!=='boolean'||!Number.isSafeInteger(state.Pid)||state.Pid<0||state.Restarting||state.Paused)throw new Error('unknown engine state')
    if(state.Running) {
      if(state.Pid<1)throw new Error('missing runtime process')
      if(actual.AppArmorProfile!==LINUX_EXECUTION_APPARMOR)throw new Error('container AppArmor profile differs')
      const group=limit.cgroup_path+'/docker-'+id+'.scope'
      this.process(state.Pid,group,role==='work'?plan.workload_uid:0,role==='work'?plan.workload_gid:undefined)
      limits(group,limit)
    }else if(state.Pid!==0)throw new Error('exited engine still has a process')
    const egressConfigured = role === 'auxiliary' && actual.Image === this.egressImage
      && matchesEgressEnvironment(config.Env, record.sandbox_id, plan.request_json)
    return {original:actual,id,pid:state.Pid,running:state.Running,role,network:host.NetworkMode,egressConfigured}
  }

  private process(pid:number,group:string,uid:number,gid?:number):void {
    const before=this.native.inspectProcess(pid)
    if(!before||before.owner!==String(uid)||membership(pid)!==group)throw new Error('native runtime identity mismatch')
    const status=Object.fromEntries(read('/proc/'+pid+'/status').split('\n').map(line=>{const i=line.indexOf(':');return [line.slice(0,i),line.slice(i+1).trim()]}))
    const ids=(key:string,value:number)=>status[key]?.split(/\s+/).length===4&&status[key].split(/\s+/).every(item=>item===String(value))
    if(!ids('Uid',uid)||gid!==undefined&&!ids('Gid',gid)||status.NoNewPrivs!=='1'||status.Seccomp!=='2'
      ||uid!==0&&!/^0+$/.test(status.CapEff??''))throw new Error('process privilege mismatch')
    if(read('/proc/'+pid+'/attr/current',1024)!==LINUX_EXECUTION_APPARMOR+' (enforce)')throw new Error('process AppArmor is not enforced')
    for(const kind of ['mnt','pid','ipc','net']) {
      if(fs.readlinkSync('/proc/'+pid+'/ns/'+kind)===fs.readlinkSync('/proc/self/ns/'+kind))throw new Error('missing private namespace')
    }
    if(!equalProcess(before,this.native.inspectProcess(pid)))throw new Error('runtime process replaced')
  }
  private checkMounts(value:unknown,expected:ReadonlyArray<LinuxExecutionMount>):void {
    if(!Array.isArray(value)||value.length!==expected.length)throw new Error('unexpected workload mount')
    const seen=new Set<string>()
    for(const item of value) {
      const actual=object(item),wanted=expected.find(mount=>mount.destination===actual.Destination)
      if(!wanted||seen.has(wanted.destination)||actual.Source!==wanted.source||actual.RW!==wanted.writable
        ||!['bind','volume'].includes(actual.Type))throw new Error('workload mount differs from original plan')
      seen.add(wanted.destination)
    }
  }
  private root():void {if(process.platform!=='linux'||process.getuid?.()!==0)throw new Error('qualified Linux root observer required')}
  private originalDomain(record:ExecutionDomainRecord,plan:OpenSandboxExecutionPlan):ExecutionBackendRoleLimit {
    this.root()
    if(plan.domain_id!==record.domain_id||plan.owner.instance_id!==record.owner.instance_id||plan.owner.runtime_id!==record.owner.runtime_id
      ||plan.execution_id!==record.execution_id||plan.commitment_id!==record.commitment_id)throw new Error('wrong original plan')
    return linuxExecutionDomainLimit(plan)
  }
}
