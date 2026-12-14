// The original private Root writer serializes personal preparation and managed Core birth.
import fs from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import native from './process-identity.cjs'
import { verifyRootOwnedPath } from './root-protected-path.mjs'

const lockFile = '/run/crabot-user-sandbox-prepare.lock', retained = new Set()
const unavailable = () => Object.assign(new Error('个人准备或启动写权尚未核实。请查看原准备和启动状态，待原操作结束后重试。'), { code: 'NOT_READY' })
function present(file) { try { return fs.lstatSync(file, { bigint: true }) } catch (error) { if (error.code === 'ENOENT') return null; throw error } }
const same = (a, b) => a && b && ['dev', 'ino', 'uid', 'mode', 'nlink'].every(key => a[key] === b[key])

export function acquireLinuxUserPreparationOwner() {
  verifyRootOwnedPath('/run', true)
  const inspect = optional => {
    const info = present(lockFile)
    if (!info && optional) return null
    if (!info?.isFile() || info.uid !== 0n || (info.mode & 0o7777n) !== 0o600n || info.nlink !== 1n || info.size > 4096n) throw unavailable()
    return info
  }
  inspect(true)
  const processIdentity = native.inspectProcess(process.pid)
  if (!processIdentity || processIdentity.owner !== '0') throw unavailable()
  const handle = native.tryFileLock(lockFile, JSON.stringify({ pid: process.pid }))
  if (!handle) throw unavailable()
  retained.add(handle)
  let active = true, original
  const assertOwner = () => {
    if (!active || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || !retained.has(handle)
      || !isDeepStrictEqual(processIdentity, native.inspectProcess(process.pid)) || !same(original, inspect(false))) throw unavailable()
    verifyRootOwnedPath('/run', true)
  }
  const release = () => {
    let changed
    try { if (original) assertOwner() } catch (error) { changed = error }
    active = false
    try { native.releaseFileLock(handle); retained.delete(handle) }
    catch { throw Object.assign(unavailable(), { code: 'OUTCOME_UNKNOWN' }) }
    if (changed) throw changed
  }
  try { original = inspect(false); assertOwner(); return { assertOwner, release } }
  catch (error) { release(); throw error }
}
