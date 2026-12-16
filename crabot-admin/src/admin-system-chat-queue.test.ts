import Database from 'better-sqlite3'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChatManager } from './chat-manager.js'
import { MediaStore } from './media-store.js'
import type { RpcClient } from 'crabot-shared'

let dir: string, chat: ChatManager, epoch: number
const rpc = { callSensitive: vi.fn() }
const token = 'synthetic-original-login'
const send = (id: string, text = 'hello') => chat.handleInboundMessage({ request_id: id, text, files: [] }, token)
function open() {
  return new ChatManager(dir, rpc as unknown as RpcClient, async () => 42, 'qa', async t => t === token
    ? { sub: 'admin', exp: Math.floor(Date.now() / 1000) + 3600, e: epoch } : null, new MediaStore(dir), async () => { }, true,
    async grant => grant.epoch === epoch)
}
beforeEach(async () => {
  vi.stubEnv('CRABOT_INSTANCE_ID', 'test-install')
  dir = mkdtempSync(join(realpathSync(tmpdir()), 'cq-chat-owner-')); epoch = 4; rpc.callSensitive.mockReset()
  chat = open(); await chat.loadData()
})
afterEach(() => { chat.close(); vi.unstubAllEnvs(); rmSync(dir, { force: true, recursive: true }) })

it('returns waiting through the ordinary HTTP input only after all original records exist, then cancels and rereads after restart', async () => {
  const first = await send('first')
  expect(first.message.intake).toEqual({ request_id: 'first', state: 'waiting' })
  expect(JSON.parse(readFileSync(join(dir, 'chat_messages.json'), 'utf8'))[0].message_id).toBe(first.message.message_id)
  expect(JSON.parse(readFileSync(join(dir, 'chat-request-index.json'), 'utf8'))[0].user_message_id).toBe(first.message.message_id)
  expect(rpc.callSensitive).not.toHaveBeenCalled()
  expect((await send('first')).message.message_id).toBe(first.message.message_id)
  await expect(send('first', 'other')).rejects.toMatchObject({ code: 'ADMIN_CHAT_REQUEST_CONFLICT' })
  expect(await chat.getSystemTextIntake('first', 'cancel_wait', token)).toEqual({ request_id: 'first', state: 'cancelled' })
  chat.close(); chat = open(); await chat.loadData(); await chat.reconcileInboundDispatches()
  expect(await chat.getSystemTextIntake('first')).toEqual({ request_id: 'first', state: 'cancelled' })
  expect(chat.getMessages(10)[0].intake?.state).toBe('cancelled')
  expect(rpc.callSensitive).not.toHaveBeenCalled()
})

it('keeps undelivered text after password rotation and requires explicitly reauthorizing that exact item', async () => {
  await send('r1'); await send('r2')
  epoch++
  const visible = await chat.visibleSystemHistory(10)
  expect(visible.map(m => m.intake?.state)).toEqual(['authorization_required', 'authorization_required'])
  expect((await chat.getSystemTextIntake('r1'))?.state).toBe('authorization_required')
  expect((await chat.getSystemTextIntake('r1', 'reauthorize', token))?.state).toBe('waiting')
  expect((await chat.getSystemTextIntake('r2'))?.state).toBe('authorization_required')
  expect(rpc.callSensitive).not.toHaveBeenCalled()
})

it('does not report a successful queue after an interrupted history write or recreate deleted human history', async () => {
  mkdirSync(join(dir, 'chat_messages.json'))
  await expect(send('partial')).rejects.toMatchObject({ code: 'ADMIN_CHAT_INTAKE_UNAVAILABLE' })
  expect(chat.getMessages(10)).toEqual([])
  rmSync(join(dir, 'chat_messages.json'), { recursive: true })
  chat.close(); chat = open(); await chat.loadData(); await chat.reconcileInboundDispatches()
  expect(await chat.getSystemTextIntake('partial')).toBeUndefined()
  const ok = await send('ok')
  await chat.deleteMessage(ok.message.message_id)
  chat.close(); chat = open(); await chat.loadData(); await chat.reconcileInboundDispatches()
  expect(chat.getMessages(10)).toEqual([])
  expect(await chat.getSystemTextIntake('ok')).toBeUndefined()
  expect(rpc.callSensitive).not.toHaveBeenCalled()
})

it('finishes a missing index only for its exact visible original after restarting', async () => {
  mkdirSync(join(dir, 'chat-request-index.json'))
  await expect(send('partial-index')).rejects.toMatchObject({ code:'ADMIN_CHAT_INTAKE_UNAVAILABLE' })
  expect(JSON.parse(readFileSync(join(dir, 'chat_messages.json'),'utf8'))).toHaveLength(1)
  rmSync(join(dir,'chat-request-index.json'),{ recursive:true })
  chat.close(); chat=open(); await chat.loadData(); await chat.reconcileInboundDispatches()
  expect((await chat.getSystemTextIntake('partial-index'))?.state).toBe('waiting')
  expect(JSON.parse(readFileSync(join(dir,'chat-request-index.json'),'utf8'))[0].user_message_id).toBe(chat.getMessages(1)[0].message_id)
  expect(rpc.callSensitive).not.toHaveBeenCalled()
})

it('reopens the same owner’s earlier inbox and preserves both a waiting and an uncertain original', async () => {
  await send('waiting'); await send('uncertain')
  chat.close()
  const file = join(dir, 'system-chat-intake', 'ordinary.sqlite')
  const prior = new Database(file)
  try {
    prior.exec('ALTER TABLE ingress DROP COLUMN append_to')
    prior.prepare("UPDATE ingress SET phase='attempted' WHERE id=?").run('uncertain')
  } finally { prior.close() }
  chat = open(); await chat.loadData(); await chat.reconcileInboundDispatches()
  rpc.callSensitive.mockResolvedValue({state:'unconfirmed'})
  expect((await chat.getSystemTextIntake('waiting'))?.state).toBe('waiting')
  expect((await chat.getSystemTextIntake('uncertain','cancel_wait',token))?.state).toBe('needs_review')
  expect(rpc.callSensitive.mock.calls.map(c=>c[1])).toEqual(['get_system_admin_chat_intake'])
})
