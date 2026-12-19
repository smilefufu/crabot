import { afterEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { LinuxExecutionServiceAuthority } from './execution-linux-service-authority.js'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
afterEach(() => { vi.restoreAllMocks();vi.clearAllMocks() })

function fixture() {
  vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0);vi.spyOn(process,'geteuid').mockReturnValue(0)
  const unit = 'crabot-execution.service', parent = '/crabot.slice/crabot-infrastructure.slice', group = parent + '/' + unit
  const fragment = Buffer.from('[Service]\nType=exec\nUser=root\nGroup=root\nExecStart=:/fixed/crabot _execution-service\n')
  const definition: ConstructorParameters<typeof LinuxExecutionServiceAuthority>[1] = { unit, fragment:'/etc/systemd/system/'+unit,
    fragment_sha256:createHash('sha256').update(fragment).digest('hex'), start:{path:'/fixed/crabot',argv:['/fixed/crabot','_execution-service']},
    executable:'/fixed/node',uid:0,gid:0,limits:{memory_bytes:134217728,pids:32,nano_cpus:500000000},
    parent:{parent:'crabot-infrastructure.slice',cgroup_path:parent,memory_bytes:536870912,pids:128,nano_cpus:2000000000},
    parent_identity:{boot_id:'a0000000-0000-4000-8000-000000000001',cgroup_inode:'101',invocation_id:'a'.repeat(32)} }
  const peer = {pid:2200,parent:1,owner:'0',started:'original',executable:'/fixed/node'}, args=['/fixed/node','/fixed/execution-service.mjs']
  const native = {inspectProcess:vi.fn(():typeof peer|null => ({...peer})),inspectProcessArguments:vi.fn(() => [...args])}, assertOwner=vi.fn()
  const manager = {Id:unit,LoadState:'loaded',Transient:'no',FragmentPath:definition.fragment,DropInPaths:'',NeedDaemonReload:'no',MainPID:String(peer.pid),
    InvocationID:'b'.repeat(32),ControlGroup:group,Job:'',ActiveState:'active',SubState:'running',User:'root',Group:'root',NoNewPrivileges:'yes',Type:'exec',
    MemoryMax:String(definition.limits.memory_bytes),MemorySwapMax:'0',TasksMax:String(definition.limits.pids)}
  const parentFacts = {Id:definition.parent.parent,InvocationID:definition.parent_identity.invocation_id,ControlGroup:parent,Job:'',
    MemoryMax:String(definition.parent.memory_bytes),MemorySwapMax:'0',TasksMax:String(definition.parent.pids)}
  const execution = {type:'a(sasasttttuii)',data:[['/fixed/crabot',['/fixed/crabot','_execution-service'],['no-env-expand'],0,0,0,0,0,0,0]] as any[]}
  const files = new Map<string,Buffer>([[definition.fragment,fragment],['/proc/sys/kernel/random/boot_id',Buffer.from(definition.parent_identity.boot_id)],
    ['/proc/'+peer.pid+'/cgroup',Buffer.from('0::'+group)],['/proc/'+peer.pid+'/status',Buffer.from('Uid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nNoNewPrivs:\t1\n')]])
  for (const [path,budget] of [[parent,definition.parent],[group,definition.limits]] as const) {
    for (const [file,value] of Object.entries({'memory.max':String(budget.memory_bytes),'memory.swap.max':'0','pids.max':String(budget.pids),
      'cpu.max':String(budget.nano_cpus/10000)+' 100000'})) files.set('/sys/fs/cgroup'+path+'/'+file,Buffer.from(value))
  }
  const inodes = new Map([['/sys/fs/cgroup'+parent,101n],['/sys/fs/cgroup'+group,102n]])
  const nodes = new Map<string,Partial<fs.Stats>>()
  const node = (file:string) => ({uid:0,mode:0o755,nlink:1,isDirectory:()=>!files.has(file)&&!file.includes('/cgroup.'),isFile:()=>files.has(file)||file.includes('/cgroup.'),...nodes.get(file)}) as fs.Stats
  vi.spyOn(fs,'realpathSync').mockImplementation(file=>String(file))
  vi.spyOn(fs,'lstatSync').mockImplementation(file=>node(String(file)))
  vi.spyOn(fs,'statSync').mockImplementation(((file:fs.PathLike)=>({ino:inodes.get(String(file))??1n})) as typeof fs.statSync)
  vi.spyOn(fs,'statfsSync').mockReturnValue({type:0x63677270n} as never)
  const descriptors = new Map<number,{path:string;offset:number}>();let next=10
  vi.spyOn(fs,'openSync').mockImplementation(file=>{
    if (!files.has(String(file))) throw Object.assign(new Error('fixture read missing'),{code:'ENOENT'})
    const fd=next++;descriptors.set(fd,{path:String(file),offset:0});return fd
  })
  vi.spyOn(fs,'fstatSync').mockImplementation(fd=>node(descriptors.get(fd)!.path))
  vi.spyOn(fs,'readSync').mockImplementation(((fd:number,buffer:Buffer,offset:number,length:number)=>{
    const d=descriptors.get(fd)!,content=files.get(d.path)!,size=Math.min(length,content.length-d.offset)
    content.copy(buffer,offset,d.offset,d.offset+size);d.offset+=size;return size
  }) as typeof fs.readSync)
  vi.spyOn(fs,'closeSync').mockImplementation(fd=>{expect(descriptors.delete(fd)).toBe(true)})
  const effects: Array<()=>void>=[]
  vi.mocked(execFile).mockImplementation(((program:string,parameters:string[],options:unknown,callback:(e:Error|null,text:string)=>void)=>{
    const output=program==='/usr/bin/busctl'?JSON.stringify(execution):Object.entries(parameters.includes(unit)?manager:parentFacts).map(([k,v])=>k+'='+v).join('\n')
    queueMicrotask(()=>{effects.shift()?.();callback(null,output)})
    return {} as never
  }) as unknown as typeof execFile)
  const service = new LinuxExecutionServiceAuthority(native,definition,assertOwner)
  return {service,native,peer,args,definition,manager,parentFacts,execution,files,inodes,nodes,effects,assertOwner,descriptors,group,parent,
    make:()=>new LinuxExecutionServiceAuthority(native,definition,assertOwner)}
}

describe('fixed platform service original identity source',()=>{
  it('binds the exact loaded command and returns a copy while rechecking original kernel facts',async()=>{
    const f=fixture(),peer=await f.service.claim();expect(peer).toEqual(f.peer);expect(execFile).toHaveBeenCalledTimes(4)
    Object.assign(peer!,{started:'caller edit'});expect(f.service.current()).toEqual(f.peer);expect(execFile).toHaveBeenCalledTimes(4)
    expect(f.service.currentResourceFacts()).toEqual({ ...f.peer, boot_id:f.definition.parent_identity.boot_id,
      cgroup_inode:'102', invocation_id:f.manager.InvocationID })
    expect(f.descriptors.size).toBe(0)
    expect(vi.mocked(execFile).mock.calls.every(([,args,options])=>args?.includes('--system')&&(options as any).timeout===5000)).toBe(true)
  })
  it('does not adopt a replacement process or unit under the same name after binding',async()=>{
    const f=fixture();await f.service.claim();f.peer.started='replacement'
    expect(f.service.currentResourceFacts()).toBeNull()
    expect(await f.service.claim()).toBeNull();expect(f.service.current()).toBeNull();expect(f.service.lastFailure).toBe('PROCESS_CHANGED')
    expect(execFile).toHaveBeenCalledTimes(4)
  })
  it('checks a departed original process before attempting to read its missing arguments',async()=>{
    const f=fixture();expect(await f.service.claim()).toEqual(f.peer)
    f.native.inspectProcess.mockReturnValue(null)
    f.native.inspectProcessArguments.mockClear().mockImplementation(()=>{throw Error('process arguments no longer exist')})
    expect(f.service.current()).toBeNull();expect(f.service.lastFailure).toBe('PROCESS_CHANGED')
    expect(f.native.inspectProcessArguments).not.toHaveBeenCalled()
  })
  it('shares only one bounded initial observation across concurrent callers',async()=>{
    const f=fixture();const results=await Promise.all([f.service.claim(),f.service.claim()])
    expect(results).toEqual([f.peer,f.peer]);expect(execFile).toHaveBeenCalledTimes(4)
  })
  it('captures its fixed definition before any asynchronous wait',async()=>{
    const f=fixture();f.definition.start.argv=['/arbitrary/node'];f.definition.executable='/arbitrary/node'
    expect(await f.service.claim()).toEqual(f.peer)
  })
  it.each(['MainPID','InvocationID','ControlGroup','Job','FragmentPath','DropInPaths','NeedDaemonReload','Transient','User','Group',
    'NoNewPrivileges','Type','MemoryMax','MemorySwapMax','TasksMax','ActiveState','SubState'])('rejects changed manager field %s',async field=>{
    const f=fixture();(f.manager as Record<string,string>)[field]='unverified'
    expect(await f.service.claim()).toBeNull();expect(f.service.current()).toBeNull();expect(f.descriptors.size).toBe(0)
  })
  it.each(['InvocationID','ControlGroup','Job','MemoryMax','MemorySwapMax','TasksMax'])('rejects changed original parent field %s',async field=>{
    const f=fixture();(f.parentFacts as Record<string,string>)[field]='unverified'
    expect(await f.service.claim()).toBeNull();expect(f.service.lastFailure).toBe('RESOURCE_UNVERIFIED')
  })
  it.each(['path','argv','flags','multiple','signature','truncated'])('rejects an unqualified structured start command: %s',async kind=>{
    const f=fixture(),row=f.execution.data[0]
    if(kind==='path')row[0]='/bin/sh'
    if(kind==='argv')row[1]=['/fixed/crabot','_execution-service','--extra']
    if(kind==='flags')row[2]=['ignore-failure']
    if(kind==='multiple')f.execution.data.push([...row])
    if(kind==='signature')f.execution.type='as'
    if(kind==='truncated')row.pop()
    expect(await f.service.claim()).toBeNull();expect(f.service.lastFailure).toBe('MANAGER_UNVERIFIED')
  })
  it('rechecks manager generation after the awaited command observation',async()=>{
    const f=fixture();f.effects.push(()=>{},()=>{},()=>{f.manager.InvocationID='c'.repeat(32)})
    expect(await f.service.claim()).toBeNull();expect(f.service.lastFailure).toBe('MANAGER_UNVERIFIED')
  })
  it.each(['peer','argv','membership','uid','gid','nnp','inode','parent_inode','boot','memory','swap','pids','cpu','fragment','delegation','fakefs'])('rechecks current %s facts without treating the binding as an allow cache',async kind=>{
    const f=fixture();expect(await f.service.claim()).toEqual(f.peer)
    if(kind==='peer')f.peer.parent=2
    if(kind==='argv')f.args.push('--replacement')
    if(kind==='membership')f.files.set('/proc/2200/cgroup',Buffer.from('0::/other.slice'))
    if(['uid','gid','nnp'].includes(kind))f.files.set('/proc/2200/status',Buffer.from('Uid:\t'+(kind==='uid'?'0 0 1 0':'0 0 0 0')+'\nGid:\t'+(kind==='gid'?'1 1 1 1':'0 0 0 0')+'\nNoNewPrivs:\t'+(kind==='nnp'?'0':'1')+'\n'))
    if(kind==='inode')f.inodes.set('/sys/fs/cgroup'+f.group,103n)
    if(kind==='parent_inode')f.inodes.set('/sys/fs/cgroup'+f.parent,103n)
    if(kind==='boot')f.files.set('/proc/sys/kernel/random/boot_id',Buffer.from('b0000000-0000-4000-8000-000000000001'))
    if(['memory','swap','pids','cpu'].includes(kind))f.files.set('/sys/fs/cgroup'+f.group+'/'+({memory:'memory.max',swap:'memory.swap.max',pids:'pids.max',cpu:'cpu.max'} as Record<string,string>)[kind],Buffer.from('max'))
    if(kind==='fragment')f.files.set(f.definition.fragment,Buffer.from('[Service]\nExecStart=/bin/sh\n'))
    if(kind==='delegation')f.nodes.set('/sys/fs/cgroup'+f.parent+'/cgroup.procs',{mode:0o666})
    if(kind==='fakefs')vi.mocked(fs.statfsSync).mockReturnValue({type:1n} as never)
    expect(f.service.current()).toBeNull();expect(f.descriptors.size).toBe(0)
  })
  it('propagates shared owner loss after an asynchronous observation',async()=>{
    const f=fixture();f.effects.push(()=>{f.assertOwner.mockImplementation(()=>{throw new Error('original owner revoked')})})
    await expect(f.service.claim()).rejects.toThrow('original owner revoked');expect(f.descriptors.size).toBe(0)
  })
  it.each(['parent','service'])('rejects %s group replacement during the final process readback',async kind=>{
    const f=fixture();expect(await f.service.claim()).toEqual(f.peer)
    let observations=0
    f.native.inspectProcess.mockImplementation(()=>{
      if(++observations===2)f.inodes.set('/sys/fs/cgroup'+(kind==='parent'?f.parent:f.group),103n)
      return {...f.peer}
    })
    expect(f.service.current()).toBeNull();expect(f.service.lastFailure).toBe('RESOURCE_UNVERIFIED')
  })
  it('never exposes a failed command or its raw stderr as a diagnostic',async()=>{
    const f=fixture()
    vi.mocked(execFile).mockImplementation(((_file:string,_args:string[],_options:unknown,callback:(error:Error,text:string)=>void)=>{
      queueMicrotask(()=>callback(new Error('private command stderr'),''));return {} as never
    }) as unknown as typeof execFile)
    expect(await f.service.claim()).toBeNull();expect(f.service.lastFailure).toBe('MANAGER_UNVERIFIED');expect(f.descriptors.size).toBe(0)
  })
  it('bounds fragment reads and rejects aliases',async()=>{
    const f=fixture();f.files.set(f.definition.fragment,Buffer.alloc(65537))
    expect(await f.service.claim()).toBeNull();expect(f.service.lastFailure).toBe('OBSERVATION_UNAVAILABLE');expect(execFile).not.toHaveBeenCalled()
    f.files.set(f.definition.fragment,Buffer.from('same'));f.nodes.set(f.definition.fragment,{nlink:2})
    expect(await f.service.claim()).toBeNull();expect(f.service.lastFailure).toBe('DEFINITION_UNVERIFIED')
  })
})
