import fs from 'node:fs'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { isDeepStrictEqual } from 'node:util'
import type { LinuxExecutionObjectCapacityProfile, LinuxExecutionObjectScope } from './execution-linux-object-types.js'
import type { LinuxExecutionResourceIdentity } from './execution-domain-types.js'
import { copyLinuxResourceIdentity } from './execution-resource-floor.js'
import { PrivateExecutionJournal } from './private-execution-journal.js'
import { ExecutionControlError } from './execution-control-protocol.js'

type Kind = 'work' | 'control' | 'helper' | 'infrastructure' | 'provision'
interface Target { parent: { parent: string; cgroup_path: string }; identity: LinuxExecutionResourceIdentity }
interface CoreExitNative { inspectProcess(pid:number):{pid:number;owner:string}|null }
interface Check { scope: LinuxExecutionObjectScope; reserve: number }
const environment={PATH:'/usr/bin:/bin',LANG:'C',SYSTEMD_COLORS:'0',SYSTEMD_PAGER:'cat'}
const properties=['Id','LoadState','Transient','FragmentPath','ControlGroup','InvocationID','Job']
const helperReclaimBytes=Buffer.from('262144')
const helperReclaimPasses=2
const helperReclaimIntervalMs=1000
const helperReclaimPollMs=100
const invalid=():never=>{throw new ExecutionControlError('NOT_READY')}
const full=():never=>{throw new ExecutionControlError('CAPACITY_WAIT')}
const positive=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>0
const keys=(v:unknown,expected:string)=>{
  if(!v||typeof v!=='object'||Array.isArray(v)||Object.keys(v).sort().join(',')!==expected)invalid()
}
const within=(child:string,parent:string)=>child.startsWith(parent+'/')
function read(file:string,max=8192):string {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
  try {
    const info=fs.fstatSync(fd)
    if(!info.isFile()||info.uid!==0||info.mode&0o022)invalid()
    const data=Buffer.alloc(max+1);let size=0,n=0
    while(size<data.length&&(n=fs.readSync(fd,data,size,data.length-size,null))>0)size+=n
    if(size>max)invalid()
    return data.subarray(0,size).toString('utf8').trim()
  }finally{fs.closeSync(fd)}
}
function fields(text:string,separator:string):Map<string,string> {
  const result=new Map<string,string>()
  for(const line of text.split('\n')) {
    const i=line.indexOf(separator),key=line.slice(0,i),value=line.slice(i+1)
    if(i<1||result.has(key)||!value&&separator===' ')invalid()
    result.set(key,value)
  }
  return result
}
function count(value:string|undefined):number {
  if(!/^(0|[1-9][0-9]*)$/.test(value??'')||!Number.isSafeInteger(Number(value)))invalid()
  return Number(value)
}
function scope(value:LinuxExecutionObjectScope):LinuxExecutionObjectScope {
  keys(value,'cgroup_path,identity,max_descendants,parent')
  if(!/^[A-Za-z0-9_-]{1,220}\.slice$/.test(value.parent)||!path.isAbsolute(value.cgroup_path)
    ||path.normalize(value.cgroup_path)!==value.cgroup_path||/[\0\r\n]/.test(value.cgroup_path)||path.basename(value.cgroup_path)!==value.parent
    ||!positive(value.max_descendants)||value.max_descendants>1048576)invalid()
  return {...value,identity:copyLinuxResourceIdentity(value.identity)}
}
function parse(value:LinuxExecutionObjectCapacityProfile):LinuxExecutionObjectCapacityProfile {
  keys(value,'control_max_descendants,helpers,infrastructure,max_control_slots,max_helpers,max_work_slots,platform,producer,version,work_max_descendants')
  if(value.version!==1||value.producer!=='opensandbox-1.2.1-crabot-v1'
    ||![value.max_work_slots,value.max_control_slots,value.max_helpers,value.work_max_descendants,value.control_max_descendants].every(positive)
    ||value.max_work_slots>65536||value.max_control_slots>200||value.max_helpers>256
    ||value.work_max_descendants<6||value.work_max_descendants>1048576||value.control_max_descendants>1048576)invalid()
  const p={...value,platform:scope(value.platform),infrastructure:scope(value.infrastructure),helpers:scope(value.helpers)}
  if(!within(p.infrastructure.cgroup_path,p.platform.cgroup_path)||!within(p.helpers.cgroup_path,p.platform.cgroup_path)
    ||p.infrastructure.cgroup_path===p.helpers.cgroup_path||within(p.infrastructure.cgroup_path,p.helpers.cgroup_path)
    ||within(p.helpers.cgroup_path,p.infrastructure.cgroup_path)||p.infrastructure.max_descendants<p.max_work_slots+3
    ||p.helpers.max_descendants<p.max_helpers||p.platform.max_descendants<8*p.max_work_slots+4*p.max_control_slots+p.max_helpers+5)invalid()
  return p
}
const argumentsFor=(s:LinuxExecutionObjectScope)=>['show',s.parent,...properties.map(p=>'--property='+p)]

/** Fresh immutable configuration + original manager/kernel counters. No object history or credit mutation. */
export class LinuxExecutionObjectCapacity {
  private original?:LinuxExecutionObjectCapacityProfile
  private nextHelperCapacityDiagnosticAt=0
  private helperCacheRecovery?:Promise<boolean>
  private nextHelperCacheReclaimAt=0
  constructor(private readonly state:string,private readonly assertOwner:()=>void=()=>{}) {}

  inventory(work:number,control:number,helpers:number):void {
    const p=this.profile()
    if(![work,control,helpers].every(n=>Number.isSafeInteger(n)&&n>=0)||work>p.max_work_slots
      ||control>p.max_control_slots||helpers>p.max_helpers)full()
  }

  async verify(kind:Kind,target?:Target):Promise<void> {
    await this.observe(this.checks(kind,target))
  }

  async verifyProtection():Promise<void> {
    await this.observe(this.checks('provision').map(check=>({...check,reserve:0})))
  }

  /** Read-only proof over every original fixed Core parent; other UIDs may keep running. No credit return. */
  async qualifyCoreExit(targets:ReadonlyArray<Target>,uid:number,native:CoreExitNative,assertIdle:()=>true):Promise<()=>true> {
    return this.qualifyCoreParents(targets,uid,native,assertIdle,'pool')
  }

  /** Only the registered personal Core parent is eligible, and its entire tree must be empty. */
  async qualifyPersonalCoreExit(target:Target,uid:number,native:CoreExitNative,assertIdle:()=>true):Promise<()=>true> {
    keys(target,'identity,parent')
    keys(target.parent,'cgroup_path,parent')
    return this.qualifyCoreParents([target],uid,native,assertIdle,'personal')
  }

  private async qualifyCoreParents(targets:ReadonlyArray<Target>,uid:number,native:CoreExitNative,assertIdle:()=>true,
    layout:'pool'|'personal'):Promise<()=>true> {
    const p=this.profile()
    if(!Number.isSafeInteger(uid)||uid<1||uid>0xfffffffe||targets.length!==(layout==='personal'?1:p.max_control_slots))invalid()
    const checks=targets.map(target=>({...this.checks('control',target,p).at(-1)!,reserve:0}))
    if(checks.some((c,i)=>checks.some((other,j)=>i!==j&&(c.scope.cgroup_path===other.scope.cgroup_path
      ||within(c.scope.cgroup_path,other.scope.cgroup_path)))))invalid()
    const current=()=>{this.profile();if(assertIdle()!==true)invalid()}
    current()
    // Keep PID 1 queries sequential within Root's existing process budget.
    for(const check of checks){await this.observe([check]);current()}
    const verify=():true=>{
      current()
      for(const check of checks) {
        const root='/sys/fs/cgroup'+check.scope.cgroup_path,before=this.kernel(check)
        const pids=count(read(root+'/pids.max',128))
        if(pids<1||pids>1048576)invalid()
        const directories=[root],seen=new Set<number>();let visited=0
        while(directories.length) {
          const directory=directories.pop()!
          if(++visited>p.control_max_descendants+1||fs.realpathSync(directory)!==directory)invalid()
          const info=fs.lstatSync(directory)
          if(!info.isDirectory()||info.uid!==0||info.mode&0o022)invalid()
          for(const name of ['cgroup.procs','cgroup.threads','cgroup.subtree_control']) {
            const file=fs.lstatSync(directory+'/'+name)
            if(!file.isFile()||file.uid!==0||file.mode&0o022)invalid()
          }
          const procs=read(directory+'/cgroup.procs',Math.min(1048576,pids*16))
          for(const value of procs?procs.split('\n'):[]) {
            if(!/^[1-9][0-9]*$/.test(value)||!Number.isSafeInteger(Number(value)))invalid()
            const pid=Number(value);seen.add(pid)
            if(seen.size>pids)invalid()
            const peer=native.inspectProcess(pid)
            if(layout==='personal'||!peer||peer.pid!==pid||!/^(0|[1-9][0-9]*)$/.test(peer.owner)||!Number.isSafeInteger(Number(peer.owner))
              ||Number(peer.owner)>0xfffffffe||Number(peer.owner)===uid)invalid()
          }
          const entries=fs.readdirSync(directory,{withFileTypes:true})
          if(entries.length>p.control_max_descendants+256||entries.some(entry=>entry.isSymbolicLink()))invalid()
          for(const entry of entries)if(entry.isDirectory())directories.push(path.join(directory,entry.name))
        }
        if(visited!==before.visible+1||this.kernel(check).visible!==before.visible)invalid()
      }
      current();return true
    }
    verify();return verify
  }

  /** Observe the object about to be created while retaining the full in-helper reserve. */
  verifyHelperLaunch(pending:ReadonlyArray<string>):void {
    const p=this.profile()
    if(this.helperCacheRecovery||pending.length>=p.max_helpers)full()
    let additional=1
    for(const unit of pending) {
      if(!/^crabot-resource-[a-f0-9]{32}\.service$/.test(unit))invalid()
      // A dispatched unit may still be queued in systemd and absent from cgroup.stat.
      if(!fs.existsSync('/sys/fs/cgroup'+p.helpers.cgroup_path+'/'+unit))additional++
    }
    for(const check of this.checks('helper',undefined,p)) {
      const scope=check.scope===p.platform?'platform':check.scope===p.helpers?'helpers':undefined
      if(scope)this.kernel({...check,reserve:check.reserve+additional},scope)
    }
  }

  /** Upgrade only: all original infrastructure trees have exited. No limits, files or credits are changed. */
  async recoverRetiredInfrastructureCache():Promise<boolean> {
    const p=this.profile(),s=p.infrastructure,group='/sys/fs/cgroup'+s.cgroup_path
    const checks=this.checks('infrastructure',undefined,p)
    const unchanged=checks.map(check=>({...check,reserve:0}))
    await this.observe(unchanged)
    const maximum=count(read(group+'/memory.max',128))
    const empty=()=>{
      this.profile()
      const stat=this.kernel({scope:s,reserve:0}),memory=count(read(group+'/memory.current',128))
      if(stat.visible!==0||fields(read(group+'/cgroup.events',128),' ').get('populated')!=='0'
        ||read(group+'/cgroup.procs',128)!==''||read(group+'/pids.current',128)!=='0'
        ||maximum===0||read(group+'/memory.max',128)!==String(maximum)||memory>maximum)invalid()
      return memory
    }
    const room=()=>{
      empty()
      try {
        // Replacement services and every configured work proxy must fit beside the unchanged future reserve.
        checks.forEach(check=>this.kernel({...check,reserve:check.reserve+(check.scope===p.helpers?0:p.max_work_slots+3)}))
        return true
      } catch(error) {
        if(error instanceof ExecutionControlError&&error.code==='CAPACITY_WAIT')return false
        throw error
      }
    }
    for(let pass=0;pass<2;pass++) {
      if(room())return true
      let handle
      try{handle=await fs.promises.open(group+'/memory.reclaim',fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)}
      catch{return false}
      try {
        const file=await handle.stat()
        if(!file.isFile()||file.uid!==0||file.mode&0o022)return false
        await this.observe(unchanged)
        const bytes=Buffer.from(String(Math.min(empty(),1073741824)))
        try{if((await handle.write(bytes)).bytesWritten!==bytes.length)return false}
        catch(error){if((error as NodeJS.ErrnoException).code!=='EAGAIN')return false}
      } finally {await handle.close()}
      const until=performance.now()+1000
      while(performance.now()<until) {
        if(room())return true
        await new Promise<void>(resolve=>setTimeout(resolve,100))
      }
    }
    return room()
  }

  async recoverIdleHelperCache(pending:ReadonlyArray<string>):Promise<boolean> {
    if(pending.length)return false
    if(this.helperCacheRecovery)return this.helperCacheRecovery
    const p=this.profile(),check={scope:p.helpers,reserve:0}
    const group='/sys/fs/cgroup'+p.helpers.cgroup_path
    const sample=()=>{this.assertOwner();return this.kernel(check)}
    const hasRoom=({visible,dying}:ReturnType<typeof sample>,launches=1)=>visible+dying+p.max_helpers+launches<=p.helpers.max_descendants
    const canReclaim=({visible,dying}:ReturnType<typeof sample>)=>visible===0&&dying>0
      &&fields(read(group+'/cgroup.events',128),' ').get('populated')==='0'
    const before=sample()
    // The caller revalidates the prepared operation and all limits before dispatch.
    if(hasRoom(before))return true
    const now=performance.now()
    if(now<this.nextHelperCacheReclaimAt||!canReclaim(before))return false
    this.nextHelperCacheReclaimAt=now+helperReclaimIntervalMs
    const reclaim=async()=>{
      let handle
      try { handle=await fs.promises.open(group+'/memory.reclaim',fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK) }
      catch { return false }
      try {
        const file=await handle.stat()
        if(!file.isFile()||file.uid!==0||file.mode&0o022)return false
        const current=sample()
        if(hasRoom(current,p.max_helpers))return true
        if(!canReclaim(current))return false
        this.nextHelperCacheReclaimAt=performance.now()+helperReclaimIntervalMs
        try {
          const {bytesWritten}=await handle.write(helperReclaimBytes)
          if(bytesWritten!==helperReclaimBytes.length)return false
        } catch(error) {
          if((error as NodeJS.ErrnoException).code!=='EAGAIN')return false
        }
      } finally { await handle.close() }
      return true
    }
    const recovery=(async()=>{
      for(let pass=0;pass<helperReclaimPasses;pass++) {
        await this.observe([check])
        const current=sample()
        if(hasRoom(current,p.max_helpers))return true
        if(!canReclaim(current)||!await reclaim())return false
        const until=performance.now()+helperReclaimIntervalMs
        while(performance.now()<until) {
          if(hasRoom(sample(),p.max_helpers))return true
          await new Promise<void>(resolve=>setTimeout(resolve,helperReclaimPollMs))
        }
      }
      return hasRoom(sample())
    })().then(restored=>{
      if(restored) {
        try{console.info('[crabot-execution] 空闲辅助进程组的对象容量已恢复。')}catch{ /* Diagnostics cannot change admission. */ }
      }
      return restored
    }).finally(()=>{this.helperCacheRecovery=undefined})
    this.helperCacheRecovery=recovery
    return recovery
  }

  private async observe(checks:Check[]):Promise<void> {
    const results=await Promise.allSettled(checks.map(({scope:s})=>new Promise<string>((resolve,reject)=>{
      execFile('/usr/bin/systemctl',argumentsFor(s),{env:environment,cwd:'/',timeout:5000,maxBuffer:8192,encoding:'utf8'},
        (error,stdout)=>error?reject(new ExecutionControlError('NOT_READY')):resolve(stdout.trim()))
    })))
    this.profile()
    const facts=results.map(result=>result.status==='fulfilled'?result.value:invalid())
    try{checks.forEach((check,i)=>this.inspect(check,facts[i]))}
    catch(error){if(error instanceof ExecutionControlError)throw error;invalid()}
  }

  /** Synchronous manager reads are confined to the already bounded standalone helper. */
  verifyInHelper(kind:Kind,target?:Target):void {
    const checks=this.checks(kind,target)
    for(const check of checks) {
      const facts=execFileSync('/usr/bin/systemctl',argumentsFor(check.scope),{env:environment,cwd:'/',timeout:5000,maxBuffer:8192,encoding:'utf8',stdio:['ignore','pipe','ignore']})
      this.inspect(check,facts.trim())
    }
    this.profile()
    // Re-read all kernel counters after the manager subprocesses have exited.
    checks.forEach(check=>this.kernel(check))
  }

  private profile():LinuxExecutionObjectCapacityProfile {
    this.assertOwner()
    if(process.platform!=='linux'||process.getuid?.()!==0)invalid()
    let p:LinuxExecutionObjectCapacityProfile
    try{p=parse(new PrivateExecutionJournal<LinuxExecutionObjectCapacityProfile>(this.state,'object-capacity.json',8192).initial)}
    catch(error){if(error instanceof ExecutionControlError)throw error;return invalid()}
    if(this.original&&!isDeepStrictEqual(this.original,p))invalid()
    this.original??=structuredClone(p)
    return p
  }
  private checks(kind:Kind,target?:Target,p=this.profile()):Check[] {
    const checks:Check[]=[
      {scope:p.platform,reserve:8*p.max_work_slots+4*p.max_control_slots+p.max_helpers+5},
      {scope:p.infrastructure,reserve:p.max_work_slots+3},
      {scope:p.helpers,reserve:p.max_helpers},
    ]
    if(kind==='work'||kind==='control') {
      if(!target)return invalid()
      const selected=scope({parent:target.parent.parent,cgroup_path:target.parent.cgroup_path,identity:target.identity,
        max_descendants:kind==='work'?p.work_max_descendants:p.control_max_descendants})
      if(!within(selected.cgroup_path,p.platform.cgroup_path)||[p.infrastructure,p.helpers].some(s=>selected.cgroup_path===s.cgroup_path
        ||within(selected.cgroup_path,s.cgroup_path)||within(s.cgroup_path,selected.cgroup_path)))invalid()
      checks.push({scope:selected,reserve:kind==='work'?6:1})
    }else if(!['helper','infrastructure','provision'].includes(kind)||target)invalid()
    return checks
  }
  private inspect(check:Check,text:string):void {
    const s=check.scope,f=fields(text,'=')
    const fragment=f.get('FragmentPath'),transient=f.get('Transient')==='yes'&&fragment==='/run/systemd/transient/'+s.parent
    const installed=f.get('Transient')==='no'&&fragment==='/etc/systemd/system/'+s.parent
    if(installed||transient) {
      if(fs.realpathSync(fragment!)!==fragment)invalid()
      const info=fs.lstatSync(fragment!)
      if(!info.isFile()||info.uid!==0||info.mode&0o022||info.nlink!==1||info.size>16384)invalid()
      for(let parent=path.dirname(fragment!);;parent=path.dirname(parent)) {
        const ancestor=fs.lstatSync(parent)
        if(!ancestor.isDirectory()||ancestor.uid!==0||ancestor.mode&0o022)invalid()
        if(parent==='/')break
      }
    }
    if(f.size!==properties.length||f.get('Id')!==s.parent||f.get('LoadState')!=='loaded'||!transient&&!installed
      ||f.get('ControlGroup')!==s.cgroup_path
      ||f.get('InvocationID')!==s.identity.invocation_id||f.get('Job')!=='')invalid()
    this.kernel(check)
  }
  private kernel({scope:s,reserve}:Check,helperLaunchScope?:'platform'|'helpers'):{visible:number;dying:number} {
    const dir='/sys/fs/cgroup'+s.cgroup_path
    if(fs.statfsSync(dir,{bigint:true}).type!==0x63677270n)invalid()
    if(fs.realpathSync(dir)!==dir)invalid()
    for(let parent=dir;;parent=path.dirname(parent)) {
      const info=fs.lstatSync(parent)
      if(!info.isDirectory()||info.uid!==0||info.mode&0o022)invalid()
      if(parent==='/sys/fs/cgroup')break
    }
    if(read('/proc/sys/kernel/random/boot_id',64)!==s.identity.boot_id
      ||fs.statSync(dir,{bigint:true}).ino.toString()!==s.identity.cgroup_inode
      ||read(dir+'/cgroup.max.descendants',128)!==String(s.max_descendants))invalid()
    const f=fields(read(dir+'/cgroup.stat'),' '),visible=count(f.get('nr_descendants')),dying=count(f.get('nr_dying_descendants'))
    const total=visible+dying+reserve
    if(Number.isSafeInteger(total)&&total<=s.max_descendants)return {visible,dying}
    const now=performance.now()
    if(helperLaunchScope&&now>=this.nextHelperCapacityDiagnosticAt) {
      this.nextHelperCapacityDiagnosticAt=now+60_000
      try {
        console.warn(`[crabot-execution] CAPACITY_WAIT。资源辅助进程尚未派发。scope=${helperLaunchScope} visible=${visible} dying=${dying} reserve=${reserve} limit=${s.max_descendants}。核对对应 cgroup 的活跃与待回收对象，容量恢复后检查原操作状态。`)
      } catch { /* Diagnostics cannot change admission. */ }
    }
    return full()
  }
}
