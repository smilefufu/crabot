import { randomUUID } from 'node:crypto'
import { Readable, Writable } from 'node:stream'
import { decodeAgentMcpBytes, parseAgentMcpResult, type AgentMcpRequest, type AgentMcpResult } from 'crabot-shared'
import type { McpStdioTransportFactory } from './mcp-connector.js'
import { ManagedMcpTransport } from './managed-mcp-transport.js'
import { ManagedMcpCallError } from './managed-mcp-calls.js'

type Call = (request: AgentMcpRequest) => Promise<AgentMcpResult>
const failure = () => new Error('MCP执行通道不可用或原清理尚未确认，请检查本实例执行保护与诊断。')

/** Only the authenticated Core RPC. No Root capability, host ChildProcess or automatic replay. */
class AgentMcpRpcChannel {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  private closed = false
  private closing?: Promise<void>
  private pumping = false
  private ended = false
  private sequence = 0
  private offset = 0
  private timer?: NodeJS.Timeout

  constructor(private readonly call: Call, private readonly handle: string) {
    this.stdout = new Readable({ highWaterMark: 65536, read: () => this.pump() })
    this.stderr = new Readable({ highWaterMark: 65536, read: () => this.pump() })
    this.stdin = new Writable({ highWaterMark: 65536, write: (chunk: Buffer, _encoding, done) => {
      if (this.closed || !Buffer.isBuffer(chunk) || chunk.length > 65536) { done(failure());return }
      void this.write(chunk).then(() => done(), () => done(failure()))
    } })
    for (const stream of [this.stdin, this.stdout, this.stderr]) stream.on('error', () => {})
  }

  assertCurrent = async (): Promise<void> => {
    if (this.closed) throw failure()
    const request: AgentMcpRequest = { operation: 'verify', handle_id: this.handle }
    parseAgentMcpResult(request, await this.call(request))
    if (this.closed) throw failure()
  }

  close = (): Promise<void> => {
    if (this.closing) return this.closing
    this.closed = true;clearTimeout(this.timer)
    this.stdin.destroy();this.stdout.destroy();this.stderr.destroy()
    this.closing = Promise.resolve().then(async () => {
      const request: AgentMcpRequest = { operation: 'close', handle_id: this.handle }
      parseAgentMcpResult(request, await this.call(request))
    }).catch(() => { throw failure() })
    return this.closing
  }

  private async write(bytes: Buffer): Promise<void> {
    for (let p = 0; p < bytes.length; p += 32768) {
      if (this.closed || !Number.isSafeInteger(this.sequence + 1)) throw failure()
      const request: AgentMcpRequest = { operation: 'write', handle_id: this.handle,
        input_sequence: ++this.sequence, data_base64: bytes.subarray(p, p + 32768).toString('base64') }
      parseAgentMcpResult(request, await this.call(request))
      if (this.closed) throw failure()
    }
  }

  private pump(): void {
    if (this.closed || this.ended || this.pumping) return
    clearTimeout(this.timer);this.timer = undefined
    this.pumping = true
    void this.read().catch(() => {
      if (!this.closed) { this.stdout.destroy(failure());this.stderr.destroy(failure());void this.close().catch(() => {}) }
    }).finally(() => {
      this.pumping = false
      // A shared-buffer read demand can arrive while the other stream is being drained.
      // Recheck locally on one bounded timer; a full buffer performs no Core/Root read.
      if (!this.closed && !this.ended) this.timer = setTimeout(() => { this.timer = undefined;this.pump() }, 100)
    })
  }

  private async read(): Promise<void> {
    while (!this.closed) {
      const maximum = Math.min(32768, 65536 - this.stdout.readableLength - this.stderr.readableLength)
      if (maximum <= 0) return
      const request: AgentMcpRequest = { operation: 'read', handle_id: this.handle, offset: this.offset, max_bytes: maximum }
      const result = parseAgentMcpResult(request, await this.call(request))
      if (!('chunks' in result)) throw failure()
      if (this.closed) return
      this.offset = result.next_offset
      for (const chunk of result.chunks) (chunk.stream === 'stdout' ? this.stdout : this.stderr).push(decodeAgentMcpBytes(chunk.data_base64, maximum))
      if (result.eof) { this.ended = true;this.stdout.push(null);this.stderr.push(null);return }
      if (!result.chunks.length) return
    }
  }
}

export function createAgentMcpTransportFactory(call: Call): McpStdioTransportFactory {
  return async (config, context) => {
    if (context.signal.aborted) throw failure()
    const preparation_id = randomUUID()
    const request: AgentMcpRequest = { operation: 'open', preparation_id, server_name: config.name,
      command: config.command ?? '', args: config.args ?? [], env: config.env ?? {},
      ...(context.requireIdle ? { require_idle: true } : {}) }
    // Fixed direct IPC preserves this send before its matching cancellation.
    const opening = call(request)
    const cancel = () => { void call({ operation: 'cancel', preparation_id }).catch(() => {}) }
    context.signal.addEventListener('abort', cancel, { once: true })
    if (context.signal.aborted) cancel()
    let channel: AgentMcpRpcChannel | undefined
    try {
      const result = parseAgentMcpResult(request, await opening)
      if (!('opened' in result)) throw failure()
      channel = new AgentMcpRpcChannel(call, result.handle_id)
      if (context.signal.aborted) throw new ManagedMcpCallError('cancelled')
      // Two existing 8 MiB image results plus base64/JSON overhead; wire chunks stay 32 KiB.
      return new ManagedMcpTransport(channel, {
        max_message_bytes: 24 * 1024 * 1024, max_pending_write_bytes: 65536, call_concurrency: result.call_concurrency,
      })
    } catch (error) {
      cancel()
      try { await channel?.close() } catch { throw new ManagedMcpCallError('cleanup_unknown') }
      if (error instanceof ManagedMcpCallError) throw error
      const code = (error as { code?: unknown } | null)?.code
      if (code === 'CAPACITY_WAIT') throw new ManagedMcpCallError('capacity_wait')
      if (context.signal.aborted && code === 'NOT_READY') throw new ManagedMcpCallError('cancelled')
      if (code === 'NOT_READY' || code === 'FORBIDDEN' || code === 'INVALID_PARAMS') throw new ManagedMcpCallError('not_ready')
      // A lost open reply may leave an original domain even after cancellation is requested.
      throw new ManagedMcpCallError('cleanup_unknown')
    } finally { context.signal.removeEventListener('abort', cancel) }
  }
}
