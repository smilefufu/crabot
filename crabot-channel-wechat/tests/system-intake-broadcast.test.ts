import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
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
const packets: unknown[] = []
vi.mock('socket.io-client', async load => {
  const sdk = await load<typeof import('socket.io-client')>()
  return {
    ...sdk, io(_url: string, opts: { autoConnect?: boolean }) {
      const manager = new sdk.Manager('https://connector.invalid', { autoConnect: false, reconnection: false })
      const active = manager.socket('/puppet-events') as unknown as TestSocket
      active.packet = packet => { packets.push(packet) }
      active.connect = () => {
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
    packets.length = 0
    open.mockClear()
    submit.mockClear()
    published.mockClear()
    dir = mkdtempSync(join(tmpdir(), 'crabot-system-wechat-'))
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
})
