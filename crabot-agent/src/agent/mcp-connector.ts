/**
 * MCP Connector - Manages connections to external MCP servers (multi-transport)
 *
 * Supports stdio, streamable-http, and sse transports.
 * Caches tool definitions at connect time to avoid per-task listTools() overhead.
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { sha256CanonicalJson, type McpServerLiveStatus } from 'crabot-shared'
import { defineTool } from '../engine/tool-framework.js'
import type { ToolDefinition, ToolCategory } from '../engine/types.js'
import type { MCPServerConfig, ResolvedPermissions } from '../types.js'
import { capWithMarker, truncateUtf8 } from '../engine/byte-cap.js'
import { isManagedComputerUse } from './computer-use-owner.js'
import { assertHostExecutionAllowed } from '../engine/execution-protection.js'
import { ManagedMcpCallError, managedMcpParallelRead } from './managed-mcp-calls.js'
import { ManagedMcpTransport } from './managed-mcp-transport.js'
import { PersonalMcpTransport } from './personal-mcp-transport.js'
import { mcpCatalogueDigest, type BuiltinMcpCatalogue, type McpToolSchema } from './builtin-mcp-catalog.js'
import { ManagedMcpOnDemand } from './managed-mcp-on-demand.js'

/**
 * 根据 MCP server 名称决定工具类别。
 * computer-use（键盘/鼠标/截屏）归属 desktop（高权限，仅 master_private 可用）；
 * 其他 MCP server 归属 mcp_skill。
 */
export function mcpCategoryFor(serverName: string): ToolCategory {
  return serverName === 'computer-use' ? 'desktop' : 'mcp_skill'
}

/**
 * 在跨 CLI 可移植的 server 粒度按**已经收敛好的 worker 权限**过滤。
 * 固定 worker 档位与 principal 快照的交集由调用方计算；本层只负责复用 MCP 分类真相。
 */
export function filterMcpServersForWorker(
  servers: ReadonlyArray<MCPServerConfig>,
  permissions: ResolvedPermissions,
): MCPServerConfig[] {
  return servers.filter((server) => permissions.tool_access[mcpCategoryFor(server.name)])
}

function definitionDigest(value: unknown): string {
  return sha256CanonicalJson(value)
}

const MAX_SERVER_TOOLS = 10_000
const MAX_MCP_NAME_LENGTH = 128
const MAX_TEXT_OUTPUT_BYTES = 100_000
const MAX_IMAGE_OUTPUTS = 2
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
const MAX_IMAGE_BASE64_LENGTH = Math.ceil(MAX_IMAGE_BYTES / 3) * 4
const MCP_CALL_TIMEOUT_MS = 120_000
const stdioUnavailable = () => new Error('MCP stdio执行通道尚未就绪，请检查本实例执行保护并重试连接。')

interface McpStdioTransportContext { signal: AbortSignal; requireIdle?: true; builtin?: true }

/** Trusted runtime wiring only; never loaded from MCPServerConfig or model input. */
export type McpStdioTransportFactory = (config: MCPServerConfig, context: McpStdioTransportContext) => Promise<Transport>

type ServerConnection = Client | ManagedMcpOnDemand
interface ServerCatalog {
  client: ServerConnection
  tools: ReadonlyArray<McpToolSchema>
}

function configDigest(config: MCPServerConfig): string | undefined {
  try { return sha256CanonicalJson(JSON.parse(JSON.stringify(config))) }
  catch { return undefined }
}

function assertMcpName(name: string, label: string): void {
  if (
    name.length === 0
    || name.length > MAX_MCP_NAME_LENGTH
    || name.trim() !== name
    || /[\u0000-\u001f\u007f]/u.test(name)
  ) throw new Error(`invalid ${label}: ${name}`)
}

function schemaValidatorFor(schema: unknown, label: string): (input: unknown) => { valid: boolean; errorMessage?: string } {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error(`invalid ${label}`)
  try {
    // A schema $id is server-owned, not a cross-server or cross-generation cache key.
    return new AjvJsonSchemaValidator().getValidator(schema as Record<string, unknown>)
  } catch (error) {
    throw new Error(`invalid ${label}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function decodeImageData(data: string): Buffer | undefined {
  if (data.length === 0 || data.length > MAX_IMAGE_BASE64_LENGTH || data.length % 4 !== 0 || /[^A-Za-z0-9+/=]/u.test(data)) {
    return undefined
  }
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  if (data.length / 4 * 3 - padding > MAX_IMAGE_BYTES || data.slice(0, data.length - padding).includes('=')) return undefined
  const decoded = Buffer.from(data, 'base64')
  return data === decoded.toString('base64') ? decoded : undefined
}

function sanitizeConnectorError(message: string): string {
  return message
    .replace(/(https?:\/\/)([^\s/@]+@)/gi, '$1')
    .replace(/([?&](?:api[-_]?key|token|secret|password|auth|access_token)=)[^&\s]+/gi, '$1***')
    .replace(/(--?(?:api[-_]?key|token|secret|password|passwd|auth|bearer|credential))(=|\s+)([^\s]+)/gi, '$1$2***')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|xox[abpr]-[A-Za-z0-9-]+|gh[pousr]_[A-Za-z0-9_]+|AIza[0-9A-Za-z_-]{12,})/g, '***')
}

export class McpConnector {
  private readonly clients: Map<string, ServerConnection> = new Map()
  private readonly configDigests = new Map<string, string>()
  private readonly serverCatalogs = new Map<string, ServerCatalog>()
  private readonly borrowedCatalogs = new Map<string, ServerCatalog>()
  private replacement?: { owner: McpConnector; signal?: AbortSignal }
  private readyForAdoption = false
  private readonly standardDesktopServers = new Set<string>()
  /** Cached tool definitions — populated at connect time, avoids per-task listTools() */
  private cachedTools: ToolDefinition[] = []
  private catalogGeneration = 0
  private readonly toolDigests = new Map<string, string>()
  private readonly staleServers = new Set<string>()
  private readonly serverDescriptions = new Map<string, string>()
  private readonly serverStatuses = new Map<string, McpServerLiveStatus>()
  private readonly serverLocks = new Map<string, Promise<unknown>>()
  private refreshInFlight?: Promise<void>
  private refreshRequested = false
  /** Candidate connectors redirect list-changed callbacks to the live owner after adoption. */
  private refreshTarget?: McpConnector
  /** Per-server per-tool default params — built from MCPServerConfig.tool_defaults */
  private readonly toolDefaultsMap: Map<string, Record<string, Record<string, unknown>>> = new Map()
  private connectionEpoch = new AbortController()
  private readonly connecting = new Map<string, Promise<void>>()

  constructor(private readonly stdioTransportFactory?: McpStdioTransportFactory,
    private readonly builtinCatalogue?: BuiltinMcpCatalogue) {}

  /** Connect a detached candidate without touching the live connector. */
  static async prepare(configs: ReadonlyArray<MCPServerConfig>, stdioTransportFactory: McpStdioTransportFactory | undefined, signal?: AbortSignal, retainFrom?: McpConnector,
    builtinCatalogue = retainFrom?.builtinCatalogue): Promise<McpConnector> {
    const candidate = new McpConnector(stdioTransportFactory, builtinCatalogue)
    if (retainFrom) candidate.replacement = { owner: retainFrom, signal }
    let closing: Promise<void> | undefined
    const closeCandidate = () => closing ??= candidate.disconnectAll()
    const cancel = () => { void closeCandidate().catch(() => {}) }
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      if (signal?.aborted) throw stdioUnavailable()
      const seen = new Set<string>()
      const unique = configs.filter((config) => !seen.has(config.name) && (seen.add(config.name), true))
      // 与 connectAll 保持一致：先记 tool_defaults，否则 replaceWith 会用空 map 覆盖，
      // 热更后 tool_defaults 静默丢失。
      for (const config of unique) {
        if (config.tool_defaults) candidate.toolDefaultsMap.set(config.name, config.tool_defaults)
        if (config.description) candidate.serverDescriptions.set(config.name, config.description)
      }
      // 与启动路径 connectAll 同样的容错语义：单台第三方 MCP server 不可用只降级该
      // server，不得升级成「配置不可信」把整个 Agent 打下线（configStale + 全入口
      // fail closed + 断开所有连接）。
      const results = await Promise.allSettled(unique.map(async (config) => {
        if (signal?.aborted) throw stdioUnavailable()
        if (retainFrom && candidate.retainConnection(retainFrom, config)) return
        await candidate.connectOne(config)
      }))
      if (signal?.aborted) throw stdioUnavailable()
      for (let i = 0; i < results.length; i++) {
        if (results[i].status === 'rejected') {
          const reason = (results[i] as PromiseRejectedResult).reason
          const msg = reason instanceof Error ? reason.message : String(reason)
          const diagnostic = sanitizeConnectorError(msg)
          candidate.setServerStatus(unique[i].name, { status: 'error', tool_count: 0, last_error: diagnostic })
          console.error(`[McpConnector] Failed to connect MCP server "${unique[i].name}": ${diagnostic}`)
        }
      }
      await candidate.refreshToolCache()
      if (signal?.aborted) throw stdioUnavailable()
      candidate.readyForAdoption = true
      return candidate
    } catch (error) {
      await closeCandidate()
      throw error
    } finally { signal?.removeEventListener('abort', cancel) }
  }

  prepareReplacement(configs: ReadonlyArray<MCPServerConfig>): Promise<McpConnector> {
    return McpConnector.prepare(configs, this.stdioTransportFactory, this.connectionEpoch.signal, this)
  }

  /** Borrow only a complete catalog from the current original connection. */
  private retainConnection(owner: McpConnector, config: MCPServerConfig): boolean {
    const name = config.name
    if (isManagedComputerUse(config) || owner.standardDesktopServers.has(name)) return false
    const digest = configDigest(config)
    const catalog = owner.serverCatalogs.get(name)
    if (!digest || !catalog || owner.configDigests.get(name) !== digest
      || owner.clients.get(name) !== catalog.client || owner.staleServers.has(name)) return false
    this.clients.set(name, catalog.client)
    this.configDigests.set(name, digest)
    this.borrowedCatalogs.set(name, catalog)
    const status = owner.serverStatuses.get(name)
    if (status) this.serverStatuses.set(name, { ...status })
    return true
  }

  /** Atomically adopt a fully connected candidate, then retire old clients. */
  async replaceWith(candidate: McpConnector): Promise<void> {
    if (!candidate.readyForAdoption) throw new Error('MCP_CATALOG_CHANGED')
    if (candidate.replacement && (candidate.replacement.owner !== this || candidate.replacement.signal?.aborted)) {
      await candidate.disconnectAll()
      throw new Error('MCP_CATALOG_CHANGED')
    }
    let refreshCatalog = false
    for (const [name, catalog] of candidate.borrowedCatalogs) {
      const sameConnection = this.clients.get(name) === catalog.client
        && this.configDigests.get(name) === candidate.configDigests.get(name)
      if (sameConnection && this.serverCatalogs.get(name) === catalog && !this.staleServers.has(name)) continue
      candidate.serverCatalogs.delete(name)
      candidate.markServerStale(name)
      if (sameConnection) refreshCatalog = true
      else {
        candidate.clients.delete(name)
        candidate.configDigests.delete(name)
        candidate.setServerStatus(name, { status: 'disconnected', tool_count: 0 })
      }
    }
    const epoch = this.connectionEpoch
    const replacedDemand = [...this.clients].filter((entry): entry is [string, ManagedMcpOnDemand] =>
      entry[1] instanceof ManagedMcpOnDemand && candidate.clients.get(entry[0]) !== entry[1])
    await Promise.all(replacedDemand.map(async ([name, current]) => {
      const originalDigest = this.configDigests.get(name)
      try { await current.close() } catch {
        const replacement = candidate.clients.get(name)
        if (replacement && candidate.borrowedCatalogs.get(name)?.client !== replacement) {
          await replacement.close().catch(() => {})
        }
        candidate.clients.set(name, current)
        if (originalDigest) candidate.configDigests.set(name, originalDigest)
        else candidate.configDigests.delete(name)
        candidate.serverCatalogs.delete(name)
        candidate.markServerStale(name)
        candidate.serverStatuses.set(name, current.status)
      }
    }))
    if (epoch !== this.connectionEpoch) {
      await candidate.disconnectAll()
      throw new Error('MCP_CATALOG_CHANGED')
    }
    this.cancelPendingConnections()
    const oldClients = new Map(this.clients)
    candidate.refreshTarget = this
    this.clients.clear()
    for (const [name, client] of candidate.clients) this.clients.set(name, client)
    this.configDigests.clear()
    for (const [name, digest] of candidate.configDigests) this.configDigests.set(name, digest)
    this.serverCatalogs.clear()
    for (const [name, catalog] of candidate.serverCatalogs) this.serverCatalogs.set(name, catalog)
    this.catalogGeneration += 1
    const generation = this.catalogGeneration
    this.staleServers.clear()
    for (const name of candidate.staleServers) this.staleServers.add(name)
    this.toolDigests.clear()
    this.cachedTools = candidate.getAllTools().map((tool) => {
      const digest = candidate.toolDigests.get(tool.name)
      if (digest) this.toolDigests.set(tool.name, digest)
      return {
        ...tool,
        traceMetadata: { ...tool.traceMetadata, connector_generation: generation },
        call: async (input, context) => {
          const serverName = tool.traceMetadata?.mcp_server
          if (this.catalogGeneration !== generation || !digest || this.toolDigests.get(tool.name) !== digest
            || typeof serverName !== 'string' || this.staleServers.has(serverName)) {
            return { output: 'TOOL_CATALOG_CHANGED', isError: true, traceMetadata: { mcp_status: 'catalog_changed' } }
          }
          return tool.call(input, context)
        },
      }
    })
    this.toolDefaultsMap.clear()
    for (const [name, defaults] of candidate.toolDefaultsMap) this.toolDefaultsMap.set(name, defaults)
    this.serverDescriptions.clear()
    for (const [name, description] of candidate.serverDescriptions) this.serverDescriptions.set(name, description)
    this.standardDesktopServers.clear()
    for (const name of candidate.standardDesktopServers) this.standardDesktopServers.add(name)
    this.serverStatuses.clear()
    for (const [name, status] of candidate.serverStatuses) this.serverStatuses.set(name, status)
    candidate.clients.clear()
    candidate.borrowedCatalogs.clear()
    candidate.replacement = undefined
    candidate.readyForAdoption = false
    await Promise.allSettled([...oldClients].filter(([name, client]) => this.clients.get(name) !== client)
      .map(([, client]) => client.close()))
    if (refreshCatalog) void this.refreshToolCache().catch(error => {
      console.error('[McpConnector] Tool catalog refresh failed:', error instanceof Error ? error.message : String(error))
    })
  }

  async connectAll(configs: ReadonlyArray<MCPServerConfig>): Promise<void> {
    const epoch = this.connectionEpoch
    // Deduplicate by name
    const seen = new Set<string>()
    const unique = configs.filter((c) => {
      if (seen.has(c.name)) return false
      seen.add(c.name)
      return true
    })

    // Store tool_defaults for connected servers
    for (const config of unique) {
      if (config.description) this.serverDescriptions.set(config.name, config.description)
      if (config.tool_defaults) {
        this.toolDefaultsMap.set(config.name, config.tool_defaults)
      }
    }

    const results = await Promise.allSettled(
      unique.map((config) => this.connectOne(config))
    )
    if (epoch !== this.connectionEpoch) return

    for (let i = 0; i < results.length; i++) {
      if (results[i].status === 'rejected') {
        const reason = (results[i] as PromiseRejectedResult).reason
        const msg = reason instanceof Error ? reason.message : String(reason)
        this.setServerStatus(unique[i].name, {
          status: 'error',
          tool_count: 0,
          last_error: sanitizeConnectorError(msg),
        })
        console.error(`[McpConnector] Failed to connect MCP server "${unique[i].name}": ${msg}`)
      }
    }

    // Cache tools from all connected servers
    await this.refreshToolCache()
  }

  private cancelPendingConnections(): void {
    this.connectionEpoch.abort()
    this.connectionEpoch = new AbortController()
    this.connecting.clear()
  }

  private connectOne(config: MCPServerConfig): Promise<void> {
    if (this.clients.has(config.name)) return Promise.resolve()
    const pending = this.connecting.get(config.name)
    if (pending) return pending
    const attempt = this.connectOneInEpoch(config).finally(() => {
      if (this.connecting.get(config.name) === attempt) this.connecting.delete(config.name)
    })
    this.connecting.set(config.name, attempt)
    return attempt
  }

  private async connectOneInEpoch(config: MCPServerConfig): Promise<void> {
    assertMcpName(config.name, 'MCP server name')
    if (isManagedComputerUse(config)) this.standardDesktopServers.add(config.name)
    const signal = this.connectionEpoch.signal
    const lookup = this.builtinCatalogue?.(config)
    if (lookup) {
      const digest = configDigest(config)
      const fixedTools = await lookup
      if (signal.aborted) throw new ManagedMcpCallError('cancelled')
      if (!digest || configDigest(config) !== digest) throw new ManagedMcpCallError('catalog_changed')
      const catalogueDigest = mcpCatalogueDigest(fixedTools)
      const connection = new ManagedMcpOnDemand(config.name, fixedTools, async (signal, toolsChanged, requireIdle) => {
        if (configDigest(config) !== digest) throw new ManagedMcpCallError('catalog_changed')
        const client = await this.openClient(config, { signal, requireIdle, builtin: true }, toolsChanged)
        const transport = client.transport
        if (!(transport instanceof ManagedMcpTransport || transport instanceof PersonalMcpTransport)) {
          await client.close()
          throw new ManagedMcpCallError('not_ready')
        }
        try {
          const liveTools = await this.discoverServerTools(client, config.name, signal)
          if (signal.aborted) throw new ManagedMcpCallError('cancelled')
          if (mcpCatalogueDigest(liveTools) !== catalogueDigest) throw new ManagedMcpCallError('catalog_changed')
          return { client, transport }
        } catch (error) {
          try { await transport.close() } catch { throw new ManagedMcpCallError('cleanup_unknown') }
          throw error
        }
      })
      this.configDigests.set(config.name, digest)
      this.clients.set(config.name, connection)
      this.staleServers.delete(config.name)
      this.serverStatuses.set(config.name, connection.status)
      return
    }

    const refresh = (client: Client, error: Error | null) => {
      const owner = this.refreshTarget ?? this
      if (owner.clients.get(config.name) !== client) return
      owner.markServerStale(config.name)
      if (error) {
        console.error(`[McpConnector] Failed to refresh tools from "${config.name}": ${error.message}`)
        return
      }
      void owner.refreshToolCache().catch((refreshError) => {
        console.error(`[McpConnector] Tool catalog refresh failed for "${config.name}":`, refreshError)
      })
    }
    const closed = (client: Client) => {
      const owner = this.refreshTarget ?? this
      if (owner.clients.get(config.name) !== client) return
      owner.clients.delete(config.name)
      owner.configDigests.delete(config.name)
      owner.serverCatalogs.delete(config.name)
      owner.markServerStale(config.name)
      const prev = owner.serverStatuses.get(config.name)
      owner.setServerStatus(config.name, {
        status: prev?.status === 'error' ? 'error' : 'disconnected',
        tool_count: 0,
        ...(prev?.last_error ? { last_error: prev.last_error } : {}),
        ...(prev?.last_connected_at ? { last_connected_at: prev.last_connected_at } : {}),
      })
    }
    const client = await this.openClient(config, { signal }, refresh, closed)
    if (signal.aborted) { await client.close(); throw stdioUnavailable() }
    const digest = configDigest(config)
    if (digest) this.configDigests.set(config.name, digest)
    this.clients.set(config.name, client)
    this.staleServers.delete(config.name)
    this.setServerStatus(config.name, {
      status: 'connected',
      tool_count: this.serverStatuses.get(config.name)?.tool_count ?? 0,
      last_connected_at: new Date().toISOString(),
    })
    console.log(`[McpConnector] Connected to "${config.name}" (${config.transport ?? 'auto'})`)
  }

  private async openClient(config: MCPServerConfig, context: McpStdioTransportContext,
    onToolsChanged: (client: Client, error: Error | null) => void, onClose?: (client: Client) => void): Promise<Client> {
    const { signal } = context
    const transport = await this.resolveTransport(config, context)
    if (signal.aborted) {
      try { await transport.close() } catch { throw new ManagedMcpCallError('cleanup_unknown') }
      throw new ManagedMcpCallError('cancelled')
    }
    const client = new Client(
      { name: `crabot-${config.name}`, version: '1.0.0' },
      {
        capabilities: {},
        listChanged: {
          tools: {
            autoRefresh: false,
            onChanged: error => onToolsChanged(client, error),
          },
        },
      },
    )
    if (onClose) client.onclose = () => onClose(client)

    const stdio = (config.transport ?? (config.command ? 'stdio' : undefined)) === 'stdio'
    const originalClose = client.close
    let closing: Promise<void> | undefined
    const closeClient = () => {
      if (!closing) {
        closing = transport instanceof ManagedMcpTransport ? transport.close() : originalClose.call(client)
        // The SDK detaches this promise when initialization fails. Explicit callers still see the rejection.
        void closing.catch(() => {})
      }
      return closing
    }
    if (stdio) client.close = closeClient
    const cancel = () => { void closeClient().catch(() => {}) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      if (signal.aborted) throw new ManagedMcpCallError('cancelled')
      await client.connect(transport, { signal })
      if (signal.aborted) throw new ManagedMcpCallError('cancelled')
      return client
    } catch (error) {
      // Clean up on partial failure
      try { await closeClient() } catch {
        if (transport instanceof ManagedMcpTransport) throw new ManagedMcpCallError('cleanup_unknown')
      }
      if (signal.aborted) throw new ManagedMcpCallError('cancelled')
      if (stdio) throw stdioUnavailable()
      throw error
    } finally {
      if (stdio) client.close = originalClose
      signal.removeEventListener('abort', cancel)
    }
  }

  private async resolveTransport(config: MCPServerConfig, context: McpStdioTransportContext): Promise<Transport> {
    const { signal, requireIdle } = context
    const type = config.transport
      ?? (config.command ? 'stdio' : config.url ? 'streamable-http' : undefined)

    if (!type) {
      throw new Error(`"${config.name}": no transport (need command or url)`)
    }

    if (requireIdle && type !== 'stdio') throw new ManagedMcpCallError('not_ready')
    switch (type) {
      case 'stdio': {
        if (!config.command) throw new Error(`"${config.name}": stdio needs command`)
        if (!this.stdioTransportFactory || signal.aborted) throw stdioUnavailable()
        try {
          const transport = await this.stdioTransportFactory(config, context)
          if (!transport || typeof transport.start !== 'function' || typeof transport.send !== 'function' || typeof transport.close !== 'function') {
            if (transport && typeof transport.close === 'function') {
              try { await transport.close() } catch { /* The trusted facility retains unknown cleanup. */ }
            }
            throw stdioUnavailable()
          }
          return transport
        } catch (error) {
          if (error instanceof ManagedMcpCallError) throw error
          throw stdioUnavailable()
        }
      }
      case 'streamable-http':
      case 'sse': {
        if (!config.url) throw new Error(`"${config.name}": ${type} needs url`)
        assertHostExecutionAllowed()
        const url = new URL(config.url)
        const options = {
          requestInit: config.headers ? { headers: config.headers } : undefined,
          // Discovery, sends and SDK reconnects all use the same host admission.
          fetch: async (...args: Parameters<typeof globalThis.fetch>) => {
            assertHostExecutionAllowed()
            return globalThis.fetch(...args)
          },
        }
        return type === 'sse' ? new SSEClientTransport(url, options) : new StreamableHTTPClientTransport(url, options)
      }
      default:
        throw new Error(`"${config.name}": unsupported transport "${type}"`)
    }
  }

  /** Serialize list-changed refreshes so a burst cannot publish an intermediate snapshot. */
  private async refreshToolCache(): Promise<void> {
    if (this.refreshInFlight) {
      this.refreshRequested = true
      return this.refreshInFlight
    }
    const run = (async () => {
      do {
        this.refreshRequested = false
        await this.rebuildToolCache()
      } while (this.refreshRequested)
    })()
    this.refreshInFlight = run.finally(() => {
      this.refreshInFlight = undefined
    })
    return this.refreshInFlight
  }

  private async discoverServerTools(client: Client, serverName: string, signal?: AbortSignal): Promise<McpToolSchema[]> {
    const tools: McpToolSchema[] = []
    const names = new Set<string>()
    const cursors = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, signal ? { signal } : undefined)
      for (const tool of page.tools) {
        assertMcpName(tool.name, `MCP tool name from ${serverName}`)
        if (names.has(tool.name)) throw new Error(`duplicate tool name from server: ${tool.name}`)
        names.add(tool.name)
        tools.push(structuredClone(tool))
        if (tools.length > MAX_SERVER_TOOLS) throw new Error(`MCP server exceeds ${MAX_SERVER_TOOLS} tools`)
      }
      cursor = page.nextCursor
      if (cursor && cursors.has(cursor)) throw new Error(`tools/list cursor loop from server: ${cursor}`)
      if (cursor) cursors.add(cursor)
    } while (cursor)
    return tools
  }

  /** Rebuild tool cache from all connected servers. */
  private async rebuildToolCache(): Promise<void> {
    const tools: ToolDefinition[] = []
    const digests = new Map<string, string>()
    const nextGeneration = this.catalogGeneration + 1
    const qualifiedNames = new Set<string>()
    const failedServers = new Set<string>()
    const clients = new Map(this.clients)
    const catalogs = new Map<string, ServerCatalog>()
    let nameCollision = false

    for (const [serverName, client] of clients) {
      const serverStart = tools.length
      try {
        const catalog = this.borrowedCatalogs.get(serverName) ?? {
          client,
          tools: client instanceof ManagedMcpOnDemand ? client.tools : await this.discoverServerTools(client, serverName),
        }
        const catalogTransport = client.transport
        for (const mcpTool of catalog.tools) {
          const inputValidator = schemaValidatorFor(mcpTool.inputSchema, `input schema for ${mcpTool.name}`)
          const outputValidator = mcpTool.outputSchema
            ? schemaValidatorFor(mcpTool.outputSchema, `output schema for ${mcpTool.name}`)
            : undefined
          const toolDefaults = structuredClone(this.toolDefaultsMap.get(serverName)?.[mcpTool.name])
          const qualifiedName = `mcp__${serverName}__${mcpTool.name}`
          if (qualifiedNames.has(qualifiedName)) {
            nameCollision = true
            throw new Error(`duplicate qualified tool name: ${qualifiedName}`)
          }
          qualifiedNames.add(qualifiedName)
          const digest = definitionDigest({
            name: qualifiedName,
            description: mcpTool.description ?? '',
            inputSchema: mcpTool.inputSchema,
            ...(mcpTool.outputSchema !== undefined ? { outputSchema: mcpTool.outputSchema } : {}),
          })
          digests.set(qualifiedName, digest)
          const parallelRead = !(client instanceof ManagedMcpOnDemand)
            && catalogTransport instanceof ManagedMcpTransport && catalogTransport.allowsParallelRead(mcpTool.name)
          const definition = defineTool({
            name: qualifiedName,
            category: mcpCategoryFor(serverName),
            description: mcpTool.description ?? '',
            inputSchema: mcpTool.inputSchema as Record<string, unknown>,
            isReadOnly: parallelRead,
            searchMetadata: { namespace: `mcp__${serverName}`, namespaceDescription: this.serverDescriptions.get(serverName) },
            traceMetadata: {
              mcp_server: serverName,
              mcp_tool: mcpTool.name,
              permission_category: mcpCategoryFor(serverName),
              connector_generation: nextGeneration,
              definition_digest: digest,
              ...(client instanceof ManagedMcpOnDemand ? { mcp_on_demand: true } : {}),
              ...(this.standardDesktopServers.has(serverName) ? { computer_use_standard: true, computer_use_driver_version: '0.34.1' } : {}),
            },
            call: async (input, context = {}) => {
              try {
                if (this.staleServers.has(serverName)
                  || this.catalogGeneration !== nextGeneration
                  || this.toolDigests.get(qualifiedName) !== digest) {
                  return {
                    output: 'TOOL_CATALOG_CHANGED',
                    isError: true,
                    traceMetadata: { mcp_status: 'catalog_changed' },
                  }
                }
                // Merge tool_defaults (fill missing keys only, never overwrite LLM input)
                const merged = toolDefaults
                  ? { ...toolDefaults, ...input }
                  : input
                const validatedInput = inputValidator(merged)
                if (!validatedInput.valid) return {
                  output: `MCP_INPUT_INVALID: ${validatedInput.errorMessage ?? 'schema mismatch'}`,
                  isError: true,
                  traceMetadata: { mcp_status: 'input_invalid' },
                }
                const controller = new AbortController()
                if (context.abortSignal?.aborted) return { output: 'MCP_CANCELLED', isError: true, traceMetadata: { mcp_status: 'cancelled' } }
                let timedOut = false
                const timeout = setTimeout(() => {
                  timedOut = true
                  controller.abort()
                }, MCP_CALL_TIMEOUT_MS)
                const abort = (): void => controller.abort(context.abortSignal?.reason)
                context.abortSignal?.addEventListener('abort', abort, { once: true })
                const owner = this.refreshTarget ?? this
                const generation = owner.catalogGeneration
                const assertCurrent = () => {
                  if (owner.catalogGeneration !== generation || owner.clients.get(serverName) !== client
                    || owner.staleServers.has(serverName) || owner.toolDigests.get(qualifiedName) !== digest
                    || client instanceof ManagedMcpOnDemand && !client.catalogueValid) {
                    throw new ManagedMcpCallError('catalog_changed')
                  }
                }
                const invoke = (actual: Client) => actual.callTool({ name: mcpTool.name, arguments: merged,
                  ...(this.standardDesktopServers.has(serverName) && context.computerUseCredential ? { _meta: { crabot_computer_use_token: context.computerUseCredential } } : {}),
                }, undefined, { signal: controller.signal, timeout: MCP_CALL_TIMEOUT_MS })
                const authorize = async () => {
                  try {
                    if (await context.authorizeMcpCall?.() === true) return
                  } catch { /* Current authority was unavailable. */ }
                  throw new ManagedMcpCallError('permission_changed')
                }
                let result
                try {
                  if (client instanceof ManagedMcpOnDemand) {
                    await authorize()
                    assertCurrent()
                    result = await client.use(controller.signal, async connection => {
                      assertCurrent()
                      if (connection.transport instanceof PersonalMcpTransport) {
                        await authorize()
                        assertCurrent()
                        if (controller.signal.aborted) throw new ManagedMcpCallError('cancelled')
                        return invoke(connection.client)
                      }
                      return connection.transport.runToolCall(mcpTool.name, controller, assertCurrent, () => invoke(connection.client), authorize)
                    })
                  } else {
                    const transport = client.transport
                    result = transport instanceof ManagedMcpTransport
                      ? await transport.runToolCall(mcpTool.name, controller, assertCurrent, () => invoke(client))
                      : await invoke(client)
                  }
                } catch (error) {
                  if (timedOut && error instanceof ManagedMcpCallError && error.code === 'outcome_unknown') return {
                    output: error.message, isError: true,
                    traceMetadata: { mcp_status: error.code, mcp_timed_out: true },
                  }
                  if (timedOut) return {
                    output: 'MCP_TIMEOUT',
                    isError: true,
                    traceMetadata: { mcp_status: 'timeout', mcp_timed_out: true },
                  }
                  throw error
                } finally {
                  clearTimeout(timeout)
                  context.abortSignal?.removeEventListener('abort', abort)
                }
                if (timedOut) return {
                  output: 'MCP_TIMEOUT',
                  isError: true,
                  traceMetadata: { mcp_status: 'timeout', mcp_timed_out: true },
                }
                if (mcpTool.outputSchema && !result.isError) {
                  const structured = (result as { structuredContent?: unknown }).structuredContent
                  const validatedOutput = outputValidator?.(structured)
                  if (!validatedOutput?.valid) return {
                    output: 'MCP_OUTPUT_INVALID',
                    isError: true,
                    traceMetadata: { mcp_status: 'output_invalid' },
                  }
                }
                const contentArray = Array.isArray(result.content)
                  ? result.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>
                  : []
                const structured = (result as { structuredContent?: Record<string, unknown> }).structuredContent
                if (this.standardDesktopServers.has(serverName) && structured) {
                  const json = JSON.stringify(structured)
                  if (!contentArray.some(block => block.type === 'text' && block.text === json)) contentArray.unshift({ type: 'text', text: json })
                }
                let textBytes = 0
                let textTruncated = false
                const texts: string[] = []
                const images: Array<{ media_type: string; data: string }> = []
                const markers: string[] = []
                for (const content of contentArray) {
                  if (content.type === 'text' && typeof content.text === 'string' && content.text.length > 0) {
                    const remaining = MAX_TEXT_OUTPUT_BYTES - textBytes
                    if (remaining <= 0) {
                      textTruncated = true
                      continue
                    }
                    const bytes = Buffer.byteLength(content.text, 'utf8')
                    if (bytes <= remaining) {
                      texts.push(content.text)
                      textBytes += bytes
                    } else {
                      texts.push(truncateUtf8(content.text, remaining))
                      textBytes = MAX_TEXT_OUTPUT_BYTES
                      textTruncated = true
                    }
                  } else if (content.type === 'image' && typeof content.data === 'string') {
                    if (images.length >= MAX_IMAGE_OUTPUTS) {
                      markers.push(`[image omitted: maximum ${MAX_IMAGE_OUTPUTS} images]`)
                    } else if (decodeImageData(content.data)) {
                      images.push({ media_type: content.mimeType ?? 'image/png', data: content.data })
                    } else {
                      markers.push('[image omitted: invalid or over limit]')
                    }
                  } else if (content.type === 'resource_link') {
                    markers.push('[resource link omitted: fetch is not automatic]')
                  } else if (content.type === 'audio') {
                    markers.push('[audio omitted: unsupported for Manager tool output]')
                  } else if (content.type !== 'text') {
                    markers.push(`[unsupported MCP content block: ${content.type || 'unknown'}]`)
                  }
                }

                const output = capWithMarker([
                    texts.join('\n') || (images.length > 0 ? '[Image captured]' : '(empty)'),
                    ...(textTruncated ? ['[output truncated]'] : []),
                    ...markers,
                  ].join('\n'), MAX_TEXT_OUTPUT_BYTES, () => '\n[output truncated]')
                return {
                  output: output.content,
                  images: images.length > 0 ? images : undefined,
                  isError: !!result.isError,
                  traceMetadata: {
                    ...(this.standardDesktopServers.has(serverName) && structured ? {
                      computer_use_effect: typeof structured.effect === 'string' ? structured.effect : undefined,
                      computer_use_status: typeof structured.status === 'string' ? structured.status : undefined,
                      computer_use_code: typeof structured.code === 'string' ? structured.code : undefined,
                      computer_use_path: typeof structured.path === 'string' ? structured.path : undefined,
                      computer_use_route: typeof structured.route === 'string' ? structured.route : undefined,
                      computer_use_verified: typeof structured.verified === 'boolean' ? structured.verified : undefined,
                      computer_use_pid: typeof merged.pid === 'number' ? merged.pid : undefined,
                      computer_use_window_id: typeof merged.window_id === 'number' ? merged.window_id : undefined,
                      computer_use_steps: Array.isArray(structured.steps) ? JSON.stringify(structured.steps) : undefined,
                    } : {}),
                    mcp_status: result.isError ? 'error' : 'completed',
                    mcp_output_truncated: textTruncated || output.truncated,
                    mcp_content_blocks_omitted: markers.length > 0,
                  },
                }
              } catch (error) {
                if (this.standardDesktopServers.has(serverName) && context.abortSignal?.aborted) return {
                  output: JSON.stringify({ code: 'COMPUTER_USE_CANCELLED_UNKNOWN', effect: 'unknown' }), isError: true,
                  traceMetadata: { mcp_status: 'error', computer_use_effect: 'unknown' },
                }
                const msg = error instanceof Error ? error.message : String(error)
                return { output: msg, isError: true,
                  traceMetadata: { mcp_status: error instanceof ManagedMcpCallError ? error.code : 'error' } }
              }
            },
          })
          if (parallelRead) Object.assign(definition, { [managedMcpParallelRead]: true })
          tools.push(definition)
        }
        catalogs.set(serverName, catalog)
      } catch (error) {
        if (this.clients.get(serverName) !== client || this.catalogGeneration !== nextGeneration - 1) return
        for (const tool of tools.splice(serverStart)) {
          digests.delete(tool.name)
          qualifiedNames.delete(tool.name)
        }
        const msg = error instanceof Error ? error.message : String(error)
        console.error(`[McpConnector] Failed to list tools from "${serverName}": ${msg}`)
        this.staleServers.add(serverName)
        failedServers.add(serverName)
        this.setServerStatus(serverName, {
          status: 'error',
          tool_count: 0,
          last_error: sanitizeConnectorError(msg),
        })
      }
    }

    // A connection replacement/disconnect may have completed while tools/list was in flight.
    if (this.refreshRequested || this.refreshTarget || this.catalogGeneration !== nextGeneration - 1
      || [...clients].some(([name, client]) => this.clients.get(name) !== client)) return
    // Existing snapshots remain atomic on refresh failure. At first connection,
    // a bad server must not suppress other servers' complete validated catalogs.
    if (nameCollision || (failedServers.size > 0 && (this.cachedTools.length > 0 || tools.length === 0))) return

    tools.sort((a, b) => a.name.localeCompare(b.name))
    this.cachedTools = tools
    this.serverCatalogs.clear()
    for (const [name, catalog] of catalogs) this.serverCatalogs.set(name, catalog)
    this.toolDigests.clear()
    for (const [name, digest] of digests) this.toolDigests.set(name, digest)
    this.catalogGeneration = nextGeneration
    this.staleServers.clear()
    for (const serverName of failedServers) this.staleServers.add(serverName)
    const countByServer = new Map<string, number>()
    for (const tool of tools) {
      const serverName = tool.traceMetadata?.mcp_server
      if (typeof serverName === 'string') countByServer.set(serverName, (countByServer.get(serverName) ?? 0) + 1)
    }
    for (const serverName of clients.keys()) {
      if (failedServers.has(serverName)) continue
      const client = clients.get(serverName)
      if (client instanceof ManagedMcpOnDemand) {
        this.serverStatuses.set(serverName, client.status)
        continue
      }
      const prev = this.serverStatuses.get(serverName)
      this.setServerStatus(serverName, {
        status: 'connected',
        tool_count: countByServer.get(serverName) ?? 0,
        ...(prev?.last_connected_at ? { last_connected_at: prev.last_connected_at } : {}),
      })
    }
  }

  /** Get all tools (cached — no network calls) */
  getAllTools(): ToolDefinition[] {
    return this.cachedTools.flatMap((tool) => {
      const serverName = tool.traceMetadata?.mcp_server
      if (typeof serverName !== 'string' || this.staleServers.has(serverName)) return []
      const connection = this.clients.get(serverName)
      if (!(connection instanceof ManagedMcpOnDemand)) return [tool]
      if (!connection.catalogueValid) return []
      const name = tool.traceMetadata?.mcp_tool
      const readOnly = typeof name === 'string' && connection.transport instanceof ManagedMcpTransport
        && connection.transport.allowsParallelRead(name)
      return [{ ...tool, isReadOnly: readOnly, [managedMcpParallelRead]: readOnly }]
    })
  }

  get generation(): number {
    return this.catalogGeneration
  }

  getToolDefinitionDigest(name: string): string | undefined {
    return this.toolDigests.get(name)
  }

  getClient(name: string): Client | undefined {
    const connection = this.clients.get(name)
    return connection instanceof ManagedMcpOnDemand ? connection.client : connection
  }

  get count(): number {
    return [...this.clients.values()].filter(connection => !(connection instanceof ManagedMcpOnDemand) || connection.client).length
  }

  /** Add only the missing owned desktop bridge; other client processes stay live. */
  async connectComputerUse(config: MCPServerConfig, current: () => boolean): Promise<void> {
    if (!isManagedComputerUse(config)) throw new Error('COMPUTER_USE_HOST_REQUIRED')
    if (this.clients.has(config.name) || !current()) return
    const generation = this.catalogGeneration
    await this.connectOne(config)
    const client = this.clients.get(config.name)
    if (!current() || this.catalogGeneration !== generation) {
      if (client && this.clients.get(config.name) === client) this.clients.delete(config.name)
      await client?.close()
      return
    }
    await this.refreshToolCache()
    if (!current() && client && this.clients.get(config.name) === client) {
      this.clients.delete(config.name)
      this.markServerStale(config.name)
      await client.close()
    }
  }

  private setServerStatus(
    serverName: string,
    patch: Omit<McpServerLiveStatus, 'name' | 'last_updated_at'>,
  ): void {
    const prev = this.serverStatuses.get(serverName)
    this.serverStatuses.set(serverName, {
      name: serverName,
      status: patch.status,
      tool_count: patch.tool_count,
      ...(patch.last_error !== undefined ? { last_error: patch.last_error } : {}),
      ...(patch.last_connected_at ?? prev?.last_connected_at
        ? { last_connected_at: patch.last_connected_at ?? prev?.last_connected_at }
        : {}),
      last_updated_at: new Date().toISOString(),
    })
  }

  getPausedCallServerNames(): string[] {
    return [...this.clients].flatMap(([name, client]) => {
      const transport = client.transport
      return transport instanceof ManagedMcpTransport && transport.pausedCalls ? [name] : []
    })
  }

  getServerStatuses(): McpServerLiveStatus[] {
    return Array.from(this.serverStatuses.values(), status => {
      const connection = this.clients.get(status.name)
      if (connection instanceof ManagedMcpOnDemand && !this.staleServers.has(status.name)) return connection.status
      const transport = connection?.transport
      const paused = transport instanceof ManagedMcpTransport ? transport.pausedCalls : undefined
      return paused ? { ...status, last_error: paused } : status
    }).sort((a, b) => a.name.localeCompare(b.name))
  }

  private runWithServerLock<T>(serverName: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.serverLocks.get(serverName) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const cleanup = next.then(() => undefined, () => undefined)
    this.serverLocks.set(serverName, cleanup)
    void cleanup.finally(() => {
      if (this.serverLocks.get(serverName) === cleanup) this.serverLocks.delete(serverName)
    })
    return next
  }

  /** Atomically disconnect and reconnect ONLY the target MCP server without disrupting siblings. */
  async reconnectOne(config: MCPServerConfig): Promise<McpServerLiveStatus> {
    assertMcpName(config.name, 'MCP server name')
    const signal = this.connectionEpoch.signal
    return this.runWithServerLock(config.name, async () => {
      if (signal.aborted) throw new Error('MCP_CATALOG_CHANGED')
      const prevClient = this.clients.get(config.name)
      if (prevClient instanceof ManagedMcpOnDemand && this.configDigests.get(config.name) === configDigest(config)) {
        try {
          await prevClient.restart(signal)
        } catch {
          if (signal.aborted) throw new Error('MCP_CATALOG_CHANGED')
          return prevClient.status
        }
        await this.refreshToolCache()
        if (signal.aborted) throw new Error('MCP_CATALOG_CHANGED')
        return prevClient.status
      }
      if (prevClient) {
        if (prevClient instanceof ManagedMcpOnDemand) {
          try { await prevClient.close() } catch { return prevClient.status }
        }
        this.clients.delete(config.name)
        this.markServerStale(config.name)
        if (!(prevClient instanceof ManagedMcpOnDemand)) {
          try { await prevClient.close() } catch { /* Existing eager connection path. */ }
        }
      }
      if (signal.aborted) throw new Error('MCP_CATALOG_CHANGED')

      if (config.description) this.serverDescriptions.set(config.name, config.description)
      else this.serverDescriptions.delete(config.name)
      if (config.tool_defaults) this.toolDefaultsMap.set(config.name, config.tool_defaults)
      else this.toolDefaultsMap.delete(config.name)
      if (!isManagedComputerUse(config)) this.standardDesktopServers.delete(config.name)

      try {
        await this.connectOne(config)
        const connection = this.clients.get(config.name)
        if (connection instanceof ManagedMcpOnDemand) await connection.restart(signal)
      } catch (error) {
        if (signal.aborted) throw new Error('MCP_CATALOG_CHANGED')
        const msg = error instanceof Error ? error.message : String(error)
        this.setServerStatus(config.name, {
          status: 'error',
          tool_count: 0,
          last_error: sanitizeConnectorError(msg),
        })
        await this.refreshToolCache().catch(() => undefined)
        if (signal.aborted) throw new Error('MCP_CATALOG_CHANGED')
        return this.serverStatuses.get(config.name)!
      }

      await this.refreshToolCache()
      if (signal.aborted) throw new Error('MCP_CATALOG_CHANGED')
      return this.serverStatuses.get(config.name) ?? {
        name: config.name,
        status: 'connected',
        tool_count: 0,
        last_updated_at: new Date().toISOString(),
      }
    })
  }

  private markServerStale(serverName: string): void {
    this.staleServers.add(serverName)
  }

  /** Prepare the new connection set before replacing the live clients. */
  async reconnect(newConfigs: ReadonlyArray<MCPServerConfig>): Promise<void> {
    const epoch = this.connectionEpoch
    const candidate = await McpConnector.prepare(newConfigs, this.stdioTransportFactory, epoch.signal, undefined, this.builtinCatalogue)
    try {
      if (epoch !== this.connectionEpoch) throw stdioUnavailable()
      await this.replaceWith(candidate)
    } catch (error) {
      await candidate.disconnectAll().catch(() => undefined)
      throw error
    }
  }

  async disconnectAll(): Promise<void> {
    this.readyForAdoption = false
    this.cancelPendingConnections()
    const entries = [...this.clients].filter(([name, client]) => this.borrowedCatalogs.get(name)?.client !== client)
    this.clients.clear()
    this.configDigests.clear()
    this.serverCatalogs.clear()
    this.borrowedCatalogs.clear()
    this.cachedTools = []
    this.standardDesktopServers.clear()
    this.catalogGeneration += 1
    this.toolDigests.clear()
    this.staleServers.clear()
    for (const [name] of entries) {
      this.setServerStatus(name, { status: 'disconnected', tool_count: 0 })
    }

    await Promise.allSettled(
      entries.map(async ([name, client]) => {
        try { await client.close() } catch (error) {
          const msg = error instanceof Error ? error.message : String(error)
          console.error(`[McpConnector] Error disconnecting "${name}": ${msg}`)
        }
      })
    )
  }
}
