import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import { ExecutionControlError } from './execution-control-protocol.js'
import { installedExecutionSlotPoolPlan } from './execution-installed-slot-pool-plan.js'
import { copyLinuxResourceIdentity } from './execution-resource-floor.js'
import { executionSystemdDirectory, executionShutdownConfig, executionShutdownDropIn, hasExecutionShutdownOrdering } from './execution-systemd-shutdown.js'
import type { ExecutionSlotPoolPreparationJournal } from './execution-slot-pool-preparation.js'
import type { LinuxExecutionPlannedPoolSlot } from './execution-slot-pool-preparation-types.js'
import type { LinuxExecutionInstalledProfile } from './execution-installed-profile.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'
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

/** Only initial platform objects. No account/Core ownership, business runner, lease or credit mutation. */
export function installedExecutionSlotPoolNative(profile:LinuxExecutionInstalledProfile,objects:LinuxExecutionObjectCapacityProfile,
  journal:ExecutionSlotPoolPreparationJournal,assertOwner:()=>void){
  const original=(slot:LinuxExecutionPlannedPoolSlot,phase:'reserved'|'dispatching'|'observed',operation_id?:string)=>{
    assertOwner()
    if(process.platform!=='linux'||process.getuid?.()!==0||process.geteuid?.()!==0)unknown()
    const record=journal.read()
    if(!record||record.phase!=='preparing'||operation_id!==undefined&&operation_id!==record.operation_id) return unknown()
    const plan=installedExecutionSlotPoolPlan(profile,record.operation_id),index=plan.findIndex(p=>p.baseline.baseline_id===slot.baseline.baseline_id)
    if(index<0||!isDeepStrictEqual(plan[index],slot)||record.slots[index].phase!==phase
      ||!isDeepStrictEqual(record.slots[index].slot,slot)||objects.max_control_slots!==plan.filter(p=>p.baseline.kind==='control').length
      ||objects.max_work_slots!==plan.filter(p=>p.baseline.kind==='work').length)unknown()
    const current=()=>{assertOwner();if(!isDeepStrictEqual(journal.read(),record))unknown()}
    const maximum=slot.baseline.kind==='control'?objects.control_max_descendants:objects.work_max_descendants
    if(!Number.isSafeInteger(maximum)||maximum<1)unknown()
    return {record,current,maximum,description:'Crabot pool '+record.operation_id+' '+slot.baseline.baseline_id}
  }
  const observe=async(slot:LinuxExecutionPlannedPoolSlot,operation_id:string):Promise<LinuxExecutionResourceIdentity>=>{
    const record=journal.read(),row=record?.slots.find(r=>r.slot.baseline.baseline_id===slot.baseline.baseline_id)
    if(row?.phase!=='dispatching'&&row?.phase!=='observed')return unknown()
    const {current,maximum,description}=original(slot,row.phase,operation_id),role=slot.parent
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
      ||facts.get('Description')!==description||facts.get('Job')!==''||facts.get('DropInPaths')!==config
      ||facts.get('MemoryMax')!==String(role.memory_bytes)||facts.get('TasksMax')!==String(role.pids)
      ||!hasExecutionShutdownOrdering(facts.get('DefaultDependencies')!,facts.get('Before')!,facts.get('Conflicts')!))unknown()
    protectedDirectory(path.dirname(config))
    if(read(config,1024,true)!==executionShutdownConfig.trim())unknown()
    const group='/sys/fs/cgroup'+role.cgroup_path;protectedDirectory(group)
    const identity=copyLinuxResourceIdentity({boot_id:read('/proc/sys/kernel/random/boot_id',64),
      cgroup_inode:fs.statSync(group,{bigint:true}).ino.toString(),invocation_id:facts.get('InvocationID')!})
    if(identity.boot_id!==record!.binding.boot_id||fs.statfsSync(group,{bigint:true}).type!==0x63677270n
      ||read(group+'/memory.max')!==String(role.memory_bytes)||read(group+'/memory.swap.max')!=='0'||read(group+'/pids.max')!==String(role.pids)
      ||read(group+'/cgroup.max.descendants')!==String(maximum)||read(group+'/cgroup.procs')!==''||read(group+'/cgroup.threads')!==''
      ||!read(group+'/cgroup.events').split('\n').includes('populated 0')||read(group+'/pids.current')!=='0')unknown()
    const stat=read(group+'/cgroup.stat').split('\n')
    if(!stat.includes('nr_descendants 0')||!stat.includes('nr_dying_descendants 0'))unknown()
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
    assertFresh:async(slot:LinuxExecutionPlannedPoolSlot)=>{
      const {current}=original(slot,'reserved'),role=slot.parent
      protectedDirectory(executionSystemdDirectory);protectedDirectory('/sys/fs/cgroup/crabot.slice/crabot-execution.slice')
      const locations=['/etc/systemd/system',executionSystemdDirectory,'/run/systemd/transient','/usr/local/lib/systemd/system','/usr/lib/systemd/system','/lib/systemd/system']
      if(!absent('/sys/fs/cgroup'+role.cgroup_path)||locations.some(directory=>!absent(path.join(directory,role.parent))||!absent(path.join(directory,role.parent+'.d'))))unknown()
      current()
    },
    create:async(slot:LinuxExecutionPlannedPoolSlot,operation_id:string)=>{
      const {current,maximum,description}=original(slot,'dispatching',operation_id),role=slot.parent,config=executionShutdownDropIn(role.parent)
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
      return observe(slot,operation_id)
    },
    observe,
  }
}
