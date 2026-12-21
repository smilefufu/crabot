/**
 * WechatClient - wechat-connector REST API 客户端
 *
 * 封装 Bot REST API 的所有读写操作。
 * 参考 BOT_INTEGRATION.md 的 REST API 章节。
 */

import http from 'node:http'
import https from 'node:https'
import fs from 'node:fs'
import path from 'node:path'
import type { ApiResponse } from './types.js'
import { proxyManager } from '@crabot/channel-sdk'

class NotFoundError extends Error {}

/** 标记为可重试的瞬态错误（网络层、5xx、timeout）。业务错误不应使用。 */
class TransientError extends Error {
  readonly transient = true as const
}

function isTransient(err: unknown): boolean {
  return err instanceof TransientError
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function toUnixMillis(input: string | undefined): string | undefined {
  if (!input) return undefined
  if (/^-?\d+$/.test(input)) return input
  const parsed = Date.parse(input)
  return Number.isFinite(parsed) ? String(parsed) : undefined
}

export class WechatClient {
  private readonly baseUrl: string
  private readonly apiKey: string

  constructor(connectorUrl: string, apiKey: string) {
    // 去掉尾部斜杠
    this.baseUrl = connectorUrl.replace(/\/+$/, '')
    this.apiKey = apiKey
  }

  // ============================================================================
  // 写入操作
  // ============================================================================

  /**
   * 发送文本消息
   */
  async sendText(wxid: string, content: string, atString?: string): Promise<{ taskId: string }> {
    const body: Record<string, unknown> = { wxid, type: 'text', content }
    if (atString) body.atString = atString
    return this.post('/api/v1/bot/send', body)
  }

  /**
   * 发送图片
   */
  async sendImage(wxid: string, url: string): Promise<{ taskId: string }> {
    return this.post('/api/v1/bot/send', { wxid, type: 'image', url })
  }

  /**
   * 发送文件（通过 URL）
   *
   * filename 用于覆盖微信端展示的文件名；图床上传后的 URL 通常是 uuid 命名，
   * 省略时 connector 会从 URL 末尾推断，导致用户看到 uuid 而不是原始文件名。
   */
  async sendFile(wxid: string, url: string, filename?: string): Promise<{ taskId: string }> {
    const body: Record<string, unknown> = { wxid, type: 'file', url }
    if (filename) body.filename = filename
    return this.post('/api/v1/bot/send', body)
  }

  /**
   * 发送本地文件（通过 /api/v1/bot/send-file multipart 上传并发送）
   *
   * displayFilename 用于覆盖微信端展示的文件名。connector 端取 multipart 的
   * `filename="..."`（即 multer 的 `req.file.originalname`）作为展示名。
   * 当 filePath 是临时落盘路径（uuid / tmp 名）时必须显式传 displayFilename，
   * 否则用户在微信里看到的是临时名而不是真实文件名。
   */
  async sendLocalFile(
    wxid: string,
    filePath: string,
    type: 'image' | 'file' = 'image',
    displayFilename?: string
  ): Promise<{ taskId: string; url: string }> {
    const fileBuffer = fs.readFileSync(filePath)
    const filename = sanitizeMultipartFilename(displayFilename ?? path.basename(filePath))
    const mimeType = inferMimeType(path.basename(filePath))
    const boundary = `----CrabotBoundary${Date.now()}`

    const parts: Buffer[] = []

    // file field
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimeType}\r\n\r\n`
    ))
    parts.push(fileBuffer)
    parts.push(Buffer.from('\r\n'))

    // wxid field
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="wxid"\r\n\r\n${wxid}\r\n`
    ))

    // type field
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\n${type}\r\n`
    ))

    parts.push(Buffer.from(`--${boundary}--\r\n`))

    const body = Buffer.concat(parts)

    return this.multipartPost('/api/v1/bot/send-file', body, boundary)
  }

  // ============================================================================
  // 读取操作
  // ============================================================================

  /**
   * 获取 Puppet 信息
   */
  async getPuppet(): Promise<{
    id: string
    wechatUsername: string
    wechatNickname: string
    status: string
    wechatLoggedIn: boolean
    lastSeenAt: string | null
  }> {
    return this.get('/api/v1/bot/puppet')
  }

  /**
   * 查询联系人
   */
  async getContact(username: string): Promise<Record<string, unknown> | null> {
    try {
      return await this.get(`/api/v1/bot/contacts/${encodeURIComponent(username)}`)
    } catch {
      return null
    }
  }

  /**
   * 查询群组
   */
  async getGroup(chatroomName: string): Promise<Record<string, unknown> | null> {
    try {
      return await this.get(`/api/v1/bot/groups/${encodeURIComponent(chatroomName)}`)
    } catch {
      return null
    }
  }

  /**
   * 列出联系人（分页）。
   *
   * 调 wechat-connector GET /api/v1/bot/contacts。返回结构与 listGroups 类似，
   * 不 catch 错误，由上层决定。
   *
   * 注意：返回字段是 connector 原生命名（username/nickname/remark/avatar_url），
   * 不是协议层 ContactItem（platform_user_id/display_name/...）。channel 层 RPC handler
   * 负责把两者对应起来。
   */
  async listContacts(params: {
    keyword?: string
    page?: number
    pageSize?: number
  } = {}): Promise<{
    items: Array<{ username: string; nickname: string; remark?: string; avatar_url?: string }>
    pagination: {
      page: number
      pageSize: number
      total: number
      totalPages: number
    }
  }> {
    const qs = new URLSearchParams()
    if (params.keyword) qs.set('keyword', params.keyword)
    if (params.page) qs.set('page', String(params.page))
    if (params.pageSize) qs.set('pageSize', String(params.pageSize))

    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    const raw = await this.get<{
      items: Array<Record<string, unknown>>
      total?: number
      page?: number
      pageSize?: number
    }>(`/api/v1/bot/contacts${suffix}`)

    const items = (raw.items ?? []).map((item) => {
      const username = String(item.fieldUsername ?? '')
      const nickname = String(item.fieldNickname ?? username)
      const remarkRaw = item.fieldConRemark
      const avatarRaw = item.iconUrl
      const out: { username: string; nickname: string; remark?: string; avatar_url?: string } = {
        username,
        nickname,
      }
      if (typeof remarkRaw === 'string' && remarkRaw.length > 0) out.remark = remarkRaw
      if (typeof avatarRaw === 'string' && avatarRaw.length > 0) out.avatar_url = avatarRaw
      return out
    })

    const page = Number(raw.page ?? params.page ?? 1)
    const pageSize = Number(raw.pageSize ?? params.pageSize ?? items.length ?? 0)
    const total = Number(raw.total ?? items.length)
    const totalPages = pageSize > 0 ? Math.max(1, Math.ceil(total / pageSize)) : 1

    return { items, pagination: { page, pageSize, total, totalPages } }
  }

  /**
   * 列出群组（分页）。
   *
   * 与 getContact/getGroup/getGroupMembers 不同，本方法不 catch 错误：
   * 分页循环应在网络失败时整体退出而不是跳过某一页，交由调用方决定。
   *
   * 注意：返回字段是 connector 原生命名（chatroomName/name），不是协议层 GroupItem
   * （platform_session_id/group_name）。channel 层 RPC handler 负责把两者对应起来。
   */
  async listGroups(params: {
    keyword?: string
    page?: number
    pageSize?: number
  } = {}): Promise<{
    items: Array<{ chatroomName: string; name: string }>
    pagination: {
      page: number
      pageSize: number
      total: number
      totalPages: number
    }
  }> {
    const qs = new URLSearchParams()
    if (params.keyword) qs.set('keyword', params.keyword)
    if (params.page) qs.set('page', String(params.page))
    if (params.pageSize) qs.set('pageSize', String(params.pageSize))

    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    const raw = await this.get<{
      items: Array<Record<string, unknown>>
      total?: number
      page?: number
      pageSize?: number
    }>(`/api/v1/bot/groups${suffix}`)

    const items = (raw.items ?? []).map((item) => {
      const chatroomName = String(item.fieldChatroomName ?? '')
      const nick = item.fieldChatroomNick
      const name = typeof nick === 'string' && nick.length > 0 ? nick : chatroomName
      return { chatroomName, name }
    })

    const page = Number(raw.page ?? params.page ?? 1)
    const pageSize = Number(raw.pageSize ?? params.pageSize ?? items.length ?? 0)
    const total = Number(raw.total ?? items.length)
    const totalPages = pageSize > 0 ? Math.max(1, Math.ceil(total / pageSize)) : 1

    return {
      items,
      pagination: { page, pageSize, total, totalPages },
    }
  }

  /**
   * 获取群成员列表
   */
  async getGroupMembers(chatroomName: string): Promise<{
    members: Array<{ username: string; nickname: string; chatroom_nick?: string }>
    memberCount: number
  } | null> {
    try {
      return await this.get(`/api/v1/bot/groups/${encodeURIComponent(chatroomName)}/members`)
    } catch {
      return null
    }
  }

  /**
   * 查询消息历史（代理 wechat-connector GET /api/v1/bot/messages）。
   * before/after 必须是毫秒 Unix 时间戳；connector 端用 BigInt 解析，传 ISO 串会 500。
   */
  async getMessages(params: {
    talker: string
    limit?: number
    before?: string
    after?: string
  }): Promise<Array<Record<string, unknown>>> {
    const qs = new URLSearchParams()
    qs.set('talker', params.talker)
    if (params.limit) qs.set('limit', String(params.limit))
    const before = toUnixMillis(params.before)
    const after = toUnixMillis(params.after)
    if (before !== undefined) qs.set('before', before)
    if (after !== undefined) qs.set('after', after)
    const result = await this.get<Array<Record<string, unknown>>>(
      `/api/v1/bot/messages?${qs.toString()}`
    )
    return result ?? []
  }

  /**
   * 按 ID 查询单条消息（代理 wechat-connector GET /api/v1/bot/messages/:id）
   */
  async getMessageById(id: string): Promise<Record<string, unknown> | null> {
    try {
      return await this.get(`/api/v1/bot/messages/${encodeURIComponent(id)}`)
    } catch (error) {
      if (error instanceof NotFoundError) return null
      throw error
    }
  }

  // ============================================================================
  // HTTP 请求封装
  // ============================================================================

  private async get<T>(path: string): Promise<T> {
    return this.request<T>('GET', path)
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    return this.request<T>('POST', path, body)
  }

  private multipartPost<T>(apiPath: string, body: Buffer, boundary: string): Promise<T> {
    const url = new URL(apiPath, this.baseUrl)
    const isHttps = url.protocol === 'https:'
    const transport = isHttps ? https : http

    return new Promise((resolve, reject) => {
      const req = transport.request(
        {
          hostname: url.hostname,
          port: url.port || (isHttps ? 443 : 80),
          path: url.pathname + url.search,
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${this.apiKey}`,
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': body.length,
          },
          timeout: 60000,
          agent: isHttps ? proxyManager.getHttpsAgent() : undefined,
        },
        (res) => {
          let data = ''
          res.on('data', (chunk: string) => { data += chunk })
          res.on('end', () => {
            try {
              const parsed = JSON.parse(data) as ApiResponse<T>
              if (parsed.code !== 0) {
                reject(new Error(parsed.message ?? `API error: code=${parsed.code}`))
                return
              }
              resolve(parsed.data)
            } catch (e) {
              reject(new Error(`Failed to parse response: ${String(e)}`))
            }
          })
        }
      )
      req.on('error', reject)
      req.on('timeout', () => { req.destroy(); reject(new Error('Upload timeout')) })
      req.write(body)
      req.end()
    })
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const MAX_ATTEMPTS = 3
    const BASE_DELAY_MS = 200
    const bodyStr = body ? JSON.stringify(body) : undefined

    let lastError: unknown
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        return await this.executeRequest<T>(method, path, bodyStr)
      } catch (err: unknown) {
        lastError = err
        if (!isTransient(err) || attempt >= MAX_ATTEMPTS) throw err
        const delay = BASE_DELAY_MS * 2 ** (attempt - 1)
        const msg = err instanceof Error ? err.message : String(err)
        console.warn(
          `[WechatClient] ${method} ${path} attempt ${attempt}/${MAX_ATTEMPTS} transient error: ${msg}, retrying in ${delay}ms`
        )
        await sleep(delay)
      }
    }
    throw lastError ?? new Error(`[WechatClient] ${method} ${path} exhausted retries`)
  }

  private executeRequest<T>(method: string, path: string, bodyStr?: string): Promise<T> {
    const url = new URL(path, this.baseUrl)
    const isHttps = url.protocol === 'https:'
    const transport = isHttps ? https : http

    return new Promise((resolve, reject) => {
      const req = transport.request(
        {
          hostname: url.hostname,
          port: url.port || (isHttps ? 443 : 80),
          path: url.pathname + url.search,
          method,
          headers: {
            'Authorization': `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
            ...(bodyStr ? { 'Content-Length': Buffer.byteLength(bodyStr) } : {}),
          },
          timeout: 15000,
          agent: isHttps ? proxyManager.getHttpsAgent() : undefined,
        },
        (res) => {
          let data = ''
          res.on('data', (chunk: string) => { data += chunk })
          res.on('end', () => {
            if (res.statusCode === 404) {
              reject(new NotFoundError('消息不存在'))
              return
            }
            if (res.statusCode !== undefined && res.statusCode >= 500) {
              reject(new TransientError(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`))
              return
            }
            try {
              const parsed = JSON.parse(data) as ApiResponse<T>
              if (parsed.code !== 0) {
                reject(new Error(parsed.message ?? `API error: code=${parsed.code}`))
                return
              }
              resolve(parsed.data)
            } catch (e) {
              // 非 JSON body 通常意味着上游网关错误页 → transient
              reject(new TransientError(`Failed to parse response: ${String(e)}`))
            }
          })
        }
      )

      req.on('error', (err) => reject(new TransientError(err.message)))
      req.on('timeout', () => {
        req.destroy()
        reject(new TransientError(`Request timeout: ${method} ${path}`))
      })

      if (bodyStr) req.write(bodyStr)
      req.end()
    })
  }
}

const MIME_MAP: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.avi': 'video/x-msvideo',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip',
  '.txt': 'text/plain',
}

function inferMimeType(filename: string): string {
  const ext = path.extname(filename).toLowerCase()
  return MIME_MAP[ext] ?? 'application/octet-stream'
}

/** 防止 multipart Content-Disposition filename 头里的字符注入。 */
function sanitizeMultipartFilename(name: string): string {
  return name.replace(/[\r\n]/g, '').replace(/["\\]/g, '_')
}
