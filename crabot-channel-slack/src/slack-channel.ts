import type { SystemChannelReceiver } from 'crabot-shared/dist/channel-plugin.js'
import fs from 'node:fs'
import path from 'node:path'
import { ModuleBase, RpcError, generateId, generateTimestamp, type Event, type FetchImageParams } from 'crabot-shared'
import { messageFeatures } from './event-mapper.js'
import { formatSlackText } from './format.js'
import { SlackMedia } from './media.js'
import { MAX_FILE_BYTES } from './media-transport.js'
import { ConfigStore } from './config.js'
import { Store, paginate } from './store.js'
import { SlackClient } from './slack-client.js'
import { normalizeHistoryTimeRange, parseOptionalSlackThreadTs, queryChannelHistory, type GetHistoryParams } from './history.js'
import { displayName, type ChannelMessage, type HistoryMessage, type MessageContent, type PaginationParams,
  type Session, type SlackApi, type SlackConversation, type SlackEnvelope, type SlackResult, type SlackUser } from './types.js'

export interface SlackChannelInit {
  module_id: string; port: number; data_dir: string; env: Record<string, string | undefined>
}
const CAPABILITIES = {
  supported_message_types: ['text', 'image', 'file'], supported_features: ['mention', 'reaction', 'thread'], supports_history_query: true,
  supports_platform_user_query: true, max_message_length: 4000, max_file_size: MAX_FILE_BYTES, supports_file_path: true,
  supports_media_fetch: true, supports_image_fetch: true,
  supports_list_contacts: true, supports_list_groups: true, supports_list_group_members: true,
}
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
export class SlackChannel extends ModuleBase {
  private readonly settings: ConfigStore
  private readonly store: Store
  private readonly api: SlackApi
  private readonly media: SlackMedia
  private identity = { team_id: '', user_id: '', app_id: '' }
  private pending: Promise<unknown> = Promise.resolve()
  private queued = 0
  private accepting = true
  private static readonly THREAD_PARTICIPATION_CACHE_MAX = 2000
  private static readonly COLD_THREAD_CHECK_TIMEOUT_MS = 3000
  private readonly seen = new Map<string, number>()
  private readonly lastSend = new Map<string, number>()
  private readonly participatedThreads = new Map<string, boolean>()
  private cleanup?: ReturnType<typeof setInterval>

  constructor(private readonly init: SlackChannelInit, api?: SlackApi, private readonly receiver?: SystemChannelReceiver) {
    super({ moduleId: init.module_id, moduleType: 'channel', version: '0.1.0', protocolVersion: '0.2.0', port: init.port, subscriptions: [] })
    this.settings = new ConfigStore(init.data_dir, init.env)
    this.store = new Store(init.data_dir, init.module_id)
    this.api = api ?? new SlackClient(this.settings.value.credentials.bot_token, this.settings.value.credentials.app_token)
    this.media = new SlackMedia({ dir: init.data_dir, token: this.settings.value.credentials.bot_token, api: this.api, channelId: init.module_id,
      session: id => this.store.session(id), publish: async event => { if (this.accepting) await this.rpcClient.publishEvent(event, this.init.module_id) } })
    this.registerMethod('get_capabilities', () => structuredClone(CAPABILITIES))
    this.registerMethod<{ session_id: string; platform_message_id: string; kind: 'acknowledged' }, { added: boolean }>('add_reaction', p => this.serial(async () => {
      const session = this.store.session(p.session_id)
      if (p.kind !== 'acknowledged' || typeof p.platform_message_id !== 'string' || !/^\d+\.\d+$/.test(p.platform_message_id)) throw new RpcError('INVALID_ARGUMENT', 'Slack reaction kind 或消息 ts 无效')
      await this.api.call('reactions.add', { channel: session.platform_session_id, timestamp: p.platform_message_id, name: 'eyes' })
      return { added: true }
    }))
    this.registerMethod<FetchImageParams, unknown>('fetch_image', p => this.media.fetchImage(p))
    this.registerMethod<{ handle: string }, unknown>('fetch_media', p => this.media.fetchMedia(p.handle))
    this.registerMethod('get_config', () => this.configResult())
    this.registerMethod<{ config: unknown }, unknown>('update_config', ({ config }) => this.serial(() => {
      if (config && typeof config === 'object' && 'crab_platform_user_id' in config) {
        const id = (config as Record<string, unknown>).crab_platform_user_id
        if (id !== this.identity.user_id) throw new RpcError('INVALID_PARAMS', '机器人身份不可修改')
        config = { ...config }; delete (config as Record<string, unknown>).crab_platform_user_id
      }
      const result = this.settings.update(config)
      return { ...result, config: this.configResult().config }
    }))
    this.registerMethod<{ type?: string; pagination?: PaginationParams }, unknown>('get_sessions', p => paginate([...this.store.sessions.values()].filter(s => !p.type || s.type === p.type), p.pagination))
    this.registerMethod<{ session_id: string }, unknown>('get_session', p => ({ session: this.store.session(p.session_id) }))
    this.registerMethod<{ session_id: string }, unknown>('delete_session', p => this.serial(async () => {
      const old = this.store.sessions.get(p.session_id)
      if (!old) return { deleted: false }
      // Publish before destructive local removal; a publish failure leaves a retryable session.
      await this.sessionChanged('removed', old)
      this.store.remove(p.session_id)
      return { deleted: true }
    }))
    this.registerMethod<GetHistoryParams, unknown>('get_history', p => {
      const session = this.store.session(p.session_id)
      if (session.type === 'group' || p.thread_id !== undefined) {
        return queryChannelHistory(this.api, session.platform_session_id, this.identity.user_id, p,
          raw => this.media.project(session.id, session.platform_session_id, raw.ts!, raw))
      }
      return paginate(this.store.history(p.session_id, this.settings.value.cache, normalizeHistoryTimeRange(p.time_range), p.keyword), p.pagination, p.limit)
    })
    this.registerMethod<{ session_id: string; platform_message_id: string }, unknown>('get_message', p => {
      this.store.session(p.session_id)
      const message = this.store.messages(p.session_id, this.settings.value.cache).find(m => m.platform_message_id === p.platform_message_id)
      if (!message) throw new RpcError('CHANNEL_HISTORY_UNAVAILABLE', '消息未保留在本地交互缓存；不代表 Slack 消息不存在')
      return message
    })
    this.registerMethod<{ platform_user_id: string }, unknown>('get_platform_user_info', async p => {
      const user = await this.user(p.platform_user_id)
      return { platform_user_id: user.id, display_name: displayName(user), ...(user.profile?.image_192 ? { avatar_url: user.profile.image_192 } : {}) }
    })
    this.registerMethod<{ platform_user_id: string; account_id?: string }, unknown>('find_or_create_private_session', p => this.serial(async () => {
      if (p.account_id && p.account_id !== 'default') throw new RpcError('INVALID_ARGUMENT', '一个 Slack 实例仅支持一个 Bot 安装')
      const user = await this.user(p.platform_user_id)
      const result = await this.api.call('conversations.open', { users: p.platform_user_id, return_im: true })
      if (!result.channel?.id?.startsWith('D')) throw new RpcError('CHANNEL_PRIVATE_SESSION_UNAVAILABLE', 'Slack 未返回一对一 DM 会话')
      const value = this.store.upsert({ ...result.channel, is_im: true }, displayName(user), p.platform_user_id)
      await this.sessionChanged(value.created ? 'created' : 'updated', value.session)
      return value
    }))
    this.registerMethod('sync_sessions', () => this.serial(() => this.syncSessions()))
    this.registerMethod<{ search?: string; pagination?: PaginationParams }, unknown>('list_contacts', async p => {
      const users = await this.all<SlackUser>('users.list', {}, 'members')
      return paginate(users.filter(u => u.id && !u.deleted && !u.is_bot && !u.is_app_user && u.id !== 'USLACKBOT' && matches(displayName(u), p.search)).map(u => ({ platform_user_id: u.id!, display_name: displayName(u), ...(u.profile?.image_192 ? { avatar_url: u.profile.image_192 } : {}) })), p.pagination)
    })
    this.registerMethod<{ search?: string; pagination?: PaginationParams }, unknown>('list_groups', async p => {
      const groups = (await this.conversations()).filter(c => !c.is_im && matches(c.name || c.id || '', p.search))
      return paginate(groups.map(c => ({ platform_session_id: c.id!, group_name: c.name || c.id!, ...(c.num_members !== undefined ? { member_count: c.num_members } : {}) })), p.pagination)
    })
    this.registerMethod<{ session_id: string; pagination?: PaginationParams }, unknown>('list_group_members', async p => {
      const session = this.store.session(p.session_id)
      if (session.type !== 'group') throw new RpcError('INVALID_ARGUMENT', '指定 Session 不是群聊')
      const ids = [...new Set(await this.all<string>('conversations.members', { channel: session.platform_session_id }, 'members'))]
      // Slack enumerates member IDs; optional display names can be queried individually.
      const members = ids.map(id => ({ platform_user_id: id, role: 'member' as const }))
      return { ...paginate(members, p.pagination), member_count: members.length, members_complete: true }
    })
    this.registerMethod<{ session_id: string; content: MessageContent; features?: Record<string, unknown> }, unknown>('send_message', p => this.serial(() => this.send(p)))
  }
  private configResult() {
    return { config: { ...this.settings.public(), crab_platform_user_id: this.identity.user_id }, schema: {
      credentials: { sensitive: true, hot_reload: false, description: 'Slack Token 变更后需重启' },
      'group.only_respond_to_mentions': { hot_reload: true }, 'cache.max_days': { hot_reload: true }, 'cache.max_messages_per_session': { hot_reload: true },
    } }
  }
  private serial<T>(work: () => T | Promise<T>): Promise<T> {
    if (!this.accepting) return Promise.reject(new RpcError('SERVICE_UNAVAILABLE', 'Slack 模块正在停止'))
    if (this.queued >= 1000) return Promise.reject(new RpcError('SERVICE_UNAVAILABLE', 'Slack 本地队列已满，请稍后重试'))
    this.queued++
    const result = this.pending.then(work)
    this.pending = result.catch(() => {}).finally(() => { this.queued-- })
    return result
  }
  protected override async onStart() {
    try {
      for (const session of this.store.sessions.values()) this.store.messages(session.id, this.settings.value.cache)
      const auth = await this.api.call('auth.test')
      if (!auth.team_id || !auth.user_id || !auth.bot_id) throw new RpcError('INVALID_PARAMS', '凭据不是有效 Slack Bot 安装')
      const bot = await this.api.call('bots.info', { bot: auth.bot_id })
      if (!bot.bot?.app_id) throw new RpcError('INVALID_PARAMS', '无法核验 Slack App 身份')
      this.identity = { team_id: auth.team_id, user_id: auth.user_id, app_id: bot.bot.app_id }
      const scopes = auth.response_metadata?.scopes
      const missing = scopes ? ['files:read', 'files:write'].filter(scope => !scopes.includes(scope)) : undefined
      if (!scopes || !scopes.includes('reactions:write')) console.warn(`[Slack] reaction 权限${scopes ? '缺少' : '尚未确认'} reactions:write；在原 App https://api.slack.com/apps/${this.identity.app_id}/oauth 补充后 Reinstall to Workspace，Token 变化时在 Admin 更新并重启；文字与媒体服务保留。`)
      if (!missing || missing.length) console.warn(`[Slack] 媒体权限${missing ? '缺少 ' + missing.join(',') : '尚未确认'}；在原 App https://api.slack.com/apps/${this.identity.app_id}/oauth 补充 files:read/files:write，Reinstall to Workspace 后按需在 Admin 更新 Bot Token 并重启；文字服务保留。`)
      const file = path.join(this.init.data_dir, 'installation.json')
      if (fs.existsSync(file)) {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
        if (saved.team_id !== auth.team_id || saved.user_id !== auth.user_id || saved.app_id !== bot.bot.app_id) throw new RpcError('INVALID_PARAMS', '此实例已绑定另一 Slack 安装，请新建实例')
      } else fs.writeFileSync(file, JSON.stringify(this.identity), { mode: 0o600, flag: 'wx' })
      await this.media.start()
      if (this.receiver) {
        this.receiver.signal.throwIfAborted()
        await this.receiver.open({ platform_account_id: auth.user_id, platform_service_id: bot.bot.app_id,
          platform_tenant_id: auth.team_id, platform_bot_id: auth.bot_id })
        this.receiver.signal.throwIfAborted()
      }
      // Health reflects socket state. Each event also verifies workspace AND App to reject mismatched tokens.
      await this.api.start(body => this.receive(body), !!this.receiver)
      this.cleanup = setInterval(() => {
        void this.serial(() => { for (const s of this.store.sessions.values()) this.store.messages(s.id, this.settings.value.cache) }).catch(() => console.error('[Slack] cache cleanup failed'))
      }, 3600000)
      this.cleanup.unref()
    } catch (error) { this.media.stop(); await this.api.stop().catch(() => {}); throw error }
  }
  protected override async onStop() {
    this.accepting = false
    this.media.stop()
    if (this.cleanup) clearInterval(this.cleanup)
    await this.pending
    await this.api.stop()
  }
  protected override async getHealthDetails() {
    let count = 0
    for (const session of this.store.sessions.values()) count += this.store.messages(session.id, this.settings.value.cache).length
    return { platform: 'slack', platform_connected: this.api.connected, active_sessions: this.store.sessions.size, cached_messages: count }
  }
  protected override async getHealthStatus() { return this.accepting && this.api.connected ? 'healthy' as const : 'degraded' as const }
  private async publish(type: string, payload: unknown) {
    const event: Event = { id: generateId(), type, source: this.init.module_id, timestamp: generateTimestamp(), payload }
    await this.rpcClient.publishEvent(event, this.init.module_id)
  }
  private sessionChanged(type: 'created' | 'updated' | 'participants_changed' | 'removed', session: Session) {
    return this.publish('channel.session_changed', { type, channel_id: this.init.module_id, session })
  }
  async receive(body: SlackEnvelope): Promise<void> {
    // Capture admission config at receipt; a queued config update must not reclassify an older event.
    const onlyMentions = this.settings.value.group.only_respond_to_mentions
    return this.serial(async () => {
      const receiver = this.receiver
      receiver?.signal.throwIfAborted()
      if (body.team_id !== this.identity.team_id || body.api_app_id !== this.identity.app_id) {
        if (receiver && body.event?.type === 'message') throw new Error('无法核实本次 Slack 工作区或应用。')
        return
      }
      const raw = body.event
      const edit = !!receiver && raw?.type === 'message' && raw.subtype === 'message_changed'
      const e = edit ? { ...raw.message, type: 'message', channel: raw.channel, channel_type: raw.channel_type } : raw
      if (receiver && e?.type === 'message' && (!e.subtype || ['file_share', 'thread_broadcast'].includes(e.subtype))
        && (!e.channel || !e.ts || !/^\d+\.\d+$/.test(e.ts) || (!e.user && !e.bot_id))) {
        throw new Error('无法核实原 Slack 会话、发言人或消息。')
      }
      // message.* is the complete subscribed payload; app_mention snapshots must not consume its dedupe key.
      if (!e || e.type !== 'message' || !e.channel || !e.user || !e.ts || !/^\d+\.\d+$/.test(e.ts) || e.user === this.identity.user_id || e.user === 'USLACKBOT' || e.bot_id || e.hidden) return
      if (e.subtype && !['file_share', 'thread_broadcast'].includes(e.subtype)) return
      const key = `${e.channel}:${e.ts}`
      const cutoff = Date.now() - 6 * 3600000
      for (const [k, time] of this.seen) if (time < cutoff) this.seen.delete(k)
      if (!receiver && this.seen.has(key)) return
      const features = messageFeatures(e, this.identity.user_id)
      // DM uses its native conversation id. MPIM is intentionally excluded.
      const isDm = e.channel.startsWith('D')
      if (e.channel_type === 'mpim') { this.markSeen(key); return }
      const threadTs = typeof features.thread_id === 'string' && features.thread_id ? features.thread_id : undefined
      if (!isDm && threadTs && features.is_mention_crab) {
        this.rememberThreadParticipation(`${e.channel}:${threadTs}`, true)
      }
      if (!isDm && onlyMentions && !features.is_mention_crab) {
        if (!threadTs || !(await this.hasParticipatedInThread(e.channel, threadTs))) {
          this.markSeen(key)
          return
        }
      }
      let conversation: SlackConversation | undefined
      try {
        conversation = (await this.api.call('conversations.info', { channel: e.channel })).channel
      } catch (error) {
        // Message subscriptions carry native conversation type even when optional metadata is unavailable.
        if (!e.channel_type && !isDm) throw error
        conversation = { id: e.channel, is_im: isDm || e.channel_type === 'im', is_member: true }
      }
      if (conversation?.id !== e.channel || conversation.is_mpim || conversation.is_archived || (!conversation.is_im && !conversation.is_member)) { this.markSeen(key); return }
      let u: SlackUser
      try { u = await this.user(e.user) } catch { u = { id: e.user } }
      if (u.is_bot || u.is_app_user || u.deleted) { this.markSeen(key); return }
      if (receiver && u.id !== e.user) throw new Error('无法核实原 Slack 发言人。')
      if (receiver && e.files?.length) throw new Error('原 Slack 附件尚不能完整核实。')
      const value = this.store.upsert(conversation, conversation.is_im ? displayName(u) : conversation.name || e.channel, e.user)
      await this.sessionChanged(value.created ? 'created' : 'updated', value.session)
      const content = await this.media.projectIncoming(value.session.id, e.channel, e.ts, e)
      if (!this.accepting) {
        if (receiver) throw new Error('原 Slack 渠道已停止。')
        return
      }
      if (!content.text && !edit) { this.markSeen(key); return }
      const message: ChannelMessage = {
        platform_message_id: e.ts, session: { session_id: value.session.id, channel_id: this.init.module_id, type: value.session.type },
        sender: { platform_user_id: e.user, platform_display_name: displayName(u) }, content,
        features,
        platform_timestamp: new Date(Number(e.ts) * 1000).toISOString(),
      }
      if (receiver) {
        receiver.signal.throwIfAborted()
        const receipt = await receiver.submit({ kind: edit ? 'edit' : 'original', platform_session_id: e.channel,
          platform_tenant_id: this.identity.team_id, message })
        receiver.signal.throwIfAborted()
        if (!this.accepting) throw new Error('原 Slack 渠道已停止。')
        if (receipt.state === 'conflict') return
      }
      const { session: _session, ...history } = message
      this.store.append(value.session.id, history, this.settings.value.cache)
      if (!receiver) await this.publish('channel.message_received', { channel_id: this.init.module_id, message })
      this.markSeen(key)
    })
  }
  private markSeen(key: string) {
    this.seen.set(key, Date.now())
    if (this.seen.size > 10000) this.seen.delete(this.seen.keys().next().value!)
  }
  private getCachedThreadParticipation(key: string): boolean | undefined {
    if (!this.participatedThreads.has(key)) return undefined
    const value = this.participatedThreads.get(key)!
    this.participatedThreads.delete(key)
    this.participatedThreads.set(key, value)
    return value
  }
  private rememberThreadParticipation(key: string, participated: boolean): void {
    if (this.participatedThreads.has(key)) this.participatedThreads.delete(key)
    else if (this.participatedThreads.size >= SlackChannel.THREAD_PARTICIPATION_CACHE_MAX) {
      const oldest = this.participatedThreads.keys().next().value
      if (oldest !== undefined) this.participatedThreads.delete(oldest)
    }
    this.participatedThreads.set(key, participated)
  }
  private async hasParticipatedInThread(channelId: string, threadTs: string): Promise<boolean> {
    const cacheKey = `${channelId}:${threadTs}`
    const cached = this.getCachedThreadParticipation(cacheKey)
    if (cached !== undefined) return cached

    const session = [...this.store.sessions.values()].find(s => s.platform_session_id === channelId)
    if (session) {
      const local = this.store.messages(session.id, this.settings.value.cache)
      const hit = local.some(m => {
        const sameThread = String(m.features?.thread_id ?? '') === threadTs || m.platform_message_id === threadTs
        if (!sameThread) return false
        return m.sender.platform_user_id === this.identity.user_id || m.features?.is_mention_crab === true
      })
      if (hit) {
        this.rememberThreadParticipation(cacheKey, true)
        return true
      }
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const result = await Promise.race([
        this.api.call('conversations.replies', { channel: channelId, ts: threadTs, limit: 50 }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('cold thread participation check timed out')),
            SlackChannel.COLD_THREAD_CHECK_TIMEOUT_MS,
          )
        }),
      ])
      if (result.ok === false || !Array.isArray(result.messages)) return false
      const participated = result.messages.some(raw => {
        if (!raw || typeof raw !== 'object') return false
        return raw.user === this.identity.user_id || messageFeatures(raw, this.identity.user_id).is_mention_crab
      })
      this.rememberThreadParticipation(cacheKey, participated)
      return participated
    } catch (error) {
      console.warn(
        `[Slack] cold thread participation check failed for ${channelId}:${threadTs}:`,
        error instanceof Error ? error.message : String(error),
      )
      return false
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  private async user(id: string): Promise<SlackUser> {
    if (!/^[UW][A-Z0-9]+$/.test(id || '')) throw new RpcError('INVALID_ARGUMENT', 'Slack 用户 ID 无效')
    const result = await this.api.call('users.info', { user: id })
    if (!result.user?.id) throw new RpcError('NOT_FOUND', 'Slack 用户不可见/不存在')
    return result.user
  }
  private async all<T>(method: string, args: Record<string, unknown>, key: 'members' | 'channels'): Promise<T[]> {
    const items: T[] = [], cursors = new Set<string>()
    let cursor = ''
    do {
      if (cursors.size >= 1000) throw new RpcError('SERVICE_UNAVAILABLE', 'Slack 列表超过单次同步预算，未应用会话删除')
      const result: SlackResult = await this.api.call(method, { ...args, limit: 200, ...(cursor ? { cursor } : {}) })
      if (!Array.isArray(result[key])) throw new RpcError('SERVICE_UNAVAILABLE', 'Slack 未返回完整列表')
      items.push(...result[key] as T[])
      cursor = result.response_metadata?.next_cursor?.trim() || ''
      if (cursor && cursors.has(cursor)) throw new RpcError('SERVICE_UNAVAILABLE', 'Slack 分页无进展，未应用会话删除')
      cursors.add(cursor)
    } while (cursor)
    return items
  }
  private async conversations() {
    const all = await this.all<SlackConversation>('conversations.list', { types: 'public_channel,private_channel,im', exclude_archived: true }, 'channels')
    return all.filter(c => c.id && !c.is_mpim && !c.is_archived && (c.is_im || c.is_member))
  }
  private async syncSessions() {
    const conversations = await this.conversations() // All pages must succeed before any destructive change.
    const prepared: Array<{ c: SlackConversation; title: string }> = []
    for (const c of conversations) prepared.push({ c, title: c.is_im && c.user ? displayName(await this.user(c.user)) : c.name || c.id! })
    const previous = [...this.store.sessions.values()], visible = new Set(conversations.map(c => c.id))
    let added = 0, updated = 0, removed = 0
    for (const { c, title } of prepared) {
      const value = this.store.upsert(c, title, c.is_im ? c.user : undefined)
      await this.sessionChanged(value.created ? 'created' : 'updated', value.session)
      value.created ? added++ : updated++
    }
    for (const session of previous) if (!visible.has(session.platform_session_id)) {
      await this.sessionChanged('removed', session)
      this.store.remove(session.id); removed++
    }
    return { added, updated, removed }
  }
  private async mentionIds(mentions: unknown): Promise<string[]> {
    if (mentions === undefined) return []
    if (!Array.isArray(mentions)) throw new RpcError('INVALID_ARGUMENT', 'mentions 必须为列表')
    const ids: string[] = []
    for (const mention of mentions) {
      let id: string | undefined
      if (typeof mention === 'object' && mention) id = mention.platform_user_id
      else if (typeof mention === 'string') {
        const modules = await this.rpcClient.resolve({ module_type: 'admin' }, this.init.module_id)
        if (!modules[0]) throw new RpcError('SERVICE_UNAVAILABLE', '无法解析 mention 的平台身份')
        const result = await this.rpcClient.call<{ friend_id: string }, { friend: { channel_identities: Array<{ channel_id: string; platform_user_id: string }> } }>(modules[0].port, 'get_friend', { friend_id: mention }, this.init.module_id)
        id = result.friend.channel_identities.find(ci => ci.channel_id === this.init.module_id)?.platform_user_id
      }
      if (!id || !/^[UW][A-Z0-9]+$/.test(id)) throw new RpcError('INVALID_ARGUMENT', 'mention 缺少本渠道平台身份')
      ids.push(id)
    }
    return [...new Set(ids)]
  }
  private async send(p: { session_id: string; content: MessageContent; features?: Record<string, unknown> }) {
    const session = this.store.session(p.session_id)
    if (!p.content || !['text', 'image', 'file'].includes(p.content.type) || p.content.handle) throw new RpcError('CHANNEL_UNSUPPORTED_MESSAGE_TYPE', 'Slack 只支持文字、图片与文件发送')
    for (const [key, value] of Object.entries(p.features || {})) if (key !== 'mentions' && key !== 'thread_id' && value !== undefined) throw new RpcError('CHANNEL_UNSUPPORTED_FEATURE', 'Slack 不支持单条引用或自定义投递目标')
    const threadTs = parseOptionalSlackThreadTs(p.features?.thread_id)
    const hasMedia = p.content.type !== 'text'
    if (p.content.text !== undefined && typeof p.content.text !== 'string') throw new RpcError('INVALID_ARGUMENT', '消息正文必须是文字')
    if (!hasMedia && (!p.content.text?.trim() || p.content.file_path || p.content.media_url || p.content.media?.length)) throw new RpcError('INVALID_ARGUMENT', '文字消息正文不能为空且不能携带媒体来源')
    const ids = await this.mentionIds(p.features?.mentions)
    const sources = hasMedia ? await this.media.sources(p.content) : []
    const chunks = formatSlackText(p.content.text || '', ids), sent: string[] = [], uploaded: string[] = []
    let unknown = false
    const confirm = (ts: string) => {
      this.lastSend.set(session.id, Date.now()); sent.push(ts)
      if (threadTs && session.type === 'group') {
        this.rememberThreadParticipation(`${session.platform_session_id}:${threadTs}`, true)
      }
    }
    const cache = (ts: string, content: MessageContent) => {
      const baseFeatures = content.type === 'text' ? messageFeatures({ text: content.text }, this.identity.user_id) : { is_mention_crab: false }
      const features = threadTs ? { ...baseFeatures, thread_id: threadTs } : baseFeatures
      const message: HistoryMessage = { platform_message_id: ts, sender: { platform_user_id: this.identity.user_id, platform_display_name: 'Crabot' }, content, features, platform_timestamp: new Date(Number(ts) * 1000).toISOString() }
      this.store.append(session.id, message, this.settings.value.cache)
    }
    const pace = async () => {
      if (!this.accepting) throw new RpcError('SERVICE_UNAVAILABLE', 'Slack 渠道已停止')
      const wait = 1000 - (Date.now() - (this.lastSend.get(session.id) || 0))
      if (wait > 0) await sleep(wait)
      if (!this.accepting) throw new RpcError('SERVICE_UNAVAILABLE', 'Slack 渠道已停止')
    }
    try {
      for (const chunk of chunks) {
        await pace(); unknown = true
        const result = await this.api.call('chat.postMessage', {
          channel: session.platform_session_id,
          ...(threadTs ? { thread_ts: threadTs } : {}),
          text: chunk.source,
          blocks: chunk.blocks,
          mrkdwn: true,
          unfurl_links: false,
          unfurl_media: false,
        })
        if (!result.ts || !/^\d+\.\d+$/.test(result.ts)) throw new RpcError('CHANNEL_SEND_FAILED', 'Slack 未返回有效消息 ID，结果未知')
        unknown = false; confirm(result.ts); cache(result.ts, { type: 'text', text: chunk.source })
      }
      for (const source of sources) {
        await pace()
        const result = await this.media.share(source, session.platform_session_id, threadTs)
        uploaded.push(...result.uploaded)
        // A confirmed share is retained even if local media indexing fails next.
        confirm(result.ts)
        const content = await this.media.project(session.id, session.platform_session_id, result.ts, { files: [result.file] })
        cache(result.ts, content)
      }
    } catch (error) {
      const e = error instanceof RpcError ? error : new RpcError('CHANNEL_SEND_FAILED', 'Slack 发送或本地记录失败，结果可能未知')
      if (e.code === 'RATE_LIMITED') {
        const after = Number(e.details?.retry_after)
        this.lastSend.set(session.id, Date.now() + (Number.isFinite(after) && after > 0 ? after : 1) * 1000 - 1000)
      }
      if (['UNAUTHORIZED', 'PERMISSION_DENIED', 'NOT_FOUND', 'RATE_LIMITED'].includes(e.code)) unknown = false
      throw new RpcError(e.code, e.message, { ...e.details, sent_platform_message_ids: sent, partial_success: sent.length > 0,
        ...(hasMedia ? { uploaded_file_ids: [...uploaded, ...(Array.isArray(e.details?.uploaded_file_ids) ? e.details.uploaded_file_ids : [])], delivery_unknown: e.details?.delivery_unknown === true || unknown } : {}) })
    }
    return {
      platform_message_id: sent[sent.length - 1],
      ...(threadTs ? { thread_id: threadTs } : {}),
      sent_at: new Date(Number(sent[sent.length - 1]) * 1000).toISOString(),
    }
  }
}
function matches(text: string, query?: string) { return !query || text.toLowerCase().includes(query.toLowerCase()) }
export function splitText(text: string): string[] { return formatSlackText(text).map(part => part.source) }
