import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import path from 'node:path'
import { ListToolsResultSchema, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { sha256CanonicalJson } from 'crabot-shared'
import type { MCPServerConfig } from '../types.js'
import { ManagedMcpCallError } from './managed-mcp-calls.js'

const servers = ['lsp', 'scrapling'] as const
const filename = 'builtin-mcp-catalog.json'
type BuiltinServer = typeof servers[number]
type Catalogue = Record<BuiltinServer, Tool[]>
type Entry = { type: string; size: number; sha256: string }
export type McpToolSchema = {
  name: string
  description?: string
  inputSchema?: unknown
  outputSchema?: unknown
}
export type BuiltinMcpCatalogue = (config: MCPServerConfig) => readonly McpToolSchema[] | Promise<readonly McpToolSchema[]> | undefined

export function mcpCatalogueDigest(tools: readonly McpToolSchema[]): string {
  return sha256CanonicalJson(tools.map(({ name, description = '', inputSchema, outputSchema }) => ({
    name, description, inputSchema, ...(outputSchema === undefined ? {} : { outputSchema }),
  })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

function readCatalogue(root: string, expected?: Entry): Catalogue {
  const target = path.join(root, filename)
  const file = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(file, { bigint: true })
    if (!info.isFile() || info.size === 0n || info.size > 256n * 1024n
      || (process.platform === 'win32' ? !require('../../../scripts/lib/process-identity.cjs').isOwnedFile(target) : info.mode & 0o022n)) {
      throw new Error('Invalid MCP catalogue file')
    }
    const size = Number(info.size), bytes = Buffer.alloc(size + 1)
    if (readSync(file, bytes) !== size) throw new Error('Incomplete MCP catalogue')
    const current = lstatSync(target, { bigint: true })
    if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino || current.size !== info.size) {
      throw new Error('MCP catalogue changed')
    }
    if (expected && (current.nlink !== 1n || expected.type !== 'file' || expected.size !== size
      || expected.sha256 !== createHash('sha256').update(bytes.subarray(0, size)).digest('hex'))) {
      throw new Error('MCP catalogue does not match the selected installation')
    }
    const catalogue = JSON.parse(bytes.toString('utf8', 0, size))
    if (catalogue?.schema_version !== 1 || Object.keys(catalogue.servers ?? {}).sort().join(',') !== servers.join(',')) {
      throw new Error('Invalid fixed MCP catalogue')
    }
    const readServer = (name: BuiltinServer) => {
      const { tools } = ListToolsResultSchema.parse({ tools: catalogue.servers[name] })
      if (tools.length < 1 || tools.length > 64 || tools.some(tool => !/^[A-Za-z0-9_-]{1,128}$/.test(tool.name))
        || new Set(tools.map(tool => tool.name)).size !== tools.length) throw new Error('Invalid fixed MCP definitions')
      return tools
    }
    return { lsp: readServer('lsp'), scrapling: readServer('scrapling') }
  } finally {
    closeSync(file)
  }
}

async function readPersonalCatalogue(root: string, dataDir: string): Promise<Catalogue> {
  const { readInstalledCoreInventory } = require('../../../scripts/lib/core-release.mjs')
  const { metadata, files } = await readInstalledCoreInventory(root)
  const { selectedHostInstallation } = require('../../../scripts/lib/system-host-execution.cjs')
  const selected = selectedHostInstallation(root, dataDir)
  if (!selected || (selected.id && selected.id !== metadata.inventory_sha256) || !files[filename]) {
    throw new Error('Missing MCP catalogue in the selected installation')
  }
  return readCatalogue(root, files[filename])
}

// Discovery uses the release catalogue and never starts a server.
export function createBuiltinMcpCatalogue(root: string, dataDir: string): BuiltinMcpCatalogue {
  let managed: Catalogue | undefined
  let reading: Promise<Catalogue> | undefined
  const unavailable = (): never => { throw new ManagedMcpCallError('catalog_unavailable') }
  return config => {
    if (config.transport !== 'stdio' || config.url !== undefined || config.headers !== undefined) return
    const { name } = config
    if (name === 'lsp') {
      if (config.command !== 'node' || config.args?.length !== 1 || config.args[0] !== path.join(root, 'crabot-mcp-tools', 'dist', name, 'main.js')
        || Object.keys(config.env ?? {}).length !== 0) return
    } else if (name === 'scrapling') {
      if (config.args?.length !== 3 || config.args[0] !== '-I' || config.args[1] !== '-B'
        || !config.args[2]?.startsWith(path.join(root, '.scrapling-runtime-')) || path.basename(config.args[2]) !== 'server.py') return
      const { resolveScraplingConfig } = require(path.join(root, 'scripts/lib/scrapling-runtime.cjs'))
      const standard = { is_builtin: true, name, transport: 'stdio', command: 'scrapling', args: ['mcp'] } as const
      const expected = resolveScraplingConfig(root, dataDir, standard, standard) as MCPServerConfig
      if (config.command !== expected.command || config.args[2] !== expected.args![2]
        || sha256CanonicalJson(config.env ?? {}) !== sha256CanonicalJson(expected.env)) return
    } else {
      return
    }
    try {
      const host = require('../../../scripts/lib/system-host-execution.cjs')
      const system = host.requiresManagedWork(root)
      if (name === 'scrapling' && config.env?.CRABOT_SCRAPLING_SYSTEM !== (system ? '1' : '0')) return unavailable()
      if (system) {
        managed ??= readCatalogue(root)
        return managed[name]
      }
      if (!host.selectedHostInstallation(root, dataDir)) return unavailable()
      // Share only concurrent reads. A later refresh must see replacement or removal.
      reading ??= readPersonalCatalogue(root, dataDir).finally(() => { reading = undefined })
      return reading.then(catalogue => catalogue[name], unavailable)
    } catch {
      return unavailable()
    }
  }
}
