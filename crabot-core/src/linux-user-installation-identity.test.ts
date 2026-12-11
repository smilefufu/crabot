import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { afterEach, expect, it, vi } from 'vitest'
import { readLinuxUserInstallationIdentity } from './linux-user-installation-identity.js'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

function fixture() {
  vi.stubGlobal('process', { ...process, platform: 'linux', getuid: () => 0, geteuid: () => 0 })
  let bytes = Buffer.from('a'.repeat(32) + '\n'), chunk = 65
  const original = { isFile: () => true, uid: 0n, mode: 0o444n, nlink: 1n, dev: 1n, ino: 2n, size: 33n, mtimeNs: 1n, ctimeNs: 1n }
  const realpath = vi.spyOn(fs, 'realpathSync').mockImplementation(file => String(file))
  const parent = { isDirectory: () => true, uid: 0, mode: 0o755 }
  const program = { isFile: () => true, uid: 0, mode: 0o755 }
  vi.spyOn(fs, 'lstatSync').mockImplementation(file => (String(file) === '/usr/bin/getent' ? program : parent) as never)
  const open = vi.spyOn(fs, 'openSync').mockReturnValue(1234)
  const stat = vi.spyOn(fs, 'fstatSync').mockImplementation(() => ({ ...original }) as never)
  const read = vi.spyOn(fs, 'readSync').mockImplementation((fd: any, buffer: any, offset: any, length: any, position: any) => {
    expect(fd).toBe(1234)
    return bytes.copy(buffer, offset, position, Math.min(bytes.length, position + length, position + chunk))
  })
  const close = vi.spyOn(fs, 'closeSync').mockImplementation(() => {})
  vi.mocked(execFileSync).mockReturnValue('person:x:1000:1000:Private GECOS:/home/person:/bin/bash\n')
  return { original, parent, program, realpath, open, stat, read, close,
    payload(value: Buffer | string) { bytes = Buffer.from(value); original.size = BigInt(bytes.length) },
    partial(count: number) { chunk = count }, run: () => readLinuxUserInstallationIdentity(1000) }
}

it('reads the actual fixed machine and numeric OS account without returning password or GECOS fields', () => {
  const f = fixture(), result = f.run()
  expect(result).toEqual({ machine_id: 'a'.repeat(32), account: { uid: 1000, gid: 1000, user: 'person', home: '/home/person' } })
  expect(execFileSync).toHaveBeenCalledWith('/usr/bin/getent', ['passwd', '1000'], {
    env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C.UTF-8' }, cwd: '/', encoding: 'utf8', timeout: 5000, maxBuffer: 16384, killSignal: 'SIGKILL',
  })
  expect(f.open).toHaveBeenCalledWith('/etc/machine-id', fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  expect(JSON.stringify(result)).not.toMatch(/Private GECOS|\/bin\/bash/)
  expect(f.close).toHaveBeenCalledWith(1234)
})

it('accepts a bounded partial read and a canonical ID without a newline', () => {
  const f = fixture(); f.payload('b'.repeat(32)); f.partial(7)
  expect(f.run().machine_id).toBe('b'.repeat(32)); expect(f.read.mock.calls.length).toBeGreaterThan(1)
  expect(f.close).toHaveBeenCalledTimes(1)
})

it.each(['darwin', 'uid', 'euid'])('refuses an untrusted %s caller before source access', kind => {
  const f = fixture()
  vi.stubGlobal('process', { ...process, platform: kind === 'darwin' ? 'darwin' : 'linux',
    getuid: () => kind === 'uid' ? 1000 : 0, geteuid: () => kind === 'euid' ? 1000 : 0 })
  expect(() => f.run()).toThrow(); expect(execFileSync).not.toHaveBeenCalled(); expect(f.open).not.toHaveBeenCalled()
})

it.each([0, -1, 1.5, 0xffffffff, '1000'])('rejects an invalid UID %s before executing a lookup', uid => {
  const f = fixture()
  expect(() => readLinuxUserInstallationIdentity(uid as never)).toThrow()
  expect(execFileSync).not.toHaveBeenCalled(); expect(f.open).not.toHaveBeenCalled()
})

it.each([
  '', 'person:x:1001:1000::/home/person:/bin/bash\n', 'person:x:1000:01::/home/person:/bin/bash\n',
  'person:x:1000:4294967295::/home/person:/bin/bash\n', 'person:x:1000:1000::/:/bin/bash\n',
  'person:x:1000:1000::/home/person/../other:/bin/bash\n', 'person:x:1000:1000::/home/person:/bin/bash\n\n',
  'person:x:1000:1000::/home/person:/bin/bash\nother:x:1000:1000::/home/other:/bin/bash\n',
])('rejects an inexact or malformed fixed account lookup: %j', output => {
  const f = fixture(); vi.mocked(execFileSync).mockReturnValueOnce(output)
  expect(() => f.run()).toThrow(); expect(f.open).not.toHaveBeenCalled()
})

it('does not expose the original lookup failure or accept environment-selected source files', () => {
  const f = fixture()
  vi.mocked(execFileSync).mockImplementationOnce(() => { throw new Error('private-fixture-error-body') })
  let error: Error | undefined
  try { f.run() } catch (value) { error = value as Error }
  expect(error?.message).not.toContain('private-fixture-error-body')
  expect(error).toMatchObject({ code: 'NOT_READY' }); expect(f.open).not.toHaveBeenCalled()
})

it.each(['A'.repeat(32), 'a'.repeat(31), 'a'.repeat(32) + '\n\n', ' ' + 'a'.repeat(32), 'a'.repeat(32) + ' ', 'a'.repeat(65)])('rejects noncanonical machine bytes: %j', bytes => {
  const f = fixture(); f.payload(bytes)
  expect(() => f.run()).toThrow(); expect(f.close).toHaveBeenCalledTimes(1)
})

it.each(['owner', 'mode', 'links', 'type', 'inode-change', 'size-change'])('rejects invalid original machine file %s and closes its descriptor', kind => {
  const f = fixture()
  if (kind === 'owner') f.original.uid = 1000n
  if (kind === 'mode') f.original.mode = 0o666n
  if (kind === 'links') f.original.nlink = 2n
  if (kind === 'type') f.original.isFile = () => false
  if (kind === 'inode-change' || kind === 'size-change') {
    f.stat.mockReturnValueOnce({ ...f.original } as never).mockReturnValueOnce({ ...f.original,
      ...(kind === 'inode-change' ? { ino: 3n } : { size: 32n }) } as never)
  }
  expect(() => f.run()).toThrow(); expect(f.close).toHaveBeenCalledTimes(1)
})

it('rejects an incomplete read even if its prefix is a valid ID', () => {
  const f = fixture(); f.read.mockImplementationOnce((fd: any, buffer: any) => {
    expect(fd).toBe(1234); Buffer.from('a'.repeat(32)).copy(buffer); return 32
  }).mockReturnValueOnce(0)
  expect(() => f.run()).toThrow(); expect(f.close).toHaveBeenCalledTimes(1)
})

it.each(['alias', 'owner', 'writable'])('refuses an unprotected %s source path before opening it', kind => {
  const f = fixture()
  if (kind === 'alias') f.realpath.mockReturnValue('/another-machine-id')
  if (kind === 'owner') f.parent.uid = 1000
  if (kind === 'writable') f.parent.mode = 0o777
  expect(() => f.run()).toThrow(); expect(f.open).not.toHaveBeenCalled()
})

it.each(['owner', 'writable', 'nonexecutable', 'type'])('refuses an unprotected %s OS lookup program before execution', kind => {
  const f = fixture()
  if (kind === 'owner') f.program.uid = 1000
  if (kind === 'writable') f.program.mode = 0o777
  if (kind === 'nonexecutable') f.program.mode = 0o644
  if (kind === 'type') f.program.isFile = () => false
  expect(() => f.run()).toThrow(); expect(execFileSync).not.toHaveBeenCalled(); expect(f.open).not.toHaveBeenCalled()
})
