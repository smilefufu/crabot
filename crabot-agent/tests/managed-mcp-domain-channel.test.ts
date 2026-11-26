import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { ManagedMcpTransport } from '../src/agent/managed-mcp-transport.js'
import { McpConnector } from '../src/agent/mcp-connector.js'
import { ExecutionDomainChannel } from '../../crabot-core/src/execution-domain-channel.js'
import { ExecutionControlDispatch, type ExecutionControlContext, type ExecutionControlOperations } from '../../crabot-core/src/execution-control-dispatch.js'
import { ExecutionControlError, parseExecutionControlRequest } from '../../crabot-core/src/execution-control-protocol.js'
import type { connectExecutionControl } from '../../crabot-core/src/execution-control-client.js'
import type { ExecutionDomainRecord } from '../../crabot-core/src/execution-domain-types.js'
import type { ExecutionControlOutputChunk } from '../../crabot-core/src/execution-control-types.js'

/** Real SDK/transport/channel/dispatch; identity, OS domain and byte backend are explicit test doubles. */
async function fixture(connectClient = true) {
  const input = new PassThrough(), output = new PassThrough()
  const owner = { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) }
  const context: ExecutionControlContext = { uid: 62001, peer: { pid: 123, parent: 12, owner: '62001', started: 'fixture', executable: '/fixed/node' },
    owner, connection_id: 'original-mcp-connection', isCurrent: () => true }
  const server = new Server({ name: 'domain-fixture', version: '1' }, { capabilities: { tools: {} } })
  const listed = vi.fn(async () => ({ tools: [] as Tool[] }))
  server.setRequestHandler(ListToolsRequestSchema, listed)
  await server.connect(new StdioServerTransport(input, output))
  let record: ExecutionDomainRecord = { domain_id: 'original-domain', owner, execution_id: 'mcp-service', commitment_id: 'original-commitment', sandbox_id: 'fixture', state: 'ready', stop_requested: false }
  let ready = true, unknownStop = false, launched = false, offset = 0, next = 1, active = 0, peak = 0
  const chunks: Array<{ offset: number; bytes: Buffer }> = []
  output.on('data', (bytes: Buffer) => { expect(offset + bytes.length).toBeLessThan(65536); chunks.push({ offset, bytes: Buffer.from(bytes) }); offset += bytes.length })
  const operations: ExecutionControlOperations = {
    status: async () => ({ state: ready ? 'ready' : 'not_ready', reason_codes: ready ? [] : ['BACKEND_UNAVAILABLE'] }),
    assertWorkAllowed: async () => { if (!ready) throw new ExecutionControlError('NOT_READY') },
    create: vi.fn(async () => ({ ...record })), findDomain: async () => ({ ...record }), findExecution: async () => ({ ...record }),
    write: vi.fn(async (_context, _record, bytes) => {
      if (!launched) {
        expect(JSON.parse(bytes.subarray(4).toString())).toEqual({ version: 1, argv: ['node', 'fixed-mcp.js'], cwd: '/workspace', env: {} })
        launched = true; return
      }
      await new Promise<void>((resolve, reject) => input.write(bytes, error => error ? reject(error) : resolve()))
    }),
    read: async (_context, _record, start, maximum) => {
      let remaining = maximum, end = start
      const result: ExecutionControlOutputChunk[] = []
      for (const chunk of chunks) {
        if (chunk.offset + chunk.bytes.length <= start) continue
        const bytes = chunk.bytes.subarray(Math.max(0, start - chunk.offset), Math.max(0, start - chunk.offset) + remaining)
        if (bytes.length) { result.push({ offset: end, stream: 'stdout', data_base64: bytes.toString('base64') }); end += bytes.length; remaining -= bytes.length }
        if (!remaining) break
      }
      return { chunks: result, next_offset: end, eof: false, exit_code: null }
    },
    stop: vi.fn(async () => { record = { ...record, stop_requested: true, state: unknownStop ? 'unknown' : 'stopped' }; return { ...record } }),
    unknown: vi.fn(), disconnected: vi.fn(),
  }
  const dispatch = new ExecutionControlDispatch(operations)
  const call = vi.fn(async (command: Parameters<Awaited<ReturnType<typeof connectExecutionControl>>['call']>[0]) => {
    active++; peak = Math.max(peak, active)
    try {
      expect(active).toBeLessThanOrEqual(3)
      return await dispatch.call(context, parseExecutionControlRequest({ ...command, version: 1, id: next++, generation: 'aeeb87be-cab1-45c1-a0d0-55da19ba751e' }))
    } finally { active-- }
  })
  const root = { call, close: vi.fn(() => dispatch.disconnected(context)) }
  const channel = await ExecutionDomainChannel.open(root, owner, { execution_id: 'mcp-service', profile_id: 'mcp-fixed', workspace_id: 'default' },
    { version: 1, argv: ['node', 'fixed-mcp.js'], cwd: '/workspace', env: {} },
    { inputBytes: 65536, outputBytes: 65536, checks: 8, pollMs: 5, openMs: 1000, closeMs: 100 })
  const transport = new ManagedMcpTransport(channel, { max_message_bytes: 8192, max_pending_write_bytes: 32768 })
  const client = new Client({ name: 'domain-client', version: '1' })
  if (connectClient) await client.connect(transport)
  return { client, server, transport, channel, root, call, operations, listed, peak: () => peak,
    setReady: (value: boolean) => { ready = value }, setUnknownStop: () => { unknownStop = true }, record: () => record,
    cleanup: async () => { await client.close().catch(() => {}); await transport.close().catch(() => {}); await server.close(); input.destroy(); output.destroy() } }
}

describe('MCP over the original Core domain channel', () => {
  it('uses the production Connector factory for real SDK discovery and parallel tool calls over the original domain', async () => {
    const f = await fixture(false), running = new Map<string, (value: any) => void>()
    f.listed.mockResolvedValue({ tools: [{ name: 'echo', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }] })
    f.server.setRequestHandler(CallToolRequestSchema, request => new Promise(resolve => { running.set(String(request.params.arguments?.id), resolve) }))
    const factory = vi.fn(async () => f.transport), connector = new McpConnector(factory)
    try {
      await connector.connectAll([{ name: 'scoped', command: 'node', args: ['fixed-mcp.js'] }])
      expect(connector.count).toBe(1)
      expect(factory).toHaveBeenCalledTimes(1)
      const tool = connector.getAllTools().find(value => value.name === 'mcp__scoped__echo')!
      const first = tool.call({ id: 'first' }, {} as never), second = tool.call({ id: 'second' }, {} as never)
      await vi.waitFor(() => expect(running.size).toBe(2))
      running.get('first')!({ content: [{ type: 'text', text: '第一个结果' }] })
      running.get('second')!({ content: [{ type: 'text', text: '第二个结果' }] })
      expect(await first).toMatchObject({ output: '第一个结果' })
      expect(await second).toMatchObject({ output: '第二个结果' })
      expect(f.operations.create).toHaveBeenCalledTimes(1)
      expect(f.operations.stop).not.toHaveBeenCalled()
    } finally { await connector.disconnectAll(); await f.cleanup() }
    expect(f.operations.stop).toHaveBeenCalledTimes(1)
  })

  it('keeps business calls parallel and cancellation on the original domain without resetting its sibling', async () => {
    const f = await fixture(), running = new Map<string, (value: any) => void>()
    f.server.setRequestHandler(CallToolRequestSchema, (request, extra) => new Promise(resolve => {
      const name = request.params.name; running.set(name, resolve)
      if (name === 'cooperative') extra.signal.addEventListener('abort', () => running.delete(name), { once: true })
    }))
    try {
      const abort = new AbortController()
      const first = f.client.callTool({ name: 'cooperative' }, undefined, { signal: abort.signal }).catch(() => 'cancelled')
      const sibling = f.client.callTool({ name: 'sibling' })
      await vi.waitFor(() => expect(running.size).toBe(2))
      abort.abort(); expect(await first).toBe('cancelled')
      await vi.waitFor(() => expect(running.has('cooperative')).toBe(false))
      running.get('sibling')!({ content: [{ type: 'text', text: '兄弟完成' }] })
      expect((await sibling).content).toEqual([{ type: 'text', text: '兄弟完成' }])
      expect(await f.client.listTools()).toEqual({ tools: [] })
      expect(f.operations.stop).not.toHaveBeenCalled()
      expect(f.operations.create).toHaveBeenCalledTimes(1)
      expect(f.peak()).toBeLessThanOrEqual(3)
      const unknownAbort = new AbortController()
      const unknown = f.client.callTool({ name: 'uncooperative' }, undefined, { signal: unknownAbort.signal }).catch(() => 'cancelled')
      await vi.waitFor(() => expect(running.has('uncooperative')).toBe(true))
      unknownAbort.abort(); expect(await unknown).toBe('cancelled')
      expect(running.has('uncooperative')).toBe(true)
      expect(await f.client.listTools()).toEqual({ tools: [] })
      expect(f.operations.stop).not.toHaveBeenCalled()
      running.get('uncooperative')!({ content: [] })
    } finally { await f.cleanup() }
    expect(f.operations.stop).toHaveBeenCalledTimes(1)
    expect(f.root.close).toHaveBeenCalledTimes(1)
  })

  it('rejects new business bytes when protection fails, preserves existing results and permits an explicit new request', async () => {
    const f = await fixture()
    let finish!: (value: any) => void
    f.server.setRequestHandler(CallToolRequestSchema, () => new Promise(resolve => { finish = resolve }))
    try {
      const running = f.client.callTool({ name: 'already-running' })
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      f.setReady(false)
      const before = (f.operations.write as ReturnType<typeof vi.fn>).mock.calls.length
      await expect(f.client.listTools()).rejects.toThrow('runtime could not be verified')
      expect(f.listed).not.toHaveBeenCalled()
      expect(f.operations.write).toHaveBeenCalledTimes(before)
      finish({ content: [{ type: 'text', text: '原工作结果' }] })
      expect((await running).content).toEqual([{ type: 'text', text: '原工作结果' }])
      expect(f.operations.stop).not.toHaveBeenCalled()
      f.setReady(true)
      expect(await f.client.listTools()).toEqual({ tools: [] })
      expect(f.listed).toHaveBeenCalledTimes(1)
      f.setReady(false) // Exact close must remain possible under a failed business gate.
    } finally { await f.cleanup() }
    expect(f.operations.stop).toHaveBeenCalledTimes(1)
  })

  it('propagates an unconfirmed domain stop rather than treating transport close as resource release', async () => {
    const f = await fixture(); f.setUnknownStop()
    try {
      await expect(f.transport.close()).rejects.toThrow('cleanup could not be confirmed')
      expect(f.record()).toMatchObject({ domain_id: 'original-domain', state: 'unknown', stop_requested: true, commitment_id: 'original-commitment' })
      expect(f.operations.stop).toHaveBeenCalledTimes(1)
      expect(f.root.close).toHaveBeenCalledTimes(1)
    } finally { await f.cleanup() }
  })
})
