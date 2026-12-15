import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { ExecutionControlError } from '../../../crabot-core/dist/execution-control-error.js'
import { requestManagedSystemExecutionTurn } from '../system-execution-control.mjs'

function systemRoot(t) {
  const directory = mkdtempSync(join(tmpdir(), 'crabot-turn-install-'))
  const id = 'd'.repeat(64), root = join(directory, 'releases', id)
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  mkdirSync(root, { recursive: true })
  writeFileSync(join(directory, 'cli-installation.json'), JSON.stringify({ schema_version: 1, scope: 'system', launcher_sha256: '0'.repeat(64) }))
  writeFileSync(join(root, 'core-release.json'), JSON.stringify({ inventory_sha256: id }))
  writeFileSync(join(directory, 'current-core'), id + '\n')
  return root
}

const entry = { uid: 63101, data_dir: '/home/qa/.crabot/data-100' }
const instance_id = createHash('sha256').update(entry.uid + '\0' + entry.data_dir).digest('hex')
const owner = { instance_id, runtime_id: 'a'.repeat(64) }
const turn = { action: 'request', turn_id: 'ec0ef44d-790c-48b7-af4f-f65c78e4d02e' }
const ready = { state: 'ready', turn_id: turn.turn_id, valid_for_ms: 1000 }

test('sends only the original turn on one short Root connection, then returns only the verified reply', async t => {
  const root = systemRoot(t)
  let opens = 0, closes = 0, calls = 0, checks = 0
  const result = await requestManagedSystemExecutionTurn(root, { owner }, turn, () => { checks++ }, {
    entry, open: async limits => {
      opens++
      assert.ok(limits.requestMs > 0 && limits.requestMs <= 2000)
      return { call: async frame => { calls++; assert.deepEqual(frame, { method: 'system_execution_turn', turn });return { owner, turn: ready } },
        close: () => { closes++ } }
    },
  })
  assert.deepEqual(result, ready)
  assert.equal(opens, 1);assert.equal(calls, 1);assert.equal(closes, 1);assert.ok(checks >= 2)
})

test('rejects replacements, extra reply fields and lost acknowledgements without retry', async t => {
  const root = systemRoot(t)
  for (const reply of [
    { owner: { ...owner, runtime_id: 'b'.repeat(64) }, turn: ready }, { owner: { ...owner, instance_id: 'b'.repeat(64) }, turn: ready },
    { owner: { ...owner, data: 'test-secret' }, turn: ready }, { owner, turn: { ...ready, valid_for_ms: 0 } },
    { owner, turn: { ...ready, turn_id: 'ec0ef44d-790c-48b7-af4f-f65c78e4d02f' } }, { owner, turn: { ...ready, extra: true } },
    { owner, turn: ready, data: 'test-secret' }, null,
  ]) {
    let calls = 0, closes = 0
    await assert.rejects(requestManagedSystemExecutionTurn(root, { owner }, turn, () => {}, {
      entry, open: async () => ({ call: async () => { calls++; if (!reply) throw new Error('private test detail'); return reply }, close: () => { closes++ } }),
    }), error => error.code === 'CRABOT_EXECUTION_UNAVAILABLE' && !error.message.includes('private test detail'))
    assert.equal(calls, 1);assert.equal(closes, 1)
  }
  let opens = 0
  await assert.rejects(requestManagedSystemExecutionTurn(root, { owner }, { ...turn, content: 'not allowed' }, () => {}, {
    entry, open: async () => { opens++ },
  }))
  await assert.rejects(requestManagedSystemExecutionTurn(root, { owner: { ...owner, instance_id: 'f'.repeat(64) } }, turn, () => {}, {
    entry, open: async () => { opens++ },
  }))
  assert.equal(opens, 0)
})

test('only an authenticated capacity error on a request represents waiting; stopping or opening errors do not', async t => {
  const root = systemRoot(t)
  const capacity = new ExecutionControlError('CAPACITY_WAIT')
  const errorReply = { entry, open: async () => ({ call: async () => { throw capacity }, close() {} }) }
  const wait = await requestManagedSystemExecutionTurn(root, { owner }, turn, () => {}, errorReply)
  assert.equal(wait.state, 'waiting');assert.equal(wait.turn_id, turn.turn_id);assert.ok(wait.retry_after_ms > 0 && wait.retry_after_ms <= 30000)
  await assert.rejects(requestManagedSystemExecutionTurn(root, { owner }, { ...turn, action: 'finish' }, () => {}, errorReply))
  await assert.rejects(requestManagedSystemExecutionTurn(root, { owner }, turn, () => {}, { entry, open: async () => { throw capacity } }))
})

test('checks the original child again after connection and before forwarding; closes on loss', async t => {
  const root = systemRoot(t)
  let valid = true, closes = 0, calls = 0
  await assert.rejects(requestManagedSystemExecutionTurn(root, { owner }, turn,
    () => { if (!valid) throw new Error('fixture-generation-lost') }, {
      entry, open: async () => { valid = false;return { call: async () => { calls++ }, close: () => { closes++ } } },
    }))
  assert.equal(calls, 0);assert.equal(closes, 1)
})

test('rejects a personal or no longer selected installation before it opens the Root channel', async t => {
  const root = systemRoot(t)
  const installation = dirname(dirname(root))
  let opens = 0
  const options = { entry, open: async () => { opens++; return { call: async () => ({ owner, turn: ready }), close() {} } } }
  const verify = () => requestManagedSystemExecutionTurn(root, { owner }, turn, () => {}, options)
  writeFileSync(join(installation, 'cli-installation.json'), JSON.stringify({ schema_version: 1, scope: 'user', launcher_sha256: '0'.repeat(64) }))
  await assert.rejects(verify)
  assert.equal(opens, 0)
  writeFileSync(join(installation, 'cli-installation.json'), JSON.stringify({ schema_version: 1, scope: 'system', launcher_sha256: '0'.repeat(64) }))
  writeFileSync(join(installation, 'current-core'), 'c'.repeat(64) + '\n')
  await assert.rejects(verify)
  assert.equal(opens, 0)
  writeFileSync(join(installation, 'current-core'), 'd'.repeat(64) + '\n')
  await assert.rejects(requestManagedSystemExecutionTurn(root, { owner }, turn, () => {}, {
    entry, open: async () => ({ call: async () => {
      writeFileSync(join(installation, 'current-core'), 'c'.repeat(64) + '\n')
      return { owner, turn: ready }
    }, close() {} }),
  }))
  writeFileSync(join(installation, 'current-core'), 'd'.repeat(64) + '\n')
  await assert.rejects(requestManagedSystemExecutionTurn(root, { owner }, turn, () => {}, {
    entry, open: async () => ({ call: async () => {
      writeFileSync(join(installation, 'current-core'), 'c'.repeat(64) + '\n')
      throw new ExecutionControlError('CAPACITY_WAIT')
    }, close() {} }),
  }))
})
