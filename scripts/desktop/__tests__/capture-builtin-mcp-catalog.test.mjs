import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const capture = fileURLToPath(new URL('../capture-builtin-mcp-catalog.mjs', import.meta.url))

async function candidate(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'crabot staged core-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const output = path.join(root, 'builtin-mcp-catalog.json')
  const lib = path.join(root, 'scripts/lib')
  const sdk = path.join(root, 'crabot-agent/node_modules/@modelcontextprotocol/sdk/client')
  await fs.mkdir(lib, { recursive: true })
  await fs.mkdir(sdk, { recursive: true })
  await fs.writeFile(path.join(lib, 'product-runtime.cjs'), 'exports.loadProductRuntime = () => ({ executables: { node: process.execPath } })')
  await fs.writeFile(path.join(lib, 'scrapling-runtime.cjs'), 'exports.loadRuntime = directory => ({ directory, manifest: { command: "python" } })')
  await fs.writeFile(path.join(sdk, 'stdio.js'), 'exports.StdioClientTransport = class { constructor(params) { Object.assign(this, params) } }')
  await fs.writeFile(path.join(sdk, 'index.js'), `
    const path = require('node:path'), fs = require('node:fs')
    exports.Client = class {
      async connect({command, args, cwd, env}) {
        this.name = path.basename(cwd)
        fs.appendFileSync('starts', JSON.stringify({command, args, cwd, env, empty: !fs.readdirSync(cwd).length}) + '\\n')
      }
      async listTools() {
        const tool = { name: this.name + '_query', inputSchema: { type: 'object' } }
        if (this.name === 'scrapling') {
          if (process.env.ERROR_CASE === 'missing') return { tools: [] }
          if (process.env.ERROR_CASE === 'repeat') return { tools: [tool, tool] }
          if (process.env.ERROR_CASE === 'large') tool.description = '你'.repeat(90000)
        }
        return { tools: [tool] }
      }
      async close() {}
    }
  `)
  const run = (failure = '') => execFileSync(process.execPath, [capture, root, output],
    { cwd: root, stdio: 'pipe', timeout: 10000, env: { ...process.env, ERROR_CASE: failure } })
  return { root, output, run }
}

test('captures only the two staged programs in separate empty profiles without calling tools', async t => {
  const { root, output, run } = await candidate(t)
  run()
  const { schema_version, servers } = JSON.parse(await fs.readFile(output, 'utf8'))
  assert.equal(schema_version, 1)
  assert.deepEqual(Object.keys(servers), ['lsp', 'scrapling'])
  const starts = (await fs.readFile(path.join(root, 'starts'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(starts.map(({ command, args }) => [command, args]), [
    [process.execPath, [path.join(root, 'crabot-mcp-tools/dist/lsp/main.js')]],
    [path.join(root, 'python'), ['-I', '-B', path.join(root, 'server.py')]],
  ])
  for (const { cwd, env, empty } of starts) {
    assert.equal(servers[path.basename(cwd)][0].name, path.basename(cwd) + '_query')
    assert.equal(empty, true)
    assert.equal(env.PATH.split(path.delimiter)[0], path.dirname(process.execPath))
    assert.equal(env.CRABOT_SCRAPLING_SYSTEM, process.platform === 'linux' ? '1' : '0')
    const profile = process.platform === 'win32' ? ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'] : ['TMPDIR']
    for (const name of ['HOME', 'XDG_CACHE_HOME', 'CRABOT_SCRAPLING_DATA_DIR', ...profile]) assert.equal(env[name], cwd)
    await assert.rejects(fs.stat(cwd), { code: 'ENOENT' })
  }
})

test('never publishes a partial, ambiguous or oversized catalogue', async t => {
  const { output, run } = await candidate(t)
  for (const failure of ['missing', 'repeat', 'large']) {
    assert.throws(() => run(failure), /fixed MCP/i)
    await assert.rejects(fs.stat(output), { code: 'ENOENT' })
  }
})
