import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { McpServerLiveStatus } from 'crabot-shared'
import type { McpToolSchema } from './builtin-mcp-catalog.js'
import { ManagedMcpCallError } from './managed-mcp-calls.js'
import type { ManagedMcpTransport } from './managed-mcp-transport.js'

export interface ManagedMcpConnection {
  client: Client
  transport: ManagedMcpTransport
}

const idleGitMs = 30_000
const maximumUsers = 10
const cancelled = () => new ManagedMcpCallError('cancelled')

function waitForConnection<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(cancelled())
  return new Promise((resolve, reject) => {
    const abort = () => reject(cancelled())
    signal.addEventListener('abort', abort, { once: true })
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort)).catch(() => {})
  })
}

/** The catalogue survives a confirmed stop. Only a real connection owns work resources. */
export class ManagedMcpOnDemand {
  private connection?: ManagedMcpConnection
  private opening?: { abort: AbortController; promise: Promise<ManagedMcpConnection> }
  private stopping?: Promise<void>
  private retired = false
  private restarting = false
  private uses = 0
  private idle?: NodeJS.Timeout
  private lastError?: ManagedMcpCallError
  private lastConnectedAt?: string
  private lastUpdatedAt = new Date().toISOString()

  constructor(readonly name: string, readonly tools: readonly McpToolSchema[],
    private readonly open: (signal: AbortSignal, toolsChanged: () => void, requireIdle?: true) => Promise<ManagedMcpConnection>) {}

  get transport(): ManagedMcpTransport | undefined { return this.connection?.transport }
  get client(): Client | undefined { return this.connection?.client }
  get catalogueValid(): boolean { return this.lastError?.code !== 'catalog_changed' }

  get status(): McpServerLiveStatus {
    const error = this.transport?.pausedCalls ?? this.lastError?.message
    let status: McpServerLiveStatus['status'] = 'on_demand'
    if (this.connection) status = 'connected'
    if (this.stopping || this.retired) status = 'disconnected'
    if (this.lastError && this.lastError.code !== 'capacity_wait') status = 'error'
    return {
      name: this.name, status, tool_count: this.catalogueValid ? this.tools.length : 0,
      ...(error ? { last_error: error } : {}),
      ...(this.lastConnectedAt ? { last_connected_at: this.lastConnectedAt } : {}),
      last_updated_at: this.lastUpdatedAt,
    }
  }

  use<T>(signal: AbortSignal, invoke: (connection: ManagedMcpConnection) => Promise<T>): Promise<T> {
    return this.useConnection(signal, invoke)
  }

  private async useConnection<T>(signal: AbortSignal, invoke: (connection: ManagedMcpConnection) => Promise<T>, requireIdle?: true): Promise<T> {
    if (signal.aborted) throw cancelled()
    if (this.retired || this.restarting) throw new ManagedMcpCallError('not_ready')
    if (this.uses >= maximumUsers) throw new ManagedMcpCallError('capacity_wait')
    this.uses++
    clearTimeout(this.idle)
    try {
      const connection = await waitForConnection(this.ensureOpen(requireIdle), signal)
      if (signal.aborted) throw cancelled()
      if (this.retired || this.restarting || this.connection !== connection || !this.catalogueValid) {
        throw new ManagedMcpCallError('catalog_changed')
      }
      return await invoke(connection)
    } finally {
      this.uses--
      if (this.uses === 0) {
        this.opening?.abort.abort()
        this.scheduleIdle()
      }
    }
  }

  async restart(signal: AbortSignal): Promise<void> {
    if (this.retired || this.restarting || signal.aborted) throw new ManagedMcpCallError('not_ready')
    this.restarting = true
    let requireIdle: true | undefined
    try {
      await this.stopCurrent()
      this.setError(undefined)
    } catch (error) {
      if (!(error instanceof ManagedMcpCallError) || error.code !== 'cleanup_unknown') throw error
      requireIdle = true
    } finally {
      this.restarting = false
    }
    await this.useConnection(signal, async () => {}, requireIdle)
  }

  close(): Promise<void> {
    this.retired = true
    return this.stopCurrent().catch(error => {
      // Unknown cleanup still blocks ordinary use; explicit same-config recovery must remain reachable.
      if (this.lastError?.code === 'cleanup_unknown') this.retired = false
      throw error
    })
  }

  private async ensureOpen(requireIdle?: true): Promise<ManagedMcpConnection> {
    if (this.stopping) await this.stopping
    if (this.retired || this.restarting) throw new ManagedMcpCallError('not_ready')
    if (!this.catalogueValid || (!requireIdle && this.lastError?.code === 'cleanup_unknown')) throw this.lastError
    if (this.connection) return this.connection
    if (this.opening?.abort.signal.aborted) throw new ManagedMcpCallError('capacity_wait')
    if (this.opening) return this.opening.promise
    const abort = new AbortController()
    const promise = this.prepare(abort.signal, requireIdle).finally(() => {
      if (this.opening?.promise === promise) this.opening = undefined
    })
    this.opening = { abort, promise }
    return promise
  }

  private async prepare(signal: AbortSignal, requireIdle?: true): Promise<ManagedMcpConnection> {
    let changed = false
    let pending: ManagedMcpConnection | undefined
    try {
      pending = await this.open(signal, () => {
        changed = true
        if (pending && this.connection === pending) this.setError(new ManagedMcpCallError('catalog_changed'))
      }, requireIdle)
      if (signal.aborted || this.retired) throw cancelled()
      if (changed || pending.client.transport !== pending.transport) throw new ManagedMcpCallError('catalog_changed')
      const connection = pending
      this.connection = connection
      connection.client.onclose = () => {
        if (this.connection !== connection) return
        void this.stopConnection(connection).catch(() => {})
      }
      this.lastConnectedAt = new Date().toISOString()
      this.setError(undefined)
      return connection
    } catch (error) {
      const failure = error instanceof ManagedMcpCallError ? error : new ManagedMcpCallError('not_ready')
      if (pending) await this.stopConnection(pending)
      if (!requireIdle && failure.code !== 'cancelled') this.setError(failure)
      throw failure
    }
  }

  private async stopCurrent(): Promise<void> {
    clearTimeout(this.idle)
    const opening = this.opening
    opening?.abort.abort()
    await opening?.promise.catch(() => {})
    if (this.stopping) await this.stopping
    if (this.connection) await this.stopConnection(this.connection)
    if (this.lastError?.code === 'cleanup_unknown') throw this.lastError
  }

  private stopConnection(connection: ManagedMcpConnection): Promise<void> {
    if (this.stopping) return this.stopping
    if (this.connection === connection) this.connection = undefined
    clearTimeout(this.idle)
    // The SDK clears client.transport as soon as the stream closes. Keep the original
    // transport's close receipt so that local disconnection cannot look like cleanup.
    const stop = Promise.resolve().then(() => connection.transport.close()).then(() => {
      this.lastUpdatedAt = new Date().toISOString()
    }, () => {
      const failure = new ManagedMcpCallError('cleanup_unknown')
      this.setError(failure)
      throw failure
    }).finally(() => {
      if (this.stopping === stop) this.stopping = undefined
    })
    this.stopping = stop
    return stop
  }

  private scheduleIdle(): void {
    const current = this.connection
    if (this.name !== 'git' || !current || this.retired || this.restarting || current.transport.pausedCalls) return
    this.idle = setTimeout(() => {
      if (this.uses === 0 && this.connection === current && !current.transport.pausedCalls) {
        void this.stopConnection(current).catch(() => {})
      }
    }, idleGitMs)
    this.idle.unref()
  }

  private setError(error: ManagedMcpCallError | undefined): void {
    this.lastError = error
    this.lastUpdatedAt = new Date().toISOString()
  }
}
