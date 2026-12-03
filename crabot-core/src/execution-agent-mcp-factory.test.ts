import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentMcpRequest } from 'crabot-shared'
import { beginAgentMcpDomain } from './execution-agent-mcp-factory.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'

const temporary: string[] = []
afterEach(() => { vi.restoreAllMocks();for (const p of temporary.splice(0)) fs.rmSync(p, { recursive: true, force: true }) })
const owner = { instance_id: 'a'.repeat(64), runtime_id: 'b'.repeat(64) }

function fixture() {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'crabot-scrapling-domain-'));temporary.push(parent)
  const root = path.join(parent, 'installed'), oldData = path.join(parent, 'private-data')
  fs.mkdirSync(root)
  fs.cpSync(path.resolve(__dirname, '../../scripts/scrapling'), path.join(root, 'scripts/scrapling'), { recursive: true })
  fs.mkdirSync(path.join(root, 'scripts/lib'), { recursive: true })
  for (const name of ['scrapling-runtime.cjs', 'scrapling-prepare.mjs', 'scrapling-python-cache.mjs']) {
    fs.copyFileSync(path.resolve(__dirname, '../../scripts/lib', name), path.join(root, 'scripts/lib', name))
  }
  // Resolver shape fixture only. No Python/browser or actual domain is executed by this test.
  const runtime = require('../../scripts/lib/scrapling-runtime.cjs'), directory = path.join(root, '.scrapling-runtime-fixture'), files: Record<string, unknown> = {}
  fs.mkdirSync(directory)
  for (const name of ['python-launcher', 'node-launcher', 'chromium-launcher', 'server.py']) {
    fs.writeFileSync(path.join(directory, name), name)
    files[name] = { size: Buffer.byteLength(name), sha256: createHash('sha256').update(name).digest('hex') }
  }
  fs.writeFileSync(path.join(directory, 'ready.json'), JSON.stringify({ platform: process.platform, arch: process.arch,
    fingerprint: runtime.fingerprint(root), files, command: 'python-launcher', node: 'node-launcher', browser: 'chromium-launcher' }))
  fs.writeFileSync(path.join(root, 'scrapling-runtime.json'), JSON.stringify({ directory: path.basename(directory) }))
  fs.mkdirSync(path.join(oldData, 'scrapling'), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(oldData, 'scrapling/original'), 'old-cache-kept')
  const resolved = runtime.resolveScraplingConfig(root, oldData, { name: 'scrapling', is_builtin: true, command: 'scrapling', args: ['mcp'] },
    { name: 'scrapling', command: 'scrapling', args: ['mcp'], env: { PRIVATE: 'unchanged\n$()`' } })
  const request: Extract<AgentMcpRequest, { operation: 'open' }> = { operation: 'open', preparation_id: 'a0000000-0000-4000-8000-000000000001',
    server_name: 'scrapling', command: resolved.command, args: resolved.args, env: resolved.env }
  const client = { call: vi.fn(async () => ({ owner, state: 'ready', reason_codes: [] })), close: vi.fn() }
  const open = vi.spyOn(ExecutionDomainChannel, 'open').mockResolvedValue({} as ExecutionDomainChannel)
  const start = async () => beginAgentMcpDomain(root, async () => client as any, request, new AbortController().signal, owner, { memory_bytes: 1024 ** 3, pids: 192 }).channel
  return { parent, root, oldData, request, client, open, start }
}

describe('standard Scrapling domain cache adaptation', () => {
  it('uses the existing private workspace cache without migrating or modifying the original config', async () => {
    const f = fixture()
    f.request.env.CRABOT_SCRAPLING_SYSTEM = '0'
    const original = structuredClone(f.request)
    await f.start()
    const launch = f.open.mock.calls[0][3]
    expect(launch.env.CRABOT_SCRAPLING_DATA_DIR).toBe('/workspace/.crabot-mcp')
    expect(launch.env).toEqual({ ...original.env, CRABOT_SCRAPLING_DATA_DIR: '/workspace/.crabot-mcp', CRABOT_SCRAPLING_SYSTEM: '1' })
    expect(launch.argv.slice(1, 3)).toEqual(['-I', '-B'])
    expect(launch.argv[0]).toBe('/opt/crabot-runtime/.scrapling-runtime-fixture/python-launcher')
    expect(f.request).toEqual(original)
    expect(fs.readFileSync(path.join(f.oldData, 'scrapling/original'), 'utf8')).toBe('old-cache-kept')
    expect(fs.existsSync(path.join(f.parent, 'workspace'))).toBe(false)
  })
  it.each(['command', 'args', 'script', 'name'])('preserves custom %s and its explicit environment', async changed => {
    const f = fixture()
    if (changed === 'command') f.request.command = '/custom/python'
    else if (changed === 'args') f.request.args = [...f.request.args, '--custom']
    else if (changed === 'script') f.request.args[2] = path.join(f.root, 'custom.py')
    else f.request.server_name = 'custom'
    const original = structuredClone(f.request.env)
    await f.start();expect(f.open.mock.calls[0][3].env).toEqual(original)
  })
  it('does not bypass the original owner and readiness checks', async () => {
    const f = fixture();f.client.call.mockResolvedValue({ owner: { ...owner, runtime_id: 'c'.repeat(64) }, state: 'ready', reason_codes: [] })
    await expect(f.start()).rejects.toHaveProperty('code', 'NOT_READY')
    expect(f.open).not.toHaveBeenCalled()
  })
  it('refuses a broken installed standard runtime before creating any domain', async () => {
    const f = fixture();fs.unlinkSync(path.join(f.root, '.scrapling-runtime-fixture/server.py'))
    await expect(f.start()).rejects.toThrow(/Scrapling runtime unavailable/)
    expect(f.open).not.toHaveBeenCalled();expect(f.client.close).toHaveBeenCalledOnce()
  })
})

describe('bundled Git call capacity', () => {
  it.each([
    ['matching installation', 1024 ** 3, 128, '', 2],
    ['less memory', 1024 ** 3 - 1, 128, '', 1],
    ['fewer PIDs', 1024 ** 3, 127, '', 1],
    ['custom script', 1024 ** 3, 128, 'args', 1],
    ['custom interpreter', 1024 ** 3, 128, 'command', 1],
    ['custom environment', 1024 ** 3, 128, 'env', 1],
    ['alias', 1024 ** 3, 128, 'server_name', 1],
  ] as const)('uses the original workload limits for %s', async (_case, memory_bytes, pids, field, expected) => {
    const root = '/fixed/installation'
    const request: Extract<AgentMcpRequest, { operation: 'open' }> = {
      operation: 'open', preparation_id: 'a0000000-0000-4000-8000-000000000001',
      server_name: 'git', command: 'node', args: [path.join(root, 'crabot-mcp-tools/dist/git/main.js')], env: {},
    }
    if (field === 'args') request.args = [path.join(root, 'custom.js')]
    if (field === 'command') request.command = 'nodejs'
    if (field === 'env') request.env = { CUSTOM: '1' }
    if (field === 'server_name') request.server_name = 'custom'
    const client = { call: vi.fn(async () => ({ owner, state: 'ready', reason_codes: [] })), close: vi.fn() }
    vi.spyOn(ExecutionDomainChannel, 'open').mockResolvedValue({} as ExecutionDomainChannel)
    const prepared = beginAgentMcpDomain(root, async () => client as any, request, new AbortController().signal, owner, { memory_bytes, pids })
    await prepared.channel
    expect(prepared.call_concurrency).toBe(expected)
  })
})
