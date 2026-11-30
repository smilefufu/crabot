import { describe, expect, it, vi } from 'vitest'
import { PassThrough, Writable } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { ManagedMcpTransport } from '../src/agent/managed-mcp-transport.js'
import { McpConnector } from '../src/agent/mcp-connector.js'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function create(options: { stdin?: Writable; assertCurrent?: () => void | Promise<void>; max?: number; pending?: number; close?: () => Promise<void> } = {}) {
  const stdin = options.stdin ?? new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  const close = vi.fn(options.close ?? (async () => { stdin.destroy(); stdout.destroy(); stderr.destroy() }))
  const transport = new ManagedMcpTransport({ stdin, stdout, stderr, close, assertCurrent: options.assertCurrent ?? (() => {}) },
    { max_message_bytes: options.max ?? 1024, max_pending_write_bytes: options.pending ?? 4096 })
  return { stdin, stdout, stderr, close, transport }
}

const notification = { jsonrpc: '2.0', method: 'notifications/test' } as const

describe('managed MCP byte transport', () => {
  it('runs a real MCP client/server with parallel calls and cancellation without closing siblings', async () => {
    const { stdin, stdout, transport, close } = create()
    const server = new Server({ name: 'finite-fixture', version: '1' }, { capabilities: { tools: {} } })
    const running = new Map<string, (value: any) => void>()
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
    server.setRequestHandler(CallToolRequestSchema, (request, extra) => new Promise(resolve => {
      const name = request.params.name
      running.set(name, resolve)
      if (name === 'cooperative') extra.signal.addEventListener('abort', () => running.delete(name), { once: true })
    }))
    const client = new Client({ name: 'managed-client', version: '1' })
    try {
      await server.connect(new StdioServerTransport(stdin as PassThrough, stdout))
      await client.connect(transport)
      const abort = new AbortController()
      const first = client.callTool({ name: 'cooperative' }, undefined, { signal: abort.signal }).then(() => 'resolved', () => 'cancelled')
      const second = client.callTool({ name: 'sibling' })
      await vi.waitFor(() => expect(running.size).toBe(2))
      abort.abort()
      expect(await first).toBe('cancelled')
      running.get('sibling')!({ content: [{ type: 'text', text: '兄弟完成' }] })
      expect((await second).content).toEqual([{ type: 'text', text: '兄弟完成' }])
      expect(close).not.toHaveBeenCalled()
      const unknownAbort = new AbortController()
      const unknown = client.callTool({ name: 'uncooperative' }, undefined, { signal: unknownAbort.signal }).catch(() => 'cancelled')
      await vi.waitFor(() => expect(running.has('uncooperative')).toBe(true))
      unknownAbort.abort()
      expect(await unknown).toBe('cancelled')
      expect(running.has('uncooperative')).toBe(true)
      expect(await client.listTools()).toEqual({ tools: [] })
      expect(close).not.toHaveBeenCalled()
      running.get('uncooperative')!({ content: [] })
    } finally { await client.close(); await server.close() }
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('preserves split UTF-8 and multiple JSON-RPC frames while keeping stderr separate', async () => {
    const { transport, stdout, stderr } = create()
    const message = { jsonrpc: '2.0', id: 1, result: { text: '中文结果' } }
    const seen = vi.fn(), errors = vi.fn(), diagnostic = vi.fn()
    transport.onmessage = seen; transport.onerror = errors; transport.stderr.on('data', diagnostic)
    await transport.start()
    const bytes = Buffer.from(JSON.stringify(message)+'\r\n'+JSON.stringify(notification)+'\n')
    for (const byte of bytes) stdout.write(Buffer.from([byte]))
    stderr.write('not a protocol frame')
    expect(seen.mock.calls.map(([item]) => item)).toEqual([message, notification])
    expect(diagnostic).toHaveBeenCalledTimes(1)
    expect(errors).not.toHaveBeenCalled()
    await transport.close()
  })

  it.each(['too-large', 'invalid-json', 'invalid-schema'])('bounds and redacts a bad incoming frame: %s', async mode => {
    const { transport, stdout, close } = create({ max: 128 })
    const errors = vi.fn(), seen = vi.fn()
    transport.onerror = errors; transport.onmessage = seen
    await transport.start()
    if (mode === 'too-large') {
      stdout.write('secret-content'.repeat(8));stdout.write('secret-content'.repeat(8))
    } else stdout.write(mode === 'invalid-json' ? '{secret-content}\n' : '{"secret-content":true}\n')
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(seen).not.toHaveBeenCalled()
    expect(errors).toHaveBeenCalledTimes(1)
    expect(errors.mock.calls[0][0].message).not.toContain('secret-content')
    await transport.close()
  })

  it('waits for actual write completion and caps queued bytes', async () => {
    let finish!: () => void
    const stdin = new Writable({ highWaterMark: 1, write(_data, _encoding, callback) { finish = callback } })
    const { transport } = create({ stdin, pending: 60 })
    await transport.start()
    let settled = false
    const write = transport.send(notification).then(() => { settled = true })
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    expect(settled).toBe(false)
    await expect(transport.send(notification)).rejects.toThrow('pending writes')
    finish();await write
    expect(settled).toBe(true)
    await transport.close()
  })

  it('counts callers waiting for identity verification and does not write after close', async () => {
    const gate = deferred(), written = vi.fn(), stdin = new Writable({ write(data, _encoding, done) { written(data);done() } })
    let verifying = false
    const { transport } = create({ stdin, pending: 60, assertCurrent: () => verifying ? gate.promise : undefined })
    await transport.start();verifying = true
    const write = transport.send(notification)
    const rejected = expect(write).rejects.toThrow('closed')
    await expect(transport.send(notification)).rejects.toThrow('pending writes')
    await transport.close();await rejected
    gate.resolve();await Promise.resolve();await Promise.resolve()
    expect(written).not.toHaveBeenCalled()
  })

  it('settles start when closed during asynchronous identity verification', async () => {
    const gate = deferred(), { transport, close, stdout } = create({ assertCurrent: () => gate.promise })
    const starting = transport.start(), rejected = expect(starting).rejects.toThrow('could not start')
    await transport.close();await rejected
    gate.resolve();await Promise.resolve();await Promise.resolve()
    expect(close).toHaveBeenCalledTimes(1)
    expect(stdout.listenerCount('data')).toBe(0)
    await expect(transport.start()).rejects.toThrow()
  })

  it('settles a stalled write on EOF and runs exact cleanup once', async () => {
    const stdin = new Writable({ write() {} })
    const { transport, stdout, close } = create({ stdin })
    const closed = vi.fn();transport.onclose = closed
    await transport.start()
    const sending = transport.send(notification), rejected = expect(sending).rejects.toThrow('closed')
    stdout.end();await rejected
    await Promise.all([transport.close(), transport.close()])
    expect(close).toHaveBeenCalledTimes(1)
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it('refuses sends from a stale runtime without exposing the verifier error or writing bytes', async () => {
    let current = true
    const { transport, stdin } = create({ assertCurrent: () => { if (!current) throw new Error('secret-verifier-content') } })
    const seen = vi.fn();stdin.on('data', seen)
    await transport.start();current = false
    await expect(transport.send(notification)).rejects.toThrow('runtime could not be verified')
    expect(seen).not.toHaveBeenCalled()
    await transport.close()
  })

  it('rejects oversized outgoing messages without closing the service or consuming the next send budget', async () => {
    const { transport, stdin, close } = create({ max: 128, pending: 256 })
    const seen = vi.fn();stdin.on('data', seen)
    await transport.start()
    await expect(transport.send({ ...notification, params: { data: 'x'.repeat(150) } })).rejects.toThrow('message exceeds')
    await transport.send(notification)
    expect(seen).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    await transport.close()
  })

  it('handles early channel errors without forwarding raw diagnostic content', async () => {
    const { transport, stdin, close } = create()
    const errors = vi.fn();transport.onerror = errors
    stdin.emit('error', new Error('secret-stream-content'))
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    expect(errors.mock.calls.every(([error]) => !error.message.includes('secret-stream-content'))).toBe(true)
    await expect(transport.start()).rejects.toThrow()
  })

  it('preserves a cleanup failure rather than treating connection closure as confirmed resource release', async () => {
    const { transport, close } = create({ close: async () => { throw new Error('not-confirmed') } })
    const closing = transport.close()
    await expect(closing).rejects.toThrow('cleanup could not be confirmed')
    expect(transport.close()).toBe(closing)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('contains the SDK handshake cleanup rejection without claiming the original channel stopped', async () => {
    let checks = 0
    const { transport, close } = create({
      assertCurrent: () => { if (++checks > 1) throw new Error('fixture initialize verification failed') },
      close: async () => { throw new Error('fixture stop unconfirmed') },
    })
    const { transport: healthy, stdin: request, stdout: response } = create()
    const server = new Server({ name: 'healthy-fixture', version: '1' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
    const connector = new McpConnector(async config => config.name === 'healthy' ? healthy : transport)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await server.connect(new StdioServerTransport(request as PassThrough, response))
      await connector.connectAll([{ name: 'failed', command: 'fixture' }, { name: 'healthy', command: 'fixture' }])
      expect(connector.getClient('failed')).toBeUndefined()
      await expect(connector.getClient('healthy')?.listTools()).resolves.toEqual({ tools: [] })
      await expect(transport.close()).rejects.toThrow('cleanup could not be confirmed')
      expect(close).toHaveBeenCalledTimes(1)
      expect(log.mock.calls.flat().join(' ')).not.toContain('fixture stop unconfirmed')
    } finally {
      await connector.disconnectAll()
      await server.close()
      log.mockRestore()
    }
  })

  it.each([0, -1, Infinity, NaN, .5, Number.MAX_SAFE_INTEGER+1])('requires finite transport limits: %s', value => {
    expect(() => create({ max: value })).toThrow()
    expect(() => create({ pending: value })).toThrow()
  })
})
