import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { RpcError } from '@crabot/channel-sdk'

const sdkState = vi.hoisted(() => ({
  reply: vi.fn(),
  create: vi.fn(),
  list: vi.fn(),
}))

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Domain: { Feishu: 'feishu', Lark: 'lark' },
  Client: class MockLarkClient {
    im = {
      message: {
        create: sdkState.create,
        reply: sdkState.reply,
        get: vi.fn(),
        list: sdkState.list,
      },
      messageResource: { get: vi.fn() },
      chat: { list: vi.fn(async () => ({ data: { items: [], has_more: false } })), get: vi.fn() },
      chatMembers: { get: vi.fn() },
      image: { create: vi.fn() },
      file: { create: vi.fn() },
    }
    contact = { v3: { user: { get: vi.fn(), list: vi.fn() } } }
    request = vi.fn(async () => ({ code: 0 }))
  },
  WSClient: class MockWSClient {
    start() { return Promise.resolve() }
    close() { return Promise.resolve() }
  },
  EventDispatcher: class MockEventDispatcher {
    register() { return this }
  },
}))

import { FeishuChannel } from '../src/feishu-channel.js'
import { FeishuClient } from '../src/feishu-client.js'

function createChannelHarness(dir: string, onlyMentions = true) {
  const published: any[] = []
  const channel = new FeishuChannel({
    module_id: 'feishu-test',
    module_type: 'channel',
    version: '0.1.2',
    protocol_version: '0.1.12',
    data_dir: dir,
    feishu: {
      app_id: 'cli_bot_app',
      app_secret: 'sec',
      domain: 'feishu',
      only_respond_to_mentions: onlyMentions,
      markdown_format: 'auto',
    },
  }, {
    publishEvent: async (ev) => { published.push(ev) },
  })

  const mockClient = {
    getBotInfo: vi.fn(async () => ({ app_name: 'Crabot', open_id: 'ou_bot' })),
    getUser: vi.fn(async () => ({ name: 'Alice' })),
    getChat: vi.fn(async () => ({ name: 'Dev Group' })),
    getChatInfo: vi.fn(async () => ({ name: 'Dev Group' })),
    sendText: vi.fn(async () => ({ message_id: 'om_main_txt', create_time: '1700000001000' })),
    sendCard: vi.fn(async () => ({ message_id: 'om_main_card', create_time: '1700000001000' })),
    sendImage: vi.fn(async () => ({ message_id: 'om_main_img', create_time: '1700000001000' })),
    sendFile: vi.fn(async () => ({ message_id: 'om_main_file', create_time: '1700000001000' })),
    uploadImage: vi.fn(async () => 'img_key_1'),
    uploadFile: vi.fn(async () => 'file_key_1'),
    reply: vi.fn(async () => ({ message_id: 'om_reply_1', thread_id: 'omt_new', create_time: '1700000002000' })),
    listMessages: vi.fn(async () => ({ items: [], has_more: false })),
    getMessage: vi.fn(async () => null),
  }

  ;(channel as any).botOpenId = 'ou_bot'
  ;(channel as any).botName = 'Crabot'
  ;(channel as any).client = mockClient

  const internals = channel as any
  return { channel, internals, mockClient, published }
}

function makeSixTablesText(): string {
  const table = '| A | B |\n| --- | --- |\n| 1 | 2 |\n'
  return Array.from({ length: 6 }, (_, i) => `**Section ${i + 1}**\n${table}`).join('\n')
}

describe('FeishuClient thread transport', () => {
  it('preserves resp.data.thread_id on reply and passes container_id_type=thread on listMessages', async () => {
    sdkState.reply.mockResolvedValueOnce({
      code: 0,
      data: { message_id: 'om_r1', thread_id: 'omt_r1', create_time: '1700000000000' },
    })
    sdkState.list.mockResolvedValueOnce({
      code: 0,
      data: { items: [{ message_id: 'om_1', thread_id: 'omt_r1' }], has_more: false, page_token: undefined },
    })
    const client = new FeishuClient({ app_id: 'cli_a', app_secret: 'sec', domain: 'feishu' })
    const sent = await client.reply('om_root', 'text', JSON.stringify({ text: 'hi' }), true)
    expect(sent).toEqual({ message_id: 'om_r1', thread_id: 'omt_r1', create_time: '1700000000000' })
    expect(sdkState.reply).toHaveBeenCalledWith({
      path: { message_id: 'om_root' },
      data: { content: JSON.stringify({ text: 'hi' }), msg_type: 'text', reply_in_thread: true },
    })

    const listed = await client.listMessages({
      container_id_type: 'thread',
      container_id: 'omt_r1',
      page_size: 50,
      sort_type: 'ByCreateTimeDesc',
    })
    expect(listed.items).toHaveLength(1)
    expect(sdkState.list).toHaveBeenCalledWith({
      params: expect.objectContaining({
        container_id_type: 'thread',
        container_id: 'omt_r1',
        page_size: 50,
        sort_type: 'ByCreateTimeDesc',
      }),
    })
  })
})

describe('FeishuChannel thread support', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'feishu-thread-'))
  })

  afterEach(() => {
    vi.useRealTimers()
    fs.rmSync(tmpDir, { recursive: true, force: true })
  })

  it('declares thread in supported_features alongside mention/quote/reaction', () => {
    const { internals } = createChannelHarness(tmpDir)
    const caps = internals.handleGetCapabilities()
    expect(caps.supported_features).toEqual(expect.arrayContaining(['mention', 'quote', 'reaction', 'thread']))
  })

  it('maps inbound thread_id while retaining reply_to_message_id and root_message_id', async () => {
    const { internals, published } = createChannelHarness(tmpDir, false)
    await internals.handleMessageReceive({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: {
        message_id: 'om_msg_2',
        chat_id: 'oc_group_1',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: 'hello in thread' }),
        create_time: '1700000001000',
        parent_id: 'om_msg_1',
        root_id: 'om_msg_0',
        thread_id: 'omt_100',
      },
    })
    expect(published).toHaveLength(1)
    expect(published[0].payload.message.features).toMatchObject({
      is_mention_crab: false,
      reply_to_message_id: 'om_msg_1',
      root_message_id: 'om_msg_0',
      thread_id: 'omt_100',
    })

    const mapped = await internals.historyMapper({
      message_id: 'om_msg_3',
      msg_type: 'text',
      create_time: '1700000002000',
      sender: { id: 'ou_alice' },
      body: { content: JSON.stringify({ text: 'from history' }) },
      parent_id: 'om_msg_2',
      root_id: 'om_msg_0',
      thread_id: 'omt_100',
    })
    expect(mapped.features).toMatchObject({
      reply_to_message_id: 'om_msg_2',
      root_message_id: 'om_msg_0',
      thread_id: 'omt_100',
    })
  })

  it('routes outbound om_/omt_ threads through memory -> store -> remote anchor resolution and fixes quote_message_id', async () => {
    const { internals, mockClient } = createChannelHarness(tmpDir)
    const session = internals.sessionManager.upsert({
      platform_session_id: 'oc_g1',
      type: 'group',
      title: 'G1',
      sender_id: 'ou_alice',
      sender_name: 'Alice',
    }).session

    // 1. Initiate/reply via om_root -> returns canonical omt_new and caches anchor
    const started = await internals.handleSendMessage({
      session_id: session.id,
      content: { type: 'text', text: 'start thread' },
      features: { thread_id: 'om_root' },
    })
    expect(mockClient.reply).toHaveBeenCalledWith('om_root', 'text', JSON.stringify({ text: 'start thread' }), true)
    expect(started).toMatchObject({ platform_message_id: 'om_reply_1', thread_id: 'omt_new' })

    // 2. Subsequent send with omt_new hits Tier 1 memory cache without listMessages
    mockClient.reply.mockResolvedValueOnce({ message_id: 'om_reply_2', thread_id: 'omt_new', create_time: '1700000003000' })
    const continued = await internals.handleSendMessage({
      session_id: session.id,
      content: { type: 'text', text: 'follow thread' },
      features: { thread_id: 'omt_new' },
    })
    expect(mockClient.listMessages).not.toHaveBeenCalled()
    expect(mockClient.reply).toHaveBeenLastCalledWith('om_root', 'text', JSON.stringify({ text: 'follow thread' }), true)
    expect(continued.thread_id).toBe('omt_new')

    // 3. Restarted channel resolves omt_new from Tier 2 MessageStore without listMessages
    const restarted = createChannelHarness(tmpDir)
    restarted.mockClient.reply.mockResolvedValueOnce({ message_id: 'om_reply_3', thread_id: 'omt_new', create_time: '1700000004000' })
    await restarted.internals.handleSendMessage({
      session_id: session.id,
      content: { type: 'text', text: 'after restart' },
      features: { thread_id: 'omt_new' },
    })
    expect(restarted.mockClient.listMessages).not.toHaveBeenCalled()
    expect(restarted.mockClient.reply).toHaveBeenCalledWith('om_reply_1', 'text', JSON.stringify({ text: 'after restart' }), true)

    // 4. Cold omt_unknown resolves via Tier 3 listMessages(thread, asc, 1)
    restarted.mockClient.listMessages.mockResolvedValueOnce({
      items: [{ message_id: 'om_cold_root' }],
      has_more: false,
    })
    restarted.mockClient.reply.mockResolvedValueOnce({ message_id: 'om_reply_4', thread_id: 'omt_cold', create_time: '1700000005000' })
    await restarted.internals.handleSendMessage({
      session_id: session.id,
      content: { type: 'text', text: 'cold resolve' },
      features: { thread_id: 'omt_cold' },
    })
    expect(restarted.mockClient.listMessages).toHaveBeenCalledWith({
      container_id_type: 'thread',
      container_id: 'omt_cold',
      page_size: 1,
      sort_type: 'ByCreateTimeAsc',
    })
    expect(restarted.mockClient.reply).toHaveBeenLastCalledWith('om_cold_root', 'text', JSON.stringify({ text: 'cold resolve' }), true)

    // 5. Unresolvable omt_missing fails loudly and never falls back to main chat
    restarted.mockClient.listMessages.mockResolvedValueOnce({ items: [], has_more: false })
    await expect(restarted.internals.handleSendMessage({
      session_id: session.id,
      content: { type: 'text', text: 'should fail' },
      features: { thread_id: 'omt_missing' },
    })).rejects.toMatchObject({ code: 'CHANNEL_SEND_FAILED' })
    expect(restarted.mockClient.sendText).not.toHaveBeenCalled()
    expect(restarted.mockClient.sendCard).not.toHaveBeenCalled()

    // 6. Combining thread_id + quote_message_id replies to quoted target inside thread
    restarted.mockClient.reply.mockResolvedValueOnce({ message_id: 'om_reply_5', thread_id: 'omt_new', create_time: '1700000006000' })
    await restarted.internals.handleSendMessage({
      session_id: session.id,
      content: { type: 'text', text: 'quote in thread' },
      features: { thread_id: 'omt_new', quote_message_id: 'om_sub_target' },
    })
    expect(restarted.mockClient.reply).toHaveBeenLastCalledWith('om_sub_target', 'text', JSON.stringify({ text: 'quote in thread' }), true)

    // 7. quote_message_id alone replies with reply_in_thread=false (non-thread quote fix)
    restarted.mockClient.reply.mockResolvedValueOnce({ message_id: 'om_quote_only', create_time: '1700000007000' })
    const quoted = await restarted.internals.handleSendMessage({
      session_id: session.id,
      content: { type: 'text', text: 'plain quote' },
      features: { quote_message_id: 'om_chat_msg' },
    })
    expect(restarted.mockClient.reply).toHaveBeenLastCalledWith('om_chat_msg', 'text', JSON.stringify({ text: 'plain quote' }), false)
    expect(quoted.thread_id).toBeUndefined()
  })

  it('splits >5 tables into the same thread, routes media via reply, and validates thread_id', async () => {
    const { internals, mockClient } = createChannelHarness(tmpDir)
    const session = internals.sessionManager.upsert({
      platform_session_id: 'oc_g2',
      type: 'group',
      title: 'G2',
      sender_id: 'ou_alice',
      sender_name: 'Alice',
    }).session
    const imgPath = path.join(tmpDir, 'pic.png')
    fs.writeFileSync(imgPath, Buffer.from([1, 2, 3, 4]))

    mockClient.reply
      .mockResolvedValueOnce({ message_id: 'om_part_1', thread_id: 'omt_split', create_time: '1700000010000' })
      .mockResolvedValueOnce({ message_id: 'om_part_2', thread_id: 'omt_split', create_time: '1700000011000' })

    const res = await internals.handleSendMessage({
      session_id: session.id,
      content: { type: 'text', text: makeSixTablesText() },
      features: { thread_id: 'om_root_split' },
    })
    expect(mockClient.reply).toHaveBeenCalledTimes(2)
    expect(mockClient.reply.mock.calls[0][0]).toBe('om_root_split')
    expect(mockClient.reply.mock.calls[0][1]).toBe('interactive')
    expect(mockClient.reply.mock.calls[0][3]).toBe(true)
    expect(mockClient.reply.mock.calls[1][0]).toBe('om_part_1')
    expect(mockClient.reply.mock.calls[1][3]).toBe(true)
    expect(res).toMatchObject({ platform_message_id: 'om_part_2', thread_id: 'omt_split' })

    mockClient.reply.mockResolvedValueOnce({ message_id: 'om_img_reply', thread_id: 'omt_split', create_time: '1700000012000' })
    const imgRes = await internals.handleSendMessage({
      session_id: session.id,
      content: { type: 'image', file_path: imgPath },
      features: { thread_id: 'omt_split' },
    })
    expect(mockClient.reply).toHaveBeenLastCalledWith('om_root_split', 'image', JSON.stringify({ image_key: 'img_key_1' }), true)
    expect(imgRes.thread_id).toBe('omt_split')

    await expect(internals.handleSendMessage({
      session_id: session.id,
      content: { type: 'text', text: 'bad' },
      features: { thread_id: '   ' },
    })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })
  })

  it('queries get_history with thread_id without start/end params, stops early before after, and propagates PERMISSION_DENIED', async () => {
    const { internals, mockClient } = createChannelHarness(tmpDir)
    const privSession = internals.sessionManager.upsert({
      platform_session_id: 'ou_priv',
      type: 'private',
      title: 'Private',
      sender_id: 'ou_priv',
      sender_name: 'Priv',
    }).session

    await expect(internals.handleGetHistory({ session_id: privSession.id, thread_id: '  ' }))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT' })

    mockClient.listMessages
      .mockResolvedValueOnce({
        items: [
          { message_id: 'om_3', msg_type: 'text', create_time: String(Date.UTC(2026, 0, 1, 0, 3)), sender: { id: 'ou_u1' }, body: { content: JSON.stringify({ text: 'latest match' }) } },
          { message_id: 'om_1', msg_type: 'text', create_time: String(Date.UTC(2026, 0, 1, 0, 1)), sender: { id: 'ou_u1' }, body: { content: JSON.stringify({ text: 'too old' }) } },
        ],
        has_more: true,
        page_token: 'tok_2',
      })

    const hist = await internals.handleGetHistory({
      session_id: privSession.id,
      thread_id: 'omt_hist_1',
      time_range: { after: new Date(Date.UTC(2026, 0, 1, 0, 2)).toISOString() },
    })
    expect(mockClient.getMessage).not.toHaveBeenCalled()
    expect(mockClient.listMessages).toHaveBeenCalledTimes(1)
    expect(mockClient.listMessages).toHaveBeenCalledWith({
      container_id_type: 'thread',
      container_id: 'omt_hist_1',
      page_size: 50,
      sort_type: 'ByCreateTimeDesc',
      page_token: undefined,
    })
    expect(hist.items).toHaveLength(1)
    expect(hist.items[0]).toMatchObject({
      platform_message_id: 'om_3',
      features: { thread_id: 'omt_hist_1' },
    })

    mockClient.listMessages.mockRejectedValueOnce(new RpcError('PERMISSION_DENIED', 'missing scope'))
    await expect(internals.handleGetHistory({ session_id: privSession.id, thread_id: 'omt_hist_1' }))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' })
  })

  it('enforces D2 3-tier participation gate across botOpenId, app_id, @mention, negative cache, flip, and 3s timeout', async () => {
    const { internals, mockClient, published } = createChannelHarness(tmpDir, true)

    // Non-thread unmentioned group message is dropped without API calls
    await internals.handleMessageReceive({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: { message_id: 'om_main_1', chat_id: 'oc_g', chat_type: 'group', message_type: 'text', content: '{"text":"noise"}', create_time: '1700000000000' },
    })
    expect(published).toHaveLength(0)
    expect(mockClient.listMessages).not.toHaveBeenCalled()

    // Tier 3 matches sender.sender_type==='app' && sender.id===app_id
    mockClient.listMessages.mockResolvedValueOnce({
      items: [{ message_id: 'om_bot_app', sender: { id: 'cli_bot_app', sender_type: 'app' }, body: { content: '{}' } }],
      has_more: false,
    })
    await internals.handleMessageReceive({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: { message_id: 'om_f1', chat_id: 'oc_g', chat_type: 'group', message_type: 'text', content: '{"text":"follow"}', create_time: '1700000001000', thread_id: 'omt_app' },
    })
    expect(published).toHaveLength(1)
    expect(published[0].payload.message.features.is_mention_crab).toBe(false)
    expect(published[0].payload.message.features.thread_id).toBe('omt_app')

    // Tier 3 matches botOpenId or @mention in REST items
    mockClient.listMessages.mockResolvedValueOnce({
      items: [{ message_id: 'om_m1', sender: { id: 'ou_bob' }, mentions: [{ key: '@_user_1', id: 'ou_bot', id_type: 'open_id', name: 'Crabot' }], body: { content: '{}' } }],
      has_more: false,
    })
    await internals.handleMessageReceive({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: { message_id: 'om_f2', chat_id: 'oc_g', chat_type: 'group', message_type: 'text', content: '{"text":"follow 2"}', create_time: '1700000002000', thread_id: 'omt_mention_rest' },
    })
    expect(published).toHaveLength(2)

    // Tier 2 local MessageStore hit on restarted instance (after @bot inbound) skips remote check
    await internals.handleMessageReceive({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: {
        message_id: 'om_store_mention',
        chat_id: 'oc_g',
        chat_type: 'group',
        message_type: 'text',
        content: '{"text":"@_user_1 need help"}',
        create_time: '1700000002500',
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Crabot' }],
        thread_id: 'omt_store_hit',
      },
    })
    const restarted = createChannelHarness(tmpDir, true)
    await restarted.internals.handleMessageReceive({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: { message_id: 'om_f3', chat_id: 'oc_g', chat_type: 'group', message_type: 'text', content: '{"text":"after restart"}', create_time: '1700000003000', thread_id: 'omt_store_hit' },
    })
    expect(restarted.mockClient.listMessages).not.toHaveBeenCalled()
    expect(restarted.published).toHaveLength(1)
    expect(restarted.published[0].payload.message.features).toMatchObject({ is_mention_crab: false, thread_id: 'omt_store_hit' })

    // Negative cache: remote has no bot participation -> cached false, 2nd follow-up skips listMessages
    mockClient.listMessages.mockResolvedValueOnce({
      items: [{ message_id: 'om_other', sender: { id: 'ou_bob', sender_type: 'user' }, body: { content: '{}' } }],
      has_more: false,
    })
    await internals.handleMessageReceive({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: { message_id: 'om_u1', chat_id: 'oc_g', chat_type: 'group', message_type: 'text', content: '{"text":"nope"}', create_time: '1700000004000', thread_id: 'omt_unpart' },
    })
    await internals.handleMessageReceive({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: { message_id: 'om_u2', chat_id: 'oc_g', chat_type: 'group', message_type: 'text', content: '{"text":"still nope"}', create_time: '1700000005000', thread_id: 'omt_unpart' },
    })
    expect(published).toHaveLength(3)
    expect(mockClient.listMessages).toHaveBeenCalledTimes(3)

    // Flip negative cache via @bot inbound mention -> subsequent non-mention passes via Tier 1
    await internals.handleMessageReceive({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: {
        message_id: 'om_u3',
        chat_id: 'oc_g',
        chat_type: 'group',
        message_type: 'text',
        content: '{"text":"@_user_1 come here"}',
        create_time: '1700000006000',
        mentions: [{ key: '@_user_1', id: { open_id: 'ou_bot' }, name: 'Crabot' }],
        thread_id: 'omt_unpart',
      },
    })
    await internals.handleMessageReceive({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: { message_id: 'om_u4', chat_id: 'oc_g', chat_type: 'group', message_type: 'text', content: '{"text":"now admitted"}', create_time: '1700000007000', thread_id: 'omt_unpart' },
    })
    expect(published).toHaveLength(5)
    expect(published[4].payload.message.features.is_mention_crab).toBe(false)

    // Outbound send into negative-cached thread flips participation to true
    mockClient.listMessages.mockResolvedValueOnce({ items: [], has_more: false })
    await internals.handleMessageReceive({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: { message_id: 'om_neg', chat_id: 'oc_g', chat_type: 'group', message_type: 'text', content: '{"text":"ignored"}', create_time: '1700000008000', thread_id: 'omt_outbound_flip' },
    })
    const sess = internals.sessionManager.findByPlatformId('oc_g')!
    mockClient.reply.mockResolvedValueOnce({ message_id: 'om_out_1', thread_id: 'omt_outbound_flip', create_time: '1700000009000' })
    await internals.handleSendMessage({
      session_id: sess.id,
      content: { type: 'text', text: 'bot joins' },
      features: { thread_id: 'om_neg' },
    })
    await internals.handleMessageReceive({
      sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
      message: { message_id: 'om_neg2', chat_id: 'oc_g', chat_type: 'group', message_type: 'text', content: '{"text":"admitted after send"}', create_time: '1700000010000', thread_id: 'omt_outbound_flip' },
    })
    expect(published).toHaveLength(6)
    expect(published[5].payload.message.features.is_mention_crab).toBe(false)

    // 3s timeout fails closed without crashing
    vi.useFakeTimers()
    let markColdStarted!: () => void
    const coldCheckStarted = new Promise<void>((resolve) => { markColdStarted = resolve })
    mockClient.listMessages.mockImplementationOnce(() => {
      markColdStarted()
      return new Promise(() => {})
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const pending = internals.handleMessageReceive({
        sender: { sender_id: { open_id: 'ou_alice' }, sender_type: 'user' },
        message: { message_id: 'om_to', chat_id: 'oc_g', chat_type: 'group', message_type: 'text', content: '{"text":"timeout"}', create_time: '1700000011000', thread_id: 'omt_timeout' },
      })
      await coldCheckStarted
      await vi.advanceTimersByTimeAsync(3100)
      await pending
      expect(published).toHaveLength(6)
    } finally {
      vi.useRealTimers()
      warnSpy.mockRestore()
    }
  })
})
