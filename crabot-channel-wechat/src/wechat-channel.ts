/**
 * WechatChannel - Crabot Channel 模块
 *
 * 通过 wechat-connector 的 Bot API 接入微信：
 * - 收消息：Socket.IO 连接 /puppet-events
 * - 发消息：REST API POST /api/v1/bot/send
 *
 * 参考 BOT_INTEGRATION.md
 */

import crypto from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import fs from 'node:fs/promises'
import path from 'node:path'
import {
  ModuleBase,
  type ModuleConfig,
  generateId,
  generateTimestamp,
  type Event,
  MediaHandleStore,
  MediaCleaner,
  MediaFetchManager,
  RpcError,
  type MediaHandleRecord,
  type FetchMediaResult,
  type FetchImageParams,
  type FetchImageResult,
} from 'crabot-shared'
import { setTimeout as sleep } from 'node:timers/promises'
import type { SystemChannelReceiver } from 'crabot-shared/dist/channel-plugin.js'
import { isSystemChannelIntakeParams, systemChannelAttachmentId, type SystemChannelAccount } from 'crabot-shared/dist/system-channel-intake.js'
import { checkWechatCachedFile, checkWechatFileLocation, downloadWechatOriginalFile } from './system-media.js'
import { WechatImageFetcher } from './image-fetch.js'
import { WechatClient } from './wechat-client.js'
import { formatWechatContent } from './format-wechat-content.js'
import { SessionManager } from './session-manager.js'
import { splitLongText } from './split-long-text.js'
import type {
  WechatRawEvent,
  WechatChannelConfig,
  ChannelMessage,
  ChannelCapabilities,
  MessageContent,
  SendMessageParams,
  SendMessageResult,
  GetSessionsParams,
  GetSessionParams,
  FindOrCreatePrivateSessionParams,
  GetHistoryParams,
  GetMessageParams,
  SessionType,
  ListContactsParams,
  ListContactsResult,
  ListGroupsParams,
  ListGroupsResult,
  ListGroupMembersParams,
  ListGroupMembersResult,
  GroupMember,
  ContactItem,
  GroupItem,
  FetchMediaParams,
} from './types.js'

export interface WechatChannelInitConfig {
  module_id: string
  module_type: 'channel'
  version: string
  protocol_version: string
  port: number
  data_dir: string
  wechat: WechatChannelConfig
}

export class WechatChannel extends ModuleBase {
  private readonly client: WechatClient
  private readonly sessionManager: SessionManager
  private readonly wechatConfig: WechatChannelConfig
  private readonly dataDir: string
  private readonly mediaHandleStore: MediaHandleStore
  private readonly mediaCleaner: MediaCleaner
  private readonly imageFetch: WechatImageFetcher
  private readonly mediaFetch: MediaFetchManager
  /** Crabot 自己的 wxid（puppet 身份仅随事件携带，get_config 用；事件到来前 undefined） */
  private puppetWxid: string | undefined = undefined

  // Socket.IO 连接（动态 import，接收平台事件）
  private socket: { disconnect(): void; on(event: string, handler: (...args: unknown[]) => void): void } | null = null

  /** Crabot 群昵称缓存: chatroomName → { nick, fetchedAt } */
  private crabNickCache: Map<string, { nick: string; fetchedAt: number }> = new Map()
  private static readonly NICK_CACHE_TTL_MS = 24 * 60 * 60 * 1000 // 24 hours

  private binding?: SystemChannelAccount

  constructor(config: WechatChannelInitConfig, private readonly receiver?: SystemChannelReceiver) {
    const moduleConfig: ModuleConfig = {
      moduleId: config.module_id,
      moduleType: config.module_type,
      version: config.version,
      protocolVersion: config.protocol_version,
      port: config.port,
      subscriptions: [],
    }

    super(moduleConfig)

    if ((config.wechat as { mode?: string }).mode === 'webhook') throw new RpcError('INVALID_PARAMS', '微信 Webhook 已移除，请改用 Socket.IO')

    // 规范化 connector_url：去掉尾部 /puppet-events（如用户从前端复制了完整连接地址）
    const cleanUrl = config.wechat.connector_url.replace(/\/puppet-events\/?$/, '').replace(/\/+$/, '')
    this.wechatConfig = { ...config.wechat, connector_url: cleanUrl }
    this.dataDir = config.data_dir
    this.client = new WechatClient(cleanUrl, config.wechat.api_key)
    this.sessionManager = new SessionManager(config.module_id, config.data_dir)
    this.mediaHandleStore = new MediaHandleStore(config.data_dir, !!receiver)
    this.mediaCleaner = new MediaCleaner(config.data_dir, 7)
    this.mediaFetch = new MediaFetchManager({
      store: this.mediaHandleStore,
      channelId: this.config.moduleId,
      download: (rec) => this.downloadFile(rec),
      publishEvent: async event => {
        if (this.receiver) {
          const handle = (event.payload as { handle?: string }).handle
          const rec = handle && this.mediaHandleStore.get(handle)
          if (!rec) return
          await this.requireCurrentPuppet()
          this.boundFile(rec)
        }
        await this.rpcClient.publishEvent(event, this.config.moduleId)
      },
    })

    this.imageFetch = new WechatImageFetcher({
      dataDir: this.dataDir,
      getMessage: (id) => this.client.getMessageById(id),
      getTalker: (id) => this.sessionManager.findById(id)?.platform_session_id,
    })
    this.registerMethods()
  }

  // ============================================================================
  // 生命周期
  // ============================================================================

  protected override async onStart(): Promise<void> {
    // 验证连通性
    try {
      const puppet = await this.client.getPuppet()
      if (this.receiver) {
        const url = new URL(this.wechatConfig.connector_url)
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
          || puppet.wechatLoggedIn !== true || !puppet.id || !puppet.wechatUsername) throw new Error()
        this.binding = {
          platform_account_id: puppet.wechatUsername,
          platform_bot_id: puppet.id,
          platform_service_id: crypto.createHash('sha256').update(url.origin + url.pathname.replace(/\/+$/, '')).digest('hex'),
        }
      } else {
        console.log(`[WechatChannel] Connected to puppet: ${puppet.wechatNickname} (${puppet.wechatUsername}), status: ${puppet.status}`)
      }
    } catch (error) {
      if (this.receiver) throw new Error('无法核实微信连接器的原地址、已登录账号和 Puppet。请核对渠道配置并重新启动。')
      console.error('[WechatChannel] Failed to connect to wechat-connector:', error)
      throw error
    }

    // 初始化媒体 store + 清理器
    await this.mediaHandleStore.init()
    if (this.receiver) {
      this.receiver.signal.throwIfAborted()
      await this.receiver.open(this.binding!)
      this.receiver.signal.throwIfAborted()
    }
    this.mediaCleaner.startCleanup()

    // 启动时从上游重建 group sessions（失败不阻塞启动）
    await this.bootstrapGroupSessions()

    // 启动消息接收
    await this.startSocketIO()
  }

  protected override async onStop(): Promise<void> {
    this.binding = undefined
    this.mediaCleaner.stopCleanup()
    if (this.socket) {
      this.socket.disconnect()
      this.socket = null
    }

  }

  // ============================================================================
  // Socket.IO 模式
  // ============================================================================

  private async startSocketIO(): Promise<void> {
    // 动态 import socket.io-client
    const { io } = await import('socket.io-client')
    if (this.receiver) {
      this.receiver.signal.throwIfAborted()
      if (!this.binding) throw new Error('原微信绑定已失效，请重新启动渠道。')
    }

    // connector_url 是服务器基础地址（构造函数已清理），/puppet-events 是 Socket.IO namespace
    const url = `${this.wechatConfig.connector_url}/puppet-events`
    if (!this.receiver) console.log(`[WechatChannel] Connecting Socket.IO to ${url}`)

    const socket = io(url, {
      auth: { token: this.wechatConfig.api_key },
      ...(this.receiver ? { autoConnect: false } : {}),
      transports: ['websocket'],
      reconnection: true,
      reconnectionDelay: 2000,
      reconnectionDelayMax: 30000,
    })

    // Socket.IO flushes this handshake's receiveBuffer before the public connect event.
    let connection = Symbol()
    const retire = () => {
      if (!this.receiver) return
      connection = Symbol()
      socket.receiveBuffer = socket.receiveBuffer.filter(args => args[0] !== 'wechat_message')
    }
    socket.on('connect', () => {
      console.log('[WechatChannel] Socket.IO connected')
    })

    socket.on('wechat_message', (event: WechatRawEvent) => {
      const original = connection
      const current = () => {
        this.receiver!.signal.throwIfAborted()
        if (connection !== original || this.socket !== socket || !socket.connected || !this.binding) throw new Error('原微信连接已断开。')
      }
      this.handleWechatEvent(event, this.receiver ? current : undefined).catch((error) => {
        if (this.receiver) console.error('[WechatChannel] 未能确认本次微信广播的本机收件，请核对原渠道状态。')
        else console.error('[WechatChannel] Error handling event:', error)
      })
    })

    socket.on('disconnect', (reason: string) => {
      retire()
      console.warn(`[WechatChannel] Socket.IO disconnected: ${reason}`)
    })

    socket.on('connect_error', (err: Error) => {
      retire()
      if (this.receiver) console.error('[WechatChannel] 微信连接器连接失败，请核对渠道配置。')
      else console.error('[WechatChannel] Socket.IO connect error:', err.message)
    })

    this.socket = socket
    if (this.receiver) socket.connect()
  }

  // ============================================================================
  // 事件处理：WechatRawEvent → ChannelMessage → publish
  // ============================================================================

  private async handleWechatEvent(event: WechatRawEvent, requireConnection?: () => void): Promise<void> {
    if (this.receiver) {
      if (!requireConnection) throw new Error('缺少接收本条微信广播的原连接。')
      requireConnection()
      await this.requireWechatOriginal(event)
      requireConnection()
      await this.requireCurrentPuppet()
      requireConnection()
    }
    const isGroup = event.conversation.isGroup
    const platformSessionId = event.conversation.id

    if (!this.receiver) console.log(
      `[WechatChannel] Event: ${event.eventId}, sender=${event.sender.name} (${event.sender.wxid}), ` +
      `conversation=${event.conversation.name}, isGroup=${isGroup}`
    )

    this.puppetWxid = event.puppet?.wxid ?? this.puppetWxid

    const rawContent = event.message.content as Record<string, unknown>

    // 检测 @Crabot
    const atString = (rawContent.at_string as string | undefined) ?? ''
    const isMentionCrab = isGroup && atString.split(',').some(wxid => wxid.trim() === event.puppet.wxid)

    // 群聊门控（group.only_respond_to_mentions）：只放行定向消息——@ Crabot，或
    // 引用/回复 Crabot 发言（connector 反查补齐的 quoted_sender_wxid 与 puppet.wxid
    // 同一 ID 空间，精确对照；字段缺失即反查失败，按"无法确认引用 Crabot"丢弃）。
    // 丢弃发生在 session upsert 与事件发布之前：不建 session、不发布、无 journal。
    if (this.wechatConfig.only_respond_to_mentions === true && isGroup && !isMentionCrab) {
      const quotedSenderWxid = typeof rawContent.quoted_sender_wxid === 'string'
        ? rawContent.quoted_sender_wxid
        : undefined
      if (quotedSenderWxid !== event.puppet.wxid) {
        if (!this.receiver) console.log(
          `[WechatChannel] Dropped non-directed group message, event=${event.eventId}, ` +
          `sender=${event.sender.wxid}, quoted_sender_wxid=${quotedSenderWxid ?? '(missing)'}`
        )
        return
      }
    }

    // 创建/更新 Session
    const { session } = this.sessionManager.upsert({
      platform_session_id: platformSessionId,
      type: isGroup ? 'group' : 'private',
      title: event.conversation.name,
      sender_wxid: event.sender.wxid,
      sender_name: event.sender.name,
    })

    // 格式化消息内容（所有消息类型统一通过 formatWechatContent 处理）
    const msgType = event.message.type
    const { content: formattedContent, features: extraFeatures } = formatWechatContent(msgType, rawContent)

    // 文件（公开 URL）惰性化：登记 handle，图片保持原样
    let content = formattedContent
    let attachmentId: string | undefined
    if (this.receiver && formattedContent.type !== 'text') {
      const binding = this.binding!
      const kind = formattedContent.type
      const credential = wechatMediaCredential(binding, kind, platformSessionId, event.message.id, event.sender.wxid, connectorTimeToISO(event.message.createTime))
      attachmentId = credential.file_unique_id
      const { media_url: _url, ...original } = formattedContent
      const handle = await this.mediaHandleStore.put({
        kind, session_id: session.id, filename: original.filename, size: original.size, credential,
      })
      content = { ...original, handle, ...(kind === 'file' ? { status: 'not_fetched' as const } : {}) }
    } else {
      content = await this.lazifyFileContent(formattedContent, session.id, event.message.id)
    }

    // 获取 Crabot 群昵称（仅群聊）
    const crabDisplayName = isGroup
      ? await this.getCrabGroupNick(platformSessionId, event.puppet.wxid)
      : undefined

    // dispatcher / worker 用它区分"哪个 @ 是发给我的"。微信正文里的 @ 是 @昵称，
    // self 锚点必须用群昵称才能跟正文对得上；wxid 永远不出现在正文里、对照不上
    // （实测会导致 bot 认不出 @ 自己 / 误判收件人）。群昵称取不到时回退 wxid。
    const crabSelfHandle = crabDisplayName
      ? `@${crabDisplayName}`
      : (event.puppet?.wxid ? `@${event.puppet.wxid}` : undefined)

    // 构建 ChannelMessage
    const channelMessage: ChannelMessage = {
      platform_message_id: event.message.id,
      session: {
        session_id: session.id,
        channel_id: this.config.moduleId,
        type: session.type,
      },
      sender: {
        platform_user_id: event.sender.wxid,
        platform_display_name: event.sender.name,
      },
      content,
      features: {
        is_mention_crab: isMentionCrab,
        ...extraFeatures,
      },
      platform_timestamp: connectorTimeToISO(event.message.createTime),
    }

    if (this.receiver) {
      if (isGroup || attachmentId) await this.requireCurrentPuppet()
      requireConnection!()
      const intake: unknown = { action: 'submit', account: this.binding, original: {
        kind: 'original', platform_session_id: platformSessionId, message: channelMessage, ...(attachmentId ? { attachment_ids: [attachmentId] } : {}),
        ...(crabDisplayName ? { crab_display_name: crabDisplayName } : {}), ...(crabSelfHandle ? { crab_self_handle: crabSelfHandle } : {}) } }
      if (!isSystemChannelIntakeParams(intake) || intake.action !== 'submit') throw new Error('不能核实原微信收件内容。')
      await this.receiver.submit(intake.original)
      requireConnection!()
      return
    }

    // 发布 channel.message_received 事件
    const crabotEvent: Event = {
      id: generateId(),
      type: 'channel.message_received',
      source: this.config.moduleId,
      payload: {
        channel_id: this.config.moduleId,
        message: channelMessage,
        ...(crabDisplayName !== undefined ? { crab_display_name: crabDisplayName } : {}),
        ...(crabSelfHandle ? { crab_self_handle: crabSelfHandle } : {}),
      },
      timestamp: generateTimestamp(),
    }

    await this.rpcClient.publishEvent(crabotEvent, this.config.moduleId)
    console.log(`[WechatChannel] Published channel.message_received, session=${session.id}`)
  }

  private async requireCurrentPuppet(): Promise<void> {
    this.receiver?.signal.throwIfAborted()
    const puppet = await this.client.getPuppet()
    const binding = this.binding
    if (!binding || this.receiver?.signal.aborted || puppet.wechatLoggedIn !== true || puppet.id !== binding.platform_bot_id || puppet.wechatUsername !== binding.platform_account_id) {
      throw new Error('微信连接器已换绑，请重新核实本机收件。')
    }
  }

  private async requireWechatOriginal(event: WechatRawEvent): Promise<void> {
    const binding = this.binding
    if (!binding || event.puppet?.puppetId !== binding.platform_bot_id || event.puppet.wxid !== binding.platform_account_id
      || !event.message?.id || !event.sender?.wxid || !event.conversation?.id) throw new Error('微信广播与原账号不符。')
    if (![0, 1, 9, 1090519089].includes(event.message.type)) throw new Error('该微信消息类型尚未完成受管收件核验。')
    const row = await this.client.getMessageById(event.message.id)
    const stored = row?.content as Record<string, unknown> | undefined
    const source = event.message.content
    const timestamp = verifiedConnectorTime(event.message.createTime)
    if (!row || row.id !== event.message.id || row.fieldTalker !== event.conversation.id || row.fieldIsSend !== 0
      || (row.puppetId !== undefined && row.puppetId !== binding.platform_bot_id) || !timestamp || verifiedConnectorTime(row.fieldCreateTime) !== timestamp
      || !stored || (row.fieldType ?? stored.type) !== event.message.type) throw new Error('无法核实原微信数据库消息编号、类型或时间。')
    const sender = event.conversation.isGroup ? stored.group_sender : !stored.group_sender && row.fieldTalker
    if (sender !== event.sender.wxid || (stored.at_string ?? '') !== (source.at_string ?? '')) throw new Error('无法核实原微信发言人或提及。')
    if (event.message.type === 1) return // Image quality and download URL can be updated by the original Connector.
    if (event.message.type === 0) {
      if (typeof source.text === 'string' && source.text === source.text.trim() && stored.text === source.text) return
      throw new Error('无法从原微信数据库核实本条消息。')
    }
    const incoming = originalWechatFile(source), saved = originalWechatFile(stored)
    if (incoming.filename !== saved.filename || incoming.size !== saved.size) throw new Error('原微信文件名或大小不符。')
  }

  // ============================================================================
  // 群聊 bootstrap（启动时从上游重建 group sessions）
  // ============================================================================

  private static readonly BOOTSTRAP_PAGE_SIZE = 50

  private async bootstrapGroupSessions(): Promise<void> {
    console.log('[WechatChannel] Group bootstrap: start')

    let fetched = 0
    let written = 0
    let skipped = 0

    try {
      let page = 1
      const pageSize = WechatChannel.BOOTSTRAP_PAGE_SIZE

      while (true) {
        const { items, pagination } = await this.client.listGroups({ page, pageSize })
        fetched += items.length

        for (const group of items) {
          try {
            const memberResp = await this.client.getGroupMembers(group.chatroomName)
            if (!memberResp?.members) {
              console.warn(
                `[WechatChannel] Skip group ${group.chatroomName}: members fetch returned null`
              )
              skipped += 1
              continue
            }

            const participants = memberResp.members.map((m) => ({
              platform_user_id: m.username,
              role: 'member' as const,
            }))

            this.sessionManager.upsertGroupSessionFromSnapshot({
              platform_session_id: group.chatroomName,
              title: group.name,
              participants,
            })
            written += 1
          } catch (err) {
            console.warn(
              `[WechatChannel] Skip group ${group.chatroomName}: members fetch failed:`,
              err
            )
            skipped += 1
          }
        }

        const totalPages = pagination?.totalPages ?? 1
        if (page >= totalPages || items.length === 0) break
        page += 1
      }
    } catch (err) {
      console.warn('[WechatChannel] Group bootstrap aborted:', err)
      return
    }

    console.log(
      `[WechatChannel] Group bootstrap done: fetched=${fetched}, written=${written}, skipped=${skipped}`
    )
  }

  // ============================================================================
  // 群昵称缓存
  // ============================================================================

  /**
   * 获取 Crabot 在群中的昵称（带 24h 缓存）
   * 通过查询群成员列表，找到 puppet.wxid 对应的 chatroom_nick
   */
  private async getCrabGroupNick(chatroomName: string, puppetWxid: string): Promise<string | undefined> {
    const cached = this.crabNickCache.get(chatroomName)
    if (cached && Date.now() - cached.fetchedAt < WechatChannel.NICK_CACHE_TTL_MS) {
      return cached.nick
    }

    try {
      const result = await this.client.getGroupMembers(chatroomName)
      if (!result?.members) return undefined

      const self = result.members.find(m => m.username === puppetWxid)
      const nick = self?.chatroom_nick || self?.nickname || undefined
      if (nick) {
        this.crabNickCache.set(chatroomName, { nick, fetchedAt: Date.now() })
      }
      return nick
    } catch {
      return undefined
    }
  }

  // ============================================================================
  // RPC 方法注册
  // ============================================================================

  private registerMethods(): void {
    this.registerMethod('send_message', this.handleSendMessage.bind(this))
    this.registerMethod('get_capabilities', this.handleGetCapabilities.bind(this))
    this.registerMethod('get_sessions', this.handleGetSessions.bind(this))
    this.registerMethod('list_contacts', this.handleListContacts.bind(this))
    this.registerMethod('list_groups', this.handleListGroups.bind(this))
    this.registerMethod('list_group_members', this.handleListGroupMembers.bind(this))
    this.registerMethod('get_session', this.handleGetSession.bind(this))
    this.registerMethod('find_or_create_private_session', this.handleFindOrCreatePrivateSession.bind(this))
    this.registerMethod('get_history', this.handleGetHistory.bind(this))
    this.registerMethod('get_message', this.handleGetMessage.bind(this))
    this.registerMethod('fetch_media', this.handleFetchMedia.bind(this))
    this.registerMethod<FetchImageParams, FetchImageResult>('fetch_image', (params) => this.handleFetchImage(params))
    this.registerMethod('get_config', this.handleGetConfig.bind(this))
    this.registerMethod('update_config', this.handleUpdateConfig.bind(this))
  }

  // ============================================================================
  // Channel 协议方法实现
  // ============================================================================

  // ── config（protocol-channel.md §6.1）──────────────────────────────────────

  private handleGetConfig() {
    const cfg: Record<string, unknown> = {
      platform: 'wechat',
      credentials: {
        connector_url: this.wechatConfig.connector_url,
        api_key: '***',
      },
      group: {
        only_respond_to_mentions: this.wechatConfig.only_respond_to_mentions,
      },
      // puppet 身份仅随事件携带：事件到来前为空串（feishu 的 botOpenId 同款语义）
      crab_platform_user_id: this.puppetWxid ?? '',
    }
    return {
      config: cfg,
      schema: {
        'credentials.connector_url': { hot_reload: false, description: 'wechat-connector 地址，变更需重启' },
        'credentials.api_key': { sensitive: true, hot_reload: false, description: 'Bot API Key，变更需重启' },
        'group.only_respond_to_mentions': { hot_reload: true, description: '群聊仅响应定向消息（@ 或引用/回复 Crabot 发言）' },
      },
    }
  }

  /**
   * Admin Web 把 handleGetConfig 的嵌套结构原样回传，所以 incoming 字段路径必须
   * 跟 get 输出一一对应：credentials.* / group.*。掩码字段（api_key）
   * 收到占位符 *** 表示用户没改，跳过覆盖避免清掉真值。连接/接收类字段变更只置
   * requires_restart，不改运行态连接（WechatClient 持有构造时的 URL/Key，重启才
   * 重建）；仅群聊门控开关热生效。
   */
  private handleUpdateConfig(params: {
    config?: {
      credentials?: {
        connector_url?: string
        api_key?: string
      }
      group?: { only_respond_to_mentions?: boolean | string }
    }
  }): { config: Record<string, unknown>; requires_restart: boolean } {
    const incoming = params.config ?? {}
    if ((incoming.credentials as { mode?: string } | undefined)?.mode === 'webhook') throw new RpcError('INVALID_PARAMS', '微信 Webhook 已移除，请改用 Socket.IO')
    const switchValue = incoming.group?.only_respond_to_mentions
    if (switchValue !== undefined && typeof switchValue !== 'boolean' && switchValue !== 'true' && switchValue !== 'false') {
      throw new RpcError('INVALID_PARAMS', 'only_respond_to_mentions 必须为布尔值')
    }
    let requiresRestart = false

    const creds = incoming.credentials ?? {}
    if (typeof creds.connector_url === 'string' && creds.connector_url) {
      const cleaned = creds.connector_url.replace(/\/puppet-events\/?$/, '').replace(/\/+$/, '')
      if (cleaned !== this.wechatConfig.connector_url) {
        this.wechatConfig.connector_url = cleaned
        requiresRestart = true
      }
    }
    if (typeof creds.api_key === 'string' && creds.api_key && creds.api_key !== '***') {
      this.wechatConfig.api_key = creds.api_key
      requiresRestart = true
    }
    // Admin SchemaField 回传字符串（"true"/"false"），用户未动时原样
    // 回传 get_config 的 boolean——两种都接受，避免运行中热改静默 no-op。
    if (typeof switchValue === 'boolean') {
      this.wechatConfig.only_respond_to_mentions = switchValue
    } else if (switchValue === 'true' || switchValue === 'false') {
      this.wechatConfig.only_respond_to_mentions = switchValue === 'true'
    }

    if (requiresRestart && this.receiver) this.binding = undefined
    return { config: this.handleGetConfig().config, requires_restart: requiresRestart }
  }

  /**
   * send_message：Agent 调用此方法发送消息到微信
   */
  private async handleSendMessage(params: SendMessageParams): Promise<SendMessageResult> {
    const session = this.sessionManager.findById(params.session_id)
    if (!session) {
      throw new Error(`Session not found: ${params.session_id}`)
    }

    const wxid = session.platform_session_id
    const text = params.content.text ?? ''

    console.log(`[WechatChannel] Sending message to ${wxid}: ${text.slice(0, 50)}...`)

    if ((params.content.type === 'image' || params.content.type === 'file') && params.content.file_path) {
      // 本地文件：通过 connector 的 send-file 接口上传并发送
      const fileType = params.content.type === 'image' ? 'image' as const : 'file' as const
      await this.client.sendLocalFile(wxid, params.content.file_path, fileType, params.content.filename)
    } else if (params.content.type === 'image' && params.content.media_url) {
      await this.client.sendImage(wxid, params.content.media_url)
    } else if (params.content.type === 'file' && params.content.media_url) {
      await this.client.sendFile(wxid, params.content.media_url, params.content.filename)
    } else {
      await this.sendTextSegmented(wxid, text)
    }

    const messageId = generateId()
    const sentAt = generateTimestamp()

    return { platform_message_id: messageId, sent_at: sentAt }
  }

  /**
   * 长文本主动拆段 + 串行发送，把发送顺序握在 channel-wechat 层。
   *
   * 背景：一次 POST 整段长文本给 wechat-connector 后，下游会自行拆分并异步推到
   * MQTT/Puppet，Puppet 并发处理就会让接收方看到的多条消息乱序。把拆分前置
   * 到这里后串行 await，并在段间留出 INTER_SEGMENT_DELAY_MS 让下游不至于把
   * 相邻两次请求并发处理。
   */
  private async sendTextSegmented(wxid: string, text: string): Promise<void> {
    const segments = splitLongText(text, WechatChannel.MAX_TEXT_SEGMENT_LEN)
    for (let i = 0; i < segments.length; i++) {
      if (i > 0) await sleep(WechatChannel.INTER_SEGMENT_DELAY_MS)
      await this.client.sendText(wxid, segments[i])
    }
  }

  /** 单条文本上限（字符）。超过即在本层拆段。 */
  private static readonly MAX_TEXT_SEGMENT_LEN = 1500

  /** 段间发送间隔（毫秒）。给下游 connector → MQTT → Puppet 留串行处理窗口。 */
  private static readonly INTER_SEGMENT_DELAY_MS = 400

  private handleGetCapabilities(): ChannelCapabilities {
    return {
      supported_message_types: ['text', 'image', 'file'],
      supported_features: [],
      supports_history_query: true,
      supports_platform_user_query: false,
      max_message_length: null,
      max_file_size: null,
      supports_file_path: true,
      supports_list_contacts: true,
      supports_list_groups: true,
      supports_list_group_members: true,
      supports_media_fetch: true,
      supports_image_fetch: true,
    }
  }

  private async handleFetchMedia(params: FetchMediaParams): Promise<FetchMediaResult> {
    if (!this.receiver) return this.mediaFetch.fetch(params.handle)
    try {
      const record = this.mediaHandleStore.get(params.handle)
      if (!record) throw new Error()
      const { id } = this.boundFile(record)
      await this.requireCurrentPuppet()
      const dir = path.join(this.dataDir, 'media')
      if (record.downloaded_file_path) {
        await this.readOriginalFile(record)
        await checkWechatFileLocation(dir, record, record.downloaded_file_path)
      }
      const result = await this.mediaFetch.fetch(params.handle)
      await this.requireCurrentPuppet()
      this.boundFile(record)
      if (result.status === 'ready' && result.file_path) await checkWechatCachedFile(dir, id, record, result.file_path)
      return result
    } catch {
      return { status: 'failed', error: '无法核实原微信账号、会话或文件。请在原会话重新发送该附件。' }
    }
  }

  private async handleFetchImage(params: FetchImageParams): Promise<FetchImageResult> {
    if (!this.receiver) return this.imageFetch.fetch(params)
    const binding = this.binding, session = this.sessionManager.findById(params.session_id)
    const failed = { status: 'failed' as const, error: '无法核实原微信账号、会话或图片。请在原会话重发该图片。' }
    if (!binding || !session) return failed
    const current = async () => {
      await this.requireCurrentPuppet()
      if (binding !== this.binding) throw new Error()
    }
    try {
      await current()
      const result = await this.imageFetch.fetch(params, {
        signal: this.receiver.signal, current,
        verify: (id, row) => {
          const raw = row.content as Record<string, unknown> | undefined
          const time = verifiedConnectorTime(row.fieldCreateTime)
          const incomingSender = session.type === 'group' ? raw?.group_sender : session.platform_session_id
          const sender = row.fieldIsSend === 1 ? binding.platform_account_id : incomingSender
          if (row.id !== id || row.fieldTalker !== session.platform_session_id || (row.puppetId !== undefined && row.puppetId !== binding.platform_bot_id)
            || !raw || (row.fieldIsSend !== 0 && row.fieldIsSend !== 1) || !time || typeof sender !== 'string' || !sender) throw new Error()
          const credential = wechatMediaCredential(binding, 'image', session.platform_session_id, id, sender, time)
          const saved = this.mediaHandleStore.findBoundOriginal('image', session.id, credential.file_unique_id)
          if (session.type !== 'group' && raw.group_sender) throw new Error()
          if (saved) {
            if (row.fieldIsSend !== 0 || !isDeepStrictEqual(saved.credential, credential)) throw new Error()
          } else if (row.puppetId !== binding.platform_bot_id) throw new Error()
          return credential.file_unique_id
        },
      })
      await current()
      return result.status === 'failed' ? failed : result
    } catch {
      return failed
    }
  }

  private boundFile(record: MediaHandleRecord): { id: string; chat: string; message: string; group: boolean } {
    const binding = this.binding, c = record.credential
    if (!binding || this.receiver?.signal.aborted || record.kind !== 'file' || !record.session_id
      || c.platform_account_id !== binding.platform_account_id || c.platform_bot_id !== binding.platform_bot_id
      || c.platform_service_id !== binding.platform_service_id || typeof c.message_id !== 'string' || c.platform_message_id !== c.message_id
      || typeof c.platform_sender_id !== 'string' || !c.platform_sender_id || typeof c.platform_timestamp !== 'string') throw new Error()
    const session = this.sessionManager.findById(record.session_id)
    const chat = session?.platform_session_id
    if (!chat || chat !== c.platform_session_id) throw new Error()
    const id = systemChannelAttachmentId(binding, '', chat, c.message_id, 'file:' + c.message_id)
    if (c.file_unique_id !== id) throw new Error()
    return { id, chat, message: c.message_id, group: session!.type === 'group' }
  }

  private async readOriginalFile(record: MediaHandleRecord): Promise<MessageContent> {
    const source = this.boundFile(record)
    const row = await this.client.getMessageById(source.message)
    const raw = row?.content as Record<string, unknown> | undefined
    const type = row?.fieldType ?? raw?.type
    if (!row || row.id !== source.message || row.fieldTalker !== source.chat || row.fieldIsSend !== 0
      || (row.puppetId !== undefined && row.puppetId !== this.binding?.platform_bot_id)
      || verifiedConnectorTime(row.fieldCreateTime) !== record.credential.platform_timestamp
      || !raw || (type !== 9 && type !== 1090519089)) throw new Error('原微信数据库文件不符。')
    const sender = source.group ? raw.group_sender : !raw.group_sender && row.fieldTalker
    if (sender !== record.credential.platform_sender_id) throw new Error('原微信文件的发言人已改变。')
    const current = originalWechatFile(raw)
    if (current.filename !== record.filename || (record.size !== undefined && record.size !== current.size)) throw new Error('原微信文件大小或文件名已改变。')
    return current
  }

  /**
   * 把"带公开 URL 的文件"改成惰性 handle 形态（图片不动，仍传 media_url 供 agent 注入）。
   * type=file 且有 media_url → 登记 handle、改 status=not_fetched、去掉 media_url。
   */
  private async lazifyFileContent(content: MessageContent, sessionId: string, messageId?: string): Promise<MessageContent> {
    if (content.type !== 'file') return content
    // 超时降级消息（connector 60s 内没拿到 file_url）没有 media_url，但凭 message_id
    // 仍可在 fetch_media 时重查 connector 拿迟到补上的 file_url，故同样登记 handle。
    // 本地文件（file_path）或既无 URL 也无 message_id 的消息无从下载，跳过。
    if (!content.media_url && (content.file_path || !messageId)) return content
    const handle = await this.mediaHandleStore.put({
      kind: 'file',
      ...(content.filename !== undefined ? { filename: content.filename } : {}),
      ...(content.mime_type !== undefined ? { mime_type: content.mime_type } : {}),
      ...(content.size !== undefined ? { size: content.size } : {}),
      session_id: sessionId,
      credential: {
        ...(content.media_url !== undefined ? { url: content.media_url } : {}),
        ...(messageId !== undefined ? { message_id: messageId } : {}),
      },
    })
    const { media_url: _omit, ...rest } = content
    return { ...rest, handle, status: 'not_fetched' }
  }

  /**
   * wechat 媒体下载适配：credential 无 url（入站时 connector 60s 超时降级）→ 先重查
   * connector 消息记录拿迟到补上的 file_url。重查失败 throw，异常 message 经
   * MediaFetchManager 作为 fetch_media 的 error 透给 agent。
   */
  private async downloadFile(rec: MediaHandleRecord): Promise<{ filePath: string; mimeType?: string; size: number } | null> {
    if (this.receiver) {
      const source = this.boundFile(rec)
      const content = await this.readOriginalFile(rec).catch(() => { throw new Error('无法核实原微信文件。请在原会话重发该附件。') })
      await this.requireCurrentPuppet().catch(() => { throw new Error('无法核实微信连接器的当前登录账号。') })
      if (!content.media_url) throw new Error('微信原文件尚未就绪，请稍后重试。')
      return downloadWechatOriginalFile(content.media_url, path.join(this.dataDir, 'media'), source.id, rec, this.receiver.signal, async () => {
        await this.requireCurrentPuppet()
        this.boundFile(rec)
      }).catch(() => { throw new Error('微信原文件未能完整下载或核验，请在原会话重发该附件。') })
    }
    if (rec.credential.url) return this.downloadFromUrl(rec)
    const url = await this.refetchLateFileUrl(rec)
    return this.downloadFromUrl({ ...rec, credential: { ...rec.credential, url } })
  }

  /** 凭 credential.message_id 重查 connector，返回迟到补上的 file_url 并写回 handle 记录。拿不到则 throw。 */
  private async refetchLateFileUrl(rec: MediaHandleRecord): Promise<string> {
    const messageId = rec.credential.message_id as string | undefined
    if (!messageId) throw new Error('媒体记录缺少下载凭证（无 url 也无 message_id），无法下载')
    const msg = await this.client.getMessageById(messageId)
    if (!msg) throw new Error(`重查渠道消息 ${messageId} 失败，暂时拿不到文件下载地址，可稍后重试 fetch_media`)
    const content = msg.content as Record<string, unknown> | undefined
    const fileUrl = typeof content?.file_url === 'string' ? content.file_url : undefined
    if (!fileUrl) {
      throw new Error(
        '文件在微信渠道侧尚未下载完成（入站时下载超时）。可稍等片刻后重试 fetch_media；若多次重试仍失败，说明渠道侧下载失败，请告知用户重新发送该文件'
      )
    }
    const handle = this.mediaHandleStore.findByCredential(rec.credential)
    if (handle) {
      const fileSize = content?.file_size
      await this.mediaHandleStore.update(handle, {
        credential: { ...rec.credential, url: fileUrl },
        ...(rec.size === undefined && typeof fileSize === 'number' ? { size: fileSize } : {}),
      })
    }
    return fileUrl
  }

  /** wechat 媒体下载：HTTP GET 公开 URL（connector 已传图床，无需 token）落盘。 */
  private async downloadFromUrl(rec: MediaHandleRecord): Promise<{ filePath: string; mimeType?: string; size: number } | null> {
    const url = rec.credential.url as string
    try {
      const res = await fetch(url)
      if (!res.ok) {
        console.warn(`[WechatChannel] media download HTTP ${res.status} for ${url}`)
        return null
      }
      const buf = Buffer.from(await res.arrayBuffer())
      const ext = rec.filename ? path.extname(rec.filename) : ''
      const safeExt = ext && /^\.[A-Za-z0-9]{1,8}$/.test(ext) ? ext : '.bin'
      const name = `${crypto.createHash('sha1').update(url).digest('hex')}${safeExt}`
      const mediaDir = path.join(this.dataDir, 'media')
      await fs.mkdir(mediaDir, { recursive: true })
      const filePath = path.join(mediaDir, name)
      await fs.writeFile(filePath, buf)
      return { filePath, size: buf.length, ...(rec.mime_type ? { mimeType: rec.mime_type } : {}) }
    } catch (err) {
      console.warn(`[WechatChannel] media download failed for ${url}:`, err)
      return null
    }
  }

  private handleGetSessions(params: GetSessionsParams) {
    const sessions = this.sessionManager.listSessions(params.type as SessionType | undefined)
    const page = params.pagination?.page ?? 1
    const pageSize = params.pagination?.page_size ?? 20
    const start = (page - 1) * pageSize
    const items = sessions.slice(start, start + pageSize)

    return {
      items,
      pagination: {
        page,
        page_size: pageSize,
        total_items: sessions.length,
        total_pages: Math.ceil(sessions.length / pageSize),
      },
    }
  }

  private async handleListContacts(params: ListContactsParams): Promise<ListContactsResult> {
    const page = params.pagination?.page ?? 1
    const pageSize = params.pagination?.page_size ?? 50
    const raw = await this.client.listContacts({
      keyword: params.search,
      page,
      pageSize,
    })

    return {
      items: raw.items.map((it): ContactItem => ({
        platform_user_id: it.username,
        display_name: it.nickname,
        ...(it.remark ? { remark: it.remark } : {}),
        ...(it.avatar_url ? { avatar_url: it.avatar_url } : {}),
      })),
      pagination: {
        page: raw.pagination.page,
        page_size: raw.pagination.pageSize,
        total_items: raw.pagination.total,
        total_pages: raw.pagination.totalPages,
      },
    }
  }

  private async handleListGroupMembers(params: ListGroupMembersParams): Promise<ListGroupMembersResult> {
    const session = this.sessionManager.findById(params.session_id)
    if (!session) throwError('NOT_FOUND', `Session ${params.session_id} not found`)
    if (session.type !== 'group') throwError('INVALID_ARGUMENT', `Session ${params.session_id} is not a group`)

    const resp = await this.client.getGroupMembers(session.platform_session_id)
    if (!resp) {
      return {
        items: [],
        pagination: { page: 1, page_size: 0, total_items: 0, total_pages: 1 },
        member_count: 0,
        members_complete: false,
        partial_reason: '上游服务暂时取不到群成员，数据可能过期。稍后重试或触发 sync_sessions 后再查。',
      }
    }

    const all: GroupMember[] = resp.members.map((m) => ({
      platform_user_id: m.username,
      display_name: m.chatroom_nick || m.nickname || undefined,
      role: 'member' as const,
    }))

    const page = params.pagination?.page ?? 1
    const pageSize = params.pagination?.page_size ?? 50
    const start = (page - 1) * pageSize
    const items = all.slice(start, start + pageSize)

    return {
      items,
      pagination: {
        page,
        page_size: pageSize,
        total_items: all.length,
        total_pages: Math.max(1, Math.ceil(all.length / pageSize)),
      },
      member_count: resp.memberCount,
      members_complete: true,
    }
  }

  private async handleListGroups(params: ListGroupsParams): Promise<ListGroupsResult> {
    const page = params.pagination?.page ?? 1
    const pageSize = params.pagination?.page_size ?? 50
    const raw = await this.client.listGroups({
      keyword: params.search,
      page,
      pageSize,
    })

    return {
      items: raw.items.map((it): GroupItem => ({
        platform_session_id: it.chatroomName,
        group_name: it.name,
      })),
      pagination: {
        page: raw.pagination.page,
        page_size: raw.pagination.pageSize,
        total_items: raw.pagination.total,
        total_pages: raw.pagination.totalPages,
      },
    }
  }

  private handleGetSession(params: GetSessionParams) {
    const session = this.sessionManager.findById(params.session_id)
    if (!session) throw new RpcError('NOT_FOUND', 'Session not found')
    return { session }
  }

  private handleFindOrCreatePrivateSession(params: FindOrCreatePrivateSessionParams) {
    return this.sessionManager.upsert({
      platform_session_id: params.platform_user_id,
      type: 'private',
      title: params.platform_user_id,
      sender_wxid: params.platform_user_id,
      sender_name: params.platform_user_id,
    })
  }

  private async handleGetHistory(params: GetHistoryParams) {
    const session = this.sessionManager.findById(params.session_id)
    if (!session) throw new Error('Session not found')

    const talker = session.platform_session_id
    const requestedLimit = params.limit ?? params.pagination?.page_size ?? 20
    // connector 不支持 keyword 过滤，本地过滤会缩减结果集，多取一些以补偿
    const fetchLimit = params.keyword ? requestedLimit * 5 : requestedLimit

    const messages = await this.client.getMessages({
      talker,
      limit: fetchLimit,
      before: params.time_range?.before,
      after: params.time_range?.after,
    })

    let filtered = messages
    if (params.keyword) {
      const kw = params.keyword.toLowerCase()
      filtered = messages.filter((m) => {
        const content = m.content as Record<string, unknown> | undefined
        const text = (content?.text as string) ?? ''
        return text.toLowerCase().includes(kw)
      })
    }

    // connector 不支持 page offset，只能取最近 N 条后截取
    const protocolItems = filtered
      .slice(-requestedLimit)
      .map((m) => connectorMsgToProtocolItem(m, talker))

    return {
      items: protocolItems,
      pagination: {
        page: 1,
        page_size: requestedLimit,
        total_items: protocolItems.length,
        total_pages: 1,
      },
    }
  }

  private async handleGetMessage(params: GetMessageParams) {
    const session = this.sessionManager.findById(params.session_id)
    if (!session) throw new Error('Session not found')

    const msg = await this.client.getMessageById(params.platform_message_id)
    if (!msg || msg.fieldTalker !== session.platform_session_id) throw new Error('Message not found')

    return connectorMsgToProtocolItem(msg, session.platform_session_id)
  }

  // ============================================================================
  // 健康检查
  // ============================================================================

  protected override async getHealthDetails(): Promise<Record<string, unknown>> {
    const connected = this.socket !== null
    return {
      platform: 'wechat',
      platform_connected: connected,
      connector_url: this.wechatConfig.connector_url,
      socket_connected: connected,
      active_sessions: this.sessionManager.listSessions().length,
    }
  }
}

// ============================================================================
// 工具函数
// ============================================================================

/** wechat-connector 消息 → Crabot 协议 HistoryMessage 格式 */
function connectorMsgToProtocolItem(m: Record<string, unknown>, talker: string) {
  const content = m.content as Record<string, unknown>
  const fieldType = (m.fieldType as number) ?? (content.type as number) ?? 0
  const isSend = (m.fieldIsSend as number) === 1
  const { content: msgContent, features } = formatWechatContent(fieldType, content)

  return {
    platform_message_id: m.id as string,
    sender: {
      platform_user_id: isSend ? '_self' : (content.group_sender as string ?? talker),
      platform_display_name: isSend ? 'bot' : (content.group_sender as string ?? talker),
    },
    content: msgContent,
    features: {
      is_mention_crab: false,
      ...features,
    },
    platform_timestamp: connectorTimeToISO(m.fieldCreateTime as string),
  }
}

/** wechat-connector 秒/毫秒时间戳字符串 → ISO 8601 */
function verifiedConnectorTime(value: unknown): string | undefined {
  if ((typeof value !== 'string' && typeof value !== 'number') || !/^\d{1,13}$/.test(String(value)) || Number(value) <= 0) return undefined
  return connectorTimeToISO(String(value))
}

function originalWechatFile(raw: Record<string, unknown>): MessageContent {
  if (!raw || ![raw.file_name, raw.text].some(value => typeof value === 'string' && value.trim())) throw new Error('微信原文件名无法核实。')
  return formatWechatContent(9, raw).content
}

function wechatMediaCredential(binding: SystemChannelAccount, kind: 'file' | 'image', chat: string, id: string, sender: string, time: string) {
  return { ...binding, platform_session_id: chat, platform_message_id: id, platform_sender_id: sender, platform_timestamp: time,
    message_id: id, file_unique_id: systemChannelAttachmentId(binding, '', chat, id, kind + ':' + id) }
}

function connectorTimeToISO(ts: string): string {
  const value = Number(ts)
  if (!Number.isFinite(value)) return new Date().toISOString()
  const ms = value < 1e12 ? value * 1000 : value
  return new Date(ms).toISOString()
}

function throwError(code: string, message: string): never {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  throw err
}
