/** Only official, baseline-and-range-pinned packages may be installed by Admin. */
export const CHANNEL_HOST_API = 1

const CHANNEL_PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const CHANNEL_IMPLEMENTATION_ID_RE = /^[a-z0-9][a-z0-9-]*$/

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
  description?: string
  experimental?: boolean
}

export function isValidChannelPackageName(name: string): boolean {
  return typeof name === 'string'
    && CHANNEL_PACKAGE_NAME_RE.test(name)
    && !name.includes('..')
    && !name.split('/').some(segment => segment === '.' || segment === '..')
}

export function isValidImplementationId(id: string): boolean {
  return typeof id === 'string' && CHANNEL_IMPLEMENTATION_ID_RE.test(id)
}

export const CHANNEL_CATALOG: readonly ChannelCatalogItem[] = [
  {
    platform: 'feishu',
    name: '飞书 / Lark',
    description: '在飞书的私聊和群聊中，与 CRABOT 交流、处理任务。',
    experimental: false,
  },
  {
    platform: 'wechat',
    name: '微信',
    description: '通过连接服务，在微信中与 CRABOT 协作。',
    experimental: true,
  },
  {
    platform: 'telegram',
    name: 'Telegram',
    description: '在 Telegram 的私聊和群聊中随时与 CRABOT 沟通。',
    experimental: false,
  },
  {
    platform: 'dingtalk',
    name: '钉钉',
    description: '在钉钉的日常沟通中与 CRABOT 交流、处理事务。',
    experimental: false,
  },
  {
    platform: 'slack',
    name: 'Slack',
    description: '在工作区的私聊和频道中与 CRABOT 协作。',
    experimental: false,
  },
  {
    platform: 'voice',
    name: '语音',
    description: '通过手机，用语音与 CRABOT 交流。',
    experimental: true,
  },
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

export const BUILTIN_CHANNEL_CATALOG: readonly ChannelCatalogItem[] = CHANNEL_CATALOG
