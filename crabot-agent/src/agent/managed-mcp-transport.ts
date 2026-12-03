import type { Readable, Writable } from 'node:stream'
import { ReadBuffer, serializeMessage } from '@modelcontextprotocol/sdk/shared/stdio.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js'
import { ManagedMcpCallError, ManagedMcpCalls } from './managed-mcp-calls.js'

interface ManagedMcpChannel {
  stdin: Writable
  stdout: Readable
  stderr: Readable
  assertCurrent: () => void | Promise<void>
  close: () => Promise<void>
}

interface ManagedMcpTransportLimits {
  max_message_bytes: number
  max_pending_write_bytes: number
  call_concurrency: 1 | 2
}

/** Adapts an already owned, protected byte channel. Never spawns a host MCP. */
export class ManagedMcpTransport implements Transport {
  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void
  private state: 'new' | 'starting' | 'open' | 'closed' = 'new'
  private readonly buffer = new ReadBuffer()
  private lineBytes = 0
  private pendingBytes = 0
  private readonly pending = new Set<(error: Error) => void>()
  private readonly limits: ManagedMcpTransportLimits
  private readonly calls: ManagedMcpCalls
  private closing?: Promise<void>

  constructor(private readonly channel: ManagedMcpChannel, limits: ManagedMcpTransportLimits) {
    if (![limits.max_message_bytes, limits.max_pending_write_bytes].every(value => Number.isSafeInteger(value) && value > 0)) {
      throw new Error('Managed MCP transport requires finite byte limits')
    }
    if (limits.call_concurrency !== 1 && limits.call_concurrency !== 2) throw new Error('Managed MCP call capacity is unavailable')
    this.limits = { ...limits }
    this.calls = new ManagedMcpCalls(limits.call_concurrency)
    if (channel.stdin.writableObjectMode || channel.stdout.readableObjectMode || channel.stderr.readableObjectMode) {
      throw new Error('Managed MCP transport requires byte streams')
    }
    // Pipe failures must be handled even before Client.connect installs callbacks.
    channel.stdin.on('error', this.streamError)
    channel.stdout.on('error', this.streamError)
    channel.stderr.on('error', this.streamError)
  }

  get stderr(): Readable { return this.channel.stderr }
  get pausedCalls(): string | undefined { return this.calls.paused }

  allowsParallelRead(name: string): boolean { return this.calls.allowsParallelRead(name) }

  runToolCall<T>(name: string, controller: AbortController, assertCurrent: () => void, invoke: () => Promise<T>, authorize?: () => Promise<void>): Promise<T> {
    return this.calls.run(name, controller, assertCurrent, invoke, authorize)
  }

  async start(): Promise<void> {
    if (this.state !== 'new') throw new Error('Managed MCP transport already started or closed')
    this.state = 'starting'
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (error: Error) => { this.pending.delete(fail); reject(error) }
        this.pending.add(fail)
        void Promise.resolve().then(() => this.channel.assertCurrent()).then(() => {
          if (this.pending.delete(fail)) resolve()
        }, () => fail(new Error('Managed MCP runtime could not be verified')))
      })
      if (this.state !== 'starting') throw new Error('Managed MCP transport closed during start')
      this.state = 'open'
      // Diagnostics must not block the shared byte budget or print server-owned secrets.
      this.channel.stderr.resume()
      this.channel.stdout.on('data', this.receive)
      this.channel.stdout.once('end', this.streamEnd)
      this.channel.stdout.once('close', this.streamEnd)
      this.channel.stdin.once('close', this.streamEnd)
      if (this.channel.stdout.destroyed || this.channel.stdout.readableEnded || this.channel.stdin.destroyed) {
        throw new Error('Managed MCP byte channel is unavailable')
      }
    } catch {
      await this.close()
      throw new Error('Managed MCP channel could not start')
    }
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.state !== 'open') throw new Error('Managed MCP transport is not connected')
    if (this.calls.suppressCancellation(message)) return
    const call = this.calls.bind(message)
    const data = Buffer.from(serializeMessage(message))
    if (data.length > this.limits.max_message_bytes) throw new Error('Managed MCP message exceeds byte limit')
    if (data.length > this.limits.max_pending_write_bytes - this.pendingBytes) throw new Error('Managed MCP pending writes exceed byte limit')
    // Count callers waiting for verification as well as writes waiting on I/O.
    this.pendingBytes += data.length
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        if (!this.pending.delete(fail)) return
        this.pendingBytes -= data.length
        if (error) reject(error)
        else resolve()
      }
      const fail = (error: Error) => finish(error)
      this.pending.add(fail)
      void Promise.resolve().then(() => this.channel.assertCurrent()).then(() => call?.authorize?.()).then(() => {
        if (!this.pending.has(fail)) return
        if (this.state !== 'open') { finish(new Error('Managed MCP transport closed before write')); return }
        if (call) {
          try { this.calls.dispatch(call) }
          catch (error) { finish(error as Error);return }
        }
        try {
          this.channel.stdin.write(data, error => finish(error ? new Error('Managed MCP channel write failed') : undefined))
        } catch { finish(new Error('Managed MCP channel write failed')) }
      }, error => finish(error instanceof ManagedMcpCallError ? error : new Error('Managed MCP runtime could not be verified')))
    })
  }

  close(): Promise<void> {
    if (this.closing) return this.closing
    this.state = 'closed'
    this.calls.close()
    this.channel.stderr.pause()
    this.channel.stdout.off('data', this.receive)
    this.channel.stdout.off('end', this.streamEnd)
    this.channel.stdout.off('close', this.streamEnd)
    this.channel.stdin.off('close', this.streamEnd)
    this.buffer.clear()
    this.lineBytes = 0
    for (const fail of Array.from(this.pending)) fail(new Error('Managed MCP transport closed before write completed'))
    // Install the shared promise before invoking external callbacks.
    this.closing = Promise.resolve().then(() => this.channel.close()).catch(() => {
      throw new Error('Managed MCP channel cleanup could not be confirmed')
    })
    this.onclose?.()
    return this.closing
  }

  private readonly streamEnd = (): void => {
    void this.close().catch(() => this.onerror?.(new Error('Managed MCP channel cleanup could not be confirmed')))
  }

  private readonly streamError = (): void => {
    this.onerror?.(new Error('Managed MCP byte channel failed'))
    this.streamEnd()
  }

  private readonly receive = (chunk: Buffer): void => {
    if (this.state !== 'open') return
    try {
      let start = 0, end: number
      while ((end = chunk.indexOf(10, start)) !== -1) {
        this.lineBytes += end - start + 1
        if (this.lineBytes > this.limits.max_message_bytes) throw new Error('Message byte limit')
        this.lineBytes = 0
        start = end + 1
      }
      this.lineBytes += chunk.length - start
      if (this.lineBytes > this.limits.max_message_bytes) throw new Error('Message byte limit')
      this.buffer.append(chunk)
      while (this.state === 'open') {
        const message = this.buffer.readMessage()
        if (!message) break
        this.calls.receive(message)
        this.onmessage?.(message)
      }
    } catch {
      // SDK parse errors may contain protocol content; never forward raw errors.
      this.onerror?.(new Error('Managed MCP protocol frame was invalid or exceeded its byte limit'))
      this.streamEnd()
    }
  }
}
