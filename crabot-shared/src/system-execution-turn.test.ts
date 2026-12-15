import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isSensitiveRpcCall } from './module-base.js'
import { isSystemExecutionTurnParams, isSystemExecutionTurnResult } from './system-execution-turn.js'

const turn_id = 'b71c1863-0850-4784-9029-cd4239a178ac'
const request = { action: 'request', turn_id } as const
const finish = { action: 'finish', turn_id } as const

test('the sensitive turn message carries an independent identifier only', () => {
  assert.ok(isSensitiveRpcCall('system_execution_turn', request))
  assert.ok(isSystemExecutionTurnParams(request))
  assert.ok(isSystemExecutionTurnParams(finish))
  for (const value of [null, [], {}, { ...request, action: 'stop' }, { ...request, turn_id: turn_id.toUpperCase() },
    { ...request, turn_id: turn_id.replace('-4784-', '-1784-') }, { ...request, turn_id: 'task-1' },
    ...['uid', 'target', 'message', 'owner', 'channel_id', 'session_id'].map(k => ({ ...request, [k]: 'other' }))]) {
    assert.equal(isSystemExecutionTurnParams(value), false)
  }
})

test('turn replies are bounded, for the same request only and never convey resource authority', () => {
  const ready = { state: 'ready', turn_id, valid_for_ms: 5000 }
  const waiting = { state: 'waiting', turn_id, retry_after_ms: 30000 }
  const finished = { state: 'finished', turn_id }
  assert.ok(isSystemExecutionTurnResult(ready, request))
  assert.ok(isSystemExecutionTurnResult(waiting, request))
  assert.ok(isSystemExecutionTurnResult(finished, finish))
  assert.equal(isSystemExecutionTurnResult(ready, finish), false)
  assert.equal(isSystemExecutionTurnResult(waiting, finish), false)
  for (const value of [null, [], {}, finished, { ...ready, owner: 'other' }, { ...ready, turn_id: 'other' },
    { ...ready, valid_for_ms: 5001 }, { ...waiting, retry_after_ms: 30001 }, { ...waiting, state: 'ready' },
    ...[true, 0, -1, 0.5, NaN, Infinity].flatMap(n => [{ ...ready, valid_for_ms: n }, { ...waiting, retry_after_ms: n }])]) {
    assert.equal(isSystemExecutionTurnResult(value, request), false)
  }
})
