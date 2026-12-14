import { describe, expect, it, vi } from 'vitest'
import { buildWorkerMessagingTools } from '../../src/mcp/crab-messaging.js'

function findTool(tools: ReturnType<typeof buildWorkerMessagingTools>, name: string) {
  const tool = tools.find((item) => item.name === name)
  if (!tool) throw new Error(`tool ${name} not found`)
  return tool
}

function parse(out: Awaited<ReturnType<ReturnType<typeof buildWorkerMessagingTools>[number]['handler']>>) {
  return JSON.parse((out as { content: Array<{ text: string }> }).content[0].text) as Record<string, unknown>
}

describe('crab-messaging thread support', () => {
  it('send_message 透传 trim 后的 thread_id 至 features 并回传 thread_id，非法空串零 RPC 拒绝', async () => {
    const captured: Array<{ port: number; method: string; payload: unknown }> = []
    const call = vi.fn(async (port: number, method: string, payload: unknown) => {
      captured.push({ port, method, payload })
      if (method === 'get_capabilities') return { supported_features: ['thread'] }
      if (method === 'send_message') {
        return { platform_message_id: 'om_sent_1', sent_at: '2026-12-14T10:00:00.000Z', thread_id: 'omt_1' }
      }
      return { friend: null }
    })

    const tools = buildWorkerMessagingTools({
      rpcClient: { call } as never,
      moduleId: 'agent-test',
      getAdminPort: async () => 19001,
      resolveChannelPort: async () => 19010,
    } as never)

    const sendMessage = findTool(tools, 'send_message')
    const invalidRes = await sendMessage.handler({
      channel_id: 'feishu-1',
      session_id: 'oc_group_1',
      content: 'hello',
      thread_id: '   ',
    })
    expect(invalidRes.isError).toBe(true)
    expect(parse(invalidRes).error).toContain('thread_id')
    expect(call).not.toHaveBeenCalled()

    const okRes = await sendMessage.handler({
      channel_id: 'feishu-1',
      session_id: 'oc_group_1',
      content: '在话题中跟帖',
      thread_id: ' omt_1 ',
    })
    expect(okRes.isError).not.toBe(true)
    expect(parse(okRes)).toEqual({
      platform_message_id: 'om_sent_1',
      sent_at: '2026-12-14T10:00:00.000Z',
      thread_id: 'omt_1',
    })
    const sendRpc = captured.find((item) => item.method === 'send_message')
    expect(sendRpc?.payload).toMatchObject({
      session_id: 'oc_group_1',
      features: { thread_id: 'omt_1' },
    })
  })

  it('get_history 透传 thread_id、拒绝空串且仅在存在时暴露 thread_id 与 reply_to_message_id', async () => {
    const captured: Array<{ method: string; payload: unknown }> = []
    const call = vi.fn(async (_port: number, method: string, payload: unknown) => {
      captured.push({ method, payload })
      if (method === 'get_history') {
        return {
          items: [
            {
              platform_message_id: 'om_1',
              sender: { platform_user_id: 'ou_1', platform_display_name: 'Alice' },
              content: { type: 'text', text: '根消息' },
              features: { thread_id: 'omt_1', reply_to_message_id: 'om_0' },
              platform_timestamp: '2026-12-14T10:00:00.000Z',
            },
            {
              platform_message_id: 'om_2',
              sender: { platform_user_id: 'ou_2', platform_display_name: 'Bob' },
              content: { type: 'text', text: '无回复指针消息' },
              features: {},
              platform_timestamp: '2026-12-14T10:01:00.000Z',
            },
          ],
          total: 2,
          has_more: false,
        }
      }
      return { friend: null }
    })

    const tools = buildWorkerMessagingTools({
      rpcClient: { call } as never,
      moduleId: 'agent-test',
      getAdminPort: async () => 19001,
      resolveChannelPort: async () => 19010,
    } as never)

    const getHistory = findTool(tools, 'get_history')
    const invalidRes = await getHistory.handler({
      channel_id: 'slack-1',
      session_id: 'C123',
      thread_id: '',
    })
    expect(invalidRes.isError).toBe(true)
    expect(parse(invalidRes).error).toContain('thread_id')
    expect(call).not.toHaveBeenCalled()

    const okRes = await getHistory.handler({
      channel_id: 'slack-1',
      session_id: 'C123',
      thread_id: ' 1734168000.000100 ',
    })
    expect(okRes.isError).not.toBe(true)
    const historyRpc = captured.find((item) => item.method === 'get_history')
    expect(historyRpc?.payload).toMatchObject({
      session_id: 'C123',
      thread_id: '1734168000.000100',
      limit: 20,
    })

    const parsed = parse(okRes) as { messages: Array<Record<string, unknown>> }
    expect(parsed.messages).toHaveLength(2)
    expect(parsed.messages[0]).toMatchObject({
      platform_message_id: 'om_1',
      thread_id: 'omt_1',
      reply_to_message_id: 'om_0',
    })
    expect(parsed.messages[1]).not.toHaveProperty('thread_id')
    expect(parsed.messages[1]).not.toHaveProperty('reply_to_message_id')
  })

  it('get_message 按存在性暴露 thread_id 与 reply_to_message_id', async () => {
    const call = vi.fn()
      .mockResolvedValueOnce({
        platform_message_id: '$ev_child',
        sender: { platform_user_id: '@u:matrix.org', platform_display_name: 'Alice' },
        content: { type: 'text', text: 'thread reply' },
        features: { thread_id: '$ev_root', reply_to_message_id: '$ev_parent' },
        platform_timestamp: '2026-12-14T10:02:00.000Z',
      })
      .mockResolvedValueOnce({ friend: null })
      .mockResolvedValueOnce({
        platform_message_id: '$ev_plain',
        sender: { platform_user_id: '@u:matrix.org', platform_display_name: 'Alice' },
        content: { type: 'text', text: 'plain' },
        features: {},
        platform_timestamp: '2026-12-14T10:03:00.000Z',
      })
      .mockResolvedValueOnce({ friend: null })

    const tools = buildWorkerMessagingTools({
      rpcClient: { call } as never,
      moduleId: 'agent-test',
      getAdminPort: async () => 19001,
      resolveChannelPort: async () => 19010,
    } as never)

    const getMessage = findTool(tools, 'get_message')
    const withThread = parse(await getMessage.handler({
      channel_id: 'matrix-1',
      session_id: '!room:matrix.org',
      platform_message_id: '$ev_child',
    }))
    expect(withThread.thread_id).toBe('$ev_root')
    expect(withThread.reply_to_message_id).toBe('$ev_parent')

    const plain = parse(await getMessage.handler({
      channel_id: 'matrix-1',
      session_id: '!room:matrix.org',
      platform_message_id: '$ev_plain',
    }))
    expect(plain).not.toHaveProperty('thread_id')
    expect(plain).not.toHaveProperty('reply_to_message_id')
  })
})
