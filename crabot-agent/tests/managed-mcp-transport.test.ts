import { describe, expect, it, vi } from 'vitest'
import { PassThrough, Writable } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { ManagedMcpTransport } from '../src/agent/managed-mcp-transport.js'
import { managedMcpParallelRead } from '../src/agent/managed-mcp-calls.js'
import { McpConnector } from '../src/agent/mcp-connector.js'
import { partitionToolCalls } from '../src/engine/tool-framework.js'

function deferred<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function create(options: { stdin?: Writable; assertCurrent?: () => void | Promise<void>; max?: number; pending?: number; close?: () => Promise<void>; callConcurrency?: 1 | 2 } = {}) {
  const stdin = options.stdin ?? new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  const close = vi.fn(options.close ?? (async () => { stdin.destroy(); stdout.destroy(); stderr.destroy() }))
  const transport = new ManagedMcpTransport({ stdin, stdout, stderr, close, assertCurrent: options.assertCurrent ?? (() => {}) },
    { max_message_bytes: options.max ?? 1024, max_pending_write_bytes: options.pending ?? 4096, call_concurrency: options.callConcurrency ?? 1 })
  return { stdin, stdout, stderr, close, transport }
}

const notification = { jsonrpc: '2.0', method: 'notifications/test' } as const

describe('managed MCP byte transport', () => {
  it.each([true, false])('pauses only the original service after dispatched cancellation, cooperative=%s', async cooperative => {
    const { stdin, stdout, transport, close } = create({ callConcurrency: 2 })
    const server = new Server({ name: 'finite-fixture', version: '1' }, { capabilities: { tools: {} } })
    const running = new Map<string, (value: any) => void>()
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
    server.setRequestHandler(CallToolRequestSchema, (request, extra) => new Promise(resolve => {
      const id = String(request.params.arguments?.id)
      running.set(id, resolve)
      if (id === 'first' && cooperative) extra.signal.addEventListener('abort', () => running.delete(id), { once: true })
    }))
    const client = new Client({ name: 'managed-client', version: '1' })
    const invoke = (id: string, controller = new AbortController()) => transport.runToolCall('document_symbols', controller, () => {},
      () => client.callTool({ name: 'document_symbols', arguments: { id } }, undefined, { signal: controller.signal }))
    try {
      await server.connect(new StdioServerTransport(stdin as PassThrough, stdout))
      await client.connect(transport)
      const abort = new AbortController()
      const first = invoke('first', abort)
      const second = invoke('sibling')
      await vi.waitFor(() => expect(running.size).toBe(2))
      const unknown = expect(first).rejects.toHaveProperty('code', 'outcome_unknown')
      abort.abort()
      await unknown
      await vi.waitFor(() => expect(running.has('first')).toBe(!cooperative))
      running.get('first')?.({ content: [{ type: 'text', text: '迟到响应' }] })
      running.get('sibling')!({ content: [{ type: 'text', text: '兄弟完成' }] })
      expect((await second).content).toEqual([{ type: 'text', text: '兄弟完成' }])
      await expect(invoke('must-not-send')).rejects.toHaveProperty('code', 'outcome_unknown')
      expect(running.has('must-not-send')).toBe(false)
      expect(transport.pausedCalls).toMatch(/MCP_CALL_OUTCOME_UNKNOWN/)
      expect(await client.listTools()).toEqual({ tools: [] })
      expect(close).not.toHaveBeenCalled()
    } finally { await client.close(); await server.close() }
    expect(close).toHaveBeenCalledTimes(1)
  })

  it.each([1, 2] as const)('applies the original connection grant of %i before SDK dispatch', async callConcurrency => {
    const { stdin, stdout, transport } = create({ callConcurrency })
    expect(transport.allowsParallelRead('git_log')).toBe(false)
    const server = new Server({ name: 'managed-test', version: '1' }, { capabilities: { tools: {} } })
    const running = new Map<string, () => void>()
    const seen: string[] = []
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ['document_symbols', 'get_diagnostics'].map(name => ({
      name, inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    })) }))
    server.setRequestHandler(CallToolRequestSchema, request => new Promise(resolve => {
      const id = String(request.params.arguments?.id)
      seen.push(id)
      running.set(id, () => resolve({ content: [{ type: 'text', text: id }] }))
    }))
    const connector = new McpConnector(async () => transport)
    try {
      await server.connect(new StdioServerTransport(stdin as PassThrough, stdout))
      await connector.connectAll([{ name: 'lsp', command: 'node' }])
      const tools = connector.getAllTools(), symbols = tools.find(tool => tool.name === 'mcp__lsp__document_symbols')!
      const diagnostics = tools.find(tool => tool.name === 'mcp__lsp__get_diagnostics')!
      expect(managedMcpParallelRead in symbols).toBe(callConcurrency === 2)
      expect(managedMcpParallelRead in diagnostics).toBe(false)
      const blocks = [symbols, symbols, diagnostics].map((tool, index) => ({
        type: 'tool_use' as const, id: String(index), name: tool.name, input: {},
      }))
      expect(partitionToolCalls(blocks, tools).map(batch => [batch.parallel, batch.blocks.length]))
        .toEqual(callConcurrency === 2 ? [[true, 2], [false, 1]] : [[false, 1], [false, 1], [false, 1]])
      const stop = new AbortController()
      const first = symbols.call({ id: 'first' })
      await vi.waitFor(() => expect(seen).toEqual(['first']))
      const second = symbols.call({ id: 'second' })
      const exclusive = diagnostics.call({ id: 'exclusive' })
      const cancelled = symbols.call({ id: 'must-not-send' }, { abortSignal: stop.signal })
      stop.abort()
      expect(await cancelled).toMatchObject({ isError: true, traceMetadata: { mcp_status: 'cancelled' } })
      if (callConcurrency === 2) {
        await vi.waitFor(() => expect(seen).toEqual(['first', 'second']))
        running.get('first')!()
      } else {
        expect(seen).toEqual(['first'])
        running.get('first')!()
        await vi.waitFor(() => expect(seen).toEqual(['first', 'second']))
      }
      expect(await first).toMatchObject({ output: 'first', isError: false })
      expect(seen).toEqual(['first', 'second'])
      running.get('second')!()
      expect(await second).toMatchObject({ output: 'second', isError: false })
      await vi.waitFor(() => expect(seen).toEqual(['first', 'second', 'exclusive']))
      running.get('exclusive')!()
      expect(await exclusive).toMatchObject({ output: 'exclusive', isError: false })
    } finally { await connector.disconnectAll(); await server.close() }
  })

  it('publishes only the actual managed service that needs a reconnect', async () => {
    const { stdin, stdout, transport, close } = create()
    const server = new Server({ name: 'uncertain-catalog', version: '1' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'document_symbols', inputSchema: { type: 'object' } }] }))
    const entered = deferred()
    const done = deferred<{ content: Array<{ type: 'text'; text: string }> }>()
    server.setRequestHandler(CallToolRequestSchema, () => { entered.resolve();return done.promise })
    const connector = new McpConnector(async () => transport)
    try {
      await server.connect(new StdioServerTransport(stdin as PassThrough, stdout))
      await connector.connectAll([{ name: 'lsp', command: 'node' }])
      expect(connector.getPausedCallServerNames()).toEqual([])
      const controller = new AbortController()
      const output = connector.getAllTools()[0].call({}, { abortSignal: controller.signal })
      await entered.promise
      controller.abort()
      expect(await output).toMatchObject({ isError: true, traceMetadata: { mcp_status: 'outcome_unknown' } })
      expect(connector.getPausedCallServerNames()).toEqual(['lsp'])
      expect(connector.getServerStatuses()[0].last_error).toContain('MCP_CALL_OUTCOME_UNKNOWN')
      expect(close).not.toHaveBeenCalled()
    } finally {
      done.resolve({ content: [] })
      await connector.disconnectAll()
      await server.close()
    }
  })

  it('refuses a full waiting list and times out without asking the SDK to send', async () => {
    vi.useFakeTimers()
    const { transport } = create()
    const hold = deferred()
    const queued = vi.fn(async () => {})
    const start = (invoke: () => Promise<void>) => transport.runToolCall('document_symbols', new AbortController(), () => {}, invoke)
    try {
      const active = start(() => hold.promise)
      const waiting = Array.from({ length: 8 }, () => start(queued).catch(error => error.code))
      await expect(start(queued)).rejects.toHaveProperty('code', 'capacity_wait')
      await vi.advanceTimersByTimeAsync(5000)
      expect(await Promise.all(waiting)).toEqual(Array(8).fill('capacity_wait'))
      hold.resolve()
      await active
      expect(queued).not.toHaveBeenCalled()
    } finally { hold.resolve();await transport.close();vi.useRealTimers() }
  })

  it('rechecks the original tool after transport verification waits and allows a new call', async () => {
    const verification = deferred()
    let blocked = false, valid = true
    const { stdin, stdout, transport } = create({ assertCurrent: () => blocked ? verification.promise : undefined })
    const server = new Server({ name: 'delayed-verify', version: '1' }, { capabilities: { tools: {} } })
    const seen = vi.fn(async () => ({ content: [{ type: 'text' as const, text: '新调用' }] }))
    server.setRequestHandler(CallToolRequestSchema, seen)
    const client = new Client({ name: 'delayed-client', version: '1' })
    const invoke = (guard: () => void) => {
      const abort = new AbortController()
      return transport.runToolCall('document_symbols', abort, guard,
        () => client.callTool({ name: 'document_symbols' }, undefined, { signal: abort.signal }))
    }
    try {
      await server.connect(new StdioServerTransport(stdin as PassThrough, stdout))
      await client.connect(transport)
      blocked = true
      const checked = vi.fn(() => { if (!valid) throw new Error('stale tool') })
      const writing = invoke(checked)
      const rejected = expect(writing).rejects.toThrow('stale tool')
      await vi.waitFor(() => expect(checked).toHaveBeenCalledTimes(2))
      valid = false
      blocked = false
      verification.resolve()
      await rejected
      expect(seen).not.toHaveBeenCalled()
      expect(transport.pausedCalls).toBeUndefined()
      expect((await invoke(() => {})).content).toEqual([{ type: 'text', text: '新调用' }])
      expect(seen).toHaveBeenCalledOnce()
    } finally { verification.resolve();await client.close();await server.close() }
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
