import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, opendir, readdir, readFile, rm, stat, truncate, writeFile } from 'node:fs/promises'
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

test('a concurrent receipt cannot claim an original whose durable publication is still in progress', async t => {
  const { promises: fs } = await import('node:fs')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'crabot-committing-chat-'))
  let entered!: () => void, release!: () => void
  const writing = new Promise<void>(ok => { entered = ok }), proceed = new Promise<void>(ok => { release = ok })
  try {
    const original = fs.appendFile.bind(fs)
    const append = t.mock.method(fs, 'appendFile', async (...args: Parameters<typeof fs.appendFile>) => {
      await original(...args); entered(); await proceed
    })
    const store = new AdminChatCorrelationStore(dir, true)
    const message: ChannelMessage = { platform_message_id:'m', session:{channel_id:'admin-web',session_id:'admin-chat',type:'private'},
      sender:{platform_user_id:'master',platform_display_name:'Master'},content:{type:'text',text:'local synthetic'},
      features:{is_mention_crab:false},platform_timestamp:new Date().toISOString() }
    const key = 'admin-web::admin-chat' as const, hash = sha256CanonicalJson(message)
    const admission = store.admitInbound({kind:'admin_chat_wake',manager_key:key,request_id:'q',message,message_sha256:hash,received_at:message.platform_timestamp})
    await writing
    const read = store.readSystemIntake({manager_key:key,request_id:'q',payload_sha256:hash})
    const observed = await Promise.race([read, new Promise<{state:'publishing'}>(ok=>setTimeout(()=>ok({state:'publishing'}),40))])
    release()
    await admission
    assert.notEqual(observed.state,'received')
    assert.deepEqual(await read, { state: 'received' })
    assert.deepEqual(append.mock.calls[0].arguments[2],{mode:0o600, flush:true})
    await rm(path.join(dir,encodeURIComponent(key),'admin-chat-request-index.json'))
    assert.deepEqual(await store.readSystemIntake({manager_key:key,request_id:'q',payload_sha256:hash}),{state:'unconfirmed'})
  } finally { release(); await rm(dir,{recursive:true,force:true}) }
})

test('a complete legacy wake remains readable on the protected installation when its old index is missing', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'crabot-legacy-orphan-'))
  try {
    const key='admin-web::admin-chat' as const, folder=path.join(dir,encodeURIComponent(key))
    const message: ChannelMessage={platform_message_id:'m',session:{channel_id:'admin-web',session_id:'admin-chat',type:'private'},
      sender:{platform_user_id:'master',platform_display_name:'Master'},content:{type:'text',text:'original'},
      features:{is_mention_crab:false},platform_timestamp:new Date().toISOString()}
    const query={manager_key:key,request_id:'old',payload_sha256:sha256CanonicalJson(message)}
    await mkdir(folder,{mode:0o700})
    const record={kind:'admin_chat_wake',status:'pending',manager_key:key,request_id:query.request_id,
      message,message_sha256:query.payload_sha256,received_at:message.platform_timestamp}
    await writeFile(path.join(folder,'pending-admin-chat-wakes.jsonl'),JSON.stringify(record)+'\n',{mode:0o600})
    const store=new AdminChatCorrelationStore(dir,true)
    assert.deepEqual(await store.readSystemIntake(query),{state:'received'})
  } finally { await rm(dir,{recursive:true,force:true}) }
})

test('confirmed deliveries beyond the lookup limit remain verifiable after the ordinary startup scan', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'crabot-chat-reply-position-'))
  try {
    const key = 'admin-web::admin-chat' as const
    const store = new AdminChatCorrelationStore(dir, true)
    const outgoing = path.join(dir, encodeURIComponent(key), 'outbound-deliveries')
    const session = { channel_id: 'admin-web', session_id: 'admin-chat', type: 'private' } as const
    const queries = new Map<string, { manager_key: typeof key; request_id: string; payload_sha256: string }>()
    for (let i = 0; i < 66; i++) {
      const id = 'q-' + i, deliveryId = 'answer-' + i
      const message: ChannelMessage = {
        platform_message_id: 'shown-' + i, session, sender: { platform_user_id: 'master', platform_display_name: 'Master' },
        features: { is_mention_crab: false }, platform_timestamp: '2026-12-16T00:00:00Z', content: { type: 'text', text: id },
      }
      const query = { manager_key: key, request_id: id, payload_sha256: sha256CanonicalJson(message) }
      queries.set(deliveryId + '.json', query)
      await store.admitInbound({ kind: 'admin_chat_wake', manager_key: key, request_id: id, message,
        message_sha256: query.payload_sha256, received_at: message.platform_timestamp })
      const payload = { session_id: session.session_id, content: { type: 'text', text: deliveryId } }
      await store.prepareOutbound({ manager_key: key, delivery_id: deliveryId, request_ids: [id], target_session: session, payload,
        payload_sha256: dispatchPayloadSha256({ ...payload, request_ids: [id], task_id: null }) })
      await store.markOutbound(key, deliveryId, 'confirmed')
      await store.settleInbound(key, [id])
    }
    const names: string[] = []
    for await (const file of await opendir(outgoing)) names.push(file.name)
    const name = names[65], file = path.join(outgoing, name), query = queries.get(name)!
    const saved = await readFile(file, 'utf8')
    assert.deepEqual(await store.readSystemIntake(query), { state: 'delivered' })

    const restarted = new AdminChatCorrelationStore(dir, true)
    assert.deepEqual(await restarted.pendingOutbounds(key), [])
    assert.deepEqual(await restarted.readSystemIntake(query), { state: 'delivered' })
    assert.deepEqual(await restarted.readSystemIntake({ ...query, payload_sha256: '0'.repeat(64) }), { state: 'conflict' })
    const original = JSON.parse(saved)
    const other = JSON.parse(await readFile(path.join(outgoing, names[0]), 'utf8'))
    const { promises: fs } = await import('node:fs')
    const open = fs.open.bind(fs)
    let opened = 0
    t.mock.method(fs, 'open', (...args: Parameters<typeof fs.open>) => {
      if (path.dirname(String(args[0])) === outgoing) opened++
      return open(...args)
    })
    for (const replacement of [
      { ...original, status: 'prepared' },
      other,
      { ...other, delivery_id: original.delivery_id },
      { ...original, payload: other.payload, payload_sha256: dispatchPayloadSha256({ ...other.payload, request_ids: [query.request_id], task_id: null }) },
    ]) {
      await writeFile(file, JSON.stringify(replacement))
      opened = 0
      assert.deepEqual(await restarted.readSystemIntake(query), { state: 'received' })
      assert.ok(opened <= 64, 'the suggested file counts against the ordinary read limit')
    }
    await rm(file)
    assert.deepEqual(await restarted.readSystemIntake(query), { state: 'received' })
    assert.equal(await stat(file).catch(() => undefined), undefined)
  } finally { await rm(dir, { recursive: true, force: true }) }
})
