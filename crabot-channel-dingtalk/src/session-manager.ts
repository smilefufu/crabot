/**
 * SessionManager - 钉钉 Session 管理
 *
 * conversationId（群聊）/ senderStaffId（私聊）→ Crabot Session 映射，持久化到 data_dir/sessions.json。
 * 逻辑与 feishu / wechat 模块一致（平台无关），字段语义为钉钉的 staffId / conversationId。
 *
 * Session.id 稳定性（protocol-channel.md「Session ID 稳定性」+ 2026-07-04 stable-session-id 设计）：
 *   Session.id 是对 Admin/Agent 暴露的稳定会话指针，由 channel_id + platform_session_id 确定性派生。
 *   加载旧 sessions.json 时把 legacy 随机 id canonicalize 到 stable id，legacy id 仅作兼容查找 alias。
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { generateTimestamp } from '@crabot/channel-sdk'
import type {
  ModuleId,
  Session,
  SessionType,
  SessionParticipant,
  SessionPermissions,
} from './types.js'

const DEFAULT_PERMISSIONS: SessionPermissions = {
  desktop: false,
  network: { mode: 'allow_all', rules: [] },
  storage: [],
}

function isBetterTitle(incoming: string, current: string, platformSessionId: string): boolean {
  const next = incoming?.trim()
  if (!next || next === current) return false
  if (next === platformSessionId) return false
  return current === platformSessionId || current.trim().length === 0
}

export class SessionManager {
  private sessions: Map<string, Session> = new Map()
  private platformToId: Map<string, string> = new Map()
  private aliases: Map<string, string> = new Map()
  private readonly filePath: string
  private readonly channelId: ModuleId

  constructor(channelId: ModuleId, dataDir: string) {
    this.channelId = channelId
    this.filePath = path.join(dataDir, 'sessions.json')
    this.load()
  }

  /** 收到一条消息时使用：只知道单个 sender，按需创建/更新 session */
  upsert(params: {
    platform_session_id: string
    type: SessionType
    title: string
    sender_id: string
    sender_name: string
  }): { session: Session; created: boolean } {
    const existing = this.findByPlatformId(params.platform_session_id)

    if (existing) {
      let mutated = this.ensureParticipant(existing, params.sender_id)
      if (isBetterTitle(params.title, existing.title, params.platform_session_id)) {
        existing.title = params.title
        existing.updated_at = generateTimestamp()
        mutated = true
      }
      if (mutated) this.save()
      return { session: existing, created: false }
    }

    const session = this.createAndStoreSession({
      type: params.type,
      platform_session_id: params.platform_session_id,
      title: params.title,
      // sender_id 可能为空（群里无法解析身份的外部成员）→ 不写入空 platform_user_id 参与者，
      // 对齐 ensureParticipant 的空值守卫，避免污染群成员表。
      participants: params.sender_id
        ? [{ platform_user_id: params.sender_id, role: 'member' }]
        : [],
    })
    return { session, created: true }
  }

  /** 群聊全量快照 upsert（启动时 bootstrap 用） */
  upsertGroupSessionFromSnapshot(params: {
    platform_session_id: string
    title: string
    participants: SessionParticipant[]
  }): { session: Session; created: boolean } {
    const existing = this.findByPlatformId(params.platform_session_id)
    if (existing) {
      const updated: Session = {
        ...existing,
        title: params.title,
        participants: params.participants,
        updated_at: generateTimestamp(),
      }
      this.sessions.set(updated.id, updated)
      this.save()
      return { session: updated, created: false }
    }

    const session = this.createAndStoreSession({
      type: 'group',
      platform_session_id: params.platform_session_id,
      title: params.title,
      participants: params.participants,
    })
    return { session, created: true }
  }

  /** 群成员加入 */
  applyParticipantsAdded(platformSessionId: string, added: SessionParticipant[]): Session | undefined {
    const existing = this.findByPlatformId(platformSessionId)
    if (!existing) return undefined
    const known = new Set(existing.participants.map((p) => p.platform_user_id))
    const filtered = added.filter((p) => !known.has(p.platform_user_id))
    if (filtered.length === 0) return existing
    const updated: Session = {
      ...existing,
      participants: [...existing.participants, ...filtered],
      updated_at: generateTimestamp(),
    }
    this.sessions.set(updated.id, updated)
    this.save()
    return updated
  }

  /** 群成员移除 */
  applyParticipantsRemoved(platformSessionId: string, removedIds: string[]): Session | undefined {
    const existing = this.findByPlatformId(platformSessionId)
    if (!existing) return undefined
    const removeSet = new Set(removedIds)
    const next = existing.participants.filter((p) => !removeSet.has(p.platform_user_id))
    if (next.length === existing.participants.length) return existing
    const updated: Session = {
      ...existing,
      participants: next,
      updated_at: generateTimestamp(),
    }
    this.sessions.set(updated.id, updated)
    this.save()
    return updated
  }

  /** 更新 chat 标题 */
  applyChatUpdate(platformSessionId: string, patch: { title?: string }): Session | undefined {
    const existing = this.findByPlatformId(platformSessionId)
    if (!existing) return undefined
    let mutated = false
    const next: Session = { ...existing }
    if (patch.title && isBetterTitle(patch.title, existing.title, platformSessionId)) {
      next.title = patch.title
      mutated = true
    }
    if (!mutated) return existing
    next.updated_at = generateTimestamp()
    this.sessions.set(next.id, next)
    this.save()
    return next
  }

  /** 整体删除 session（bot 退群 / 用户删除实例时） */
  removeByPlatformId(platformSessionId: string): Session | undefined {
    const existing = this.findByPlatformId(platformSessionId)
    if (!existing) return undefined
    this.sessions.delete(existing.id)
    this.platformToId.delete(platformSessionId)
    this.deleteAliasesFor(existing.id)
    this.save()
    return existing
  }

  removeById(sessionId: string): Session | undefined {
    const canonicalId = this.aliases.get(sessionId) ?? sessionId
    const existing = this.sessions.get(canonicalId)
    if (!existing) return undefined
    this.sessions.delete(existing.id)
    this.platformToId.delete(existing.platform_session_id)
    this.deleteAliasesFor(existing.id)
    this.save()
    return existing
  }

  findById(sessionId: string): Session | undefined {
    const canonicalId = this.aliases.get(sessionId) ?? sessionId
    return this.sessions.get(canonicalId)
  }

  findByPlatformId(platformSessionId: string): Session | undefined {
    const id = this.platformToId.get(platformSessionId)
    return id ? this.sessions.get(id) : undefined
  }

  listSessions(type?: SessionType): Session[] {
    const all = Array.from(this.sessions.values())
    return type ? all.filter((s) => s.type === type) : all
  }

  private createAndStoreSession(params: {
    type: SessionType
    platform_session_id: string
    title: string
    participants: SessionParticipant[]
  }): Session {
    const now = generateTimestamp()
    const session: Session = {
      id: this.stableSessionId(params.platform_session_id),
      channel_id: this.channelId,
      type: params.type,
      platform_session_id: params.platform_session_id,
      title: params.title,
      participants: params.participants,
      permissions: DEFAULT_PERMISSIONS,
      memory_scopes: [params.platform_session_id],
      workspace_path: '',
      created_at: now,
      updated_at: now,
    }
    this.sessions.set(session.id, session)
    this.platformToId.set(params.platform_session_id, session.id)
    this.save()
    return session
  }

  private ensureParticipant(session: Session, staffId: string): boolean {
    if (!staffId) return false
    if (session.participants.some((p) => p.platform_user_id === staffId)) return false
    session.participants = [
      ...session.participants,
      { platform_user_id: staffId, role: 'member' },
    ]
    session.updated_at = generateTimestamp()
    return true
  }

  private load(): void {
    let content: string
    try {
      content = fs.readFileSync(this.filePath, 'utf-8')
    } catch (err) {
      if ((err as { code?: string })?.code === 'ENOENT') return
      console.warn('[SessionManager] Failed to load sessions:', err)
      return
    }
    try {
      const raw = JSON.parse(content)
      const sessions: Session[] = Array.isArray(raw)
        ? raw
        : raw.sessions
          ? Object.values(raw.sessions)
          : []
      for (const session of sessions) {
        if (!session.platform_session_id) continue
        const legacyId = session.id
        const stableId = this.stableSessionId(session.platform_session_id)
        const canonical: Session = {
          ...session,
          id: stableId,
          channel_id: this.channelId,
        }
        this.sessions.set(stableId, canonical)
        this.platformToId.set(canonical.platform_session_id, stableId)
        if (legacyId && legacyId !== stableId) {
          this.aliases.set(legacyId, stableId)
        }
      }
    } catch (err) {
      console.warn('[SessionManager] Failed to parse sessions:', err)
    }
  }

  private stableSessionId(platformSessionId: string): string {
    const digest = crypto
      .createHash('sha256')
      .update(`${this.channelId}\0${platformSessionId}`)
      .digest()
    return digest.readUIntBE(0, 6).toString(36).padStart(8, '0').slice(0, 8)
  }

  private deleteAliasesFor(canonicalId: string): void {
    for (const [alias, target] of Array.from(this.aliases.entries())) {
      if (target === canonicalId) {
        this.aliases.delete(alias)
      }
    }
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
      const data = Array.from(this.sessions.values())
      fs.writeFileSync(this.filePath, JSON.stringify(data, null, 2), 'utf-8')
    } catch (error) {
      console.error('[SessionManager] Failed to save sessions:', error)
    }
  }
}
