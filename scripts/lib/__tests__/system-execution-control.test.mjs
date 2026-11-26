import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { requestSystemExecution, assertManagedSystemController, reconcileManagedCoreState, invokeManagedCore, verifyManagedSystemCoreStartup } from '../system-execution-control.mjs'
import { systemMaintenanceAllowsServiceStart } from '../system-context.mjs'

const entry = { uid: 62001, data_dir: '/srv/employee-a' }
const instance_id = createHash('sha256').update(entry.uid + '\0' + entry.data_dir).digest('hex')
const startup_id = 'a0000000-0000-4000-8000-000000000001'

test('status compares the root original controller with actual native identity and the user runtime', () => {
  const controller = { pid: 123, parent: 1, owner: '62001', started: 'original', executable: '/opt/crabot/node' }
  const current = { state: 'running', record: { controller } }, service = { uid: entry.uid, phase: 'running', startup_id, controller, work_settled: true }
  assert.deepEqual(reconcileManagedCoreState(current, service, entry.uid, () => controller), { state: 'running', generation: 'execution:' + startup_id })
  assert.throws(() => reconcileManagedCoreState(current, service, entry.uid, () => ({ ...controller, started: 'replacement' })), { code: 'CRABOT_SYSTEM_INSTANCE_CHANGED' })
  assert.throws(() => reconcileManagedCoreState({ state: 'stopped' }, { ...service, phase: 'idle', startup_id: null, controller: null, work_settled: false }, entry.uid), { code: 'CRABOT_SYSTEM_WORK_UNSETTLED' })
})
test('the CLI adapter stops only its previewed root startup, without systemctl or host commands', async () => {
  const requests = [], request = async (_, frame) => { requests.push(frame);return { uid: entry.uid, phase: 'running', startup_id } }
  await assert.rejects(invokeManagedCore(entry, ['stop', 'crabot.service'], { generation: 'execution:replacement' }, { request }), { code: 'CRABOT_SYSTEM_INSTANCE_CHANGED' })
  assert.deepEqual(requests, [{ method: 'get_core' }]);requests.length = 0
  await invokeManagedCore(entry, ['stop', 'crabot.service'], { generation: 'execution:' + startup_id }, { request })
  assert.deepEqual(requests, [{ method: 'get_core' }, { method: 'stop_core', startup_id }])
  await assert.rejects(invokeManagedCore(entry, ['start', '/bin/sh'], undefined, { request }), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
})

test('management requests use the bound UID and close the authenticated channel', async () => {
  let closed = 0
  const result = await requestSystemExecution(entry, { method: 'get_core', uid: 62002 }, { open: async () => ({
    call: async request => { assert.deepEqual(request, { method: 'get_core', uid: 62001 });return { instance_id } }, close: () => closed++,
  }) })
  assert.deepEqual(result, { instance_id });assert.equal(closed, 1)
})
test('foreign bindings and unknown mutation outcomes are not success or automatic retries', async () => {
  for (const mode of ['foreign', 'unknown', 'unavailable']) {
    let called = 0, closed = 0
    await assert.rejects(requestSystemExecution(entry, { method: 'start_core' }, { open: async () => ({ call: async () => {
      called++;if (mode === 'foreign') return { instance_id: 'b'.repeat(64) }
      throw Object.assign(new Error('secret backend text'), { code: mode === 'unknown' ? 'OUTCOME_UNKNOWN' : 'SERVICE_UNAVAILABLE' })
    }, close: () => closed++ }) }), error => {
      assert.doesNotMatch(error.message, /secret backend text/)
      return error.code === (mode === 'foreign' ? 'CRABOT_SYSTEM_INSTANCE_CHANGED' : mode === 'unknown' ? 'CRABOT_SYSTEM_SERVICE_UNSETTLED' : 'CRABOT_EXECUTION_UNAVAILABLE')
    })
    assert.equal(called, 1);assert.equal(closed, 1)
  }
})
test('a root-verified controller proof binds maintenance to this UID and current deployment', () => {
  const record = { schema_version: 1, phase: 'running', operation: 'upgrade', current_uid: entry.uid, boot_id: 'boot', allow_start: { uid: entry.uid, core_id: 'c'.repeat(64) } }
  const context = { entry, coreId: 'c'.repeat(64), bootId: 'boot', cgroup: '0::/crabot.slice/unique.service', managedController: { verified: true, instance_id, startup_id } }
  assert.equal(systemMaintenanceAllowsServiceStart(record, context), true)
  for (const change of [{ managedController: undefined }, { managedController: { ...context.managedController, instance_id: 'b'.repeat(64) } },
    { coreId: 'd'.repeat(64) }, { bootId: 'old' }, { entry: { ...entry, uid: 62002 } }]) {
    assert.equal(systemMaintenanceAllowsServiceStart(record, { ...context, ...change }), false)
  }
})
test('controller publication retries only read-only NOT_READY, never starts Core or retries unknown transport', async t => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });t.after(() => Object.defineProperty(process, 'platform', original))
  let calls = 0, closed = 0
  const proof = await assertManagedSystemController(entry, { waitMs: 2000, open: async options => {
    assert.ok(options.requestMs > 0 && options.requestMs <= 1000)
    return { call: async request => {
      assert.deepEqual(request, { method: 'check_controller', uid: entry.uid })
      if (++calls === 1) throw Object.assign(new Error('not published'), { code: 'NOT_READY' })
      return { verified: true, instance_id, startup_id }
    }, close: () => closed++ }
  } })
  assert.equal(proof.startup_id, startup_id);assert.equal(calls, 2);assert.equal(closed, 2)
  calls = 0
  await assert.rejects(assertManagedSystemController(entry, { open: async () => ({ call: async () => {
    calls++;throw Object.assign(new Error('secret'), { code: 'SERVICE_UNAVAILABLE' })
  }, close: () => {} }) }), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
  assert.equal(calls, 1)
})

test('direct MM checks its own root-authorized birth, independently of controller proof or data/PID files', async t => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });t.after(() => Object.defineProperty(process, 'platform', original))
  let calls = 0, closed = 0
  const proof = await verifyManagedSystemCoreStartup(process.cwd(), { required: true, entry, open: async () => ({
    call: async frame => { calls++;assert.deepEqual(frame, { method: 'get_status' });return { owner: { instance_id, runtime_id: 'd'.repeat(64) }, state: 'not_ready' } },
    close: () => closed++,
  }) })
  assert.equal(proof.owner.instance_id, instance_id);assert.equal(proof.state, 'not_ready');assert.equal(calls, 1);assert.equal(closed, 1)
  await assert.rejects(verifyManagedSystemCoreStartup(process.cwd(), { required: true, entry, open: async () => ({
    call: async () => ({ owner: { instance_id: 'b'.repeat(64), runtime_id: 'd'.repeat(64) }, state: 'ready' }),close: () => {},
  }) }), { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
})
