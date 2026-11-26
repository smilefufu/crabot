import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinuxExecutionManagedCoreAuthority } from './execution-managed-core-authority.js'
import type { LinuxExecutionManagedCoreBirth } from './execution-managed-core-types.js'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))
afterEach(() => { vi.restoreAllMocks() })

function fixture() {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');vi.spyOn(process, 'getuid').mockReturnValue(0)
  const node = '/opt/crabot/node', controllerEntry = '/opt/crabot/start.mjs', coreEntry = '/opt/crabot/main.js'
  const controller = { pid: 123, parent: 1, owner: '62001', started: 'controller-start', executable: node }
  const peer = { pid: 124, parent: 123, owner: '62001', started: 'core-start', executable: node }
  const birth: LinuxExecutionManagedCoreBirth = { instance_id: 'a'.repeat(64), uid: 62001,
    startup_id: 'a0000000-0000-4000-8000-000000000001', unit: 'crabot-u62001.service',
    cgroup_path: '/crabot.slice/crabot-u62001.service',
    identity: { boot_id: 'b0000000-0000-4000-8000-000000000001', cgroup_inode: '101', invocation_id: 'b'.repeat(32) },
    limits: { memory_bytes: 536870912, pids: 128, nano_cpus: 500000000 }, controller }
  const directory = '/sys/fs/cgroup' + birth.cgroup_path
  const files = new Map([
    ['/proc/sys/kernel/random/boot_id', birth.identity.boot_id], ['/proc/123/cgroup', '0::' + birth.cgroup_path], ['/proc/124/cgroup', '0::' + birth.cgroup_path],
    [directory + '/memory.max', '536870912'], [directory + '/memory.swap.max', '0'], [directory + '/pids.max', '128'], [directory + '/cpu.max', '50000 100000'],
  ])
  const facts = { Id: birth.unit, LoadState: 'loaded', Transient: 'yes', FragmentPath: '/run/systemd/transient/' + birth.unit,
    ControlGroup: birth.cgroup_path, InvocationID: birth.identity.invocation_id, MainPID: '123', Job: '',
    Description: 'crabot-managed-core-' + birth.startup_id, MemoryMax: '536870912', TasksMax: '128' }
  const native = { inspectProcess: vi.fn((pid: number) => pid === 123 ? { ...controller } : { ...peer }),
    inspectProcessArguments: vi.fn((pid: number) => [node, pid === 123 ? controllerEntry : coreEntry]) }
  let inode = 101n, owner = 0, mode = 0o40755, fileOwner = 0, nextFd = 10
  const descriptors = new Map<number, { bytes: Buffer; offset: number }>()
  vi.spyOn(fs, 'openSync').mockImplementation(value => {
    const file = String(value)
    if (!files.has(file)) throw new Error('missing native fact')
    const fd = nextFd++;descriptors.set(fd, { bytes: Buffer.from(files.get(file)!), offset: 0 });return fd
  })
  vi.spyOn(fs, 'fstatSync').mockImplementation(() => ({ uid: fileOwner, mode: 0o100644, isFile: () => true }) as fs.Stats)
  vi.spyOn(fs, 'readSync').mockImplementation(((fd: number, bytes: Buffer, offset: number, length: number) => {
    const value = descriptors.get(fd)!, count = Math.min(length, value.bytes.length - value.offset)
    value.bytes.copy(bytes, offset, value.offset, value.offset + count);value.offset += count;return count
  }) as typeof fs.readSync)
  vi.spyOn(fs, 'closeSync').mockImplementation(fd => { descriptors.delete(fd) })
  vi.spyOn(fs, 'realpathSync').mockImplementation(value => String(value))
  vi.spyOn(fs, 'lstatSync').mockImplementation(value => String(value).endsWith('/cgroup.procs') || String(value).endsWith('/cgroup.threads') || String(value).endsWith('/cgroup.subtree_control')
    ? ({ isFile: () => true, uid: fileOwner, mode: 0o100644 }) as fs.Stats : ({ isDirectory: () => true, uid: owner, mode }) as fs.Stats)
  vi.spyOn(fs, 'statSync').mockImplementation(() => ({ ino: inode }) as unknown as fs.Stats)
  vi.mocked(execFileSync).mockImplementation(() => Object.entries(facts).map(([key, value]) => key + '=' + value).join('\n'))
  const lookup = vi.fn(() => birth)
  const authority = new LinuxExecutionManagedCoreAuthority(native, lookup, node, controllerEntry, coreEntry)
  return { authority, birth, peer, native, files, facts, descriptors, directory, lookup,
    setInode: (value: bigint) => { inode = value }, delegate: () => { owner = 62001 }, writable: () => { mode = 0o40775 }, delegateFiles: () => { fileOwner = 62001 } }
}

describe.skipIf(process.platform === 'win32')('root managed Core native birth readback', () => {
  it('proves the original controller independently without authorizing it as a business Core', () => {
    const f = fixture(), controller = f.birth.controller
    expect(f.authority.verifyController(controller, f.birth.instance_id)).toBe(true)
    expect(f.authority.verify(controller, f.birth.instance_id)).toBe(false)
    expect(f.authority.verifyController(f.peer, f.birth.instance_id)).toBe(false)
    f.native.inspectProcess.mockImplementation(pid => pid === controller.pid ? { ...controller, started: 'replacement' } : f.peer)
    expect(f.authority.verifyController(controller, f.birth.instance_id)).toBe(false)
  })
  it('accepts only the original direct Core child and bounded kernel/manager facts', () => {
    const f = fixture()
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(true)
    expect(vi.mocked(execFileSync).mock.calls[0][0]).toBe('/usr/bin/systemctl')
    expect(vi.mocked(execFileSync).mock.calls[0][2]).toMatchObject({ cwd: '/', timeout: 5000, maxBuffer: 8192 })
    expect(f.descriptors.size).toBe(0)
  })
  it('reuses only the original manager receipt while rechecking live kernel limits', () => {
    const f = fixture()
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(true)
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(true)
    expect(execFileSync).toHaveBeenCalledTimes(1)
    f.files.set(f.directory + '/memory.max', '117440512')
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(false)
    expect(execFileSync).toHaveBeenCalledTimes(1)
    expect(f.descriptors.size).toBe(0)
  })
  it('does not reuse a receipt after trusted birth fields change or the startup owner revokes them', () => {
    const f = fixture()
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(true)
    f.birth.startup_id = 'c0000000-0000-4000-8000-000000000001'
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(false)
    expect(execFileSync).toHaveBeenCalledTimes(2)
    f.lookup.mockReturnValue(undefined as never)
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(false)
  })
  it.each(['missing', 'instance', 'uid', 'startup', 'unit', 'path', 'boot', 'inode', 'delegated', 'writable', 'parent', 'controller', 'argv', 'membership'])(
    'rejects an absent or changed trusted birth/native fact: %s', change => {
      const f = fixture()
      if (change === 'missing') f.lookup.mockReturnValue(undefined as never)
      if (change === 'instance') f.birth.instance_id = 'b'.repeat(64)
      if (change === 'uid') f.birth.uid = 62002
      if (change === 'startup') f.birth.startup_id = 'invalid'
      if (change === 'unit') f.birth.unit = '--runtime.service'
      if (change === 'path') f.birth.cgroup_path = path.dirname(f.birth.cgroup_path)
      if (change === 'boot') f.files.set('/proc/sys/kernel/random/boot_id', 'c0000000-0000-4000-8000-000000000001')
      if (change === 'inode') f.setInode(102n)
      if (change === 'delegated') f.delegate()
      if (change === 'writable') f.writable()
      if (change === 'parent') f.peer.parent = 999
      if (change === 'controller') f.native.inspectProcess.mockImplementation(pid => pid === 123 ? { ...f.birth.controller, started: 'replacement' } : { ...f.peer })
      if (change === 'argv') f.native.inspectProcessArguments.mockReturnValue(['/opt/crabot/node', '--require', '/tmp/preload'])
      if (change === 'membership') f.files.set('/proc/124/cgroup', '0::/other.slice')
      expect(f.authority.verify(f.peer, 'a'.repeat(64))).toBe(false)
      expect(f.descriptors.size).toBe(0)
    })
  it('rejects writable controller files even when the cgroup directories are root-owned', () => {
    const f = fixture();f.delegateFiles()
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(false)
  })
  it.each(['MainPID', 'InvocationID', 'Job', 'ControlGroup', 'FragmentPath', 'Transient', 'Description', 'MemoryMax', 'TasksMax'])(
    'rejects manager state inconsistent with the original birth: %s', field => {
      const f = fixture();f.facts[field as keyof typeof f.facts] = 'changed'
      expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(false)
    })
  it.each(['memory.max', 'memory.swap.max', 'pids.max', 'cpu.max'])('requires actual kernel limits: %s', name => {
    const f = fixture();f.files.set(f.directory + '/' + name, 'max')
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(false)
  })
  it('rechecks the kernel group generation after the manager observation', () => {
    const f = fixture(), original = vi.mocked(execFileSync).getMockImplementation()!
    vi.mocked(execFileSync).mockImplementation((...args: Parameters<typeof execFileSync>) => { f.setInode(102n);return original(...args) })
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(false)
  })
  it('rechecks Core membership after the manager observation', () => {
    const f = fixture(), original = vi.mocked(execFileSync).getMockImplementation()!
    vi.mocked(execFileSync).mockImplementation((...args: Parameters<typeof execFileSync>) => { f.files.set('/proc/124/cgroup', '0::/other.slice');return original(...args) })
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(false)
  })
  it('refuses missing/oversized readbacks and does not leak native exceptions', () => {
    const f = fixture();f.files.set('/proc/124/cgroup', 'x'.repeat(1025))
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(false)
    expect(f.descriptors.size).toBe(0)
    f.native.inspectProcess.mockImplementation(() => { throw new Error('private native body') })
    expect(f.authority.verify(f.peer, f.birth.instance_id)).toBe(false)
  })
})
