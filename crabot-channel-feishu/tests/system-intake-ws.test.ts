import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as lark from '@larksuiteoapi/node-sdk'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { SystemChannelReceiver } from 'crabot-shared/dist/channel-plugin.js'
import { isSystemChannelIntakeParams, systemChannelOriginalSha256, type SystemChannelOriginal } from 'crabot-shared/dist/system-channel-intake.js'
import { FeishuChannel } from '../src/feishu-channel'
import { FeishuClient } from '../src/feishu-client'
import { WsSubscriber } from '../src/ws-subscriber'

const binding = { platform_account_id: 'app', platform_service_id: 'feishu', platform_bot_id: 'bot' }
const now = '1797379200000'
function input(text = 'original text') {
  return {
    schema: '2.0', header: { event_type: 'im.message.receive_v1', app_id: 'app', tenant_key: 'tenant', event_id: 'delivery' },
    event: {
      sender: { sender_type: 'user', sender_id: { open_id: 'speaker' }, tenant_key: 'tenant' },
      message: {
        message_id: 'om_original', create_time: now, chat_id: 'oc_chat', chat_type: 'p2p', message_type: 'text',
        content: JSON.stringify({ text }), parent_id: 'om_parent', thread_id: 'omt_thread'
      }
    }
  }
}

describe('managed Feishu original SDK response', () => {
  let dir: string, channel: FeishuChannel, dispatcher: lark.EventDispatcher, controller: AbortController
  let sdk: { handleEventData(frame: unknown): Promise<void>; eventDispatcher: lark.EventDispatcher; sendMessage(frame: { payload: Uint8Array }): void }
  const open = vi.fn(async () => { })
  const submit = vi.fn(async (original: SystemChannelOriginal) => {
    if (!isSystemChannelIntakeParams({ action: 'submit', account: binding, original })) throw Error('bad original')
    return { state: 'accepted' as const, receipt_id: 'receipt', original_sha256: systemChannelOriginalSha256(binding, original) }
  })
  const published = vi.fn(async () => { })
  const acknowledgements: number[] = []
  const frame = (payload: unknown) => sdk.handleEventData({
    headers: Object.entries({ type: 'event', message_id: 'frame', seq: '0', sum: '1', trace_id: 'synthetic' }).map(([key, value]) => ({ key, value })),
    payload: Buffer.from(JSON.stringify(payload))
  })
  beforeEach(() => {
    // The SDK owns an interval in its data cache. Only the synthetic frame and original SDK dispatcher run.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cq-lark-'))
    controller = new AbortController()
    open.mockClear()
    submit.mockClear()
    published.mockClear()
    acknowledgements.length = 0
    vi.spyOn(FeishuClient.prototype, 'getBotInfo').mockResolvedValue({ app_id: 'app', open_id: 'bot', app_name: 'display' })
    vi.spyOn(FeishuClient.prototype, 'getUser').mockResolvedValue({ open_id: 'speaker', name: 'test sender' })
    vi.spyOn(FeishuClient.prototype, 'listChats').mockResolvedValue({ items: [] })
    vi.spyOn(WsSubscriber.prototype, 'start').mockImplementation(async d => { dispatcher = d })
    const receiver: SystemChannelReceiver = { signal: controller.signal, open, submit }
    channel = new FeishuChannel({
      module_id: 'channel-test', module_type: 'channel', version: 'fixture', protocol_version: '0.1.0', data_dir: dir,
      feishu: { app_id: 'app', app_secret: 'synthetic', domain: 'feishu', only_respond_to_mentions: false, markdown_format: 'auto' }
    },
      { publishEvent: published }, receiver)
    sdk = new lark.WSClient({ appId: 'app', appSecret: 'synthetic', logger: { info() { }, warn() { }, error() { }, debug() { }, trace() { } } }) as unknown as typeof sdk
    sdk.sendMessage = frame => { acknowledgements.push(JSON.parse(Buffer.from(frame.payload).toString()).code) }
  })
  afterEach(async () => {
    controller.abort()
    await channel.stop()
    fs.rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
    vi.useRealTimers()
  })
  it('opens only the matching authenticated service, app and Bot before starting consumption', async () => {
    vi.mocked(FeishuClient.prototype.getBotInfo).mockResolvedValueOnce({ app_id: 'other', open_id: 'bot', app_name: 'irrelevant' })
    await expect(channel.start()).rejects.toThrow()
    expect(open).not.toHaveBeenCalled()
    expect(WsSubscriber.prototype.start).not.toHaveBeenCalled()
  })
  it('makes real SDK code 200 wait for original durable acceptance and preserves the sender, chat, tenant and thread', async () => {
    const entered = Promise.withResolvers<void>(), accepted = Promise.withResolvers<void>()
    submit.mockImplementationOnce(async original => {
      if (!isSystemChannelIntakeParams({ action: 'submit', account: binding, original })) throw Error('bad original')
      entered.resolve()
      await accepted.promise
      return { state: 'accepted', receipt_id: 'original', original_sha256: systemChannelOriginalSha256(binding, original) }
    })
    await channel.start()
    expect(open).toHaveBeenCalledWith(binding)
    sdk.eventDispatcher = dispatcher
    const ack = frame(input())
    await entered.promise
    expect(acknowledgements).toEqual([])
    expect(submit.mock.calls[0][0]).toMatchObject({
      kind: 'original', platform_session_id: 'oc_chat', platform_tenant_id: 'tenant',
      message: {
        platform_message_id: 'om_original', sender: { platform_user_id: 'speaker' }, content: { text: 'original text' },
        features: { thread_id: 'omt_thread', reply_to_message_id: 'om_parent' }
      }
    })
    accepted.resolve()
    await ack
    expect(acknowledgements).toEqual([200])
    expect(published.mock.calls.some(args => (args[0] as any)?.type === 'channel.message_received')).toBe(false)
  })
  it('preserves stable original file and image identity without disclosing a download key or overwriting a sibling', async () => {
    const download = vi.spyOn(FeishuClient.prototype, 'downloadResource')
      .mockResolvedValue(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]))
    await channel.start()
    sdk.eventDispatcher = dispatcher
    const image = input()
    image.event.message.message_type = 'image'
    image.event.message.content = JSON.stringify({ image_key: 'private-image-resource' })
    await frame(image)
    expect(acknowledgements).toEqual([200])
    const first = submit.mock.calls[0][0]
    expect(first.attachment_ids).toHaveLength(1)
    expect(first.attachment_ids![0]).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify(first)).not.toContain('private-image-resource')
    expect(path.basename(first.message.content.file_path!).split('.')[0]).toBe(first.attachment_ids![0])
    download.mockResolvedValueOnce(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9]))
    await frame(image)
    expect(acknowledgements).toEqual([200, 500])
    expect(fs.readFileSync(first.message.content.file_path!)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]))
    const file = input()
    file.event.message.message_id = 'om_file'
    file.event.message.message_type = 'file'
    file.event.message.content = JSON.stringify({ file_key: 'private-file-resource', file_name: 'report.txt', file_size: 8 })
    await frame(file)
    await frame(file)
    expect(acknowledgements).toEqual([200, 500, 200, 200])
    const [f1, f2] = submit.mock.calls.slice(-2).map(([m]) => m)
    expect(f1.attachment_ids![0]).toMatch(/^[a-f0-9]{64}$/)
    expect(f2.message.content.handle).toBe(f1.message.content.handle)
    expect(JSON.stringify(f1)).not.toContain('private-file-resource')
    const record = JSON.parse(fs.readFileSync(path.join(dir, 'media-handles.json'), 'utf8'))[f1.message.content.handle!]
    expect(record).toMatchObject({
      session_id: f1.message.session.session_id, credential: {
        platform_account_id: 'app', platform_service_id: 'feishu',
        platform_bot_id: 'bot', platform_tenant_id: 'tenant', platform_session_id: 'oc_chat', platform_message_id: 'om_file',
        file_key: 'private-file-resource', file_unique_id: f1.attachment_ids![0]
      }
    })
  })
  it('checks the authenticated bot before exposing even an already cached ordinary file', async () => {
    const download = vi.spyOn(FeishuClient.prototype, 'downloadResource').mockResolvedValue(Buffer.from('contents'))
    await channel.start()
    sdk.eventDispatcher = dispatcher
    const file = input()
    file.event.message.message_id = 'om_file'
    file.event.message.message_type = 'file'
    file.event.message.content = JSON.stringify({ file_key: 'private-resource', file_name: 'report.txt', file_size: 8 })
    await frame(file)
    const original = submit.mock.calls[0][0]
    const handle = original.message.content.handle!
    const saved = await channel.methods.fetch_media({ handle })
    expect(saved.status).toBe('ready')
    expect(fs.readFileSync(saved.file_path!, 'utf8')).toBe('contents')
    expect(download).toHaveBeenCalledTimes(1)
    await channel.stop()
    vi.mocked(FeishuClient.prototype.getBotInfo).mockResolvedValueOnce({ app_id: 'app', open_id: 'different-bot', app_name: 'unchanged display' })
    await channel.start()
    const reread = await channel.methods.fetch_media({ handle })
    expect(reread.status).toBe('failed')
    expect(reread.file_path).toBeUndefined()
    expect(reread.error).toContain('重发')
    expect(download).toHaveBeenCalledTimes(1)
    expect(path.basename(saved.file_path!)).toBe(original.attachment_ids![0] + '.txt')
  })
  it('returns real SDK 500 on lost receipt, wrong original app, missing tenant, or stopped source', async () => {
    await channel.start()
    sdk.eventDispatcher = dispatcher
    submit.mockRejectedValueOnce(new Error('lost private receipt'))
    await frame(input())
    const other = input()
    other.header.app_id = 'other'
    await frame(other)
    const unknown = input()
    unknown.header.tenant_key = ''
    await frame(unknown)
    controller.abort()
    await frame(input())
    expect(acknowledgements).toEqual([500, 500, 500, 500])
    expect(submit).toHaveBeenCalledTimes(1)
  })
})
