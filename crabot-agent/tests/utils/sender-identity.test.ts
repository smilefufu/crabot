import { describe, it, expect } from 'vitest'
import { resolveSenderIdentity } from '../../src/utils/sender-identity.js'
import type { ChannelMessage, Friend } from '../../src/types.js'

const baseFriend: Friend = {
  id: 'f-1', display_name: 'Master', permission: 'master',
  channel_identities: [
    { channel_id: 'c', platform_user_id: 'pu', platform_display_name: 'Master' },
  ],
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
}

function makeMsg(overrides: Partial<{
  friend_id: string | undefined
  platform_user_id: string
  platform_display_name: string
  channel_id: string
  type: 'private' | 'group'
}> = {}): ChannelMessage {
  return {
    platform_message_id: 'm',
    session: {
      session_id: 's',
      channel_id: overrides.channel_id ?? 'c',
      type: overrides.type ?? 'private',
    },
    sender: {
      friend_id: overrides.friend_id,
      platform_user_id: overrides.platform_user_id ?? 'pu',
      platform_display_name: overrides.platform_display_name ?? 'X',
    },
    content: { type: 'text', text: 'hi' },
    features: { is_mention_crab: false },
    platform_timestamp: '2026-05-10T00:00:00Z',
  }
}

describe('resolveSenderIdentity', () => {
  it('crab 自己的回复（from_crab 显式）→ assistant', () => {
    expect(resolveSenderIdentity({ from_crab: true })).toBe('assistant')
  })

  it('crabDisplayName 匹配 → assistant', () => {
    const msg = makeMsg({ platform_display_name: 'CrabBot' })
    expect(resolveSenderIdentity({ msg, crabDisplayName: 'CrabBot' })).toBe('assistant')
  })

  it('friend_id 命中 master → master', () => {
    const msg = makeMsg({ friend_id: 'f-1' })
    expect(resolveSenderIdentity({ msg, senderFriend: baseFriend })).toBe('master')
  })

  it('friend_id 命中 normal friend → friend', () => {
    const f: Friend = { ...baseFriend, permission: 'normal' }
    const msg = makeMsg({ friend_id: 'f-1' })
    expect(resolveSenderIdentity({ msg, senderFriend: f })).toBe('friend')
  })

  it('historical msg 缺 friend_id 但 platform_user_id+channel 匹配 channel_identities → master', () => {
    const msg = makeMsg({ friend_id: undefined, platform_user_id: 'pu', channel_id: 'c' })
    expect(resolveSenderIdentity({ msg, senderFriend: baseFriend })).toBe('master')
  })

  it('私聊 + sender 不匹配 senderFriend → assistant（私聊两方对话，非 senderFriend 即 crab）', () => {
    const msg = makeMsg({ friend_id: undefined, platform_user_id: 'crab-bot-id' })
    expect(resolveSenderIdentity({ msg, senderFriend: baseFriend })).toBe('assistant')
  })

  it('群聊 + 没匹配 senderFriend → stranger（保守）', () => {
    const msg = makeMsg({ friend_id: undefined, platform_user_id: 'unknown', type: 'group' })
    expect(resolveSenderIdentity({ msg, senderFriend: baseFriend, isGroup: true })).toBe('stranger')
  })

  it('群聊 + sender 匹配 senderFriend.channel_identities → master', () => {
    const msg = makeMsg({ friend_id: undefined, platform_user_id: 'pu', channel_id: 'c', type: 'group' })
    expect(resolveSenderIdentity({ msg, senderFriend: baseFriend, isGroup: true })).toBe('master')
  })

  it('未注册 friend_id 且无 senderFriend → stranger', () => {
    expect(resolveSenderIdentity({ msg: makeMsg({ friend_id: undefined }) })).toBe('stranger')
  })

  // ============================================================================
  // channel-outbound 兜底（spec: 2026-06-03-dispatcher-immediate-reply-and-overdue-removal-design.md §6）
  // dispatcher 预回复注入的 ChannelMessage 用 platform_user_id='self'，
  // telegram message-store outbound 落盘也用 'self'，
  // admin-web get_chat_history assistant 消息用 'assistant'。
  // 群聊场景下原来会被错误识别成 'stranger'，本次兜底统一归到 'assistant'。
  // ============================================================================

  it('platform_user_id="self" → assistant（私聊）', () => {
    const msg = makeMsg({ platform_user_id: 'self', platform_display_name: 'Crabot' })
    expect(resolveSenderIdentity({ msg, senderFriend: baseFriend })).toBe('assistant')
  })

  it('platform_user_id="self" → assistant（群聊，dispatcher ack 注入场景）', () => {
    const msg = makeMsg({
      platform_user_id: 'self',
      platform_display_name: 'Crabot',
      type: 'group',
    })
    expect(resolveSenderIdentity({ msg, senderFriend: baseFriend, isGroup: true })).toBe('assistant')
  })

  it('platform_user_id="assistant" → assistant（admin-web 历史）', () => {
    const msg = makeMsg({ platform_user_id: 'assistant', platform_display_name: 'Crabot' })
    expect(resolveSenderIdentity({ msg, senderFriend: baseFriend })).toBe('assistant')
  })

  it('platform_user_id="_self" → assistant（wechat 缓存出站）', () => {
    const msg = makeMsg({ platform_user_id: '_self', platform_display_name: 'bot', type: 'group' })
    expect(resolveSenderIdentity({ msg, senderFriend: baseFriend, isGroup: true })).toBe('assistant')
  })

  it('Feishu/Matrix 群出站命中 crabSelfHandle → assistant', () => {
    const feishuMsg = makeMsg({ platform_user_id: 'ou_bot_1', platform_display_name: '棉花糖', type: 'group' })
    expect(resolveSenderIdentity({
      msg: feishuMsg,
      senderFriend: baseFriend,
      crabSelfHandle: '@ou_bot_1',
      isGroup: true,
    })).toBe('assistant')

    const matrixMsg = makeMsg({ platform_user_id: '@crabot:im.example', platform_display_name: 'Crabot', type: 'group' })
    expect(resolveSenderIdentity({
      msg: matrixMsg,
      senderFriend: baseFriend,
      crabSelfHandle: '@crabot:im.example',
      isGroup: true,
    })).toBe('assistant')
  })

  it('isKnownOutbound=true 时直接归为 assistant', () => {
    const msg = makeMsg({ platform_user_id: 'unknown_id', platform_display_name: '未知昵称', type: 'group' })
    expect(resolveSenderIdentity({
      msg,
      senderFriend: baseFriend,
      isKnownOutbound: true,
      isGroup: true,
    })).toBe('assistant')
  })
})
