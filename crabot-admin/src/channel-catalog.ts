/** Only official, baseline-and-range-pinned packages may be installed by Admin. */
export const CHANNEL_HOST_API = 1

export interface ChannelCatalogItem {
  platform: string
  name: string
  implementation_id: string
  package_name: string
  baseline_version: string
  compatible_range: string
  host_api: number
  /** 兼容既有读取：等同 baseline_version。 */
  version: string
}

export const CHANNEL_CATALOG: readonly ChannelCatalogItem[] = [
  { platform: 'feishu', name: '飞书 / Lark' },
  { platform: 'wechat', name: '微信' },
  { platform: 'telegram', name: 'Telegram' },
  { platform: 'dingtalk', name: '钉钉' },
  { platform: 'slack', name: 'Slack' },
  { platform: 'voice', name: '语音' },
].map(item => {
  const baseline_version = item.platform === 'feishu' ? '0.1.1' : '0.1.3'
  return {
    ...item,
    implementation_id: `channel-${item.platform}`,
    package_name: `crabot-channel-${item.platform}`,
    baseline_version,
    compatible_range: `>=${baseline_version} <0.2.0`,
    host_api: CHANNEL_HOST_API,
    version: baseline_version,
  }
})
