import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { sha256CanonicalJson } from 'crabot-shared/dist/canonical-json.js'
import { AdminChatCorrelationStore, dispatchPayloadSha256 } from './chat-correlation-store.js'
import type { ChannelMessage } from '../types.js'

test('read-only chat intake follows durable original content, protection and confirmed original delivery', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'crabot-chat-receipt-'))
  try {
    const store = new AdminChatCorrelationStore(dir)
    const message: ChannelMessage = {
      platform_message_id: 'visible-id', session: { channel_id: 'admin-web', session_id: 'admin-chat', type: 'private' },
      sender: { platform_user_id: 'master', platform_display_name: 'Master', friend_id: 'master' },
      features: { is_mention_crab: false }, platform_timestamp: '2026-12-16T00:00:00Z', content: { type: 'text', text: 'synthetic' },
    }
    const manager_key = 'admin-web::admin-chat' as const
    const query = { manager_key, request_id: 'r', payload_sha256: sha256CanonicalJson(message) }
    assert.deepEqual(await store.readSystemIntake(query), { state: 'unconfirmed' })
    assert.deepEqual(await readdir(dir), [])
    const original = { kind: 'admin_chat_wake' as const, manager_key, request_id: 'r', message_sha256: query.payload_sha256, message, received_at: message.platform_timestamp }
    await store.admitInbound(original)
    assert.deepEqual(await store.readSystemIntake(query), { state: 'received' })
    assert.deepEqual(await store.readSystemIntake({ ...query, payload_sha256: '0'.repeat(64) }), { state: 'conflict' })
    assert.deepEqual(await store.readSystemIntake({ ...query, append_to: { runtime_id: 'other', episode_id: 'other' } }), { state: 'unconfirmed' })
    const {session_id,channel_id} = message.session
    await store.prepareOutbound({ manager_key, delivery_id: 'answer', request_ids: ['r'], target_session: { session_id, channel_id },
      payload_sha256: dispatchPayloadSha256({ session_id, content: message.content, request_ids: ['r'], task_id: null }), payload: { session_id, content: message.content } })
    await store.settleInbound(manager_key, ['r'])
    assert.deepEqual(await store.readSystemIntake(query), { state: 'received' })
    await store.markOutbound(manager_key, 'answer', 'confirmed')
    assert.deepEqual(await store.readSystemIntake(query), { state: 'delivered' })
    const rejected = { ...query, request_id: 'blocked' }
    await store.admitInbound({ ...original, request_id: rejected.request_id }, async () => false)
    assert.deepEqual(await store.readSystemIntake(rejected), { state: 'execution_protection_blocked' })
    assert.deepEqual(await store.readSystemIntake({ ...rejected, payload_sha256: '0'.repeat(64) }), { state: 'conflict' })

    const [managerDir] = await readdir(dir)
    const journal = path.join(dir, managerDir, 'pending-admin-chat-wakes.jsonl')
    const saved = await readFile(journal,'utf8')
    await writeFile(journal, saved.replace('synthetic', 'changed input'))
    assert.deepEqual(await store.readSystemIntake(query), { state: 'unconfirmed' })
    assert.equal(await readFile(journal,'utf8'), saved.replace('synthetic', 'changed input'))
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test('missing originals, oversized journals and duplicate index entries do not allocate or modify receipted work', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'crabot-bounded-chat-read-'))
  try {
    const key = 'admin-web::admin-chat' as const
    const base = path.join(dir, encodeURIComponent(key))
    await mkdir(base, { mode: 0o700 })
    const indexFile = path.join(base, 'admin-chat-request-index.json')
    const request = { manager_key: key, request_id: 'r', payload_sha256: 'b'.repeat(64) } as const
    const row = { manager_key: key, request_id: 'r', message_sha256: request.payload_sha256, status: 'pending' }
    const store = new AdminChatCorrelationStore(dir)
    await writeFile(indexFile, JSON.stringify([row]))
    assert.deepEqual(await store.readSystemIntake(request), { state: 'unconfirmed' })
    const journal = path.join(base,'pending-admin-chat-wakes.jsonl')
    await writeFile(journal,'')
    await truncate(journal,8*1024*1024+1)
    assert.deepEqual(await store.readSystemIntake(request), { state: 'unconfirmed' })
    assert.equal((await stat(journal)).size,8*1024*1024+1)
    const duplicates = JSON.stringify([{ ...row, status:'execution_protection_blocked' },row])
    await writeFile(indexFile,duplicates)
    assert.deepEqual(await store.readSystemIntake(request), { state: 'unconfirmed' })
    assert.equal(await readFile(indexFile,'utf8'),duplicates)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
