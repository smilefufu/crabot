import test from 'node:test'
import assert from 'node:assert/strict'
import { ChatHistorySchema, ChatIntakeActionSchema, ChatIntakeResultSchema, ChatSendResultSchema, ChatServerMessageSchema } from '../dist/contracts/index.js'

const message = { message_id: 'visible-id', role: 'user', request_id: 'request-1', content: { type: 'text', text: 'test' }, timestamp: '2026-12-16T00:00:00Z' }

test('send and history project only the receipt for the visible original user request', () => {
  const intake = { request_id: message.request_id, state: 'waiting' }
  for (const value of [message, { ...message, intake }]) {
    assert.deepEqual(ChatSendResultSchema.parse({ message: value }), { message: value })
    assert.deepEqual(ChatHistorySchema.parse({ messages: [value] }), { messages: [value] })
  }
  for (const value of [
    { ...message, intake: { ...intake, request_id: 'other' } }, { ...message, role: 'assistant', intake },
    { ...message, intake: { ...intake, state: 'unknown' } },
  ]) assert.equal(ChatHistorySchema.safeParse({ messages: [value] }).success, false)
})

test('intake results, explicit actions and websocket invalidations have distinct exact shapes', () => {
  for (const state of ['waiting','authorization_required','needs_review','cancelled','received','delivered','execution_protection_blocked','expired']) {
    assert.deepEqual(ChatIntakeResultSchema.parse({ request_id: 'r', state }), { request_id: 'r', state })
  }
  for (const action of ['cancel_wait','reauthorize']) assert.equal(ChatIntakeActionSchema.parse(action), action)
  assert.equal(ChatIntakeActionSchema.safeParse('retry').success, false)
  assert.equal(ChatIntakeResultSchema.safeParse({ request_id: '../other', state: 'waiting' }).success, false)
  const invalidation = { type: 'chat_intake_changed', request_id: 'r' }
  assert.deepEqual(ChatServerMessageSchema.parse(invalidation), invalidation)
  assert.equal(ChatServerMessageSchema.safeParse({ ...invalidation, state: 'received' }).success, false)
})
