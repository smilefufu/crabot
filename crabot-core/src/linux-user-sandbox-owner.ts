import fs from 'node:fs'
import path from 'node:path'
import { RuntimeRpcError } from 'crabot-shared'
import type { WorkerProcessIdentity } from 'crabot-shared'
import type { ExecutionControlLockNative } from './execution-control-listener.js'

const root = '/var/lib/crabot-user-sandbox'
// A failed native release must not let GC drop the old lease or let this process open a replacement.
const heldLocks = new Map<number, unknown>()
const unavailable = () => new RuntimeRpcError('NOT_READY', '本机个人设置的原生写权无法核验，请检查原设置服务和私有目录。')
const unknown = () => new RuntimeRpcError('OUTCOME_UNKNOWN', '本机个人设置写锁的释放结果未知，请核实原设置服务已退出后重试。')
const same = (a: WorkerProcessIdentity, b: WorkerProcessIdentity | null) => !!b && a.pid === b.pid && a.parent === b.parent
  && a.owner === b.owner && a.started === b.started && a.executable === b.executable

function directoryIdentity(directory: string): string {
  if (fs.realpathSync(directory) !== directory) throw unavailable()
  let identity = ''
  for (let current = directory;; current = path.dirname(current)) {
    const stat = fs.lstatSync(current, { bigint: true })
    if (!stat.isDirectory() || stat.uid !== 0n || stat.mode & 0o022n) throw unavailable()
    if (current === directory) {
      if ((stat.mode & 0o7777n) !== 0o700n) throw unavailable()
      identity = stat.dev + ':' + stat.ino
    }
    if (current === path.dirname(current)) return identity
  }
}

function lockIdentity(file: string): string {
  const stat = fs.lstatSync(file, { bigint: true })
  if (!stat.isFile() || stat.uid !== 0n || (stat.mode & 0o7777n) !== 0o600n || stat.nlink !== 1n || stat.size > 4096n) throw unavailable()
  return stat.dev + ':' + stat.ino
}

/** Personal state ownership only; no public listener, account registration, helper dispatch or platform resource mutation. */
export function acquireLinuxUserSandboxOwner(uid: number, native: ExecutionControlLockNative) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0
    || !Number.isSafeInteger(uid) || uid <= 0 || uid > 0xfffffffe || heldLocks.has(uid)) throw unavailable()
  const directory = path.join(root, String(uid)), originalDirectory = directoryIdentity(directory)
  const original = native.inspectProcess(process.pid)
  if (!original || original.owner !== '0' || original.pid !== process.pid) throw unavailable()
  const identity = Object.freeze({ ...original }), file = path.join(directory, 'owner.lock')
  try { lockIdentity(file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const handle = native.tryFileLock(file, JSON.stringify({ pid: process.pid }))
  if (!handle) throw unavailable()
  heldLocks.set(uid, handle)
  let owned = true, originalLock: string
  const assertOwner = () => {
    if (!owned || heldLocks.get(uid) !== handle || process.getuid?.() !== 0 || process.geteuid?.() !== 0
      || !same(identity, native.inspectProcess(process.pid)) || directoryIdentity(directory) !== originalDirectory
      || lockIdentity(file) !== originalLock) throw unavailable()
  }
  const closeOriginal = () => {
    owned = false
    try { native.releaseFileLock(handle); heldLocks.delete(uid) }
    catch { throw unknown() }
  }
  // Call only after original in-flight settings and native helpers have drained. This is not a Work exit proof.
  const release = () => { assertOwner(); closeOriginal() }
  try {
    originalLock = lockIdentity(file)
    assertOwner()
    return { directory, identity, assertOwner, release }
  } catch (error) {
    closeOriginal()
    throw error
  }
}
