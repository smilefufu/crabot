import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, promises as fs } from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createBuiltinMcpCatalogue } from '../../src/agent/builtin-mcp-catalog.js'
import { McpConnector } from '../../src/agent/mcp-connector.js'
import { createPersonalMcpTransport } from '../../src/agent/personal-mcp-transport.js'
import { UnifiedAgent } from '../../src/unified-agent.js'
import { relocationAgentConfig } from '../core/fixtures/relocation-agent-config.js'
import { withChildExecutionEnv } from '../../src/core/runtime-env.js'

const { writeCoreRelease } = require('../../../scripts/lib/core-release.mjs')
const host = require('../../../scripts/lib/system-host-execution.cjs')
const tool = { name: 'document_symbols', inputSchema: { type: 'object', properties: {} } }
const connectors: McpConnector[] = []
const installs: string[] = []

async function installation(live = tool.name) {
  const install = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'crabot personal MCP-')))
  installs.push(install)
  const stage = path.join(install, 'stage'), events = path.join(install, 'events')
  const entry = 'crabot-mcp-tools/dist/lsp/main.js'
  await fs.mkdir(path.dirname(path.join(stage, entry)), { recursive: true })
  await fs.mkdir(path.join(install, 'releases'))
  await fs.writeFile(path.join(stage, entry), `
    const fs = require('node:fs')
    const log = event => fs.appendFileSync(${JSON.stringify(events)}, event + '\\n')
    log('started')
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { method, id } = JSON.parse(line)
      if (id === undefined) return
      log(method)
      const result = method === 'initialize'
        ? { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1.0.0' } }
        : method === 'tools/list' ? { tools: [${JSON.stringify({ ...tool, name: live })}] }
        : { content: [{ type: 'text', text: process.env.CRABOT_CORE_AGENT_RUNTIME_BEARER || process.env.CRABOT_TOKEN || process.env.LABEL || 'ok' }] }
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
    })
  `)
  const version = '1.0.0'
  for (const name of ['package.json', 'product-runtime.json']) await fs.writeFile(path.join(stage, name), JSON.stringify({ version }))
  await fs.writeFile(path.join(stage, 'cli.mjs'), '// fixture')
  const body = JSON.stringify({ schema_version: 1, servers: { lsp: [tool], scrapling: [{ ...tool, name: 'fetch' }] } })
  await fs.writeFile(path.join(stage, 'builtin-mcp-catalog.json'), body, { mode: 0o644 })
  await writeCoreRelease(stage, { schema_version: 1, version, platform: process.platform, arch: process.arch, commit: 'b'.repeat(40), source_dirty: false })
  const { inventory_sha256: id } = JSON.parse(await fs.readFile(path.join(stage, 'core-release.json'), 'utf8'))
  const root = path.join(install, 'releases', id)
  await fs.rename(stage, root)
  await fs.writeFile(path.join(install, 'current-core'), id + '\n')
  await fs.writeFile(path.join(install, 'cli-installation.json'), JSON.stringify({ schema_version: 1, scope: 'user', launcher_sha256: 'a'.repeat(64) }))
  const config = { name: 'lsp', transport: 'stdio' as const, command: 'node', args: [path.join(root, entry)] }
  const read = createBuiltinMcpCatalogue(root, install)
  const connector = new McpConnector(createPersonalMcpTransport(), read)
  connectors.push(connector)
  return { body, config, connector, events, file: path.join(root, 'builtin-mcp-catalog.json'), install, read }
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(connectors.splice(0).map(c => c.disconnectAll()))
  await Promise.all(installs.splice(0).map(root => fs.rm(root, { recursive: true, force: true })))
})

describe('selected personal release MCPs', () => {
  it.each([false, true])('routes a real custom stdio service at Agent startup, system=%s', async system => {
    const { config, events, install } = await installation()
    vi.stubEnv('DATA_DIR', install)
    vi.stubEnv('CRABOT_AGENT_DATA_DIR', path.join(install, 'agent'))
    const selection = vi.spyOn(host, 'requiresManagedWork').mockReturnValue(system)
    const agent = new UnifiedAgent(relocationAgentConfig) as any
    const connector: McpConnector = agent.mcpConnector
    const call = vi.spyOn(agent.rpcClient, 'callModuleManagerSensitive').mockRejectedValue(new Error('Core unavailable'))
    try {
      // Losing a server binding later must never turn this Agent into a host launcher.
      selection.mockReturnValue(false)
      await connector.connectAll([{ ...config, name: 'custom', command: process.execPath }])
      expect(connector.getServerStatuses()).toMatchObject([{ status: system ? 'error' : 'connected' }])
      expect(existsSync(events)).toBe(!system)
      if (system) expect(call.mock.calls.some(([method]) => method === 'agent_mcp')).toBe(true)
      else expect(await fs.readFile(events, 'utf8')).toContain('tools/list')
    } finally {
      await connector.disconnectAll()
      await agent.managerStack.dispose()
      vi.unstubAllEnvs()
    }
  })

  it('checks the selected inventory and file each time, rejecting equal-length substitution, aliases, missing and stale files', async () => {
    const { body, file, config, install, read } = await installation()
    const check = async () => read(config)
    await expect(check()).resolves.toEqual([tool])
    await fs.writeFile(file, body.replace('document_symbols', 'document_symbolX'))
    await expect(check()).rejects.toThrow('MCP_CATALOG_UNAVAILABLE')
    await fs.writeFile(file, body)
    if (process.platform !== 'win32') {
      await fs.chmod(file, 0o666)
      await expect(check()).rejects.toThrow('MCP_CATALOG_UNAVAILABLE')
      await fs.chmod(file, 0o644)
    }
    const alias = path.join(install, 'alias')
    await fs.link(file, alias)
    await expect(check()).rejects.toThrow('MCP_CATALOG_UNAVAILABLE')
    await fs.unlink(alias)
    await fs.rename(file, alias)
    await expect(check()).rejects.toThrow('MCP_CATALOG_UNAVAILABLE')
    await fs.rename(alias, file)
    await expect(check()).resolves.toEqual([tool])
    await fs.writeFile(path.join(install, 'current-core'), 'c'.repeat(64) + '\n')
    await expect(check()).rejects.toThrow('MCP_CATALOG_UNAVAILABLE')
  })

  it('discovers without spawning, checks permission again after startup, and reuses only the matching live service', async () => {
    const { config, connector, events } = await installation()
    await connector.connectAll([config])
    expect(connector.getServerStatuses()).toMatchObject([{ status: 'on_demand', tool_count: 1 }])
    const [symbol] = connector.getAllTools()
    await expect(symbol.call({}, {})).resolves.toMatchObject({ traceMetadata: { mcp_status: 'permission_changed' } })
    expect(existsSync(events)).toBe(false)
    const revoke = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await expect(symbol.call({}, { authorizeMcpCall: revoke })).resolves.toMatchObject({ traceMetadata: { mcp_status: 'permission_changed' } })
    expect(await fs.readFile(events, 'utf8')).toBe('started\ninitialize\ntools/list\n')
    await expect(symbol.call({}, { authorizeMcpCall: async () => true })).resolves.toMatchObject({ output: 'ok', isError: false })
    expect(await fs.readFile(events, 'utf8')).toBe('started\ninitialize\ntools/list\ntools/call\n')
    await connector.disconnectAll()
    expect(connector.count).toBe(0)
  })

  it('does not send the business request when the actual tool definitions differ', async () => {
    const { config, connector, events } = await installation('unexpected')
    await connector.connectAll([config])
    await expect(connector.getAllTools()[0].call({}, { authorizeMcpCall: async () => true })).resolves.toMatchObject({
      traceMetadata: { mcp_status: 'catalog_changed' },
    })
    expect(await fs.readFile(events, 'utf8')).toBe('started\ninitialize\ntools/list\n')
    expect(connector.getAllTools()).toEqual([])
  })

  it('does not open a substituted command or environment with a previously approved catalogue', async () => {
    const { config, connector, events } = await installation()
    const mutable = { ...config, env: {} as Record<string, string> }
    await connector.connectAll([mutable])
    mutable.env.LABEL = 'changed'
    await expect(connector.getAllTools()[0].call({}, { authorizeMcpCall: async () => true })).resolves.toMatchObject({
      traceMetadata: { mcp_status: 'catalog_changed' },
    })
    expect(existsSync(events)).toBe(false)
  })

  it('keeps a custom command with the same name independent of an unavailable catalogue', async () => {
    const { file, config, connector, events, read, install } = await installation()
    await fs.unlink(file)
    expect(read({ name: 'scrapling', transport: 'stdio', command: 'python', args: ['-I', '-B', path.join(install, 'custom.py')] })).toBeUndefined()
    await connector.connectAll([config])
    expect(connector.getServerStatuses()).toMatchObject([{ status: 'error', last_error: expect.stringContaining('MCP_CATALOG_UNAVAILABLE') }])
    expect(existsSync(events)).toBe(false)
    const custom = { ...config, command: process.execPath, env: { LABEL: 'custom', CRABOT_CORE_AGENT_RUNTIME_BEARER: 'forbidden' } }
    await connector.connectAll([custom])
    expect(connector.getServerStatuses()).toMatchObject([{ status: 'connected' }])
    await expect(connector.getAllTools()[0].call({}, {})).resolves.toMatchObject({ output: 'custom' })
  })

  it('does not open a personal server when an earlier cleanup still needs proof', async () => {
    const { config, events } = await installation()
    await expect(createPersonalMcpTransport()(config, { signal: new AbortController().signal, requireIdle: true }))
      .rejects.toMatchObject({ code: 'not_ready' })
    expect(existsSync(events)).toBe(false)
  })

  it('refuses host execution if the deployment guard changes before start or before dispatch', async () => {
    const { config, connector, events } = await installation()
    const guard = vi.spyOn(host, 'assertHostExecutionAllowed')
    await connector.connectAll([config])
    const [symbol] = connector.getAllTools()
    const blocked = () => { throw new Error('protected installation') }
    guard.mockImplementation(blocked)
    await expect(symbol.call({}, { authorizeMcpCall: async () => true })).resolves.toMatchObject({ isError: true })
    expect(existsSync(events)).toBe(false)
    guard.mockRestore()
    await connector.reconnectOne(config)
    const [current] = connector.getAllTools()
    await expect(withChildExecutionEnv({ CRABOT_TOKEN: 'secret' }, () => current.call({}, { authorizeMcpCall: async () => true })))
      .resolves.toMatchObject({ output: 'ok' })
    vi.spyOn(host, 'assertHostExecutionAllowed').mockImplementation(blocked)
    await expect(current.call({}, { authorizeMcpCall: async () => true })).resolves.toMatchObject({ isError: true })
    expect((await fs.readFile(events, 'utf8')).match(/tools\/call/g)).toHaveLength(1)
  })
})
