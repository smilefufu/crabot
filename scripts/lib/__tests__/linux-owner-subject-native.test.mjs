import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import fs from 'node:fs'
import nativeBuild from '../native-build.cjs'

const root = fileURLToPath(new URL('../../../', import.meta.url)), require = createRequire(import.meta.url)
const directory = process.platform === 'linux' ? path.dirname(nativeBuild.resolveNative(root)) : null
const subject = directory ? require(path.join(directory, 'crabot-owner-subject.node')) : null
const native = directory ? require(path.join(directory, 'crabot-native.node')) : null
const live = process.platform === 'linux' && process.getuid() > 0 && fs.existsSync('/run/dbus/system_bus_socket')
const holder = path.join(root, 'scripts/linux-user-owner.cjs')
const query = (method, name) => JSON.parse(execFileSync('/usr/bin/busctl', ['--system', '--json=short', '--timeout=2s',
  'call', 'org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus', method, ...(name ? ['s', name] : [])],
{ encoding: 'utf8', timeout: 3000, maxBuffer: 8192, env: { PATH: '/usr/bin:/bin', LANG: 'C' } })).data[0]
function requireDisconnected(name) {
  const until = Date.now() + 1500
  while (query('NameHasOwner', name)) {
    assert(Date.now() < until, 'Original native bus connection still held')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
  assert.throws(() => query('GetNameOwner', name))
}

test('Linux native subject API accepts no endpoint or forged handle', { skip: process.platform !== 'linux' }, () => {
  assert.throws(() => subject.open('/tmp/other-bus'), { code: 'CRABOT_OWNER_SUBJECT' })
  assert.throws(() => subject.describe({}), { code: 'CRABOT_OWNER_SUBJECT' })
  assert.throws(() => subject.close({}), { code: 'CRABOT_OWNER_SUBJECT' })
  if (process.getuid() === 0) assert.throws(() => subject.open(), { code: 'CRABOT_OWNER_SUBJECT' })
})

test('the fixed owner holder rejects arguments, root and unsupported systems without reporting a subject', () => {
  assert.ok(fs.statSync(holder).isFile())
  const reject = args => assert.throws(() => execFileSync(process.execPath, [holder, ...args],
    { timeout: 3000, stdio: 'pipe' }), error => error.status === 1 && !error.stdout.length && !error.stderr.length)
  reject(['--user', '1000'])
  if (process.platform !== 'linux' || !process.getuid()) reject([])
})

for (const mode of ['eof', 'unexpected input']) {
  test('fixed holder releases the same connection after ' + mode, { skip: !live, timeout: 10000 }, async t => {
    const child = spawn(process.execPath, [holder], { cwd: '/', stdio: 'pipe', env: { PATH: '/usr/bin:/bin', LANG: 'C' } })
    const closed = once(child, 'close')
    t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill();await closed })
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const first = await lines.next()
    assert.equal(first.done, false)
    const reported = JSON.parse(first.value)
    assert.deepEqual(Object.keys(reported).sort(), ['bus_id', 'bus_name'])
    assert.equal(reported.bus_id, query('GetId'))
    assert.equal(query('GetConnectionUnixUser', reported.bus_name), process.getuid())
    assert.equal(query('GetConnectionUnixProcessID', reported.bus_name), child.pid)
    child.stdin.end(mode === 'eof' ? '' : 'approve\n')
    assert.deepEqual(await closed, [mode === 'eof' ? 0 : 1, null])
    assert.equal((await lines.next()).done, true)
    requireDisconnected(reported.bus_name)
  })
}

test('native subject binds the actual user, process and bus; late old close cannot release its replacement', { skip: !live }, t => {
  const prior = process.env.DBUS_SYSTEM_BUS_ADDRESS
  process.env.DBUS_SYSTEM_BUS_ADDRESS = 'unix:path=/tmp/crabot-nonexistent-subject-bus'
  t.after(() => { if (prior === undefined) delete process.env.DBUS_SYSTEM_BUS_ADDRESS;else process.env.DBUS_SYSTEM_BUS_ADDRESS = prior })
  const first = subject.open();t.after(() => subject.close(first))
  const original = subject.describe(first)
  assert.match(original.bus_name, /^:[0-9]+\.[0-9]+$/)
  assert.match(original.bus_id, /^[0-9a-f]{32}$/)
  assert.equal(query('GetId'), original.bus_id)
  assert.equal(query('GetConnectionUnixUser', original.bus_name), process.getuid())
  assert.equal(query('GetConnectionUnixProcessID', original.bus_name), process.pid)
  assert.deepEqual(subject.describe(first), original)
  assert.throws(() => subject.open(), { code: 'CRABOT_OWNER_SUBJECT' })
  subject.close(first)
  assert.throws(() => subject.describe(first), { code: 'CRABOT_OWNER_SUBJECT' })
  requireDisconnected(original.bus_name)
  const replacement = subject.open();t.after(() => subject.close(replacement))
  const current = subject.describe(replacement)
  assert.notEqual(current.bus_name, original.bus_name);assert.equal(current.bus_id, original.bus_id)
  subject.close(first)
  assert.throws(() => subject.open(), { code: 'CRABOT_OWNER_SUBJECT' })
  assert.deepEqual(subject.describe(replacement), current)
})

test('exec children do not retain the original native bus connection', { skip: !live, timeout: 10000 }, async t => {
  const handle = subject.open();t.after(() => subject.close(handle))
  const original = subject.describe(handle)
  const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { stdio: 'ignore' })
  const exited = once(child, 'exit')
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill();await exited })
  await once(child, 'spawn')
  const birth = native.inspectProcess(child.pid);assert.equal(birth.owner, String(process.getuid()))
  subject.close(handle)
  requireDisconnected(original.bus_name)
  assert.deepEqual(native.inspectProcess(child.pid), birth)
})
