import test from 'node:test'
import assert from 'node:assert/strict'
import { readSystemControllerExitDiagnostics, querySystemControllerJournal } from '../system-controller-diagnostics.mjs'

const boot = 'a0000000-0000-4000-8000-000000000001', startup = 'b0000000-0000-4000-8000-000000000001'
const unit = 'crabot-core-' + startup.replaceAll('-', '') + '.service'
const startedId = '39f53479d3a045ac8e11786248231fbf', exitedId = '98e322203f7a4ed290d09fe03c09fe15'
const at = Date.parse('2026-12-09T00:00:03.000Z')
function fixture(status = 90) {
  const observation = { entry: { uid: 1001 }, status: { state: 'starting', generation: 'execution:' + startup } }
  const saved = { at: new Date(at).toISOString(), diagnostic: { operation: 'start_core', uid: 1001, startup_id: startup,
    phase: 'starting', stage: 'observe_controller', reason: 'DEADLINE_EXCEEDED' }, repair: 'old unchanged private format' }
  const identity = { _PID: '1', _UID: '0', _TRANSPORT: 'journal', _BOOT_ID: boot.replaceAll('-', ''), UNIT: unit, INVOCATION_ID: 'a'.repeat(32) }
  const rows = [{ ...identity, MESSAGE_ID: startedId, __MONOTONIC_TIMESTAMP: '1000', __REALTIME_TIMESTAMP: String(at * 1000 - 2000000) },
    { ...identity, MESSAGE_ID: exitedId, __MONOTONIC_TIMESTAMP: '2000', __REALTIME_TIMESTAMP: String(at * 1000 - 1000000),
      EXIT_CODE: 'exited', EXIT_STATUS: String(status) }]
  const calls = []
  const options = { assertAdmin() {}, readBootId: () => boot, readDiagnostic: uid => { assert.equal(uid, 1001);return saved },
    readJournal: async (id, units) => { calls.push({ id, units });return rows.map(row => JSON.stringify(row)).join('\n') } }
  const read = () => readSystemControllerExitDiagnostics([observation], options)
  return { observation, saved, rows, options, calls, read }
}

for (const [status, pattern] of [[90, /数据目录不存在/], [91, /未通过本人私有目录核验/], [64, /具体失败项尚无证据/], [1, /具体失败项尚无证据/]]) {
  test('only a paired PID 1 exit describes status ' + status, async () => {
    const f = fixture(status), before = structuredClone(f.saved), results = await f.read()
    assert.equal(results.length, 1);assert.equal(results[0].uid, 1001)
    assert.match(results[0].message, pattern);assert.match(results[0].message, /sudo crabot system status/)
    assert.deepEqual(f.calls, [{ id: boot, units: [unit] }])
    assert.deepEqual(f.saved, before)
  })
}

test('a verified signal exit never implies the data-root reason', async () => {
  const f = fixture(9);f.rows[1].EXIT_CODE = 'killed'
  const [result] = await f.read()
  assert.match(result.message, /信号 9/);assert.match(result.message, /具体检查项尚无证据/)
  assert.doesNotMatch(result.message, /数据目录不存在|未通过本人私有/)
})

const rejectedEvents = {
  'another PID': f => { f.rows[1]._PID = '42' },
  'another UID': f => { f.rows[1]._UID = '1001' },
  'stdout transport': f => { f.rows[1]._TRANSPORT = 'stdout' },
  'different boot': f => { f.rows[1]._BOOT_ID = '0'.repeat(32) },
  'different unit': f => { f.rows[1].UNIT = 'crabot-core-' + 'f'.repeat(32) + '.service' },
  'different invocation': f => { f.rows[1].INVOCATION_ID = 'b'.repeat(32) },
  'missing invocation': f => { delete f.rows[1].INVOCATION_ID },
  'duplicate start': f => { f.rows.push({ ...f.rows[0] }) },
  'duplicate exit': f => { f.rows.push({ ...f.rows[1] }) },
  'no original start': f => { f.rows.shift() },
  'exit before start': f => { f.rows[1].__MONOTONIC_TIMESTAMP = '500' },
  'exit after Root failure': f => { f.rows[1].__REALTIME_TIMESTAMP = String(at * 1000 + 1) },
  'unparseable time': f => { f.rows[1].__REALTIME_TIMESTAMP = 'private exception' },
  'multivalued field': f => { f.rows[1].EXIT_STATUS = ['90', '91'] },
  'invalid numeric status': f => { f.rows[1].EXIT_STATUS = '90 injected' },
  'unknown exit form': f => { f.rows[1].EXIT_CODE = 'unknown' },
}
for (const [name, change] of Object.entries(rejectedEvents)) test('unverified exit remains unknown: ' + name, async () => {
  const f = fixture();change(f)
  assert.deepEqual(await f.read(), [])
})

const rejectedSources = {
  'different UID': f => { f.saved.diagnostic.uid = 1002 },
  'different original startup': f => { f.saved.diagnostic.startup_id = 'f0000000-0000-4000-8000-000000000001' },
  'stop operation': f => { f.saved.diagnostic.operation = 'stop_core' },
  'running diagnostic': f => { f.saved.diagnostic.phase = 'running' },
  'later phase': f => { f.saved.diagnostic.stage = 'observe_stopped' },
  'invalid Root time': f => { f.saved.at = 'unknown' },
  'current generation changed': f => { f.observation.status.generation = 'execution:f0000000-0000-4000-8000-000000000001' },
  'current state running': f => { f.observation.status.state = 'running' },
}
for (const [name, change] of Object.entries(rejectedSources)) test('unmatched private source does not query the journal: ' + name, async () => {
  const f = fixture();change(f)
  assert.deepEqual(await f.read(), []);assert.deepEqual(f.calls, [])
})

test('a malformed or timed-out shared query cannot expose its error body', async () => {
  const f = fixture()
  for (const readJournal of [async () => { throw new Error('private key and argv') }, async () => '{private malformed',
    async () => '界'.repeat(90000), async () => '{}\n'.repeat(201)]) {
    assert.deepEqual(await readSystemControllerExitDiagnostics([f.observation], { ...f.options, readJournal }), [])
  }
})

test('changed boot or administrator identity during the read discards the result', async () => {
  const f = fixture()
  let count = 0
  assert.deepEqual(await readSystemControllerExitDiagnostics([f.observation], { ...f.options,
    readBootId: () => ++count === 1 ? boot : 'c0000000-0000-4000-8000-000000000001' }), [])
  count = 0
  assert.deepEqual(await readSystemControllerExitDiagnostics([f.observation], { ...f.options,
    assertAdmin: () => { if (++count > 1) throw new Error('identity changed') } }), [])
})

test('many candidates share exactly one bounded metadata query', async () => {
  const f = fixture(), otherId = 'b0000000-0000-4000-8000-000000000002', otherUnit = 'crabot-core-' + otherId.replaceAll('-', '') + '.service'
  const other = { entry: { uid: 1002 }, status: { state: 'starting', generation: 'execution:' + otherId } }
  f.rows.push(...f.rows.map(row => ({ ...row, UNIT: otherUnit, INVOCATION_ID: 'b'.repeat(32), ...(row.EXIT_STATUS ? { EXIT_STATUS: '91' } : {}) })))
  const results = await readSystemControllerExitDiagnostics([f.observation, other], { ...f.options,
    readDiagnostic: uid => uid === 1001 ? f.saved : { ...f.saved, diagnostic: { ...f.saved.diagnostic, uid, startup_id: otherId } } })
  assert.deepEqual(results.map(row => row.uid), [1001, 1002]);assert.equal(f.calls.length, 1)
  assert.deepEqual(f.calls[0].units, [unit, otherUnit])
})

test('candidate overflow or repeated identity never broadens the query', async () => {
  const f = fixture()
  assert.deepEqual(await readSystemControllerExitDiagnostics(Array(101).fill(f.observation), f.options), [])
  assert.deepEqual(await readSystemControllerExitDiagnostics([f.observation, f.observation], f.options), [])
  assert.deepEqual(f.calls, [])
})

test('the actual reader selects only metadata and a fixed short-lived system journal command', async () => {
  let count = 0
  await querySystemControllerJournal(boot, [unit], async (program, argv, options) => {
    count++;assert.equal(program, '/usr/bin/journalctl');assert.equal(options.timeout, 2000)
    assert.equal(options.maxBuffer, 262144);assert.equal(options.killSignal, 'SIGKILL');assert.equal(options.cwd, '/')
    assert.deepEqual(Object.keys(options.env).sort(), ['LANG', 'PATH', 'SYSTEMD_COLORS', 'SYSTEMD_PAGER'])
    assert.ok(argv.includes('_PID=1') && argv.includes('_UID=0') && argv.includes('_TRANSPORT=journal'))
    assert.ok(argv.includes('UNIT=' + unit) && argv.includes('--boot=' + boot.replaceAll('-', '')))
    const fields = argv.find(value => value.startsWith('--output-fields=')).split('=')[1].split(',')
    for (const forbidden of ['MESSAGE', 'COMMAND', '_CMDLINE', '_EXE']) assert.ok(!fields.includes(forbidden))
    return { stdout: '', stderr: '' }
  })
  assert.equal(count, 1)
  await assert.rejects(querySystemControllerJournal(boot, ['--file=/employee/private'], () => assert.fail('must not run')))
})

for (const status of [90, 91]) test('the real query adapter preserves the original exit through native boot parsing: ' + status, async () => {
  const f = fixture(status), before = structuredClone(f.saved)
  let count = 0
  const results = await readSystemControllerExitDiagnostics([f.observation], { ...f.options,
    readJournal: (id, units) => querySystemControllerJournal(id, units, async (program, argv) => {
      count++;assert.equal(program, '/usr/bin/journalctl')
      // systemd 255 rejects a dashed UUID before reading any event, as verified in the ARM64 guest.
      if (!argv.includes('--boot=' + boot.replaceAll('-', ''))) throw new Error('Failed to parse boot descriptor')
      assert.ok(argv.includes('UNIT=' + unit))
      return { stdout: f.rows.map(row => JSON.stringify(row)).join('\n'), stderr: '' }
    }),
  })
  assert.equal(count, 1);assert.equal(results.length, 1)
  assert.match(results[0].message, new RegExp('退出状态 ' + status))
  assert.match(results[0].message, status === 90 ? /数据目录不存在/ : /未通过本人私有目录核验/)
  assert.deepEqual(f.saved, before)
})
