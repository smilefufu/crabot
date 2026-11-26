import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer, type Socket } from 'node:net'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionControlDescriptor } from './execution-control-types.js'
import { readExecutionControlDescriptor, verifyExecutionControlDirectory, type ExecutionControlLockNative } from './execution-control-listener.js'

interface Surface { accept(socket: Socket): void; close(): Promise<void> }
interface Services { control: Surface; startup: Surface; close(): Promise<void> }
interface Native extends ExecutionControlLockNative { isProcessExited(pid: number): boolean }
const directories = { control: '/run/crabot-execution-control', startup: '/run/crabot-execution-startup' }
// An unsuccessful shutdown must not allow GC to release a native lock while old callbacks still exist.
const heldLocks = new Set<unknown>()
const same = (a: WorkerProcessIdentity, b: WorkerProcessIdentity | null) => !!b && a.pid === b.pid
  && a.parent === b.parent && a.owner === b.owner && a.started === b.started && a.executable === b.executable
function record(file: string): void {
  const s = fs.lstatSync(file)
  if (!s.isFile() || s.uid !== 0 || s.mode & 0o022 || s.nlink !== 1 || s.size > 8192) throw new Error('Unprotected execution service record')
}
function missing(file: string): boolean {
  try { fs.lstatSync(file);return false } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;throw error }
}
function syncDirectory(directory: string): void {
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}
function preparePublication(directory: string, native: Native): void {
  const file = path.join(directory, 'service.json'), previous = missing(file) ? null : readExecutionControlDescriptor(directory)
  const allowed = new Set(['service.json', ...(directory === directories.control ? ['service.lock'] : []), ...(previous ? [previous.socket_name] : [])])
  const stream = fs.opendirSync(directory)
  try {
    let entry: fs.Dirent | null, count = 0
    while ((entry = stream.readSync()) !== null) {
      if (++count > 3 || !allowed.has(entry.name)) throw new Error('Execution publication requires administrator repair')
    }
  } finally { stream.closeSync() }
  if (!previous) return
  const actual = native.inspectProcess(previous.server.pid)
  if (same(previous.server, actual) || !actual && native.isProcessExited(previous.server.pid) !== true) throw new Error('Previous execution service is still live or unknown')
  const socket = path.join(directory, previous.socket_name)
  if (!missing(socket)) {
    const s = fs.lstatSync(socket)
    if (!s.isSocket() || s.uid !== 0 || s.nlink !== 1) throw new Error('Unprotected previous execution socket')
    fs.unlinkSync(socket)
  }
  fs.unlinkSync(file);syncDirectory(directory)
}

/** Fixed two-surface root service. No mutable platform component may be created before makeServices. */
export async function listenExecutionServices(native: Native,
  makeServices: (generation: string, assertOwner: () => void) => Services | Promise<Services>) {
  if (process.geteuid?.() !== 0) throw new Error('Execution service requires root')
  for (const directory of Object.values(directories)) verifyExecutionControlDirectory(directory)
  const actual = native.inspectProcess(process.pid)
  if (!actual || actual.owner !== '0') throw new Error('Execution service identity unavailable')
  const identity = { ...actual }
  const lockFile = path.join(directories.control, 'service.lock')
  if (!missing(lockFile)) record(lockFile)
  const handle = native.tryFileLock(lockFile, JSON.stringify({ pid: process.pid }))
  if (!handle) throw new Error('Execution service already owns the platform')
  heldLocks.add(handle)
  let owned = true, accepting = false, services: Services | undefined, closing: Promise<void> | undefined
  const generation = randomUUID(), surfaces: Array<{
    directory: string; descriptor: ExecutionControlDescriptor; listener: ReturnType<typeof createServer>; published: boolean; temporary: string; socket: string
  }> = []
  const assertOwner = () => {
    if (!owned || !heldLocks.has(handle) || !same(identity, native.inspectProcess(process.pid))) throw new Error('Execution service owner changed')
  }
  const close = () => closing ??= (async () => {
    accepting = false
    const listeners = surfaces.map(s => new Promise<void>((resolve, reject) => {
      if (!s.listener.listening) { resolve();return }
      s.listener.close(error => error ? reject(error) : resolve())
    }))
    if (services) {
      // Start both drains before awaiting either. Neither surface can release the shared writer lock.
      await Promise.all([services.control.close(), services.startup.close()])
      await services.close()
    }
    await Promise.all(listeners)
    assertOwner()
    for (const s of surfaces) {
      verifyExecutionControlDirectory(s.directory)
      if (s.published) {
        const current = readExecutionControlDescriptor(s.directory)
        if (current.generation !== generation || !same(identity, current.server)) throw new Error('Execution service publication changed')
        fs.unlinkSync(path.join(s.directory, 'service.json'))
      }
      for (const file of [s.temporary, s.socket]) if (!missing(file)) fs.unlinkSync(file)
      syncDirectory(s.directory)
    }
    native.releaseFileLock(handle);heldLocks.delete(handle);owned = false
  })()
  try {
    record(lockFile)
    assertOwner()
    for (const directory of Object.values(directories)) preparePublication(directory, native)
    services = await makeServices(generation, assertOwner);assertOwner()
    if (!services || typeof services.close !== 'function' || [services.control, services.startup].some(s => !s || typeof s.accept !== 'function' || typeof s.close !== 'function')) {
      throw new Error('Both execution service surfaces are required')
    }
    for (const kind of ['control', 'startup'] as const) {
      const directory = directories[kind], socket = path.join(directory, 's-' + generation + '.sock'), temporary = path.join(directory, '.' + generation + '.tmp')
      const descriptor: ExecutionControlDescriptor = { version: 1, generation, socket_name: path.basename(socket), server: { ...identity } }
      if (Buffer.byteLength(JSON.stringify(descriptor)) > 8192) throw new Error('Execution service descriptor exceeds limit')
      const listener = createServer(peer => {
        if (!accepting) { peer.destroy();return }
        try { assertOwner();services![kind].accept(peer) } catch { peer.destroy() }
      })
      const surface = { directory, descriptor, listener, published: false, temporary, socket };surfaces.push(surface)
      await new Promise<void>((resolve, reject) => {
        const error = (failure: Error) => { listener.off('listening', ready);reject(failure) }
        const ready = () => { listener.off('error', error);resolve() }
        listener.once('error', error);listener.once('listening', ready);listener.listen(socket)
      })
      listener.on('error', () => { void close().catch(() => {}) })
      if (closing) throw new Error('Execution service closed during initialization')
      fs.chmodSync(socket, 0o666)
    }
    assertOwner()
    if (closing) throw new Error('Execution service closed during initialization')
    // Both sockets are bound and both servers exist before any public descriptor admits requests.
    for (const s of surfaces) {
      const file = path.join(s.directory, 'service.json')
      if (!missing(file)) record(file)
      const fd = fs.openSync(s.temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644)
      try { fs.fchmodSync(fd, 0o644);fs.writeFileSync(fd, JSON.stringify(s.descriptor) + '\n');fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      fs.renameSync(s.temporary, file);s.published = true;syncDirectory(s.directory)
    }
    accepting = true
    return { generation, descriptors: { control: surfaces[0].descriptor, startup: surfaces[1].descriptor }, close }
  } catch (error) {
    await close()
    throw error
  }
}
