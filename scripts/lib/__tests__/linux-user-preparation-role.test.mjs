import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import childProcess from 'node:child_process'
import native from '../process-identity.cjs'
import { withLinuxUserPreparationRole } from '../linux-user-preparation-role.mjs'

function fixture(t, scenario = '') {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...original, value: 'linux' })
  t.after(() => Object.defineProperty(process, 'platform', original))
  t.mock.method(process, 'getuid', () => 0); t.mock.method(process, 'geteuid', () => 0)
  const parent = { pid: process.pid, parent: 1, owner: '0', started: 'root-birth', executable: process.execPath }
  const identity = { pid: 2147483646, parent: process.pid, owner: '1001', started: 'owner-birth', executable: process.execPath }
  const role = new EventEmitter(); role.pid = identity.pid; role.connected = true; role.stderr = new PassThrough()
  role.stdio = [null, null, role.stderr, null, new PassThrough()]
  const sent = []; let closed = false, changed = false
  const close = (code, event = 'close') => { if (closed) return; closed = true; role.connected = false; role.emit(event, code, null) }
  role.disconnect = () => queueMicrotask(() => close(64))
  role.send = (frame, done) => {
    sent.push(frame); done?.(null)
    queueMicrotask(() => {
      if (frame.kind === 'open') {
        let response = { kind: 'ready', identity, source_scope: scenario === 'desktop' ? 'desktop' : 'user' }
        switch (scenario) {
          case 'null-ready': response = null; break
          case 'string-ready': response = 'ready'; break
          case 'oversized-ready': response = { ...response, extra: 'x'.repeat(8192) }; break
          case 'bad-ready': response = { kind: 'ready', identity: { ...identity, owner: '0' }, source_scope: 'user' }; break
          case 'extra-identity': response = { kind: 'ready', identity: { ...identity, extra: true }, source_scope: 'user' }; break
          case 'bad-scope': response.source_scope = 'system'; break
          case 'missing-scope': delete response.source_scope; break
        }
        role.emit('message', response)
      } else if (frame.kind === 'check') {
        if (scenario === 'exit-check' || scenario === 'exit-without-close') { close(64, scenario === 'exit-without-close' ? 'exit' : 'close'); return }
        role.emit('message', scenario === 'bad-check' ? { kind: 'checked', extra: true } : { kind: 'checked' })
      } else if (frame.kind === 'close') { role.emit('message', { kind: 'closed' }); queueMicrotask(() => close(0)) }
    })
    return true
  }
  t.mock.method(childProcess, 'fork', (file, args, options) => {
    assert.equal(file, '/fixed/scripts/linux-user-preparation.mjs'); assert.deepEqual(args, [])
    assert.equal(options.uid, 1001); assert.equal(options.gid, 1002)
    assert.deepEqual(options.execArgv, []); assert.equal(options.execPath, process.execPath)
    assert.equal(options.env.NODE_OPTIONS, undefined); assert.equal(options.env.NODE_PATH, undefined)
    assert.deepEqual(options.stdio, ['ignore', 'ignore', 'pipe', 'ipc', 'pipe']); assert.equal(options.detached, true)
    if (scenario === 'spawn-error') { role.pid = undefined; role.connected = false; queueMicrotask(() => { role.emit('error', Error('spawn failed')); close(-2) }) }
    return role
  })
  t.mock.method(native, 'inspectProcess', pid => pid === process.pid ? parent : closed ? null : changed ? { ...identity, started: 'replacement' } : identity)
  t.mock.method(native, 'terminateKnownProcess', () => assert.fail('cross-UID signals must not be attempted'))
  t.mock.method(process, 'kill', pid => { assert.equal(pid, -identity.pid); throw Object.assign(new Error('gone'), { code: 'ESRCH' }) })
  let valid = true
  const input = { root: '/fixed', account: { uid: 1001, gid: 1002, home: '/home/original' },
    directory: { data_dir: '/home/original/data', identity: { device: '1', inode: '2' }, assertCurrent() { if (!valid) throw Error('root directory replaced') } } }
  return { input, sent, role, close, replace: () => { changed = true }, invalidate: () => { valid = false } }
}

test('the fixed owner role holds observations for the whole callback and is closed before returning', async t => {
  const f = fixture(t); let escaped
  assert.equal(await withLinuxUserPreparationRole(f.input, async (guard, scope) => { assert.equal(scope, 'user'); escaped = guard; await guard(); return 'done' }), 'done')
  assert.deepEqual(f.sent.map(frame => frame.kind), ['open', 'check', 'check', 'check', 'close'])
  assert.deepEqual(f.sent[0].input, { uid: 1001, data_dir: '/home/original/data', directory: { device: '1', inode: '2' } })
  assert.equal(f.role.connected, false)
  assert.equal(f.role.stderr.destroyed, true); assert.equal(f.role.stdio[4].destroyed, true)
  await assert.rejects(escaped(), { code: 'NOT_READY' })
})

test('callback failure preserves its error after the original role actually exits', async t => {
  const f = fixture(t), original = new Error('original preparation failure')
  await assert.rejects(withLinuxUserPreparationRole(f.input, async () => { throw original }), error => error === original)
  assert.equal(f.sent.at(-1).kind, 'close'); assert.equal(f.role.connected, false)
})

for (const scenario of ['bad-ready', 'null-ready', 'string-ready', 'oversized-ready', 'extra-identity', 'bad-scope', 'missing-scope', 'spawn-error', 'bad-check', 'exit-check', 'exit-without-close']) test(scenario + ' refuses before entering Root preparation', async t => {
  const f = fixture(t, scenario), use = t.mock.fn()
  await assert.rejects(withLinuxUserPreparationRole(f.input, use), { code: 'NOT_READY' })
  assert.equal(use.mock.callCount(), 0); assert.equal(f.role.connected, false)
})

test('Root directory or native child replacement invalidates a successful body', async t => {
  for (const kind of ['directory', 'child']) {
    const f = fixture(t)
    await assert.rejects(withLinuxUserPreparationRole(f.input, async () => kind === 'directory' ? f.invalidate() : f.replace()))
    assert.equal(f.role.connected, false)
  }
})

test('overlapping checks cannot consume each other replies', async t => {
  const f = fixture(t)
  await withLinuxUserPreparationRole(f.input, async guard => {
    const first = guard(); await assert.rejects(guard(), { code: 'NOT_READY' }); await first
  })
})

test('unconfirmed original process group exit overrides a successful callback', async t => {
  const f = fixture(t); t.mock.method(process, 'kill', () => true)
  await assert.rejects(withLinuxUserPreparationRole(f.input, async () => 'done'), { code: 'OUTCOME_UNKNOWN' })
})

test('ordinary identity never spawns the owner preparation role', async t => {
  const f = fixture(t); t.mock.method(process, 'geteuid', () => 1001)
  await assert.rejects(withLinuxUserPreparationRole(f.input, t.mock.fn()), { code: 'NOT_READY' })
  assert.equal(f.sent.length, 0)
})
