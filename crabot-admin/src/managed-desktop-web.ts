import { createHash, randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'
import { setTimeout as pause } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { decodeManagedDesktopBytes, managedDesktopByteLimit, parseManagedDesktopResult, RuntimeRpcError,
  type ManagedDesktopRequest } from 'crabot-shared'

const endpoint = '/api/execution-protection/desktop'
const socketPath = '/ws/managed-desktop'
const ticketMs = 30_000
const queueLimit = 64 * 1024
const operations = new Map<string, 'status' | 'prepare' | 'stop' | 'ticket'>([
  [endpoint, 'status'], [endpoint + '/prepare', 'prepare'], [endpoint + '/stop', 'stop'], [endpoint + '/ticket', 'ticket'],
] as const)

interface ViewerTicket {
  readonly value: string
  readonly bearer: string
  readonly session_id: string
  readonly origin: string
  readonly expiresAt: number
}

function originOf(request: IncomingMessage): string | undefined {
  const supplied = request.headers.origin
  if (!supplied) return
  try {
    const origin = new URL(supplied)
    if (origin.origin !== supplied || origin.host !== request.headers.host?.toLowerCase()) return
    const peer = request.socket.remoteAddress
    const loopback = peer === '::1' || peer === '127.0.0.1' || peer === '::ffff:127.0.0.1'
    const encrypted = (request.socket as TLSSocket).encrypted
    if (origin.protocol === 'https:' && (encrypted || loopback)) return origin.origin
    if (origin.protocol !== 'http:' || encrypted || !loopback || !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) return
    return origin.origin
  } catch { return undefined }
}

function reply(response: ServerResponse, status: number, body: unknown): true {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(body))
  return true
}

function denyUpgrade(socket: Duplex, unavailable = false): true {
  const status = unavailable ? '503 Service Unavailable' : '403 Forbidden'
  socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  return true
}

function send(socket: WebSocket, data: Buffer | string): Promise<void> {
  return new Promise((resolve, reject) => socket.send(data, error => error ? reject(error) : resolve()))
}

export class ManagedDesktopWeb {
  private readonly server = new WebSocketServer({
    noServer: true, clientTracking: false, perMessageDeflate: false, maxPayload: managedDesktopByteLimit,
    handleProtocols: protocols => protocols.has('binary') ? 'binary' : false,
  })
  private ticket?: ViewerTicket
  private ticketExpiry?: NodeJS.Timeout
  private active?: WebSocket
  private opening?: object
  private closed = false

  constructor(private readonly verifyHuman: (bearer: string) => Promise<boolean>,
    private readonly rpc: (request: ManagedDesktopRequest) => Promise<unknown>) {}

  async http(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const uri = request.url ?? '', path = uri.split('?', 1)[0]
    const operation = operations.get(path)
    if (!operation) return false
    if (uri !== path || request.headers['transfer-encoding']
      || (request.headers['content-length'] && request.headers['content-length'] !== '0')) {
      response.setHeader('Connection', 'close')
      return reply(response, 400, { error: 'INVALID_PARAMS' })
    }
    if (request.method !== (operation === 'status' ? 'GET' : 'POST')) return reply(response, 405, { error: 'METHOD_NOT_ALLOWED' })
    const bearer = request.headers.authorization?.startsWith('Bearer ') ? request.headers.authorization.slice(7) : ''
    if (!bearer) return reply(response, 401, { error: 'UNAUTHORIZED' })
    const origin = originOf(request)
    if (operation !== 'status' && !origin) return reply(response, 403, { error: 'FORBIDDEN' })

    try {
      if (!(await this.verifyHuman(bearer))) return reply(response, 403, { error: 'FORBIDDEN' })
      if (this.closed) return reply(response, 503, { error: 'SERVICE_UNAVAILABLE' })
      const session_id = createHash('sha256').update(bearer).digest('hex')
      if (operation === 'ticket') {
        const status = await this.call({ operation: 'status', session_id })
        if (!('state' in status) || status.state !== 'ready') return reply(response, 409, { error: 'NOT_READY' })
        if (this.active || this.opening) return reply(response, 409, { error: 'CAPACITY_WAIT' })
        if (!(await this.verifyHuman(bearer)) || this.closed) return reply(response, 403, { error: 'FORBIDDEN' })
        if (this.active || this.opening) return reply(response, 409, { error: 'CAPACITY_WAIT' })
        const value = randomBytes(32).toString('base64url')
        this.revokeTicket()
        this.ticket = { value, bearer, session_id, origin: origin!, expiresAt: performance.now() + ticketMs }
        this.ticketExpiry = setTimeout(() => this.revokeTicket(), ticketMs).unref()
        return reply(response, 200, { ticket: value, expires_in_ms: ticketMs })
      }
      if (operation === 'stop') {
        this.revokeTicket()
        this.opening = undefined
        this.active?.terminate()
      }
      return reply(response, 200, await this.call({ operation, session_id }))
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === 'FORBIDDEN') return reply(response, 403, { error: code })
      if (code === 'NOT_READY' || code === 'CAPACITY_WAIT' || code === 'OUTCOME_UNKNOWN') return reply(response, 409, { error: code })
      return reply(response, 503, { error: 'SERVICE_UNAVAILABLE' })
    }
  }

  async upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean> {
    if (request.url?.split('?', 1)[0] !== socketPath) return false
    const ticket = this.ticket, fields = request.headers['sec-websocket-protocol']?.split(',').map(value => value.trim())
    if (request.url !== socketPath || request.method !== 'GET' || !ticket || this.closed || this.active || this.opening
      || ticket.expiresAt <= performance.now() || originOf(request) !== ticket.origin
      || fields?.length !== 2 || fields[0] !== 'binary' || fields[1] !== ticket.value) return denyUpgrade(socket)
    this.revokeTicket()
    const attempt = this.opening = {}
    let viewer_id: string | undefined
    try {
      if (!(await this.verifyHuman(ticket.bearer)) || this.opening !== attempt || this.closed || socket.destroyed) return denyUpgrade(socket)
      const viewer = await this.call({ operation: 'open_view', session_id: ticket.session_id })
      if (!('viewer_id' in viewer)) return denyUpgrade(socket, true)
      viewer_id = viewer.viewer_id
      if (!(await this.verifyHuman(ticket.bearer)) || this.opening !== attempt || this.closed || socket.destroyed) return denyUpgrade(socket)
      this.server.handleUpgrade(request, socket, head, ws => {
        this.active = ws
        viewer_id = undefined
        this.relay(ws, ticket, viewer.viewer_id, viewer.credential)
      })
      return true
    } catch {
      return denyUpgrade(socket, true)
    } finally {
      if (this.opening === attempt) this.opening = undefined
      if (viewer_id) void this.release(ticket.session_id, viewer_id)
    }
  }

  close(): void {
    this.closed = true
    this.revokeTicket()
    this.opening = undefined
    this.active?.terminate()
    this.server.close()
  }

  private revokeTicket(): void {
    clearTimeout(this.ticketExpiry)
    this.ticketExpiry = undefined
    this.ticket = undefined
  }

  private async call(request: ManagedDesktopRequest) {
    return parseManagedDesktopResult(request, await this.rpc(request))
  }

  private async release(session_id: string, viewer_id: string): Promise<void> {
    await this.call({ operation: 'close_view', session_id, viewer_id }).catch(() => {})
  }

  private relay(socket: WebSocket, ticket: ViewerTicket, viewer_id: string, credential: string): void {
    const { session_id, bearer } = ticket
    const pending = Buffer.alloc(queueLimit)
    let queued = 0, sending = 0, draining = false
    const verified = async (): Promise<void> => {
      if (this.closed || socket.readyState !== WebSocket.OPEN || !(await this.verifyHuman(bearer))
        || this.closed || socket.readyState !== WebSocket.OPEN) {
        throw new RuntimeRpcError('FORBIDDEN', 'Current human desktop session required')
      }
    }
    socket.on('error', () => socket.terminate())
    socket.once('close', () => {
      pending.fill(0)
      queued = 0
      if (this.active === socket) this.active = undefined
      void this.release(session_id, viewer_id)
    })

    const drainInput = async (): Promise<void> => {
      draining = true
      try {
        while (queued > 0) {
          await verified()
          sending = Math.min(queued, managedDesktopByteLimit)
          const data_base64 = pending.toString('base64', 0, sending)
          pending.copyWithin(0, sending, queued)
          pending.fill(0, queued - sending, queued)
          queued -= sending
          await this.call({ operation: 'write_view', session_id, viewer_id, data_base64 })
          sending = 0
        }
      } catch { socket.terminate() }
      finally { draining = false }
    }
    socket.on('message', (payload, binary) => {
      if (!binary || !Buffer.isBuffer(payload) || !payload.length || queued + sending + payload.length > queueLimit) {
        socket.terminate()
        return
      }
      payload.copy(pending, queued)
      queued += payload.length
      if (!draining) void drainInput()
    })

    const output = async (): Promise<void> => {
      await verified()
      await send(socket, JSON.stringify({ credential }))
      while (socket.readyState === WebSocket.OPEN) {
        await verified()
        const frame = await this.call({ operation: 'read_view', session_id, viewer_id })
        if (!('data_base64' in frame)) break
        if (frame.data_base64) {
          await verified()
          await send(socket, decodeManagedDesktopBytes(frame.data_base64))
        } else if (!frame.eof) {
          await pause(100)
        }
        if (frame.eof) break
      }
    }
    void output().catch(() => {}).finally(() => socket.terminate())
  }
}
