import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import type { Socket } from 'socket.io-client'
import type { SystemChannelReceiver } from 'crabot-shared/dist/channel-plugin.js'
import { isSystemChannelIntakeParams, systemChannelOriginalSha256, type SystemChannelOriginal } from 'crabot-shared/dist/system-channel-intake.js'
import { WechatChannel } from '../src/wechat-channel.js'
import { WechatClient } from '../src/wechat-client.js'
import type { WechatRawEvent } from '../src/types.js'

type TestSocket = Socket & {
  onevent(packet: unknown): void
  onconnect(id: string, pid?: string): void
  onclose(reason: string): void
  packet(frame: unknown): void
}
let socket: TestSocket | undefined
let beforeNamespaceConnect: ((socket: TestSocket) => void) | undefined
const packets: unknown[] = []
vi.mock('socket.io-client', async load => {
  const sdk = await load<typeof import('socket.io-client')>()
  return {
    ...sdk, io(_url: string, opts: { autoConnect?: boolean }) {
      const manager = new sdk.Manager('https://connector.invalid', { autoConnect: false, reconnection: false })
      const active = manager.socket('/puppet-events') as unknown as TestSocket
      active.packet = packet => { packets.push(packet) }
      active.connect = () => {
        beforeNamespaceConnect?.(active)
        active.onconnect('connection-a')
        return active
      }
      if (opts.autoConnect !== false) queueMicrotask(() => { active.connect() })
      socket = active
      return active
    }
  }
})
const service = 'https://connector.invalid'
const account = { platform_service_id: createHash('sha256').update(service).digest('hex'), platform_account_id: 'wxid_bot', platform_bot_id: 'puppet' }
const puppet = { id: 'puppet', wechatUsername: 'wxid_bot', wechatNickname: 'display', status: 'online', wechatLoggedIn: true, lastSeenAt: null }
function event(text = '原微信正文'): WechatRawEvent {
  return {
    eventId: 'broadcast-1', timestamp: 1797379200000, puppet: { puppetId: 'puppet', wxid: 'wxid_bot', nickname: 'robot' },
    message: { id: 'db-id', msgSvrId: 'different-server-id', type: 0, createTime: '1797379200', content: { type: 0, text } },
    conversation: { id: 'wxid_person', name: 'person', isGroup: false }, sender: { wxid: 'wxid_person', name: 'person' }
  }
}
function record(): Record<string, unknown> {
  return { id: 'db-id', fieldTalker: 'wxid_person', fieldIsSend: 0, fieldType: 0, fieldCreateTime: '1797379200000', content: { type: 0, text: '原微信正文' } }
}
function deferred() {
  let release!: () => void
  const promise = new Promise<void>(resolve => { release = resolve })
  return { promise, release }
}
describe('受管微信从已认证原连接器收件', () => {
  let dir: string, channel: WechatChannel, controller: AbortController
  const open = vi.fn(async () => { })
  const submit = vi.fn(async (original: SystemChannelOriginal) => {
    if (!isSystemChannelIntakeParams({ action: 'submit', account, original })) throw Error('invalid original')
    return { state: 'accepted' as const, receipt_id: 'receipt', original_sha256: systemChannelOriginalSha256(account, original) }
  })
  const published = vi.fn(async () => 1)
  beforeEach(() => {
    socket = undefined
    beforeNamespaceConnect = undefined
    packets.length = 0
    open.mockClear()
    submit.mockClear()
    published.mockClear()
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'crabot-system-wechat-')))
    controller = new AbortController()
    const receiver: SystemChannelReceiver = { signal: controller.signal, open, submit }
    channel = new WechatChannel({
      module_id: 'channel-test', module_type: 'channel', version: 'fixture', protocol_version: '0.1.0', port: 1, data_dir: dir,
      wechat: { connector_url: service + '/puppet-events', api_key: 'synthetic' }
    }, receiver)
    Object.assign(channel, { rpcClient: { publishEvent: published } })
    vi.spyOn(WechatClient.prototype, 'getPuppet').mockResolvedValue(puppet)
    vi.spyOn(WechatClient.prototype, 'getMessageById').mockResolvedValue(record())
    vi.spyOn(WechatClient.prototype, 'listGroups').mockResolvedValue({ items: [], pagination: { page: 1, pageSize: 50, total: 0, totalPages: 0 } })
  })
  afterEach(async () => {
    controller.abort()
    await channel.channelService().stop()
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  function deliver(raw: WechatRawEvent) {
    const spy = vi.spyOn(channel as unknown as { handleWechatEvent(e: WechatRawEvent): Promise<void> }, 'handleWechatEvent')
    socket!.onevent({ id: 71, data: ['wechat_message', raw] })
    return spy.mock.results.at(-1)!.value
  }
  it('本人后台确认绑定后才创建原 Socket.IO 订阅', async () => {
    const entered = deferred(), ready = deferred()
    open.mockImplementationOnce(async () => {
      entered.release()
      await ready.promise
    })
    const started = channel.channelService().start()
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith(account), { timeout: 550 })
    await entered.promise
    expect(socket).toBeUndefined()
    ready.release()
    await started
    expect(socket!.connected).toBe(true)
  })
  it.each([false, 'false'])('原 Puppet 登录字段 %j 须保持暂停，未订阅、未请求本人受理', async value => {
    vi.mocked(WechatClient.prototype.getPuppet).mockResolvedValue({ ...puppet, wechatLoggedIn: value as boolean })
    await expect(channel.channelService().start()).rejects.toThrow()
    expect(open).not.toHaveBeenCalled()
    expect(socket).toBeUndefined()
  })
  it('本人后台拒绝开放时不订阅平台广播', async () => {
    open.mockRejectedValueOnce(new Error('收件目录不可用'))
    await expect(channel.channelService().start()).rejects.toThrow('收件目录不可用')
    expect(socket).toBeUndefined()
    expect(packets).toEqual([])
  })
  it('SDK 在 connect 通知前释放本次握手已缓存的广播，仍可保存；上次握手缓存不能借新连接', async () => {
    const raw = event()
    beforeNamespaceConnect = active => {
      active.onevent({ id: 69, data: ['wechat_message', { ...raw, message: { ...raw.message, id: 'previous-connection' } }] })
      active.onclose('transport close')
      active.onevent({ id: 70, data: ['wechat_message', raw] })
    }
    await channel.channelService().start()
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1), { timeout: 550 })
    expect(WechatClient.prototype.getMessageById).not.toHaveBeenCalledWith('previous-connection')
    expect(submit.mock.calls[0][0].message.platform_message_id).toBe('db-id')
    expect(packets).toEqual([])
  })
  it('真实 SDK 仅在本机产生一次提交；独立确认帧对照区分上游广播', async () => {
    await channel.channelService().start()
    const gate = deferred()
    submit.mockImplementationOnce(async original => {
      await gate.promise
      return { state: 'accepted', receipt_id: 'receipt', original_sha256: systemChannelOriginalSha256(account, original) }
    })
    const done = deliver(event())
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1), { timeout: 550 })
    expect(packets).toEqual([])
    expect(published).not.toHaveBeenCalled()
    gate.release()
    await done
    expect(submit.mock.calls[0][0]).toMatchObject({
      kind: 'original', platform_session_id: 'wxid_person',
      message: { platform_message_id: 'db-id', content: { text: '原微信正文' }, sender: { platform_user_id: 'wxid_person' } }
    })
    expect(WechatClient.prototype.getMessageById).toHaveBeenCalledWith('db-id')
    expect(packets).toEqual([])
    socket!.on('control', (_value, ack) => ack())
    socket!.onevent({ id: 72, data: ['control', {}] })
    expect(packets).toEqual([expect.objectContaining({ type: 3, id: 72 })])
  })
  it.each([
    ['原 ID', { id: 'different' }], ['会话', { fieldTalker: 'other' }], ['自己发出', { fieldIsSend: 1 }], ['时间', { fieldCreateTime: 'broken' }],
    ['正文', { content: { type: 0, text: 'replacement' } }], ['媒体冒充文字', { fieldType: 9 }],
  ] as const)('数据库%s不匹配不受理', async (_label, override) => {
    vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue({ ...record(), ...override })
    await channel.channelService().start()
    await expect(deliver(event())).rejects.toThrow()
    expect(submit).not.toHaveBeenCalled()
    expect(published).not.toHaveBeenCalled()
    expect(packets).toEqual([])
  })
  it('从相邻 Puppet、其它微信账号或非本人的群发言人均不能借原订阅', async () => {
    await channel.channelService().start()
    for (const mutated of [
      { ...event(), puppet: { ...event().puppet, puppetId: 'other' } },
      { ...event(), puppet: { ...event().puppet, wxid: 'other' } },
      { ...event(), conversation: { id: 'room@chatroom', name: 'room', isGroup: true } }
    ]) {
      vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue({
        ...record(), fieldTalker: mutated.conversation.id,
        content: { type: 0, text: '原微信正文', group_sender: 'other-speaker' }
      })
      await expect(deliver(mutated)).rejects.toThrow()
    }
    expect(submit).not.toHaveBeenCalled()
  })
  it('重连后原读取迟到不能交给新连接，新广播可重新读原数据库消息', async () => {
    await channel.channelService().start()
    const entered = deferred(), release = deferred()
    vi.mocked(WechatClient.prototype.getMessageById).mockImplementationOnce(async () => {
      entered.release()
      await release.promise
      return record()
    })
    const pending = deliver(event())
    await vi.waitFor(() => expect(WechatClient.prototype.getMessageById).toHaveBeenCalled(), { timeout: 550 })
    await entered.promise
    socket!.onclose('transport close')
    socket!.onconnect('connection-b')
    release.release()
    await expect(pending).rejects.toThrow()
    expect(submit).not.toHaveBeenCalled()
    await deliver({ ...event(), eventId: 'broadcast-2' })
    expect(submit).toHaveBeenCalledTimes(1)
    expect(packets).toEqual([])
  })
  it('同一连接器换登录账号后，原广播不能在本地新建会话', async () => {
    await channel.channelService().start()
    vi.mocked(WechatClient.prototype.getPuppet).mockResolvedValue({ ...puppet, wechatUsername: 'different-account' })
    await expect(deliver(event())).rejects.toThrow()
    const sessions = (channel as unknown as { sessionManager: { listSessions(): unknown[] } }).sessionManager.listSessions()
    expect(sessions).toEqual([])
    expect(submit).not.toHaveBeenCalled()
    expect(packets).toEqual([])
  })
  it('本机收据丢失后不会确认或主动重投；新上游广播保留数据库原号', async () => {
    await channel.channelService().start()
    submit.mockRejectedValueOnce(new Error('上次回执丢失'))
    await expect(deliver(event())).rejects.toThrow()
    expect(submit).toHaveBeenCalledTimes(1)
    expect(packets).toEqual([])
    await deliver({ ...event(), eventId: 'different-envelope' })
    expect(submit.mock.calls).toHaveLength(2)
    expect(submit.mock.calls[0][0]).toEqual(submit.mock.calls[1][0])
    expect(packets).toEqual([])
  })
  it('受理文件只封存原数据库引用；按需下载核回本人账号、会话和同一原件', async () => {
    const raw = event()
    raw.message = { ...raw.message, type: 9, content: { type: 9, file_name: 'note.txt', file_size: 4, file_url: 'https://unused.invalid/event-link' } }
    const fileRow = { ...record(), fieldType: 9, content: { ...raw.message.content, file_url: 'https://original.invalid/source?temporary=private' } }
    vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue(fileRow)
    const download = vi.fn(async () => new Response('data'))
    vi.stubGlobal('fetch', download)
    await channel.channelService().start()
    await deliver(raw)
    const item = submit.mock.calls[0]![0], handle = item.message.content.handle!
    expect(item.attachment_ids).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/)])
    expect(item.message.content).toEqual({ type: 'file', text: 'note.txt', filename: 'note.txt', size: 4, handle, status: 'not_fetched' })
    expect(readFileSync(join(dir, 'media-handles.json'), 'utf8')).not.toMatch(/original\.invalid|unused\.invalid|temporary|synthetic/)
    expect(download).not.toHaveBeenCalled()
    const fetchMedia = channel.channelService().methods.fetch_media
    const result = await fetchMedia({ handle })
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'ready', size: 4 })
    expect(readFileSync(result.file_path, 'utf8')).toBe('data')
    expect(String(download.mock.calls[0]![0])).toBe(fileRow.content.file_url)
    expect(await fetchMedia({ handle })).toEqual(result)
    writeFileSync(result.file_path, 'evil')
    expect(await fetchMedia({ handle })).toMatchObject({ status: 'failed' })
    expect(readFileSync(result.file_path, 'utf8')).toBe('evil')
    writeFileSync(result.file_path, 'data')
    expect(await fetchMedia({ handle })).toEqual(result)
    for (const changed of [{ fieldCreateTime: '1797379201000' }, { content: { ...fileRow.content, group_sender: 'other' } }]) {
      vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue({ ...fileRow, ...changed })
      expect(await fetchMedia({ handle })).toMatchObject({ status: 'failed' })
    }
    vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue(fileRow)
    vi.mocked(WechatClient.prototype.getPuppet).mockResolvedValue({ ...puppet, wechatUsername: 'other' })
    expect(await fetchMedia({ handle })).toMatchObject({ status: 'failed' })
    expect(download).toHaveBeenCalledTimes(1)
    expect(packets).toEqual([])
  })
  it('迟到的原件下载不可在停用后发布或写入；源 URL 及字节数不能由广播覆盖', async () => {
    const raw = event()
    raw.message = { ...raw.message, type: 9, content: { type: 9, file_name: 'note.txt', file_size: 4 } }
    vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue({
      ...record(), fieldType: 9,
      content: { ...raw.message.content, file_url: 'https://asset.invalid/qa' }
    })
    const download = vi.fn(async () => new Response('wrong size'))
    vi.stubGlobal('fetch', download)
    await channel.channelService().start()
    await deliver(raw)
    const handle = submit.mock.calls[0]![0].message.content.handle
    const fetchMedia = channel.channelService().methods.fetch_media
    expect(await fetchMedia({ handle })).toMatchObject({ status: 'failed' })
    const entered = deferred(), release = deferred()
    download.mockImplementationOnce(async () => {
      entered.release()
      await release.promise
      return new Response('data')
    })
    const pending = fetchMedia({ handle })
    await entered.promise
    await channel.channelService().stop()
    release.release()
    expect(await pending).toMatchObject({ status: 'failed' })
    expect(published).not.toHaveBeenCalled()
    expect(packets).toEqual([{ type: 1 }])
  })
  it('原库文件大小、文件名不匹配时不登记句柄或报告受理', async () => {
    const raw = event()
    raw.message = { ...raw.message, type: 9, content: { type: 9, file_size: 5, file_name: 'name.txt' } }
    await channel.channelService().start()
    for (const changes of [{ file_size: 4 }, { file_name: 'other.txt' }]) {
      vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue({ ...record(), fieldType: 9, content: { ...raw.message.content, ...changes } })
      await expect(deliver(raw)).rejects.toThrow()
    }
    expect(submit).not.toHaveBeenCalled()
    expect(published).not.toHaveBeenCalled()
  })
  it('图片仍按需获取，收到后不下载；高清可用时只取原会话当前版本，换绑或篡改的缓存不能返回', async () => {
    const raw = event()
    raw.message = { ...raw.message, type: 1, content: { type: 1, image_origin: 0, resource_url: 'https://stale.invalid/event?temporary=old' } }
    const imageRow = (quality: number) => ({
      ...record(), fieldType: 1, content: {
        type: 1, image_origin: quality, resource_url: 'https://current.invalid/asset?temporary=' + quality,
      }
    })
    const original = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 13])
    const download = vi.fn(async () => new Response(original))
    vi.stubGlobal('fetch', download)
    vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue(imageRow(0))
    await channel.channelService().start()
    await deliver(raw)
    const receipt = submit.mock.calls[0][0], params = { session_id: receipt.message.session.session_id, platform_message_id: 'db-id', quality: 'hd' }
    expect(receipt.message.content).toEqual({ type: 'image', text: '', image_quality: 'thumbnail', handle: expect.stringMatching(/^fm_/) })
    expect(receipt.attachment_ids).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/)])
    expect(JSON.stringify(receipt) + readFileSync(join(dir, 'media-handles.json'), 'utf8')).not.toMatch(/temporary|current\.invalid|stale\.invalid/)
    const methods = channel.channelService().methods
    expect(await methods.fetch_media({ handle: receipt.message.content.handle })).toMatchObject({ status: 'failed' })
    expect(await methods.fetch_image(params)).toEqual({ status: 'not_ready', image_quality: 'thumbnail' })
    expect(download).not.toHaveBeenCalled()
    vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue(imageRow(1))
    const ready = await methods.fetch_image(params)
    expect(ready).toMatchObject({ status: 'ready', image_quality: 'hd', size: 9 })
    expect(readFileSync(ready.file_path)).toEqual(original)
    expect(String(download.mock.calls[0][0])).toBe(imageRow(1).content.resource_url)
    expect(await methods.fetch_image(params)).toEqual(ready)
    expect(download).toHaveBeenCalledTimes(1)
    vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue({ ...imageRow(1), puppetId: 'puppet', fieldCreateTime: '1797379199000' })
    expect(await methods.fetch_image(params)).toMatchObject({ status: 'failed' })
    vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue(imageRow(1))
    writeFileSync(ready.file_path, Buffer.alloc(9))
    expect(await methods.fetch_image(params)).toMatchObject({ status: 'failed' })
    writeFileSync(ready.file_path, original)
    vi.mocked(WechatClient.prototype.getPuppet).mockResolvedValue({ ...puppet, id: 'replacement' })
    expect(await methods.fetch_image(params)).toMatchObject({ status: 'failed' })
    expect(download).toHaveBeenCalledTimes(1)
    expect(packets).toEqual([])
  })
  it('可按原号查到的一张图不属于已核原件时，不能以另一个账号或会话的旧编号取图', async () => {
    const row = { ...record(), id: 'different-image', fieldType: 1, content: { type: 1, image_origin: 1, resource_url: 'https://never.invalid/photo' } }
    vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue(row)
    const download = vi.fn(async () => new Response('not a photo'))
    vi.stubGlobal('fetch', download)
    await channel.channelService().start()
    const created = await channel.channelService().methods.find_or_create_private_session({ platform_user_id: 'wxid_person' })
    expect(await channel.channelService().methods.fetch_image({ session_id: created.session.id, platform_message_id: 'different-image', quality: 'hd' })).toMatchObject({ status: 'failed' })
    expect(download).not.toHaveBeenCalled()
  })
  it('历史消息能由当前授权的 Puppet ID、数据库原号和会话共同核实的仍可取图', async () => {
    const row = { ...record(), puppetId: 'puppet', fieldType: 1, content: { type: 1, image_origin: 1, resource_url: 'https://fixture.invalid/original' } }
    vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue(row)
    const download = vi.fn(async () => new Response(Buffer.from([255, 216, 255, 2])))
    vi.stubGlobal('fetch', download)
    await channel.channelService().start()
    const created = await channel.channelService().methods.find_or_create_private_session({ platform_user_id: 'wxid_person' })
    const params = { session_id: created.session.id, platform_message_id: 'db-id', quality: 'hd' }
    expect(await channel.channelService().methods.fetch_image(params)).toMatchObject({ status: 'ready', size: 4 })
    vi.mocked(WechatClient.prototype.getMessageById).mockResolvedValue({ ...row, puppetId: 'other' })
    expect(await channel.channelService().methods.fetch_image(params)).toMatchObject({ status: 'failed' })
    expect(download).toHaveBeenCalledTimes(1)
  })
})
