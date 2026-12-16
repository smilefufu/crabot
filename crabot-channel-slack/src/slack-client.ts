import type { Duplex } from 'node:stream'
import type { Dispatcher } from 'undici'
import { SocketModeClient } from '@slack/socket-mode'
import { WebClient, LogLevel } from '@slack/web-api'
import { RpcError, proxyManager } from 'crabot-shared'
import type { SlackApi, SlackEnvelope, SlackResult } from './types.js'

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000
const DEFAULT_RECONNECT_TIMEOUT_MS = 30_000
const STOP_DISCONNECT_GRACE_MS = 500

export interface SlackClientOptions {
  connectTimeoutMs?: number
  reconnectTimeoutMs?: number
  clientPingTimeoutMs?: number
  serverPingTimeoutMs?: number
}

// Do not let SDK logs expose tokens, websocket URLs, or raw message payloads.
const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {}, getLevel: () => LogLevel.ERROR, setName() {} }

function effectiveProxy(): string {
  try {
    const url = proxyManager.getProxyUrl()
    if (url) return new URL(url).origin
    return 'direct'
  } catch {
    return 'invalid'
  }
}

function formatSdkLogArg(arg: unknown): string {
  if (arg instanceof Error) {
    const code = (arg as { code?: unknown }).code
    return typeof code === 'string' ? `${code}: ${arg.message}` : arg.message
  }
  if (typeof arg === 'string') return arg
  if (typeof arg === 'number' || typeof arg === 'boolean') return String(arg)
  if (arg && typeof arg === 'object') {
    const code = (arg as { code?: unknown }).code
    const msg = (arg as { message?: unknown }).message
    if (typeof code === 'string' || typeof msg === 'string') {
      return [typeof code === 'string' ? code : '', typeof msg === 'string' ? msg : ''].filter(Boolean).join(': ')
    }
    return '[object]'
  }
  return ''
}

function sanitizeSdkLogArgs(args: unknown[]): string {
  const joined = args.map(formatSdkLogArg).filter(Boolean).join(' ')
  if (!joined) return ''
  const scrubbed = joined
    .replace(/\b(?:wss?|https?):\/\/[^\s)'"<>]+/gi, '[redacted-url]')
    .replace(/\b(?:xox[a-zA-Z0-9-]*|xapp-[a-zA-Z0-9-]*)\b/g, '[redacted-token]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted-token]')
    .replace(/\b(?:token|ticket|secret|authorization|password)\s*[=:]\s*[^\s,;)'"}]+/gi, '[redacted]')
    .replace(/[\r\n]+/g, ' ')
    .trim()
  return scrubbed.length > 240 ? `${scrubbed.slice(0, 237)}...` : scrubbed
}

function createSocketLogger() {
  const warnLevel = LogLevel.WARN ?? ('warn' as LogLevel)
  return {
    debug() {},
    info() {},
    warn(...args: unknown[]) {
      const msg = sanitizeSdkLogArgs(args)
      if (msg) console.warn(`[Slack] SDK warn: ${msg}`)
    },
    error(...args: unknown[]) {
      const msg = sanitizeSdkLogArgs(args)
      if (msg) console.error(`[Slack] SDK error: ${msg}`)
    },
    setLevel() {},
    getLevel: () => warnLevel,
    setName() {},
  }
}

const SAFE_ERROR_CODE_RE = /^(?:[A-Z][A-Z0-9_]+|slack_[a-z_]+)$/
const READ_ONLY_API_METHODS = new Set([
  'auth.test', 'bots.info', 'conversations.history', 'conversations.info',
  'conversations.list', 'conversations.members', 'conversations.replies', 'files.info', 'users.info', 'users.list',
])

export function extractNetworkErrorCode(error: unknown): string | undefined {
  const codes: string[] = []
  const seen = new Set<unknown>()
  let cause = error as { code?: unknown; name?: unknown; statusCode?: unknown; original?: unknown; cause?: unknown; errors?: unknown } | undefined
  for (let depth = 0; cause && typeof cause === 'object' && depth < 5 && !seen.has(cause); depth++) {
    seen.add(cause)
    if (typeof cause.code === 'string' && SAFE_ERROR_CODE_RE.test(cause.code) && cause.code !== 'slack_webapi_platform_error') {
      if (!codes.includes(cause.code)) codes.push(cause.code)
    } else if (cause.name === 'TimeoutError') {
      if (!codes.includes('TIMEOUT')) codes.push('TIMEOUT')
    } else if (cause.name === 'AbortError') {
      if (!codes.includes('ABORTED')) codes.push('ABORTED')
    }
    if (typeof cause.statusCode === 'number' && Number.isInteger(cause.statusCode) && cause.statusCode >= 100 && cause.statusCode <= 599) {
      const httpCode = `HTTP_${cause.statusCode}`
      if (!codes.includes(httpCode)) codes.push(httpCode)
    }
    cause = (cause.original ?? cause.cause ?? (Array.isArray(cause.errors) ? cause.errors[0] : undefined)) as typeof cause
  }
  return codes.length ? codes.join('>') : undefined
}

function logConnectionError(error: unknown) {
  console.error(`[Slack] Socket connection failed: code=${extractNetworkErrorCode(error) || 'unknown'}, proxy=${effectiveProxy()}`)
}

export function platformError(error: unknown, fallback = 'CHANNEL_SEND_FAILED'): RpcError {
  const e = error as { code?: string; data?: { error?: string; needed?: string }; retryAfter?: number }
  const reason = e?.data?.error
  if (reason === 'invalid_auth' || reason === 'not_authed' || reason === 'token_revoked' || reason === 'account_inactive') return new RpcError('UNAUTHORIZED', 'Slack 凭据失效，请在 Admin 更新并重启模块')
  if (reason === 'missing_scope' || reason === 'no_permission' || reason === 'not_allowed_token_type' || reason === 'restricted_action' || reason === 'not_in_channel' || reason === 'access_denied' || reason === 'ekm_access_denied') return new RpcError('PERMISSION_DENIED', 'Slack 应用没有执行此操作的权限', { ...(e.data?.needed ? { missing_scope: e.data.needed } : {}) })
  if (reason === 'user_not_found' || reason === 'channel_not_found' || reason === 'file_not_found' || reason === 'file_deleted') return new RpcError('NOT_FOUND', 'Slack 用户、会话或文件不可见/不存在')
  if (e?.code === 'slack_webapi_rate_limited_error' || reason === 'ratelimited') return new RpcError('RATE_LIMITED', 'Slack 限流，请稍后重试', { retry_after: e.retryAfter })
  const networkError = !reason ? extractNetworkErrorCode(error) : undefined
  // Unknown write outcomes must not expose network strings that upstream retries automatically.
  return new RpcError(fallback, 'Slack 操作失败；发送结果可能未知，请核查后再重试', networkError ? { network_error: networkError } : undefined)
}

interface InternalSocketHandle {
  websocket?: {
    readyState?: number
    disconnect?: () => void
    cleanup?: () => void
  }
}

export class SlackClient implements SlackApi {
  connected = false
  private readonly web: WebClient
  private readonly historyWeb: WebClient
  private readonly socket: SocketModeClient
  private readonly connectTimeoutMs: number
  private readonly reconnectTimeoutMs: number
  private readonly activeSockets = new Set<Duplex>()
  private readonly activeUpgrades = new Set<(err?: Error) => void>()
  private handshakeTimer?: ReturnType<typeof setTimeout>
  private stopped = false
  private eventHandler?: { receive: (body: SlackEnvelope) => Promise<void>; waitForOriginalReceipt: boolean }
  private connectionGeneration = 0
  private eventListenerAttached = false

  constructor(botToken: string, appToken: string, options: SlackClientOptions = {}) {
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    this.reconnectTimeoutMs = options.reconnectTimeoutMs ?? DEFAULT_RECONNECT_TIMEOUT_MS
    this.web = new WebClient(botToken, { logger: silentLogger, timeout: 15000, maxRequestConcurrency: 1, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, allowAbsoluteUrls: false })
    // Isolate read-only conversations.history from write queue (maxRequestConcurrency: 1) and fail faster per page.
    this.historyWeb = new WebClient(botToken, { logger: silentLogger, timeout: 8000, maxRequestConcurrency: 2, retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, allowAbsoluteUrls: false })
    const socketLogger = createSocketLogger()
    this.socket = new SocketModeClient({
      appToken,
      logger: socketLogger,
      autoReconnectEnabled: true,
      ...(options.clientPingTimeoutMs !== undefined ? { clientPingTimeout: options.clientPingTimeoutMs } : {}),
      ...(options.serverPingTimeoutMs !== undefined ? { serverPingTimeout: options.serverPingTimeoutMs } : {}),
      dispatcher: {
        dispatch: (dispatchOptions: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler) => {
          const target = proxyManager.getDispatcher()
          // Preserve exact handler identity for plain HTTP calls; only intercept WebSocket upgrades.
          if (!dispatchOptions?.upgrade) return target.dispatch(dispatchOptions, handler)
          return target.dispatch(dispatchOptions, this.wrapUpgradeHandler(handler))
        },
      },
      clientOptions: { timeout: 15000, retryConfig: { retries: 2 }, rejectRateLimitedCalls: true },
    })

    this.socket.on('connecting', () => {
      if (this.stopped) {
        this.abortStalledConnection('Slack client stopped')
        return
      }
      this.armHandshakeWatchdog()
    })
    this.socket.on('connected', () => {
      this.clearHandshakeTimer()
      if (this.stopped) {
        this.destroyTrackedTransports(new Error('Slack client stopped'))
        void Promise.resolve(this.socket.disconnect()).catch(() => {})
        return
      }
      this.connectionGeneration++
      this.connected = true
      console.log(`[Slack] Socket connected (proxy=${effectiveProxy()})`)
    })
    this.socket.on('reconnecting', () => {
      this.connected = false
      this.clearHandshakeTimer()
      console.warn(`[Slack] Socket reconnecting (proxy=${effectiveProxy()})`)
    })
    this.socket.on('close', () => {
      this.connected = false
      this.clearHandshakeTimer()
      this.destroyTrackedSockets()
      console.warn(`[Slack] Socket closed (proxy=${effectiveProxy()})`)
    })
    this.socket.on('disconnected', () => {
      this.connected = false
      this.clearHandshakeTimer()
      this.destroyTrackedTransports()
      console.warn(`[Slack] Socket disconnected (proxy=${effectiveProxy()})`)
    })
    this.socket.on('error', error => {
      this.connected = false
      logConnectionError(error)
    })
  }

  private clearHandshakeTimer() {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer)
      this.handshakeTimer = undefined
    }
  }

  private armHandshakeWatchdog() {
    this.clearHandshakeTimer()
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = undefined
      if (this.stopped || this.connected) return
      console.warn(`[Slack] Socket handshake timed out after ${this.reconnectTimeoutMs}ms; forcing reconnect (proxy=${effectiveProxy()})`)
      this.abortStalledConnection('Slack socket handshake timed out')
    }, this.reconnectTimeoutMs)
    this.handshakeTimer.unref?.()
  }

  private trackUpgradedSocket(socket: unknown, onSettled: () => void) {
    onSettled()
    if (!socket || typeof (socket as Duplex).destroy !== 'function') return
    const stream = socket as Duplex
    if (this.stopped) {
      if (!stream.destroyed) stream.destroy(new Error('Slack client stopped'))
      return
    }
    if (!stream.destroyed && !this.activeSockets.has(stream)) {
      this.activeSockets.add(stream)
      stream.once('close', () => { this.activeSockets.delete(stream) })
    }
  }

  private wrapUpgradeHandler(handler: Dispatcher.DispatchHandler): Dispatcher.DispatchHandler {
    const raw = handler as unknown as Record<PropertyKey, unknown>
    let attemptCancel: ((err?: Error) => void) | undefined
    const clearAttemptCancel = () => {
      if (!attemptCancel) return
      this.activeUpgrades.delete(attemptCancel)
      attemptCancel = undefined
    }

    return new Proxy(raw, {
      set: (target, prop, value) => Reflect.set(target, prop, value, target),
      get: (target, prop) => {
        const orig = Reflect.get(target, prop, target)
        if (typeof orig !== 'function') return orig

        if (prop === 'onConnect') {
          return (abort: (err?: Error) => void) => {
            clearAttemptCancel()
            const cancel = (err?: Error) => {
              if (attemptCancel !== cancel) return
              clearAttemptCancel()
              try { abort(err) } catch {}
            }
            attemptCancel = cancel
            this.activeUpgrades.add(cancel)
            if (this.stopped) {
              cancel(new Error('Slack client stopped'))
              return
            }
            return (orig as (abortFn: (err?: Error) => void) => unknown).call(target, cancel)
          }
        }

        if (prop === 'onUpgrade') {
          return (statusCode: number, rawHeaders: unknown, socket: unknown) => {
            this.trackUpgradedSocket(socket, clearAttemptCancel)
            return (orig as (...args: unknown[]) => unknown).call(target, statusCode, rawHeaders, socket)
          }
        }

        if (prop === 'onRequestUpgrade') {
          return (controller: unknown, statusCode: number, headers: unknown, socket: unknown) => {
            this.trackUpgradedSocket(socket, clearAttemptCancel)
            return (orig as (...args: unknown[]) => unknown).call(target, controller, statusCode, headers, socket)
          }
        }

        if (prop === 'onHeaders') {
          return (statusCode: number, rawHeaders: unknown, resume: unknown, statusText: unknown) => {
            if (statusCode >= 200) clearAttemptCancel()
            return (orig as (...args: unknown[]) => unknown).call(target, statusCode, rawHeaders, resume, statusText)
          }
        }

        if (prop === 'onComplete' || prop === 'onError') {
          return (...args: unknown[]) => {
            clearAttemptCancel()
            return (orig as (...args: unknown[]) => unknown).apply(target, args)
          }
        }

        return (orig as (...args: unknown[]) => unknown).bind(target)
      },
    }) as unknown as Dispatcher.DispatchHandler
  }

  private destroyTrackedSockets(reason?: Error) {
    const sockets = [...this.activeSockets]
    this.activeSockets.clear()
    for (const socket of sockets) {
      if (!socket.destroyed) socket.destroy(reason)
    }
  }

  private destroyTrackedTransports(reason?: Error) {
    const cancels = [...this.activeUpgrades]
    this.activeUpgrades.clear()
    for (const cancel of cancels) {
      try { cancel(reason) } catch {}
    }
    this.destroyTrackedSockets(reason)
  }

  private abortStalledConnection(reason: string) {
    const err = new Error(reason)
    const hadTracked = this.activeSockets.size > 0 || this.activeUpgrades.size > 0
    this.destroyTrackedTransports(err)
    const ws = (this.socket as unknown as InternalSocketHandle).websocket
    if (!hadTracked && ws) {
      // Covers HTTP CONNECT stalls (before onConnect/onUpgrade) or mock dispatchers without real sockets.
      ws.disconnect?.()
      if ((this.socket as unknown as InternalSocketHandle).websocket === ws && ws.readyState === 2) {
        ws.disconnect?.()
      }
    }
  }

  async call(method: string, args: Record<string, unknown> = {}): Promise<SlackResult> {
    const client = method === 'conversations.history' || method === 'conversations.replies' ? this.historyWeb : this.web
    try { return await client.apiCall(method, args) as SlackResult }
    catch (error) {
      let fallback = 'SERVICE_UNAVAILABLE'
      if (method === 'chat.postMessage' || method === 'reactions.add') fallback = 'CHANNEL_SEND_FAILED'
      const reason = (error as { data?: { error?: string } })?.data?.error
      if (method === 'reactions.add' && reason === 'already_reacted') return { ok: true }
      if (method === 'reactions.add' && reason === 'message_not_found') throw new RpcError('NOT_FOUND', 'Slack 目标消息不存在或不可见')
      if (method === 'users.info') fallback = 'CHANNEL_PLATFORM_USER_QUERY_UNAVAILABLE'
      if (method === 'conversations.open') fallback = 'CHANNEL_PRIVATE_SESSION_UNAVAILABLE'
      const mapped = platformError(error, fallback)
      const networkError = typeof mapped.details?.network_error === 'string' ? mapped.details.network_error : undefined
      if (!reason && mapped.code === fallback) {
        console.error(`[Slack] API request failed: method=${method}, code=${networkError || 'unknown'}, proxy=${effectiveProxy()}`)
      }
      if (method === 'reactions.add' && reason === 'missing_scope') throw new RpcError(mapped.code, 'Slack reaction 权限不足；请在原 App OAuth & Permissions 补 reactions:write，Reinstall to Workspace 后按需在 Admin 更新 Bot Token 并重启；无需重建渠道', mapped.details)
      if (method.startsWith('files.') && mapped.code === 'PERMISSION_DENIED') throw new RpcError(mapped.code, 'Slack 媒体权限不足；请在原 App OAuth & Permissions 补 files:read/files:write，Reinstall to Workspace 后在 Admin 更新 Bot Token 并重启；无需重建渠道', mapped.details)
      if (READ_ONLY_API_METHODS.has(method) && mapped.code === fallback && networkError) {
        throw new RpcError(mapped.code, `Slack 网络或代理请求失败（${networkError}），请稍后重试或检查网络代理`, mapped.details)
      }
      throw mapped
    }
  }

  async start(onEvent: (body: SlackEnvelope) => Promise<void>, waitForOriginalReceipt = false) {
    this.stopped = false
    this.eventHandler = { receive: onEvent, waitForOriginalReceipt }
    if (!this.eventListenerAttached) {
      this.eventListenerAttached = true
      this.socket.on('slack_event', async ({ type, body, ack }: { type: string; body: SlackEnvelope; ack: () => Promise<void> }) => {
        if (type !== 'events_api') { await ack().catch(() => {}); return }
        const handler = this.eventHandler!
        if (handler.waitForOriginalReceipt && body?.event?.type === 'message') {
          const generation = this.connectionGeneration
          if (this.stopped || !this.connected) return
          try {
            await handler.receive(body)
            if (this.stopped || !this.connected || generation !== this.connectionGeneration || handler !== this.eventHandler) return
            await ack()
          } catch { console.warn('[Slack] 本次普通消息未确认，等待平台重新投递。') }
          return
        }
        try {
          await ack() // Transport receipt only; neither authorization nor Agent consumption.
          for (let attempt = 0; attempt < 3; attempt++) {
            try { await this.eventHandler!.receive(body); return }
            catch { if (attempt === 2) console.error('[Slack] inbound delivery failed after bounded retries') }
          }
        } catch { console.error('[Slack] event acknowledgement failed') }
      })
    }

    const startPromise = Promise.resolve(this.socket.start())
    startPromise.catch(() => {}) // Prevent unhandled rejection when start timeout triggers stop().
    let startTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        startPromise,
        new Promise<never>((_resolve, reject) => {
          startTimer = setTimeout(() => {
            console.error(`[Slack] Socket start timed out after ${this.connectTimeoutMs}ms (proxy=${effectiveProxy()})`)
            reject(new Error('SLACK_SOCKET_START_TIMEOUT'))
          }, this.connectTimeoutMs)
        }),
      ])
    } catch (error) {
      await this.stop()
      throw platformError(error, 'SERVICE_UNAVAILABLE')
    } finally {
      if (startTimer) clearTimeout(startTimer)
    }
  }

  async stop() {
    const wasConnected = this.connected
    this.stopped = true
    this.connected = false
    this.clearHandshakeTimer()
    if (!wasConnected) {
      this.destroyTrackedTransports(new Error('Slack client stopped'))
    }
    let stopTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.resolve(this.socket.disconnect()),
        new Promise<void>(resolve => {
          stopTimer = setTimeout(() => {
            this.destroyTrackedTransports(new Error('Slack client stopped'))
            const ws = (this.socket as unknown as InternalSocketHandle).websocket
            ws?.cleanup?.()
            resolve()
          }, STOP_DISCONNECT_GRACE_MS)
          stopTimer.unref?.()
        }),
      ])
    } finally {
      if (stopTimer) clearTimeout(stopTimer)
      this.destroyTrackedTransports(new Error('Slack client stopped'))
    }
  }
}
