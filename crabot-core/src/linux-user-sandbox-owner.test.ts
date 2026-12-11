import fs from 'node:fs'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

let module: typeof import('./linux-user-sandbox-owner.js')
beforeEach(async () => { vi.resetModules(); module = await import('./linux-user-sandbox-owner.js') })
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals() })

function fixture() {
  vi.stubGlobal('process', { ...process, platform: 'linux', getuid: () => 0, geteuid: () => 0 })
  const root = '/var/lib/crabot-user-sandbox', directory = root + '/1000', file = directory + '/owner.lock'
  const identity = { pid: process.pid, parent: 1, owner: '0', started: 'original-root-birth', executable: '/opt/crabot/node' }
  const handle = {}, stats = new Map<string, any>()
  for (const [n, p] of ['/', '/var', '/var/lib', root, directory, root + '/1001'].entries()) {
    stats.set(p, { uid: 0n, mode: p === directory || p.endsWith('/1001') ? 0o700n : 0o755n,
      dev: 1n, ino: BigInt(n + 1), isDirectory: () => true })
  }
  const lock = () => ({ uid: 0n, mode: 0o600n, dev: 1n, ino: 99n, nlink: 1n, size: 16n, isFile: () => true })
  stats.set(file, lock()); stats.set(root + '/1001/owner.lock', { ...lock(), ino: 100n })
  const realpath = vi.spyOn(fs, 'realpathSync').mockImplementation(p => String(p))
  vi.spyOn(fs, 'lstatSync').mockImplementation((p: any) => {
    const s = stats.get(String(p))
    if (!s) throw Object.assign(new Error('fixture path absent'), { code: 'ENOENT' })
    return s
  })
  const native = { inspectProcess: vi.fn(() => ({ ...identity })), tryFileLock: vi.fn(() => handle), releaseFileLock: vi.fn() }
  return { root, directory, file, identity, handle, stats, realpath, native,
    acquire: (uid = 1000) => module.acquireLinuxUserSandboxOwner(uid, native) }
}

it('holds the native lease in a private personal directory without requiring public traversal', () => {
  const f = fixture(), owner = f.acquire()
  expect(owner.directory).toBe(f.directory); expect(owner.identity).toEqual(f.identity)
  expect(f.native.tryFileLock).toHaveBeenCalledWith(f.file, JSON.stringify({ pid: process.pid }))
  expect(() => owner.assertOwner()).not.toThrow()
  expect(() => f.acquire()).toThrow(); expect(f.native.tryFileLock).toHaveBeenCalledTimes(1)
  owner.release(); expect(f.native.releaseFileLock).toHaveBeenCalledWith(f.handle)
  expect(() => owner.assertOwner()).toThrow(); expect(() => owner.release()).toThrow()
  const replacement = f.acquire()
  expect(() => replacement.assertOwner()).not.toThrow(); expect(() => owner.assertOwner()).toThrow()
  replacement.release()
})

it.each(['darwin', 'win32', 'uid', 'euid'])('requires actual Linux Root before native IO: %s', field => {
  const f = fixture()
  vi.stubGlobal('process', { ...process, platform: field === 'darwin' || field === 'win32' ? field : 'linux',
    getuid: () => field === 'uid' ? 1000 : 0, geteuid: () => field === 'euid' ? 1000 : 0 })
  expect(() => f.acquire()).toThrow(); expect(f.native.tryFileLock).not.toHaveBeenCalled()
})

it.each([0, -1, 1.5, 0xffffffff, '1000'])('does not derive a path from an invalid owner UID: %s', value => {
  const f = fixture()
  expect(() => f.acquire(value as never)).toThrow(); expect(f.native.tryFileLock).not.toHaveBeenCalled()
})

it.each(['leaf-mode', 'ancestor-mode', 'ancestor-owner', 'symlink'])('refuses an unprotected %s directory without changing it', kind => {
  const f = fixture()
  if (kind === 'leaf-mode') f.stats.get(f.directory).mode = 0o755n
  if (kind === 'ancestor-mode') f.stats.get(f.root).mode = 0o777n
  if (kind === 'ancestor-owner') f.stats.get('/var/lib').uid = 1000n
  if (kind === 'symlink') f.realpath.mockReturnValue('/another-directory')
  expect(() => f.acquire()).toThrow(); expect(f.native.tryFileLock).not.toHaveBeenCalled()
})

it.each(['mode', 'owner', 'links', 'size', 'type'])('refuses an invalid %s lock record before native acquisition', kind => {
  const f = fixture(), stat = f.stats.get(f.file)
  if (kind === 'mode') stat.mode = 0o644n
  if (kind === 'owner') stat.uid = 1000n
  if (kind === 'links') stat.nlink = 2n
  if (kind === 'size') stat.size = 4097n
  if (kind === 'type') stat.isFile = () => false
  expect(() => f.acquire()).toThrow(); expect(f.native.tryFileLock).not.toHaveBeenCalled()
})

it('allows the fixed native API to create only the initially absent lock record', () => {
  const f = fixture(), record = f.stats.get(f.file)
  f.stats.delete(f.file)
  f.native.tryFileLock.mockImplementationOnce(() => { f.stats.set(f.file, record); return f.handle })
  const owner = f.acquire(); owner.assertOwner(); owner.release()
})

it('does not claim a busy native lock and can explicitly retry after the old holder releases it', () => {
  const f = fixture()
  f.native.tryFileLock.mockReturnValueOnce(null as never)
  expect(() => f.acquire()).toThrow(); expect(f.native.releaseFileLock).not.toHaveBeenCalled()
  const owner = f.acquire(); owner.release()
})

it.each(['process', 'directory', 'lock', 'mode'])('revokes write authority when the original %s changes', kind => {
  const f = fixture(), owner = f.acquire()
  if (kind === 'process') f.identity.started = 'replacement-root-birth'
  if (kind === 'directory') f.stats.get(f.directory).ino++
  if (kind === 'lock') f.stats.get(f.file).ino++
  if (kind === 'mode') f.stats.get(f.directory).mode = 0o777n
  expect(() => owner.assertOwner()).toThrow(); expect(() => f.acquire()).toThrow()
  expect(f.native.tryFileLock).toHaveBeenCalledTimes(1)
})

it('closes exactly the original native handle if post-acquisition verification fails', () => {
  const f = fixture()
  f.native.inspectProcess.mockReturnValueOnce({ ...f.identity }).mockReturnValueOnce({ ...f.identity, started: 'replaced' })
  expect(() => f.acquire()).toThrow()
  expect(f.native.releaseFileLock).toHaveBeenCalledTimes(1); expect(f.native.releaseFileLock).toHaveBeenCalledWith(f.handle)
  const owner = f.acquire(); owner.release()
})

it('keeps the failed native cleanup occupied and rejects another writer after setup failure', () => {
  const f = fixture()
  f.native.inspectProcess.mockReturnValueOnce({ ...f.identity }).mockReturnValueOnce({ ...f.identity, started: 'replaced' })
  f.native.releaseFileLock.mockImplementation(() => { throw new Error('unconfirmed native release') })
  expect(() => f.acquire()).toThrow(expect.objectContaining({ code: 'OUTCOME_UNKNOWN' }))
  expect(() => f.acquire()).toThrow(); expect(f.native.tryFileLock).toHaveBeenCalledTimes(1)
})

it('revokes an old writer before an uncertain native release and does not block a different UID', () => {
  const f = fixture(), owner = f.acquire()
  f.native.releaseFileLock.mockImplementationOnce(() => { throw new Error('unconfirmed native release') })
  expect(() => owner.release()).toThrow(expect.objectContaining({ code: 'OUTCOME_UNKNOWN' }))
  expect(() => owner.assertOwner()).toThrow(); expect(() => f.acquire()).toThrow()
  const other = f.acquire(1001); other.assertOwner(); other.release()
  expect(f.native.tryFileLock).toHaveBeenCalledTimes(2)
})
