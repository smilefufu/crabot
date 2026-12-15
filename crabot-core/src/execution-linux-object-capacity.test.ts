import fs from 'node:fs'
import { execFile, execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxExecutionObjectCapacity } from './execution-linux-object-capacity.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'
import type { ExecutionBackendRoleLimit } from './execution-opensandbox-types.js'

vi.mock('node:child_process',()=>({execFile:vi.fn(),execFileSync:vi.fn()}))
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks()})
function fixture() {
  vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0)
  const state='/var/lib/crabot-object-fixture',boot='b0000000-0000-4000-8000-000000000001'
  const make=(parent:string,group:string,inode:string,maximum:number)=>({parent,cgroup_path:group,
    identity:{boot_id:boot,cgroup_inode:inode,invocation_id:'a'.repeat(32)},max_descendants:maximum})
  const profile:LinuxExecutionObjectCapacityProfile={version:1,producer:'opensandbox-1.2.1-crabot-v1',
    max_work_slots:2,max_control_slots:2,max_helpers:2,work_max_descendants:12,control_max_descendants:4,
    platform:make('crabot.slice','/crabot.slice','101',96),
    infrastructure:make('crabot-infra.slice','/crabot.slice/crabot-infra.slice','102',16),
    helpers:make('crabot-helpers.slice','/crabot.slice/crabot-helpers.slice','103',8)}
  const target={parent:{parent:'crabot-work.slice',cgroup_path:'/crabot.slice/crabot-user.slice/crabot-work.slice'},
    identity:{boot_id:boot,cgroup_inode:'104',invocation_id:'a'.repeat(32)}}
  const files=new Map<string,string>([['/proc/sys/kernel/random/boot_id',boot]])
  const inodes=new Map<string,bigint>(),facts=new Map<string,Record<string,string>>()
  const selected=[profile.platform,profile.infrastructure,profile.helpers,{...target.parent,identity:target.identity,max_descendants:12}]
  for(const s of selected) {
    const group='/sys/fs/cgroup'+s.cgroup_path
    files.set(group+'/cgroup.max.descendants',String(s.max_descendants))
    files.set(group+'/cgroup.stat','nr_descendants 0\nnr_dying_descendants 0')
    inodes.set(group,BigInt(s.identity.cgroup_inode))
    facts.set(s.parent,{Id:s.parent,LoadState:'loaded',Transient:'yes',FragmentPath:'/run/systemd/transient/'+s.parent,
      ControlGroup:s.cgroup_path,InvocationID:s.identity.invocation_id,Job:''})
  }
  const save=()=>files.set(state+'/object-capacity.json',JSON.stringify(profile));save()
  let next=10
  const descriptors=new Map<number,{file:string;data:Buffer;offset:number}>()
  vi.spyOn(fs,'realpathSync').mockImplementation(file=>String(file))
  vi.spyOn(fs,'lstatSync').mockImplementation(file=>({uid:0,mode:String(file).endsWith('.slice')&&String(file).startsWith('/run/')?0o100600:String(file)===state?0o40700:0o40755,
    nlink:1,size:10,isDirectory:()=>!String(file).startsWith('/run/systemd/transient/'),isFile:()=>String(file).startsWith('/run/systemd/transient/')}) as fs.Stats)
  vi.spyOn(fs,'statSync').mockImplementation(file=>({ino:inodes.get(String(file))??0n}) as unknown as fs.Stats)
  vi.spyOn(fs,'statfsSync').mockReturnValue({type:0x63677270n} as unknown as fs.StatsFs)
  vi.spyOn(fs,'openSync').mockImplementation((file,flags)=>{
    expect(Number(flags)&fs.constants.O_NOFOLLOW).not.toBe(0);expect(Number(flags)&fs.constants.O_NONBLOCK).not.toBe(0)
    const data=files.get(String(file));if(data===undefined)throw Object.assign(new Error('missing'),{code:'ENOENT'})
    const fd=next++;descriptors.set(fd,{file:String(file),data:Buffer.from(data),offset:0});return fd
  })
  vi.spyOn(fs,'fstatSync').mockImplementation(fd=>({uid:0,mode:0o100600,nlink:1,size:descriptors.get(fd)!.data.length,isFile:()=>true}) as fs.Stats)
  vi.spyOn(fs,'readSync').mockImplementation(((fd:number,buffer:Buffer,offset:number,length:number)=>{
    const d=descriptors.get(fd)!,size=Math.min(length,d.data.length-d.offset)
    d.data.copy(buffer,offset,d.offset,d.offset+size);d.offset+=size;return size
  }) as typeof fs.readSync)
  vi.spyOn(fs,'closeSync').mockImplementation(fd=>{expect(descriptors.delete(fd)).toBe(true)})
  const query=(args:string[])=>{
    const record=facts.get(args[1]);if(!record)throw new Error('missing manager')
    return args.filter(v=>v.startsWith('--property=')).map(v=>v.slice(11)).map(k=>k+'='+record[k]).join('\n')
  }
  vi.mocked(execFile).mockImplementation(((file:string,args:string[],options:any,callback:any)=>{
    expect(file).toBe('/usr/bin/systemctl');expect(options.timeout).toBe(5000)
    callback(null,query(args),'')
  }) as typeof execFile)
  vi.mocked(execFileSync).mockImplementation(((_file:string,args:string[])=>query(args)) as typeof execFileSync)
  const capacity=new LinuxExecutionObjectCapacity(state)
  const stats=(s:{cgroup_path:string},visible:number,dying:number)=>files.set('/sys/fs/cgroup'+s.cgroup_path+'/cgroup.stat',`nr_descendants ${visible}\nnr_dying_descendants ${dying}`)
  return {state,profile,target,capacity,files,inodes,facts,descriptors,save,stats}
}

describe('bounded Linux object capacity',()=>{
  function exitFixture() {
    const f=fixture(),first=f.target,second={parent:{parent:'crabot-other.slice',cgroup_path:'/crabot.slice/crabot-other.slice'},
      identity:{...first.identity,cgroup_inode:'105'}}
    const targets=[first,second],entries=new Map<string,string[]>()
    for(const target of targets) {
      const root='/sys/fs/cgroup'+target.parent.cgroup_path
      f.files.set(root+'/cgroup.max.descendants',String(f.profile.control_max_descendants))
      f.files.set(root+'/cgroup.stat','nr_descendants 0\nnr_dying_descendants 0')
      f.files.set(root+'/pids.max','256');f.files.set(root+'/cgroup.procs','')
      f.inodes.set(root,BigInt(target.identity.cgroup_inode));entries.set(root,[])
      f.facts.set(target.parent.parent,{Id:target.parent.parent,LoadState:'loaded',Transient:'yes',
        FragmentPath:'/run/systemd/transient/'+target.parent.parent,ControlGroup:target.parent.cgroup_path,InvocationID:target.identity.invocation_id,Job:''})
    }
    const stat=vi.mocked(fs.lstatSync).getMockImplementation()!
    vi.mocked(fs.lstatSync).mockImplementation(((file,...args)=>{
      const info=stat(file,...args)
      if(/\/cgroup\.(procs|threads|subtree_control)$/.test(String(file)))return {...info,isFile:()=>true,isDirectory:()=>false}
      return info
    }) as typeof fs.lstatSync)
    vi.spyOn(fs,'readdirSync').mockImplementation(((file)=> (entries.get(String(file))??[]).map(name=>({name,isDirectory:()=>true,isSymbolicLink:()=>false}))) as typeof fs.readdirSync)
    const native={inspectProcess:vi.fn((pid:number)=>({pid,owner:'62002'}))},idle=vi.fn(()=>true as const)
    const active=(index:number,pid:number)=>{
      const root='/sys/fs/cgroup'+targets[index].parent.cgroup_path,child=root+'/crabot-core-original.service'
      entries.set(root,['crabot-core-original.service']);entries.set(child,[])
      f.files.set(root+'/cgroup.stat','nr_descendants 1\nnr_dying_descendants 0');f.files.set(child+'/cgroup.procs',String(pid))
    }
    return {...f,targets,native,idle,active,entries,qualify:()=>f.capacity.qualifyCoreExit(targets,62001,native,idle)}
  }

  it('qualifies actual Core-parent absence while a different UID remains running in another fixed parent',async()=>{
    const f=exitFixture();f.active(1,222)
    const parents=f.targets.map(target=>({...target,parent:{...target.parent,memory_bytes:1073741824,nano_cpus:1000000000,pids:256}}))
    const verify=await f.capacity.qualifyCoreExit(parents,62001,f.native,f.idle)
    expect(verify()).toBe(true)
    expect(f.native.inspectProcess).toHaveBeenCalledWith(222)
    expect(vi.mocked(execFile).mock.calls.every(([program,args])=>program==='/usr/bin/systemctl'&&args?.[0]==='show')).toBe(true)
    expect(f.descriptors.size).toBe(0)
  })

  it('refuses the old UID in any fixed parent even when its saved Core record is idle',async()=>{
    const f=exitFixture();f.active(1,222);f.native.inspectProcess.mockReturnValue({pid:222,owner:'62001'})
    await expect(f.qualify()).rejects.toThrow('NOT_READY')
    expect(f.descriptors.size).toBe(0)
  })

  it('rechecks Native absence after qualification instead of treating an old sample as a permanent permit',async()=>{
    const f=exitFixture(),verify=await f.qualify()
    f.active(0,333);f.native.inspectProcess.mockReturnValue({pid:333,owner:'62001'})
    expect(()=>verify()).toThrow('NOT_READY')
  })

  it.each(['manager-job','parent-inode','delegated-file','missing-peer','descendant-count','idle','async-idle'] as const)(
    'refuses unverified Core/producer exit for %s',async problem=>{
      const f=exitFixture(),root='/sys/fs/cgroup'+f.targets[0].parent.cgroup_path
      if(problem==='manager-job')f.facts.get(f.targets[0].parent.parent)!.Job='112/start'
      if(problem==='parent-inode')f.inodes.set(root,999n)
      if(problem==='delegated-file'){
        const stat=vi.mocked(fs.lstatSync).getMockImplementation()!
        vi.mocked(fs.lstatSync).mockImplementation(((file,...args)=>String(file)===root+'/cgroup.procs'
          ?{...stat(file,...args),uid:62001}:stat(file,...args)) as typeof fs.lstatSync)
      }
      if(problem==='missing-peer'){f.active(0,333);f.native.inspectProcess.mockReturnValue(null as never)}
      if(problem==='descendant-count')f.files.set(root+'/cgroup.stat','nr_descendants 1\nnr_dying_descendants 0')
      if(problem==='idle')f.idle.mockImplementation(()=>{throw new Error('NOT_READY')})
      if(problem==='async-idle')f.idle.mockReturnValue(Promise.resolve(true) as never)
      await expect(f.qualify()).rejects.toThrow('NOT_READY');expect(f.descriptors.size).toBe(0)
    })

  it('qualifies the one original personal control parent without claiming other platform slots',async()=>{
    const f=exitFixture(),original=f.targets[0]
    const parent:ExecutionBackendRoleLimit={...original.parent,memory_bytes:1073741824,nano_cpus:1000000000,pids:256}
    const target={parent:{parent:parent.parent,cgroup_path:parent.cgroup_path},identity:original.identity}
    f.profile.max_control_slots=99
    f.profile.platform.max_descendants=8*f.profile.max_work_slots+4*f.profile.max_control_slots+f.profile.max_helpers+5
    f.save()
    f.active(1,222)
    await expect(f.capacity.qualifyPersonalCoreExit({...target,parent},62001,f.native,f.idle)).rejects.toThrow('NOT_READY')
    await expect(f.capacity.qualifyCoreExit([target],62001,f.native,f.idle)).rejects.toThrow('NOT_READY')
    const verify=await f.capacity.qualifyPersonalCoreExit(target,62001,f.native,f.idle)
    expect(verify()).toBe(true)
    expect(vi.mocked(execFile).mock.calls.map(([,args])=>args?.[1])).toEqual([target.parent.parent])
    expect(f.native.inspectProcess).not.toHaveBeenCalled()
    f.inodes.set('/sys/fs/cgroup'+target.parent.cgroup_path,999n)
    expect(()=>verify()).toThrow('NOT_READY')
    expect(f.descriptors.size).toBe(0)
  })

  it.each(['62001','62002','0'])('refuses a live descendant with UID %s in the original personal control parent',async owner=>{
    const f=exitFixture(),target=f.targets[0]
    const verify=await f.capacity.qualifyPersonalCoreExit(target,62001,f.native,f.idle)
    f.active(0,222)
    f.native.inspectProcess.mockReturnValue({pid:222,owner})
    expect(()=>verify()).toThrow('NOT_READY')
    await expect(f.capacity.qualifyPersonalCoreExit(target,62001,f.native,f.idle)).rejects.toThrow('NOT_READY')
    expect(f.native.inspectProcess).toHaveBeenCalledWith(222)
    expect(f.descriptors.size).toBe(0)
  })

  it('requires one original personal control parent and its original systemd invocation',async()=>{
    const f=exitFixture()
    for(const target of [undefined,[],f.targets]){
      await expect(f.capacity.qualifyPersonalCoreExit(target as never,62001,f.native,f.idle)).rejects.toThrow('NOT_READY')
    }
    expect(execFile).not.toHaveBeenCalled()
    f.facts.get(f.targets[0].parent.parent)!.InvocationID='c'.repeat(32)
    await expect(f.capacity.qualifyPersonalCoreExit(f.targets[0],62001,f.native,f.idle)).rejects.toThrow('NOT_READY')
    expect(f.descriptors.size).toBe(0)
  })

  it('requires the complete fixed control inventory before making any exit claim',async()=>{
    const f=exitFixture()
    await expect(f.capacity.qualifyCoreExit(f.targets.slice(0,1),62001,f.native,f.idle)).rejects.toThrow('NOT_READY')
    expect(execFile).not.toHaveBeenCalled()
  })

  it.each([200,201])('keeps the fixed control object ceiling at 200 for profile %s',count=>{
    const f=fixture();f.profile.max_control_slots=count
    f.profile.platform.max_descendants=8*f.profile.max_work_slots+4*count+f.profile.max_helpers+5;f.save()
    if(count===200){
      expect(()=>f.capacity.inventory(2,200,2)).not.toThrow()
      expect(()=>f.capacity.inventory(2,201,2)).toThrow('CAPACITY_WAIT')
    }else expect(()=>f.capacity.inventory(2,count,2)).toThrow('NOT_READY')
    expect(f.descriptors.size).toBe(0)
  })

  it('accepts five dying objects while reserving every possible new work object',async()=>{
    const f=fixture();f.stats(f.target.parent,0,5)
    await f.capacity.verify('work',f.target)
    f.capacity.verifyInHelper('work',f.target)
    expect(f.descriptors.size).toBe(0)
  })
  it('refuses one more than the local combined boundary and accepts equality',async()=>{
    const f=fixture();f.stats(f.target.parent,0,6);await f.capacity.verify('work',f.target)
    f.stats(f.target.parent,0,7);await expect(f.capacity.verify('work',f.target)).rejects.toThrow('CAPACITY_WAIT')
  })
  it.each(['platform','infrastructure','helpers'] as const)('includes visible, dying, and concurrent future %s producers',async role=>{
    const f=fixture(),s=f.profile[role]
    const reserve=role==='platform'?31:role==='infrastructure'?5:2
    f.stats(s,1,s.max_descendants-reserve-1);await f.capacity.verify('work',f.target)
    f.stats(s,1,s.max_descendants-reserve);await expect(f.capacity.verify('work',f.target)).rejects.toThrow('CAPACITY_WAIT')
    await f.capacity.verifyProtection()
  })
  it('keeps helper creation available when only the original work position is full',async()=>{
    const f=fixture();f.stats(f.target.parent,0,7)
    await f.capacity.verify('helper');f.capacity.verifyInHelper('helper')
    await expect(f.capacity.verify('work',f.target)).rejects.toThrow('CAPACITY_WAIT')
  })
  it.each(['helpers','platform'] as const)('checks the imminent helper in the existing %s object budget',async role=>{
    const f=fixture(),scope=f.profile[role],reserve=role==='helpers'?2:31
    f.stats(scope,0,scope.max_descendants-reserve-1)
    await f.capacity.verify('helper')
    expect(()=>f.capacity.verifyHelperLaunch([])).not.toThrow()
    f.stats(scope,0,scope.max_descendants-reserve)
    await f.capacity.verify('helper')
    expect(()=>f.capacity.verifyHelperLaunch([])).toThrow('CAPACITY_WAIT')
  })
  it('reserves room for an issued helper until its cgroup is visible',async()=>{
    const f=fixture(),scope=f.profile.helpers,unit='crabot-resource-'+'c'.repeat(32)+'.service'
    const present=vi.spyOn(fs,'existsSync').mockReturnValue(false)
    f.stats(scope,0,5)
    await f.capacity.verify('helper')
    expect(()=>f.capacity.verifyHelperLaunch([unit])).toThrow('CAPACITY_WAIT')
    present.mockImplementation(file=>file==='/sys/fs/cgroup'+scope.cgroup_path+'/'+unit)
    f.stats(scope,1,4)
    expect(()=>f.capacity.verifyHelperLaunch([unit])).not.toThrow()
  })
  it('reports the live object census without flooding the journal or allowing a blocked helper',async()=>{
    const f=fixture(),scope=f.profile.helpers
    const warn=vi.spyOn(console,'warn').mockImplementation(()=>{})
    f.stats(scope,0,scope.max_descendants-f.profile.max_helpers)
    await f.capacity.verify('helper')
    for(let attempt=0;attempt<2;attempt++)expect(()=>f.capacity.verifyHelperLaunch([])).toThrow('CAPACITY_WAIT')
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0][0]).toContain('scope=helpers visible=0 dying=6 reserve=3 limit=8')
    f.stats(scope,0,5)
    expect(()=>f.capacity.verifyHelperLaunch([])).not.toThrow()
  })
  it('bounds reserved catalog positions including pending provisioning and helper concurrency',()=>{
    const f=fixture();f.capacity.inventory(2,2,2)
    for(const row of [[3,2,2],[2,3,2],[2,2,3],[-1,0,0],[NaN,0,0]])expect(()=>f.capacity.inventory(...row as [number,number,number])).toThrow('CAPACITY_WAIT')
  })
  function retiredInfrastructure() {
    const f=fixture(),role=f.profile.infrastructure,group='/sys/fs/cgroup'+role.cgroup_path
    f.stats(role,0,9)
    for(const [name,value] of Object.entries({'cgroup.events':'populated 0\nfrozen 0','cgroup.procs':'',
      'pids.current':'0','memory.max':'536870912','memory.current':'419430400'}))f.files.set(group+'/'+name,value)
    const write=vi.fn(async(bytes:Buffer)=>{
      f.stats(role,0,5)
      throw Object.assign(new Error('partial reclaim'),{code:'EAGAIN'})
    })
    const handle={write,close:vi.fn(async()=>{}),stat:vi.fn(async()=>({isFile:()=>true,uid:0,mode:0o100200}))}
    const open=vi.spyOn(fs.promises,'open').mockResolvedValue(handle as unknown as Awaited<ReturnType<typeof fs.promises.open>>)
    return {...f,role,group,handle,open}
  }
  it('reclaims only empty retired infrastructure and counts the replacement generation plus the unchanged future reserve',async()=>{
    const f=retiredInfrastructure()
    await expect(f.capacity.recoverRetiredInfrastructureCache()).resolves.toBe(true)
    expect(f.open).toHaveBeenCalledWith(f.group+'/memory.reclaim',fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    expect(f.handle.write).toHaveBeenCalledOnce()
    expect(f.handle.write).toHaveBeenCalledWith(Buffer.from('419430400'))
    expect(f.handle.close).toHaveBeenCalledOnce()
    f.stats(f.role,3,5)
    await expect(f.capacity.verify('infrastructure')).resolves.toBeUndefined()
  })
  it('does not finish upgrade cache recovery with room for services but too little room for the configured work proxies',async()=>{
    const f=retiredInfrastructure()
    f.stats(f.role,0,7)
    await expect(f.capacity.recoverRetiredInfrastructureCache()).resolves.toBe(true)
    expect(f.handle.write).toHaveBeenCalledOnce()
    f.stats(f.role,3+f.profile.max_work_slots,5)
    await expect(f.capacity.verify('infrastructure')).resolves.toBeUndefined()
  })
  it.each(['live','populated','pid','process','inode','job','memory'] as const)('does not reclaim unverified infrastructure for %s',async fault=>{
    const f=retiredInfrastructure()
    if(fault==='live')f.stats(f.role,1,9)
    if(fault==='populated')f.files.set(f.group+'/cgroup.events','populated 1\nfrozen 0')
    if(fault==='pid')f.files.set(f.group+'/pids.current','1')
    if(fault==='process')f.files.set(f.group+'/cgroup.procs','888')
    if(fault==='inode')f.inodes.set(f.group,999n)
    if(fault==='job')f.facts.get(f.role.parent)!.Job='11/start'
    if(fault==='memory')f.files.set(f.group+'/memory.current','536870913')
    await expect(f.capacity.recoverRetiredInfrastructureCache()).rejects.toThrow('NOT_READY')
    expect(f.handle.write).not.toHaveBeenCalled()
  })
  it.each([false,true])('bounds infrastructure cache attempts and keeps actual capacity blocked after unproved reclaim, error %s',async error=>{
    vi.useFakeTimers({toFake:['setTimeout','performance']})
    const f=retiredInfrastructure()
    f.handle.write.mockImplementation(async bytes=>{
      if(error)throw Object.assign(new Error('private kernel error'),{code:'EIO'})
      return {bytesWritten:bytes.length} as never
    })
    const pending=f.capacity.recoverRetiredInfrastructureCache()
    await vi.runAllTimersAsync()
    await expect(pending).resolves.toBe(false)
    expect(f.handle.write).toHaveBeenCalledTimes(error?1:2)
    expect(f.handle.close).toHaveBeenCalledTimes(error?1:2)
    f.stats(f.role,3,9)
    await expect(f.capacity.verify('infrastructure')).rejects.toThrow('CAPACITY_WAIT')
  })
  it('rechecks the exact parent after opening its reclaim file, before writing',async()=>{
    const f=retiredInfrastructure()
    f.handle.stat.mockImplementation(async()=>{f.inodes.set(f.group,999n);return {isFile:()=>true,uid:0,mode:0o100200}})
    await expect(f.capacity.recoverRetiredInfrastructureCache()).rejects.toThrow('NOT_READY')
    expect(f.handle.write).not.toHaveBeenCalled();expect(f.handle.close).toHaveBeenCalledOnce()
  })
  it('recovers budget for a verified empty helper group after a bounded cache write reports EAGAIN', async () => {
    const f=fixture(), role=f.profile.helpers
    const group='/sys/fs/cgroup'+role.cgroup_path
    f.stats(role,0,6)
    f.files.set(group+'/cgroup.events','populated 0\nfrozen 0')
    const write=vi.fn(async () => {
      f.stats(role,0,2)
      throw Object.assign(new Error('partial reclaim'),{code:'EAGAIN'})
    })
    const close=vi.fn(async()=>{})
    const stat=vi.fn(async()=>({isFile:()=>true,uid:0,mode:0o100200}))
    const open=vi.spyOn(fs.promises,'open').mockResolvedValue({write,close,stat} as unknown as Awaited<ReturnType<typeof fs.promises.open>>)
    expect(()=>f.capacity.verifyHelperLaunch([])).toThrow('CAPACITY_WAIT')
    await expect(f.capacity.recoverIdleHelperCache([])).resolves.toBe(true)
    expect(open).toHaveBeenCalledOnce()
    expect(open).toHaveBeenCalledWith(group+'/memory.reclaim',
      fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK)
    expect(write).toHaveBeenCalledOnce()
    expect(write).toHaveBeenCalledWith(Buffer.from('262144'))
    expect(close).toHaveBeenCalledOnce()
    expect(()=>f.capacity.verifyHelperLaunch([])).not.toThrow()
  })
  it('uses a fresh helper census when the kernel frees capacity before any reclaim write', async () => {
    const f = fixture(), scope = f.profile.helpers
    const occupied = scope.max_descendants - f.profile.max_helpers
    const open = vi.spyOn(fs.promises, 'open')
    f.stats(scope, 0, occupied)
    expect(() => f.capacity.verifyHelperLaunch([])).toThrow('CAPACITY_WAIT')

    f.stats(scope, 0, occupied - 1)
    await expect(f.capacity.recoverIdleHelperCache([])).resolves.toBe(true)
    expect(open).not.toHaveBeenCalled()
    expect(() => f.capacity.verifyHelperLaunch([])).not.toThrow()
  })
  it('does not write helper cache with live or in-flight work', async () => {
    const f=fixture(), role=f.profile.helpers
    const group='/sys/fs/cgroup'+role.cgroup_path
    const open=vi.spyOn(fs.promises,'open')
    f.stats(role,0,6)
    f.files.set(group+'/cgroup.events','populated 0\nfrozen 0')
    await expect(f.capacity.recoverIdleHelperCache(['crabot-resource-'+'c'.repeat(32)+'.service'])).resolves.toBe(false)
    f.files.set(group+'/cgroup.events','populated 1\nfrozen 0')
    await expect(f.capacity.recoverIdleHelperCache([])).resolves.toBe(false)
    f.stats(role,1,5)
    await expect(f.capacity.recoverIdleHelperCache([])).resolves.toBe(false)
    expect(open).not.toHaveBeenCalled()
  })
  it.each([true, false])('performs at most two spaced cache writes when the first leaves insufficient room, recovered %s', async recovered => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'performance'] })
    const f = fixture(), role = f.profile.helpers
    const group = '/sys/fs/cgroup' + role.cgroup_path
    role.max_descendants = 4
    f.save()
    f.files.set(group + '/cgroup.max.descendants', '4')
    f.files.set(group + '/cgroup.events', 'populated 0\nfrozen 0')
    f.stats(role, 0, 2)
    const writeTimes: number[] = []
    const write = vi.fn(async (bytes: Buffer) => {
      expect(bytes).toEqual(Buffer.from('262144'))
      writeTimes.push(performance.now())
      if (recovered) f.stats(role, 0, writeTimes.length === 1 ? 1 : 0)
      throw Object.assign(new Error('partial reclaim'), { code: 'EAGAIN' })
    })
    const handle = { write, close: vi.fn(async () => {}), stat: vi.fn(async () => ({ isFile: () => true, uid: 0, mode: 0o100200 })) }
    const open = vi.spyOn(fs.promises, 'open').mockResolvedValue(handle as unknown as Awaited<ReturnType<typeof fs.promises.open>>)
    const recovery = f.capacity.recoverIdleHelperCache([])
    await vi.runAllTimersAsync()
    await expect(recovery).resolves.toBe(recovered)
    expect(open).toHaveBeenCalledTimes(2)
    expect(handle.close).toHaveBeenCalledTimes(2)
    expect(writeTimes[1] - writeTimes[0]).toBeGreaterThanOrEqual(1000)
    if (recovered) {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false)
      expect(() => f.capacity.verifyHelperLaunch(['crabot-resource-' + 'c'.repeat(32) + '.service'])).not.toThrow()
    } else expect(() => f.capacity.verifyHelperLaunch([])).toThrow('CAPACITY_WAIT')
  })
  it('closes the cache file without writing if the file is not root protected',async()=>{
    const f=fixture(),role=f.profile.helpers
    f.stats(role,0,6)
    f.files.set('/sys/fs/cgroup'+role.cgroup_path+'/cgroup.events','populated 0\nfrozen 0')
    const handle={write:vi.fn(),close:vi.fn(async()=>{}),stat:vi.fn(async()=>({isFile:()=>true,uid:0,mode:0o100222}))}
    vi.spyOn(fs.promises,'open').mockResolvedValue(handle as unknown as Awaited<ReturnType<typeof fs.promises.open>>)
    await expect(f.capacity.recoverIdleHelperCache([])).resolves.toBe(false)
    expect(handle.write).not.toHaveBeenCalled()
    expect(handle.close).toHaveBeenCalledOnce()
  })
  it('keeps dispatch blocked while both preparations await the same cache recovery',async()=>{
    const f=fixture(),role=f.profile.helpers
    f.stats(role,0,6)
    f.files.set('/sys/fs/cgroup'+role.cgroup_path+'/cgroup.events','populated 0\nfrozen 0')
    let finish!:()=>void
    const write=vi.fn(async(data:Buffer)=>{
      await new Promise<void>(resolve=>{finish=resolve})
      return {bytesWritten:data.length}
    })
    const handle={write,close:vi.fn(async()=>{}),stat:vi.fn(async()=>({isFile:()=>true,uid:0,mode:0o100200}))}
    const open=vi.spyOn(fs.promises,'open').mockResolvedValue(handle as unknown as Awaited<ReturnType<typeof fs.promises.open>>)
    const pending=f.capacity.recoverIdleHelperCache([])
    await vi.waitFor(()=>expect(finish).toBeTypeOf('function'))
    f.stats(role,0,0)
    expect(()=>f.capacity.verifyHelperLaunch([])).toThrow('CAPACITY_WAIT')
    const sibling=f.capacity.recoverIdleHelperCache([])
    try {
      expect(await Promise.race([sibling,Promise.resolve('waiting')])).toBe('waiting')
      await expect(f.capacity.recoverIdleHelperCache(['crabot-resource-'+'c'.repeat(32)+'.service'])).resolves.toBe(false)
    } finally {
      finish()
      await Promise.allSettled([pending,sibling])
    }
    await expect(Promise.all([pending,sibling])).resolves.toEqual([true,true])
    expect(open).toHaveBeenCalledOnce()
    expect(write).toHaveBeenCalledOnce()
    expect(handle.close).toHaveBeenCalledOnce()
    expect(()=>f.capacity.verifyHelperLaunch([])).not.toThrow()
  })
  it.each(['missing','duplicate','negative','unsafe','max','inode','boot','invocation','job','alias'] as const)('rejects unknown or changed %s facts',async reason=>{
    const f=fixture(),s=f.profile.platform,dir='/sys/fs/cgroup'+s.cgroup_path
    if(reason==='missing')f.files.delete(dir+'/cgroup.stat')
    if(reason==='duplicate')f.files.set(dir+'/cgroup.stat','nr_descendants 0\nnr_descendants 0\nnr_dying_descendants 0')
    if(reason==='negative')f.files.set(dir+'/cgroup.stat','nr_descendants -1\nnr_dying_descendants 0')
    if(reason==='unsafe')f.files.set(dir+'/cgroup.stat','nr_descendants 9007199254740992\nnr_dying_descendants 0')
    if(reason==='max')f.files.set(dir+'/cgroup.max.descendants','max')
    if(reason==='inode')f.inodes.set(dir,900n)
    if(reason==='boot')f.files.set('/proc/sys/kernel/random/boot_id','c0000000-0000-4000-8000-000000000001')
    if(reason==='invocation')f.facts.get(s.parent)!.InvocationID='b'.repeat(32)
    if(reason==='job')f.facts.get(s.parent)!.Job='1 /some/job'
    if(reason==='alias')vi.spyOn(fs,'realpathSync').mockImplementation(file=>String(file)===dir?'/other':String(file))
    await expect(f.capacity.verify('work',f.target)).rejects.toThrow()
    expect(f.descriptors.size).toBe(0)
  })
  it('does not silently adopt a changed protected configuration after an earlier success',async()=>{
    const f=fixture();await f.capacity.verify('work',f.target)
    f.profile.work_max_descendants=20;f.save()
    await expect(f.capacity.verify('work',f.target)).rejects.toThrow('NOT_READY')
  })
  it.each(['producer','field','shared','local','overlap'] as const)('refuses unqualified profile %s',async reason=>{
    const f=fixture()
    if(reason==='producer')Object.assign(f.profile,{producer:'future-unqualified'})
    if(reason==='field')delete (f.profile as any).max_helpers
    if(reason==='shared')f.profile.platform.max_descendants=30
    if(reason==='local')f.profile.work_max_descendants=5
    if(reason==='overlap')f.profile.infrastructure=f.profile.helpers
    f.save();await expect(f.capacity.verify('work',f.target)).rejects.toThrow('NOT_READY')
  })
  it('requires a real bounded protected configuration instead of choosing a default',async()=>{
    const f=fixture();f.files.delete(f.state+'/object-capacity.json')
    await expect(f.capacity.verify('helper')).rejects.toThrow()
    expect(execFile).not.toHaveBeenCalled()
  })
})
