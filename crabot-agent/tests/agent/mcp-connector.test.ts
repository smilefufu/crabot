import { describe, it, expect, vi, beforeEach } from 'vitest'
import { McpConnector } from '../../src/agent/mcp-connector.js'
import * as protection from '../../src/engine/execution-protection.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ComputerUseOwner } from '../../src/agent/computer-use-owner.js'
import type { MCPServerConfig, ResolvedPermissions } from '../../src/types.js'
import { buildManagerToolFace } from '../../src/manager/tools/tool-face.js'
import { createManagerToolFaceState } from '../../src/manager/tools/tool-catalog.js'
import { createCrabMemoryServer } from '../../src/mcp/crab-memory.js'
import { runEngine } from '../../src/engine/query-loop.js'
import type { EngineTurnEvent, LLMAdapter } from '../../src/engine/index.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'

// Stub MCP Client to avoid actual server processes
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: vi.fn().mockImplementation(() => ({
    connect: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    listTools: vi.fn().mockResolvedValue({
      tools: [{ name: 'echo', description: 'Echo input', inputSchema: { type: 'object', properties: {} } }],
    }),
    callTool: vi.fn(),
  })),
}))
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: vi.fn(),
}))
vi.mock('@modelcontextprotocol/sdk/client/sse.js', () => ({ SSEClientTransport: vi.fn() }))
vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => ({ StreamableHTTPClientTransport: vi.fn() }))

const cfgA: MCPServerConfig = { name: 'A', transport: 'stdio', command: 'echo' }
const cfgB: MCPServerConfig = { name: 'B', transport: 'stdio', command: 'echo' }
const cfgC: MCPServerConfig = { name: 'C', transport: 'stdio', command: 'echo' }
const ownedStdio = async () => ({ start: async () => {}, send: async () => {}, close: async () => {} })

describe('McpConnector host network admission', () => {
  const remote = { name: 'remote', url: 'http://127.0.0.1:1/mcp' }

  it('refuses direct HTTP and SSE during startup and replacement while stdio remains available', async () => {
    const gate = vi.spyOn(protection, 'assertHostExecutionAllowed').mockImplementation(() => { throw new Error('host capability unavailable') })
    const connector = new McpConnector(ownedStdio)
    const configs: MCPServerConfig[] = [cfgA, remote, { ...remote, name: 'events', transport: 'sse' }]
    try {
      await connector.connectAll(configs)
      expect(connector.getAllTools().map(tool => tool.name)).toEqual(['mcp__A__echo'])
      await connector.reconnect(configs)
      expect(connector.getAllTools().map(tool => tool.name)).toEqual(['mcp__A__echo'])
      expect(StreamableHTTPClientTransport).not.toHaveBeenCalled()
      expect(SSEClientTransport).not.toHaveBeenCalled()
    } finally {
      await connector.disconnectAll()
      gate.mockRestore()
    }
  })

  it('rechecks authorization before an established transport makes its next HTTP request', async () => {
    const gate = vi.spyOn(protection, 'assertHostExecutionAllowed').mockImplementation(() => {})
    const connector = new McpConnector(ownedStdio)
    try {
      await connector.connectAll([remote, { ...remote, name: 'events', transport: 'sse' }])
      expect(connector.count).toBe(2)
      gate.mockImplementation(() => { throw new Error('release changed') })
      for (const transport of [StreamableHTTPClientTransport, SSEClientTransport]) {
        const fetch = vi.mocked(transport).mock.calls.at(-1)?.[1]?.fetch
        expect(fetch).toBeTypeOf('function')
        await expect(Promise.resolve().then(() => fetch!(new URL(remote.url)))).rejects.toThrow('release changed')
      }
    } finally {
      await connector.disconnectAll()
      gate.mockRestore()
      vi.clearAllMocks()
    }
  })
})

describe('McpConnector.reconnect', () => {
  let connector: McpConnector

  beforeEach(() => {
    vi.clearAllMocks()
    connector = new McpConnector(ownedStdio)
  })

  it('keeps an admitted Git call and current tool snapshot when a new network server is refused', async () => {
    const open = vi.fn(ownedStdio)
    const live = new McpConnector(open)
    const git = { ...cfgA, name: 'git' }
    const gate = vi.spyOn(protection, 'assertHostExecutionAllowed')
      .mockImplementation(() => { throw new Error('host capability unavailable') })
    let complete: ((result: unknown) => void) | undefined
    try {
      await live.connectAll([git])
      const original = live.getClient('git') as any
      const status = live.getServerStatuses().find(item => item.name === 'git')
      original.callTool.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
      const pending = live.getAllTools()[0].call({})
      const candidate = await live.prepareReplacement([git, { name: 'unqualified', url: 'http://127.0.0.1:1/mcp' }])
      await live.replaceWith(candidate)
      expect(open).toHaveBeenCalledOnce()
      expect(original.listTools).toHaveBeenCalledOnce()
      expect(live.getClient('git')).toBe(original)
      expect(original.close).not.toHaveBeenCalled()
      expect(live.getServerStatuses()).toContainEqual(expect.objectContaining({
        name: 'git', status: 'connected', last_connected_at: status?.last_connected_at,
      }))
      expect(live.getServerStatuses()).toContainEqual(expect.objectContaining({
        name: 'unqualified', status: 'error', tool_count: 0,
      }))
      expect(complete).toBeTypeOf('function')
      complete!({ content: [{ type: 'text', text: 'original call kept running' }] })
      await expect(pending).resolves.toMatchObject({ output: 'original call kept running' })
      original.callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'same connection after update' }] })
      await expect(live.getAllTools()[0].call({})).resolves.toMatchObject({ output: 'same connection after update' })
    } finally {
      complete?.({ content: [] })
      gate.mockRestore()
      await live.disconnectAll()
    }
  })

  it('does not reopen a removed service when explicit reconnect crosses a config replacement', async () => {
    const open = vi.fn(ownedStdio)
    const live = new McpConnector(open)
    await live.connectAll([cfgA])
    const original = live.getClient('A') as any
    let finish!: () => void
    original.close.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    const reconnect = live.reconnectOne(cfgA)
    void reconnect.catch(() => {})
    try {
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      await live.replaceWith(await live.prepareReplacement([cfgB]))
      finish()
      await expect(reconnect).rejects.toThrow('MCP_CATALOG_CHANGED')
      expect(live.getClient('A')).toBeUndefined()
      expect(live.getClient('B')).toBeDefined()
      expect(open).toHaveBeenCalledTimes(2)
    } finally {
      finish?.()
      await live.disconnectAll()
    }
  })

  it('discards only the new candidate clients and fails if a borrowed connection closed before adoption', async () => {
    await connector.connectAll([cfgA])
    const original = connector.getClient('A') as any
    const discarded = await connector.prepareReplacement([cfgA, cfgB])
    const firstNew = discarded.getClient('B') as any
    await discarded.disconnectAll()
    expect(firstNew.close).toHaveBeenCalledOnce()
    expect(original.close).not.toHaveBeenCalled()
    expect(connector.getClient('A')).toBe(original)
    await expect(connector.replaceWith(discarded)).rejects.toThrow('MCP_CATALOG_CHANGED')

    const stale = await connector.prepareReplacement([cfgA, cfgC])
    const secondNew = stale.getClient('C') as any
    await connector.disconnectAll()
    await expect(connector.replaceWith(stale)).rejects.toThrow()
    expect(original.close).toHaveBeenCalledOnce()
    expect(secondNew.close).toHaveBeenCalledOnce()
    expect(connector.count).toBe(0)
  })

  it('omits a closed borrowed server without closing its healthy sibling or adopting stale tools', async () => {
    await connector.connectAll([cfgA, cfgB])
    const originalA = connector.getClient('A') as any
    const originalB = connector.getClient('B') as any
    const candidate = await connector.prepareReplacement([cfgA, cfgB, cfgC])
    originalA.onclose()
    await connector.replaceWith(candidate)
    expect(connector.getClient('B')).toBe(originalB)
    expect(originalB.close).not.toHaveBeenCalled()
    expect(connector.getClient('A')).toBeUndefined()
    expect(connector.getAllTools().map(tool => tool.name)).toEqual(['mcp__B__echo', 'mcp__C__echo'])
    await connector.disconnectAll()
  })

  it('opens a new connection and retires the old one when the authenticated configuration changes', async () => {
    const open = vi.fn(ownedStdio)
    const live = new McpConnector(open)
    await live.connectAll([{ ...cfgA, env: { TOKEN: 'fixture-original' } }])
    const original = live.getClient('A') as any
    await live.replaceWith(await live.prepareReplacement([{ ...cfgA, env: { TOKEN: 'fixture-replacement' } }]))
    expect(open).toHaveBeenCalledTimes(2)
    expect(live.getClient('A')).not.toBe(original)
    expect(original.close).toHaveBeenCalledOnce()
    await live.disconnectAll()
  })

  it('keeps the original client when its trusted catalog changes during candidate preparation', async () => {
    await connector.connectAll([cfgA])
    const original = connector.getClient('A') as any
    const candidate = await connector.prepareReplacement([cfgA, cfgB])
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const onChanged = vi.mocked(Client).mock.calls[0][1]?.listChanged?.tools?.onChanged
    expect(onChanged).toBeTypeOf('function')
    original.listTools.mockResolvedValue({
      tools: [{ name: 'new-tool', inputSchema: { type: 'object' } }],
    })
    onChanged!(null, [])
    await vi.waitFor(() => expect(connector.getToolDefinitionDigest('mcp__A__new-tool')).toBeDefined())
    await connector.replaceWith(candidate)
    expect(connector.getClient('A')).toBe(original)
    expect(original.close).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(connector.getAllTools().map(tool => tool.name)).toEqual(['mcp__A__new-tool', 'mcp__B__echo']))
    await connector.disconnectAll()
  })

  it('adds only the owned desktop bridge and retains other client processes and in-flight calls', async () => {
    await connector.connectAll([cfgA])
    const other = connector.getClient('A') as any
    let completed!: (result: unknown) => void
    other.callTool.mockImplementation(() => new Promise(resolve => { completed = resolve }))
    const running = connector.getAllTools()[0].call({})
    while (!completed) await Promise.resolve()
    const owner = new ComputerUseOwner(() => {}, () => '/unused', async () => {})
    ;(owner as any).config = { name: 'computer-use', command: 'node', args: ['/fixture/crabot-mcp-tools/dist/computer-use/main.js', '--crabot-standard'] }
    ;(owner as any).endpoint = 'fixture'; (owner as any).child = { connected: true }
    const managed = owner.workerConfig('catalog', async method => method === 'list')!
    await connector.connectComputerUse(managed, () => true)
    expect(connector.getClient('A')).toBe(other)
    expect(other.close).not.toHaveBeenCalled()
    expect(connector.getAllTools().some(tool => tool.name === 'mcp__computer-use__echo')).toBe(true)
    completed({ content: [{ type: 'text', text: 'original-call-completed' }] })
    expect(await running).toMatchObject({ output: 'original-call-completed' })
    await connector.disconnectAll()
  })

  it('closes a desktop connection arriving after the owner was closed', async () => {
    const owner = new ComputerUseOwner(() => {}, () => '/unused', async () => {})
    ;(owner as any).config = { name: 'computer-use', command: 'node', args: ['/fixture/crabot-mcp-tools/dist/computer-use/main.js', '--crabot-standard'] }
    ;(owner as any).endpoint = 'fixture'; (owner as any).child = { connected: true }
    let current = true
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js') as any
    const close = vi.fn()
    Client.mockImplementationOnce(() => ({ connect: async () => { current = false }, close, listTools: vi.fn(), callTool: vi.fn() }))
    await connector.connectComputerUse(owner.workerConfig('catalog', async () => true)!, () => current)
    expect(close).toHaveBeenCalledTimes(1)
    expect(connector.getClient('computer-use')).toBeUndefined()
  })

  it('replaceWith preserves captured connector identity and its tool path uses candidate clients', async () => {
    const live = new McpConnector(ownedStdio)
    await live.connectAll([cfgA])
    const getTools = () => live.getAllTools()
    const candidate = await McpConnector.prepare([cfgB], ownedStdio)
    await live.replaceWith(candidate)
    expect(getTools().some((item) => item.name === 'mcp__A__echo')).toBe(false)
    const tool = getTools().find((item) => item.name === 'mcp__B__echo')!
    const client = live.getClient('B') as any
    client.callTool.mockResolvedValueOnce({ content: [{ type: 'text', text: 'from-candidate' }] })
    await expect(tool.call({ value: 'x' })).resolves.toMatchObject({ output: 'from-candidate' })
    expect(client.callTool).toHaveBeenCalledWith(
      { name: 'echo', arguments: { value: 'x' } },
      undefined,
      { signal: expect.any(AbortSignal), timeout: 120_000 },
    )
  })

  it('prepare 只发布各 server 的完整目录，失败 server 不抑制其它连接', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js') as any
    Client.mockImplementationOnce(() => ({
      connect: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined),
      listTools: vi.fn().mockRejectedValue(new Error('discovery failed')), callTool: vi.fn(),
    }))
    const candidate = await McpConnector.prepare([cfgA, cfgB], ownedStdio)
    expect(candidate.getAllTools().map((tool) => tool.name)).toEqual(['mcp__B__echo'])
    expect(candidate.count).toBe(2)
    await connector.replaceWith(candidate)
    expect(connector.count).toBe(2)
    expect(connector.getAllTools().map((tool) => tool.name)).toEqual(['mcp__B__echo'])
  })

  it('reconnect 成功路径：cachedTools 含新 server', async () => {
    await connector.connectAll([cfgA, cfgB])
    expect(connector.count).toBe(2)
    expect(connector.getAllTools().some(t => t.name === 'mcp__A__echo')).toBe(true)

    await connector.reconnect([cfgA, cfgB, cfgC])
    expect(connector.count).toBe(3)
    expect(connector.getAllTools().some(t => t.name === 'mcp__C__echo')).toBe(true)
  })

  it('reconnect 后 disconnectAll 清空（清理路径）', async () => {
    await connector.connectAll([cfgA])
    await connector.reconnect([cfgB])
    expect(connector.count).toBe(1)
    expect(connector.getAllTools().some(t => t.name === 'mcp__B__echo')).toBe(true)
    await connector.disconnectAll()
    expect(connector.count).toBe(0)
    expect(connector.getAllTools()).toEqual([])
  })

  it('reconnect 替换：旧 server 不再出现在 cachedTools', async () => {
    await connector.connectAll([cfgA, cfgB])
    await connector.reconnect([cfgC])
    expect(connector.count).toBe(1)
    expect(connector.getAllTools().some(t => t.name === 'mcp__A__echo')).toBe(false)
    expect(connector.getAllTools().some(t => t.name === 'mcp__B__echo')).toBe(false)
    expect(connector.getAllTools().some(t => t.name === 'mcp__C__echo')).toBe(true)
  })

  it('candidate prepare 失败时旧连接和旧工具仍可执行', async () => {
    await connector.connectAll([cfgA, cfgB])
    expect(connector.count).toBe(2)
    const oldToolNames = connector.getAllTools().map(t => t.name).sort()

    const oldClient = connector.getClient('A')!
    const spy = vi.spyOn(McpConnector, 'prepare').mockRejectedValueOnce(new Error('boom'))

    await expect(connector.reconnect([cfgC])).rejects.toThrow('boom')

    expect(connector.count).toBe(2)
    expect(connector.getAllTools().map(t => t.name).sort()).toEqual(oldToolNames)
    expect(connector.getClient('A')).toBeDefined()
    expect(connector.getClient('B')).toBeDefined()
    expect(oldClient.close).not.toHaveBeenCalled()
    vi.mocked(oldClient.callTool).mockResolvedValueOnce({ content: [{ type: 'text', text: 'still live' }] })
    await expect(connector.getAllTools()[0].call({}, {})).resolves.toMatchObject({ output: 'still live', isError: false })

    spy.mockRestore()
  })

  it('Manager 同一 Engine episode 消费同 schema 重连，旧响应拒绝执行，新轮使用新连接', async () => {
    await connector.connectAll([cfgA])
    const oldClient = connector.getClient('A')!
    const state = createManagerToolFaceState()
    const key = 'test::mcp-hot-reload' as never
    const tools = () => buildManagerToolFace({
      faceState: state, externalMcpTools: connector.getAllTools(), authorizeExternalMcpTool: async () => true,
      candidatePermissions: { tool_access: { mcp_skill: true }, cli_access: {} } as ResolvedPermissions,
      harness: {} as never, workerContext: () => ({ managerKey: key, reportTo: { channel_id: 'test', session_id: 'mcp-hot-reload' } }),
      messagingDeps: { rpcClient: { call: vi.fn() } as never, moduleId: 'test', getAdminPort: async () => 1, resolveChannelPort: async () => 2 },
      memoryServer: createCrabMemoryServer({ rpcClient: { callSensitive: vi.fn(), call: vi.fn() } as never, moduleId: 'test', getMemoryPort: async () => 3 }, { accessContext: { actor_kind: 'conversation', memory_enabled: true }, visibility: 'internal', scopes: [] }),
      callAdmin: vi.fn() as never, isSystemThread: false,
      workboard: { store: {} as never, managerKey: key },
      projectDocs: { ledger: {} as never, readWorkerContext: async () => undefined, managerKey: key },
    })
    let requests = 0
    let revision: string | undefined
    const turns: EngineTurnEvent[] = []
    const adapter: LLMAdapter = {
      async *stream(params) {
        requests++
        if (requests === 1) {
          revision = state.catalog!.catalogRevision
          yield* chunksFromContent([{ type: 'tool_use', id: 'load', name: 'load_tool_family', input: { family: 'mcp__A' } }], 'tool_use')
        } else if (requests === 2) {
          expect(params.tools.some(tool => tool.name === 'mcp__A__echo')).toBe(true)
          await connector.reconnect([cfgA])
          vi.mocked(connector.getClient('A')!.callTool).mockResolvedValue({ content: [{ type: 'text', text: 'current connection' }] })
          yield* chunksFromContent([{ type: 'tool_use', id: 'stale-response', name: 'mcp__A__echo', input: {} }], 'tool_use')
        } else if (requests === 3) {
          expect(state.catalog!.catalogRevision).toBe(revision)
          expect(params.tools.find(tool => tool.name === 'mcp__A__echo')!.traceMetadata?.connector_generation).toBe(connector.generation)
          yield* chunksFromContent([{ type: 'tool_use', id: 'current-response', name: 'mcp__A__echo', input: {} }], 'tool_use')
        } else yield* chunksFromContent([{ type: 'text', text: 'done' }], 'end_turn')
      },
      updateConfig() {},
    }
    const result = await runEngine({ prompt: 'echo', adapter, options: {
      model: 'test', systemPrompt: 'test', maxTurns: 4, tools, onTurn: turn => { turns.push(turn) },
    } })
    expect(result.outcome).toBe('completed')
    expect(turns[1].toolCalls[0]).toMatchObject({ output: expect.stringContaining('TOOL_CATALOG_CHANGED'), isError: true })
    expect(turns[2].toolCalls[0]).toMatchObject({ output: expect.stringContaining('current connection'), isError: false })
    expect(oldClient.callTool).not.toHaveBeenCalled()
    expect(connector.getClient('A')!.callTool).toHaveBeenCalledOnce()
    expect([...state.loadedNames]).toEqual(['mcp__A__echo'])
    await connector.disconnectAll()
  })

  it('同 schema 重连仍使旧定义失效，新定义使用 live generation', async () => {
    await connector.connectAll([cfgA])
    const original = connector.getAllTools()[0]
    await connector.reconnect([cfgA])
    const current = connector.getAllTools()[0]
    const client = connector.getClient('A')!
    vi.mocked(client.callTool).mockResolvedValue({ content: [{ type: 'text', text: 'current' }] })
    await expect(original.call({}, {})).resolves.toMatchObject({ output: 'TOOL_CATALOG_CHANGED', isError: true })
    expect(current.traceMetadata?.connector_generation).toBe(connector.generation)
    await expect(current.call({}, {})).resolves.toMatchObject({ output: 'current', isError: false })
    await connector.reconnect([cfgA])
    await expect(current.call({}, {})).resolves.toMatchObject({ output: 'TOOL_CATALOG_CHANGED', isError: true })
    expect(client.callTool).toHaveBeenCalledTimes(1)
  })
})

// 恢复 commit 8d2ac0a 之前已有的 smoke / error-logging 测试。
// 这些测试用 invalid config 触发 resolveTransport 阶段的同步错误，
// 不进入 Client.connect 路径，因此与上方 vi.mock 的 stub 互不影响。
describe('McpConnector — smoke / error logging', () => {
  let connector: McpConnector

  beforeEach(() => {
    connector = new McpConnector()
  })

  it('constructs without errors', () => {
    expect(connector).toBeInstanceOf(McpConnector)
    expect(connector.count).toBe(0)
  })

  it('connectAll with empty config does nothing', async () => {
    await connector.connectAll([])
    expect(connector.count).toBe(0)
  })

  it('disconnectAll with no connections does nothing', async () => {
    await connector.disconnectAll()
    expect(connector.count).toBe(0)
  })

  it('getAllTools returns empty when no connections', async () => {
    const tools = connector.getAllTools()
    expect(tools).toEqual([])
  })

  it('getClient returns undefined for unknown server', () => {
    expect(connector.getClient('nonexistent')).toBeUndefined()
  })

  it('connectAll logs errors for invalid configs without throwing', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await connector.connectAll([
      { name: 'bad-server' },
    ])

    expect(connector.count).toBe(0)
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to connect MCP server "bad-server"'),
    )

    consoleSpy.mockRestore()
  })

  it('connectAll logs errors for stdio without command', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await connector.connectAll([
      { name: 'no-cmd', transport: 'stdio' },
    ])

    expect(connector.count).toBe(0)
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('stdio needs command'),
    )

    consoleSpy.mockRestore()
  })

  it('connectAll logs errors for streamable-http without url', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await connector.connectAll([
      { name: 'no-url', transport: 'streamable-http' },
    ])

    expect(connector.count).toBe(0)
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('streamable-http needs url'),
    )

    consoleSpy.mockRestore()
  })

  it('connectAll logs errors for sse without url', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await connector.connectAll([
      { name: 'no-url-sse', transport: 'sse' },
    ])

    expect(connector.count).toBe(0)
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('sse needs url'),
    )

    consoleSpy.mockRestore()
  })
})
