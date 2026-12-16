import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentMcpRequest } from 'crabot-shared'
import { beginAgentMcpDomain, managedDesktopControlPollMs } from './execution-agent-mcp-factory.js'
import { ExecutionDomainChannel } from './execution-domain-channel.js'
import type { ExecutionControlDomain } from './execution-control-types.js'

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
  fs.mkdirSync(path.join(directory, 'packages'))
  for (const name of ['python-launcher', 'node-launcher', 'chromium-launcher', 'server.py',
    'packages/crabot_managed_display.py', 'packages/crabot_managed_desktop_stdio.py']) {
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
    expect(f.open.mock.calls[0][4].pollMs).toBe(100)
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
  it('does not treat a scheduling turn as proof that the MCP owner is ready', async () => {
    const f = fixture()
    const extra = { turn: { state: 'ready', turn_id: 'aeeb87be-cab1-45c1-a0d0-55da19ba751e', valid_for_ms: 200 } }
    f.client.call.mockResolvedValueOnce({ owner, state: 'ready', reason_codes: [], ...extra })
    await expect(f.start()).rejects.toHaveProperty('code', 'NOT_READY')
    expect(f.open).not.toHaveBeenCalled()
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

describe('authorized standard Scrapling desktop preparation', () => {
  const flag = '--crabot-desktop-stdio-v1'
  function desktopFixture() {
    const f = fixture()
    delete f.request.env.PRIVATE
    f.request.env.CRABOT_SCRAPLING_SYSTEM = '1'
    const raw = { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      assertCurrent: vi.fn(async () => {}), close: vi.fn(async () => {}), revokeInput: vi.fn() }
    f.open.mockImplementation(async (_client, _owner, _creation, _launch, _limits, _signal, onPreparing) => {
      const domain = raw as unknown as ExecutionDomainChannel
      onPreparing?.(domain)
      return domain
    })
    const grant = { dataDirectory: f.oldData, assertCurrent: vi.fn(), publish: vi.fn() }
    const begin = () => beginAgentMcpDomain(f.root, async () => f.client as any, f.request,
      new AbortController().signal, owner, { memory_bytes: 1024 ** 3, pids: 192 }, grant)
    return { ...f, raw, grant, begin }
  }

  it('does not take a desktop flag from the Agent', async () => {
    const f = fixture()
    f.request.args.push(flag)
    await expect(f.start()).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(f.open).not.toHaveBeenCalled()
  })

  it('publishes only once the original fixed work domain reports a prepared desktop', async () => {
    const f = desktopFixture()
    const preparation = f.begin()
    await vi.waitFor(() => expect(f.open).toHaveBeenCalledOnce())
    expect(f.open.mock.calls[0][3].argv).toEqual([
      '/opt/crabot-runtime/.scrapling-runtime-fixture/python-launcher', '-I', '-B',
      '/opt/crabot-runtime/.scrapling-runtime-fixture/server.py', flag,
    ])
    expect(f.open.mock.calls[0][3].env).toEqual({
      CRABOT_SCRAPLING_DATA_DIR: '/workspace/.crabot-mcp', CRABOT_SCRAPLING_SYSTEM: '1',
      PLAYWRIGHT_BROWSERS_PATH: '/opt/crabot-runtime/.scrapling-runtime-fixture/browsers',
      PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1',
    })
    expect(f.open.mock.calls[0][4].pollMs).toBe(managedDesktopControlPollMs)
    expect(f.grant.publish).not.toHaveBeenCalled()
    f.raw.stdout.write(Buffer.from([5, 0, 0, 0, 0]))
    const channel = await preparation.channel
    expect(f.grant.publish).toHaveBeenCalledOnce()
    expect(f.grant.publish).toHaveBeenCalledWith(channel)
    f.raw.stdout.end()
  })

  it('rejects altered launch environments and keeps an already created domain closable on revocation', async () => {
    const unsafe = desktopFixture()
    unsafe.request.env.PYTHONPATH = '/workspace/custom'
    await expect(unsafe.begin().channel).rejects.toHaveProperty('code', 'FORBIDDEN')
    expect(unsafe.open).not.toHaveBeenCalled()

    const revoked = desktopFixture()
    const preparation = revoked.begin()
    await vi.waitFor(() => expect(revoked.open).toHaveBeenCalledOnce())
    revoked.grant.assertCurrent.mockImplementation(() => { throw new Error('human grant revoked') })
    revoked.raw.stdout.write(Buffer.from([5, 0, 0, 0, 0]))
    await expect(preparation.channel).rejects.toThrow('human grant revoked')
    expect(revoked.grant.publish).not.toHaveBeenCalled()
    expect(revoked.client.close).not.toHaveBeenCalled()
    await preparation.stop()
    expect(revoked.raw.close).toHaveBeenCalledOnce()
    revoked.raw.stdout.end()
  })
})

describe('bundled LSP call capacity', () => {
  it.each([
    ['matching installation', 1024 ** 3, 128, '', 2],
    ['less memory', 1024 ** 3 - 1, 128, '', 1],
    ['fewer PIDs', 1024 ** 3, 127, '', 1],
    ['custom script', 1024 ** 3, 128, 'args', 1],
    ['custom interpreter', 1024 ** 3, 128, 'command', 1],
    ['custom environment', 1024 ** 3, 128, 'env', 1],
    ['retired Git service', 1024 ** 3, 128, 'retired', 1],
    ['alias', 1024 ** 3, 128, 'server_name', 1],
  ] as const)('uses the original workload limits for %s', async (_case, memory_bytes, pids, field, expected) => {
    const root = '/fixed/installation'
    const request: Extract<AgentMcpRequest, { operation: 'open' }> = {
      operation: 'open', preparation_id: 'a0000000-0000-4000-8000-000000000001',
      server_name: 'lsp', command: 'node', args: [path.join(root, 'crabot-mcp-tools/dist/lsp/main.js')], env: {},
    }
    if (field === 'retired') {
      request.server_name = 'git'
      request.args = [path.join(root, 'crabot-mcp-tools/dist/git/main.js')]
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

describe('original MCP stop after consumed metadata retirement', () => {
  function original(domainId = 'a0000000-0000-4000-8000-000000000002') {
    let currentOwner = { ...owner }, record: ExecutionControlDomain | null = null, stopUnknown = false
    const call = vi.fn(async (request: any) => {
      if (request.method === 'get_status') return { owner: currentOwner, state: 'ready', reason_codes: [] }
      if (request.method === 'create_domain') {
        record = { domain_id: domainId, execution_id: request.execution_id,
          state: 'ready', stop_requested: false, prior_runtime: false }
        return { ...record }
      }
      if (request.method === 'write_input') return { accepted: true, input_sequence: request.input_sequence }
      if (request.method === 'stop_domain') {
        if (stopUnknown || !record) throw new Error('Original stop unknown')
        record = { ...record, state: 'stopped', stop_requested: true };return { ...record }
      }
      if (request.method === 'inspect_execution' || request.method === 'get_domain') return record && { ...record }
      throw new Error('Unexpected operation')
    })
    const client = { call, close: vi.fn(), consumeStopped: vi.fn(async (stopped: ExecutionControlDomain) => {
      expect(stopped).toEqual(record)
      expect(stopped).toMatchObject({ state: 'stopped', stop_requested: true, prior_runtime: false })
      record = null
    }) }
    const preparation = beginAgentMcpDomain('/fixed/installation', async () => client as any, {
      operation: 'open', preparation_id: 'a0000000-0000-4000-8000-000000000001', server_name: 'lsp',
      command: 'node', args: ['/fixed/installation/crabot-mcp-tools/dist/lsp/main.js'], env: {},
    }, new AbortController().signal, owner, { memory_bytes: 1024 ** 3, pids: 192 })
    return { preparation, client, call, missing: () => record === null,
      loseRecord: () => { record = null;stopUnknown = true },
      replaceOwner: () => { currentOwner = { ...owner, runtime_id: 'c'.repeat(64) } } }
  }

  it('retains the actual original stop observation when its consumption removes the Root row', async () => {
    const f = original();await f.preparation.channel
    expect(await f.preparation.observeStopped()).toBe(false)
    await f.preparation.stop()
    expect(f.client.consumeStopped).toHaveBeenCalledOnce();expect(f.missing()).toBe(true)
    expect(await f.preparation.observeStopped()).toBe(true)
    expect(f.call.mock.calls.filter(([r]) => r.method === 'create_domain')).toHaveLength(1)
  })

  it('does not turn an absent record and an unknown original stop into an exit proof', async () => {
    const f = original();await f.preparation.channel;f.loseRecord()
    await expect(f.preparation.stop()).rejects.toThrow('OUTCOME_UNKNOWN')
    expect(f.client.consumeStopped).not.toHaveBeenCalled()
    expect(await f.preparation.observeStopped()).toBe(false)
  })

  it('rejects the retained original stop when the current Core owner has changed', async () => {
    const f = original();await f.preparation.channel;await f.preparation.stop();f.replaceOwner()
    expect(await f.preparation.observeStopped()).toBe(false)
  })

  it('retains the original MCP domain identity shape check after metadata is consumed', async () => {
    const f = original('unqualified-domain');await f.preparation.channel;await f.preparation.stop()
    expect(await f.preparation.observeStopped()).toBe(false)
  })
})
