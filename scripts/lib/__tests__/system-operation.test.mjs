import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { SystemRegistry } from '../system-registry.mjs'
import { SystemOperationStore } from '../system-operation.mjs'
import { planSystemUpgrade } from '../system-upgrade.mjs'
import { planSystemBatch } from '../system-batch.mjs'

const options = { skip: process.platform === 'win32' }
async function fixture(t) {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'crabot-system-job-')))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const registry = new SystemRegistry({ directory: path.join(parent, 'system'), ownerUid: process.getuid(),
    accountLookup: user => ({ user, uid: user === 'alice' ? 1001 : 1002, gid: 1001, home: '/home/' + user }) })
  await registry.update(() => [], { create: true })
  await registry.register('alice'); await registry.register('bob')
  const store = new SystemOperationStore(registry)
  const plan = await planSystemBatch('start', registry.read(), () => ({ state: 'stopped', generation: null }))
  return { store, registry, plan }
}
test('batch intent is private and fixed; an active job excludes other deployment actions', options, async t => {
  const { store, plan } = await fixture(t)
  await store.prepare(plan)
  assert.equal(fs.statSync(store.file(plan.id)).mode & 0o777, 0o600)
  assert.equal(store.maintenance().phase, 'prepared')
  await assert.rejects(store.prepare({ ...plan, id: '11111111-1111-1111-1111-111111111111' }), { code: 'CRABOT_SYSTEM_BUSY' })
  assert.throws(() => store.file('../outside'))
})
test('completion is durable and cannot be dispatched again', options, async t => {
  const { store, plan } = await fixture(t)
  await store.prepare(plan)
  let calls = 0
  const result = await store.run(plan.id, { apply: async () => { calls++; return { state: 'started' } } })
  assert.equal(calls, 2); assert.equal(result.exit_code, 0); assert.equal(store.maintenance().phase, 'completed')
  assert.equal(store.read(store.file(plan.id), true).progress.results.length, 2)
  await assert.rejects(store.run(plan.id, { apply: () => assert.fail('must never replay') }), { code: 'CRABOT_SYSTEM_OPERATION_INTERRUPTED' })
  store.assertIdle()
})
test('coordinator failure before dispatch retains protected running intent and refuses replay', options, async t => {
  const { store, plan } = await fixture(t)
  await store.prepare(plan)
  const original = store.write.bind(store)
  let writes = 0
  store.write = (...args) => { if (++writes === 4) throw new Error('disk full before dispatch'); return original(...args) }
  await assert.rejects(store.run(plan.id, { apply: () => assert.fail('must not dispatch') }), /disk full/)
  store.write = original
  assert.equal(store.read(store.file(plan.id), true).phase, 'running')
  await assert.rejects(store.run(plan.id, { apply: () => assert.fail() }), { code: 'CRABOT_SYSTEM_OPERATION_INTERRUPTED' })
  assert.throws(() => store.assertIdle(), { code: 'CRABOT_SYSTEM_BUSY' })
})
test('unknown user keeps its protection even when independently safe users finish', options, async t => {
  const { store, plan } = await fixture(t)
  await store.prepare(plan)
  const result = await store.run(plan.id, { apply: entry => entry.user === 'alice'
    ? Promise.reject(Object.assign(new Error('UID helper lost'), { code: 'CRABOT_SYSTEM_USER_UNKNOWN' })) : { state: 'started' } })
  assert.equal(result.exit_code, 1); assert.deepEqual(store.maintenance().unsettled, [1001])
  assert.deepEqual(result.results.map(row => row.state), ['unknown', 'started'])
  assert.throws(() => store.assertIdle(), { code: 'CRABOT_SYSTEM_BUSY' })
})
test('changed administrator binding after preview is rejected before a job is created', options, async t => {
  const { store, registry, plan } = await fixture(t)
  await registry.update(entries => entries.map(entry => ({ ...entry, autostart: true })))
  await assert.rejects(store.prepare(plan), { code: 'CRABOT_SYSTEM_INSTANCE_CHANGED' })
  assert.equal(store.maintenance(), null)
})


test('shared update persists its distinct stages and excludes omitted or newly registered users', options, async t => {
  const { store, registry } = await fixture(t)
  const instances = registry.read().map(entry => ({ entry, observation: { state: 'stopped', generation: null } }))
  const plan = planSystemUpgrade({ installRoot: '/opt/crabot', source: { id: 'a'.repeat(64), version: '1.2.3' },
    target: { id: 'b'.repeat(64), version: '1.2.4' }, instances })
  await assert.rejects(store.prepare({ ...plan, instances: instances.slice(0, 1) }), { code: 'CRABOT_SYSTEM_INSTANCE_CHANGED' })
  await store.prepare(plan)
  assert.equal(store.maintenance().operation, 'upgrade')
  let selected = plan.source.id
  const result = await store.run(plan.id, { upgrade: {
    snapshot: async () => ({ system_operation_id: plan.id }), select: async () => { selected = plan.target.id },
    selected: async () => selected, migrate: async () => {}, observe: async () => ({ state: 'stopped' }),
    stop: () => assert.fail('originally stopped'), startSource: () => assert.fail(), startTarget: () => assert.fail(),
  } })
  assert.equal(result.exit_code, 0); assert.equal(store.maintenance().phase, 'completed')
  assert.equal(store.read(store.file(plan.id), true).progress.stage, 'migration_completed')
  store.assertIdle()
  await assert.rejects(store.run(plan.id, { upgrade: {} }), { code: 'CRABOT_SYSTEM_OPERATION_INTERRUPTED' })
})


test('a failed source restart after protected snapshots remains fenced until observed, without replay', options, async t => {
  const { store, registry } = await fixture(t)
  const stopped = { state: 'stopped', generation: null }
  const instances = registry.read().map(entry => ({ entry, observation: entry.uid === 1001
    ? { state: 'running', generation: 'original' } : stopped }))
  const plan = planSystemUpgrade({ installRoot: '/opt/crabot', source: { id: 'a'.repeat(64), version: '1.2.3' },
    target: { id: 'b'.repeat(64), version: '1.2.4' }, instances,
    executionHandoff: { source_profile_sha256: 'c'.repeat(64), target_profile_sha256: 'd'.repeat(64) } })
  let alice = stopped
  const starts = [], stops = [], snapshots = []
  const upgrade = {
    selected: () => plan.source.id,
    handoff: {
      checkSource: () => {},
      checkSnapshots: () => { throw new Error('source backend changed before handoff') },
    },
    stop: entry => { stops.push(entry.uid); return stopped },
    snapshot: entry => { snapshots.push(entry.uid); return { system_operation_id: plan.id } },
    cancelSnapshot: (_, id) => assert.equal(id, plan.id),
    observe: entry => entry.uid === 1001 ? alice : stopped,
    startSource: entry => {
      starts.push(entry.uid)
      alice = { state: 'running', generation: 'replacement', core_id: plan.source.id, ready: false }
      throw new Error('required modules not ready')
    },
  }
  await store.prepare(plan)
  const failed = await store.run(plan.id, { upgrade })
  assert.equal(failed.phase, 'completed')
  assert.equal(failed.error.message, 'source backend changed before handoff')
  assert.deepEqual(failed.results.map(row => row.state), ['unknown', 'kept_stopped'])
  assert.ok(failed.results.every(row => !row.migration_dispatched))
  assert.deepEqual(store.maintenance().unsettled, [1001])
  const cancel = async () => {
    const record = await store.prepareRecovery(plan.id, 'cancel', { checkCoordinator: async () => {} })
    return store.runRecovery(plan.id, record.recovery.id, upgrade)
  }
  await cancel()
  assert.deepEqual(store.maintenance().unsettled, [1001])
  assert.throws(() => store.assertIdle(), { code: 'CRABOT_SYSTEM_BUSY' })
  alice = stopped
  const settled = await cancel()
  assert.equal(settled.exit_code, 1)
  assert.deepEqual(settled.results.map(row => row.state), ['kept_stopped', 'kept_stopped'])
  assert.equal(settled.results[0].original_action_unknown, true)
  assert.deepEqual(store.maintenance().unsettled, [])
  store.assertIdle()
  assert.deepEqual(stops, [1001])
  assert.deepEqual(snapshots, [1001, 1002])
  assert.deepEqual(starts, [1001])
})

test('private completion without the public fence update cannot be reported as success', options, async t => {
  const { store, plan } = await fixture(t); await store.prepare(plan)
  const write = store.write.bind(store)
  store.write = (file, record, mode) => {
    if (file.endsWith('/maintenance.json') && record.phase === 'completed') throw new Error('public journal fsync failed')
    return write(file, record, mode)
  }
  await assert.rejects(store.run(plan.id, { apply: async () => ({ state: 'started' }) }), /public journal/)
  store.write = write
  assert.equal(store.read(store.file(plan.id), true).phase, 'completed')
  assert.equal(store.maintenance().phase, 'running')
  assert.throws(() => store.completion(plan.id), { code: 'CRABOT_SYSTEM_JOURNAL_FAILED' })
  assert.throws(() => store.assertIdle(), { code: 'CRABOT_SYSTEM_BUSY' })
})

test('an older source plan gains its target-verified protection binding before any user or service action', options, async t => {
  const { store, registry } = await fixture(t)
  const executionHandoff = { source_profile_sha256: 'c'.repeat(64), target_profile_sha256: 'd'.repeat(64) }
  const source = { id: 'a'.repeat(64), version: '1.2.3' }, target = { id: 'b'.repeat(64), version: '1.2.4' }
  const plan = planSystemUpgrade({ installRoot: '/opt/crabot', source, target,
    instances: registry.read().map(entry => ({ entry, observation: { state: 'stopped' } })) })
  await store.prepare(plan)
  let selected = source.id
  const calls = []
  const result = await store.run(plan.id, { upgrade: original => {
    assert.equal(original.execution_handoff, undefined)
    assert.equal(store.maintenance().phase, 'prepared')
    return {
      executionHandoff,
      handoff: {
        checkSource: () => assert.deepEqual(store.read(store.file(plan.id), true).plan.execution_handoff, executionHandoff),
        checkSnapshots: async () => ({}), stopSource: async () => calls.push('source-exit'), confirmSourceStopped: async () => {},
        prepareTarget: async () => calls.push('prepare-target'), startTargetControl: async () => {}, confirmTarget: async () => {},
      },
      snapshot: async () => ({ system_operation_id: plan.id }),
      selected: async () => selected,
      select: async () => { selected = target.id },
      migrate: async () => calls.push('migrate'),
      observe: async () => ({ state: 'stopped' }),
    }
  } })
  assert.deepEqual(calls, ['source-exit', 'prepare-target', 'migrate', 'migrate'])
  assert.equal(result.exit_code, 0)
  assert.equal(result.platform_handoff, 'platform_target_ready')
})

test('recovery cannot take over a still-active coordinator or its descendants', options, async t => {
  const { store, plan } = await fixture(t); await store.prepare(plan)
  await assert.rejects(store.prepareRecovery(plan.id, 'cancel', { checkCoordinator: () => { throw new Error('migration child is still alive') } }), /child is still alive/)
  assert.equal(store.read(store.file(plan.id), true).phase, 'prepared'); assert.equal(store.maintenance().phase, 'prepared')
})
test('recovery checkpoints are private; late original or superseded recovery coordinators cannot dispatch', options, async t => {
  const { store, plan } = await fixture(t); await store.prepare(plan)
  const first = await store.prepareRecovery(plan.id, 'cancel', { checkCoordinator: async () => {} })
  const checkpoint = path.join(store.directory, 'jobs', first.recovery.id + '.checkpoint.json')
  assert.equal(fs.statSync(checkpoint).mode & 0o777, 0o600)
  assert.equal(store.read(checkpoint, true).previous.phase, 'prepared')
  await assert.rejects(store.run(plan.id, { apply: () => assert.fail() }), { code: 'CRABOT_SYSTEM_OPERATION_INTERRUPTED' })
  const second = await store.prepareRecovery(plan.id, 'cancel', { checkCoordinator: async () => {} })
  assert.notEqual(second.recovery.id, first.recovery.id)
  await assert.rejects(store.runRecovery(plan.id, first.recovery.id, { apply: () => assert.fail() }), { code: 'CRABOT_SYSTEM_OPERATION_INTERRUPTED' })
  const result = await store.runRecovery(plan.id, second.recovery.id, { observe: async () => ({ state: 'stopped' }), apply: () => assert.fail() })
  assert.equal(result.exit_code, 1); assert.equal(store.maintenance().phase, 'completed'); store.assertIdle()
  await assert.rejects(store.runRecovery(plan.id, second.recovery.id, {}), { code: 'CRABOT_SYSTEM_OPERATION_INTERRUPTED' })
})
test('fresh batch observations can release settled unknown actions without dispatching them again', options, async t => {
  const { store, plan } = await fixture(t); await store.prepare(plan)
  await store.run(plan.id, { apply: async entry => {
    if (entry.uid === 1001) throw Object.assign(new Error('lost helper reply'), { code: 'CRABOT_SYSTEM_USER_UNKNOWN' })
    return { state: 'started' }
  } })
  assert.deepEqual(store.maintenance().unsettled, [1001])
  const recovery = await store.prepareRecovery(plan.id, 'continue', { checkCoordinator: async () => {} })
  const result = await store.runRecovery(plan.id, recovery.recovery.id, { observe: async () => ({ state: 'stopped' }), apply: () => assert.fail('never replay an issued action') })
  assert.equal(result.results[0].original_action_unknown, true); assert.equal(result.exit_code, 1)
  assert.deepEqual(store.maintenance().unsettled, []); store.assertIdle()
})
test('already settled jobs need no recovery and do not alter current data or services', options, async t => {
  const { store, plan } = await fixture(t); await store.prepare(plan)
  await store.run(plan.id, { apply: async () => ({ state: 'started' }) })
  assert.equal(await store.prepareRecovery(plan.id, 'continue', { checkCoordinator: async () => {} }), null)
})
