import fs from 'node:fs'
import { executionShutdownConfig,executionShutdownDropIn } from './execution-systemd-shutdown.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { installedExecutionPoolSlice } from './execution-installed-pool-slice.js'
import type { LinuxExecutionPlannedPoolSlot } from './execution-slot-pool-preparation-types.js'
const command=vi.hoisted(()=>vi.fn())
vi.mock('node:child_process',()=>({execFile:(...args:unknown[])=>command(...args)}))

const id='54000000-0000-4000-8000-000000000001',boot='54000000-0000-4000-8000-000000000002'
const plan=():LinuxExecutionPlannedPoolSlot=>({baseline:{baseline_id:id,pool_id:id,slot_id:1,kind:'control',resources:{memory_bytes:134217728,pids:4},
  commitment_resources:{memory_bytes:939524096,pids:252}},parent:{parent:'crabot-execution-cslot1.slice',cgroup_path:'/crabot.slice/crabot-execution.slice/crabot-execution-cslot1.slice',
  memory_bytes:134217728,pids:4,nano_cpus:1000000000}})
afterEach(()=>{vi.restoreAllMocks();command.mockReset()})
describe('neutral fixed native pool slice authority boundaries',()=>{
  function parked(kind:'control'|'work'='control'){
    // Actual systemd/kernel I/O are observation seams; this tests the bounded readback gate, not Linux acceptance.
    vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0);vi.spyOn(process,'geteuid').mockReturnValue(0)
    const p=plan()
    if(kind==='work'){p.baseline.kind='work';p.parent.parent='crabot-execution-wslot1.slice';p.parent.cgroup_path='/crabot.slice/crabot-execution.slice/'+p.parent.parent}
    const group='/sys/fs/cgroup'+p.parent.cgroup_path,config=executionShutdownDropIn(p.parent.parent),identity={boot_id:boot,cgroup_inode:'77',invocation_id:'a'.repeat(32)}
    const values=new Map<string,string>([['/proc/sys/kernel/random/boot_id',boot],[config,executionShutdownConfig],
      [group+'/memory.max',String(p.parent.memory_bytes)],[group+'/memory.swap.max','0'],[group+'/pids.max','4'],[group+'/cgroup.max.descendants','8'],
      [group+'/cgroup.procs',''],[group+'/cgroup.threads',''],[group+'/cgroup.events','populated 0\nfrozen 0'],[group+'/pids.current','0'],
      [group+'/cgroup.stat','nr_descendants 0\nnr_dying_descendants 1'],[group+'/memory.current','134217728'],[group+'/cpu.max','100000 100000']])
    const facts={Id:p.parent.parent,LoadState:'loaded',Transient:'yes',FragmentPath:'/run/systemd/transient/'+p.parent.parent,ControlGroup:p.parent.cgroup_path,
      InvocationID:identity.invocation_id,Job:'',Description:'original-operation',DefaultDependencies:'no',DropInPaths:config,Before:'',Conflicts:'',
      MemoryMax:String(p.parent.memory_bytes),TasksMax:'4'}
    command.mockImplementation((_file:unknown,_args:unknown,_options:unknown,callback:(error:null,text:string)=>void)=>
      callback(null,Object.entries(facts).map(([k,v])=>k+'='+v).join('\n')))
    vi.spyOn(fs,'realpathSync').mockImplementation(((p:unknown)=>p) as typeof fs.realpathSync)
    vi.spyOn(fs,'lstatSync').mockImplementation((()=>({uid:0,mode:0o40755,isDirectory:()=>true})) as unknown as typeof fs.lstatSync)
    vi.spyOn(fs,'statSync').mockImplementation((()=>({ino:77n})) as unknown as typeof fs.statSync)
    vi.spyOn(fs,'statfsSync').mockImplementation((()=>({type:0x63677270n})) as unknown as typeof fs.statfsSync)
    const files=new Map<number,{bytes:Buffer;offset:number}>();let next=10
    vi.spyOn(fs,'openSync').mockImplementation(((file:string)=>{const value=values.get(file)
      if(value===undefined&&!/\/cgroup\.(procs|threads|subtree_control)$/.test(file))throw Error('unexpected read '+file)
      const fd=next++;files.set(fd,{bytes:Buffer.from(value??''),offset:0});return fd}) as typeof fs.openSync)
    vi.spyOn(fs,'fstatSync').mockImplementation((()=>({uid:0,mode:0o100444,nlink:1,isFile:()=>true})) as unknown as typeof fs.fstatSync)
    vi.spyOn(fs,'readSync').mockImplementation(((fd:number,buffer:Buffer,offset:number,length:number)=>{
      const f=files.get(fd)!,n=Math.min(length,f.bytes.length-f.offset);f.bytes.copy(buffer,offset,f.offset,f.offset+n);f.offset+=n;return n
    }) as typeof fs.readSync)
    vi.spyOn(fs,'closeSync').mockImplementation(fd=>{files.delete(fd)})
    const write=vi.spyOn(fs,'writeFileSync').mockImplementation(()=>{}),create=vi.spyOn(fs,'mkdirSync').mockImplementation(()=>undefined)
    const runtime=(fault?:string)=>{
      const directory='/run/systemd/transient/'+p.parent.parent+'.d/',description=(kind==='control'?'crabot-control-pool-operation-':'crabot-resource-operation-')+id
      facts.Description=description
      const overrides=[['MemoryMax','[Slice]','134217728'],['TasksMax','[Slice]','4'],['Description','[Unit]',description]]
      facts.DropInPaths=[config,...overrides.map(([key])=>directory+'50-'+key+'.conf')].join(' ')
      for(const [key,section,value] of overrides)values.set(directory+'50-'+key+'.conf','# Created via PID1\n'+section+'\n'+key+'='+value+'\n')
      if(fault==='value')values.set(directory+'50-MemoryMax.conf','[Slice]\nMemoryMax=268435456\n')
      if(fault==='directive')values.set(directory+'50-TasksMax.conf','[Slice]\nTasksMax=4\nDelegate=yes\n')
      if(fault==='section')values.set(directory+'50-Description.conf','[Service]\nDescription='+description+'\n')
      if(fault==='path')facts.DropInPaths+=' '+directory+'50-Delegate.conf'
      if(fault==='duplicate')facts.DropInPaths+=' '+directory+'50-MemoryMax.conf'
      if(fault==='description')facts.Description='unexpected-user-label'
    }
    return {values,facts,group,identity,write,create,runtime,native:installedExecutionPoolSlice(p,boot,8,'original-operation',()=>{})}
  }
  it('qualifies a used parked parent with original identity and only verified bounded PID1 property overrides',async()=>{
    const f=parked();f.runtime()
    expect(await f.native.observeParked(f.identity)).toEqual(f.identity)
    await expect(f.native.observe()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.write).not.toHaveBeenCalled();expect(f.create).not.toHaveBeenCalled()
  })
  it.each([50,100])('accepts only the fixed work CPU share %s without granting new execution',async weight=>{
    const f=parked('work');f.runtime()
    const file='/run/systemd/transient/'+f.facts.Id+'.d/50-CPUWeight.conf'
    f.facts.DropInPaths+=' '+file;f.values.set(file,'# Created via PID1\n[Slice]\nCPUWeight='+weight+'\n')
    expect(await f.native.observeParked(f.identity)).toEqual(f.identity)
    expect(f.write).not.toHaveBeenCalled();expect(f.create).not.toHaveBeenCalled()
  })
  it.each([50,100])('recognizes a current CPU-only override %s before any resource operation',async weight=>{
    const f=parked('work'),file='/run/systemd/transient/'+f.facts.Id+'.d/50-CPUWeight.conf'
    f.facts.DropInPaths+=' '+file;f.values.set(file,'[Slice]\nCPUWeight='+weight+'\n')
    f.values.set(f.group+'/cgroup.stat','nr_descendants 0\nnr_dying_descendants 0')
    expect(await f.native.observe()).toEqual(f.identity)
    expect(f.write).not.toHaveBeenCalled();expect(f.create).not.toHaveBeenCalled()
  })
  it('does not accept unrelated fresh overrides together with a valid CPU share',async()=>{
    const f=parked('work'),directory='/run/systemd/transient/'+f.facts.Id+'.d/'
    f.facts.DropInPaths+=' '+directory+'50-CPUWeight.conf '+directory+'50-MemoryMax.conf'
    f.values.set(directory+'50-CPUWeight.conf','[Slice]\nCPUWeight=100\n')
    f.values.set(directory+'50-MemoryMax.conf','[Slice]\nMemoryMax=134217728\n')
    await expect(f.native.observe()).rejects.toThrow('OUTCOME_UNKNOWN')
  })
  it.each(['control','weight','directive','section'] as const)('rejects an unapproved CPU override: %s',async fault=>{
    const f=parked(fault==='control'?'control':'work');f.runtime()
    const file='/run/systemd/transient/'+f.facts.Id+'.d/50-CPUWeight.conf'
    const body=fault==='weight'?'[Slice]\nCPUWeight=10000':fault==='directive'?'[Slice]\nCPUWeight=50\nDelegate=yes':fault==='section'?'[Service]\nCPUWeight=50':'[Slice]\nCPUWeight=50'
    f.facts.DropInPaths+=' '+file;f.values.set(file,body+'\n')
    await expect(f.native.observeParked(f.identity)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.write).not.toHaveBeenCalled();expect(f.create).not.toHaveBeenCalled()
  })
  it.each(['value','directive','section','path','duplicate','description'])('refuses changed runtime property %s',async fault=>{
    const f=parked();f.runtime(fault)
    await expect(f.native.observeParked(f.identity)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.write).not.toHaveBeenCalled();expect(f.create).not.toHaveBeenCalled()
  })
  it('observes an exact empty parked B parent with bounded charged dying objects while fresh creation still requires zero',async()=>{
    const f=parked()
    expect(await f.native.observeParked(f.identity)).toEqual(f.identity)
    await expect(f.native.observe()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.write).not.toHaveBeenCalled();expect(f.create).not.toHaveBeenCalled()
  })
  it.each(['memory','pids','process','descendants','dying','identity','description','limit'] as const)('refuses a parked %s violation without modifying it',async fault=>{
    const f=parked()
    if(fault==='memory')f.values.set(f.group+'/memory.current','134217729')
    if(fault==='pids')f.values.set(f.group+'/pids.current','1')
    if(fault==='process')f.values.set(f.group+'/cgroup.procs','123')
    if(fault==='descendants')f.values.set(f.group+'/cgroup.stat','nr_descendants 1\nnr_dying_descendants 0')
    if(fault==='dying')f.values.set(f.group+'/cgroup.stat','nr_descendants 0\nnr_dying_descendants 9')
    if(fault==='identity')f.identity.invocation_id='b'.repeat(32)
    if(fault==='description')f.facts.Description='other-operation'
    if(fault==='limit')f.values.set(f.group+'/memory.max','268435456')
    await expect(f.native.observeParked(f.identity)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.write).not.toHaveBeenCalled();expect(f.create).not.toHaveBeenCalled()
  })
  it.each(['parent','path','boot','maximum','description'] as const)('rejects non-fixed %s before any OS operation',field=>{
    const p=plan(),read=vi.spyOn(fs,'realpathSync');let b=boot,max=8,description='original-operation'
    if(field==='parent')p.parent.parent='system.slice'
    if(field==='path')p.parent.cgroup_path='/system.slice/crabot-execution-cslot1.slice'
    if(field==='boot')b='not-a-boot'
    if(field==='maximum')max=1048577
    if(field==='description')description='operation\nExtra=effect'
    expect(()=>installedExecutionPoolSlice(p,b,max,description,()=>{})).toThrow()
    expect(read).not.toHaveBeenCalled()
  })

  it.each(['assertFresh','create','observe'] as const)('cannot %s without the original caller write authority',async action=>{
    vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0);vi.spyOn(process,'geteuid').mockReturnValue(0)
    const read=vi.spyOn(fs,'realpathSync'),write=vi.spyOn(fs,'mkdirSync'),owner=vi.fn(()=>{throw new Error('original write owner lost')})
    const native=installedExecutionPoolSlice(plan(),boot,8,'original-operation',owner)
    await expect(native[action]()).rejects.toThrow('write owner lost')
    expect(owner).toHaveBeenCalledOnce();expect(read).not.toHaveBeenCalled();expect(write).not.toHaveBeenCalled()
  })

  it.each(['assertFresh','create','observe'] as const)('rejects a stale boot before %s touches a resource',async action=>{
    vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0);vi.spyOn(process,'geteuid').mockReturnValue(0)
    const open=vi.spyOn(fs,'openSync').mockReturnValue(10),write=vi.spyOn(fs,'mkdirSync'),actual=Buffer.from(id);let offset=0
    vi.spyOn(fs,'fstatSync').mockReturnValue({uid:0,mode:0o444,isFile:()=>true} as fs.Stats)
    vi.spyOn(fs,'readSync').mockImplementation(((fd:number,buffer:Buffer,start:number,length:number)=>{
      const count=Math.min(length,actual.length-offset);actual.copy(buffer,start,offset,offset+count);offset+=count;return count
    }) as typeof fs.readSync)
    vi.spyOn(fs,'closeSync').mockImplementation(()=>{})
    await expect(installedExecutionPoolSlice(plan(),boot,8,'original-operation',()=>{})[action]()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(open).toHaveBeenCalledOnce();expect(open.mock.calls[0][0]).toBe('/proc/sys/kernel/random/boot_id');expect(write).not.toHaveBeenCalled()
  })
})
