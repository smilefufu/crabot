import { strict as assert } from 'node:assert'
import test from 'node:test'
import { isSystemAdminChatIntakeParams, isSystemAdminChatIntakeResult } from './system-admin-chat-intake.js'

const query = { manager_key: 'admin-web::admin-chat', request_id: 'old-12', payload_sha256: '0'.repeat(64) }
const turn = { runtime_id: 'runtime-a', episode_id: 'episode-b' }
test('private chat receipt lookup accepts only the original request fingerprint and optional turn binding', () => {
  for (const p of [query, { ...query, append_to: turn }]) assert.equal(isSystemAdminChatIntakeParams(p), true)
  for (const p of [null, { ...query, manager_key: 'other' }, { ...query, request_id: '../old-12' }, { ...query, payload_sha256: 'a' },
    { ...query, append_to: undefined }, { ...query, append_to: { ...turn, command: 'read' } }, { ...query, text: 'message' }]) {
    assert.equal(isSystemAdminChatIntakeParams(p), false)
  }
})
test('readback cannot disclose content or attach a live turn to an existing receipt', () => {
  for (const state of ['unconfirmed','received','delivered','conflict','execution_protection_blocked']) assert.equal(isSystemAdminChatIntakeResult({ state }), true)
  assert.equal(isSystemAdminChatIntakeResult({ state: 'unconfirmed', active_turn: turn }), true)
  for (const r of [{ state: 'delivered', active_turn: turn }, { state: 'unconfirmed', active_turn: {} }, { state: 'received', text: 'private' }, { state: 'waiting' }]) {
    assert.equal(isSystemAdminChatIntakeResult(r), false)
  }
})
