// Fixed ordinary-UID child of the verified Root preparer. No public entry or host execution API.
import fs from 'node:fs'
import native from './lib/process-identity.cjs'
import { withLinuxUserStoppedData } from './lib/linux-user-data-preparation.mjs'

const unavailable = () => new Error('本人准备观察已失效。')
let pending, disconnected = false, finishing = false, parent, checks = 0
const fail = () => { if (pending) { const original = pending; pending = null; clearTimeout(original.timer); original.reject(unavailable()) } }
process.on('disconnect', () => { disconnected = true; fail(); if (!finishing) process.exit(64) })
process.on('message', message => {
  if (!pending || !message || Array.isArray(message) || Buffer.byteLength(JSON.stringify(message)) > 8192) { process.exit(64); return }
  const original = pending; pending = null; clearTimeout(original.timer); original.resolve(message)
})
const next = (milliseconds = 600000) => new Promise((resolve, reject) => {
  if (disconnected || !process.connected || pending) { reject(unavailable()); return }
  const timer = setTimeout(fail, milliseconds)
  pending = { resolve, reject, timer }
})
const assertParent = () => {
  // A separate fixed pipe proves the Root creator; never inspect or access Node's IPC descriptor.
  const current = native.inspectPeerCredentials(4)
  if (!parent || process.ppid !== parent.pid || parent.owner !== '0' || parent.executable !== process.execPath
    || !current || !['pid', 'owner', 'started'].every(key => parent[key] === current[key])) throw unavailable()
}
const send = message => new Promise((resolve, reject) => {
  assertParent()
  process.send(message, error => error ? reject(unavailable()) : resolve())
})
const lifetime = setTimeout(() => process.exit(64), 600000)
try {
  if (process.platform !== 'linux' || process.argv.length !== 2 || typeof process.send !== 'function'
    || !process.getuid?.() || process.getuid() !== process.geteuid() || process.getgid() !== process.getegid()
    || process.getgroups().some(gid => gid !== process.getgid())) throw unavailable()
  const status = fs.readFileSync('/proc/self/status', 'utf8')
  if (!/^NoNewPrivs:\s+1$/m.test(status) || !/^CapEff:\s+0+$/m.test(status)) throw unavailable()
  const opening = await next(20000)
  if (Object.keys(opening).sort().join(',') !== 'input,kind,parent' || opening.kind !== 'open'
    || !opening.parent || Object.keys(opening.parent).sort().join(',') !== 'executable,owner,parent,pid,started') throw unavailable()
  parent = opening.parent; assertParent()
  const cgroup = fs.readFileSync('/proc/self/cgroup', 'utf8')
  if (cgroup !== fs.readFileSync('/proc/' + parent.pid + '/cgroup', 'utf8') || !/^0::\/[^\n]+\n?$/.test(cgroup)) throw unavailable()
  const group = '/sys/fs/cgroup' + cgroup.trim().slice(3)
  for (const file of ['memory.max', 'pids.max']) if (!/^[1-9][0-9]*$/.test(fs.readFileSync(group + '/' + file, 'utf8').trim())) throw unavailable()
  if (!/^[1-9][0-9]* [1-9][0-9]*$/.test(fs.readFileSync(group + '/cpu.max', 'utf8').trim())) throw unavailable()
  const identity = native.inspectProcess(process.pid)
  if (!identity || identity.parent !== parent.pid || identity.owner !== String(process.getuid()) || identity.executable !== process.execPath) throw unavailable()
  await withLinuxUserStoppedData(opening.input, async (verify, source_scope) => {
    const first = next(); await send({ kind: 'ready', identity, source_scope }); let message = await first
    for (;;) {
      if (Object.keys(message).join(',') !== 'kind' || !['check', 'close'].includes(message.kind)) throw unavailable()
      assertParent(); await verify(); assertParent()
      if (message.kind === 'close') break
      if (++checks > 64) throw unavailable()
      const following = next(); await send({ kind: 'checked' }); message = await following
    }
  })
  finishing = true
  await send({ kind: 'closed' })
  process.disconnect()
} catch {
  finishing = true; process.exitCode = 64
  if (process.connected) process.disconnect()
} finally { clearTimeout(lifetime); fail() }
