import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { copyLinuxExecutionPlannedPoolSlot } from './execution-resource-pool-slot.js'
import { controlUuid, ExecutionControlError } from './execution-control-protocol.js'
import { copyLinuxResourceIdentity } from './execution-resource-floor.js'
import { executionSystemdDirectory, executionShutdownConfig, executionShutdownDropIn, hasExecutionShutdownOrdering } from './execution-systemd-shutdown.js'
import type { LinuxExecutionPlannedPoolSlot } from './execution-slot-pool-preparation-types.js'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'

const unknown=():never=>{throw new ExecutionControlError('OUTCOME_UNKNOWN')}
const environment={PATH:'/usr/sbin:/usr/bin:/sbin:/bin',LANG:'C',SYSTEMD_COLORS:'0',SYSTEMD_PAGER:'cat'}
const properties=['Id','LoadState','Transient','FragmentPath','ControlGroup','InvocationID','Job','Description',
  'DefaultDependencies','DropInPaths','Before','Conflicts','MemoryMax','TasksMax']
function protectedDirectory(directory:string):void {
  if(fs.realpathSync(directory)!==directory)unknown()
  for(let current=directory;;current=path.dirname(current)){
    const s=fs.lstatSync(current)
    if(!s.isDirectory()||s.uid!==0||s.mode&0o022)unknown()
    if(current==='/')break
  }
}
function read(file:string,max=4096,singleLink=false):string {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try{
    const s=fs.fstatSync(fd)
    if(!s.isFile()||s.uid!==0||s.mode&0o022||singleLink&&s.nlink!==1)unknown()
    const bytes=Buffer.alloc(max+1);let size=0,n=0
    while(size<bytes.length&&(n=fs.readSync(fd,bytes,size,bytes.length-size,null))>0)size+=n
    if(size>max)unknown()
    return bytes.subarray(0,size).toString('utf8').trim()
  }finally{fs.closeSync(fd)}
}
function absent(file:string):boolean {
  try{fs.lstatSync(file);return false}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return true;throw error}
}
function command(file:'/usr/bin/systemctl'|'/usr/bin/busctl',args:string[]):Promise<string>{
  return new Promise((resolve,reject)=>execFile(file,args,{env:environment,cwd:'/',timeout:5000,maxBuffer:16384,encoding:'utf8'},
    (error,stdout)=>error?reject(new ExecutionControlError('OUTCOME_UNKNOWN')):resolve(stdout.trim())))
}

function cpuOverride(slot:LinuxExecutionPlannedPoolSlot,paths:string[]):{file:string;lines:string[]}|null {
  const file='/run/systemd/transient/'+slot.parent.parent+'.d/50-CPUWeight.conf'
  if(!paths.includes(file))return null
  if(slot.baseline.kind!=='work')unknown()
  protectedDirectory(path.dirname(file))
  const lines=read(file,1024,true).split('\n').map(line=>line.trim()).filter(line=>line&&!line.startsWith('#'))
  if(![50,100].some(weight=>isDeepStrictEqual(lines,['[Slice]','CPUWeight='+weight])))unknown()
  return {file,lines}
}

function parkedOverrides(slot:LinuxExecutionPlannedPoolSlot,facts:Map<string,string>,initialDescription:string,config:string):void {
  const description=facts.get('Description')!,prefix=slot.baseline.kind==='control'?'crabot-control-pool-operation-':'crabot-resource-operation-'
  if(description!==initialDescription&&(!description.startsWith(prefix)||!controlUuid(description.slice(prefix.length))))unknown()
  const directory='/run/systemd/transient/'+slot.parent.parent+'.d/'
  const properties=new Map([
    [directory+'50-MemoryMax.conf',['[Slice]','MemoryMax='+slot.parent.memory_bytes]],
    [directory+'50-TasksMax.conf',['[Slice]','TasksMax='+slot.parent.pids]],
    [directory+'50-Description.conf',['[Unit]','Description='+description]],
  ])
  const paths=facts.get('DropInPaths')!.split(' ')
  const cpu=cpuOverride(slot,paths)
  if(cpu)properties.set(cpu.file,cpu.lines)
  if(!paths.includes(config)||new Set(paths).size!==paths.length||paths.some(p=>p!==config&&!properties.has(p))
    ||description!==initialDescription&&!paths.includes(directory+'50-Description.conf'))unknown()
  for(const file of paths){
    if(file===config)continue
    protectedDirectory(path.dirname(file))
    const lines=read(file,1024,true).split('\n').map(line=>line.trim()).filter(line=>line&&!line.startsWith('#'))
    if(!isDeepStrictEqual(lines,properties.get(file)))unknown()
  }
}

/** Fixed native slice operations only. Caller owns original intent, boot/recovery and resource accounting. */
export function installedExecutionPoolSlice(input:LinuxExecutionPlannedPoolSlot,boot_id:string,maximum:number,description:string,assertCurrent:()=>void){
  const slot=copyLinuxExecutionPlannedPoolSlot(input),name='crabot-execution-'+(slot.baseline.kind==='control'?'cslot':'wslot')+slot.baseline.slot_id+'.slice'
  if(!controlUuid(boot_id)||!Number.isSafeInteger(maximum)||maximum<1||maximum>1048576
    ||typeof description!=='string'||!/^[\x20-\x7e]{1,160}$/.test(description)||slot.parent.parent!==name
    ||slot.parent.cgroup_path!=='/crabot.slice/crabot-execution.slice/'+name)unknown()
  const current=()=>{
    if(process.platform!=='linux'||process.getuid?.()!==0||process.geteuid?.()!==0)unknown()
    assertCurrent()
    if(read('/proc/sys/kernel/random/boot_id',64)!==boot_id)unknown()
  }
  const inspect=async(parked?:LinuxExecutionResourceIdentity):Promise<LinuxExecutionResourceIdentity>=>{
    current();const role=slot.parent
    const text=await command('/usr/bin/systemctl',['--system','--no-pager','--no-ask-password','show',role.parent,...properties.map(p=>'--property='+p)])
    current();const facts=new Map<string,string>()
    for(const line of text.split('\n')){
      const i=line.indexOf('='),key=line.slice(0,i)
      if(i<1||!properties.includes(key)||facts.has(key))unknown()
      facts.set(key,line.slice(i+1))
    }
    const config=executionShutdownDropIn(role.parent)
    if(facts.size!==properties.length||facts.get('Id')!==role.parent||facts.get('LoadState')!=='loaded'||facts.get('Transient')!=='yes'
      ||facts.get('FragmentPath')!=='/run/systemd/transient/'+role.parent||facts.get('ControlGroup')!==role.cgroup_path
      ||facts.get('Job')!==''
      ||facts.get('MemoryMax')!==String(role.memory_bytes)||facts.get('TasksMax')!==String(role.pids)
      ||!hasExecutionShutdownOrdering(facts.get('DefaultDependencies')!,facts.get('Before')!,facts.get('Conflicts')!))unknown()
    if(parked)parkedOverrides(slot,facts,description,config)
    else {
      if(facts.get('Description')!==description)unknown()
      if(facts.get('DropInPaths')!==config){
        const paths=facts.get('DropInPaths')!.split(' '),cpu=cpuOverride(slot,paths)
        if(!cpu||paths.length!==2||!paths.includes(config))unknown()
      }
    }
    protectedDirectory(path.dirname(config))
    if(read(config,1024,true)!==executionShutdownConfig.trim())unknown()
    const group='/sys/fs/cgroup'+role.cgroup_path;protectedDirectory(group)
    const identity=copyLinuxResourceIdentity({boot_id:read('/proc/sys/kernel/random/boot_id',64),
      cgroup_inode:fs.statSync(group,{bigint:true}).ino.toString(),invocation_id:facts.get('InvocationID')!})
    if(identity.boot_id!==boot_id||fs.statfsSync(group,{bigint:true}).type!==0x63677270n
      ||read(group+'/memory.max')!==String(role.memory_bytes)||read(group+'/memory.swap.max')!=='0'||read(group+'/pids.max')!==String(role.pids)
      ||read(group+'/cgroup.max.descendants')!==String(maximum)||read(group+'/cgroup.procs')!==''||read(group+'/cgroup.threads')!==''
      ||!read(group+'/cgroup.events').split('\n').includes('populated 0')||read(group+'/pids.current')!=='0')unknown()
    const stat=read(group+'/cgroup.stat').split('\n')
    const dying=stat.find(row=>row.startsWith('nr_dying_descendants '))?.slice('nr_dying_descendants '.length)
    if(!stat.includes('nr_descendants 0')||!dying||!/^(0|[1-9][0-9]*)$/.test(dying)
      ||BigInt(dying)>BigInt(parked?maximum:0)||parked&&!isDeepStrictEqual(identity,copyLinuxResourceIdentity(parked)))unknown()
    const memory=read(group+'/memory.current'),cpu=read(group+'/cpu.max').split(' ')
    if(!/^(0|[1-9][0-9]*)$/.test(memory)||BigInt(memory)>BigInt(role.memory_bytes)||cpu.length!==2
      ||!cpu.every(n=>/^[1-9][0-9]*$/.test(n))||BigInt(cpu[0])*1000000000n!==BigInt(role.nano_cpus)*BigInt(cpu[1]))unknown()
    for(let parent=group;;parent=path.dirname(parent)){
      for(const name of ['cgroup.procs','cgroup.threads','cgroup.subtree_control'])read(parent+'/'+name)
      if(parent==='/sys/fs/cgroup')break
    }
    current();return identity
  }
  return {
    assertFresh:async()=>{
      current();const role=slot.parent
      protectedDirectory(executionSystemdDirectory);protectedDirectory('/sys/fs/cgroup/crabot.slice/crabot-execution.slice')
      const locations=['/etc/systemd/system',executionSystemdDirectory,'/run/systemd/transient','/usr/local/lib/systemd/system','/usr/lib/systemd/system','/lib/systemd/system']
      if(!absent('/sys/fs/cgroup'+role.cgroup_path)||locations.some(directory=>!absent(path.join(directory,role.parent))||!absent(path.join(directory,role.parent+'.d'))))unknown()
      current()
    },
    create:async()=>{
      const role=slot.parent,config=executionShutdownDropIn(role.parent)
      current();protectedDirectory(executionSystemdDirectory)
      fs.mkdirSync(path.dirname(config),{mode:0o755});fs.writeFileSync(config,executionShutdownConfig,{flag:'wx',mode:0o644})
      const p=[['Description','s',description],['DefaultDependencies','b','false'],['MemoryAccounting','b','true'],['CPUAccounting','b','true'],['TasksAccounting','b','true'],
        ['MemoryMax','t',String(role.memory_bytes)],['MemorySwapMax','t','0'],['TasksMax','t',String(role.pids)],['CPUQuotaPerSecUSec','t',String(role.nano_cpus/1000)],
        ['CPUQuotaPeriodUSec','t','100000'],['StopWhenUnneeded','b','false'],['CollectMode','s','inactive']]
      await command('/usr/bin/busctl',['--system','call','org.freedesktop.systemd1','/org/freedesktop/systemd1','org.freedesktop.systemd1.Manager',
        'StartTransientUnit','ssa(sv)a(sa(sv))',role.parent,'fail',String(p.length),...p.flat(),'0']);current()
      await command('/usr/bin/systemctl',['start',role.parent]);current()
      const group='/sys/fs/cgroup'+role.cgroup_path;protectedDirectory(group)
      fs.writeFileSync(group+'/cgroup.max.descendants',String(maximum))
      return inspect()
    },
    observe:()=>inspect(),
    /** Same fixed parent, real B floor and empty process tree; bounded dying objects are still charged to its existing ceiling. */
    observeParked:(identity:LinuxExecutionResourceIdentity)=>inspect(identity),
  }
}
