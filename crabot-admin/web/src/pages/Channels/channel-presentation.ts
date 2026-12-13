import type { ChannelPluginCatalogEntry } from '../../types'

export function isExperimentalChannel(
  input: string | Pick<ChannelPluginCatalogEntry, 'implementation_id' | 'experimental'>,
): boolean {
  if (typeof input !== 'string' && typeof input.experimental === 'boolean') return input.experimental
  const id = typeof input === 'string' ? input : input.implementation_id
  return id === 'channel-wechat' || id === 'channel-voice'
}

export function collaborationDescription(platform: string, description?: string): string {
  const custom = typeof description === 'string' ? description.trim() : ''
  if (custom) return custom
  switch (platform) {
    case 'feishu': return '在飞书的私聊和群聊中，与 CRABOT 交流、处理任务。'
    case 'slack': return '在工作区的私聊和频道中与 CRABOT 协作。'
    case 'telegram': return '在 Telegram 的私聊和群聊中随时与 CRABOT 沟通。'
    case 'dingtalk': return '在钉钉的日常沟通中与 CRABOT 交流、处理事务。'
    case 'wechat': return '通过连接服务，在微信中与 CRABOT 协作。'
    case 'voice': return '通过手机，用语音与 CRABOT 交流。'
    default: return '连接此平台，与 CRABOT 交流、处理任务。'
  }
}
