import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getBuiltinSubAgents } from './builtin-subagents.js'
import AdminModule from './index.js'
import { CoreAgentConfigMutationCoordinator, type ConfigMutationHooks } from './core-agent-config-revision-store.js'
import { MCPServerManager, type MCPServerRegistryEntry } from './mcp-skill-manager.js'
import { SubAgentManager } from './subagent-manager.js'

const unixGit = '/old/installation/crabot-mcp-tools/dist/git/main.js'
const official = (id: string, overrides: Partial<MCPServerRegistryEntry> = {}): MCPServerRegistryEntry => ({
  id, name: 'git', transport: 'stdio', command: 'node', args: [unixGit], is_builtin: true,
  enabled: true, can_disable: true, is_essential: false, created_at: 'one', updated_at: 'two', ...overrides,
})

describe('retired builtin Git MCP', () => {
  let dir: string
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-retired-git-')) })
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }) })

  it('does not seed Git in a fresh registry', async () => {
    const mcp = new MCPServerManager(dir)
    await mcp.initializeLoadOnly()
    await mcp.registerBuiltins('/new/installation/crabot-mcp-tools')
    expect(mcp.list().map(entry => entry.name).sort()).toEqual(['computer-use', 'lsp', 'scrapling'])
    expect(JSON.parse(await fs.readFile(path.join(dir, 'mcp-servers.json'), 'utf8')).some((e: MCPServerRegistryEntry) => e.name === 'git')).toBe(false)
  })

  it('hides only the original launch form through reload, ID management and import', async () => {
    const standard = [
      official('on'),
      official('legacy', { transport: undefined }),
      official('off', { enabled: false, args: ['C:\\old\\crabot-mcp-tools\\dist\\git\\main.js'] }),
    ]
    const custom = [
      official('user', { is_builtin: false }), official('launcher', { command: 'other-node' }),
      official('parameter', { args: [unixGit, '--custom'] }), official('env', { env: { MY_MODE: 'custom' } }),
      official('http', { transport: 'sse', url: 'https://example.invalid/mcp' }),
      official('managed', { managed_runtime: 'node' }), official('renamed', { name: 'other' }),
      official('foreign', { args: ['/own/git/main.js'] }),
      official('relative', { args: ['tools/crabot-mcp-tools/dist/git/main.js'] }),
      official('headers', { headers: { 'X-Custom': 'used' } }),
      official('on-as-name', { name: 'on', is_builtin: false }),
      official('malformed-env', { env: [] as unknown as Record<string, string> }),
    ]
    const file = path.join(dir, 'mcp-servers.json')
    await fs.writeFile(file, JSON.stringify([...standard, ...custom]))
    const mcp = new MCPServerManager(dir)
    await mcp.initializeLoadOnly()
    for (const entry of standard) {
      expect(mcp.get(entry.id)).toBeUndefined()
      await expect(mcp.update(entry.id, { command: 'changed' })).rejects.toThrow('not found')
      await expect(mcp.delete(entry.id)).rejects.toThrow('not found')
    }
    expect(mcp.list().map(e => e.id)).toEqual(custom.map(e => e.id))
    expect(mcp.list().map(e => mcp.toAgentConfig(e).id)).toEqual(custom.map(e => e.id))
    await mcp.registerBuiltins('/new/installation/crabot-mcp-tools')
    expect(await mcp.upsertById(official('archived'), 'overwrite')).toBe('imported')
    expect(await mcp.upsertById(official('archived'), 'skip')).toBe('skipped')
    await mcp.importFromJson(JSON.stringify({ mcpServers: { git: { command: 'my-git', args: ['start'] } } }))
    const admin = new AdminModule(
      { moduleId: 'admin-web', moduleType: 'admin', version: '1', protocolVersion: '1', port: 0, subscriptions: [] },
      { web_port: 0, data_dir: dir },
    )
    await admin['mcpServerManager'].initializeLoadOnly()
    const reconnect = vi.spyOn(admin as any, 'callAgentRpc').mockRejectedValue(new Error('unexpected reconnect'))
    await expect(admin['handleRestartMcpServerSelfMgmt']({ server_id: 'on' })).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(reconnect).not.toHaveBeenCalled()
    const reloaded = new MCPServerManager(dir)
    await reloaded.initializeLoadOnly()
    const retained = JSON.parse(await fs.readFile(file, 'utf8')) as MCPServerRegistryEntry[]
    for (const entry of [...standard, official('archived')]) {
      expect(retained.find(e => e.id === entry.id)).toEqual(entry)
      expect(reloaded.get(entry.id)).toBeUndefined()
    }
    expect(reloaded.list().find(e => e.command === 'my-git')?.is_builtin).toBe(false)
    for (const entry of custom) expect(reloaded.get(entry.id)).toEqual(entry)
    await expect(reloaded.update('launcher', { command: 'node' })).rejects.toThrow('内置 Git MCP 已停止提供')
    expect(reloaded.get('launcher')?.command).toBe('other-node')
  })

  it('preserves explicit grants to a user-configured git but does not give them to roles inheriting defaults', async () => {
    const [inherited, explicit, , restricted] = getBuiltinSubAgents()
    await fs.writeFile(path.join(dir, 'subagents.json'), JSON.stringify({ version: 2, entries: [
      { id: inherited.id, is_builtin: true, enabled: true },
      { id: explicit.id, is_builtin: true, enabled: true, allowed_mcp_server_ids: ['lsp', 'git'], description: 'custom' },
      { id: restricted.id, is_builtin: true, enabled: true, allowed_mcp_server_ids: [] },
    ] }))
    const roles = new SubAgentManager(dir, getBuiltinSubAgents)
    await roles.initializeLoadOnly()
    expect(roles.get(inherited.id)?.allowed_mcp_server_ids).toEqual(['lsp'])
    expect(roles.get(explicit.id)).toMatchObject({ allowed_mcp_server_ids: ['lsp', 'git'], description: 'custom' })
    await roles.update(explicit.id, { description: 'updated' })
    const imported = getBuiltinSubAgents().find(role => role.name === 'spec_reviewer')!
    await roles.upsertById({ ...imported, allowed_mcp_server_ids: [] }, 'overwrite')
    const saved = JSON.parse(await fs.readFile(path.join(dir, 'subagents.json'), 'utf8'))
    expect(saved.entries.find((row: { id: string }) => row.id === imported.id)).toHaveProperty('allowed_mcp_server_ids', [])
    expect(saved.entries.find((row: { id: string }) => row.id === restricted.id)).toHaveProperty('allowed_mcp_server_ids', [])
    expect(saved.entries.find((row: { id: string }) => row.id === inherited.id)).not.toHaveProperty('allowed_mcp_server_ids')
    await roles.initializeLoadOnly()
    expect(roles.get(explicit.id)?.allowed_mcp_server_ids).toEqual(['lsp', 'git'])
  })

  it.each(['before', 'prepared-after', 'after', 'committed', 'tampered', 'hidden-tamper', 'current'] as const)('recovers the exact pre-retirement transaction (%s)', async phase => {
    const file = path.join(dir, 'mcp-servers.json')
    const role = getBuiltinSubAgents()[0]
    await fs.writeFile(path.join(dir, 'subagents.json'), JSON.stringify({ version: 2, entries: [
      { id: role.id, is_builtin: true, enabled: true, ...(phase === 'hidden-tamper' ? { allowed_mcp_server_ids: ['lsp'] } : {}) },
    ] }))
    const old = official('original')
    const custom = official('custom', { is_builtin: false, command: 'my-git', description: 'before' })
    const writeSource = (description: string, includeOld = phase !== 'hidden-tamper') =>
      fs.writeFile(file, JSON.stringify([...(includeOld ? [old] : []), { ...custom, description }]))
    await writeSource('before')
    const admin = new AdminModule(
      { moduleId: 'admin-web', moduleType: 'admin', version: '1', protocolVersion: '1', port: 0, subscriptions: [] },
      { web_port: 0, data_dir: dir },
    )
    const mcp = admin['mcpServerManager']
    const roles = admin['subAgentManager']
    await mcp.initializeLoadOnly()
    await roles.initializeLoadOnly()
    await admin['workerImplementationStore'].load()
    const base = admin['readCoreAgentSemanticSnapshot']() as Record<string, unknown>
    const { builtin_git_mcp_retired: _newPolicy, ...beforeRetirement } = base
    const oldRole = (base.subagents as Array<Record<string, unknown>>).map(entry =>
      ({ ...entry, allowed_mcp_server_ids: phase === 'hidden-tamper' ? ['lsp'] : ['lsp', 'git'] }))
    const originalSnapshot = (description: string) => ({ ...beforeRetirement, subagents: oldRole, mcp_servers: [
      { id: custom.id, name: 'git', transport: 'stdio', command: custom.command, args: [unixGit], description },
      ...(phase === 'hidden-tamper' ? [] : [{ id: old.id, name: 'git', transport: 'stdio', command: 'node', args: [unixGit] }]),
    ] })
    let description = 'before'
    const interrupt = () => { throw new Error('interrupted') }
    const hooks: ConfigMutationHooks = {}
    if (phase === 'before' || phase === 'hidden-tamper') hooks.afterPrepared = interrupt
    else if (phase === 'committed') hooks.afterRevisionCommit = interrupt
    else hooks.afterSourceMutation = interrupt
    const snapshot = (value: string) => phase === 'current'
      ? { ...base, mcp_servers: [{ id: custom.id, name: 'git', transport: 'stdio', command: custom.command, args: [unixGit], description: value }] }
      : originalSnapshot(value)
    const previous = new CoreAgentConfigMutationCoordinator(dir, {
      readSemanticSnapshot: () => snapshot(description), hooks, publishInvalidation: () => {},
    })
    await previous.initialize()
    await expect(previous.mutate(['mcp'], snapshot('after'), async () => {
      description = 'after'
      await writeSource(description)
      if (phase === 'prepared-after') interrupt()
    })).rejects.toThrow('interrupted')
    if (phase === 'tampered') await writeSource('changed outside transaction')
    if (phase === 'hidden-tamper') await writeSource('before', true)
    await mcp.initializeLoadOnly()
    const current = admin['configMutationCoordinator']
    if (phase === 'tampered' || phase === 'hidden-tamper') {
      await expect(current.initialize()).rejects.toThrow(phase === 'tampered' ? 'does not match outbox' : 'Ambiguous prepared')
      expect((await current.pendingMutation())?.state).toBe(phase === 'tampered' ? 'data_persisted' : 'prepared')
      return
    }
    await current.initialize()
    expect(mcp.list().map(entry => entry.id)).toEqual(['custom'])
    expect(roles.get(role.id)?.allowed_mcp_server_ids).toEqual(['lsp'])
    if (phase !== 'before') {
      expect((await current.pendingMutation())?.state).toBe('committed')
      expect((await current.current()).revision).toBe(2)
    }
    const publish = vi.spyOn(admin as any, 'publishAdminEventDurable').mockResolvedValue(undefined)
    admin['configInvalidationPublicationEnabled'] = true
    if (phase === 'committed') {
      // A committed change still awaits its original hint, including during management-only startup.
      publish.mockRejectedValueOnce(new Error('recipient not ready'))
      await expect(current.drainPendingInvalidation()).rejects.toThrow('recipient not ready')
      expect((await current.initialize()).revision).toBe(2)
    }
    await current.drainPendingInvalidation()
    await current.drainPendingInvalidation()
    expect(publish).toHaveBeenCalledTimes(phase === 'before' ? 0 : phase === 'committed' ? 2 : 1)
    if (phase !== 'before') expect(publish).toHaveBeenLastCalledWith('admin.agent_config_invalidated', { config_revision: 2, domains: ['mcp'] })
    if (admin['configDrainRetryTimer']) clearTimeout(admin['configDrainRetryTimer'])
    const upgraded = await current.initialize()
    expect(upgraded.revision).toBe(phase === 'before' || phase === 'current' ? 2 : 3)
    expect(await current.pendingMutation()).toBeNull()
    expect(await mcp.upsertById(official('from-backup'), 'overwrite')).toBe('imported')
    expect(mcp.get('from-backup')).toBeUndefined()
    expect(await current.initialize()).toEqual(upgraded)
    expect(JSON.parse(await fs.readFile(file, 'utf8'))[0]).toEqual(old)
  })
})
