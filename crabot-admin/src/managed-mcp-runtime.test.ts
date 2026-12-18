import { afterEach, describe, expect, it, vi } from 'vitest'
import * as childProcess from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { resolveManagedMcpConfig } from './managed-mcp-runtime.js'
import type { MCPServerRegistryEntry } from './mcp-skill-manager.js'

vi.mock('node:child_process', () => ({ execFile: vi.fn() }))

const entry = (id: string): MCPServerRegistryEntry => ({ id, name: id, transport: 'stdio', command: 'npx',
  managed_runtime: 'node', env: { MCP_TOKEN: 'own-mcp-token' }, enabled: true, is_builtin: false,
  is_essential: false, can_disable: true, created_at: '', updated_at: '' })
afterEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('async managed MCP preparation', () => {
  it('system managed release projects only the domain launcher and never executes host preparation', async () => {
    const coreRoot = path.resolve(__dirname, '../..')
    const cliLocation = require('../../scripts/lib/cli-location.cjs')
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
    vi.mocked(childProcess.execFile).mockImplementation(() => { throw new Error('Unexpected host environment preparation') })
    const selected = vi.spyOn(cliLocation, 'assertSelectedCli').mockReturnValue({ scope: 'system', selected: true })
    const exists = fs.existsSync
    vi.spyOn(fs, 'existsSync').mockImplementation(file => String(file).startsWith('/etc/crabot/') ? false : exists(file))
    const server = { ...entry('domain-only'), command: 'uvx', managed_runtime: 'python' as const, args: ['--offline', 'own-package'] }
    const result = await resolveManagedMcpConfig('/product', '/host-data', server, server)
    expect(childProcess.execFile).not.toHaveBeenCalled()
    expect(selected).toHaveBeenCalledWith(coreRoot)
    expect(result).toMatchObject({ command: 'node', args: [path.join(coreRoot, 'scripts/lib/managed-mcp-run.cjs'),
      server.id, 'python', 'uvx', '--offline', 'own-package'], env: server.env })
    expect(JSON.stringify(result)).not.toContain('/host-data')
    expect(server.command).toBe('uvx')
  })

  it('selected user installation runs bounded host preparation without leaking credentials', async () => {
    const coreRoot = path.resolve(__dirname, '../..')
    const cliLocation = require('../../scripts/lib/cli-location.cjs')
    vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
    const root = '/home/person/.crabot'
    const selected = vi.spyOn(cliLocation, 'assertSelectedCli').mockReturnValue(
      { scope: 'user', root, coreRoot: path.join(root, 'releases', 'a'.repeat(64)), selected: true })
    const exists = fs.existsSync
    vi.spyOn(fs, 'existsSync').mockImplementation(file => String(file).startsWith('/etc/crabot/') ? false : exists(file))
    const spawn = vi.mocked(childProcess.execFile).mockImplementation(((...args: any[]) => {
      args[3](null, JSON.stringify({ command: '/bundled/uvx', args: ['uvx-cli.js'], env: { PATH: '/managed/bin' } }))
    }) as any)
    const server = { ...entry('user-host'), command: 'uvx', managed_runtime: 'python' as const, args: ['--offline', 'own-package'] }
    const result = await resolveManagedMcpConfig('/product', '/host-data', server, server)
    expect(selected).toHaveBeenCalledWith(coreRoot)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ command: '/bundled/uvx', args: ['uvx-cli.js', '--offline', 'own-package'],
      env: { MCP_TOKEN: 'own-mcp-token', PATH: '/managed/bin' } })
  })

  it('deduplicates a concurrent preparation without sending MCP or Admin credentials to the helper', async () => {
    vi.stubEnv('CRABOT_ADMIN_PASSWORD', 'secret-admin-password')
    vi.stubEnv('CRABOT_CORE_AGENT_RUNTIME_BEARER', 'secret-internal-bearer')
    vi.stubEnv('APPLE_SIGNING_SECRET', 'secret-signing')
    let callback: any
    const spawn = vi.mocked(childProcess.execFile).mockImplementation(((...args: any[]) => {
      callback = args[3]
      expect(args[1].join(' ')).not.toMatch(/own-mcp-token|secret/)
      expect(args[2]).toMatchObject({ timeout: 130_000, windowsHide: true })
      expect(args[2].env).not.toHaveProperty('CRABOT_ADMIN_PASSWORD')
      expect(args[2].env).not.toHaveProperty('CRABOT_CORE_AGENT_RUNTIME_BEARER')
      expect(args[2].env).not.toHaveProperty('APPLE_SIGNING_SECRET')
    }) as any)
    const server = entry('deduplicate')
    const config = { ...server, args: ['--offline', 'probe'] }
    const first = resolveManagedMcpConfig('/product', '/data', server, config)
    const second = resolveManagedMcpConfig('/product', '/data', server, config)
    await vi.waitFor(() => expect(spawn).toHaveBeenCalledTimes(1))
    callback(null, JSON.stringify({ command: '/bundled/node', args: ['npx-cli.js'], env: { PATH: '/managed/bin' } }))
    const [a, b] = await Promise.all([first, second])
    expect(a).toEqual(b)
    expect(a).toMatchObject({ id: server.id, name: server.name, command: '/bundled/node',
      args: ['npx-cli.js', '--offline', 'probe'], env: { MCP_TOKEN: 'own-mcp-token', PATH: '/managed/bin' } })
  })

  it('retries a failed preparation, keeps other custom MCPs available and never exposes helper output', async () => {
    const spawn = vi.mocked(childProcess.execFile).mockImplementation(((...args: any[]) => {
      args[3](new Error('private-helper-output'), '', 'secret-stderr')
    }) as any)
    const server = entry('retry')
    const custom = { ...server, managed_runtime: undefined }
    expect(await resolveManagedMcpConfig('/product', '/data', custom, custom)).toBe(custom)
    for (let i = 0; i < 2; i++) {
      await expect(resolveManagedMcpConfig('/product', '/data', server, server)).rejects.toThrow('CRABOT_MCP_ENV_PREPARE_FAILED')
    }
    expect(spawn).toHaveBeenCalledTimes(2)
    expect(server).toMatchObject({ enabled: true, command: 'npx', managed_runtime: 'node' })
  })
})
