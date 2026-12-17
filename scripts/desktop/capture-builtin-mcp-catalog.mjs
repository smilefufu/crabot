// Release build only. Discover fixed tools without performing any tool calls.
import { promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const [stagedCore, output] = process.argv.slice(2)
const root = path.resolve(stagedCore)
const require = createRequire(path.join(root, 'crabot-agent/package.json'))
const product = require(path.join(root, 'scripts/lib/product-runtime.cjs'))
const scrapling = require(path.join(root, 'scripts/lib/scrapling-runtime.cjs'))
const { executables: { node } } = product.loadProductRuntime(root, { required: true })
const { directory: scraplingDirectory, manifest: scraplingManifest } = scrapling.loadRuntime(root)
const { Client } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/index.js')).href)
const { StdioClientTransport } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href)

const scratch = await fs.mkdtemp(path.join(tmpdir(), 'crabot-mcp-catalog-'))
const allowedBytes = 256 * 1024
const allowedTools = 64
const requestOptions = { timeout: 10_000 }

async function discover(name, command, args) {
  const cwd = path.join(scratch, name)
  await fs.mkdir(cwd, { mode: 0o700 })
  const windows = process.platform === 'win32'
  const systemPaths = windows ? [path.join(process.env.SYSTEMROOT, 'System32')] : ['/usr/bin', '/bin']
  const transport = new StdioClientTransport({
    command, args, cwd, stderr: 'ignore',
    env: {
      HOME: cwd,
      PATH: [path.dirname(node), ...systemPaths].join(path.delimiter),
      ...(windows ? {
        USERPROFILE: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, TEMP: cwd, TMP: cwd,
        HOMEDRIVE: path.parse(cwd).root.slice(0, -1), HOMEPATH: cwd.slice(path.parse(cwd).root.length - 1),
      } : { TMPDIR: cwd }),
      LANG: 'C.UTF-8',
      XDG_CACHE_HOME: cwd,
      CRABOT_SCRAPLING_DATA_DIR: cwd,
      CRABOT_SCRAPLING_SYSTEM: process.platform === 'linux' ? '1' : '0',
      PYTHONNOUSERSITE: '1',
      PYTHONDONTWRITEBYTECODE: '1',
    },
  })
  const client = new Client({ name: 'crabot-builtin-mcp-catalog', version: '1.0.0' })
  try {
    await client.connect(transport, requestOptions)
    const tools = new Map()
    const cursors = new Set()
    let cursor
    do {
      const page = await client.listTools(cursor ? { cursor } : undefined, requestOptions)
      for (const tool of page.tools) {
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(tool.name) || tools.has(tool.name) || tools.size >= allowedTools) {
          throw new Error(`Invalid fixed MCP catalogue from ${name}`)
        }
        const { description = '', inputSchema, outputSchema } = tool
        tools.set(tool.name, { name: tool.name, description, inputSchema, ...(outputSchema === undefined ? {} : { outputSchema }) })
      }
      cursor = page.nextCursor
      if (cursor && (cursors.size >= allowedTools || cursors.has(cursor))) throw new Error(`Invalid fixed MCP pagination from ${name}`)
      if (cursor) cursors.add(cursor)
    } while (cursor)
    if (!tools.size) throw new Error(`Missing fixed MCP tools from ${name}`)
    return [...tools.keys()].sort().map(tool => tools.get(tool))
  } finally {
    await client.close()
  }
}

try {
  const lsp = await discover('lsp', node, [path.join(root, 'crabot-mcp-tools/dist/lsp/main.js')])
  const browser = await discover('scrapling', path.join(scraplingDirectory, scraplingManifest.command),
    ['-I', '-B', path.join(scraplingDirectory, 'server.py')])
  const catalogue = JSON.stringify({ schema_version: 1, servers: { lsp, scrapling: browser } }) + '\n'
  if (Buffer.byteLength(catalogue) > allowedBytes) throw new Error('Fixed MCP catalogue exceeds its byte limit')
  await fs.writeFile(output, catalogue, { flag: 'wx', mode: 0o644 })
} finally {
  await fs.rm(scratch, { recursive: true, force: true })
}
