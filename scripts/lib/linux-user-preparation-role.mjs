// Only imported after the fixed Root bootstrap verifies the complete readonly release.
import path from 'node:path'
import childProcess from 'node:child_process'
import native from './process-identity.cjs'

const unavailable = () => Object.assign(new Error('本人准备进程或原目录观察已失效，请保留原状态并重试固定准备入口。'), { code: 'NOT_READY' })
const unknown = () => Object.assign(new Error('本人准备进程的完整退出尚未核实，请保留原准备状态并查看管理员诊断。'), { code: 'OUTCOME_UNKNOWN' })
const bounded = value => { try { return Buffer.byteLength(JSON.stringify(value)) <= 8192 } catch { return false } }
const keys = (value, expected) => value && !Array.isArray(value) && Object.keys(value).sort().join(',') === expected

/** Private owner observation only; the original Root writer still proves release/account/work/ledger facts. */
export async function withLinuxUserPreparationRole({ root, account, directory }, use) {
  if (process.platform !== 'linux' || process.getuid?.() !== 0 || process.geteuid?.() !== 0 || typeof use !== 'function'
    || typeof root !== 'string' || root !== path.resolve(root) || !account || !directory
    || ![account.uid, account.gid].every(value => Number.isSafeInteger(value) && value >= 0 && value <= 0xfffffffe) || account.uid === 0
    || typeof account.home !== 'string' || typeof directory.assertCurrent !== 'function') throw unavailable()
  directory.assertCurrent()
  const parent = native.inspectProcess(process.pid)
  if (!parent || parent.owner !== '0' || parent.executable !== process.execPath) throw unavailable()
  const open = { kind: 'open', parent, input: { uid: account.uid, data_dir: directory.data_dir, directory: { ...directory.identity } } }
  if (!bounded(open)) throw unavailable()
  const role = childProcess.fork(path.join(root, 'scripts/linux-user-preparation.mjs'), [], {
    execPath: process.execPath, execArgv: [], uid: account.uid, gid: account.gid, detached: true, cwd: '/',
    env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', HOME: account.home, LANG: 'C.UTF-8' },
    stdio: ['ignore', 'ignore', 'pipe', 'ipc', 'pipe'],
  })
  let identity, sourceScope, pending, failure, exited, usable = true, closing = false, stderrBytes = 0, checks = 0
  const fail = error => { failure ??= error; if (pending) { const original = pending; pending = null; clearTimeout(original.timer); original.reject(failure) } }
  const ended = new Promise(resolve => {
    const observed = (code, signal) => { exited ??= { code, signal }; fail(unavailable()); resolve(exited) }
    role.once('exit', observed)
    role.once('close', observed) // A spawn failure has no exit event or original child PID.
  })
  role.on('error', () => fail(unavailable()))
  role.stderr?.on('data', bytes => { if ((stderrBytes += bytes.length) > 4096) fail(unavailable()) })
  const assertCurrent = (child = true) => {
    directory.assertCurrent()
    if (process.getuid?.() !== 0 || process.geteuid?.() !== 0 || !native.sameProcess(parent, native.inspectProcess(process.pid))
      || child && (!identity || !native.sameProcess(identity, native.inspectProcess(identity.pid)))) throw unavailable()
  }
  role.on('message', message => {
    const original = pending
    if (!original || !message || typeof message !== 'object' || !bounded(message) || message.kind !== original.kind
      || !keys(message, message.kind === 'ready' ? 'identity,kind,source_scope' : 'kind')) { fail(unavailable()); return }
    try {
      assertCurrent(message.kind !== 'closed')
      if (message.kind === 'ready' && (!keys(message.identity, 'executable,owner,parent,pid,started')
        || !native.sameProcess(identity, message.identity) || message.identity.parent !== parent.pid
        || !['user', 'desktop'].includes(message.source_scope))) throw unavailable()
      if (message.kind === 'ready') sourceScope = message.source_scope
      clearTimeout(original.timer); pending = null; original.resolve()
    } catch (error) { fail(error) }
  })
  const request = (message, kind) => {
    if (failure || pending || !role.connected) return Promise.reject(failure ?? unavailable())
    try { assertCurrent() } catch (error) { return Promise.reject(error) }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => fail(unavailable()), 20000)
      pending = { kind, resolve, reject, timer }
      try { role.send(message, error => { if (error) fail(unavailable()) }) } catch { fail(unavailable()) }
    })
  }
  const lifetime = setTimeout(() => {
    fail(unavailable())
    try { if (role.connected) role.disconnect() } catch {}
  }, 600000)
  const verify = async () => {
    if (!usable || closing || ++checks > 64) throw unavailable()
    await request({ kind: 'check' }, 'checked')
  }
  let completed = false
  try {
    if (!Number.isInteger(role.pid) || role.pid <= 0) throw unavailable()
    identity = native.inspectProcess(role.pid)
    if (!identity || identity.parent !== parent.pid || identity.owner !== String(account.uid) || identity.executable !== process.execPath) throw unavailable()
    await request(open, 'ready')
    await verify()
    const result = await use(verify, sourceScope)
    await verify(); completed = true
    return result
  } finally {
    usable = false; closing = true
    let closeError, timeout
    try {
      if (!failure && !exited) {
        try { await request({ kind: 'close' }, 'closed') } catch (error) { closeError = error }
      }
      if (!exited && (failure || closeError)) {
        // Close only this original private channel. No cross-UID or naked-PID signal fallback.
        try { if (role.connected) role.disconnect() } catch {}
      }
      await Promise.race([ended, new Promise((_, reject) => { timeout = setTimeout(() => reject(unknown()), 15000) })])
      if (Number.isInteger(role.pid) && role.pid > 0) {
        try { process.kill(-role.pid, 0); throw unknown() }
        catch (error) { if (error.code !== 'ESRCH') throw unknown() }
      }
      if (completed && (closeError || exited.code !== 0 || exited.signal)) throw closeError ?? unavailable()
    } finally {
      clearTimeout(timeout); clearTimeout(lifetime)
      // Parent-owned descriptors only; their closure is not substituted for original process/group exit.
      try { if (role.connected) role.disconnect() } catch {}
      role.stderr?.destroy(); role.stdio?.[4]?.destroy()
    }
  }
}
