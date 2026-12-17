import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxExecutionResources } from './execution-linux-resources.js'
import { isInstalledDomainCreationProfile } from './execution-installed-runtime.js'
import type { ExecutionControlContext } from './execution-control-dispatch.js'
import type { ExecutionControlCreateRequest } from './execution-control-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import type { LinuxExecutionSlots } from './execution-linux-slots.js'
import type { LinuxExecutionResourceSupervisor } from './execution-linux-resource-supervisor.js'
import type { LinuxExecutionResourceSlot } from './execution-opensandbox-types.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { executionSystemdDirectory } from './execution-systemd-shutdown.js'

import type { LinuxExecutionProviderResolver } from './execution-linux-provider-egress.js'
import * as workspaceAnchors from './execution-linux-workspace-anchor.js'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
afterEach(() => { vi.restoreAllMocks() })

function fixture(resolveProvider?: LinuxExecutionProviderResolver, pooled = false, poolCpu?:{apply():void},
  acceptsProfile: (id: string) => boolean = () => true) {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');vi.spyOn(process, 'getuid').mockReturnValue(0)
  const memory = 1048576, group = '/crabot.slice/crabot-a.slice', files = new Map<string, string>([
    ['/proc/self/mountinfo', '26 21 7:1 / /volume rw,nodev,nosuid - ext4 /dev/loop1 rw,nodev,nosuid'],
    ['/sys/fs/cgroup' + group + '/memory.max', String(16 * memory)], ['/sys/fs/cgroup' + group + '/memory.swap.max', '0'],
    ['/sys/fs/cgroup' + group + '/pids.max', '64'], ['/sys/fs/cgroup' + group + '/cpu.max', '100000 100000'],
  ])
  const directories = new Set<string>(['/', '/volume/work'])
  for (const value of ['/run/cqresources', '/volume', '/sys/fs/cgroup' + group, executionSystemdDirectory]) {
    for (let current = value; current !== '/'; current = path.dirname(current)) directories.add(current)
  }
  vi.spyOn(fs, 'realpathSync').mockImplementation(file => String(file))
  vi.spyOn(fs, 'lstatSync').mockImplementation(file => {
    const name = String(file)
    if (!directories.has(name)) throw Object.assign(new Error('missing fixture directory'), { code: 'ENOENT' })
    return { uid: name === '/volume/work' ? 62001 : 0, gid: name === '/volume/work' ? 62001 : 0,
      mode: name === '/volume/work' ? 0o40700 : 0o40755, isDirectory: () => true } as fs.Stats
  })
  vi.spyOn(fs, 'statfsSync').mockImplementation(() => ({ blocks: 16n, bsize: BigInt(memory), files: 128n }) as fs.BigIntStatsFs)
  vi.spyOn(fs, 'mkdirSync').mockImplementation(value => { directories.add(String(value));return undefined })
  vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data, options) => {
    const name = String(file)
    expect(directories.has(path.dirname(name))).toBe(true)
    expect(options).toEqual({ flag: 'wx', mode: 0o600 })
    files.set(name, String(data))
  })
  const descriptors = new Map<number, { bytes: Buffer; offset: number }>();let next = 10
  vi.spyOn(fs, 'openSync').mockImplementation(value => {
    const file = String(value)
    if (!files.has(file)) throw new Error('missing fixture file')
    const fd = next++;descriptors.set(fd, { bytes: Buffer.from(files.get(file)!), offset: 0 });return fd
  })
  vi.spyOn(fs, 'fstatSync').mockImplementation(() => ({ isFile: () => true }) as fs.Stats)
  vi.spyOn(fs, 'readSync').mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number) => {
    const record = descriptors.get(fd)!, count = Math.min(length, record.bytes.length - record.offset)
    record.bytes.copy(buffer, offset, record.offset, record.offset + count);record.offset += count;return count
  }) as typeof fs.readSync)
  vi.spyOn(fs, 'closeSync').mockImplementation(fd => { descriptors.delete(fd) })
  let finish!: (error: Error) => void, started!:()=>void
  const commandStarted=new Promise<void>(resolve=>{started=resolve})
  vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: unknown, callback: (error: Error, stdout: string) => void) => {
    finish = error => callback(error, '');started()
    return {} as ReturnType<typeof execFile>
  }) as typeof execFile)
  const slot:LinuxExecutionResourceSlot={baseline_id:'a0000000-0000-4000-8000-000000000001',instance_id:'a',
    parent:{parent:'crabot-a-slot.slice',cgroup_path:group+'/crabot-a-slot.slice',memory_bytes:memory,pids:1,nano_cpus:500000000},
    identity:{boot_id:'a0000000-0000-4000-8000-000000000002',cgroup_inode:'101',invocation_id:'a'.repeat(32)},lease:null}
  directories.add('/sys/fs/cgroup'+slot.parent.cgroup_path)
  for(const [name,value] of Object.entries({'memory.max':memory,'memory.swap.max':0,'pids.max':1,'cpu.max':'50000 100000'}))
    files.set('/sys/fs/cgroup'+slot.parent.cgroup_path+'/'+name,String(value))
  const physical={baseline:{baseline_id:slot.baseline_id,pool_id:'e0000000-0000-4000-8000-000000000001',slot_id:1,kind:'work' as const,
    resources:{memory_bytes:memory,pids:1},commitment_resources:{memory_bytes:2*memory,pids:32}},parent:slot.parent,identity:slot.identity}
  let admitted=false
  const poolAllocation=vi.fn((value:ExecutionDomainRecord)=>{
    if(!admitted||value.domain_id!==record.domain_id||value.commitment_id!==record.commitment_id
      ||value.execution_id!==record.execution_id||JSON.stringify(value.owner)!==JSON.stringify(record.owner))throw new ExecutionControlError('NOT_READY')
    return structuredClone(slot)
  })
  const claim=vi.fn((record:ExecutionDomainRecord,baseline:string)=>{
    expect(baseline).toBe(slot.baseline_id);expect(slot.lease).toBeNull()
    slot.lease={lease_id:'c0000000-0000-4000-8000-000000000001',domain_id:record.domain_id,owner:{...record.owner},execution_id:record.execution_id,
      commitment_id:record.commitment_id,resources:{memory_bytes:2*memory,pids:32},state:'assigned',resource_floor:null}
    return structuredClone(slot)
  })
  const slots={snapshot:()=>({version:1,slots:[structuredClone(slot)]}),claim,poolAllocation,poolSlots:()=>pooled?[structuredClone(physical)]:[],persistenceBlocked:false} as unknown as LinuxExecutionSlots
  const activate=vi.fn(async()=>({state:'active'}))
  const supervisor={run:activate,persistenceBlocked:false} as unknown as LinuxExecutionResourceSupervisor
  const allocator={reserve:vi.fn(()=>({status:'capacity_wait' as const,scope:'platform' as const}))}
  const account={ uid: 62001, gid: 62001,
      taskWorkspacesRoot: '/owner/workspaces', workerRuntimeRoot: '/owner/agent/worker-runtime',
      workspaces: new Map([['default', { path: '/volume/work', volume: '/volume', max_bytes: 16 * memory, max_inodes: 128 }]]) }
  const resources = new LinuxExecutionResources({ runtime_directory: '/run/cqresources', image: 'sha256:' + '1'.repeat(64), arch: 'arm64', resolveProvider }, {
    account: () => pooled?account:{...account,parent:{parent:'crabot-a.slice',cgroup_path:group,memory_bytes:16*memory,pids:64,nano_cpus:1000000000}},
    profile: id => acceptsProfile(id) ? { work: { memory_bytes: memory, pids: 16, nano_cpus: 250000000 }, auxiliary: { memory_bytes: memory, pids: 16, nano_cpus: 250000000 },
      disk_bytes: memory, runtime_bytes: memory } : undefined,
  }, {} as ExecutionOpenSandboxClient, { inspectPeer: () => null, inspectProcess: () => null },slots,supervisor,pooled?allocator:undefined,poolCpu,
    pooled ? { observeEngineMounts: () => { throw Error('unexpected engine mount inspection before preparation') } } : undefined)
  const context: ExecutionControlContext = { uid: 62001, peer: { pid: 10, parent: 1, owner: '62001', started: 'boot:start', executable: '/opt/node' },
    owner: { instance_id: 'a', runtime_id: 'one' }, connection_id: 'one', isCurrent: () => true }
  const request: ExecutionControlCreateRequest = { version: 1, id: 1, generation: 'a0000000-0000-4000-8000-000000000001',
    method: 'create_domain', execution_id: 'work', profile_id: 'fixture', workspace_id: 'default' }
  const record: ExecutionDomainRecord = { domain_id: 'b0000000-0000-4000-8000-000000000001', owner: context.owner,
    execution_id: 'work', commitment_id: 'held', sandbox_id: null, state: 'preparing', stop_requested: false }
  return { resources, context, request, record, slot, claim, activate, poolAllocation, physical, account, files, slots,allocator,
    admit:(value=true)=>{admitted=value},commandStarted,finish:(error:Error)=>finish(error) }
}

const providerDomain = (request: ExecutionControlCreateRequest): ExecutionControlCreateRequest => ({
  ...request, profile_id: 'worker-terminal-v1', provider_hostname: 'api.example.com',
  task_workspace: { layout: 'default_task', worker_id: 'w-11111111-1111-4111-8111-111111111111', device: '3', inode: '9' },
  worker_runtime: { device: '3', inode: '20' },
})

describe('Linux preparation producer settlement', () => {
  it.each(['workspace-git-v1', 'builtin-file-v1'])('keeps the original task, mount policy and no egress for %s', async profile_id => {
    const resolveProvider = vi.fn(async () => ['1.1.1.1'])
    const f = fixture(resolveProvider, true, undefined, isInstalledDomainCreationProfile)
    const verify = vi.spyOn(workspaceAnchors, 'verifyLinuxExecutionWorkspaceSource').mockImplementation(() => {})
    const git = profile_id === 'workspace-git-v1'
    const execution_id = (git ? 'workspace-git-' : 'builtin-file-') + f.request.generation
    const task_workspace = providerDomain(f.request).task_workspace!
    const request = { ...f.request, profile_id, execution_id, task_workspace }
    f.record.execution_id = execution_id
    const prepared = await f.resources.prepare(f.context, request)
    f.admit()
    request.profile_id = git ? 'builtin-file-v1' : 'workspace-git-v1'
    request.task_workspace.inode = '10'
    const plan = prepared.plan(f.record), body = JSON.parse(plan.request_json)
    expect(body.networkPolicy).toEqual({ defaultAction: 'deny', egress: [] })
    expect(resolveProvider).not.toHaveBeenCalled()
    expect(body.volumes[0]).toEqual({ name: 'workspace', mountPath: '/workspace', readOnly: git,
      host: { path: expect.stringContaining('/task-workspace.default_task.' + task_workspace.worker_id + '.3.9') } })
    expect(verify.mock.calls[0][0].readOnly ?? false).toBe(git)
    const mounts = () => Reflect.get(f.resources, 'mounts').call(f.resources, f.record,
      { ...plan, request_json: JSON.stringify(body) }, 'work')
    expect(mounts()[0]).toEqual({ source: body.volumes[0].host.path, destination: '/workspace', writable: !git })
    body.volumes[0].readOnly = !git
    expect(mounts).toThrow('NOT_READY')
    if (git) {
      body.volumes[0].readOnly = true
      body.volumes[0].host.path = '/volume/work'
      expect(mounts).toThrow('NOT_READY')
    }
    prepared.releasePreparation()
  })
  it.each(['worker-terminal-v1', 'worker-codex-v1'])('the installed control service refuses new %s before provider or resource preparation', async profile_id => {
    const resolveProvider = vi.fn(async () => ['1.1.1.1'])
    const f = fixture(resolveProvider, false, undefined, isInstalledDomainCreationProfile)
    await expect(f.resources.prepare(f.context, { ...providerDomain(f.request), profile_id })).rejects.toMatchObject({ code: 'NOT_READY' })
    expect(resolveProvider).not.toHaveBeenCalled()
    expect(f.claim).not.toHaveBeenCalled()
    expect(f.activate).not.toHaveBeenCalled()
    expect(f.slot.lease).toBeNull()
  })

  it.each(['mcp-stdio-v1', 'schedule-script-v1', 'builtin-shell-v1', 'builtin-file-v1'])('the installed control service prepares %s with the original limits', async profile_id => {
    const f = fixture(undefined, false, undefined, isInstalledDomainCreationProfile)
    const task = profile_id.startsWith('builtin-') ? { task_workspace: providerDomain(f.request).task_workspace } : {}
    const prepared = await f.resources.prepare(f.context, { ...f.request, profile_id, ...task })
    expect(prepared.resources).toEqual({ memory_bytes: 2097152, pids: 32 })
    prepared.releasePreparation()
  })

  it.each(['unverified','disconnected'] as const)('does not create a domain after CPU policy is %s',async failure=>{
    const apply=vi.fn(()=>{
      expect(f.activate).toHaveBeenCalledOnce()
      expect(execFile).not.toHaveBeenCalled()
      if(failure==='unverified')throw new ExecutionControlError('NOT_READY')
      f.context.isCurrent=()=>false
    })
    const f=fixture(undefined,true,{apply}),prepared=await f.resources.prepare(f.context,f.request);f.admit()
    await expect(prepared.materialize(f.record,prepared.plan(f.record))).rejects.toThrow(failure==='unverified'?'NOT_READY':'STALE_INSTANCE')
    expect(apply).toHaveBeenCalledOnce();expect(execFile).not.toHaveBeenCalled()
    expect(f.slot.lease).not.toBeNull();expect(prepared.preparationSettled()).toBe(true)
    prepared.releasePreparation()
  })

  it('binds a pool allocator to the original request and refuses a disconnected, changed or released preparation before Root reserve', async()=>{
    const f=fixture(undefined,true),prepared=await f.resources.prepare(f.context,f.request),resources={memory_bytes:2097152,pids:32}
    expect(prepared.allocator!.reserve(f.record.owner,'work',resources).status).toBe('capacity_wait')
    expect(f.allocator.reserve).toHaveBeenCalledOnce()
    expect(()=>prepared.allocator!.reserve({...f.record.owner,runtime_id:'new'},'work',resources)).toThrow('UNAUTHORIZED')
    expect(()=>prepared.allocator!.reserve(f.record.owner,'different',resources)).toThrow('UNAUTHORIZED')
    expect(()=>prepared.allocator!.reserve(f.record.owner,'work',{...resources,pids:1})).toThrow('UNAUTHORIZED')
    f.context.isCurrent=()=>false
    expect(()=>prepared.allocator!.reserve(f.record.owner,'work',resources)).toThrow('STALE_INSTANCE')
    f.context.isCurrent=()=>true;prepared.releasePreparation()
    expect(()=>prepared.allocator!.reserve(f.record.owner,'work',resources)).toThrow('STALE_INSTANCE')
    expect(f.allocator.reserve).toHaveBeenCalledOnce()
  })

  it('does not occupy a shared pool position during prepare, and plans only the original committed allocation', async () => {
    const f=fixture(undefined,true),first=await f.resources.prepare(f.context,f.request)
    const second=await f.resources.prepare(f.context,{...f.request,execution_id:'second'})
    expect(f.poolAllocation).not.toHaveBeenCalled();expect(f.claim).not.toHaveBeenCalled();expect(execFile).not.toHaveBeenCalled()
    expect(()=>first.plan(f.record)).toThrow('NOT_READY')
    f.admit();const plan=first.plan(f.record)
    expect(plan.roles.work.cgroup_path.startsWith(f.slot.parent.cgroup_path+'/')).toBe(true)
    first.releasePreparation();first.releasePreparation()
    expect(()=>first.plan(f.record)).toThrow('NOT_READY')
    expect(f.slot.lease).toBeNull();second.releasePreparation()
  })

  it('does not resolve a different owner, execution or domain after pool admission', async () => {
    const f=fixture(undefined,true),prepared=await f.resources.prepare(f.context,f.request);f.admit()
    for(const record of [{...f.record,owner:{...f.record.owner,runtime_id:'other'}},{...f.record,execution_id:'other'},
      {...f.record,domain_id:'b0000000-0000-4000-8000-000000000002'}])expect(()=>prepared.plan(record)).toThrow()
    expect(f.claim).not.toHaveBeenCalled();expect(execFile).not.toHaveBeenCalled();prepared.releasePreparation()
  })

  it('captures the original execution instead of accepting a caller mutation while waiting', async () => {
    const f=fixture(undefined,true),prepared=await f.resources.prepare(f.context,f.request);f.admit();f.request.execution_id='changed'
    expect(prepared.plan(f.record).execution_id).toBe('work')
    expect(()=>prepared.plan({...f.record,execution_id:'changed'})).toThrow('STALE_INSTANCE');prepared.releasePreparation()
  })

  it('keeps the claimed position when its base cap fails preflight, without starting a helper or domain', async () => {
    const f=fixture(undefined,true),prepared=await f.resources.prepare(f.context,f.request);f.admit()
    const plan=prepared.plan(f.record)
    f.files.set('/sys/fs/cgroup'+f.slot.parent.cgroup_path+'/pids.max','999')
    await expect(prepared.materialize(f.record,plan)).rejects.toThrow('NOT_READY');expect(f.claim).toHaveBeenCalledOnce()
    expect(f.slot.lease).not.toBeNull();expect(prepared.preparationSettled()).toBe(true);expect(execFile).not.toHaveBeenCalled()
    expect(f.activate).not.toHaveBeenCalled();prepared.releasePreparation()
  })

  it('rechecks the original committed allocation after helper completion before creating any domain', async () => {
    const f=fixture(undefined,true),prepared=await f.resources.prepare(f.context,f.request);f.admit()
    const plan=prepared.plan(f.record)
    f.activate.mockImplementation(async()=>{f.admit(false);return {state:'active'}})
    await expect(prepared.materialize(f.record,plan)).rejects.toThrow('NOT_READY')
    expect(f.claim).toHaveBeenCalledOnce();expect(execFile).not.toHaveBeenCalled();expect(f.slot.lease).not.toBeNull()
    prepared.releasePreparation()
  })

  it('never treats a synthetic instance permanent parent as the shared pool account boundary', async () => {
    const f=fixture(undefined,true)
    Object.assign(f.account,{parent:{parent:'crabot-a.slice',cgroup_path:'/crabot.slice/crabot-a.slice',memory_bytes:16777216,pids:64,nano_cpus:1000000000}})
    await expect(f.resources.prepare(f.context,f.request)).rejects.toThrow('NOT_READY');expect(f.poolAllocation).not.toHaveBeenCalled()
  })
  it('prepares exactly the current Provider address and binds its derived hosts file before native dispatch', async () => {
    const resolver = vi.fn(async () => ['1.1.1.1'])
    const f = fixture(resolver)
    vi.spyOn(workspaceAnchors, 'verifyLinuxExecutionWorkspaceSource').mockImplementation(() => {})
    const prepared = await f.resources.prepare(f.context, providerDomain(f.request))
    const work = JSON.parse(prepared.plan(f.record).request_json)
    expect(resolver).toHaveBeenCalledWith('api.example.com', expect.any(Function))
    expect(work.networkPolicy).toEqual({ defaultAction: 'deny', egress: [{ action: 'allow', target: '1.1.1.1', ports: [443] }] })
    expect(work.volumes.at(-1)).toEqual({ name: 'provider-hosts', mountPath: '/etc/hosts', readOnly: true,
      host: { path: expect.stringMatching(/\/io\/provider-hosts\.[a-f0-9]{64}$/) } })
    expect(f.claim).not.toHaveBeenCalled()
    expect(execFile).not.toHaveBeenCalled()
    prepared.releasePreparation()
    const ordinary = await f.resources.prepare(f.context, f.request)
    expect(JSON.parse(ordinary.plan(f.record).request_json).networkPolicy).toEqual({ defaultAction: 'deny', egress: [] })
    expect(resolver).toHaveBeenCalledOnce()
    ordinary.releasePreparation()
  })

  it('does not reserve a work slot for another profile or a withdrawn original Provider selection', async () => {
    const resolver = vi.fn(async () => ['1.1.1.1'])
    const f = fixture(resolver)
    await expect(f.resources.prepare(f.context, { ...f.request, provider_hostname: 'api.example.com' }))
      .rejects.toHaveProperty('code', 'UNAUTHORIZED')
    expect(resolver).not.toHaveBeenCalled()
    const current = vi.fn(() => false)
    await expect(f.resources.prepare({ ...f.context, isCurrent: current }, providerDomain(f.request)))
      .rejects.toHaveProperty('code', 'STALE_INSTANCE')
    expect(f.claim).not.toHaveBeenCalled()
    expect(f.slot.lease).toBeNull()
    expect(execFile).not.toHaveBeenCalled()
  })

  it('distinguishes finite helper admission from an uncertain launched helper',async()=>{
    const f=fixture(),prepared=await f.resources.prepare(f.context,f.request),plan=prepared.plan(f.record)
    f.activate.mockRejectedValueOnce(new ExecutionControlError('CAPACITY_WAIT'))
    await expect(prepared.materialize(f.record,plan)).rejects.toThrow('CAPACITY_WAIT')
    expect(prepared.preparationSettled()).toBe(true);expect(execFile).not.toHaveBeenCalled()
    expect(f.slot.lease).not.toBeNull();prepared.releasePreparation()
  })
  it('reserves only one fixed slot without native mutations and releases the reservation idempotently',async()=>{
    const f=fixture(),first=await f.resources.prepare(f.context,f.request)
    await expect(f.resources.prepare(f.context,{...f.request,execution_id:'second'})).rejects.toMatchObject({code:'CAPACITY_WAIT'})
    expect(f.claim).not.toHaveBeenCalled();expect(execFile).not.toHaveBeenCalled();expect(f.activate).not.toHaveBeenCalled()
    const plan=first.plan(f.record)
    expect(plan.roles.work.cgroup_path.startsWith(f.slot.parent.cgroup_path+'/')).toBe(true)
    first.releasePreparation();first.releasePreparation()
    expect(()=>first.plan(f.record)).toThrow()
    const replacement=await f.resources.prepare(f.context,f.request);replacement.releasePreparation()
  })

  it('does not select an occupied slot or grow the trusted inventory',async()=>{
    const f=fixture();f.claim(f.record,f.slot.baseline_id)
    await expect(f.resources.prepare(f.context,f.request)).rejects.toMatchObject({code:'CAPACITY_WAIT'})
    expect(f.activate).not.toHaveBeenCalled();expect(execFile).not.toHaveBeenCalled()
  })

  it.each(['exit', 'not-started', 'timeout', 'signal', 'unknown'] as const)('keeps the correct original settlement on %s', async kind => {
    const f = fixture(), prepared = await f.resources.prepare(f.context, f.request), plan = prepared.plan(f.record)
    expect(prepared.preparationSettled()).toBe(true)
    const known = kind === 'exit' || kind === 'not-started'
    const pending = expect(prepared.materialize(f.record, plan)).rejects.toMatchObject({ code: known ? 'NOT_READY' : 'OUTCOME_UNKNOWN' })
    await f.commandStarted
    expect(f.claim).toHaveBeenCalledOnce();expect(f.activate).toHaveBeenCalledWith(f.record,'activate')
    expect(prepared.preparationSettled()).toBe(false)
    const detail = kind === 'exit' ? { code: 1 } : kind === 'not-started' ? { code: 'ENOENT' }
      : kind === 'timeout' ? { killed: true, signal: 'SIGTERM' } : kind === 'signal' ? { signal: 'SIGKILL' } : {}
    f.finish(Object.assign(new Error('fixture command failure'), detail));await pending
    expect(prepared.preparationSettled()).toBe(known)
    prepared.releasePreparation();prepared.releasePreparation()
    expect(prepared.preparationSettled()).toBe(known)
  })
})
