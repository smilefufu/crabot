import { PassThrough } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { describe, expect, it, vi } from 'vitest'
import { createAgentMcpTransportFactory } from '../src/agent/managed-mcp-rpc.js'
import { ManagedMcpTransport } from '../src/agent/managed-mcp-transport.js'
import { McpConnector } from '../src/agent/mcp-connector.js'
import { authorizeTool, allowed, denied } from '../src/permissions/tool-authorization.js'
import { ExecutionAgentMcpRegistry } from '../../crabot-core/src/execution-agent-mcp-registry.js'
import { ExecutionAgentMcpBroker } from '../../crabot-core/src/execution-agent-mcp-broker.js'
import { beginAgentMcpDomain } from '../../crabot-core/src/execution-agent-mcp-factory.js'
import { ExecutionControlError } from '../../crabot-core/src/execution-control-protocol.js'
import type { connectExecutionControl } from '../../crabot-core/src/execution-control-client.js'
import type { ExecutionControlDomain, ExecutionControlOutputChunk } from '../../crabot-core/src/execution-control-types.js'
import type { AgentMcpRequest } from 'crabot-shared'

const tools = ['echo', 'large', 'document_symbols'].map(name => ({
  name,
  inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
}))
const fixedLsp = { name: 'lsp', transport: 'stdio', command: 'node', args: ['/fixed/release/crabot-mcp-tools/dist/lsp/main.js'] } as const

/** Actual SDK, Agent factory, Core broker/registry/factory/channel. Root/OS and authentication are explicit doubles. */
async function fixture(loseOpenReply = false, echo = async (text: string) => text, failFirstPreparation = false) {
  const input = new PassThrough(), output = new PassThrough(), owner = {}, rootOwner = { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) }
  const registry = new ExecutionAgentMcpRegistry(4), queue: Array<{ offset: number; stream: 'stdout' | 'stderr'; data: Buffer }> = []
  let end = 0, launch: unknown, record: ExecutionControlDomain | undefined
  const emit = (stream: 'stdout' | 'stderr', data: Buffer) => { expect(end + data.length).toBeLessThan(2 * 1024 * 1024);queue.push({ offset: end, stream, data });end += data.length }
  output.on('data', (data: Buffer) => emit('stdout', data))
  const server = new Server({ name: 'rpc-domain-fixture', version: '1' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }))
  server.setRequestHandler(CallToolRequestSchema, async r => ({
    content: [{
      type: 'text',
      text: r.params.name === 'large' ? 'x'.repeat(100000) : await echo(String(r.params.arguments?.text ?? '')),
    }],
  }))
  await server.connect(new StdioServerTransport(input, output))
  const creates = vi.fn(), stops = vi.fn()
  let cleanupPending = failFirstPreparation
  const connect = async (): Promise<Awaited<ReturnType<typeof connectExecutionControl>>> => {
    let closed = false
    return { close: () => { closed = true }, call: async command => {
      if (closed) throw new ExecutionControlError('SERVICE_UNAVAILABLE')
      if (command.method === 'get_status') return { owner: rootOwner, state: 'ready', reason_codes: [] }
      if (command.method === 'create_domain') {
        expect(command.profile_id).toBe('mcp-stdio-v1');expect(command.workspace_id).toBe('default');creates()
        record = { domain_id: 'c0000000-0000-4000-8000-000000000001', execution_id: command.execution_id,
          state: cleanupPending ? 'unknown' : 'ready', stop_requested: false, prior_runtime: false }
        if (cleanupPending) throw new ExecutionControlError('CAPACITY_WAIT')
        return { ...record }
      }
      if (command.method === 'get_domain' || command.method === 'inspect_execution') return record ? { ...record } : null
      if (command.method === 'stop_domain') {
        stops()
        record = { ...record!, state: cleanupPending ? 'unknown' : 'stopped', stop_requested: true }
        if (cleanupPending) throw new ExecutionControlError('OUTCOME_UNKNOWN')
        return { ...record }
      }
      if (command.method === 'write_input') {
        const bytes = Buffer.from(command.data_base64, 'base64')
        if (!launch) launch = JSON.parse(bytes.subarray(4).toString())
        else await new Promise<void>((resolve, reject) => input.write(bytes, error => error ? reject(error) : resolve()))
        return { accepted: true, input_sequence: command.input_sequence }
      }
      if (command.method === 'read_output') {
        let at = command.offset, remaining = command.max_bytes
        const chunks: ExecutionControlOutputChunk[] = []
        for (const q of queue) {
          if (q.offset + q.data.length <= at) continue
          const bytes = q.data.subarray(Math.max(0, at - q.offset), Math.max(0, at - q.offset) + remaining)
          if (bytes.length) { chunks.push({ offset: at, stream: q.stream, data_base64: bytes.toString('base64') });at += bytes.length;remaining -= bytes.length }
          if (!remaining) break
        }
        return { chunks, next_offset: at, eof: false, exit_code: null }
      }
      throw new Error('fixture command')
    } }
  }
  const broker = new ExecutionAgentMcpBroker(registry, (request, signal) => beginAgentMcpDomain('/fixed/release', connect, request, signal, rootOwner, { memory_bytes: 1024 ** 3, pids: 128 }), 4, 16)
  const requests: AgentMcpRequest[] = []
  const factory = createAgentMcpTransportFactory(async request => {
    requests.push(structuredClone(request))
    const result = await broker.call(owner, JSON.parse(JSON.stringify(request)), () => {})
    if (loseOpenReply && request.operation === 'open') throw new Error('RPC_TIMEOUT')
    return result
  })
  const client = new Client({ name: 'agent-rpc-fixture', version: '1' })
  const connectClient = async () => {
    const transport = await factory({ name: 'service', command: 'node', args: ['/fixed/release/server.js'] }, { signal: new AbortController().signal })
    await client.connect(transport)
  }
  const callTool = (name: string, args?: Record<string, unknown>) => {
    const transport = client.transport
    if (!(transport instanceof ManagedMcpTransport)) throw new Error('Expected original managed transport')
    const controller = new AbortController()
    return transport.runToolCall(name, controller, () => {}, () => client.callTool({ name, arguments: args },
      undefined, { timeout: 2000, signal: controller.signal }))
  }
  return { factory, callTool, connectClient, requests, registry, creates, stops, launch: () => launch,
    confirmOriginalStop: () => {
      expect(record).toMatchObject({ state: 'unknown', stop_requested: true })
      record = { ...record!, state: 'stopped' }
      cleanupPending = false
    },
    stderr: (data: Buffer) => emit('stderr', data),
    cleanup: async () => { await client.close().catch(() => {});registry.retireOwner(owner);await registry.drain();await server.close();input.destroy();output.destroy() } }
}

describe('Agent stdio through actual Core MCP wiring', () => {
  it('lists the standard LSP tools before any open and shares the first domain only for still authorized calls', async () => {
    const received = vi.fn(async (text: string) => text)
    const f = await fixture(false, received)
    let release!: () => void
    const whenOpen = new Promise<void>(resolve => { release = resolve })
    const factory = vi.fn(async (...args: Parameters<typeof f.factory>) => {
      await whenOpen
      return f.factory(...args)
    })
    const connector = new McpConnector(factory, () => tools)
    const config = { ...fixedLsp, args: [...fixedLsp.args] }
    try {
      await connector.replaceWith(await connector.prepareReplacement([config]))
      expect(connector.count).toBe(0)
      expect(connector.getServerStatuses()).toMatchObject([{ name: 'lsp', status: 'on_demand', tool_count: 3 }])
      const tool = connector.getAllTools().find(tool => tool.name === 'mcp__lsp__document_symbols')!
      expect(tool.isReadOnly).toBe(false)
      await expect(tool.call({}, {})).resolves.toMatchObject({ traceMetadata: { mcp_status: 'permission_changed' } })
      expect(factory).not.toHaveBeenCalled()
      let permission = true
      const authorization = { role: 'manager', entry: 'mcp_skill', available: () => true } as const
      const revocable = authorizeTool(tool, { ...authorization, check: async () => permission ? allowed : denied('PERMISSION_DENIED', 'revoked') })
      const retained = authorizeTool(tool, { ...authorization, check: async () => allowed })
      const first = revocable.call({ text: 'revoked' }, {})
      const second = retained.call({ text: 'still authorized' }, {})
      await vi.waitFor(() => expect(factory).toHaveBeenCalledOnce())
      permission = false
      release()
      await expect(first).resolves.toMatchObject({ traceMetadata: { mcp_status: 'permission_changed' } })
      await expect(second).resolves.toMatchObject({ output: 'still authorized', isError: false })
      expect(received.mock.calls).toEqual([['still authorized']])
      expect(f.creates).toHaveBeenCalledOnce()
      expect(connector.getAllTools().find(tool => tool.name === 'mcp__lsp__document_symbols')?.isReadOnly).toBe(true)
      expect(connector.getServerStatuses()).toMatchObject([{ name: 'lsp', status: 'connected', tool_count: 3 }])
      const lostAtDispatch = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
      await expect(tool.call({ text: 'expired in dispatch' }, { authorizeMcpCall: lostAtDispatch })).resolves.toMatchObject({
        isError: true, traceMetadata: { mcp_status: 'permission_changed' },
      })
      expect(lostAtDispatch).toHaveBeenCalledTimes(2)
      expect(received.mock.calls).toEqual([['still authorized']])
    } finally {
      release()
      await connector.disconnectAll()
      await f.cleanup()
    }
    expect(f.stops).toHaveBeenCalledOnce()
  }, 10_000)

  it('closes the original prepared domain without any business dispatch when the released catalogue differs', async () => {
    const received = vi.fn(async (text: string) => text)
    const f = await fixture(false, received)
    const connector = new McpConnector(f.factory, () => tools.slice(0, 1))
    try {
      await connector.connectAll([{ ...fixedLsp, args: [...fixedLsp.args] }])
      const tool = connector.getAllTools()[0]
      const authorization = { authorizeMcpCall: async () => true }
      await expect(tool.call({ text: 'must not dispatch' }, authorization)).resolves.toMatchObject({
        isError: true, traceMetadata: { mcp_status: 'catalog_changed' },
      })
      expect(connector.getAllTools()).toHaveLength(0)
      expect(f.creates).toHaveBeenCalledOnce()
      expect(f.stops).toHaveBeenCalledOnce()
      expect(f.registry.size).toBe(0)
      expect(received).not.toHaveBeenCalled()
    } finally {
      await connector.disconnectAll()
      await f.cleanup()
    }
  }, 10_000)

  it('runs the production Connector SDK discovery and concurrent calls without exposing Root capabilities', async () => {
    const received: string[] = []
    let releaseResponses!: () => void
    const canRespond = new Promise<void>(resolve => { releaseResponses = resolve })
    const f = await fixture(false, async text => {
      received.push(text)
      await canRespond
      return text
    })
    const connector = new McpConnector(f.factory)
    try {
      await connector.connectAll([{ name: 'lsp', command: 'node', args: ['/fixed/release/crabot-mcp-tools/dist/lsp/main.js'] }])
      expect(connector.count).toBe(1)
      const tool = connector.getAllTools().find(t => t.name === 'mcp__lsp__document_symbols')!
      const [first, second] = await Promise.all([
        tool.call({ text: 'one' }, {} as never),
        tool.call({ text: 'two' }, {} as never),
        vi.waitFor(() => expect([...received].sort()).toEqual(['one', 'two']), { timeout: 4_000 })
          .finally(releaseResponses),
      ])
      expect([first.output, second.output]).toEqual(['one', 'two'])
      expect(f.creates).toHaveBeenCalledOnce()
      expect(f.stops).not.toHaveBeenCalled()
      expect(f.launch()).toMatchObject({ argv: ['/opt/crabot-runtime/bin/node', '/opt/crabot-runtime/crabot-mcp-tools/dist/lsp/main.js'], cwd: '/workspace' })
      expect(f.requests.every(r => !('domain_id' in r) && !('owner' in r) && !('profile_id' in r))).toBe(true)
    } finally {
      releaseResponses()
      await connector.disconnectAll()
      await f.cleanup()
    }
    expect(f.stops).toHaveBeenCalledOnce()
    // Initialization, tool discovery, concurrent calls and cleanup observe the broker's real timer.
  }, 15_000)
  it('reconnects only the requested LSP MCP after Core confirms the previously unknown original stop', async () => {
    const f = await fixture(false, undefined, true)
    const connector = new McpConnector(f.factory, () => tools)
    const config = { ...fixedLsp, args: [...fixedLsp.args] }
    try {
      await connector.connectAll([config])
      expect(await connector.reconnectOne(config)).toMatchObject({
        status: 'error', last_error: expect.stringContaining('MCP_CLEANUP_OUTCOME_UNKNOWN'),
      })
      const authorization = { role: 'manager', entry: 'mcp_skill', available: () => true, check: async () => allowed } as const
      const lsp = () => authorizeTool(connector.getAllTools().find(tool => tool.name === 'mcp__lsp__document_symbols')!, authorization)
      expect(await lsp().call({ text: 'old-task' }, {})).toMatchObject({
        isError: true, traceMetadata: { mcp_status: 'cleanup_unknown' },
      })
      expect(await connector.reconnectOne(config)).toMatchObject({ status: 'error' })
      expect(f.creates).toHaveBeenCalledOnce()
      expect(f.stops).toHaveBeenCalledOnce()

      f.confirmOriginalStop()
      expect(await connector.reconnectOne(config)).toMatchObject({ name: 'lsp', status: 'connected' })
      expect(await lsp().call({ text: 'new-task' }, {})).toMatchObject({ output: 'new-task' })
      expect(f.creates).toHaveBeenCalledTimes(2)
      expect(f.stops).toHaveBeenCalledOnce()
      const openings = f.requests.filter(request => request.operation === 'open')
      expect(openings).toHaveLength(3)
      expect(openings[0]).not.toHaveProperty('require_idle')
      expect(openings.slice(1)).toEqual(Array(2).fill(expect.objectContaining({ require_idle: true })))
    } finally {
      await connector.disconnectAll()
      await f.cleanup()
    }
  }, 10_000)
  it('retains exact configuration identity across failed disable and restore so explicit recovery can reach Core', async () => {
    const f = await fixture(false, undefined, true)
    const connector = new McpConnector(f.factory, () => tools)
    const config = { ...fixedLsp, args: [...fixedLsp.args] }
    try {
      await connector.connectAll([config])
      expect(await connector.reconnectOne(config)).toMatchObject({ status: 'error' })
      await connector.replaceWith(await connector.prepareReplacement([]))
      await connector.replaceWith(await connector.prepareReplacement([config]))
      expect(connector.getAllTools()).toHaveLength(0)
      const openings = () => f.requests.filter(request => request.operation === 'open')
      const beforeChanged = openings().length
      expect(await connector.reconnectOne({ ...config, env: { DIFFERENT_CONFIG: '1' } })).toMatchObject({ status: 'error' })
      expect(openings()).toHaveLength(beforeChanged)
      expect(await connector.reconnectOne(config)).toMatchObject({ status: 'error' })
      expect(f.creates).toHaveBeenCalledOnce()
      expect(f.stops).toHaveBeenCalledOnce()
      f.confirmOriginalStop()
      expect(await connector.reconnectOne(config)).toMatchObject({ name: 'lsp', status: 'connected' })
      const authorization = { role: 'manager', entry: 'mcp_skill', available: () => true, check: async () => allowed } as const
      const lsp = authorizeTool(connector.getAllTools().find(tool => tool.name === 'mcp__lsp__document_symbols')!, authorization)
      expect(await lsp.call({ text: 'new-after-restored-config' }, {})).toMatchObject({ output: 'new-after-restored-config' })
      expect(f.creates).toHaveBeenCalledTimes(2)
      expect(f.stops).toHaveBeenCalledOnce()
      expect(openings().slice(1)).toEqual(Array(2).fill(expect.objectContaining({ require_idle: true })))
    } finally {
      await connector.disconnectAll()
      await f.cleanup()
    }
  }, 10_000)

  it('carries a bounded MCP result larger than one 64 KiB transport buffer', async () => {
    const f = await fixture()
    try {
      await f.connectClient()
      const result = await f.callTool('large')
      expect(result.content).toEqual([{ type: 'text', text: 'x'.repeat(100000) }])
      expect(f.requests.filter(r => r.operation === 'read').every(r => r.operation === 'read' && r.max_bytes <= 32768)).toBe(true)
    } finally { await f.cleanup() }
  })
  it('drains diagnostic stderr without printing it or starving MCP stdout', async () => {
    const f = await fixture()
    try {
      await f.connectClient();f.stderr(Buffer.alloc(96000, 120))
      const result = await f.callTool('echo', { text: 'not-starved' })
      expect(result.content).toEqual([{ type: 'text', text: 'not-starved' }]);expect(f.stops).not.toHaveBeenCalled()
    } finally { await f.cleanup() }
  })
  it('reports execution capacity when a sandbox cannot start the requested MCP service', async () => {
    const call = vi.fn(async (request: AgentMcpRequest) => {
      if (request.operation === 'open') throw new ExecutionControlError('CAPACITY_WAIT')
      expect(request.operation).toBe('cancel')
      return { cancelled: true as const }
    })
    const factory = createAgentMcpTransportFactory(call)
    await expect(factory({ name: 'service', command: 'node' }, { signal: new AbortController().signal })).rejects.toMatchObject({
      code: 'capacity_wait',
      message: expect.stringContaining('沙盒工作位'),
    })
    expect(call).toHaveBeenCalledTimes(2)
    const [[open], [cancel]] = call.mock.calls
    expect(open).toMatchObject({ operation: 'open' })
    expect(cancel).toMatchObject({ operation: 'cancel', preparation_id: open.operation === 'open' && open.preparation_id })
  })
  it('cancels an unclaimed original service when its open reply is lost', async () => {
    const f = await fixture(true)
    try {
      await expect(f.factory({ name: 'service', command: 'node' }, { signal: new AbortController().signal })).rejects.toThrow()
      await vi.waitFor(() => expect(f.registry.size).toBe(0))
      expect(f.creates).toHaveBeenCalledOnce();expect(f.stops).toHaveBeenCalledOnce()
    } finally { await f.cleanup() }
  })
})
