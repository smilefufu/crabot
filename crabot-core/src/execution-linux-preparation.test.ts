import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxExecutionResources } from './execution-linux-resources.js'
import type { ExecutionControlContext } from './execution-control-dispatch.js'
import type { ExecutionControlCreateRequest } from './execution-control-types.js'
import type { ExecutionDomainRecord } from './execution-domain-types.js'
import type { ExecutionOpenSandboxClient } from './execution-opensandbox-client.js'
import type { LinuxExecutionSlots } from './execution-linux-slots.js'
import type { LinuxExecutionResourceSupervisor } from './execution-linux-resource-supervisor.js'
import type { LinuxExecutionResourceSlot } from './execution-opensandbox-types.js'
import { ExecutionControlError } from './execution-control-protocol.js'
import { executionSystemdDirectory } from './execution-systemd-shutdown.js'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))
afterEach(() => { vi.restoreAllMocks() })

function fixture() {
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
  const claim=vi.fn((record:ExecutionDomainRecord,baseline:string)=>{
    expect(baseline).toBe(slot.baseline_id);expect(slot.lease).toBeNull()
    slot.lease={lease_id:'c0000000-0000-4000-8000-000000000001',domain_id:record.domain_id,owner:{...record.owner},execution_id:record.execution_id,
      commitment_id:record.commitment_id,resources:{memory_bytes:2*memory,pids:32},state:'assigned',resource_floor:null}
    return structuredClone(slot)
  })
  const slots={snapshot:()=>({version:1,slots:[structuredClone(slot)]}),claim,persistenceBlocked:false} as unknown as LinuxExecutionSlots
  const activate=vi.fn(async()=>({state:'active'}))
  const supervisor={run:activate,persistenceBlocked:false} as unknown as LinuxExecutionResourceSupervisor
  const resources = new LinuxExecutionResources({ runtime_directory: '/run/cqresources', image: 'sha256:' + '1'.repeat(64), arch: 'arm64' }, {
    account: () => ({ uid: 62001, gid: 62001, parent: { parent: 'crabot-a.slice', cgroup_path: group, memory_bytes: 16 * memory, pids: 64, nano_cpus: 1000000000 },
      workspaces: new Map([['default', { path: '/volume/work', volume: '/volume', max_bytes: 16 * memory, max_inodes: 128 }]]) }),
    profile: () => ({ work: { memory_bytes: memory, pids: 16, nano_cpus: 250000000 }, auxiliary: { memory_bytes: memory, pids: 16, nano_cpus: 250000000 },
      disk_bytes: memory, runtime_bytes: memory }),
  }, {} as ExecutionOpenSandboxClient, { inspectPeer: () => null, inspectProcess: () => null },slots,supervisor)
  const context: ExecutionControlContext = { uid: 62001, peer: { pid: 10, parent: 1, owner: '62001', started: 'boot:start', executable: '/opt/node' },
    owner: { instance_id: 'a', runtime_id: 'one' }, connection_id: 'one', isCurrent: () => true }
  const request: ExecutionControlCreateRequest = { version: 1, id: 1, generation: 'a0000000-0000-4000-8000-000000000001',
    method: 'create_domain', execution_id: 'work', profile_id: 'fixture', workspace_id: 'default' }
  const record: ExecutionDomainRecord = { domain_id: 'b0000000-0000-4000-8000-000000000001', owner: context.owner,
    execution_id: 'work', commitment_id: 'held', sandbox_id: null, state: 'preparing', stop_requested: false }
  return { resources, context, request, record, slot, claim, activate, commandStarted, finish: (error: Error) => finish(error) }
}

describe('Linux preparation producer settlement', () => {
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
