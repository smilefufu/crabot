import i18n from '../../i18n'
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
    case 'feishu': return i18n.t('channels:presentation.description.feishu')
    case 'slack': return i18n.t('channels:presentation.description.slack')
    case 'telegram': return i18n.t('channels:presentation.description.telegram')
    case 'dingtalk': return i18n.t('channels:presentation.description.dingtalk')
    case 'wechat': return i18n.t('channels:presentation.description.wechat')
    case 'voice': return i18n.t('channels:presentation.description.voice')
    default: return i18n.t('channels:presentation.description.default')
  }
}
