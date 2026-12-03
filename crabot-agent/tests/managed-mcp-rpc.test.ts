import { PassThrough } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { describe, expect, it, vi } from 'vitest'
import { createAgentMcpTransportFactory } from '../src/agent/managed-mcp-rpc.js'
import { ManagedMcpTransport } from '../src/agent/managed-mcp-transport.js'
import { McpConnector } from '../src/agent/mcp-connector.js'
import { ExecutionAgentMcpRegistry } from '../../crabot-core/src/execution-agent-mcp-registry.js'
import { ExecutionAgentMcpBroker } from '../../crabot-core/src/execution-agent-mcp-broker.js'
import { beginAgentMcpDomain } from '../../crabot-core/src/execution-agent-mcp-factory.js'
import { ExecutionControlError } from '../../crabot-core/src/execution-control-protocol.js'
import type { connectExecutionControl } from '../../crabot-core/src/execution-control-client.js'
import type { ExecutionControlDomain, ExecutionControlOutputChunk } from '../../crabot-core/src/execution-control-types.js'
import type { AgentMcpRequest } from 'crabot-shared'

/** Actual SDK, Agent factory, Core broker/registry/factory/channel. Root/OS and authentication are explicit doubles. */
async function fixture(loseOpenReply = false, echo = async (text: string) => text) {
  const input = new PassThrough(), output = new PassThrough(), owner = {}, rootOwner = { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) }
  const registry = new ExecutionAgentMcpRegistry(4), queue: Array<{ offset: number; stream: 'stdout' | 'stderr'; data: Buffer }> = []
  let end = 0, launch: unknown, record: ExecutionControlDomain | undefined
  const emit = (stream: 'stdout' | 'stderr', data: Buffer) => { expect(end + data.length).toBeLessThan(2 * 1024 * 1024);queue.push({ offset: end, stream, data });end += data.length }
  output.on('data', (data: Buffer) => emit('stdout', data))
  const server = new Server({ name: 'rpc-domain-fixture', version: '1' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: ['echo', 'large', 'git_log'].map(name => ({ name, inputSchema: { type: 'object', properties: { text: { type: 'string' } } } })) }))
  server.setRequestHandler(CallToolRequestSchema, async r => ({
    content: [{
      type: 'text',
      text: r.params.name === 'large' ? 'x'.repeat(100000) : await echo(String(r.params.arguments?.text ?? '')),
    }],
  }))
  await server.connect(new StdioServerTransport(input, output))
  const creates = vi.fn(), stops = vi.fn()
  const connect = async (): Promise<Awaited<ReturnType<typeof connectExecutionControl>>> => {
    let closed = false
    return { close: () => { closed = true }, call: async command => {
      if (closed) throw new ExecutionControlError('SERVICE_UNAVAILABLE')
      if (command.method === 'get_status') return { owner: rootOwner, state: 'ready', reason_codes: [] }
      if (command.method === 'create_domain') {
        expect(command.profile_id).toBe('mcp-stdio-v1');expect(command.workspace_id).toBe('default');creates()
        record = { domain_id: 'c0000000-0000-4000-8000-000000000001', execution_id: command.execution_id, state: 'ready', stop_requested: false, prior_runtime: false };return { ...record }
      }
      if (command.method === 'get_domain' || command.method === 'inspect_execution') return record ? { ...record } : null
      if (command.method === 'stop_domain') { stops();record = { ...record!, state: 'stopped', stop_requested: true };return { ...record } }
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
    stderr: (data: Buffer) => emit('stderr', data),
    cleanup: async () => { await client.close().catch(() => {});registry.retireOwner(owner);await registry.drain();await server.close();input.destroy();output.destroy() } }
}

describe('Agent stdio through actual Core MCP wiring', () => {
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
      await connector.connectAll([{ name: 'git', command: 'node', args: ['/fixed/release/crabot-mcp-tools/dist/git/main.js'] }])
      expect(connector.count).toBe(1)
      const tool = connector.getAllTools().find(t => t.name === 'mcp__git__git_log')!
      const [first, second] = await Promise.all([
        tool.call({ text: 'one' }, {} as never),
        tool.call({ text: 'two' }, {} as never),
        vi.waitFor(() => expect([...received].sort()).toEqual(['one', 'two']), { timeout: 4_000 })
          .finally(releaseResponses),
      ])
      expect([first.output, second.output]).toEqual(['one', 'two'])
      expect(f.creates).toHaveBeenCalledOnce()
      expect(f.stops).not.toHaveBeenCalled()
      expect(f.launch()).toMatchObject({ argv: ['/opt/crabot-runtime/bin/node', '/opt/crabot-runtime/crabot-mcp-tools/dist/git/main.js'], cwd: '/workspace' })
      expect(f.requests.every(r => !('domain_id' in r) && !('owner' in r) && !('profile_id' in r))).toBe(true)
    } finally {
      releaseResponses()
      await connector.disconnectAll()
      await f.cleanup()
    }
    expect(f.stops).toHaveBeenCalledOnce()
    // Initialization, tool discovery, concurrent calls and cleanup observe the broker's real timer.
  }, 15_000)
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
  it('cancels an unclaimed original service when its open reply is lost', async () => {
    const f = await fixture(true)
    try {
      await expect(f.factory({ name: 'service', command: 'node' }, { signal: new AbortController().signal })).rejects.toThrow()
      await vi.waitFor(() => expect(f.registry.size).toBe(0))
      expect(f.creates).toHaveBeenCalledOnce();expect(f.stops).toHaveBeenCalledOnce()
    } finally { await f.cleanup() }
  })
})
