import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { sha256CanonicalJson } from 'crabot-shared'
import { ChatManager } from './chat-manager.js'
import type { MediaStore } from './media-store.js'

const dirs: string[] = []
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }) })

async function originals(attempt: number, includeIndex = true) {
  const dir = await mkdtemp(join(tmpdir(), 'cq-old-chat-'))
  dirs.push(dir)
  const request_id = 'fixed-request', message_id = 'original-user-message'
  const text = 'offline private sample'
  const time = new Date().toISOString()
  const fingerprint = createHash('sha256').update(JSON.stringify({ v:1, text, attachments:[] })).digest('hex')
  const visible = { message_id, request_id, role:'user', content:{ type:'text', text }, timestamp:time }
  const message = { platform_message_id:message_id, session:{ session_id:'admin-chat', channel_id:'admin-web', type:'private' },
    sender:{ friend_id:'master', platform_user_id:'master', platform_display_name:'Master' }, content:visible.content,
    features:{ is_mention_crab:false }, platform_timestamp:time }
  const outbox = join(dir,'chat-inbound-dispatch-journal',request_id+'.json')
  await mkdir(join(dir,'chat-inbound-dispatch-journal'), { mode:0o700 })
  await writeFile(outbox, JSON.stringify({ kind:'admin_chat_inbound_dispatch', request_id, message, fingerprint, attempt,
    status:'pending_dispatch', created_at:time }),{mode:0o600})
  await writeFile(join(dir,'chat_messages.json'), JSON.stringify([visible]))
  if (includeIndex) await writeFile(join(dir,'chat-request-index.json'),JSON.stringify([
    {request_id,session_id:'admin-chat',fingerprint,status:'pending',user_message_id:message_id,created_at:time},
  ]))
  const open = async (system = true) => {
    const call = vi.fn(async (...args: unknown[]): Promise<unknown> => {
      if (args[1] === 'process_message') return new Promise(() => {})
      return { state:'unconfirmed' }
    })
    const manager = new ChatManager(dir, { callSensitive:call } as never, async () => 1234, 'synthetic',
      async () => ({sub:'admin'}), {} as MediaStore, async () => {}, system)
    await manager.loadData()
    return { call, manager }
  }
  return { open, request_id, message, dir, outbox }
}

it.each([0,1])('old system text attempt=%d is not sent or signed on restart; a matching Agent receipt is read only', async attempt => {
  const f = await originals(attempt)
  const { call, manager } = await f.open()
  try {
    const before = await readFile(f.outbox,'utf8')
    await manager.reconcileInboundDispatches()
    await new Promise(resolve => setImmediate(resolve))
    expect(call).not.toHaveBeenCalled()
    expect(await manager.getSystemTextIntake(f.request_id)).toEqual({request_id:f.request_id,state:'needs_review'})
    expect(call).toHaveBeenCalledWith(1234,'get_system_admin_chat_intake',
      { manager_key:'admin-web::admin-chat',request_id:f.request_id,payload_sha256:sha256CanonicalJson(f.message) },'admin-web',{timeoutMs:2500})
    for (const state of ['received','delivered','execution_protection_blocked']) {
      call.mockResolvedValueOnce({state})
      expect(await manager.getSystemTextIntake(f.request_id)).toEqual({ request_id:f.request_id,state })
    }
    expect(await readFile(f.outbox,'utf8')).toBe(before)
  } finally { manager.close() }
})

it('a missing index is not repaired from the old outbox and clearing visible history cannot bring back the original', async () => {
  const f=await originals(0,false)
  const { call,manager }=await f.open()
  try {
    await manager.reconcileInboundDispatches()
    expect(await manager.getSystemTextIntake(f.request_id)).toEqual({request_id:f.request_id,state:'needs_review'})
    await expect(readFile(join(f.dir,'chat-request-index.json'))).rejects.toHaveProperty('code','ENOENT')
    expect(call).not.toHaveBeenCalled()
    await manager.clearMessages()
    expect(await manager.getSystemTextIntake(f.request_id)).toBeUndefined()
    const next=await f.open()
    try {
      await next.manager.reconcileInboundDispatches()
      expect(next.manager.getMessages(10)).toEqual([])
      expect(await next.manager.getSystemTextIntake(f.request_id)).toBeUndefined()
      expect(next.call).not.toHaveBeenCalled()
    } finally { next.manager.close() }
  } finally { manager.close() }
})

it('withholds a positive reply after the visible original was deleted, and preserves the ordinary user recovery path', async () => {
  const f=await originals(1)
  const {call,manager}=await f.open()
  try {
    let release!: () => void
    const began=new Promise<void>(resolve => {
      call.mockImplementationOnce(() => {resolve();return new Promise(done=>{release=()=>done({state:'delivered'})})})
    })
    const pending=manager.getSystemTextIntake(f.request_id)
    await began
    await manager.clearMessages()
    release()
    expect(await pending).toBeUndefined()
  } finally {manager.close()}
  const normal=await f.open(false)
  try {
    await normal.manager.reconcileInboundDispatches()
    await vi.waitFor(()=>expect(normal.call.mock.calls[0]?.[1]).toBe('process_message'))
    expect(await normal.manager.getSystemTextIntake(f.request_id)).toBeUndefined()
  } finally {normal.manager.close()}
})

it('can read an exact Agent receipt after the old successful sender removed the outbox, without resending', async () => {
  const f = await originals(1)
  await rm(f.outbox)
  const { call, manager } = await f.open()
  try {
    call.mockResolvedValueOnce({state:'delivered'})
    expect(await manager.getSystemTextIntake(f.request_id)).toEqual({request_id:f.request_id,state:'delivered'})
    expect(call.mock.calls.map(args=>args[1])).toEqual(['get_system_admin_chat_intake'])
  } finally { manager.close() }
})

it('refuses to trust a replaced file or a different frozen payload even when the old index still matches', async () => {
  const f = await originals(1)
  const {call,manager}=await f.open()
  try {
    const source=await readFile(f.outbox,'utf8'), changed=JSON.parse(source)
    changed.message.platform_timestamp = '1990-01-01T00:00:00Z'
    await writeFile(f.outbox,JSON.stringify(changed))
    expect(await manager.getSystemTextIntake(f.request_id)).toEqual({request_id:f.request_id,state:'needs_review'})
    const other=join(f.dir,'foreign.json')
    await writeFile(other,source,{mode:0o600})
    await rm(f.outbox)
    await symlink(other,f.outbox)
    expect(await manager.getSystemTextIntake(f.request_id)).toEqual({request_id:f.request_id,state:'needs_review'})
    expect(call).not.toHaveBeenCalled()
  } finally {manager.close()}
})
