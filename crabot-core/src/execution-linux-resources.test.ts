import fs from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxExecutionResources } from './execution-linux-resources.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { linuxExecutionDomainLimit } from './execution-linux-observer.js'
import type { ExecutionDomainRecord, ExecutionResourceFloorEvidence } from './execution-domain-types.js'
import type { OpenSandboxExecutionPlan, LinuxExecutionResourceSlot } from './execution-opensandbox-types.js'
import type { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import type { LinuxExecutionSlots } from './execution-linux-slots.js'
import type { LinuxExecutionResourceSupervisor } from './execution-linux-resource-supervisor.js'
import * as workspaceAnchors from './execution-linux-workspace-anchor.js'

vi.mock('node:child_process',()=>({execFile:vi.fn()}))
afterEach(()=>{vi.restoreAllMocks();vi.useRealTimers()})

const shutdownText = '[Unit]\nDefaultDependencies=no\n'
const shutdownPath = (unit: string) => '/run/systemd/system/' + unit + '.d/00-crabot-shutdown.conf'

function fixture(observeEngineMounts?: (inspect: (pid: number) => void) => void) {
  vi.spyOn(process,'platform','get').mockReturnValue('linux');vi.spyOn(process,'getuid').mockReturnValue(0)
  const record:ExecutionDomainRecord={domain_id:'70000000-0000-4000-8000-000000000001',owner:{instance_id:'a',runtime_id:'one'},
    execution_id:'work',commitment_id:'commit',sandbox_id:null,state:'stopping',stop_requested:true}
  const unit='crabot-a-slot-'+record.domain_id.replace(/-/g,''),group='/crabot.slice/crabot-a.slice/crabot-a-slot.slice/'+unit+'.slice'
  const role=(name:string)=>({parent:unit+'-'+name+'.slice',cgroup_path:group+'/'+unit+'-'+name+'.slice',memory_bytes:1048576,nano_cpus:250000000,pids:16})
  const plan:OpenSandboxExecutionPlan={version:1,domain_id:record.domain_id,owner:{...record.owner},execution_id:record.execution_id,
    commitment_id:record.commitment_id,request_json:'{}',workload_uid:62001,workload_gid:62001,roles:{work:role('work'),auxiliary:role('auxiliary')}}
  const roles=[plan.roles.work,plan.roles.auxiliary,linuxExecutionDomainLimit(plan)]
  const nodes=new Map<string,fs.Stats>(),files=new Map<string,string>(),descriptors=new Map<number,{data:Buffer;offset:number}>()
  const directory={uid:0,mode:0o40755,isDirectory:()=>true} as fs.Stats
  const fragment={uid:0,mode:0o100644,nlink:1,size:512,isFile:()=>true} as fs.Stats
  for(const name of ['/','/run','/run/cqresources','/run/systemd','/run/systemd/transient','/run/systemd/system'])nodes.set(name,directory)
  const facts=new Map(roles.map(role=>[role.parent,{Id:role.parent,Job:'',Transient:'yes',FragmentPath:'/run/systemd/transient/'+role.parent,ControlGroup:role.cgroup_path,
    DefaultDependencies:'no',DropInPaths:'',Before:'shutdown.target',Conflicts:'shutdown.target',NeedDaemonReload:'no'}]))
  for(const role of roles) {
    nodes.set('/sys/fs/cgroup'+role.cgroup_path,directory);nodes.set(facts.get(role.parent)!.FragmentPath,{...fragment} as fs.Stats)
    files.set('/sys/fs/cgroup'+role.cgroup_path+'/cgroup.events','populated 0\nfrozen 0')
  }
  vi.spyOn(fs,'realpathSync').mockImplementation(file=>String(file))
  vi.spyOn(fs,'lstatSync').mockImplementation(file=>{const value=nodes.get(String(file));if(value)return value;throw Object.assign(new Error('missing fixture fact'),{code:'ENOENT'})})
  const prepareConfig = (unit: string, value = shutdownText) => {
    const location = shutdownPath(unit), fact = facts.get(unit)!
    nodes.set(location.slice(0, location.lastIndexOf('/')), directory)
    nodes.set(location, { ...fragment, size: Buffer.byteLength(value) } as fs.Stats)
    files.set(location, value)
    Object.assign(fact, { DropInPaths: location, Before: '', Conflicts: '' })
  }
  vi.spyOn(fs,'mkdirSync').mockImplementation(((target:string) => {
    if(nodes.has(target))throw Object.assign(new Error('existing fixture directory'),{code:'EEXIST'})
    nodes.set(target,directory)
  }) as typeof fs.mkdirSync)
  vi.spyOn(fs,'writeFileSync').mockImplementation((target, data)=>{
    const name=String(target), value=String(data)
    if(nodes.has(name))throw Object.assign(new Error('existing fixture file'),{code:'EEXIST'})
    nodes.set(name,{...fragment,size:Buffer.byteLength(value)} as fs.Stats);files.set(name,value)
  })
  vi.spyOn(fs,'readdirSync').mockImplementation(((dir:string)=>{
    return [...nodes.keys()].filter(f=>f.startsWith(dir+'/')&&!f.slice(dir.length+1).includes('/')).map(f=>f.slice(dir.length+1))
  }) as typeof fs.readdirSync)
  vi.spyOn(fs,'unlinkSync').mockImplementation(file=>{nodes.delete(String(file));files.delete(String(file))})
  vi.spyOn(fs,'rmdirSync').mockImplementation(file=>{nodes.delete(String(file))})
  let next=10
  vi.spyOn(fs,'openSync').mockImplementation(file=>{const value=files.get(String(file));if(value===undefined)throw new Error('missing kernel fact');const fd=next++;descriptors.set(fd,{data:Buffer.from(value),offset:0});return fd})
  vi.spyOn(fs,'fstatSync').mockImplementation(()=>fragment)
  vi.spyOn(fs,'readSync').mockImplementation(((fd:number,buffer:Buffer,offset:number,length:number)=>{const value=descriptors.get(fd)!;const size=Math.min(length,value.data.length-value.offset);value.data.copy(buffer,offset,value.offset,value.offset+size);value.offset+=size;return size}) as typeof fs.readSync)
  vi.spyOn(fs,'closeSync').mockImplementation(fd=>{descriptors.delete(fd)})
  const stopped:string[]=[],commands:Array<{file:string;args:string[]}>=[]
  let keepFragment=false,stopFailure=false,showOutput:((output:string)=>string)|undefined
  const collect=(unit:string)=>{
    const fact=facts.get(unit)!
    nodes.delete('/sys/fs/cgroup'+fact.ControlGroup)
    if(!keepFragment)nodes.delete(fact.FragmentPath)
  }
  vi.mocked(execFile).mockImplementation(((file:string,args:string[],_options:unknown,callback:(error:Error|null,stdout:string)=>void)=>{
    commands.push({file,args})
    if(file==='/usr/bin/busctl') {
      const unit=args[7], fact=facts.get(unit)!,role=roles.find(value=>value.parent===unit)!
      expect(files.get(shutdownPath(unit))).toBe(shutdownText)
      nodes.set(fact.FragmentPath,fragment)
      nodes.set('/sys/fs/cgroup'+fact.ControlGroup,directory)
      for(const [name,value] of Object.entries({'memory.max':role.memory_bytes,'memory.swap.max':0,'pids.max':role.pids,'cpu.max':(role.nano_cpus/10000)+' 100000'}))
        files.set('/sys/fs/cgroup'+fact.ControlGroup+'/'+name,String(value))
      for(const parent of ['/sys','/sys/fs','/sys/fs/cgroup','/sys/fs/cgroup/crabot.slice','/sys/fs/cgroup/crabot.slice/crabot-a.slice',
        '/sys/fs/cgroup/crabot.slice/crabot-a.slice/crabot-a-slot.slice'])nodes.set(parent,directory)
      fact.DropInPaths=shutdownPath(unit)
      callback(null,'queued')
      return {} as ReturnType<typeof execFile>
    }
    if(file!=='/usr/bin/systemctl')throw new Error('unexpected executable')
    if(args[0]==='show') {
      const output=args.filter(arg=>!arg.startsWith('--')&&arg!=='show').map(unit=>Object.entries(facts.get(unit)!).map(([key,value])=>key+'='+value).join('\n')).join('\n\n')
      callback(null,showOutput?showOutput(output):output)
    }else if(args[0]==='start') callback(null,'')
    else if(args[0]==='stop') {
      if(stopFailure)callback(Object.assign(new Error('stop failed'),{code:1}),'')
      else{stopped.push(args[1]);collect(args[1]);callback(null,'')}
    }else throw new Error('unexpected systemctl operation')
    return {} as ReturnType<typeof execFile>
  }) as typeof execFile)
  const slot:LinuxExecutionResourceSlot={baseline_id:'a0000000-0000-4000-8000-000000000001',instance_id:'a',
    parent:{parent:'crabot-a-slot.slice',cgroup_path:'/crabot.slice/crabot-a.slice/crabot-a-slot.slice',memory_bytes:1048576,pids:1,nano_cpus:500000000},
    identity:{boot_id:'a0000000-0000-4000-8000-000000000002',cgroup_inode:'101',invocation_id:'a'.repeat(32)},
    lease:{lease_id:'c0000000-0000-4000-8000-000000000001',domain_id:record.domain_id,owner:{...record.owner},execution_id:record.execution_id,
      commitment_id:record.commitment_id,resources:{memory_bytes:2097152,pids:32},state:'assigned',resource_floor:null}}
  let floor:ExecutionResourceFloorEvidence|null=null,reusable=true
  const reclaim=vi.fn(()=>{slot.lease!.state='reclaiming';return structuredClone(slot)})
  const seal=vi.fn((_record:ExecutionDomainRecord,value:ExecutionResourceFloorEvidence)=>{slot.lease!.state='sealed';slot.lease!.resource_floor=value;return structuredClone(slot)})
  const complete=vi.fn(()=>{slot.lease=null;return true})
  const slots={lookup:()=>slot.lease?structuredClone(slot):null,reclaim,seal,complete,persistenceBlocked:false} as unknown as LinuxExecutionSlots
  const reclaimNative=vi.fn(async()=>{floor={baseline_id:slot.baseline_id,lease_id:slot.lease!.lease_id,identity:{...slot.identity},
    limit:{memory_bytes:slot.parent.memory_bytes,pids:slot.parent.pids},memory_current_bytes:8};return {state:'sealed',resource_floor:floor}})
  const supervisor={reconcile:vi.fn(async()=>floor?{state:'sealed'}:{state:'active'}),run:reclaimNative,
    verifyActive:vi.fn(async()=>{}),verifyStopped:vi.fn(async()=>({floor,reusable})),verifyFloor:vi.fn(async()=>{if(!floor)throw new Error('missing floor');return {floor,reusable}})} as unknown as LinuxExecutionResourceSupervisor
  const resources=new LinuxExecutionResources({runtime_directory:'/run/cqresources',image:'sha256:'+'1'.repeat(64),arch:'arm64'},
    {account:()=>undefined,profile:()=>undefined},{} as ExecutionOpenSandboxClient,{inspectPeer:()=>null,inspectProcess:()=>null},slots,supervisor,undefined,undefined,
    observeEngineMounts && { observeEngineMounts })
  return {record,plan,roles,nodes,files,facts,commands,stopped,resources,collect,prepareConfig,fragment,directory,slot,reclaim,seal,complete,reclaimNative,supervisor,
    reuse:(value:boolean)=>{reusable=value},
    keep:()=>{keepFragment=true},failStop:()=>{stopFailure=true},alterOutput:(change:(output:string)=>string)=>{showOutput=change}}
}

it('does not return a slot on host absence alone when the original engine is unverified', async () => {
  const observe = vi.fn(() => { throw new Error('unverified original engine') }), f = fixture(observe)
  await expect(f.resources.dispose(f.record,f.plan)).rejects.toHaveProperty('code','OUTCOME_UNKNOWN')
  await expect(f.resources.reclaim(f.record,f.plan)).rejects.toHaveProperty('code','OUTCOME_UNKNOWN')
  f.record.state = 'stopped'
  await expect(f.resources.retire(f.record,f.plan)).rejects.toHaveProperty('code','OUTCOME_UNKNOWN')
  expect(observe).toHaveBeenCalledTimes(3)
  expect(f.reclaim).not.toHaveBeenCalled()
  expect(f.reclaimNative).not.toHaveBeenCalled()
  expect(f.seal).not.toHaveBeenCalled()
  expect(f.complete).not.toHaveBeenCalled()
})

describe('the original worker runtime mount', () => {
  function original() {
    const f = fixture(), directory = '/run/cqresources/' + f.record.domain_id
    const workerId = 'w-11111111-1111-4111-8111-111111111111'
    const workspace = directory + '/task-workspace.default_task.' + workerId + '.3.9'
    const runtime = directory + '/worker-runtime.' + workerId + '.3.20'
    const volume = (mountPath: string, source: string, readOnly = false) => ({ mountPath, host: { path: source }, readOnly })
    const volumes = [volume('/workspace', workspace), volume('/run/crabot-bridge', directory + '/io/channel'),
      volume('/etc/passwd', directory + '/io/passwd', true), volume('/etc/group', directory + '/io/group', true),
      volume('/opt/opensandbox', directory + '/runtime'), volume('/run/crabot-worker', runtime)]
    const policy = { defaultAction: 'deny', egress: [] }
    const plan = { ...f.plan, request_json: JSON.stringify({ volumes, networkPolicy: policy }) }
    const mounts = (role: 'work' | 'auxiliary', requested = plan) => Reflect.get(f.resources, 'mounts').call(f.resources, f.record, requested, role)
    return { ...f, plan, directory, workspace, runtime, workerId, volumes, mounts }
  }

  it('admits the private mount solely to the original worker role and rejects other task sources', () => {
    const f = original()
    expect(f.mounts('work')).toContainEqual({ source: f.runtime, destination: '/run/crabot-worker', writable: true })
    expect(f.mounts('auxiliary')).toEqual([{ source: f.directory + '/runtime', destination: '/opt/opensandbox', writable: true }])
    for (const path of [f.runtime.replace(f.workerId, 'w-22222222-2222-4222-8222-222222222222'), '/tmp/foreign']) {
      const volumes = structuredClone(f.volumes)
      volumes[5].host.path = path
      expect(() => f.mounts('work', { ...f.plan, request_json: JSON.stringify({ volumes, networkPolicy: { defaultAction: 'deny', egress: [] } }) })).toThrow('NOT_READY')
    }
  })

  it('only binds the original hashed Provider hosts file read-only into the terminal Work role', () => {
    const f = original()
    const content = '127.0.0.1 localhost\\n::1 localhost ip6-localhost ip6-loopback\\n1.1.1.1 api.example.com\\n'
    const provider = f.directory + '/io/provider-hosts.' + createHash('sha256').update(content).digest('hex')
    const mapping = { name: 'provider-hosts', mountPath: '/etc/hosts', host: { path: provider }, readOnly: true }
    const rules = [{ action: 'allow', target: '1.1.1.1', ports: [443] }]
    const withRoute = (volumes: unknown[], egress: unknown) => ({
      ...f.plan, request_json: JSON.stringify({ volumes, networkPolicy: { defaultAction: 'deny', egress } }),
    })
    const plan = withRoute([...f.volumes, mapping], rules)
    expect(f.mounts('work', plan)).toContainEqual({ source: provider, destination: '/etc/hosts', writable: false })
    expect(f.mounts('auxiliary', plan)).not.toContainEqual(expect.objectContaining({ destination: '/etc/hosts' }))
    expect(() => f.mounts('work', withRoute(f.volumes, rules))).toThrow('NOT_READY')
    expect(() => f.mounts('work', withRoute([...f.volumes, { ...mapping, readOnly: false }], rules))).toThrow('NOT_READY')
    expect(() => f.mounts('work', withRoute([...f.volumes, mapping], [{ ...rules[0], ports: [5900] }]))).toThrow('NOT_READY')
    expect(() => f.mounts('work', withRoute([...f.volumes, mapping], [{ ...rules[0], target: '192.168.0.2' }]))).toThrow('NOT_READY')
  })

  it('removes only the original two verified anchors and keeps their source directories intact', async () => {
    const f = original()
    const directoryStat = f.nodes.get('/run')!
    f.nodes.set(f.directory, directoryStat)
    f.nodes.set(f.runtime, directoryStat)
    f.nodes.set(f.workspace, directoryStat)
    vi.spyOn(fs, 'existsSync').mockImplementation(target => f.nodes.has(String(target)))
    const observe = vi.spyOn(workspaceAnchors, 'observeLinuxExecutionTaskWorkspaceForCleanup').mockReturnValue(true)
    const current = vi.mocked(execFile).getMockImplementation()!
    const retired: string[] = []
    vi.mocked(execFile).mockImplementation(((file: string, args: string[], options: unknown, callback: (error: Error | null, stdout: string) => void) => {
      if (file === '/usr/bin/umount') {
        retired.push(args[1])
        callback(null, '')
        return {} as ReturnType<typeof execFile>
      }
      return (current as Function)(file, args, options, callback)
    }) as typeof execFile)
    await f.resources.dispose(f.record, f.plan)
    expect(observe.mock.calls).toEqual([
      [f.runtime, { device: '3', inode: '20' }],
      [f.workspace, { device: '3', inode: '9', layout: 'default_task', worker_id: f.workerId }],
    ])
    expect(retired).toEqual([f.runtime, f.workspace])
    expect(vi.mocked(fs.rmdirSync).mock.calls.map(([target]) => target)).toEqual([f.runtime, f.workspace, f.directory])
  })

  it('cleans the original task mount if private runtime preparation never created its anchor', async () => {
    const f = original(), directoryStat = f.nodes.get('/run')!
    f.nodes.set(f.directory, directoryStat)
    f.nodes.set(f.workspace, directoryStat)
    vi.spyOn(fs, 'existsSync').mockImplementation(target => f.nodes.has(String(target)))
    const observe = vi.spyOn(workspaceAnchors, 'observeLinuxExecutionTaskWorkspaceForCleanup').mockReturnValue(false)
    await f.resources.dispose(f.record, f.plan)
    expect(observe).toHaveBeenCalledOnce()
    expect(observe.mock.calls[0][0]).toBe(f.workspace)
    expect(vi.mocked(fs.rmdirSync).mock.calls.map(([target]) => target)).toEqual([f.workspace, f.directory])
  })

  it('preserves both anchors on an unverified private runtime stop and does not start reclamation', async () => {
    const f = original(), directoryStat = f.nodes.get('/run')!
    for (const target of [f.directory, f.workspace, f.runtime]) f.nodes.set(target, directoryStat)
    vi.spyOn(fs, 'existsSync').mockImplementation(target => f.nodes.has(String(target)))
    const observe = vi.spyOn(workspaceAnchors, 'observeLinuxExecutionTaskWorkspaceForCleanup').mockImplementation(() => {
      throw new ExecutionControlError('OUTCOME_UNKNOWN')
    })
    await expect(f.resources.dispose(f.record, f.plan)).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    expect(observe).toHaveBeenCalledOnce()
    expect(observe.mock.calls[0][0]).toBe(f.runtime)
    expect(fs.rmdirSync).not.toHaveBeenCalled()
    expect(f.reclaim).not.toHaveBeenCalled()
  })
})

describe('Linux persistent workspace without a disk quota prerequisite',()=>{
  function workspace() {
    const f=fixture(),volume='/run/cqresources/workspaces',location={volume,path:volume+'/original'}
    f.nodes.set(volume,f.directory)
    f.nodes.set(location.path,{...f.directory,uid:62001,gid:62001,mode:0o40700} as fs.Stats)
    const verify=()=>Reflect.get(f.resources,'workspace').call(f.resources,{uid:62001,gid:62001},location)
    return {...f,location,verify}
  }
  it('accepts the original protected private directory without a dedicated mount or capacity probe',()=>{
    const f=workspace(),stat=vi.spyOn(fs,'statfsSync').mockImplementation(()=>{throw new Error('persistent disk quota must not be required')})
    expect(f.verify).not.toThrow();expect(stat).not.toHaveBeenCalled();expect(f.commands).toEqual([])
  })
  it.each(['owner','group','permission','ancestor','replacement'] as const)('still rejects changed %s without OS mutation',change=>{
    const f=workspace(),original=f.nodes.get(f.location.path)!
    if(change==='owner')f.nodes.set(f.location.path,{...original,uid:62002} as fs.Stats)
    if(change==='group')f.nodes.set(f.location.path,{...original,gid:62002} as fs.Stats)
    if(change==='permission')f.nodes.set(f.location.path,{...original,mode:0o40755} as fs.Stats)
    if(change==='ancestor')f.nodes.set(f.location.volume,{...f.directory,mode:0o40777} as fs.Stats)
    if(change==='replacement')vi.mocked(fs.realpathSync).mockImplementation(file=>String(file)===f.location.path?'/other-user':String(file))
    expect(f.verify).toThrow('NOT_READY');expect(f.commands).toEqual([])
  })
})

describe('read-only original Native retirement for metadata',()=>{
  function retired() {
    const f=fixture(),heldSlot=structuredClone(f.slot);f.record.state='stopped';f.complete()
    const helper=vi.fn(async()=>{});Object.assign(f.supervisor,{assertRetired:helper})
    for(const role of f.roles){f.collect(role.parent);Object.assign(f.facts.get(role.parent)!,{Transient:'no',FragmentPath:'',ControlGroup:'',DropInPaths:''})}
    return {...f,helper,heldSlot}
  }

  it('only observes original absent roles, helpers and temporary storage after the original lease is gone',async()=>{
    const f=retired()
    await expect(f.resources.assertRetired(f.record,f.plan)).resolves.toBeUndefined()
    expect(f.helper).toHaveBeenCalledWith(f.record)
    expect(f.commands.every(c=>c.file==='/usr/bin/systemctl'&&c.args[0]==='show')).toBe(true)
    expect(f.reclaimNative).not.toHaveBeenCalled();expect(f.seal).not.toHaveBeenCalled()
  })

  it('forgets only settled in-memory preparation after metadata consumption and preserves a sibling',()=>{
    const f=retired(),scopes:Map<string,unknown>=Reflect.get(f.resources,'preparationScopes'),sibling={pending:0,uncertain:false}
    scopes.set(f.record.domain_id,{pending:0,uncertain:false});scopes.set('sibling',sibling)
    f.resources.forgetRetired(f.record)
    expect(scopes.size).toBe(1);expect(scopes.get('sibling')).toBe(sibling)
    expect(f.commands).toEqual([])
  })

  it.each([{pending:1,uncertain:false},{pending:0,uncertain:true}])('preserves unresolved preparation bookkeeping %j',scope=>{
    const f=retired(),scopes:Map<string,unknown>=Reflect.get(f.resources,'preparationScopes')
    scopes.set(f.record.domain_id,scope)
    expect(()=>f.resources.forgetRetired(f.record)).toThrow('NOT_READY');expect(scopes.get(f.record.domain_id)).toBe(scope)
  })

  it.each(['not-stopped','lease','runtime','role','definition','job','preparing','uncertain'] as const)(
    'keeps %s original metadata without changing any resources',async problem=>{
      const f=retired(),role=f.roles[0]
      if(problem==='not-stopped')f.record.state='unknown'
      if(problem==='lease')vi.spyOn(Reflect.get(f.resources,'slots'),'lookup').mockReturnValue(f.heldSlot)
      if(problem==='runtime')f.nodes.set('/run/cqresources/'+f.record.domain_id,f.directory)
      if(problem==='role')f.nodes.set('/sys/fs/cgroup'+role.cgroup_path,f.directory)
      if(problem==='definition')f.nodes.set('/run/systemd/transient/'+role.parent,f.fragment)
      if(problem==='job')Object.assign(f.facts.get(role.parent)!,{Job:'12'})
      if(problem==='preparing'||problem==='uncertain')Reflect.get(f.resources,'preparationScopes').set(f.record.domain_id,{pending:problem==='preparing'?1:0,uncertain:problem==='uncertain'})
      await expect(f.resources.assertRetired(f.record,f.plan)).rejects.toThrow()
      expect(f.commands.every(c=>c.args[0]==='show')).toBe(true);expect(f.reclaimNative).not.toHaveBeenCalled()
    })

  it('rechecks the old domain after a helper observation yields and leaves a replacement role intact',async()=>{
    const f=retired(),group='/sys/fs/cgroup'+f.roles[0].cgroup_path
    f.helper.mockImplementationOnce(async()=>{f.nodes.set(group,f.directory)})
    await expect(f.resources.assertRetired(f.record,f.plan)).rejects.toThrow()
    expect(f.nodes.has(group)).toBe(true);expect(f.reclaimNative).not.toHaveBeenCalled()
    expect(f.commands.every(c=>c.args[0]==='show')).toBe(true)
  })
})

describe('Linux work-domain shutdown ordering',()=>{
  it('publishes the fixed config before creating a slice and reads back both shutdown dependencies',async()=>{
    const f=fixture(), role=f.roles[2], fact=f.facts.get(role.parent)!
    f.collect(role.parent)
    Object.assign(fact,{Before:'',Conflicts:''})
    await Reflect.get(f.resources,'createRole').call(f.resources,role,{pending:0,uncertain:false})
    expect(f.files.get(shutdownPath(role.parent))).toBe(shutdownText)
    expect(f.commands.map(row=>row.file)).toEqual(['/usr/bin/busctl','/usr/bin/systemctl','/usr/bin/systemctl'])
  })
  it('retains the original scopes and quotas when the actual unit still conflicts with shutdown',async()=>{
    const f=fixture(),role=f.roles[0]
    f.prepareConfig(role.parent)
    f.facts.get(role.parent)!.Conflicts='shutdown.target'
    await expect(f.resources.reclaim(f.record,f.plan)).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'})
    expect(f.stopped).toEqual([])
    expect(f.files.get(shutdownPath(role.parent))).toBe(shutdownText)
    expect(f.seal).not.toHaveBeenCalled()
  })
  it('removes the original configurations after collecting all three slices, before returning capacity',async()=>{
    const f=fixture()
    for(const role of f.roles)f.prepareConfig(role.parent)
    f.reclaimNative.mockImplementationOnce(async()=>{
      expect(f.roles.every(role=>!f.files.has(shutdownPath(role.parent)))).toBe(true)
      throw new Error('controlled proof boundary')
    })
    await expect(f.resources.reclaim(f.record,f.plan)).rejects.toThrow('controlled proof boundary')
    expect(f.stopped).toEqual(f.roles.map(role=>role.parent))
  })
  it('finishes a partial retirement after collecting the last definitions',async()=>{
    const f=fixture(),role=f.roles[0]
    f.prepareConfig(role.parent)
    for(const item of f.roles)f.collect(item.parent)
    await f.resources.reclaim(f.record,f.plan)
    expect(f.stopped).toEqual([])
    expect(f.files.has(shutdownPath(role.parent))).toBe(false)
  })
})

describe('Linux execution transient unit retirement',()=>{
  it('seals only after original task definitions disappear and completes only after the domain is terminal',async()=>{
    const f=fixture()
    f.reclaimNative.mockImplementationOnce(async()=>{
      expect(f.roles.every(role=>!f.nodes.has('/sys/fs/cgroup'+role.cgroup_path)&&!f.nodes.has('/run/systemd/transient/'+role.parent))).toBe(true)
      throw new Error('fixture reclaim still pending')
    })
    await expect(f.resources.reclaim(f.record,f.plan)).rejects.toThrow('fixture reclaim still pending')
    expect(f.seal).not.toHaveBeenCalled();expect(f.complete).not.toHaveBeenCalled()
    const evidence=await f.resources.reclaim(f.record,f.plan)
    expect(evidence).toMatchObject({state:'stopped',resources_reclaimed:true,resource_floor:{memory_current_bytes:8}})
    expect(f.complete).not.toHaveBeenCalled()
    await expect(f.resources.retire(f.record,f.plan)).rejects.toThrow('NOT_READY')
    await f.resources.retire({...f.record,state:'stopped'},f.plan)
    expect(f.complete).toHaveBeenCalledOnce()
    f.commands.length=0
    await f.resources.retire({...f.record,state:'stopped'},f.plan)
    expect(f.commands).toEqual([]);expect(f.complete).toHaveBeenCalledOnce()
  })

  it('waits for a fresh reusable floor without dispatching another reclaim for a brief object delay',async()=>{
    const f=fixture()
    await f.resources.reclaim(f.record,f.plan)
    const observe=vi.mocked(f.supervisor.verifyFloor)
    const floor=(await observe(f.record)).floor
    observe.mockClear()
    observe.mockResolvedValueOnce({floor,reusable:false})
    f.reclaimNative.mockClear()
    await f.resources.retire({...f.record,state:'stopped'},f.plan)
    expect(observe).toHaveBeenCalledTimes(2)
    expect(f.reclaimNative).not.toHaveBeenCalled()
    expect(f.complete).toHaveBeenCalledOnce()
  })

  it('bounds post-credit controller collection to one helper per explicit retry and keeps the original lease if still dying',async()=>{
    const f=fixture();await f.resources.reclaim(f.record,f.plan)
    f.reuse(false);f.reclaimNative.mockClear()
    await expect(f.resources.retire({...f.record,state:'stopped'},f.plan)).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.reclaimNative).toHaveBeenCalledOnce();expect(f.complete).not.toHaveBeenCalled()
    expect(f.slot.lease).toMatchObject({state:'sealed',domain_id:f.record.domain_id})
    f.reuse(true);await f.resources.retire({...f.record,state:'stopped'},f.plan)
    expect(f.reclaimNative).toHaveBeenCalledOnce();expect(f.complete).toHaveBeenCalledOnce()
  })

  it('reads the original sealed work slot after a further helper is refused before dispatch',async()=>{
    const f=fixture();await f.resources.reclaim(f.record,f.plan)
    f.reuse(false);f.reclaimNative.mockClear()
    f.reclaimNative.mockImplementationOnce(async()=>{
      f.reuse(true)
      throw new ExecutionControlError('CAPACITY_WAIT')
    })
    await f.resources.retire({...f.record,state:'stopped'},f.plan)
    expect(f.reclaimNative).toHaveBeenCalledOnce()
    expect(f.complete).toHaveBeenCalledOnce()
  })

  it('does not reuse a historical floor or touch definitions while the original helper remains unknown',async()=>{
    const f=fixture();vi.mocked(f.supervisor.reconcile).mockRejectedValueOnce(new Error('original helper not settled'))
    await expect(f.resources.reclaim(f.record,f.plan)).rejects.toThrow('original helper not settled')
    expect(f.stopped).toEqual([]);expect(f.seal).not.toHaveBeenCalled();expect(f.complete).not.toHaveBeenCalled()
  })
  it('stops only the original empty work, auxiliary and aggregate units',async()=>{
    const f=fixture();f.nodes.set('/run/systemd/transient/crabot-b.slice',f.fragment)
    await f.resources.reclaim(f.record,f.plan)
    expect(f.stopped).toEqual(f.roles.map(role=>role.parent));expect(f.nodes.has('/run/systemd/transient/crabot-b.slice')).toBe(true)
    expect(f.commands.every(call=>call.file==='/usr/bin/systemctl'&&['show','stop'].includes(call.args[0]))).toBe(true)
    expect(f.commands[0].args.slice(1,6)).toEqual(['--property=Id','--property=Job','--property=Transient','--property=FragmentPath','--property=ControlGroup'])
  })
  it('does not reload or recreate already collected units when retirement is repeated',async()=>{
    const f=fixture();await f.resources.reclaim(f.record,f.plan);f.commands.length=0
    await f.resources.reclaim(f.record,f.plan);expect(f.commands).toEqual([])
  })
  it.each(['state','domain','instance','runtime','execution','commitment'] as const)('rejects changed %s identity before touching systemd',async change=>{
    const f=fixture()
    if(change==='state')f.record.state='preparing'
    if(change==='domain')f.record.domain_id='70000000-0000-4000-8000-000000000002'
    if(change==='instance')f.record.owner.instance_id='b'
    if(change==='runtime')f.record.owner.runtime_id='two'
    if(change==='execution')f.record.execution_id='other'
    if(change==='commitment')f.record.commitment_id='other'
    await expect(f.resources.reclaim(f.record,f.plan)).rejects.toMatchObject({code:change==='state'?'OUTCOME_UNKNOWN':'NOT_READY'});expect(f.commands).toEqual([])
  })
  it.each(['not_transient','fragment_path','group','job','populated','symlink','writable','hardlink','control_dropin'] as const)('rejects unsafe %s facts for the last role before stopping any role',async change=>{
    const f=fixture(),role=f.roles[2],fact=f.facts.get(role.parent)!,file=f.nodes.get(fact.FragmentPath)!
    if(change==='not_transient')fact.Transient='no'
    if(change==='fragment_path')fact.FragmentPath='/etc/systemd/system/'+role.parent
    if(change==='group')fact.ControlGroup='/crabot-b.slice'
    if(change==='job')fact.Job='999'
    if(change==='populated')f.files.set('/sys/fs/cgroup'+role.cgroup_path+'/cgroup.events','populated 1\nfrozen 0')
    if(change==='symlink')f.nodes.set(fact.FragmentPath,{...file,isFile:()=>false} as fs.Stats)
    if(change==='writable')f.nodes.set(fact.FragmentPath,{...file,mode:0o100666} as fs.Stats)
    if(change==='hardlink')f.nodes.set(fact.FragmentPath,{...file,nlink:2} as fs.Stats)
    if(change==='control_dropin')f.nodes.set('/run/systemd/system.control/'+role.parent+'.d',f.directory)
    await expect(f.resources.reclaim(f.record,f.plan)).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'});expect(f.stopped).toEqual([])
  })
  it.each(['missing','duplicate','malformed'])('rejects %s systemd output before stopping',async change=>{
    const f=fixture();f.alterOutput(output=>change==='missing'?output.replace('Job=\n',''):change==='duplicate'?output+'\n\n'+output:output.replace('Job=','broken'))
    await expect(f.resources.reclaim(f.record,f.plan)).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'});expect(f.stopped).toEqual([])
  })
  it('preserves definitions on a stop error without trying another command or manual deletion',async()=>{
    const f=fixture();f.failStop()
    await expect(f.resources.reclaim(f.record,f.plan)).rejects.toMatchObject({code:'NOT_READY'})
    expect(f.stopped).toEqual([]);expect(f.roles.every(role=>f.nodes.has('/run/systemd/transient/'+role.parent))).toBe(true)
    expect(f.commands.filter(call=>call.args[0]==='stop')).toHaveLength(1)
  })
  it('bounds delayed metadata collection, retaining failure until an exact retry observes collection',async()=>{
    vi.useFakeTimers();const f=fixture();f.keep()
    const result=expect(f.resources.reclaim(f.record,f.plan)).rejects.toMatchObject({code:'OUTCOME_UNKNOWN'})
    await vi.advanceTimersByTimeAsync(5000);await result
    expect(f.stopped).toHaveLength(3);expect(f.roles.every(role=>f.nodes.has('/run/systemd/transient/'+role.parent))).toBe(true)
    for(const role of f.roles)f.nodes.delete('/run/systemd/transient/'+role.parent)
    f.commands.length=0;await f.resources.reclaim(f.record,f.plan);expect(f.commands).toEqual([])
  })
})
