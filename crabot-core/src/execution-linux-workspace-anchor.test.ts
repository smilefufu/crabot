import fs from 'node:fs'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { systemReadOnlyWorkspaceBind } from './execution-linux-workspace-bind.js'
import { observeLinuxExecutionTaskWorkspaceForCleanup, observeLinuxExecutionWorkspaceAnchorMount, observeLinuxExecutionWorkspaceAnchor, prepareLinuxExecutionWorkspaceAnchor,
  verifyLinuxExecutionWorkspaceSource } from './execution-linux-workspace-anchor.js'

vi.mock('node:child_process', () => ({ spawn: vi.fn() }))
vi.mock('./execution-linux-workspace-bind.js', async original => ({
  ...await original<typeof import('./execution-linux-workspace-bind.js')>(),
  systemWorkspacePython: () => '/sealed/python3.12',
}))
const children: Array<EventEmitter> = [], operations: Promise<void>[] = []
afterEach(async () => {
  for (const child of children.splice(0)) child.emit('exit', 1, null)
  await Promise.allSettled(operations.splice(0));vi.useRealTimers();vi.restoreAllMocks()
})
const binding = { source: '/home/one/data/mcp-workspace', target: '/run/crabot/workspace/one', uid: 62001, gid: 62001 }

function kernelFixture(sourceMode = 0o40700, options = 'rw,nodev,nosuid') {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.spyOn(process, 'getuid').mockReturnValue(0);vi.spyOn(process, 'geteuid').mockReturnValue(0)
  let mounted = false, next = 10
  const fds = new Map<number, { source: boolean; offset: number; mountinfo: boolean }>()
  const stats = (source: boolean, big: boolean) => {
    const number = (v: number) => big ? BigInt(v) : v
    return { uid: number(source ? 62001 : 0), gid: number(source ? 62001 : 0), mode: number(source ? sourceMode : 0o40755),
      dev: number(1), ino: number(source ? 111 : 222), isDirectory: () => true, isSymbolicLink: () => false }
  }
  vi.spyOn(fs, 'openSync').mockImplementation(file => {
    const fd = next++;fds.set(fd, { source: String(file).endsWith('/mcp-workspace'), offset: 0, mountinfo: String(file) === '/proc/self/mountinfo' });return fd
  })
  vi.spyOn(fs, 'closeSync').mockImplementation(fd => { fds.delete(fd) })
  vi.spyOn(fs, 'fstatSync').mockImplementation(((fd: number) => stats(fds.get(fd)!.source, true)) as any)
  vi.spyOn(fs, 'lstatSync').mockImplementation(((file: string, options?: { bigint?: boolean }) => {
    const target = file === binding.target, value = stats(target && mounted, options?.bigint ?? false)
    if (target && !mounted) value.mode = options?.bigint ? 0o40700n : 0o40700
    return value
  }) as any)
  vi.spyOn(fs, 'readdirSync').mockReturnValue([] as any)
  vi.spyOn(fs, 'readSync').mockImplementation(((fd: number, buffer: Buffer, offset: number, length: number) => {
    const state = fds.get(fd)!, bytes = Buffer.from(mounted ? '111 222 0:1 / ' + binding.target + ' ' + options + ' - ext4 /dev/vda rw\n' : '')
    const count = Math.min(length, bytes.length - state.offset)
    bytes.copy(buffer, offset, state.offset, state.offset + count);state.offset += count;return count
  }) as any)
  vi.mocked(spawn).mockImplementation((() => {
    const child = Object.assign(new EventEmitter(), { pid: 321, stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn(() => false) })
    children.push(child);return child
  }) as any)
  const prepare = (mode: 'system' | 'user' = 'user') => {
    const p = prepareLinuxExecutionWorkspaceAnchor(binding, () => {}, mode)
    void p.catch(() => {});operations.push(p);return p
  }
  return { prepare, mounted: () => { mounted = true }, fds }
}

it('system publishes a single restricted bind from pinned source and target, never a second remount', async () => {
  const f = kernelFixture(), original = f.prepare('system')
  const [file, args, options] = vi.mocked(spawn).mock.calls[0] as any[]
  expect(file).toMatch(/\/python3\.12$/)
  expect(args.slice(0, 2)).toEqual(['-ISB', '-c'])
  expect(args).toHaveLength(3)
  expect(args[2]).not.toContain(binding.source)
  expect(args[2]).not.toContain(binding.target)
  const [source, target] = options.stdio.slice(3)
  expect(f.fds.get(source)?.source).toBe(true)
  expect(f.fds.get(target)?.source).toBe(false)
  expect(observeLinuxExecutionWorkspaceAnchor(binding, () => {})).toBe(false)
  f.mounted();children[0].emit('exit', 0, null)
  await original
  expect(f.fds.size).toBe(0)
  expect(spawn).toHaveBeenCalledOnce()
  expect(observeLinuxExecutionWorkspaceAnchor(binding, () => {})).toBe(true)
})

it.each(['rw,nodev', 'rw,nosuid', 'ro,nodev,nosuid'])('system distrusts successful helper exit with mount options %s', async options => {
  const f = kernelFixture(0o40700, options), original = f.prepare('system')
  f.mounted();children[0].emit('exit', 0, null)
  await expect(original).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  expect(f.fds.size).toBe(0)
  expect(observeLinuxExecutionWorkspaceAnchor(binding, () => {})).toBe(false)
  expect(spawn).toHaveBeenCalledOnce()
})

it.each(['ro,nodev,nosuid', 'rw,nodev,nosuid', 'ro,rw,nodev,nosuid', 'ro,nosuid'])(
  'publishes a single read-only task bind and verifies the requested options %s', async options => {
    const f = kernelFixture(0o40700, options), task = { ...binding, readOnly: true }
    const operation = prepareLinuxExecutionWorkspaceAnchor(task, () => {}, 'system')
    f.mounted()
    children[0].emit('exit', 0, null)
    const ok = options === 'ro,nodev,nosuid'
    if (ok) await expect(operation).resolves.toBeUndefined()
    else await expect(operation).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
    expect(observeLinuxExecutionWorkspaceAnchor(task, () => {})).toBe(ok)
    expect(spawn).toHaveBeenCalledOnce()
    expect(vi.mocked(spawn).mock.calls[0][1]).toEqual(['-ISB', '-c', systemReadOnlyWorkspaceBind])
    expect(f.fds.size).toBe(0)
  })

it('system never falls back to a host bind if the restricted helper fails', async () => {
  const f = kernelFixture(), original = f.prepare('system')
  children[0].emit('exit', 1, null)
  await expect(original).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  expect(f.fds.size).toBe(0)
  expect(spawn).toHaveBeenCalledOnce()
})

it('system retains the unsettled operation on timeout, with no fallback or replay', async () => {
  vi.useFakeTimers()
  const f = kernelFixture(), original = f.prepare('system')
  const rejected = expect(original).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  await vi.advanceTimersByTimeAsync(5000);await rejected
  expect(f.fds.size).toBe(0)
  await expect(f.prepare('system')).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  f.mounted()
  expect(observeLinuxExecutionWorkspaceAnchor(binding, () => {})).toBe(false)
  children[0].emit('exit', 0, null)
  expect(observeLinuxExecutionWorkspaceAnchor(binding, () => {})).toBe(true)
  expect(spawn).toHaveBeenCalledOnce()
})

it.each([0o40500, 0o42700, 0o40710, 0o40777])('rejects non-private or unusable worker runtime permissions %s', mode => {
  kernelFixture(mode)
  expect(() => verifyLinuxExecutionWorkspaceSource({ ...binding, requirePrivateMode: true }, () => {})).toThrow('NOT_READY')
  expect(spawn).not.toHaveBeenCalled()
})

it.each(['platform', 'uid', 'gid', 'relative', 'traversal', 'same'] as const)('rejects invalid %s before opening a directory or invoking mount', async change => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(change === 'platform' ? 'darwin' : 'linux')
  vi.spyOn(process, 'getuid').mockReturnValue(0);vi.spyOn(process, 'geteuid').mockReturnValue(0)
  const value = { ...binding }
  if (change === 'uid') value.uid = 0
  if (change === 'gid') value.gid = -1
  if (change === 'relative') value.source = 'relative'
  if (change === 'traversal') value.source = '/home/one/../other'
  if (change === 'same') value.target = value.source
  const open = vi.spyOn(fs, 'openSync')
  expect(() => observeLinuxExecutionWorkspaceAnchor(value, () => {})).toThrow('NOT_READY')
  await expect(prepareLinuxExecutionWorkspaceAnchor(value, () => {}, 'system')).rejects.toHaveProperty('code', 'NOT_READY')
  expect(open).not.toHaveBeenCalled();expect(spawn).not.toHaveBeenCalled()
})

it('preserves the original Root ownership rejection before touching any path', async () => {
  vi.spyOn(process, 'platform', 'get').mockReturnValue('linux')
  vi.spyOn(process, 'getuid').mockReturnValue(0);vi.spyOn(process, 'geteuid').mockReturnValue(0)
  const original = new Error('original owner lost'), current = () => { throw original }, open = vi.spyOn(fs, 'openSync')
  expect(() => observeLinuxExecutionWorkspaceAnchor(binding, current)).toThrow(original)
  await expect(prepareLinuxExecutionWorkspaceAnchor(binding, current, 'system')).rejects.toBe(original)
  expect(open).not.toHaveBeenCalled();expect(spawn).not.toHaveBeenCalled()
})

it('keeps a timed-out mount producer unknown until actual exit, without replaying bind or remount', async () => {
  vi.useFakeTimers();const f = kernelFixture(), original = f.prepare()
  const rejected = expect(original).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  f.mounted();await vi.advanceTimersByTimeAsync(5000);await rejected
  expect(observeLinuxExecutionWorkspaceAnchor(binding, () => {})).toBe(false)
  await expect(f.prepare()).rejects.toHaveProperty('code', 'OUTCOME_UNKNOWN')
  expect(spawn).toHaveBeenCalledOnce()
  children[0].emit('exit', 0, null)
  expect(observeLinuxExecutionWorkspaceAnchor(binding, () => {})).toBe(true)
  expect(spawn).toHaveBeenCalledOnce()
})

it('passes only pinned source fd 3 to internal mount and publishes after both original commands exit', async () => {
  const f = kernelFixture(), original = f.prepare()
  expect(observeLinuxExecutionWorkspaceAnchor(binding, () => {})).toBe(false)
  f.mounted();children[0].emit('exit', 0, null)
  for (let n = 0; n < 5; n++) await Promise.resolve()
  expect(spawn).toHaveBeenCalledTimes(2)
  for (const call of vi.mocked(spawn).mock.calls) expect(call[1]).toEqual(expect.arrayContaining(['--internal-only', '--no-mtab', '--no-canonicalize']))
  const first = vi.mocked(spawn).mock.calls[0] as any[]
  expect(first[1]).toContain('/proc/self/fd/3');expect(first[1]).not.toContain(binding.source)
  expect(first[2].stdio[3]).toBeTypeOf('number')
  expect(observeLinuxExecutionWorkspaceAnchor(binding, () => {})).toBe(false)
  children[1].emit('exit', 0, null);await original
  expect(observeLinuxExecutionWorkspaceAnchor(binding, () => {})).toBe(true)
})

it('rejects a replaced task directory before making a mount and closes all lookup descriptors', () => {
  kernelFixture()
  expect(() => verifyLinuxExecutionWorkspaceSource({ ...binding, identity: { device: '1', inode: '111' } }, () => {})).not.toThrow()
  const close = vi.mocked(fs.closeSync)
  close.mockClear()
  expect(() => verifyLinuxExecutionWorkspaceSource({ ...binding, identity: { device: '1', inode: '112' } }, () => {})).toThrow('NOT_READY')
  expect(close).toHaveBeenCalledTimes(binding.source.split('/').length)
  expect(spawn).not.toHaveBeenCalled()
})

it('clears only the sealed task mount when its original source can no longer be opened', () => {
  const f = kernelFixture()
  const original = { device: '1', inode: '111' }
  expect(observeLinuxExecutionTaskWorkspaceForCleanup(binding.target, original)).toBe(false)
  f.mounted()
  vi.mocked(fs.openSync).mockImplementationOnce(() => { throw new Error('source gone') })
  expect(() => observeLinuxExecutionWorkspaceAnchor({ ...binding, identity: original }, () => {})).toThrow('source gone')
  expect(observeLinuxExecutionTaskWorkspaceForCleanup(binding.target, original)).toBe(true)
  expect(() => observeLinuxExecutionTaskWorkspaceForCleanup(binding.target, { device: '1', inode: '222' })).toThrow('NOT_READY')
})

it('neutral mount observation keeps sealed-anchor rules while task cleanup retains its original wrapper',()=>{
  const f=kernelFixture(),identity={device:'1',inode:'111'}
  expect(observeLinuxExecutionWorkspaceAnchorMount(binding.target,identity)).toBe(false)
  f.mounted();expect(observeLinuxExecutionWorkspaceAnchorMount(binding.target,identity)).toBe(true)
  expect(observeLinuxExecutionTaskWorkspaceForCleanup(binding.target,identity)).toBe(true)
  expect(()=>observeLinuxExecutionWorkspaceAnchorMount(binding.target,{device:'1',inode:'222'})).toThrow('NOT_READY')
})
