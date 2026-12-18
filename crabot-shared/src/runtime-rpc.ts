import { randomUUID } from 'node:crypto'

/** Internal addresses identify modules without opening TCP listeners. */
export interface RuntimeRpcCall {
  target: number
  source: string
  method: string
  params: unknown
  metadata?: { authorizationBearer?: string }
}
type Handler = (call: RuntimeRpcCall, envelopeId: string) => unknown | Promise<unknown>
interface Channel {
  connected?: boolean
  send(message: object, callback: (error: Error | null) => void): boolean | void
  on(event: string, listener: (...args: any[]) => void): unknown
  removeListener(event: string, listener: (...args: any[]) => void): unknown
}
interface PendingCall {
  resolve(value: unknown): void
  reject(error: Error): void
  timer?: NodeJS.Timeout
}
interface Message {
  type: 'crabot:rpc'
  id: string
  kind: 'call' | 'result' | 'error'
  call?: RuntimeRpcCall
  value?: unknown
  error?: { code: string; message: string; details?: Record<string, unknown> }
}
const runtimeRpcErrorKey = Symbol.for('crabot.runtime-rpc-error')
export class RuntimeRpcError extends Error {
  readonly [runtimeRpcErrorKey] = true
  static [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && runtimeRpcErrorKey in value
  }
  constructor(readonly code: string, message: string, readonly details?: Record<string, unknown>) {
    super(message)
    this.name = 'RuntimeRpcError'
  }
}

export const workerConnectionPrefix = 'worker-connection:'

/** One peer belongs to one exact child, never to its replacement. */
export class RuntimeRpcPeer {
  private readonly pending = new Map<string, PendingCall>()
  private handler?: Handler
  private closed = false

  constructor(private readonly channel: Channel) {
    channel.on('message', this.receive)
    channel.on('disconnect', this.disconnect)
    channel.on('exit', this.disconnect)
    channel.on('error', this.disconnect)
  }

  handle(handler: Handler): () => void {
    if (this.closed) throw new RuntimeRpcError('SERVICE_UNAVAILABLE', 'Runtime channel is closed')
    if (this.handler) throw new Error('Runtime channel already has a handler')
    this.handler = handler
    return () => { if (this.handler === handler) this.handler = undefined }
  }

  call<R>(call: RuntimeRpcCall, timeoutMs?: number): Promise<R> {
    return this.send(randomUUID(), call, timeoutMs)
  }

  /** Bind one original Agent → Admin permission read to Core's current private challenge. */
  callUserExternalWorkerPermission<R>(target: number, method: 'resolve_request_permission_source' | 'resolve_principal_permissions',
    params: unknown, bearer: string, challengeId: string, timeoutMs: number): Promise<R> {
    if (method !== 'resolve_request_permission_source' && method !== 'resolve_principal_permissions') {
      return Promise.reject(new RuntimeRpcError('FORBIDDEN', 'Invalid private Worker permission read'))
    }
    return this.workerRead(target, method, params, bearer, challengeId, timeoutMs)
  }

  /** A separate envelope for the one resolver reply observed by the original Core. */
  callUserExternalWorkerConnection<R>(target: number, params: { impl: 'codex' | 'claude-code'; expected_policy_revision: number },
    bearer: string, challengeId: string, timeoutMs: number): Promise<R> {
    if (!params || !['codex', 'claude-code'].includes(params.impl) || !Number.isSafeInteger(params.expected_policy_revision)
      || params.expected_policy_revision < 1 || Object.keys(params).sort().join(',') !== 'expected_policy_revision,impl') {
      return Promise.reject(new RuntimeRpcError('FORBIDDEN', 'Invalid private Worker connection read'))
    }
    return this.workerRead(target, 'resolve_worker_connection', params, bearer, challengeId, timeoutMs)
  }

  private workerRead<R>(target: number, method: string, params: unknown, bearer: string, challengeId: string, timeoutMs: number): Promise<R> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(challengeId)
      || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647
      || typeof bearer !== 'string' || !bearer || /[\r\n]/.test(bearer)) {
      return Promise.reject(new RuntimeRpcError('FORBIDDEN', 'Invalid private Worker read'))
    }
    const id = method === 'resolve_worker_connection' ? workerConnectionPrefix + challengeId : challengeId
    return this.send(id, { target, source: 'crabot-agent', method, params, metadata: { authorizationBearer: bearer } }, timeoutMs)
  }

  private send<R>(id: string, call: RuntimeRpcCall, timeoutMs?: number): Promise<R> {
    if (this.closed || this.channel.connected === false) {
      return Promise.reject(new RuntimeRpcError('SERVICE_UNAVAILABLE', 'Runtime channel is closed'))
    }
    if (this.pending.has(id)) return Promise.reject(new RuntimeRpcError('FORBIDDEN', 'Runtime request already in progress'))
    return new Promise<R>((resolve, reject) => {
      const pending: PendingCall = { resolve: value => resolve(value as R), reject }
      if (timeoutMs !== undefined) pending.timer = setTimeout(() => {
        this.finish(id, new RuntimeRpcError('RPC_TIMEOUT', `RPC timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, pending)
      try {
        this.channel.send({ type: 'crabot:rpc', kind: 'call', id, call }, error => {
          if (error) this.finish(id, new RuntimeRpcError('SERVICE_UNAVAILABLE', 'Runtime send failed'))
        })
      } catch {
        this.finish(id, new RuntimeRpcError('SERVICE_UNAVAILABLE', 'Runtime send failed'))
      }
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.handler = undefined
    this.channel.removeListener('message', this.receive)
    this.channel.removeListener('disconnect', this.disconnect)
    this.channel.removeListener('exit', this.disconnect)
    this.channel.removeListener('error', this.disconnect)
    for (const id of this.pending.keys()) this.finish(id, new RuntimeRpcError('SERVICE_UNAVAILABLE', 'Runtime channel disconnected'))
  }

  private readonly disconnect = (): void => { this.close() }

  private finish(id: string, error?: Error, value?: unknown): void {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    if (pending.timer) clearTimeout(pending.timer)
    if (error) pending.reject(error)
    else pending.resolve(value)
  }

  private readonly receive = (input: unknown): void => {
    if (!input || typeof input !== 'object') return
    const message = input as Message
    if (message.type !== 'crabot:rpc' || typeof message.id !== 'string' || message.id.length > 128) return
    if (message.kind === 'result') this.finish(message.id, undefined, message.value)
    else if (message.kind === 'error') {
      if (typeof message.error?.code !== 'string' || typeof message.error.message !== 'string') return
      this.finish(message.id, new RuntimeRpcError(message.error.code, message.error.message, message.error.details))
    } else if (message.kind === 'call') void this.dispatch(message)
  }

  private async dispatch(message: Message): Promise<void> {
    let reply: Message
    try {
      const call = message.call
      if (!call || !Number.isInteger(call.target) || call.target < 1 || typeof call.source !== 'string' || typeof call.method !== 'string' || !call.method) {
        throw new RuntimeRpcError('INVALID_PARAMS', 'Invalid runtime call')
      }
      const bearer = call.metadata?.authorizationBearer
      if (bearer !== undefined && (typeof bearer !== 'string' || !bearer || /[\r\n]/.test(bearer))) {
        throw new RuntimeRpcError('UNAUTHORIZED', 'Invalid Authorization metadata')
      }
      if (!this.handler) throw new RuntimeRpcError('SERVICE_UNAVAILABLE', 'Runtime handler is unavailable')
      reply = { type: 'crabot:rpc', kind: 'result', id: message.id, value: await this.handler(call, message.id) }
    } catch (error) {
      const failure = error as Partial<RuntimeRpcError> | null
      reply = {
        type: 'crabot:rpc', kind: 'error', id: message.id,
        error: {
          code: typeof failure?.code === 'string' ? failure.code : 'INTERNAL_ERROR',
          message: error instanceof Error ? error.message : 'Runtime handler failed',
          ...(failure?.details ? { details: failure.details } : {}),
        },
      }
    }
    if (this.closed || this.channel.connected === false) return
    try {
      this.channel.send(reply, () => {})
    } catch {
      // Fail this call if its result cannot cross the process boundary.
      try {
        this.channel.send({ type: 'crabot:rpc', kind: 'error', id: message.id,
          error: { code: 'INTERNAL_ERROR', message: 'Runtime result cannot be transferred' } }, () => {})
      } catch { this.close() }
    }
  }
}

const processPeerKey = Symbol.for('crabot.managed-runtime-rpc-peer')
const runtimeProcess = process as typeof process & { [processPeerKey]?: RuntimeRpcPeer }
export function getProcessRpcPeer(): RuntimeRpcPeer | undefined {
  if (process.env.CRABOT_RPC_TRANSPORT !== 'ipc') return undefined
  if (runtimeProcess[processPeerKey]) return runtimeProcess[processPeerKey]
  if (!process.send || !process.connected) throw new RuntimeRpcError('SERVICE_UNAVAILABLE', 'Managed IPC transport is not connected')
  return runtimeProcess[processPeerKey] = new RuntimeRpcPeer(process as Channel)
}
