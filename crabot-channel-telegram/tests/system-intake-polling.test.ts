import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { TelegramChannel } from '../src/telegram-channel.js'
import type { SystemChannelReceiver } from 'crabot-shared/dist/channel-plugin.js'
import type { SystemChannelOriginal } from 'crabot-shared/dist/system-channel-intake.js'

const dir: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(dir.splice(0).map(d => rm(d, { recursive: true, force: true })))
})
function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
const event = (update_id: number, message_id: number, text: string) => ({ update_id, message: {
  message_id, message_thread_id: 99, date: 1735689600, chat: { id: 81, type: 'supergroup' }, text,
  from: {id: 17, is_bot: false, first_name: 'Fixture'},
} })
async function platform(receiver: SystemChannelReceiver) {
  const data_dir = await mkdtemp(path.join(os.tmpdir(), 'cq-channel-poll-'))
  dir.push(data_dir)
  const channel = new TelegramChannel({ module_id:'my-tg', module_type:'channel',version:'1',protocol_version:'1',
    port:19181,data_dir,telegram:{bot_token:'fixture',markdown_format:'auto'} }, receiver)
  const client = (channel as any).client
  client.getMe = vi.fn(async () => ({id:541, is_bot:true, username:'fixture', first_name:'Fixture'}))
  client.deleteWebhook = vi.fn(async () => true)
  const publish = vi.spyOn((channel as any).rpcClient,'publishEvent').mockImplementation(() => { throw Error('unexpected old event') })
  return { channel, client, publish, service:channel.channelService() }
}
const received = {state:'accepted', receipt_id:'qa', original_sha256:'0'.repeat(64)} as const

describe('system Telegram intake', () => {
  it('verifies getMe before opening the account and does not poll, delete the webhook or publish when denied', async () => {
    const open = vi.fn(async () => { throw Error('original Admin unavailable') })
    const {client,service,publish} = await platform({signal:new AbortController().signal,open,submit:vi.fn()})
    client.getUpdates = vi.fn()
    try {
      await expect(service.start()).rejects.toThrow('original Admin unavailable')
      expect(open).toHaveBeenCalledWith({platform_account_id:'541'})
      expect(client.getUpdates).not.toHaveBeenCalled()
      expect(client.deleteWebhook).not.toHaveBeenCalled()
      expect(publish).not.toHaveBeenCalled()
    } finally { await service.stop() }
  })
  it('waits for each receipt, keeps distinct update and message IDs, and cannot advance on a late result after stop', async () => {
    const first = deferred<void>(), second = deferred<void>(), firstCalled = deferred<void>(), secondCalled = deferred<void>()
    const originals: SystemChannelOriginal[] = []
    const {channel,client,service,publish} = await platform({signal:new AbortController().signal,open:async()=>{},
      submit:async original => {
        originals.push(original)
        if (originals.length === 1) {firstCalled.resolve();await first.promise} else {secondCalled.resolve();await second.promise}
        return received
      }})
    client.getUpdates = vi.fn().mockResolvedValueOnce([event(731,41,'one'),event(749,42,'two')])
      .mockImplementation(() => new Promise(() => {}))
    try {
      await service.start(); await firstCalled.promise
      expect((channel as any).pollingOffset).toBeUndefined()
      expect(originals.map(o=>o.message.platform_message_id)).toEqual(['41'])
      first.resolve(); await secondCalled.promise
      expect((channel as any).pollingOffset).toBe(732)
      expect(originals.map(o=>[o.platform_session_id,o.message.platform_message_id,o.message.features.thread_id])).toEqual([
        ['81','41','99'],['81','42','99']])
      expect(client.getUpdates).toHaveBeenCalledTimes(1)
      await service.stop(); second.resolve(); await new Promise(resolve=>setImmediate(resolve))
      expect((channel as any).pollingOffset).toBe(732)
      expect(publish).not.toHaveBeenCalled()
    } finally {first.resolve();second.resolve();await service.stop()}
  })
  it('refuses the cached original when the registered Telegram Bot changes or stops', async () => {
    const originals: SystemChannelOriginal[] = []
    const { channel, client, service } = await platform({ signal: new AbortController().signal, open: async () => {},
      submit: async original => { originals.push(original); return received } })
    client.getUpdates = vi.fn(() => new Promise(() => {}))
    client.getFile = vi.fn(async () => ({ file_unique_id: 'stable-tg-file', file_path: 'documents/file.txt' }))
    client.downloadFile = vi.fn(async () => Buffer.from('sample'))
    try {
      await service.start()
      const input = event(731, 42, '')
      const file = { ...input, message: { ...input.message, document: { file_id: 'private-file', file_unique_id: 'stable-tg-file', file_name: 'sample.txt' } } }
      await (channel as any).handleUpdate(file)
      const handle = originals[0].message.content.handle!
      const fetch = () => service.methods.fetch_media({ handle }) as Promise<{ status: string; file_path?: string }>
      const original = await fetch()
      expect(original.status).toBe('ready')
      expect(path.basename(original.file_path!)).toBe('stable-tg-file.txt')
      await service.stop()
      const stopped = await fetch()
      client.getMe.mockResolvedValueOnce({ id: 987, is_bot: true, username: 'same', first_name: 'same' })
      await service.start()
      const rebound = await fetch()
      expect([stopped.status, rebound.status]).toEqual(['failed', 'failed'])
      expect(stopped.file_path).toBeUndefined()
      expect(rebound.file_path).toBeUndefined()
      expect(client.getFile).toHaveBeenCalledTimes(1)
      expect(client.downloadFile).toHaveBeenCalledTimes(1)
    } finally { await service.stop() }
  })
  it('uses the authenticated stable Telegram file ID on retries and emits no second legacy event', async () => {
    const originals: SystemChannelOriginal[] = []
    const {channel,client,service,publish} = await platform({signal:new AbortController().signal,open:async()=>{},
      submit:async original => { originals.push(original); if (originals.length === 1) throw Error('receipt lost'); return received }})
    client.getUpdates = vi.fn(() => new Promise(() => {}))
    try {
      await service.start()
      const input = event(731,42,'hello')
      const file = {...input,message:{...input.message,document:{file_id:'platform-download-credential',file_unique_id:'stable-tg-file',
        file_name:'sample.txt',mime_type:'text/plain'},caption:'hello'}}
      await expect((channel as any).handleUpdate(file)).rejects.toThrow('receipt lost')
      await (channel as any).handleUpdate(file)
      expect(originals).toHaveLength(2)
      expect(originals[0]).toEqual(originals[1])
      expect(originals[1].attachment_ids).toEqual(['stable-tg-file'])
      expect(JSON.stringify(originals[1])).not.toContain('platform-download-credential')
      expect(publish).not.toHaveBeenCalled()
    } finally {await service.stop()}
  })
})
