import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { requestSystemExecution, assertManagedSystemController, reconcileManagedCoreState, invokeManagedCore, verifyManagedSystemCoreStartup, assertManagedSystemExecutionReady, observeManagedSystemExecutionProtection, prepareSystemExecutionInstance, recoverSystemExecutionInstance } from '../system-execution-control.mjs'
import { systemMaintenanceAllowsServiceStart } from '../system-context.mjs'

const entry = { uid: 62001, data_dir: '/srv/employee-a' }
const instance_id = createHash('sha256').update(entry.uid + '\0' + entry.data_dir).digest('hex')
const startup_id = 'a0000000-0000-4000-8000-000000000001'
const posix = { skip: process.platform === 'win32' }

test('explicit instance recovery sends only its bound UID and accepts a complete prepared receipt', async () => {
  const calls = [];let closed = 0
  const result = { uid: entry.uid, instance_id, settled: true, prepared: true }
  assert.deepEqual(await recoverSystemExecutionInstance(entry, { open: async () => ({ call: async frame => { calls.push(frame);return result }, close: () => closed++ }) }), result)
  assert.deepEqual(calls, [{ method: 'recover_instance', uid: entry.uid }]);assert.equal(closed, 1)
})

test('confirmed quota return with pending facilities gives user add and does not repeat recovery', async () => {
  let calls = 0, closed = 0
  await assert.rejects(recoverSystemExecutionInstance({ ...entry, user: 'employee' }, { open: async () => ({ call: async () => {
    calls++;return { uid: entry.uid, instance_id, settled: true, prepared: false }
  }, close: () => closed++ }) }), error => {
    assert.equal(error.code, 'CRABOT_SYSTEM_FACILITIES_PENDING')
    assert.match(error.message, /旧额度已归还.*执行设施待复验/)
    assert.match(error.message, /sudo crabot system user add 'employee'/)
    assert.doesNotMatch(error.message, /chmod|systemctl restart/)
    return true
  })
  assert.equal(calls, 1);assert.equal(closed, 1)
})

test('unknown recovery keeps original accounting and points to exact private evidence without replay', async () => {
  let calls = 0
  await assert.rejects(recoverSystemExecutionInstance(entry, { open: async () => ({ call: async () => {
    calls++;throw Object.assign(new Error('private-original-error'), { code: 'OUTCOME_UNKNOWN' })
  }, close: () => {} }) }), error => {
    assert.equal(error.code, 'CRABOT_SYSTEM_SERVICE_UNSETTLED')
    assert.match(error.message, /原账.*保留/);assert.match(error.message, /\/pool-prior-boot-instances\/u62001\.json/)
    assert.match(error.message, /\/prior-boot-instances\/u62001\.json/)
    assert.match(error.message, /超时.*容器.*不能判断额度是否已归还/)
    assert.match(error.message, /journalctl.*user recover.*核对原结果.*执行设施已准备/)
    assert.doesNotMatch(error.message, /private-original-error|chmod|systemctl restart|user add|旧额度已归还/)
    return true
  })
  assert.equal(calls, 1)
})

test('an incomplete or foreign recovery receipt never claims settlement', async () => {
  for (const change of [{ uid: 62002 }, { settled: false }, { prepared: 'true' }, { raw_secret: 'private' }]) {
    await assert.rejects(recoverSystemExecutionInstance(entry, { open: async () => ({
      call: async () => ({ uid: entry.uid, instance_id, settled: true, prepared: true, ...change }), close: () => {},
    }) }), { code: 'CRABOT_SYSTEM_SERVICE_UNSETTLED' })
  }
})

test('administrator provisioning accepts only its exact completed receipt and never sends a startup or payload', async () => {
  const calls = [];let closed = 0
  const result = { uid: entry.uid, instance_id, prepared: true }
  assert.deepEqual(await prepareSystemExecutionInstance(entry, { open: async () => ({ call: async frame => { calls.push(frame);return result }, close: () => closed++ }) }), result)
  assert.deepEqual(calls, [{ method: 'prepare_instance', uid: entry.uid }]);assert.equal(closed, 1)
  for (const change of [{ prepared: false }, { uid: 62002 }, { controller: {} }]) {
    await assert.rejects(prepareSystemExecutionInstance(entry, { open: async () => ({ call: async () => ({ ...result, ...change }), close: () => {} }) }), { code: 'CRABOT_SYSTEM_SERVICE_UNSETTLED' })
  }
})

test('unknown provisioning keeps registration and original intent, with an administrator-specific repair hint', async () => {
  let calls = 0, closed = 0
  await assert.rejects(prepareSystemExecutionInstance(entry, { open: async () => ({ call: async () => {
    calls++;throw Object.assign(new Error('private-prepare-error'), { code: 'OUTCOME_UNKNOWN' })
  }, close: () => closed++ }) }), error => {
    assert.equal(error.code, 'CRABOT_SYSTEM_SERVICE_UNSETTLED')
    assert.match(error.message, /注册.*保留/);assert.match(error.message, /sudo crabot system status/)
    assert.match(error.message, /user add/);assert.match(error.message, /未自动重发/)
    assert.doesNotMatch(error.message, /private-prepare-error|systemctl restart|chmod/)
    return true
  })
  assert.equal(calls, 1);assert.equal(closed, 1)
})

test('status compares the root original controller with actual native identity and the user runtime', () => {
  const controller = { pid: 123, parent: 1, owner: '62001', started: 'original', executable: '/opt/crabot/node' }
  const current = { state: 'running', record: { controller } }, service = { uid: entry.uid, phase: 'running', startup_id, controller, work_settled: true }
  assert.deepEqual(reconcileManagedCoreState(current, service, entry.uid, () => controller), { state: 'running', generation: 'execution:' + startup_id })
  assert.throws(() => reconcileManagedCoreState(current, service, entry.uid, () => ({ ...controller, started: 'replacement' })), { code: 'CRABOT_SYSTEM_INSTANCE_CHANGED' })
  assert.throws(() => reconcileManagedCoreState({ state: 'stopped' }, { ...service, phase: 'idle', startup_id: null, controller: null, work_settled: false }, entry.uid), { code: 'CRABOT_SYSTEM_WORK_UNSETTLED' })
  assert.throws(() => reconcileManagedCoreState(current, { ...service, phase: 'idle', startup_id: null, controller: null, work_settled: false }, entry.uid), { code: 'CRABOT_SYSTEM_INSTANCE_CHANGED' })
})
test('a missing or replaced original controller stays rejected and directs administrators to verify before explicit recovery', () => {
  const controller = { pid: 123, parent: 1, owner: '62001', started: 'original', executable: '/opt/crabot/node' }
  const service = { uid: entry.uid, phase: 'running', startup_id, controller, work_settled: false }
  for (const observed of [null, { ...controller, started: 'replacement' }]) {
    let inspections = 0
    assert.throws(() => reconcileManagedCoreState({ state: 'stopped' }, service, entry.uid, () => { inspections++;return observed }), error => {
      assert.equal(error.code, 'CRABOT_SYSTEM_INSTANCE_CHANGED')
      assert.match(error.message, /sudo crabot system status/)
      assert.match(error.message, /如为重启前未结算实例.*sudo crabot system user recover <user>.*重试/)
      assert.doesNotMatch(error.message, /kill|chmod|systemctl restart/)
      return true
    })
    assert.equal(inspections, 1)
  }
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
test('foreign bindings and unknown mutation outcomes are not success or automatic retries', posix, async () => {
  for (const mode of ['foreign', 'unknown', 'unavailable']) {
    let called = 0, closed = 0
    await assert.rejects(requestSystemExecution(entry, { method: 'start_core' }, { open: async () => ({ call: async () => {
      called++;if (mode === 'foreign') return { instance_id: 'b'.repeat(64) }
      throw Object.assign(new Error('secret backend text'), { code: mode === 'unknown' ? 'OUTCOME_UNKNOWN' : 'SERVICE_UNAVAILABLE' })
    }, close: () => closed++ }) }), error => {
      assert.doesNotMatch(error.message, /secret backend text/)
      if (mode === 'unknown') assert.ok(error.message.includes(entry.data_dir + '/system-control/system-startup.log'))
      return error.code === (mode === 'foreign' ? 'CRABOT_SYSTEM_INSTANCE_CHANGED' : mode === 'unknown' ? 'CRABOT_SYSTEM_SERVICE_UNSETTLED' : 'CRABOT_EXECUTION_UNAVAILABLE')
    })
    assert.equal(called, 1);assert.equal(closed, 1)
  }
})
test('an uncertain Core operation points the administrator to private stage and repair details without replay', async () => {
  let called = 0
  await assert.rejects(requestSystemExecution(entry, { method: 'stop_core', startup_id }, { open: async () => ({
    call: async () => { called++;throw Object.assign(new Error('private backend body'), { code: 'OUTCOME_UNKNOWN' }) }, close: () => {},
  }) }), error => {
    assert.match(error.message, /管理员.*core-diagnostics\.json/)
    assert.match(error.message, /UID 62001/);assert.match(error.message, /阶段.*修复/)
    assert.doesNotMatch(error.message, /private backend body|systemctl restart|chmod/)
    return true
  })
  assert.equal(called, 1)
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
test('controller publication retries only read-only NOT_READY, never starts Core or retries unknown transport', posix, async t => {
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

test('business readiness requires a fresh ready result for the original Core runtime, and closes every channel', async () => {
  const original = { owner: { instance_id, runtime_id: 'd'.repeat(64) }, state: 'not_ready' }
  const valid = { owner: { ...original.owner }, state: 'ready', reason_codes: [] }
  for (const result of [valid, { ...valid, state: 'not_ready' }, { ...valid, state: 'unknown' },
    { ...valid, owner: { ...valid.owner, runtime_id: 'e'.repeat(64) } },
    { ...valid, owner: { ...valid.owner, instance_id: 'b'.repeat(64) } },
    { ...valid, reason_codes: ['BACKEND_UNAVAILABLE'] }, { ...valid, reason_codes: undefined }]) {
    let calls = 0, closed = 0
    const pending = assertManagedSystemExecutionReady(process.cwd(), original, { entry, open: async () => ({
      call: async request => { calls++;assert.deepEqual(request, { method: 'get_status' });return result },close: () => closed++,
    }) })
    if (result === valid) await pending
    else await assert.rejects(pending, { code: 'CRABOT_EXECUTION_UNAVAILABLE' })
    assert.equal(calls, 1);assert.equal(closed, 1)
  }
})

test('business readiness does not replay or retry a failed root query and does not reveal backend text', async () => {
  let calls = 0, closed = 0
  await assert.rejects(assertManagedSystemExecutionReady(process.cwd(), { owner: { instance_id, runtime_id: 'd'.repeat(64) } }, {
    entry, open: async () => ({ call: async () => { calls++;throw new Error('backend-secret') },close: () => closed++ }),
  }), error => error.code === 'CRABOT_EXECUTION_UNAVAILABLE' && !error.message.includes('backend-secret'))
  assert.equal(calls, 1);assert.equal(closed, 1)
})

test('observation reports the original own failure and keeps foreign or missing facts unknown', async () => {
  const original = { owner: { instance_id, runtime_id: 'd'.repeat(64) } }
  const valid = { owner: { ...original.owner }, state: 'not_ready', reason_codes: ['PRIOR_RUNTIME_UNSETTLED'], secret: 'fixture-private' }
  const results = [valid, { ...valid, owner: { ...valid.owner, runtime_id: 'e'.repeat(64) } },
    { ...valid, reason_codes: ['fixture-unrecognized'] }, undefined]
  for (const result of results) {
    let closed = 0
    const observation = await observeManagedSystemExecutionProtection(process.cwd(), original, { entry, open: async () => ({
      call: async frame => {
        assert.deepEqual(frame, { method: 'get_status' })
        if (!result) throw new Error('fixture-private')
        return result
      },
      close: () => { closed++ },
    }) })
    assert.equal(closed, 1)
    assert.deepEqual(Object.keys(observation).sort(), ['core_version', 'deployment_mode', 'observed_at', 'reason_codes', 'state'])
    assert.equal(observation.deployment_mode, 'system')
    assert.equal(observation.state, result === valid ? 'not_ready' : 'unknown')
    assert.deepEqual(observation.reason_codes, result === valid ? ['PRIOR_RUNTIME_UNSETTLED'] : [])
    assert.equal(new Date(observation.observed_at).toISOString(), observation.observed_at)
  }
})

test('bursts of fresh Core readiness checks leave a bounded number of spaced Root queries', async () => {
  const original = { owner: { instance_id, runtime_id: 'd'.repeat(64) } }
  const started = []
  let closed = 0
  const open = async () => ({
    call: async frame => {
      assert.deepEqual(frame, { method: 'get_status' })
      started.push(performance.now())
      return { owner: { ...original.owner }, state: 'ready', reason_codes: [] }
    },
    close: () => { closed++ },
  })
  const results = await Promise.allSettled(
    Array.from({ length: 8 }, () => assertManagedSystemExecutionReady(process.cwd(), original, { entry, open })),
  )
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 4)
  for (const result of results.filter(result => result.status === 'rejected')) assert.equal(result.reason.reason_code, 'CAPACITY_WAIT')
  assert.equal(closed, 4)
  assert.equal(started.length, 4)
  assert.ok(started.slice(1).every((time, index) => time - started[index] >= 180))
})

for (const [code, message] of [
  ['CAPACITY_WAIT', /可分配的资源不足/],
  ['NOT_READY', /必要保护尚未就绪/],
  ['INVALID_REQUEST', /发行.*版本/],
  ['SERVICE_UNAVAILABLE', /原因尚未确定/],
]) {
  test(`management ${code} reports a matching repair direction without replay or raw backend output`, async () => {
    let calls = 0, closed = 0
    await assert.rejects(requestSystemExecution(entry, { method: 'start_core' }, { open: async () => ({
      call: async () => { calls++;throw Object.assign(new Error('api-key=private-backend'), { code }) },
      close: () => closed++,
    }) }), error => {
      assert.equal(error.code, 'CRABOT_EXECUTION_UNAVAILABLE')
      assert.equal(error.reason_code, code)
      assert.match(error.message, message)
      assert.match(error.message, /管理员/)
      assert.match(error.message, /核验|检查/)
      assert.doesNotMatch(error.message, /private-backend|sudo chmod|chmod -R|systemctl restart/)
      if (code === 'CAPACITY_WAIT') {
        assert.match(error.message, /查看自己的任务.*等资源释放后.*重试原命令/)
        assert.match(error.message, /管理员检查.*资源上限.*尚未确认退出.*保持执行保护开启/)
        assert.doesNotMatch(error.message, /服务尚未就绪|服务损坏|已停止|自动重试/)
      }
      if (code === 'NOT_READY') assert.match(error.message, /sudo crabot system status/)
      if (code === 'SERVICE_UNAVAILABLE') {
        assert.match(error.message, /systemctl status crabot-execution\.service --no-pager/)
        assert.match(error.message, /journalctl -u crabot-execution\.service -n 80 --no-pager/)
        assert.match(error.message, /不证明.*停止/)
      }
      return true
    })
    assert.equal(calls, 1);assert.equal(closed, 1)
  })
}

test('unknown error codes and terminal control characters cannot enter management diagnostics', posix, async () => {
  const code = 'secret-token\u001b[2J\nrestart-everything'
  await assert.rejects(requestSystemExecution(entry, { method: 'start_core' }, { open: async () => ({
    call: async () => { throw Object.assign(new Error('secret response'), { code }) },close: () => {},
  }) }), error => {
    assert.equal(error.reason_code, 'SERVICE_UNAVAILABLE')
    assert.doesNotMatch(error.message, /secret|restart-everything|\u001b/)
    return true
  })
  const unusual = { ...entry, data_dir: '/srv/a\n\u001b[2J' }
  await assert.rejects(requestSystemExecution(unusual, { method: 'start_core' }, { open: async () => ({
    call: async () => { throw Object.assign(new Error('secret response'), { code: 'OUTCOME_UNKNOWN' }) },close: () => {},
  }) }), error => {
    assert.equal(error.code, 'CRABOT_SYSTEM_SERVICE_UNSETTLED')
    assert.ok(error.message.includes(JSON.stringify(unusual.data_dir + '/system-control/system-startup.log')))
    assert.doesNotMatch(error.message, /\u001b|secret response/)
    assert.match(error.message, /不.*重放|不要重复/)
    return true
  })
})

test('diagnostic paths escape DEL and C1 terminal controls as well as JSON control characters', posix, async () => {
  const unusual = { ...entry, data_dir: '/srv/a\u007f\u009b31m' }
  await assert.rejects(requestSystemExecution(unusual, { method: 'start_core' }, { open: async () => ({
    call: async () => { throw Object.assign(new Error('secret response'), { code: 'OUTCOME_UNKNOWN' }) },close: () => {},
  }) }), error => {
    assert.ok(error.message.includes('"/srv/a\\u007f\\u009b31m/system-control/system-startup.log"'))
    assert.doesNotMatch(error.message, /[\u007f-\u009f]/)
    return true
  })
})

for (const code of ['UNAUTHORIZED', 'STALE_INSTANCE']) {
  test(`${code} retains identity rejection and provides targeted verification rather than privilege escalation`, async () => {
    await assert.rejects(requestSystemExecution(entry, { method: 'stop_core', startup_id }, { open: async () => ({
      call: async () => { throw Object.assign(new Error('private identity'), { code }) },close: () => {},
    }) }), error => {
      assert.equal(error.code, 'CRABOT_SYSTEM_INSTANCE_CHANGED')
      assert.match(error.message, /管理员.*注册.*运行代/)
      assert.match(error.message, /未操作替换实例/)
      assert.doesNotMatch(error.message, /private identity|chmod|sudo/)
      return true
    })
  })
}
