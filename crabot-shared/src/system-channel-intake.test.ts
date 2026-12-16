import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isAcceptSystemChannelIntakeParams, isSystemChannelHandoffParams, isSystemChannelHandoffResult,
  isSystemChannelIntakeParams, isSystemChannelIntakeResult, systemChannelOriginalSha256,
  type SystemChannelAccount, type SystemChannelOriginal } from './system-channel-intake.js'

const account: SystemChannelAccount = { platform_account_id: 'bot-31' }
const original: SystemChannelOriginal = {
  kind: 'original', platform_session_id: 'group-57', platform_text: 'hello', message: {
    platform_message_id: '514', session: { channel_id: 'my-tg', session_id: 'session-57', type: 'group' },
    sender: { platform_user_id: '73', platform_display_name: 'Lucy' },
    content: { type: 'text', text: '> [引用 Lucy 10:04 msg_id=502] older message\n\nhello' },
    features: { is_mention_crab: false, reply_to_message_id: '502' }, platform_timestamp: '2026-12-15T12:55:00.000Z',
  },
}
const receipt_id = '154d21be-086f-4820-a43e-139042010dbe'
const origin = { channel_id: 'my-tg', implementation_id: 'channel-telegram', runtime_id: 'run-id' }
const submit = { action: 'submit', account, original } as const
const open = { action: 'open', account } as const
const ref = { receipt_id, original_sha256: 'e'.repeat(64), channel_id: 'my-tg', account,
  platform_session_id: 'group-57', session_id: 'session-57', platform_message_id: '514' }

test('only the fixed Core attaches origin, and the original Channel cannot assign a Friend', () => {
  assert.ok(isSystemChannelIntakeParams(open))
  assert.ok(isSystemChannelIntakeParams(submit))
  assert.ok(isAcceptSystemChannelIntakeParams({ origin, intake: submit }))
  for (const invalid of [{ ...open, origin }, { ...open, account: { ...account, bot_token: 'private' } },
    { ...submit, original: { ...original, message: { ...original.message, content: { type: ['text'], text: 'hello' } } } },
    { ...submit, original: { ...original, platform_text: 'unrelated' } },
    { ...submit, original: { ...original, platform_text: '', message: { ...original.message,
      content: { type: 'text', text: 'plain message\n\n' } } } },
    { ...submit, original: { ...original, platform_text: 'hello', message: { ...original.message,
      features: { ...original.message.features, reply_to_message_id: '503' } } } },
    { ...submit, original: { ...original, message: { ...original.message, sender: { ...original.message.sender, friend_id: 'owner' } } } },
    { ...submit, original: { ...original, message: { ...original.message, content: { type: 'system_event' } } } }]) {
    assert.equal(isSystemChannelIntakeParams(invalid), false)
  }
  assert.equal(isAcceptSystemChannelIntakeParams({ origin: { ...origin, channel_id: 'other' }, intake: submit }), false)
})

test('hash binds account, raw author, content, thread, reply and original attachments across redelivery', () => {
  const sum = systemChannelOriginalSha256(account, original)
  const message = original.message
  const renamed = { ...original, crab_display_name: 'A new name', message: {
    ...message, sender: { ...message.sender, platform_display_name: 'Renamed' },
    content: { ...message.content, text: '> [引用 New display 10:04 msg_id=502] older message\n\nhello' },
  } }
  assert.equal(systemChannelOriginalSha256(account, renamed), sum)
  assert.notEqual(systemChannelOriginalSha256(account, { ...renamed, message: { ...message, content: {
    type: 'text', text: '> [引用 Lucy 10:04 msg_id=502] altered quotation\n\nhello' } } }), sum)
  assert.notEqual(systemChannelOriginalSha256({ platform_account_id: 'other' }, original), sum)
  for (const changed of [{ ...original, kind: 'edit' as const }, { ...original, platform_text: 'changed' },
    { ...original, message: { ...message, sender: { ...message.sender, platform_user_id: 'other' } } },
    { ...original, message: { ...message, features: { ...message.features, thread_id: 'thread-9' } } },
    { ...original, message: { ...message, features: { ...message.features, reply_to_message_id: '9' } } }]) {
    assert.notEqual(systemChannelOriginalSha256(account, changed), sum)
  }
  const media = { ...original, attachment_ids: ['stable-file-id'],
    message: { ...message, content: { type: 'file' as const, text: 'hello', handle: 'ephemeral-a', filename: 'note.txt' } } }
  assert.ok(isSystemChannelIntakeParams({ ...submit, original: media }))
  const retried = { ...media, message: { ...media.message, content: { ...media.message.content, handle: 'ephemeral-b' } } }
  assert.equal(systemChannelOriginalSha256(account, media), systemChannelOriginalSha256(account, retried))
  assert.notEqual(systemChannelOriginalSha256(account, media), systemChannelOriginalSha256(account, { ...retried, attachment_ids: ['other-id'] }))
  const { attachment_ids, ...missingIds } = media
  assert.equal(isSystemChannelIntakeParams({ ...submit, original: missingIds }), false)
  assert.equal(isSystemChannelIntakeParams({ ...submit, original: { ...media, attachment_ids: ['first', 'second'] } }), false)
})

test('receipt is exact, for this original; neither a subscription count nor ready confirms submit', () => {
  const received = { state: 'accepted', receipt_id, original_sha256: systemChannelOriginalSha256(account, original) }
  assert.ok(isSystemChannelIntakeResult({ state: 'ready' }, open))
  for (const state of ['accepted', 'ignored', 'handled', 'conflict']) assert.ok(isSystemChannelIntakeResult({ ...received, state }, submit))
  for (const invalid of [{ state: 'ready' }, { subscriber_count: 1 }, { ...received, state: ['accepted'] }, { ...received, original_sha256: ref.original_sha256 },
    { ...received, receipt_id: '' }, { ...received, content: 'private' }]) assert.equal(isSystemChannelIntakeResult(invalid, submit), false)
  assert.equal(isSystemChannelIntakeResult(received, open), false)
})

test('only the authorized channel/session, current turn and original Friend or group guest may be handed off', () => {
  const active = { action: 'active', ref } as const
  const read = { action: 'read', ref } as const
  const friend = { id: 'guest:my-tg:73', display_name: 'Lucy', permission: 'normal', channel_identities: [
    { channel_id: 'my-tg', platform_user_id: '73', platform_display_name: 'Lucy' },
  ], created_at: original.message.platform_timestamp, updated_at: original.message.platform_timestamp } as const
  const authorized = { message: original.message, friend }
  const send = { action: 'submit', ref, authorized } as const
  assert.ok(isSystemChannelHandoffParams(active))
  assert.ok(isSystemChannelHandoffParams(read))
  assert.ok(isSystemChannelHandoffParams(send))
  assert.ok(isSystemChannelHandoffParams({ action: 'append', ref, turn_id: 'turn-655', authorized }))
  assert.equal(isSystemChannelHandoffParams({ ...active, authorized }), false)
  assert.equal(isSystemChannelHandoffParams({ ...read, ref: { ...ref, platform_tenant_id: 'new',
    account: { ...ref.account, platform_tenant_id: 'old' } } }), false)
  assert.equal(isSystemChannelHandoffParams({ ...send, ref: { ...ref, session_id: 'other' } }), false)
  assert.equal(isSystemChannelHandoffParams({ ...send, authorized: { ...authorized, friend: { ...friend, permission: 'master' } } }), false)
  assert.ok(isSystemChannelHandoffResult({ state: 'active', turn_id: 'turn-655' }, active))
  assert.ok(isSystemChannelHandoffResult({ state: 'unconfirmed' }, read))
  for (const invalid of [{ state: 'active', turn_id: 'other' }, { state: 'enqueued' }, { state: 'unconfirmed', body: 'payload' }]) {
    assert.equal(isSystemChannelHandoffResult(invalid, read), false)
  }
})
