import { describe, expect, it, vi } from 'vitest'
import { buildWorkerMessagingTools } from '../../src/mcp/crab-messaging.js'

describe('Bot 发送工具 → 渠道真实提及契约', () => {
  it.each(['platform_user_id', 'friend_id', 'missing identity'] as const)('%s 解析或拒绝身份并仅转发合法 mentions', async kind => {
    const ts = String(Date.now() / 1000)
    const sent: any[] = []
    const call = vi.fn(async (_port: number, method: string, params: Record<string, unknown>) => {
      if (method === 'get_capabilities') return { supported_message_types: ['text'] }
      if (method === 'get_friend') {
        return {
          friend: {
            channel_identities: kind === 'missing identity'
              ? []
              : [{ channel_id: 'slack-mentions', platform_user_id: 'UFUFU' }],
          },
        }
      }
      if (method === 'send_message') {
        sent.push(params)
        return { platform_message_id: ts, sent_at: new Date().toISOString() }
      }
      throw new Error(`unexpected RPC ${method}`)
    })
    const tool = buildWorkerMessagingTools({
      rpcClient: { call } as never,
      moduleId: 'agent-test',
      getAdminPort: async () => 19001,
      resolveChannelPort: async () => 19009,
    }).find(t => t.name === 'send_message')!
    const result = await tool.handler({
      channel_id: 'slack-mentions',
      session_id: 'sess-group-mentions',
      content: '**请确认修复结果**',
      mentions: [kind === 'platform_user_id' ? { platform_user_id: 'UFUFU' } : { friend_id: 'friend-fufu' }],
    })
    const output = JSON.parse(result.content[0].text)
    if (kind === 'missing identity') {
      expect(output.error).toContain('mention 缺少本渠道平台身份')
      expect(sent).toHaveLength(0)
    } else {
      expect(output.platform_message_id).toBe(ts)
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({
        session_id: 'sess-group-mentions',
        content: { type: 'text', text: '**请确认修复结果**' },
        features: { mentions: [{ platform_user_id: 'UFUFU' }] },
      })
    }
  })
})
