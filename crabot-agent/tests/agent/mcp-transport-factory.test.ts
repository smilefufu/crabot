import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { McpConnector } from '../../src/agent/mcp-connector.js'
import type { MCPServerConfig } from '../../src/types.js'

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({ Client: vi.fn() }))
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({ StdioClientTransport: vi.fn() }))
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({ StreamableHTTPClientTransport: vi.fn() }))
vi.mock('@modelcontextprotocol/sdk/client/sse.js', () => ({ SSEClientTransport: vi.fn() }))

const connectors: McpConnector[] = []
const owned = () => ({ start: vi.fn(async () => {}), send: vi.fn(async () => {}), close: vi.fn(async () => {}) })
const config = (name = 'service'): MCPServerConfig => ({ name, command: 'private-command', args: ['private-arg'], env: { PRIVATE: 'private-config-secret' } })
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
const connector = (factory?: (config: MCPServerConfig, context: { signal: AbortSignal }) => Promise<Transport>) => {
  const value = new McpConnector(factory); connectors.push(value); return value
}
beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(StdioClientTransport).mockImplementation(() => owned() as never)
  vi.mocked(StreamableHTTPClientTransport).mockImplementation(() => owned() as never)
  vi.mocked(SSEClientTransport).mockImplementation(() => owned() as never)
  vi.mocked(Client).mockImplementation(() => {
    let transport: Transport | undefined
    return {
      connect: vi.fn(async (value: Transport) => { transport = value }),
      close: vi.fn(async () => { await transport?.close() }),
      listTools: vi.fn(async () => ({ tools: [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }] })),
      callTool: vi.fn(async () => ({ content: [{ type: 'text', text: 'ok' }] })),
    } as never
  })
})
afterEach(async () => {
  await Promise.all(connectors.splice(0).map(value => value.disconnectAll()))
  vi.restoreAllMocks()
})

describe('production MCP trusted stdio factory', () => {
  it('refuses stdio without a trusted factory instead of spawning a host process', async () => {
    const value = connector()
    await value.connectAll([config()])
    expect(value.count).toBe(0)
    expect(StdioClientTransport).not.toHaveBeenCalled()
    expect(Client).not.toHaveBeenCalled()
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('执行通道'))
  })

  it('does not let configuration or environment flags select a host fallback', async () => {
    const value = connector()
    await value.connectAll([{ ...config(), env: { CRABOT_SANDBOX: '0', CRABOT_MODE: 'user', CRABOT_EXECUTION_READY: '1' } }])
    expect(value.count).toBe(0)
    expect(StdioClientTransport).not.toHaveBeenCalled()
  })

  it('passes the original trusted config and preparation signal to the injected factory', async () => {
    const transport = owned()
    const factory = vi.fn(async (_config: MCPServerConfig, _context: { signal: AbortSignal }) => transport)
    const value = connector(factory), original = config()
    await value.connectAll([original])
    expect(factory).toHaveBeenCalledTimes(1)
    expect(factory).toHaveBeenCalledWith(original, { signal: expect.any(AbortSignal) })
    expect(factory.mock.calls[0][0]).toBe(original)
    expect(value.getClient('service')!.connect).toHaveBeenCalledWith(transport, { signal: factory.mock.calls[0][1].signal })
    expect(StdioClientTransport).not.toHaveBeenCalled()
  })

  it('redacts a failed factory without fallback and still prepares independent servers', async () => {
    const factory = vi.fn(async (value: MCPServerConfig) => {
      if (value.name === 'bad') throw new Error('private-backend-response-and-platform-key')
      return owned()
    })
    const candidate = await McpConnector.prepare([config('bad'), config('healthy')], factory); connectors.push(candidate)
    expect(candidate.count).toBe(1)
    expect(candidate.getClient('healthy')).toBeDefined()
    expect(StdioClientTransport).not.toHaveBeenCalled()
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('private-backend-response-and-platform-key')
  })

  it('redacts a failed stdio handshake and closes only the returned owned transport', async () => {
    const transport = owned(), value = connector(async () => transport)
    vi.mocked(Client).mockImplementationOnce(() => ({
      connect: vi.fn().mockRejectedValue(new Error('private-handshake-response-and-key')),
      close: vi.fn(async () => transport.close()),
    }) as never)
    await value.connectAll([config()])
    expect(value.count).toBe(0)
    expect(transport.close).toHaveBeenCalledTimes(1)
    expect(StdioClientTransport).not.toHaveBeenCalled()
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('private-handshake-response-and-key')
  })

  it('carries the same factory through reconnect and the detached candidate', async () => {
    const factory = vi.fn(async (_config: MCPServerConfig) => owned()), value = connector(factory)
    await value.connectAll([config('old')])
    const previous = value.getClient('old')!
    await value.reconnect([config('new')])
    expect(factory.mock.calls.map(([entry]) => entry.name)).toEqual(['old', 'new'])
    expect(previous.close).toHaveBeenCalledTimes(1)
    expect(value.getClient('new')).toBeDefined()
    expect(value.getClient('old')).toBeUndefined()
    expect(StdioClientTransport).not.toHaveBeenCalled()
  })

  it('creates only one transport for concurrent preparation of the same server', async () => {
    const gate = deferred<void>(), factory = vi.fn(async () => { await gate.promise; return owned() }), value = connector(factory)
    const first = value.connectAll([config()]), second = value.connectAll([config()])
    gate.resolve(); await Promise.all([first, second])
    expect(factory).toHaveBeenCalledTimes(1)
    expect(Client).toHaveBeenCalledTimes(1)
    expect(value.count).toBe(1)
  })

  it('does not let an old preparation finalizer erase a new preparation for the same server', async () => {
    const oldGate = deferred<Transport>(), nextGate = deferred<Transport>(), oldTransport = owned(), nextTransport = owned()
    let calls = 0
    const factory = vi.fn(async () => {
      calls++
      if (calls === 1) return oldGate.promise
      if (calls === 2) return nextGate.promise
      return owned()
    })
    const value = connector(factory), old = value.connectAll([config()])
    await value.disconnectAll()
    const next = value.connectAll([config()])
    oldGate.resolve(oldTransport); await old
    const sharedNext = value.connectAll([config()])
    nextGate.resolve(nextTransport); await Promise.all([next, sharedNext])
    expect(factory).toHaveBeenCalledTimes(2)
    expect(oldTransport.close).toHaveBeenCalledTimes(1)
    expect(Client).toHaveBeenCalledTimes(1)
    expect(value.count).toBe(1)
  })

  it('cancels discarded preparation and closes a late transport without a handshake', async () => {
    const gate = deferred<Transport>(), transport = owned()
    let signal: AbortSignal | undefined
    const value = connector(async (_config, context) => { signal = context.signal; return gate.promise })
    const pending = value.connectAll([config()])
    await value.disconnectAll()
    gate.resolve(transport); await pending
    expect(signal?.aborted).toBe(true)
    expect(transport.close).toHaveBeenCalledTimes(1)
    expect(Client).not.toHaveBeenCalled()
    expect(value.count).toBe(0)
    expect(StdioClientTransport).not.toHaveBeenCalled()
  })

  it('closes an old handshake arriving after disconnect without publishing its directory', async () => {
    const gate = deferred<void>(), transport = owned(), value = connector(async () => transport)
    let started = false
    const close = vi.fn(async () => { await transport.close() }), list = vi.fn(async () => ({ tools: [] }))
    vi.mocked(Client).mockImplementationOnce(() => ({
      connect: vi.fn(async () => { started = true; await gate.promise }), close, listTools: list,
    }) as never)
    const pending = value.connectAll([config()])
    await vi.waitFor(() => expect(started).toBe(true))
    await value.disconnectAll(); gate.resolve(); await pending
    expect(close).toHaveBeenCalledTimes(1)
    expect(list).not.toHaveBeenCalled()
    expect(value.count).toBe(0)
  })

  it('does not let an old pending connection overwrite a newly adopted candidate', async () => {
    const gate = deferred<Transport>(), transport = owned()
    const factory = vi.fn(async (entry: MCPServerConfig) => entry.name === 'pending' ? gate.promise : owned())
    const value = connector(factory)
    await value.connectAll([config('old')])
    const pending = value.connectAll([config('pending')])
    const candidate = await McpConnector.prepare([config('new')], factory); connectors.push(candidate)
    await value.replaceWith(candidate)
    gate.resolve(transport); await pending
    expect(value.getClient('new')).toBeDefined()
    expect(value.getClient('pending')).toBeUndefined()
    expect(transport.close).toHaveBeenCalledTimes(1)
    expect(value.count).toBe(1)
  })

  it('does not let discarded connectAll refresh the replacement catalog', async () => {
    const gate = deferred<Transport>(), factory = vi.fn(async (entry: MCPServerConfig) => entry.name === 'pending' ? gate.promise : owned())
    const value = connector(factory), pending = value.connectAll([config('pending')])
    const candidate = await McpConnector.prepare([config('new')], factory); connectors.push(candidate)
    await value.replaceWith(candidate)
    const generation = value.generation
    gate.resolve(owned()); await pending
    expect(value.generation).toBe(generation)
    expect(value.getAllTools().map(tool => tool.name)).toEqual(['mcp__new__echo'])
  })

  it('cancels reconnect preparation when the original live owner was disconnected', async () => {
    const gate = deferred<Transport>()
    let signal: AbortSignal | undefined
    const factory = vi.fn(async (_entry: MCPServerConfig, context: { signal: AbortSignal }) => { signal = context.signal; return gate.promise })
    const value = connector(factory), reconnecting = value.reconnect([config()])
    const rejected = expect(reconnecting).rejects.toThrow()
    await value.disconnectAll(); gate.resolve(owned()); await rejected
    expect(signal?.aborted).toBe(true)
    expect(value.count).toBe(0)
    expect(Client).not.toHaveBeenCalled()
  })

  it('does not start an already cancelled detached candidate', async () => {
    const factory = vi.fn(async () => owned()), abort = new AbortController(); abort.abort()
    await expect(McpConnector.prepare([config()], factory, abort.signal)).rejects.toThrow()
    expect(factory).not.toHaveBeenCalled()
    expect(Client).not.toHaveBeenCalled()
  })

  it('closes a cancelled detached candidate during discovery rather than publishing its late catalog', async () => {
    const gate = deferred<{ tools: [] }>(), abort = new AbortController(), close = vi.fn(async () => {})
    let discovering = false
    vi.mocked(Client).mockImplementationOnce(() => ({ connect: vi.fn(async () => {}), close,
      listTools: vi.fn(async () => { discovering = true; return gate.promise }) }) as never)
    const preparing = McpConnector.prepare([config()], async () => owned(), abort.signal)
    const rejected = expect(preparing).rejects.toThrow()
    await vi.waitFor(() => expect(discovering).toBe(true))
    abort.abort(); gate.resolve({ tools: [] }); await rejected
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('rejects an invalid factory result without inventing a transport', async () => {
    const value = connector(async () => undefined as never)
    await value.connectAll([config()])
    expect(value.count).toBe(0)
    expect(Client).not.toHaveBeenCalled()
    expect(StdioClientTransport).not.toHaveBeenCalled()
  })

  it('precisely closes an invalid partial factory result when it carries an owned cleanup handle', async () => {
    const partial = { close: vi.fn(async () => {}) }
    const value = connector(async () => partial as never)
    await value.connectAll([config()])
    expect(partial.close).toHaveBeenCalledTimes(1)
    expect(value.count).toBe(0)
    expect(Client).not.toHaveBeenCalled()
    expect(StdioClientTransport).not.toHaveBeenCalled()
  })

  it('retains HTTP/SSE construction without treating it as a stdio factory or sandbox proof', async () => {
    const value = connector()
    await value.connectAll([{ name: 'http', transport: 'streamable-http', url: 'https://mcp.invalid/' }, { name: 'sse', transport: 'sse', url: 'https://mcp.invalid/sse' }])
    expect(value.count).toBe(2)
    expect(StreamableHTTPClientTransport).toHaveBeenCalledTimes(1)
    expect(SSEClientTransport).toHaveBeenCalledTimes(1)
    expect(StdioClientTransport).not.toHaveBeenCalled()
  })
})
