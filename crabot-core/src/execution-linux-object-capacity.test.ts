import fs from 'node:fs'
import { execFile, execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxExecutionObjectCapacity } from './execution-linux-object-capacity.js'
import type { LinuxExecutionObjectCapacityProfile } from './execution-linux-object-types.js'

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
