import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import { SystemRegistry } from '../system-registry.mjs'
import { SystemOperationStore } from '../system-operation.mjs'
import { planSystemBatch } from '../system-batch.mjs'
import { acquireExistingCliLock, releaseCliLock } from '../cli-lock.mjs'
import { coordinateSystemBootAutostart } from '../system-boot-autostart.mjs'

const options = { skip: process.platform === 'win32' }
const boot = 'a0000000-0000-4000-8000-000000000001'
const prior = 'a0000000-0000-4000-8000-000000000002'
const deferred = () => { let resolve;const promise = new Promise(done => { resolve = done });return { promise, resolve } }
async function fixture(t) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'crabot-boot-lock-')))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const registry = new SystemRegistry({ directory: path.join(parent, 'system'), ownerUid: process.getuid(),
    accountLookup: user => ({ user, uid: user === 'alice' ? 1001 : 1002, gid: 1001, home: '/home/' + user }) })
  await registry.update(() => [], { create: true })
  await registry.register('alice', { autostart: true });await registry.register('bob', { autostart: true })
  const store = new SystemOperationStore(registry), write = store.write.bind(store)
  // macOS fixtures use a synthetic Linux boot ID; production reads /proc directly.
  store.write = (file, record, mode) => { if (record.boot_id === null) record.boot_id = boot;return write(file, record, mode) }
  const run = (callback, { targets = () => [1001, 1002], current = () => {}, readBootId = () => boot } = {}) =>
    coordinateSystemBootAutostart(boot, targets, current, callback, { registry, readBootId })
  const plan = action => planSystemBatch(action, registry.read(), () => ({ state: action === 'stop' ? 'running' : 'stopped', generation: 'original' }))
  return { parent, registry, store, run, plan }
}

test('Root holds the real OS maintenance lock through startup; an administrator times out before writing a job', options, async t => {
  const f = await fixture(t), entered = deferred(), finish = deferred(), plan = await f.plan('start')
  const active = f.run(async targets => { assert.deepEqual(targets, [1001, 1002]);entered.resolve();await finish.promise })
  try {
    await entered.promise
    const script = `
      import {SystemRegistry} from ${JSON.stringify(new URL('../system-registry.mjs', import.meta.url).href)};
      import {SystemOperationStore} from ${JSON.stringify(new URL('../system-operation.mjs', import.meta.url).href)};
      const store=new SystemOperationStore(new SystemRegistry({directory:process.argv[1],ownerUid:process.getuid()}));
      try {await store.prepare(JSON.parse(process.argv[2]));process.exitCode=1}
      catch(error){console.log(JSON.stringify({message:error.message,maintenance:store.maintenance()}))}
    `
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script, f.registry.directory, JSON.stringify(plan)],
        { stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = '', stderr = ''
      child.stdout.on('data', data => { stdout += data });child.stderr.on('data', data => { stderr += data })
      child.once('error', reject);child.once('close', code => resolve({ code, stdout, stderr }))
    })
    assert.equal(result.code, 0, result.stderr)
    assert.match(JSON.parse(result.stdout).message, /sudo crabot system status/)
    assert.equal(JSON.parse(result.stdout).maintenance, null)
    assert.equal(fs.existsSync(f.store.file(plan.id)), false)
  } finally { finish.resolve();await active }
  await f.store.prepare(plan)
  assert.equal(f.store.maintenance().id, plan.id)
})

test('an administrator stop holding the lock wins and no automatic start revives its targets', options, async t => {
  const f = await fixture(t), plan = await f.plan('stop'), entered = deferred(), finish = deferred()
  await f.store.prepare(plan)
  const stopping = f.store.run(plan.id, { apply: async () => { entered.resolve();await finish.promise;return { state: 'stopped' } } })
  await entered.promise
  let calls = 0
  const automatic = f.run(async () => { calls++ })
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(calls, 0)
  finish.resolve();await stopping;await automatic
  assert.equal(calls, 0)
  assert.equal(f.store.maintenance().operation, 'stop')
})

test('a verified completed prior-boot job allows normal autostart', options, async t => {
  const f = await fixture(t), plan = await f.plan('stop')
  await f.store.prepare(plan);await f.store.run(plan.id, { apply: async () => ({ state: 'stopped' }) })
  const record = f.store.read(f.store.file(plan.id), true), maintenance = f.store.maintenance()
  record.boot_id = prior;maintenance.boot_id = prior
  f.store.write(f.store.file(plan.id), record, 0o600)
  f.store.write(path.join(f.registry.directory, 'maintenance.json'), maintenance, 0o644)
  let selected
  await f.run(async targets => { selected = targets })
  assert.deepEqual(selected, [1001, 1002])
})

test('unsettled or prepared maintenance retains its targets without autostart', options, async t => {
  const f = await fixture(t), plan = await f.plan('start')
  await f.store.prepare(plan)
  let calls = 0
  await f.run(async () => { calls++ })
  await f.store.run(plan.id, { apply: async () => { throw Object.assign(new Error('unknown'), { code: 'CRABOT_SYSTEM_USER_UNKNOWN' }) } })
  await f.run(async () => { calls++ })
  assert.equal(calls, 0)
  assert.deepEqual(f.store.maintenance().unsettled, [1001, 1002])
})

test('a malformed or unpaired maintenance record is refused without modifying it', options, async t => {
  const f = await fixture(t), plan = await f.plan('start')
  await f.store.prepare(plan)
  fs.unlinkSync(f.store.file(plan.id))
  const file = path.join(f.registry.directory, 'maintenance.json'), before = fs.readFileSync(file)
  await assert.rejects(f.run(async () => assert.fail('must not dispatch')))
  assert.deepEqual(fs.readFileSync(file), before)
})

test('a completed prior-boot fence cannot conceal the private unresolved result', options, async t => {
  const f = await fixture(t), plan = await f.plan('start')
  await f.store.prepare(plan)
  await f.store.run(plan.id, { apply: async () => { throw Object.assign(new Error('unknown'), { code: 'CRABOT_SYSTEM_USER_UNKNOWN' }) } })
  const record = f.store.read(f.store.file(plan.id), true), maintenance = f.store.maintenance()
  record.boot_id = prior;maintenance.boot_id = prior;maintenance.unsettled = []
  f.store.write(f.store.file(plan.id), record, 0o600)
  f.store.write(path.join(f.registry.directory, 'maintenance.json'), maintenance, 0o644)
  await assert.rejects(f.run(async () => assert.fail('must not dispatch')))
})

test('after waiting for the lock, shutdown and changed boot both cancel before dispatch', options, async t => {
  const f = await fixture(t)
  for (const changed of ['shutdown', 'boot']) {
    let closing = false, observedBoot = boot
    const lock = await acquireExistingCliLock(f.registry.directory, 'fixture-admin')
    const active = f.run(async () => assert.fail('must not dispatch'), {
      current: () => { if (closing) throw new Error('shutting down') }, readBootId: () => observedBoot,
    })
    const refused = assert.rejects(active)
    if (changed === 'shutdown') closing = true
    else observedBoot = prior
    releaseCliLock(lock);await refused
  }
})

test('no eligible target does not acquire or rewrite a maintenance lock', options, async t => {
  const f = await fixture(t), lockFile = path.join(f.registry.directory, 'cli.lock'), before = fs.readFileSync(lockFile)
  await f.run(async () => assert.fail('must not dispatch'), { targets: () => [] })
  assert.deepEqual(fs.readFileSync(lockFile), before)
})
