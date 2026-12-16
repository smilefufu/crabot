/**
 * TelegramChannel - Crabot Channel 模块主类
 *
 * 通过 Telegram Bot API 接入 Telegram：
 * - 收消息：Long Polling (getUpdates)
 * - 发消息：sendMessage / sendPhoto / sendDocument
 *
 * 对齐：protocol-channel.md 所有端点
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import type { SystemChannelReceiver } from 'crabot-shared/dist/channel-plugin.js'
import type { SystemChannelOriginal } from 'crabot-shared/dist/system-channel-intake.js'
import { sha256CanonicalJson } from 'crabot-shared/dist/canonical-json.js'
import {
  ModuleBase,
  type ModuleConfig,
  generateId,
  generateTimestamp,
  type Event,
  decideMarkdownEnabled,
  markdownToTelegramHtml,
  MARKDOWN_FORMAT_VALUES,
  type MarkdownFormat,
  type TelegramParseMode,
  MediaHandleStore,
  MediaCleaner,
  MediaFetchManager,
  RpcError,
  type FetchMediaResult,
  type MediaHandleRecord,
} from 'crabot-shared'
import { TelegramClient, TelegramApiError } from './telegram-client.js'
import { SessionManager } from './session-manager.js'
import { MessageStore } from './message-store.js'
import { splitText } from './text-splitter.js'
import type {
  TgUpdate,
  TgMessage,
  TgUser,
  ChannelMessage,
  ChannelCapabilities,
  MessageContent,
  StoredMessage,
  SendMessageParams,
  SendMessageResult,
  GetSessionsParams,
  GetSessionParams,
  FindOrCreatePrivateSessionParams,
  GetHistoryParams,
  GetMessageParams,
  SessionType,
  TelegramChannelConfig,
  TelegramCacheConfig,
  ListGroupMembersParams,
  ListGroupMembersResult,
  GroupMember,
  FetchMediaParams,
} from './types.js'

const MAX_MESSAGE_LENGTH = 4096
const MAX_CAPTION_LENGTH = 1024
const MAX_FILE_SIZE = 50 * 1024 * 1024 // 50 MB

// ============================================================================
// 配置
// ============================================================================

export interface TelegramChannelInitConfig {
  module_id: string
  module_type: 'channel'
  version: string
  protocol_version: string
  port: number
  data_dir: string
  telegram: TelegramChannelConfig
  cache?: Partial<TelegramCacheConfig>
}

// ============================================================================
// TelegramChannel
// ============================================================================

export class TelegramChannel extends ModuleBase {
  private readonly client: TelegramClient
  private readonly sessionManager: SessionManager
  private readonly messageStore: MessageStore
  private readonly telegramConfig: TelegramChannelConfig
  private readonly dataDir: string
  private readonly mediaHandleStore: MediaHandleStore
  private readonly mediaCleaner: MediaCleaner
  private readonly mediaFetch: MediaFetchManager

  private botUser: TgUser | null = null
  /** Cached lowercase @username for mention detection */
  private botMentionLower: string | null = null

  private pollingActive = false
  private pollingOffset: number | undefined = undefined
  private pending?: { updateHash: string; original: SystemChannelOriginal; history: Parameters<MessageStore['appendInbound']>[0] }

  constructor(config: TelegramChannelInitConfig, private readonly receiver?: SystemChannelReceiver) {
    const moduleConfig: ModuleConfig = {
      moduleId: config.module_id,
      moduleType: config.module_type,
      version: config.version,
      protocolVersion: config.protocol_version,
      port: config.port,
      subscriptions: [],
    }

    super(moduleConfig)

    if ((config.telegram as { mode?: string }).mode === 'webhook') throw new RpcError('INVALID_PARAMS', 'Telegram Webhook 已移除，请改用 polling')
    this.telegramConfig = config.telegram
    this.dataDir = config.data_dir
    this.client = new TelegramClient(config.telegram.bot_token)
    this.sessionManager = new SessionManager(config.module_id, config.data_dir)
    this.messageStore = new MessageStore(config.data_dir, config.cache)
    this.mediaHandleStore = new MediaHandleStore(config.data_dir, !!receiver)
    this.mediaCleaner = new MediaCleaner(config.data_dir, 7)
    this.mediaFetch = new MediaFetchManager({
      store: this.mediaHandleStore,
      channelId: this.config.moduleId,
      download: async (rec) => {
        try {
          if (this.receiver && !this.isCurrentMediaRecord(rec)) return null
          const { localPath } = await this.client.downloadFileToLocal(
            rec.credential.file_id as string,
            path.join(this.dataDir, 'media'),
            this.receiver ? rec.credential.file_unique_id as string | undefined : undefined,
          )
          const stat = await fs.stat(localPath)
          return { filePath: localPath, size: stat.size, ...(rec.mime_type ? { mimeType: rec.mime_type } : {}) }
        } catch (err) {
          console.warn('[TelegramChannel] media download failed:', err)
          return null
        }
      },
      publishEvent: (event) => this.rpcClient.publishEvent(event, this.config.moduleId).then(() => undefined),
    })

    this.registerMethods()
  }

  // ============================================================================
  // 生命周期
  // ============================================================================

  protected override async onStart(): Promise<void> {
    this.botUser = await this.client.getMe()
    if (this.receiver) {
      if (!this.botUser.is_bot || !Number.isSafeInteger(this.botUser.id) || this.botUser.id <= 0) {
        throw new Error('Telegram 未返回可核实的 Bot 账号。')
      }
      await this.receiver.open({ platform_account_id: String(this.botUser.id) })
    }
    this.botMentionLower = this.botUser.username
      ? `@${this.botUser.username}`.toLowerCase()
      : null

    console.log(
      `[TelegramChannel] Bot: @${this.botUser.username} (${this.botUser.first_name}, id=${this.botUser.id})`
    )

    await fs.mkdir(path.join(this.dataDir, 'media'), { recursive: true })

    await this.mediaHandleStore.init()
    await this.migrateKnownLegacySessionHistories()
    this.messageStore.startCleanup()
    this.mediaCleaner.startCleanup()

    await this.startPolling()
  }

  protected override async onStop(): Promise<void> {
    this.pollingActive = false
    this.pending = undefined
    this.messageStore.stopCleanup()
    this.mediaCleaner.stopCleanup()


  }

  // ============================================================================
  // Long Polling
  // ============================================================================

  private async startPolling(): Promise<void> {
    this.receiver?.signal.throwIfAborted()
    await this.client.deleteWebhook()
    this.receiver?.signal.throwIfAborted()
    this.pollingActive = true
    console.log('[TelegramChannel] Starting long polling...')

    this.pollLoop().catch((error) => {
      console.error('[TelegramChannel] Poll loop crashed:', error)
    })
  }

  private async pollLoop(): Promise<void> {
    let backoffMs = 1000

    while (this.pollingActive) {
      try {
        const updates = await this.client.getUpdates(this.pollingOffset, 30)

        backoffMs = 1000

        for (const update of updates) {
          if (this.receiver) {
            if (!this.pollingActive || this.receiver.signal.aborted) return
            await this.handleUpdate(update)
            if (!this.pollingActive || this.receiver.signal.aborted) return
            this.pollingOffset = update.update_id + 1
            continue
          }
          this.pollingOffset = update.update_id + 1
          this.handleUpdate(update).catch((error) => {
            console.error('[TelegramChannel] Error handling update:', error)
          })
        }
      } catch (error) {
        if (!this.pollingActive) break

        if (error instanceof TelegramApiError && error.errorCode === 409) {
          console.warn('[TelegramChannel] Polling conflict (409): another instance is polling')
        } else {
          console.error('[TelegramChannel] Polling error:', error)
        }

        await new Promise((resolve) => setTimeout(resolve, backoffMs))
        backoffMs = Math.min(backoffMs * 2, 30_000)
      }
    }
  }

  // ============================================================================
  // Update 处理
  // ============================================================================

  private async handleUpdate(update: TgUpdate): Promise<void> {
    const message = update.message ?? update.edited_message
    if (!message) return
    if (!message.from) return

    // 跳过服务消息（入群、退群等），它们没有用户内容
    if (message.new_chat_members || message.left_chat_member) return

    const updateHash = this.receiver ? sha256CanonicalJson(update) : undefined
    if (this.receiver && this.pending && this.pending.updateHash === updateHash) {
      await this.submitPending(this.receiver, this.pending)
      return
    }

    const chatId = String(message.chat.id)
    const isGroup = message.chat.type === 'group' || message.chat.type === 'supergroup'
    const senderId = String(message.from.id)
    const senderName = formatTgUserName(message.from)

    const chatTitle = isGroup
      ? (message.chat.title ?? `Group ${chatId}`)
      : senderName

    console.log(
      `[TelegramChannel] Message: sender=${senderName} (${senderId}), ` +
      `chat=${chatTitle}, type=${isGroup ? 'group' : 'private'}`
    )

    const { session } = this.sessionManager.upsert({
      platform_session_id: chatId,
      type: isGroup ? 'group' : 'private',
      title: chatTitle,
      sender_user_id: senderId,
      sender_name: senderName,
    })

    const content = await this.convertMessageContent(message, session.id)
    const isMentionCrab = this.detectBotMention(message)

    // 引用回复：把被引用消息以 quote prefix 形式 inline 进当前 text，
    // agent 端无需额外 schema 即可看到引用上下文（spec §4.4 设计简化方案）
    const replyTo = message.reply_to_message
    const enriched = replyTo
      ? {
          ...content,
          text: buildReplyQuotePrefix(replyTo) + (content.text ?? ''),
        }
      : content

    const channelMessage = {
      platform_message_id: String(message.message_id),
      session: {
        session_id: session.id,
        channel_id: this.config.moduleId,
        type: session.type,
      },
      sender: {
        platform_user_id: senderId,
        platform_display_name: senderName,
      },
      content: enriched,
      features: {
        is_mention_crab: isMentionCrab,
        ...(replyTo ? { reply_to_message_id: String(replyTo.message_id) } : {}),
        ...(this.receiver && message.message_thread_id !== undefined ? { thread_id: String(message.message_thread_id) } : {}),
      },
      platform_timestamp: new Date(message.date * 1000).toISOString(),
    } satisfies ChannelMessage

    const history = {
      sessionId: session.id,
      platformMessageId: String(message.message_id),
      senderPlatformUserId: senderId,
      senderName,
      text: content.text ?? '',
      contentType: content.type,
      mediaUrl: content.media_url,
      mimeType: content.mime_type,
      filename: content.filename,
      timestamp: channelMessage.platform_timestamp,
    }
    if (this.receiver && updateHash) {
      this.receiver.signal.throwIfAborted()
      const media = message.photo?.at(-1) ?? message.document
      if (media && (!media.file_unique_id || !['image', 'file'].includes(content.type))) {
        throw new Error('Telegram 原附件未能核实，尚未确认该条消息。')
      }
      const original: SystemChannelOriginal = {
        kind: update.edited_message ? 'edit' : 'original',
        platform_session_id: chatId, message: channelMessage,
        ...(replyTo ? { platform_text: content.text ?? '' } : {}),
        ...(media ? { attachment_ids: [media.file_unique_id] } : {}),
        ...(this.botUser ? { crab_display_name: formatTgUserName(this.botUser) } : {}),
        ...(this.botUser?.username ? { crab_self_handle: '@' + this.botUser.username } : {}),
      }
      this.pending = { updateHash, original, history }
      await this.submitPending(this.receiver, this.pending)
      return
    }

    await this.messageStore.appendInbound(history)
    const event: Event = {
      id: generateId(),
      type: 'channel.message_received',
      source: this.config.moduleId,
      payload: {
        channel_id: this.config.moduleId,
        message: channelMessage,
        ...(this.botUser ? { crab_display_name: formatTgUserName(this.botUser) } : {}),
        // 多 bot 群里 dispatcher / worker 用它区分"消息正文里哪个 @ 是发给我的"。
        // telegram 正文 @ 形式就是 `@<username>`，与此值字面对齐。
        ...(this.botUser?.username ? { crab_self_handle: `@${this.botUser.username}` } : {}),
      },
      timestamp: generateTimestamp(),
    }

    await this.rpcClient.publishEvent(event, this.config.moduleId)
    console.log(`[TelegramChannel] Published channel.message_received, session=${session.id}`)
  }

  private async submitPending(receiver: SystemChannelReceiver, pending: NonNullable<TelegramChannel['pending']>): Promise<void> {
    const receipt = await receiver.submit(pending.original)
    if (!this.pollingActive || receiver.signal.aborted) return
    if (receipt.state !== 'conflict' && !await this.messageStore.findByMessageId(pending.history.sessionId, pending.history.platformMessageId)) {
      await this.messageStore.appendInbound(pending.history)
    }
    this.pending = undefined
  }

  // ============================================================================
  // 消息内容转换
  // ============================================================================

  private async convertMessageContent(msg: TgMessage, sessionId: string): Promise<MessageContent> {
    const mediaDir = path.join(this.dataDir, 'media')

    if (msg.photo && msg.photo.length > 0) {
      const largest = msg.photo[msg.photo.length - 1]
      try {
        const { localPath } = await this.client.downloadFileToLocal(
          largest.file_id,
          mediaDir,
          this.receiver ? largest.file_unique_id : undefined,
        )
        return {
          type: 'image',
          ...(msg.caption === undefined ? {} : { text: msg.caption }),
          media_url: localPath,
          mime_type: 'image/jpeg',
        }
      } catch (error) {
        console.error('[TelegramChannel] Failed to download photo:', error)
        return { type: 'text', text: msg.caption ?? '[图片下载失败]' }
      }
    }

    if (msg.document) {
      const handle = await this.mediaHandleStore.put({
        kind: 'file',
        ...(msg.document.file_name !== undefined ? { filename: msg.document.file_name } : {}),
        ...(msg.document.mime_type !== undefined ? { mime_type: msg.document.mime_type } : {}),
        ...(msg.document.file_size !== undefined ? { size: msg.document.file_size } : {}),
        session_id: sessionId,
        credential: { file_id: msg.document.file_id, ...(this.receiver ? {
          platform_account_id: String(this.botUser!.id), platform_session_id: String(msg.chat.id),
          platform_message_id: String(msg.message_id), file_unique_id: msg.document.file_unique_id,
        } : {}) },
      })
      return {
        type: 'file',
        ...(msg.caption ? { text: msg.caption } : {}),
        ...(msg.document.file_name !== undefined ? { filename: msg.document.file_name } : {}),
        ...(msg.document.mime_type !== undefined ? { mime_type: msg.document.mime_type } : {}),
        ...(msg.document.file_size !== undefined ? { size: msg.document.file_size } : {}),
        handle,
        status: 'not_fetched',
      }
    }

    if (msg.voice) return { type: 'text', text: '[语音消息]' }
    if (msg.video) return { type: 'text', text: msg.caption ?? '[视频消息]' }
    if (msg.sticker) return { type: 'text', text: msg.sticker.emoji ?? '[贴纸]' }
    if (msg.audio) return { type: 'text', text: msg.caption ?? '[音频消息]' }
    if (msg.location) {
      return {
        type: 'text',
        text: `[位置: ${msg.location.latitude}, ${msg.location.longitude}]`,
      }
    }

    return { type: 'text', text: msg.text ?? '' }
  }

  private detectBotMention(msg: TgMessage): boolean {
    if (!this.botUser) return false

    const entities = msg.entities ?? msg.caption_entities ?? []
    const text = msg.text ?? msg.caption ?? ''

    for (const entity of entities) {
      // @username 形式的 mention
      if (entity.type === 'mention' && this.botMentionLower) {
        const mentionText = text.slice(entity.offset, entity.offset + entity.length)
        if (mentionText.toLowerCase() === this.botMentionLower) {
          return true
        }
      }
      // 通过菜单选择的 text_mention（entity 带 user 对象，按 bot id 匹配）
      if (entity.type === 'text_mention' && entity.user?.id === this.botUser.id) {
        return true
      }
    }

    return false
  }

  // ============================================================================
  // RPC 方法注册
  // ============================================================================

  private registerMethods(): void {
    this.registerMethod('send_message', this.handleSendMessage.bind(this))
    this.registerMethod('get_capabilities', this.handleGetCapabilities.bind(this))
    this.registerMethod('get_sessions', this.handleGetSessions.bind(this))
    this.registerMethod('get_session', this.handleGetSession.bind(this))
    this.registerMethod('find_or_create_private_session', this.handleFindOrCreatePrivateSession.bind(this))
    this.registerMethod('get_history', this.handleGetHistory.bind(this))
    this.registerMethod('get_message', this.handleGetMessage.bind(this))
    this.registerMethod('get_platform_user_info', this.handleGetPlatformUserInfo.bind(this))
    this.registerMethod('get_config', this.handleGetConfig.bind(this))
    this.registerMethod('update_config', this.handleUpdateConfig.bind(this))
    this.registerMethod('add_reaction', this.handleAddReaction.bind(this))
    this.registerMethod('list_group_members', this.handleListGroupMembers.bind(this))
    this.registerMethod('fetch_media', this.handleFetchMedia.bind(this))
  }

  /**
   * kind → emoji 映射。'acknowledged' = 已接收开始处理。
   * Spec: 2026-06-04-channel-task-pickup-reaction-design.md §3
   */
  private static readonly REACTION_EMOJI_BY_KIND: Record<string, string> = {
    acknowledged: '✍',
  }

  private async handleAddReaction(params: {
    session_id: string
    platform_message_id: string
    kind: string
  }): Promise<{ added: boolean }> {
    const session = this.sessionManager.findById(params.session_id)
    if (!session) throwError('NOT_FOUND', `Session not found: ${params.session_id}`)
    const emoji = TelegramChannel.REACTION_EMOJI_BY_KIND[params.kind]
    if (!emoji) throwError('INVALID_ARGUMENT', `Unknown reaction kind: ${params.kind}`)
    const msgId = parseInt(params.platform_message_id, 10)
    if (!Number.isFinite(msgId)) throwError('INVALID_ARGUMENT', `Invalid platform_message_id: ${params.platform_message_id}`)
    await this.client.setMessageReaction(session.platform_session_id, msgId, emoji)
    return { added: true }
  }

  // ============================================================================
  // Channel 协议方法实现
  // ============================================================================

  private async handleSendMessage(params: SendMessageParams): Promise<SendMessageResult> {
    const session = this.sessionManager.findById(params.session_id)
    if (!session) {
      throw new Error(`Session not found: ${params.session_id}`)
    }

    const chatId = session.platform_session_id
    const text = params.content.text ?? ''
    const replyTo = params.features?.reply_to_message_id
      ? parseInt(params.features.reply_to_message_id, 10)
      : undefined

    console.log(
      `[TelegramChannel] Sending message to chat ${chatId} (${text.length} chars): ${text.slice(0, 50)}...`
    )

    const sentIds = await this.dispatchSend(params, chatId, text, replyTo)
    const firstId = String(sentIds[0])
    const sentAt = generateTimestamp()

    await this.migrateLegacySessionHistory(params.session_id, session.id)
    await this.messageStore.appendOutbound({
      sessionId: session.id,
      platformMessageId: firstId,
      text: text || '[非文本消息]',
      contentType: params.content.type,
      timestamp: sentAt,
    })

    return { platform_message_id: firstId, sent_at: sentAt }
  }

  /**
   * 按 content.type 选择发送方式，超长文本/caption 自动按 Telegram 限制切分多条。
   * 第一条消息绑定 reply_to_message_id，后续接力发送不带 reply_to。
   * 返回所有发出的 message_id（顺序）。
   */
  private async dispatchSend(
    params: SendMessageParams,
    chatId: string,
    text: string,
    replyTo: number | undefined
  ): Promise<number[]> {
    const { type, file_path, media_url, filename } = params.content
    const source = file_path ?? media_url
    const hasMedia = (type === 'image' || type === 'file') && !!source

    if (hasMedia) {
      const media = await loadMediaSource(source!)
      const sendFn = type === 'image'
        ? this.client.sendPhoto.bind(this.client)
        : this.client.sendDocument.bind(this.client)

      // 第一段塞 caption（按 MAX_CAPTION_LENGTH 切分 + 膨胀比折扣），后续段独立发 text
      const captionChunks = this.splitForRender(text, MAX_CAPTION_LENGTH)
      const captionRender = captionChunks.length > 0 ? this.renderTextForTelegram(captionChunks[0]) : null

      const firstMsg = await sendFn(chatId, media, {
        ...(replyTo ? { reply_to_message_id: replyTo } : {}),
        ...(captionRender ? { caption: captionRender.text, parse_mode: captionRender.parseMode } : {}),
        ...(type === 'file' && filename ? { filename } : {}),
      })
      const ids = [firstMsg.message_id]

      for (let i = 1; i < captionChunks.length; i++) {
        const render = this.renderTextForTelegram(captionChunks[i])
        const sent = await this.client.sendMessage(chatId, render.text, { parse_mode: render.parseMode })
        ids.push(sent.message_id)
      }
      return ids
    }

    return this.sendTextChunks(chatId, text, replyTo)
  }

  /**
   * 切分先按原始 markdown 文本算，再逐段渲染。渲染后 HTML 超阈时按膨胀比把
   * 原始段进一步切到能容纳的目标长度——避免整段直接降级丢失格式。
   */
  private async sendTextChunks(
    chatId: string,
    text: string,
    replyTo: number | undefined
  ): Promise<number[]> {
    const sources = this.splitForRender(text)

    const ids: number[] = []
    for (let i = 0; i < sources.length; i++) {
      const render = this.renderTextForTelegram(sources[i])
      const sent = await this.client.sendMessage(chatId, render.text, {
        ...(i === 0 && replyTo ? { reply_to_message_id: replyTo } : {}),
        parse_mode: render.parseMode,
      })
      ids.push(sent.message_id)
    }
    return ids
  }

  /**
   * 切分到「渲染后每段都不超 MAX_MESSAGE_LENGTH」。markdown 渲染（尤其 GFM 表格 → <pre>）
   * 会把原文撑大 1.3~2x，所以切分预算要按膨胀比折扣，超阈段按比例进一步切。
   *
   * 注意要拿 markdownToTelegramHtml 的"裸渲染长度"判断膨胀，而不是 renderTextForTelegram
   * 的输出长度——后者超阈时已经回退成纯文本，长度反而落回原值，会让超阈段悄悄漏过。
   */
  private splitForRender(text: string, maxOut = MAX_MESSAGE_LENGTH): string[] {
    if (!text) return []
    const initial = splitText(text, maxOut)
    const sources = initial.length === 0 ? [text] : initial

    const result: string[] = []
    for (const chunk of sources) {
      const enabled = decideMarkdownEnabled(this.telegramConfig.markdown_format, chunk)
      const renderedLen = enabled ? markdownToTelegramHtml(chunk).length : chunk.length
      if (renderedLen <= maxOut) {
        result.push(chunk)
        continue
      }
      // 按膨胀比反推安全的原文上限再切；留 10% 安全余量
      const ratio = Math.max(1, renderedLen / Math.max(1, chunk.length))
      const targetRaw = Math.max(256, Math.floor((maxOut / ratio) * 0.9))
      const subChunks = splitText(chunk, targetRaw)
      for (const sub of subChunks.length === 0 ? [chunk] : subChunks) {
        // 极端情况下二次切完仍可能超阈（例如单个超大代码块），那时 renderTextForTelegram
        // 自身的 length 守门会再降级为纯文本，至少不会发出非法 HTML
        result.push(sub)
      }
    }
    return result
  }

  /** 渲染结果若仍超过 Telegram 长度上限，整段降级为纯文本作为最后的安全网。 */
  private renderTextForTelegram(chunk: string): { text: string; parseMode?: TelegramParseMode } {
    if (!decideMarkdownEnabled(this.telegramConfig.markdown_format, chunk)) {
      return { text: chunk }
    }
    const html = markdownToTelegramHtml(chunk)
    if (html.length > MAX_MESSAGE_LENGTH) return { text: chunk }
    return { text: html, parseMode: 'HTML' }
  }

  private handleGetCapabilities(): ChannelCapabilities {
    return {
      supported_message_types: ['text', 'image', 'file'],
      supported_features: ['reaction'],
      supports_history_query: true,
      supports_platform_user_query: true,
      max_message_length: MAX_MESSAGE_LENGTH,
      max_file_size: MAX_FILE_SIZE,
      supports_file_path: true,
      supports_list_contacts: false,
      supports_list_groups: false,
      supports_list_group_members: true,
      supports_media_fetch: true,
    }
  }

  private isCurrentMediaRecord(record: MediaHandleRecord): boolean {
    const source = record.credential
    return this.pollingActive && !this.receiver?.signal.aborted && !!this.botUser && !!record.session_id
      && source.platform_account_id === String(this.botUser.id)
      && typeof source.platform_session_id === 'string' && !!source.platform_session_id
      && typeof source.platform_message_id === 'string' && !!source.platform_message_id
      && typeof source.file_id === 'string' && !!source.file_id
      && typeof source.file_unique_id === 'string' && !!source.file_unique_id
  }

  private async handleFetchMedia(params: FetchMediaParams): Promise<FetchMediaResult> {
    const record = this.mediaHandleStore.get(params.handle)
    if (!this.receiver || !record) return this.mediaFetch.fetch(params.handle)
    const unavailable = { status: 'failed', error: '无法核实当前 Telegram 账号的原附件。请重发该附件。' } as const
    if (!this.isCurrentMediaRecord(record)) return unavailable
    const originalBot = this.botUser
    if (record.downloaded_file_path) {
      const file = record.downloaded_file_path
      if (path.dirname(file) !== path.join(this.dataDir, 'media')
        || (path.basename(file) !== record.credential.file_unique_id && path.parse(file).name !== record.credential.file_unique_id)) return unavailable
      try {
        const stat = await fs.lstat(file)
        if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o022)
          || await fs.realpath(file) !== file) return unavailable
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return unavailable
      }
    }
    if (originalBot !== this.botUser || !this.isCurrentMediaRecord(record)) return unavailable
    const result = await this.mediaFetch.fetch(params.handle)
    return originalBot === this.botUser && this.isCurrentMediaRecord(record) ? result : unavailable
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

  private handleGetSession(params: GetSessionParams) {
    const session = this.sessionManager.findById(params.session_id)
    if (!session) throw new RpcError('NOT_FOUND', 'Session not found')
    return { session }
  }

  private async handleListGroupMembers(params: ListGroupMembersParams): Promise<ListGroupMembersResult> {
    const session = this.sessionManager.findById(params.session_id)
    if (!session) throwError('NOT_FOUND', `Session ${params.session_id} not found`)
    if (session.type !== 'group') throwError('INVALID_ARGUMENT', `Session ${params.session_id} is not a group`)

    const chatId = session.platform_session_id
    let memberCount: number
    let admins: GroupMember[]
    try {
      const [count, rawAdmins] = await Promise.all([
        this.client.getChatMemberCount(chatId),
        this.client.getChatAdministrators(chatId),
      ])
      memberCount = count
      admins = rawAdmins.map((m): GroupMember => ({
        platform_user_id: String(m.user.id),
        display_name: formatTgUserName(m.user),
        role: m.status === 'creator' ? 'owner' : 'admin',
      }))
    } catch (err) {
      if (err instanceof TelegramApiError && (err.errorCode === 403 || err.errorCode === 401)) {
        throwError('PERMISSION_DENIED', err.message)
      }
      throw err
    }

    const page = params.pagination?.page ?? 1
    const pageSize = params.pagination?.page_size ?? 50
    const start = (page - 1) * pageSize
    const items = admins.slice(start, start + pageSize)

    return {
      items,
      pagination: {
        page,
        page_size: pageSize,
        total_items: admins.length,
        total_pages: Math.max(1, Math.ceil(admins.length / pageSize)),
      },
      member_count: memberCount,
      members_complete: false,
      partial_reason:
        '平台不允许枚举普通成员。member_count 准确；items 只含管理员（如果有）。' +
        '要确认某个特定用户是否在群里，用 get_platform_user_info 单查。',
    }
  }

  private handleFindOrCreatePrivateSession(params: FindOrCreatePrivateSessionParams) {
    return this.sessionManager.upsert({
      platform_session_id: params.platform_user_id,
      type: 'private',
      title: params.platform_user_id,
      sender_user_id: params.platform_user_id,
      sender_name: params.platform_user_id,
    })
  }

  private async handleGetHistory(params: GetHistoryParams) {
    const session = this.sessionManager.findById(params.session_id)
    if (!session) throw new Error('Session not found')

    const pageSize = params.limit ?? params.pagination?.page_size ?? 20
    const page = params.limit ? undefined : (params.pagination?.page ?? 1)

    await this.migrateLegacySessionHistory(params.session_id, session.id)
    const { items, total } = await this.messageStore.query({
      sessionId: session.id,
      keyword: params.keyword,
      timeRange: params.time_range,
      page: page,
      pageSize: pageSize,
    })

    return {
      items: items.map(storedMessageToProtocol),
      pagination: {
        page: page ?? 1,
        page_size: pageSize,
        total_items: total,
        total_pages: Math.ceil(total / pageSize),
      },
    }
  }

  private async handleGetMessage(params: GetMessageParams) {
    const session = this.sessionManager.findById(params.session_id)
    if (!session) throw new Error('Session not found')

    await this.migrateLegacySessionHistory(params.session_id, session.id)
    const msg = await this.messageStore.findByMessageId(session.id, params.platform_message_id)
    if (!msg) throw new Error('Message not found')

    return storedMessageToProtocol(msg)
  }

  private async migrateLegacySessionHistory(requestedSessionId: string, canonicalSessionId: string): Promise<void> {
    const legacyIds = new Set([
      requestedSessionId,
      ...this.sessionManager.legacyIdsFor(canonicalSessionId),
    ])
    for (const legacyId of legacyIds) {
      await this.messageStore.migrateSessionId(legacyId, canonicalSessionId)
    }
  }

  private async migrateKnownLegacySessionHistories(): Promise<void> {
    for (const { legacyId, stableId } of this.sessionManager.legacyAliasPairs()) {
      await this.messageStore.migrateSessionId(legacyId, stableId)
    }
  }

  private async handleGetPlatformUserInfo(params: { platform_user_id: string }) {
    const userId = parseInt(params.platform_user_id, 10)
    if (isNaN(userId)) {
      throw new Error(`Invalid platform_user_id: ${params.platform_user_id}`)
    }

    const chat = await this.client.getChat(userId)
    return {
      platform_user_id: params.platform_user_id,
      display_name: [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.username || params.platform_user_id,
      avatar_url: undefined,
      extra: {
        username: chat.username,
        chat_type: chat.type,
      },
    }
  }

  // ============================================================================
  // 配置管理（protocol-channel §6.1）
  // ============================================================================

  private handleGetConfig() {
    const cfg: Record<string, unknown> = {
      platform: 'telegram',
      credentials: {
        bot_token: '***',
      },
      markdown_format: this.telegramConfig.markdown_format,
      crab_platform_user_id: this.botUser ? String(this.botUser.id) : '',
    }
    return {
      config: cfg,
      schema: {
        'credentials.bot_token': { sensitive: true, hot_reload: false, description: 'Bot Token，变更需重启' },
        'markdown_format': { hot_reload: true, description: 'Markdown 渲染开关：auto / on / off' },
      },
    }
  }

  private handleUpdateConfig(params: {
    config?: {
      credentials?: { bot_token?: string }
      markdown_format?: MarkdownFormat
    }
  }): { config: Record<string, unknown>; requires_restart: boolean } {
    const incoming = params.config ?? {}
    if ((incoming as { mode?: string }).mode === 'webhook') throw new RpcError('INVALID_PARAMS', 'Telegram Webhook 已移除，请改用 polling')
    let requiresRestart = false

    const creds = incoming.credentials ?? {}
    // 空串与 *** 占位符一律跳过（admin 端 mask 回显或留空都是"未改动"信号；
    // 真要清掉敏感字段请走"停模块 + 改 env"，避免一次保存意外擦掉凭证）
    if (typeof creds.bot_token === 'string' && creds.bot_token && creds.bot_token !== '***') {
      this.telegramConfig.bot_token = creds.bot_token
      requiresRestart = true
    }
    if (incoming.markdown_format && MARKDOWN_FORMAT_VALUES.includes(incoming.markdown_format)) {
      this.telegramConfig.markdown_format = incoming.markdown_format
    }

    const masked = this.handleGetConfig().config
    return { config: masked, requires_restart: requiresRestart }
  }

  // ============================================================================
  // 健康检查
  // ============================================================================

  protected override async getHealthDetails(): Promise<Record<string, unknown>> {
    return {
      platform: 'telegram',
      platform_connected: this.botUser !== null,
      bot_username: this.botUser?.username ?? null,
      active_sessions: this.sessionManager.listSessions().length,
      polling_active: this.pollingActive,
    }
  }
}

// ============================================================================
// 工具函数
// ============================================================================

async function loadMediaSource(source: string): Promise<string | Buffer> {
  try {
    return await fs.readFile(source)
  } catch {
    return source
  }
}

/** 把 Telegram 用户的 first_name/last_name 拼成展示名 */
function formatTgUserName(user: { first_name: string; last_name?: string }): string {
  return user.first_name + (user.last_name ? ` ${user.last_name}` : '')
}

/** 构造引用消息的 quote prefix：`> [引用 Sender HH:MM msg_id=N] text\n\n`
 *  msg_id 让 worker 能用 `mcp__crab-messaging__get_message` 直接拉原消息，
 *  不需要靠时间窗+关键词猜锚点。 */
function buildReplyQuotePrefix(replyTo: TgMessage): string {
  const sender = replyTo.from ? formatTgUserName(replyTo.from) : '?'
  const time = new Date(replyTo.date * 1000).toISOString().slice(11, 16) // HH:MM (UTC)
  const text = replyTo.text ?? replyTo.caption ?? '[非文本消息]'
  return `> [引用 ${sender} ${time} msg_id=${replyTo.message_id}] ${text}\n\n`
}

/** 抛带 code 的 Error，让 ModuleBase RPC 层映射成结构化错误码 */
function throwError(code: string, message: string): never {
  const err = new Error(message) as Error & { code: string }
  err.code = code
  throw err
}

function storedMessageToProtocol(m: StoredMessage) {
  return {
    platform_message_id: m.platform_message_id,
    sender: {
      platform_user_id: m.sender_platform_user_id,
      platform_display_name: m.sender_name,
    },
    content: {
      type: m.content_type,
      text: m.text,
      media_url: m.media_url,
      mime_type: m.mime_type,
      filename: m.filename,
    },
    features: {
      is_mention_crab: false,
    },
    platform_timestamp: m.timestamp,
  }
}
