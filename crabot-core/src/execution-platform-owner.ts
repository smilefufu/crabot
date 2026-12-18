import fs from 'node:fs'
import path from 'node:path'
import type { WorkerProcessIdentity } from 'crabot-shared'
import { verifyExecutionControlDirectory, type ExecutionControlLockNative } from './execution-control-listener.js'

export const executionPlatformLockDirectory = '/run/crabot-execution-control'
// Retain the native handle until an explicit, successful release, including failed drains.
const heldLocks = new Set<unknown>()
function record(file: string): void {
  const s = fs.lstatSync(file)
  if (!s.isFile() || s.uid !== 0 || s.mode & 0o022 || s.nlink !== 1 || s.size > 8192) throw new Error('Unprotected execution service record')
}
const same = (a: WorkerProcessIdentity, b: WorkerProcessIdentity | null) => !!b && a.pid === b.pid
  && a.parent === b.parent && a.owner === b.owner && a.started === b.started && a.executable === b.executable

/** Platform write ownership only. No listener publication, resource preparation or business recovery. */
export function acquireExecutionPlatformOwner(native: ExecutionControlLockNative) {
  if (process.geteuid?.() !== 0) throw new Error('Execution service requires root')
  verifyExecutionControlDirectory(executionPlatformLockDirectory)
  const original = native.inspectProcess(process.pid)
  if (!original || original.owner !== '0') throw new Error('Execution service identity unavailable')
  const identity = { ...original }, file = path.join(executionPlatformLockDirectory, 'service.lock')
  try { record(file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const handle = native.tryFileLock(file, JSON.stringify({ pid: process.pid }))
  if (!handle) throw new Error('Execution service already owns the platform')
  heldLocks.add(handle)
  let owned = true
  const assertOwner = () => {
    if (!owned || !heldLocks.has(handle) || !same(identity, native.inspectProcess(process.pid))) throw new Error('Execution service owner changed')
  }
  const release = () => {
    assertOwner()
    native.releaseFileLock(handle);heldLocks.delete(handle);owned = false
  }
  try { record(file);assertOwner();return { identity: { ...identity }, assertOwner, release } }
  catch (error) { native.releaseFileLock(handle);heldLocks.delete(handle);throw error }
}
