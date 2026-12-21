import { expect, it, vi } from 'vitest'
import http from 'node:http'
import net from 'node:net'
import { createHash } from 'node:crypto'
import { ProxyManager, proxyManager } from '@crabot/channel-sdk'
import { WebClient } from '@slack/web-api'
import { SlackClient } from '../src/slack-client.js'

function encodeTextFrame(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload))
  const header = body.length < 126
    ? Buffer.from([0x81, body.length])
    : Buffer.from([0x81, 126, (body.length >> 8) & 0xff, body.length & 0xff])
  return Buffer.concat([header, body])
}

function decodeMaskedTextFrames(chunk: Buffer): string[] {
  const messages: string[] = []
  let offset = 0
  while (offset + 2 <= chunk.length) {
    const opcode = chunk[offset] & 0x0f
    const masked = (chunk[offset + 1] & 0x80) !== 0
    let len = chunk[offset + 1] & 0x7f
    let headerLen = 2
    if (len === 126) {
      if (offset + 4 > chunk.length) break
      len = chunk.readUInt16BE(offset + 2)
      headerLen = 4
    }
    const maskOffset = offset + headerLen
    const dataOffset = maskOffset + (masked ? 4 : 0)
    if (dataOffset + len > chunk.length) break
    const payload = Buffer.from(chunk.subarray(dataOffset, dataOffset + len))
    if (masked) {
      const mask = chunk.subarray(maskOffset, maskOffset + 4)
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
    }
    if (opcode === 1) messages.push(payload.toString('utf8'))
    offset = dataOffset + len
  }
  return messages
}

function completeUpgrade(request: http.IncomingMessage, socket: net.Socket) {
  const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
}

async function createProxyTestHarness(onUpgrade: (request: http.IncomingMessage, socket: net.Socket, attempt: number) => void) {
  const backend = http.createServer()
  const proxy = http.createServer()
  const sockets = new Set<net.Socket>()
  const tunnels: string[] = []
  const tunnelClosed: boolean[] = []
  let upgradeAttempt = 0
  for (const server of [backend, proxy]) {
    server.on('connection', socket => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
    })
  }
  backend.on('upgrade', (request, socket) => {
    upgradeAttempt += 1
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    onUpgrade(request, socket, upgradeAttempt)
  })
  await new Promise<void>(resolve => backend.listen(0, '127.0.0.1', resolve))
  await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
  proxy.on('connect', (request, socket, head) => {
    const idx = tunnelClosed.push(false) - 1
    tunnels.push(request.url!)
    const upstream = net.connect((backend.address() as net.AddressInfo).port, '127.0.0.1', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      socket.pipe(upstream)
      upstream.pipe(socket)
    })
    sockets.add(upstream)
    upstream.once('close', () => {
      sockets.delete(upstream)
      if (!socket.destroyed) socket.destroy()
    })
    socket.once('close', () => {
      tunnelClosed[idx] = true
      if (!upstream.destroyed) upstream.destroy()
    })
    socket.on('error', () => upstream.destroy())
    upstream.on('error', () => socket.destroy())
  })
  const detect = vi.spyOn(ProxyManager, 'resolveSystemProxyUrl').mockReturnValue(`http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`)
  proxyManager.updateConfig({ mode: 'system' })
  const api = vi.spyOn(WebClient.prototype, 'apiCall').mockResolvedValue({ ok: true, url: 'ws://slack-proxy-fixture.invalid/socket' })
  return {
    tunnels,
    tunnelClosed,
    api,
    cleanup: async (client?: SlackClient) => {
      if (client) await client.stop()
      for (const socket of sockets) socket.destroy()
      await Promise.all([backend, proxy].map(server => new Promise<void>(resolve => server.close(() => resolve()))))
      proxyManager.updateConfig({ mode: 'none' })
      detect.mockRestore()
      api.mockRestore()
    },
  }
}

it('opens the real SDK WebSocket through the detected system proxy without resolving the public fixture host', async () => {
  const harness = await createProxyTestHarness((request, socket) => {
    completeUpgrade(request, socket)
    socket.write(encodeTextFrame({ type: 'hello', num_connections: 1 }))
    socket.on('data', bytes => { if ((bytes[0] & 15) === 8 && !socket.writableEnded) socket.end(Buffer.from([0x88, 0])) })
  })
  const client = new SlackClient('xoxb-fixture', 'xapp-fixture')
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  let deadline: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([client.start(async () => {}), new Promise<never>((_resolve, reject) => { deadline = setTimeout(() => reject(new Error('Fixture WebSocket did not connect through proxy')), 3000) })])
    expect(client.connected).toBe(true)
    expect(harness.tunnels).toEqual(['slack-proxy-fixture.invalid:80'])
    expect(harness.api).toHaveBeenCalled()
    await client.stop()
    expect(errSpy).not.toHaveBeenCalledWith(expect.stringContaining('[Slack] SDK error:'))
  } finally {
    if (deadline) clearTimeout(deadline)
    errSpy.mockRestore()
    await harness.cleanup()
  }
}, 10000)

it('times out start() and destroys tracked proxy sockets when peer completes 101 but never sends hello', async () => {
  let stalledSocketClosed = false
  const harness = await createProxyTestHarness((request, socket) => {
    completeUpgrade(request, socket)
    // Intentionally black-hole hello frame and close handshakes; drain incoming frames so EOF closes peer.
    socket.resume()
    socket.once('end', () => socket.destroy())
    socket.once('close', () => { stalledSocketClosed = true })
  })
  const client = new SlackClient('xoxb-fixture', 'xapp-fixture', { connectTimeoutMs: 250, reconnectTimeoutMs: 5000 })
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const startedAt = Date.now()
    await expect(client.start(async () => {})).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(Date.now() - startedAt).toBeLessThan(2000)
    expect(client.connected).toBe(false)
    await vi.waitFor(() => {
      expect(harness.tunnelClosed[0]).toBe(true)
      expect(stalledSocketClosed).toBe(true)
    }, { timeout: 1000 })
  } finally {
    errSpy.mockRestore()
    await harness.cleanup(client)
  }
}, 10000)

it('destroys a stalled reconnect socket via watchdog, recovers on the next attempt, and delivers events', async () => {
  let attempt2Closed = false
  const ackedEnvelopes: string[] = []
  let firstSocket: net.Socket | undefined
  let thirdSocket: net.Socket | undefined
  const harness = await createProxyTestHarness((request, socket, attempt) => {
    completeUpgrade(request, socket)
    if (attempt === 1) {
      firstSocket = socket
      socket.write(encodeTextFrame({ type: 'hello', num_connections: 1 }))
      socket.on('data', bytes => { if ((bytes[0] & 15) === 8 && !socket.writableEnded) socket.end(Buffer.from([0x88, 0])) })
      return
    }
    if (attempt === 2) {
      // Stall reconnect attempt #2 after 101 without sending hello; drain frames so EOF triggers close.
      socket.resume()
      socket.once('end', () => socket.destroy())
      socket.once('close', () => { attempt2Closed = true })
      return
    }
    thirdSocket = socket
    socket.write(encodeTextFrame({ type: 'hello', num_connections: 1 }))
    socket.on('data', bytes => {
      if ((bytes[0] & 15) === 8 && !socket.writableEnded) socket.end(Buffer.from([0x88, 0]))
      for (const raw of decodeMaskedTextFrames(bytes)) {
        try { ackedEnvelopes.push(JSON.parse(raw).envelope_id) } catch {}
      }
    })
  })
  const client = new SlackClient('xoxb-fixture', 'xapp-fixture', {
    connectTimeoutMs: 2000,
    reconnectTimeoutMs: 150,
    clientPingTimeoutMs: 250,
    serverPingTimeoutMs: 5000,
  })
  const delivered: unknown[] = []
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    await client.start(async body => { delivered.push(body) })
    expect(client.connected).toBe(true)

    // Ask SDK to recycle connection, triggering reconnect #2 (stalled) -> watchdog -> #3 (healthy).
    firstSocket!.write(encodeTextFrame({ type: 'disconnect', reason: 'refresh_requested' }))

    await vi.waitFor(() => {
      expect(harness.tunnelClosed[1]).toBe(true)
      expect(attempt2Closed).toBe(true)
      expect(thirdSocket).toBeDefined()
      expect(client.connected).toBe(true)
    }, { timeout: 5000 })

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[Slack] Socket handshake timed out after 150ms'))

    thirdSocket!.write(encodeTextFrame({
      envelope_id: 'env-recovered-1',
      type: 'events_api',
      accepts_response_payload: false,
      payload: { team_id: 'T1', api_app_id: 'A1', event: { type: 'message', text: 'hello after stall' } },
    }))
    await vi.waitFor(() => {
      expect(delivered).toHaveLength(1)
      expect(ackedEnvelopes).toContain('env-recovered-1')
    }, { timeout: 2000 })
    expect(delivered[0]).toMatchObject({ team_id: 'T1', event: { text: 'hello after stall' } })
  } finally {
    warnSpy.mockRestore()
    logSpy.mockRestore()
    await harness.cleanup(client)
  }
}, 10000)

it('completes stop() promptly without waiting 30s when peer ignores Close frames', async () => {
  let backendClosed = false
  const harness = await createProxyTestHarness((request, socket) => {
    completeUpgrade(request, socket)
    socket.write(encodeTextFrame({ type: 'hello', num_connections: 1 }))
    // Ignore incoming WebSocket Close frames completely (consume & drop), closing backend once client tears down.
    socket.resume()
    socket.once('end', () => socket.destroy())
    socket.once('close', () => { backendClosed = true })
  })
  const client = new SlackClient('xoxb-fixture', 'xapp-fixture')
  try {
    await client.start(async () => {})
    expect(client.connected).toBe(true)
    const stoppedAt = Date.now()
    await client.stop()
    expect(Date.now() - stoppedAt).toBeLessThan(1500)
    expect(client.connected).toBe(false)
    await vi.waitFor(() => {
      expect(harness.tunnelClosed[0]).toBe(true)
      expect(backendClosed).toBe(true)
    }, { timeout: 1000 })
  } finally {
    await harness.cleanup(client)
  }
}, 10000)
