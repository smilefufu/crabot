import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { ListToolsResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { sha256CanonicalJson } from 'crabot-shared'
import type { MCPServerConfig } from '../types.js'
import { ManagedMcpCallError } from './managed-mcp-calls.js'

const servers = ['git', 'lsp', 'scrapling'] as const
type BuiltinServer = typeof servers[number]
export type McpToolSchema = {
  name: string
  description?: string
  inputSchema?: unknown
  outputSchema?: unknown
}
export type BuiltinMcpCatalogue = (config: MCPServerConfig) => readonly McpToolSchema[] | undefined

export function mcpCatalogueDigest(tools: readonly McpToolSchema[]): string {
  return sha256CanonicalJson(tools.map(({ name, description = '', inputSchema, outputSchema }) => ({
    name, description, inputSchema, ...(outputSchema === undefined ? {} : { outputSchema }),
  })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function readCatalogue(root: string): Record<BuiltinServer, Tool[]> {
  const file = openSync(path.join(root, 'builtin-mcp-catalog.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(file)
    if (!info.isFile() || info.size === 0 || info.size > 256 * 1024 || info.mode & 0o022) throw new Error('Invalid MCP catalogue file')
    const catalogue = JSON.parse(readFileSync(file, 'utf8'))
    if (catalogue?.schema_version !== 1 || Object.keys(catalogue.servers ?? {}).sort().join(',') !== servers.join(',')) {
      throw new Error('Invalid fixed MCP catalogue')
    }
    const readServer = (name: BuiltinServer) => {
      const { tools } = ListToolsResultSchema.parse({ tools: catalogue.servers[name] })
      if (tools.length < 1 || tools.length > 64 || tools.some(tool => !/^[A-Za-z0-9_-]{1,128}$/.test(tool.name))
        || new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error('Invalid fixed MCP definitions')
      return tools
    }
    return { git: readServer('git'), lsp: readServer('lsp'), scrapling: readServer('scrapling') }
  } finally {
    closeSync(file)
  }
}

// The managed Agent uses the release catalogue to discover tools without starting a work domain.
export function createBuiltinMcpCatalogue(root: string, dataDir: string): BuiltinMcpCatalogue {
  let catalogue: Record<BuiltinServer, Tool[]> | undefined
  return config => {
    if (config.transport !== 'stdio' || config.url !== undefined || config.headers !== undefined) return
    const { name } = config
    if (name === 'git' || name === 'lsp') {
      if (config.command !== 'node' || config.args?.length !== 1 || config.args[0] !== path.join(root, 'crabot-mcp-tools', 'dist', name, 'main.js')
        || Object.keys(config.env ?? {}).length !== 0) return
    } else if (name === 'scrapling') {
      if (config.args?.length !== 3 || config.args[0] !== '-I' || config.args[1] !== '-B') return
      const { resolveScraplingConfig } = require(path.join(root, 'scripts/lib/scrapling-runtime.cjs'))
      const standard = { is_builtin: true, name, transport: 'stdio', command: 'scrapling', args: ['mcp'] } as const
      const expected = resolveScraplingConfig(root, dataDir, standard, standard) as MCPServerConfig
      if (config.command !== expected.command || config.args[2] !== expected.args![2]
        || sha256CanonicalJson(config.env ?? {}) !== sha256CanonicalJson(expected.env)
        || expected.env?.CRABOT_SCRAPLING_SYSTEM !== '1') return
    } else {
      return
    }
    try {
      catalogue ??= readCatalogue(root)
      return catalogue[name]
    } catch {
      throw new ManagedMcpCallError('catalog_unavailable')
    }
  }
}
