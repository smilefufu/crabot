import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { executeLinuxResourceOperation, executeLinuxControlReclaim, executeLinuxControlPoolTransition } from './execution-linux-resource-helper.js'
import { runLegacyLinuxResourceHelper as runLinuxResourceHelper } from './execution-linux-resource-helper-main.js'
import type { LinuxExecutionResourceOperationRequest, LinuxExecutionResourceOperationResult } from './execution-opensandbox-types.js'
import type { LinuxExecutionControlReclaimRequest, LinuxExecutionControlReclaimResult } from './execution-control-reclaim-types.js'
import type { LinuxExecutionControlPoolRequest } from './execution-control-pool-types.js'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))
afterEach(() => { vi.restoreAllMocks();vi.unstubAllEnvs() })

function fixture(kind: 'activate' | 'reclaim' = 'reclaim') {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');vi.spyOn(process, 'getuid').mockReturnValue(0)
  const invocation = 'b'.repeat(32);vi.stubEnv('INVOCATION_ID', invocation)
  const request: LinuxExecutionResourceOperationRequest = { version: 1, operation_id: 'e0000000-0000-4000-8000-000000000001', kind,
    slots_max_bytes: 32768,
    slot: { baseline_id: 'a0000000-0000-4000-8000-000000000001', instance_id: 'a',
      parent: { parent: 'crabot-a-slot.slice', cgroup_path: '/crabot.slice/crabot-a.slice/crabot-a-slot.slice', memory_bytes: 4194304, pids: 1, nano_cpus: 500000000 },
      identity: { boot_id: 'b0000000-0000-4000-8000-000000000001', cgroup_inode: '101', invocation_id: 'a'.repeat(32) },
      lease: { lease_id: 'c0000000-0000-4000-8000-000000000001', domain_id: 'd0000000-0000-4000-8000-000000000001',
        owner: { instance_id: 'a', runtime_id: 'one' }, execution_id: 'task', commitment_id: 'commitment', resources: { memory_bytes: 100663296, pids: 16 },
        state: kind === 'activate' ? 'assigned' : 'reclaiming', resource_floor: null } },
    helper: { unit: 'crabot-resource-e0000000000040008000000000000001.service',
      cgroup_path: '/crabot-control.slice/crabot-resource-e0000000000040008000000000000001.service', memory_bytes: 67108864, nano_cpus: 250000000, pids: 8, timeout_ms: 5000 } }
  const target = '/sys/fs/cgroup' + request.slot.parent.cgroup_path, own = '/sys/fs/cgroup' + request.helper.cgroup_path
  const files = new Map<string, string>([
    ['/proc/self/cgroup', '0::' + request.helper.cgroup_path], ['/proc/sys/kernel/random/boot_id', request.slot.identity.boot_id],
    [own + '/memory.max', String(request.helper.memory_bytes)], [own + '/memory.swap.max', '0'], [own + '/pids.max', '8'], [own + '/cpu.max', '25000 100000'],
    [target + '/memory.max', String(kind === 'activate' ? 4194304 : 104857600)], [target + '/pids.max', kind === 'activate' ? '1' : '17'],
    [target + '/memory.swap.max', '0'], [target + '/cpu.max', '50000 100000'], [target + '/memory.current', kind === 'activate' ? '32768' : '8388608'],
    [target + '/memory.reclaim', ''], [target + '/cgroup.events', 'populated 0\nfrozen 0'], [target + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 0'],
  ])
  const directories = new Set(['/', '/state'])
  for (const directory of [target, own]) for (let current = directory; current !== '/'; current = path.dirname(current)) directories.add(current)
  let inode = 101n, canonical = true, reclaim: 'release' | 'pinned' | 'error' = 'release'
  let next = 10, onWrite: ((file: string) => void) | undefined
  const descriptors = new Map<number, { file: string; bytes: Buffer; offset: number }>()
  const writes: Array<{ file: string; value: string }> = [], commands: Array<{ file: string; args: string[]; options: any }> = []
  const helperFacts = { Id: request.helper.unit, Job: '1 /org/freedesktop/systemd1/job/1', Transient: 'yes',
    LoadState: 'loaded', FragmentPath: '/run/systemd/transient/' + request.helper.unit,
    ControlGroup: request.helper.cgroup_path, InvocationID: invocation, Type: 'oneshot', RemainAfterExit: 'yes' }
  const parentFacts = { Id: request.slot.parent.parent, Job: '', Transient: 'yes', LoadState: 'loaded',
    FragmentPath: '/run/systemd/transient/' + request.slot.parent.parent, Description: request.slot.parent.parent,
    MemoryMax: files.get(target + '/memory.max')!, TasksMax: files.get(target + '/pids.max')!,
    ControlGroup: request.slot.parent.cgroup_path, InvocationID: request.slot.identity.invocation_id }
  let deadline = 't 5000000', setter: 'apply' | 'ignore' | 'lost' = 'apply'
  vi.spyOn(fs, 'realpathSync').mockImplementation(value => canonical ? String(value) : '/changed')
  vi.spyOn(fs, 'lstatSync').mockImplementation(value => {
    const file = String(value)
    if (!directories.has(file) && !files.has(file)) throw Object.assign(new Error('missing synthetic fact'), { code: 'ENOENT' })
    return { uid: 0, mode: directories.has(file) ? file === '/state' ? 0o40700 : 0o40755 : 0o100600,
      isDirectory: () => directories.has(file), isFile: () => files.has(file) } as fs.Stats
  })
  vi.spyOn(fs, 'statSync').mockImplementation(() => ({ ino: inode }) as unknown as fs.Stats)
  vi.spyOn(fs, 'openSync').mockImplementation((value, flags) => {
    const file = String(value), mask = Number(flags)
    if (mask & fs.constants.O_CREAT) {
      if (files.has(file) && mask & fs.constants.O_EXCL) throw Object.assign(new Error('exists'), { code: 'EEXIST' })
      files.set(file, '')
    }
    if (!files.has(file) && !directories.has(file)) throw Object.assign(new Error('missing synthetic file'), { code: 'ENOENT' })
    const fd = next++;descriptors.set(fd, { file, bytes: Buffer.from(files.get(file) ?? ''), offset: 0 });return fd
  })
  vi.spyOn(fs, 'fstatSync').mockImplementation(fd => ({ uid: 0, mode: 0o100600, nlink: 1, size: descriptors.get(fd)!.bytes.length,
    isFile: () => !directories.has(descriptors.get(fd)!.file) }) as fs.Stats)
  vi.spyOn(fs, 'readSync').mockImplementation(((fd: number, bytes: Buffer, offset: number, length: number) => {
    const record = descriptors.get(fd)!, count = Math.min(length, record.bytes.length - record.offset)
    record.bytes.copy(bytes, offset, record.offset, record.offset + count);record.offset += count;return count
  }) as typeof fs.readSync)
  vi.spyOn(fs, 'closeSync').mockImplementation(fd => { descriptors.delete(fd) })
  vi.spyOn(fs, 'writeSync').mockImplementation(((fd: number, bytes: Buffer) => {
    const file = descriptors.get(fd)!.file, value = bytes.toString();writes.push({ file, value });onWrite?.(file)
    if (file === target + '/memory.reclaim') {
      if (reclaim === 'error') throw Object.assign(new Error('private kernel error body'), { code: 'EIO' })
      if (reclaim === 'pinned') throw Object.assign(new Error('partial reclaim'), { code: 'EAGAIN' })
      files.set(target + '/memory.current', '32768')
    } else files.set(file, value)
    return bytes.length
  }) as typeof fs.writeSync)
  vi.spyOn(fs, 'writeFileSync').mockImplementation((value, data) => { files.set(typeof value === 'number' ? descriptors.get(value)!.file : String(value), String(data)) })
  vi.spyOn(fs, 'fsyncSync').mockImplementation(() => {})
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { files.set(String(to), files.get(String(from))!);files.delete(String(from)) })
  vi.spyOn(fs, 'unlinkSync').mockImplementation(value => {
    if (!files.delete(String(value))) throw Object.assign(new Error('missing temporary record'), { code: 'ENOENT' })
  })
  vi.mocked(execFileSync).mockImplementation(((file: string, args: string[], options: unknown) => {
    commands.push({ file, args, options })
    if (file === '/usr/bin/busctl') {
      if (!args.includes('SetProperties')) return deadline
      if (setter !== 'ignore') {
        parentFacts.MemoryMax = args[args.indexOf('MemoryMax') + 2]
        parentFacts.TasksMax = args[args.indexOf('TasksMax') + 2]
        parentFacts.Description = args[args.indexOf('Description') + 2]
        files.set(target + '/memory.max', parentFacts.MemoryMax);files.set(target + '/pids.max', parentFacts.TasksMax)
      }
      if (setter === 'lost') throw new Error('manager reply lost')
      return ''
    }
    if (file !== '/usr/bin/systemctl') throw new Error('Unexpected executable')
    const facts = args[args.length - 1] === helperFacts.Id ? helperFacts : parentFacts
    return Object.entries(facts).map(([key, value]) => key + '=' + value).join('\n')
  }) as typeof execFileSync)
  const current = vi.fn(() => {})
  const file = '/state/slot-operation-' + request.slot.baseline_id + '.json', resultFile = '/state/slot-result-' + request.slot.baseline_id + '.json'
  const pending: LinuxExecutionResourceOperationResult = { version: 1, operation_id: request.operation_id, baseline_id: request.slot.baseline_id,
    lease_id: request.slot.lease!.lease_id, helper_invocation_id: null, state: 'pending', memory_current_bytes: null, resource_floor: null }
  files.set(file, JSON.stringify(request));files.set(resultFile, JSON.stringify(pending));files.set('/state/resource-slots.json', JSON.stringify({ version: 1, slots: [request.slot] }))
  return { request, target, own, files, writes, commands, current, helperFacts, parentFacts, file, resultFile,
    pinned: () => { reclaim = 'pinned' }, failReclaim: () => { reclaim = 'error' }, changeInode: () => { inode++ },
    alias: () => { canonical = false }, deadline: (value: string) => { deadline = value }, beforeWrite: (callback: (file: string) => void) => { onWrite = callback },
    setter: (value: typeof setter) => { setter = value }, reapplyManager: () => {
      files.set(target + '/memory.max', parentFacts.MemoryMax);files.set(target + '/pids.max', parentFacts.TasksMax)
    } }
}

function controlFixture() {
  const f = fixture('activate'), slot = { baseline_id: f.request.slot.baseline_id, instance_id: 'a'.repeat(64), uid: 62001,
    parent: { ...f.request.slot.parent }, identity: { ...f.request.slot.identity } }
  const request: LinuxExecutionControlReclaimRequest = { version: 1, operation_id: f.request.operation_id, kind: 'reclaim_control', slot, helper: f.request.helper }
  for (let current = f.target;; current = path.dirname(current)) {
    for (const name of ['cgroup.procs', 'cgroup.threads', 'cgroup.subtree_control']) f.files.set(current + '/' + name, '')
    if (current === '/sys/fs/cgroup') break
  }
  f.files.set(f.target + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 1')
  const file = '/state/core-operation-' + slot.baseline_id + '.json', resultFile = '/state/core-result-' + slot.baseline_id + '.json'
  const pending: LinuxExecutionControlReclaimResult = { version: 1, operation_id: request.operation_id, baseline_id: slot.baseline_id,
    helper_invocation_id: null, state: 'pending', memory_current_bytes: null }
  f.files.set(file, JSON.stringify(request));f.files.set(resultFile, JSON.stringify(pending))
  const coreFile = '/state/core-' + slot.baseline_id + '.json'
  f.files.set(coreFile, JSON.stringify({ version: 1, baseline_id: slot.baseline_id, instance_id: slot.instance_id, uid: slot.uid,
    phase: 'idle', launch: null, birth: null }))
  f.beforeWrite(() => { f.files.set(f.target + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 0') })
  return { ...f, request, file, resultFile, coreFile }
}

function controlPoolFixture(kind: LinuxExecutionControlPoolRequest['kind'] = 'park_control') {
  const f = fixture(kind === 'activate_control' ? 'activate' : 'reclaim'), original = f.request.slot
  for (let current = f.target;; current = path.dirname(current)) {
    for (const name of ['cgroup.procs', 'cgroup.threads', 'cgroup.subtree_control']) f.files.set(current + '/' + name, '')
    if (current === '/sys/fs/cgroup') break
  }
  const request: LinuxExecutionControlPoolRequest = { version: 1, operation_id: f.request.operation_id, kind,
    slot: { baseline: { baseline_id: original.baseline_id, pool_id: 'f0000000-0000-4000-8000-000000000001', slot_id: 1, kind: 'control',
      resources: { memory_bytes: original.parent.memory_bytes, pids: original.parent.pids }, commitment_resources: { ...original.lease!.resources } },
      parent: { ...original.parent }, identity: { ...original.identity } },
    lease: { lease_id: original.lease!.lease_id, baseline_id: original.baseline_id, pool_id: 'f0000000-0000-4000-8000-000000000001', slot_id: 1,
      boot_id: original.identity.boot_id, binding_sha256: 'd'.repeat(64), uid: 62001, gid: 62001, kind: 'control', instance_id: 'a'.repeat(64),
      startup_id: 'a0000000-0000-4000-8000-000000000002', state: 'committed' }, helper: { ...f.request.helper } }
  const guard = vi.fn(() => {}), ready = vi.fn(() => true)
  return { ...f, request, guard, ready, run: () => executeLinuxControlPoolTransition(request, f.current, guard, ready) }
}

describe('independent control pool activate and park', () => {
  it('activates the original empty control parent to B+C in both Kernel and manager before reporting active', () => {
    const f = controlPoolFixture('activate_control'), result = f.run()
    expect(result).toMatchObject({ state: 'active', lease_id: f.request.lease.lease_id, memory_current_bytes: 32768 })
    expect(f.files.get(f.target + '/memory.max')).toBe('104857600'); expect(f.files.get(f.target + '/pids.max')).toBe('17')
    expect(f.parentFacts).toMatchObject({ MemoryMax: '104857600', TasksMax: '17', Description: 'crabot-control-pool-operation-' + f.request.operation_id })
    expect(f.commands.filter(c => c.args.includes('SetProperties'))).toHaveLength(1)
    expect(f.writes.map(row => path.basename(row.file))).toEqual(['pids.max', 'memory.max'])
    expect(f.guard).toHaveBeenCalled(); expect(f.ready).toHaveBeenCalled()
  })

  it('parks an original stopped parent at B without manufacturing a work domain or returning any resource credit', () => {
    const f = controlPoolFixture(), result = f.run()
    expect(result).toEqual({ version: 1, operation_id: f.request.operation_id, baseline_id: f.request.slot.baseline.baseline_id,
      lease_id: f.request.lease.lease_id, helper_invocation_id: 'b'.repeat(32), state: 'parked', memory_current_bytes: 32768 })
    expect(f.files.get(f.target + '/memory.max')).toBe('4194304'); expect(f.files.get(f.target + '/pids.max')).toBe('1')
    expect(f.parentFacts).toMatchObject({ MemoryMax: '4194304', TasksMax: '1' })
    expect(f.writes.map(row => path.basename(row.file))).toEqual(['memory.reclaim', 'pids.max', 'memory.max'])
    expect(f.commands.filter(c => c.args.includes('SetProperties'))).toHaveLength(1)
  })

  it.each(['pinned-memory', 'objects-not-ready'] as const)('retains the full peak when %s prevents parking', reason => {
    const f = controlPoolFixture()
    if (reason === 'pinned-memory') f.pinned()
    else f.ready.mockReturnValue(false)
    expect(f.run()).toMatchObject({ state: 'reclaiming' })
    expect(f.writes.map(row => path.basename(row.file))).toEqual(['memory.reclaim'])
    expect(f.files.get(f.target + '/memory.max')).toBe('104857600'); expect(f.files.get(f.target + '/pids.max')).toBe('17')
    expect(f.commands.some(c => c.args.includes('SetProperties'))).toBe(false)
  })

  it('uses the actual memory readback after EAGAIN and refuses activation while object cleanup is incomplete', () => {
    const f = controlPoolFixture(); f.pinned()
    f.beforeWrite(file => { if (file.endsWith('/memory.reclaim')) f.files.set(f.target + '/memory.current', '32768') })
    expect(f.run()).toMatchObject({ state: 'parked' })
    vi.restoreAllMocks()
    const next = controlPoolFixture('activate_control'); next.ready.mockReturnValue(false)
    expect(() => next.run()).toThrow(); expect(next.writes).toEqual([])
  })

  it.each(['reserved', 'work-role', 'slot', 'pool', 'boot', 'uid-zero', 'binding', 'baseline-role', 'extra-field', 'overflow',
    'active', 'descendant', 'inode', 'manager', 'pids-limit', 'memory-limit', 'swap', 'cpu', 'helper-budget', 'old-lease', 'queued-job'] as const)(
    'rejects unsafe %s before changing the original parent', reason => {
      const f = controlPoolFixture()
      if (reason === 'reserved') f.request.lease.state = 'reserved'
      if (reason === 'work-role') (f.request.lease as any).kind = 'work'
      if (reason === 'slot') f.request.lease.slot_id++
      if (reason === 'pool') f.request.lease.pool_id = f.request.operation_id
      if (reason === 'boot') f.files.set('/proc/sys/kernel/random/boot_id', f.request.operation_id)
      if (reason === 'uid-zero') f.request.lease.uid = 0
      if (reason === 'binding') f.request.lease.binding_sha256 = 'untrusted'
      if (reason === 'baseline-role') f.request.slot.baseline.kind = 'work'
      if (reason === 'extra-field') Object.assign(f.request.lease, { domain_id: f.request.operation_id })
      if (reason === 'overflow') f.request.slot.baseline.commitment_resources.memory_bytes = Number.MAX_SAFE_INTEGER
      if (reason === 'active') f.files.set(f.target + '/cgroup.events', 'populated 1\nfrozen 0')
      if (reason === 'descendant') f.files.set(f.target + '/cgroup.stat', 'nr_descendants 1\nnr_dying_descendants 0')
      if (reason === 'inode') f.changeInode()
      if (reason === 'manager') f.parentFacts.InvocationID = 'c'.repeat(32)
      if (reason === 'pids-limit') f.files.set(f.target + '/pids.max', 'max')
      if (reason === 'memory-limit') f.files.set(f.target + '/memory.max', 'max')
      if (reason === 'swap') f.files.set(f.target + '/memory.swap.max', 'max')
      if (reason === 'cpu') f.files.set(f.target + '/cpu.max', 'max 100000')
      if (reason === 'helper-budget') f.files.set(f.own + '/memory.max', 'max')
      if (reason === 'old-lease') f.current.mockImplementation(() => { throw new Error('original lease changed') })
      if (reason === 'queued-job') f.parentFacts.Job = '2 /org/freedesktop/systemd1/job/2'
      expect(() => f.run()).toThrow(); expect(f.writes).toEqual([])
    })

  it('stops after ownership changes during reclaim without shrinking or dispatching a manager mutation', () => {
    const f = controlPoolFixture()
    f.beforeWrite(() => { f.current.mockImplementation(() => { throw new Error('old owner lost') }) })
    expect(() => f.run()).toThrow('old owner lost')
    expect(f.writes.map(row => path.basename(row.file))).toEqual(['memory.reclaim'])
    expect(f.files.get(f.target + '/memory.max')).toBe('104857600')
    expect(f.commands.some(c => c.args.includes('SetProperties'))).toBe(false)
  })

  it.each(['memory.max', 'memory.swap.max', 'pids.max', 'cpu.max', 'memory.reclaim'])(
    'refuses an ordinary-user writable %s before any transition', name => {
      const f = controlPoolFixture(), inspect = vi.mocked(fs.lstatSync).getMockImplementation()!
      vi.mocked(fs.lstatSync).mockImplementation(((value: fs.PathLike) => {
        const info = inspect(value)
        return String(value) === f.target + '/' + name ? { ...info, mode: 0o100666 } : info
      }) as typeof fs.lstatSync)
      expect(() => f.run()).toThrow(); expect(f.writes).toEqual([])
    })

  it.each(['ignore', 'lost'] as const)('does not report parked or retry when the manager reply is %s', failure => {
    const f = controlPoolFixture(); f.setter(failure)
    expect(() => f.run()).toThrow()
    expect(f.commands.filter(c => c.args.includes('SetProperties'))).toHaveLength(1)
  })
})

describe('control-only parent reclamation', () => {
  it('reports a bounded dying Core parent ready only from the object capacity proof',()=>{
    const f=controlFixture();f.beforeWrite(()=>{})
    const guard=vi.fn(),ready=vi.fn(()=>true)
    expect(executeLinuxControlReclaim(f.request,f.current,guard,ready)).toMatchObject({state:'ready'})
    expect(guard).toHaveBeenCalled();expect(ready).toHaveBeenCalledOnce()
    expect(f.files.get(f.target+'/cgroup.stat')).toContain('nr_dying_descendants 1')
  })
  it('reclaims the original idle control parent once without changing limits or work credits', () => {
    const f = controlFixture(), before = { memory: f.parentFacts.MemoryMax, pids: f.parentFacts.TasksMax, description: f.parentFacts.Description }
    expect(executeLinuxControlReclaim(f.request, f.current)).toMatchObject({ state: 'ready', memory_current_bytes: 32768 })
    expect(f.writes).toEqual([{ file: f.target + '/memory.reclaim', value: '32768' }])
    expect(f.commands.filter(c => c.args.includes('SetProperties'))).toHaveLength(0)
    expect(f.parentFacts).toMatchObject({ MemoryMax: before.memory, TasksMax: before.pids, Description: before.description })
  })
  it('uses actual kernel state after EAGAIN rather than treating it as failure or success', () => {
    const f = controlFixture();f.pinned()
    f.beforeWrite(() => { f.files.set(f.target + '/memory.current', '0');f.files.set(f.target + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 0') })
    expect(executeLinuxControlReclaim(f.request, f.current)).toMatchObject({ state: 'ready', memory_current_bytes: 0 })
    expect(f.writes).toHaveLength(1)
  })
  it('keeps a still-dying control parent unready without reducing its original budget', () => {
    const f = controlFixture();f.pinned();f.beforeWrite(() => {})
    expect(executeLinuxControlReclaim(f.request, f.current)).toMatchObject({ state: 'reclaiming' })
    expect(f.writes).toHaveLength(1);expect(f.files.get(f.target + '/memory.max')).toBe('4194304')
  })
  it.each(['active', 'live-descendant', 'boot', 'inode', 'manager', 'memory-limit', 'helper-budget', 'stale-core'])(
    'rejects unsafe %s before reclaiming', reason => {
      const f = controlFixture()
      if (reason === 'active') f.files.set(f.target + '/cgroup.events', 'populated 1\nfrozen 0')
      if (reason === 'live-descendant') f.files.set(f.target + '/cgroup.stat', 'nr_descendants 1\nnr_dying_descendants 0')
      if (reason === 'boot') f.files.set('/proc/sys/kernel/random/boot_id', 'a0000000-0000-4000-8000-000000000002')
      if (reason === 'inode') f.changeInode()
      if (reason === 'manager') f.parentFacts.InvocationID = 'c'.repeat(32)
      if (reason === 'memory-limit') f.files.set(f.target + '/memory.max', 'max')
      if (reason === 'helper-budget') f.files.set(f.own + '/memory.max', 'max')
      if (reason === 'stale-core') f.current.mockImplementation(() => { throw new Error('Core started') })
      expect(() => executeLinuxControlReclaim(f.request, f.current)).toThrow();expect(f.writes).toEqual([])
    })
  it('binds its private transport to the original idle Core record, and refuses replay', () => {
    const f = controlFixture();runLinuxResourceHelper(f.file)
    expect(JSON.parse(f.files.get(f.resultFile)!)).toMatchObject({ state: 'ready', baseline_id: f.request.slot.baseline_id })
    f.writes.length = 0;expect(() => runLinuxResourceHelper(f.file)).toThrow('Invalid pending control');expect(f.writes).toEqual([])
  })
  it('records unknown if the Core record has already changed from idle', () => {
    const f = controlFixture(), core = JSON.parse(f.files.get(f.coreFile)!);core.phase = 'starting';f.files.set(f.coreFile, JSON.stringify(core))
    expect(() => runLinuxResourceHelper(f.file)).toThrow('Control operation outcome is unknown')
    expect(JSON.parse(f.files.get(f.resultFile)!)).toMatchObject({ state: 'unknown' });expect(f.writes).toEqual([])
  })
})

describe('bounded root resource helper kernel operations', () => {
  it.each(['memory', 'pids', 'base'] as const)('keeps returned pooled cache reclaim strictly at B: %s', mode => {
    const f = fixture(), work = f.request.slot.lease!
    work.commitment_id = 'd0000000-0000-4000-8000-000000000002'
    work.resource_floor = { baseline_id: f.request.slot.baseline_id, lease_id: work.lease_id, identity: f.request.slot.identity,
      limit: { memory_bytes: f.request.slot.parent.memory_bytes, pids: f.request.slot.parent.pids }, memory_current_bytes: 0 }
    f.request.pool_lease = { kind: 'work', lease_id: work.lease_id, baseline_id: f.request.slot.baseline_id,
      pool_id: 'd0000000-0000-4000-8000-000000000003', slot_id: 1, boot_id: f.request.slot.identity.boot_id,
      binding_sha256: 'a'.repeat(64), uid: 62001, gid: 62001, owner: work.owner, domain_id: work.domain_id,
      execution_id: work.execution_id, commitment_id: work.commitment_id }
    f.files.set(f.target + '/memory.max', mode === 'memory' ? '104857600' : '4194304')
    f.files.set(f.target + '/pids.max', mode === 'pids' ? '17' : '1')
    f.parentFacts.MemoryMax = f.files.get(f.target + '/memory.max')!;f.parentFacts.TasksMax = f.files.get(f.target + '/pids.max')!
    f.files.set(f.target + '/memory.current', '32768')
    if (mode === 'base') {
      expect(executeLinuxResourceOperation(f.request, f.current).state).toBe('sealed')
      expect(f.writes.filter(row => row.file.endsWith('/memory.max')).map(row => row.value)).toEqual(['4194304'])
    } else {
      expect(() => executeLinuxResourceOperation(f.request, f.current)).toThrow()
      expect(f.writes).toEqual([]);expect(f.commands.some(call => call.args.includes('SetProperties'))).toBe(false)
    }
  })
  it('can activate a new original lease with dying objects only after object checks before writes',()=>{
    const f=fixture('activate');f.files.set(f.target+'/cgroup.stat','nr_descendants 0\nnr_dying_descendants 5')
    const guard=vi.fn(()=>{}),result=executeLinuxResourceOperation(f.request,f.current,guard)
    expect(result.state).toBe('active');expect(guard).toHaveBeenCalled()
    expect(f.files.get(f.target+'/memory.max')).toBe(String(f.request.slot.parent.memory_bytes+f.request.slot.lease!.resources.memory_bytes))
  })
  it('does not mutate a limit when fresh object capacity is refused',()=>{
    const f=fixture('activate');f.files.set(f.target+'/cgroup.stat','nr_descendants 0\nnr_dying_descendants 5')
    expect(()=>executeLinuxResourceOperation(f.request,f.current,()=>{throw new Error('CAPACITY_WAIT')})).toThrow('CAPACITY_WAIT')
    expect(f.writes).toHaveLength(0);expect(f.commands.some(c=>c.args.includes('SetProperties'))).toBe(false)
  })
  it.each(['activate', 'reclaim'] as const)('keeps %s limits after systemd applies its configuration to a new child', kind => {
    const f = fixture(kind)
    executeLinuxResourceOperation(f.request, f.current)
    f.reapplyManager()
    expect(f.files.get(f.target + '/memory.max')).toBe(kind === 'activate' ? '104857600' : '4194304')
    expect(f.files.get(f.target + '/pids.max')).toBe(kind === 'activate' ? '17' : '1')
    expect(f.parentFacts.Description).toBe('crabot-resource-operation-' + f.request.operation_id)
    const mutations = f.commands.filter(call => call.args.includes('SetProperties'))
    expect(mutations).toHaveLength(1)
    expect(mutations[0].args.slice(-11)).toEqual(['true', '3', 'MemoryMax', 't', f.parentFacts.MemoryMax,
      'TasksMax', 't', f.parentFacts.TasksMax, 'Description', 's', f.parentFacts.Description])
  })

  it.each(['ignore', 'lost'] as const)('does not produce completed evidence when the manager update is %s', failure => {
    const f = fixture();f.setter(failure)
    expect(() => executeLinuxResourceOperation(f.request, f.current)).toThrow()
    expect(f.commands.filter(call => call.args.includes('SetProperties'))).toHaveLength(1)
  })

  it('raises only the original empty slot after checking its own real budget and current lease', () => {
    const f = fixture('activate'), result = executeLinuxResourceOperation(f.request, f.current)
    expect(result).toMatchObject({ state: 'active', resource_floor: null, memory_current_bytes: 32768 })
    expect(f.writes).toEqual([{ file: f.target + '/pids.max', value: '17' }, { file: f.target + '/memory.max', value: '104857600' }])
    expect(f.commands.every(call => ['/usr/bin/systemctl', '/usr/bin/busctl'].includes(call.file))).toBe(true)
    expect(f.commands.every(call => call.options.maxBuffer === 8192 && call.options.env.PATH === '/usr/bin:/bin')).toBe(true)
    expect(f.current.mock.calls.length).toBeGreaterThan(2)
  })

  it('reclaims, shrinks and reads back the original limits before producing complete floor evidence', () => {
    const f = fixture(), result = executeLinuxResourceOperation(f.request, f.current)
    expect(f.writes.map(value => path.basename(value.file))).toEqual(['memory.reclaim', 'pids.max', 'memory.max'])
    expect(result).toMatchObject({ state: 'sealed', resource_floor: { baseline_id: f.request.slot.baseline_id,
      lease_id: f.request.slot.lease!.lease_id, identity: f.request.slot.identity, limit: { memory_bytes: 4194304, pids: 1 }, memory_current_bytes: 32768 } })
  })

  it('keeps the active cap when an external pinned residual exceeds the fixed base', () => {
    const f = fixture();f.pinned()
    expect(executeLinuxResourceOperation(f.request, f.current)).toMatchObject({ state: 'reclaiming', memory_current_bytes: 8388608, resource_floor: null })
    expect(f.writes).toEqual([{ file: f.target + '/memory.reclaim', value: '8388608' }])
    expect(f.files.get(f.target + '/memory.max')).toBe('104857600')
  })

  it('can reclaim retained empty controllers without declaring the slot reusable', () => {
    const f = fixture();f.pinned()
    f.files.set(f.target + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 1')
    expect(executeLinuxResourceOperation(f.request, f.current)).toMatchObject({ state: 'reclaiming', resource_floor: null })
    expect(f.writes.map(value => path.basename(value.file))).toEqual(['memory.reclaim'])
  })

  it('also reclaims a small residual below the fixed base so retired controllers can drain', () => {
    const f = fixture();f.files.set(f.target + '/memory.current', '32768')
    f.files.set(f.target + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 1')
    expect(executeLinuxResourceOperation(f.request, f.current)).toMatchObject({ state: 'sealed' })
    expect(f.writes.map(value => path.basename(value.file))).toEqual(['memory.reclaim', 'pids.max', 'memory.max'])
  })

  it.each(['uid', 'helper-memory', 'helper-cpu', 'helper-type', 'helper-timeout', 'boot', 'inode', 'unit-generation', 'populated', 'descendant', 'dying', 'alias', 'stale-lease'] as const)(
    'rejects unsafe %s before writing any cgroup value', change => {
      const f = fixture(change === 'dying' ? 'activate' : 'reclaim')
      if (change === 'uid') vi.spyOn(process, 'getuid').mockReturnValue(501)
      if (change === 'helper-memory') f.files.set(f.own + '/memory.max', 'max')
      if (change === 'helper-cpu') f.files.set(f.own + '/cpu.max', 'max 100000')
      if (change === 'helper-type') f.helperFacts.Type = 'exec'
      if (change === 'helper-timeout') f.deadline('t 18446744073709551615')
      if (change === 'boot') f.files.set('/proc/sys/kernel/random/boot_id', 'b0000000-0000-4000-8000-000000000002')
      if (change === 'inode') f.changeInode()
      if (change === 'unit-generation') f.parentFacts.InvocationID = 'c'.repeat(32)
      if (change === 'populated') f.files.set(f.target + '/cgroup.events', 'populated 1\nfrozen 0')
      if (change === 'descendant') f.files.set(f.target + '/cgroup.stat', 'nr_descendants 1\nnr_dying_descendants 0')
      if (change === 'dying') f.files.set(f.target + '/cgroup.stat', 'nr_descendants 0\nnr_dying_descendants 1')
      if (change === 'alias') f.alias()
      if (change === 'stale-lease') f.current.mockImplementation(() => { throw new Error('replacement lease') })
      expect(() => executeLinuxResourceOperation(f.request, f.current)).toThrow()
      expect(f.writes).toEqual([])
    })

  it('refuses to shrink memory if usage increases after the PIDs write', () => {
    const f = fixture();f.files.set(f.target + '/memory.current', '32768')
    f.beforeWrite(file => { if (file.endsWith('/pids.max')) f.files.set(f.target + '/memory.current', '8388608') })
    expect(() => executeLinuxResourceOperation(f.request, f.current)).toThrow()
    expect(f.writes).toEqual([{ file: f.target + '/memory.reclaim', value: '32768' }, { file: f.target + '/pids.max', value: '1' }])
    expect(f.files.get(f.target + '/memory.max')).toBe('104857600')
  })

  it('does not treat unrelated reclaim I/O failures as a successful or pending release', () => {
    const f = fixture();f.failReclaim()
    expect(() => executeLinuxResourceOperation(f.request, f.current)).toThrow()
    expect(f.writes).toHaveLength(1)
  })

  it('does not hide a current-lease verification error as partial kernel reclamation', () => {
    const f = fixture();let calls = 0
    f.current.mockImplementation(() => { if (++calls === 3) throw Object.assign(new Error('lease observation unavailable'), { code: 'EAGAIN' }) })
    expect(() => executeLinuxResourceOperation(f.request, f.current)).toThrow()
    expect(f.writes).toEqual([])
  })
})

describe('fixed private resource helper transport', () => {
  it('writes a bounded sealed result for only the current persisted request and lease', () => {
    const f = fixture();runLinuxResourceHelper(f.file)
    expect(JSON.parse(f.files.get(f.resultFile)!)).toMatchObject({ operation_id: f.request.operation_id,
      lease_id: f.request.slot.lease!.lease_id, state: 'sealed', helper_invocation_id: 'b'.repeat(32) })
    expect(Buffer.byteLength(f.files.get(f.resultFile)!)).toBeLessThan(8192)
  })

  it('does not replay a completed helper request', () => {
    const f = fixture();runLinuxResourceHelper(f.file);f.writes.length = 0
    expect(() => runLinuxResourceHelper(f.file)).toThrow('Invalid pending')
    expect(f.writes).toEqual([])
  })

  it('records unknown without touching limits when the persisted lease was replaced', () => {
    const f = fixture(), slot = structuredClone(f.request.slot);slot.lease!.lease_id = 'c0000000-0000-4000-8000-000000000002'
    f.files.set('/state/resource-slots.json', JSON.stringify({ version: 1, slots: [slot] }))
    expect(() => runLinuxResourceHelper(f.file)).toThrow('outcome is unknown')
    expect(f.writes).toEqual([])
    expect(JSON.parse(f.files.get(f.resultFile)!)).toMatchObject({ state: 'unknown', resource_floor: null })
  })

  it('does not overwrite a replacement operation result with a late unknown result', () => {
    const f = fixture(), replacement = { ...JSON.parse(f.files.get(f.resultFile)!), operation_id: 'e0000000-0000-4000-8000-000000000002' }
    f.parentFacts.InvocationID = 'changed'
    // Replacing during the root observation failure exercises the journal hash guard.
    const original = vi.mocked(execFileSync).getMockImplementation()!
    vi.mocked(execFileSync).mockImplementation(((...args: Parameters<typeof execFileSync>) => {
      if (args[0] === '/usr/bin/systemctl' && (args[1] as string[]).includes(f.request.slot.parent.parent)) f.files.set(f.resultFile, JSON.stringify(replacement))
      return (original as any)(...args)
    }) as typeof execFileSync)
    expect(() => runLinuxResourceHelper(f.file)).toThrow()
    expect(JSON.parse(f.files.get(f.resultFile)!)).toEqual(replacement)
    expect(f.writes).toEqual([])
  })
})
