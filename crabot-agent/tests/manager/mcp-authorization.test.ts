import fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AdminModule from '../../../crabot-admin/src/index.js'
import { PermissionTemplateManager } from '../../../crabot-admin/src/permission-template-manager.js'
import { groupSessionConfigKey } from '../../../crabot-admin/src/group-session-config.js'
import { createToolAccessConfig } from '../../../crabot-admin/src/types.js'
import { ConfigLoader } from '../../src/core/config-loader.js'
import { ConversationRequestAuthority } from '../../src/manager/conversation-request-authority.js'
import { ManagerSessionStore } from '../../src/manager/session-store.js'
import { UnifiedAgent } from '../../src/unified-agent.js'
import type { Friend, ResolvedPermissions, UnifiedAgentConfig } from '../../src/types.js'
import type { ManagerStack } from '../../src/manager/bootstrap.js'
import type { ManagerRegistryDeps, ScheduleIdentity } from '../../src/manager/registry.js'
import type { HumanPrincipal } from '../../src/manager/principal.js'
import { createManagerToolFaceState, NORMAL_MANAGER_CORE_NAMES } from '../../src/manager/tools/tool-catalog.js'

const target = { channel_id: 'test-channel', session_id: 'session-a', type: 'private' as const }
const key = 'test-channel::session-a'
const mcpName = 'mcp__archive__lookup'
const desktopName = 'mcp__computer-use__capture'

function friend(id: string, permission: Friend['permission'] = 'normal'): Friend {
  return { id, permission, display_name: id, channel_identities: [], permission_template_id: 'standard',
    created_at: '2026-09-12T00:00:00Z', updated_at: '2026-09-12T00:00:00Z' }
}

describe('Manager MCP production authorization wiring', () => {
  let directory: string
  let admin: any
  let agent: any
  let deps: ManagerRegistryDeps
  let execute: ReturnType<typeof vi.fn>
  let rpc: ReturnType<typeof vi.fn>
  let stack: ManagerStack

  beforeEach(async () => {
    directory = await fs.mkdtemp(join(tmpdir(), 'manager-mcp-auth-'))
    vi.stubEnv('DATA_DIR', directory)
    vi.stubEnv('CRABOT_AGENT_DATA_DIR', '')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const templates = new PermissionTemplateManager()
    templates.initSystemTemplates()
    // Keep both production resolvers; replace only Channel, RPC and MCP I/O.
    admin = Object.create(AdminModule.prototype)
    Object.assign(admin, {
      permissionTemplateManager: templates,
      sessionConfigs: new Map(),
      friends: new Map([['creator', friend('creator')], ['master-friend', friend('master-friend', 'master')]]),
      friendPermissionConfigs: new Map(),
      resolveChannelSession: vi.fn(async (channel_id, id) => ({ channel_id, id, type: 'private' })),
    })
    agent = new UnifiedAgent({
      module_id: 'manager-mcp-test', module_type: 'agent', version: '0.0.0-test', protocol_version: '1.0', port: 19999,
      orchestration: {
        front_context_recent_messages_window_hours: 24, front_context_recent_messages_max_cap: 50,
        front_context_short_term_memory_window_hours: 24, front_context_short_term_memory_max_cap: 20,
        worker_recent_messages_window_hours: 24, worker_recent_messages_max_cap: 50,
        worker_short_term_memory_window_hours: 24, worker_short_term_memory_max_cap: 20,
        worker_long_term_memory_limit: 10, front_agent_timeout: 60, session_state_ttl: 3600,
        worker_config_refresh_interval: 300, front_agent_queue_max_length: 10, front_agent_queue_timeout: 60,
      },
      agent_config: {
        instance_id: 'mcp-test', roles: [], system_prompt: 'test',
        model_config: { powerful: {
          endpoint: 'https://provider.invalid/v1', apikey: 'fixture-key', provider_id: 'fixture-provider',
          model_id: 'fixture-model', format: 'openai',
        } },
      },
    } as UnifiedAgentConfig)
    agent.adminPort = 1
    agent.memoryPort = 2
    rpc = vi.spyOn(agent.rpcClient, 'call').mockImplementation(async (_port, method, params: any) => {
      if (method === 'resolve_principal_permissions') return admin.resolvePrincipalPermissions(params)
      if (method === 'get_friend') return { friend: admin.friends.get(params.friend_id) ?? null }
      if (method === 'get_scene_profile') return { profile: null }
      if (method === 'get_group_session_config') return { config: null }
      throw new Error(`Unexpected RPC: ${method}`)
    })
    execute = vi.fn(async () => ({ output: 'executed', isError: false }))
    vi.spyOn(agent.mcpConnector, 'getAllTools').mockReturnValue([
      { name: mcpName, category: 'mcp_skill', description: 'Search archive', inputSchema: { type: 'object', properties: {} }, isReadOnly: false, call: execute },
      { name: desktopName, category: 'desktop', description: 'Capture desktop', inputSchema: { type: 'object', properties: {} }, isReadOnly: false, call: execute },
    ])
    stack = agent.managerStack
    await stack.principals.init()
    deps = (stack.registry as unknown as { deps: ManagerRegistryDeps }).deps
  })

  afterEach(async () => {
    await agent?.traceCursorStoreInstance?.flush?.()
    await agent?.nativeTraceCopyStoreInstance?.flush?.()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await fs.rm(directory, { recursive: true, force: true })
  })

  function grantPrivate(mcp = true): void {
    admin.friendPermissionConfigs.set('creator', {
      tool_access: { ...createToolAccessConfig(false), memory: true, messaging: true, task: true, mcp_skill: mcp },
      cli_access: { schedule: 'write' }, storage: null, memory_scopes: [], updated_at: '2026-09-12T00:00:00Z',
    })
  }

  it('Manager adapter exposes only the safe identity of its own powerful-slot snapshot', () => {
    agent.agentConfig.model_config = { powerful: {
      endpoint: 'https://provider.invalid/v1', apikey: 'private-key', provider_id: 'provider-a', model_id: 'model-a', format: 'openai',
    } }
    const first = deps.adapter()
    agent.agentConfig.model_config.powerful = {
      endpoint: 'https://other.invalid/v1', apikey: 'other-key', provider_id: 'provider-b', model_id: 'model-b', format: 'anthropic',
    }
    expect(first.traceIdentity).toEqual({ providerId: 'provider-a', format: 'openai' })
    expect(deps.adapter().traceIdentity).toEqual({ providerId: 'provider-b', format: 'anthropic' })
    expect(JSON.stringify(first.traceIdentity)).not.toMatch(/private-key|endpoint|apikey/)
  })

  function groupTarget(mcp = false): ScheduleIdentity['targetSession'] {
    admin.resolveChannelSession.mockResolvedValue({ channel_id: target.channel_id, id: target.session_id, type: 'group' })
    admin.sessionConfigs.set(groupSessionConfigKey(target.channel_id, target.session_id), {
      template_id: 'group_scheduler', tool_access: { mcp_skill: mcp, desktop: true }, updated_at: '2026-09-12T00:00:00Z',
    })
    return { ...target, type: 'group' }
  }

  function face(permissions?: ResolvedPermissions, identity?: ScheduleIdentity, human?: HumanPrincipal) {
    const state = createManagerToolFaceState()
    const tools = () => deps.toolFace(key, false, identity, human, permissions, undefined, undefined, state)
    const search = async (name: string) => {
      const result = await tools().find(tool => tool.name === 'search_tools')!.call({ query: name, limit: 1 }, {} as never)
      return JSON.parse(result.output as string)
    }
    const expectHidden = async (name: string) => {
      if (tools().some(tool => tool.name === 'search_tools')) expect(JSON.stringify(await search(name))).not.toContain(name)
      const loader = tools().find(tool => tool.name === 'load_tool_family')
      if (loader) {
        const result = JSON.parse((await loader.call({ family: name.split('__').slice(0, 2).join('__') }, {})).output)
        expect(result).toMatchObject({ status: 'unavailable', complete: false, loaded: [], already_visible: [] })
      }
      expect(tools().some(tool => tool.name === name)).toBe(false)
      expect(state.catalog!.missingToolOutput(name)).toBe('TOOL_UNAVAILABLE')
    }
    return { tools, search, state, expectHidden }
  }

  async function scheduled(identity: ScheduleIdentity) {
    const permissions = await deps.onScheduleWake!({ key, ...identity })
    return face(permissions ?? undefined, identity)
  }

  it('Schedule write does not grant MCP; adding MCP permission enables direct execution next turn', async () => {
    grantPrivate(false)
    const identity = { targetSession: target, creatorFriendId: 'creator' }
    await (await scheduled(identity)).expectHidden(mcpName)
    grantPrivate()
    const episode = await scheduled(identity)
    expect(episode.tools().map(tool => tool.name)).toEqual(NORMAL_MANAGER_CORE_NAMES)
    expect(await episode.search(mcpName)).toMatchObject({ status: 'loaded', loaded: [mcpName] })
    const tool = episode.tools().find(tool => tool.name === mcpName)!
    expect(tool.isReadOnly).toBe(false)
    expect(await tool.call({}, {} as never)).toMatchObject({ isError: false })
    expect(execute).toHaveBeenCalledOnce()
    expect(rpc).toHaveBeenLastCalledWith(1, 'resolve_principal_permissions', {
      sender_friend_id: 'creator', channel_id: target.channel_id, session_id: target.session_id, session_type: 'private',
    }, 'manager-mcp-test')
  })

  it('生产 Manager 在同一 episode 消费新连接目录，沿用原可信主体执行', async () => {
    grantPrivate()
    const getTools = vi.mocked(agent.mcpConnector.getAllTools)
    const connected = getTools()
    getTools.mockReturnValue([])
    const episode = await scheduled({ targetSession: target, creatorFriendId: 'creator' })
    expect(await episode.search(mcpName)).toMatchObject({ status: 'no_match' })
    getTools.mockReturnValue(connected)
    expect(await episode.search(mcpName)).toMatchObject({ status: 'loaded', loaded: [mcpName] })
    expect(await episode.tools().find(tool => tool.name === mcpName)!.call({}, {})).toMatchObject({ isError: false })
    expect(execute).toHaveBeenCalledOnce()
    expect(rpc).toHaveBeenLastCalledWith(1, 'resolve_principal_permissions', {
      sender_friend_id: 'creator', channel_id: target.channel_id, session_id: target.session_id, session_type: 'private',
    }, 'manager-mcp-test')
  })

  it.each(['revoke', 'delete', 'permission source outage'])('loaded private MCP fails closed after %s without repeating a side effect', async (change) => {
    grantPrivate()
    const identity = { targetSession: target, creatorFriendId: 'creator' }
    const episode = await scheduled(identity)
    await episode.search(mcpName)
    const tool = episode.tools().find(tool => tool.name === mcpName)!
    if (change === 'revoke') grantPrivate(false)
    if (change === 'delete') admin.friends.delete('creator')
    if (change === 'permission source outage') vi.spyOn(admin, 'resolvePrincipalPermissions').mockRejectedValue(new Error('permissions unavailable'))
    expect(await tool.call({}, {} as never)).toMatchObject({ isError: true, output: expect.stringContaining('PERMISSION_DENIED') })
    expect(execute).not.toHaveBeenCalled()
    if (change === 'revoke') await (await scheduled(identity)).expectHidden(mcpName)
    if (change === 'delete') await expect(scheduled(identity)).rejects.toMatchObject({ code: 'AGENT_SCHEDULE_AUTH_REVOKED' })
  })

  it('Master creator grants its current private MCP categories without granting Master-only Manager tools', async () => {
    const episode = await scheduled({ targetSession: target, creatorFriendId: 'master-friend' })
    for (const name of [mcpName, desktopName]) {
      expect((await episode.search(name)).loaded).toContain(name)
      expect(await episode.tools().find(tool => tool.name === name)!.call({}, {} as never)).toMatchObject({ isError: false })
    }
    expect(episode.tools().some(tool => tool.name === 'list_all_workers')).toBe(false)
    expect(stack.principals.currentMasterAuthorization(key)).toBeUndefined()
  })

  it('group Schedule uses only group permission; creator deletion does not invalidate it', async () => {
    const identity = { targetSession: groupTarget(), creatorFriendId: 'master-friend' }
    await (await scheduled(identity)).expectHidden(mcpName)
    groupTarget(true)
    admin.friends.delete('master-friend')
    const episode = await scheduled(identity)
    expect((await episode.search(mcpName)).loaded).toContain(mcpName)
    await episode.expectHidden(desktopName)
    expect(await episode.tools().find(tool => tool.name === mcpName)!.call({}, {} as never)).toMatchObject({ isError: false })
    const resolutions = rpc.mock.calls.filter(([, method]) => method === 'resolve_principal_permissions')
    expect(resolutions.every(([, , params]) => params.sender_friend_id === undefined && params.session_type === 'group')).toBe(true)
  })

  it('human and non-human wakes refresh current group authorization without stale MCP grants', async () => {
    groupTarget(true)
    const human: HumanPrincipal = { friend: admin.friends.get('master-friend'), sessionType: 'group' }
    const permissions = await deps.onHumanWake!(key, human)
    expect((await face(permissions as ResolvedPermissions, undefined, human).search(mcpName)).loaded).toContain(mcpName)
    groupTarget(false)
    await deps.beforeWake!(key, undefined)
    await face().expectHidden(mcpName)
    groupTarget(true)
    await deps.beforeWake!(key, undefined)
    expect((await face().search(mcpName)).loaded).toContain(mcpName)
    admin.resolveChannelSession.mockRejectedValue(new Error('offline'))
    await deps.beforeWake!(key, undefined)
    expect((await face().search(mcpName)).loaded).toContain(mcpName)
    expect(admin.resolveChannelSession).not.toHaveBeenCalled()
    vi.spyOn(admin, 'resolvePrincipalPermissions').mockRejectedValue(new Error('permissions unavailable'))
    await deps.beforeWake!(key, undefined)
    await face().expectHidden(mcpName)
  })

  it('human Master private access is revalidated after downgrade and unknown principals have no MCP', async () => {
    await face().expectHidden(mcpName)
    const human: HumanPrincipal = { friend: admin.friends.get('master-friend'), sessionType: 'private' }
    const permissions = await deps.onHumanWake!(key, human)
    const episode = face(permissions as ResolvedPermissions, undefined, human)
    expect((await episode.search(desktopName)).loaded).toContain(desktopName)
    const tool = episode.tools().find(tool => tool.name === desktopName)!
    expect(await tool.call({}, {} as never)).toMatchObject({ isError: false })
    admin.friends.set('master-friend', friend('master-friend'))
    await deps.beforeWake!(key, undefined)
    await face().expectHidden(desktopName)
    expect(await tool.call({}, {} as never)).toMatchObject({ isError: true, output: expect.stringContaining('PERMISSION_DENIED') })
    expect(execute).toHaveBeenCalledOnce()
  })

  it('default groups and trusted builtin profiles cannot discover external MCP', async () => {
    groupTarget()
    admin.sessionConfigs.clear()
    const human: HumanPrincipal = { friend: admin.friends.get('master-friend'), sessionType: 'group' }
    const permissions = await deps.onHumanWake!(key, human)
    const group = face(permissions as ResolvedPermissions, undefined, human)
    await group.expectHidden(mcpName)
    await group.expectHidden(desktopName)
    await (await scheduled({ targetSession: target, isBuiltin: true, taskType: 'daily_reflection' })).expectHidden(mcpName)
    const graph = await scheduled({ targetSession: target, isBuiltin: true, scheduleId: 'memory-graph-rebuild' })
    expect(graph.tools().map(tool => tool.name)).toEqual([
      'mcp__crab-memory__list_entries', 'mcp__crab-memory__search_long_term', 'mcp__crab-memory__set_memory_links',
    ])
    expect(execute).not.toHaveBeenCalled()
  })

  it.each(['full', 'shadow'])('旧 %s 模式环境不能改变授权 MCP 的渐进发现', async mode => {
    vi.stubEnv('CRABOT_MANAGER_TOOL_LOADING_MODE', mode)
    grantPrivate()
    const episode = await scheduled({ targetSession: target, creatorFriendId: 'creator' })
    expect(episode.tools().some(tool => tool.name === mcpName)).toBe(false)
    expect(await episode.search(mcpName)).toMatchObject({ status: 'loaded', loaded: [mcpName] })
    expect(episode.tools().some(tool => tool.name === mcpName)).toBe(true)
    expect(execute).not.toHaveBeenCalled()
  })

  it('the old total-switch env no longer gates exposure or loaded calls', async () => {
    grantPrivate()
    vi.stubEnv('CRABOT_MANAGER_MCP_ENABLED', '0')
    const identity = { targetSession: target, creatorFriendId: 'creator' }
    const episode = await scheduled(identity)
    expect((await episode.search(mcpName)).loaded).toContain(mcpName)
    const loaded = episode.tools().find(tool => tool.name === mcpName)!
    expect(await loaded.call({}, {} as never)).toMatchObject({ isError: false })
    expect(execute).toHaveBeenCalledOnce()
  })

  it('revocation during an in-flight MCP call does not repeat its side effect', async () => {
    grantPrivate()
    const identity = { targetSession: target, creatorFriendId: 'creator' }
    const episode = await scheduled(identity)
    await episode.search(mcpName)
    let finish!: () => void
    let started!: () => void
    const entered = new Promise<void>(resolve => { started = resolve })
    const pending = new Promise<void>(resolve => { finish = resolve })
    execute.mockImplementationOnce(async () => { started(); await pending; return { output: 'once', isError: false } })
    const tool = episode.tools().find(tool => tool.name === mcpName)!
    const result = tool.call({}, {} as never)
    await entered
    grantPrivate(false)
    finish()
    expect(await result).toMatchObject({ output: 'once', isError: false })
    expect(await tool.call({}, {} as never)).toMatchObject({ isError: true })
    await (await scheduled(identity)).expectHidden(mcpName)
    expect(execute).toHaveBeenCalledOnce()
  })
  it('real UnifiedAgent request MCP uses its guarded friend source while retaining the true group and friend revocation', async () => {
    grantPrivate()
    const friendPermissions = await agent.resolvePrincipalPermissions('creator', target.session_id, 'private', target.channel_id)
    const group = groupTarget(false)!
    const owner = admin.friends.get('creator')
    owner.channel_identities = [{ channel_id: group.channel_id, platform_user_id: 'creator-platform' }]
    vi.spyOn(ConfigLoader, 'getRuntimeBearer').mockReturnValue('fixture-core')
    const original = rpc.getMockImplementation()!
    rpc.mockImplementation(async (...args: any[]) => args[1] === 'resolve_friend' ? { friend: owner } : original(...args))
    const groupPermissions = await agent.resolvePrincipalPermissions(undefined, group.session_id, 'group', group.channel_id)
    expect(groupPermissions.tool_access.mcp_skill).toBe(false)
    expect(friendPermissions.tool_access.mcp_skill).toBe(true)
    const sources = { group: { kind: 'group', subject_id: key, is_master: false, resolved: groupPermissions },
      friend: { kind: 'friend', subject_id: 'creator', is_master: false, resolved: friendPermissions } }
    vi.spyOn(agent.rpcClient, 'callSensitive').mockImplementation(async (_port, method, params: any) => {
      if (method === 'resolve_request_permission_sources') return sources
      if (method === 'resolve_request_permission_source') return { source: sources[params.kind as 'group' | 'friend'] }
      throw new Error('Unexpected sensitive RPC')
    })
    const [source] = await stack.trustedHumanInputs.capture(key, [{ platform_message_id: 'request-source', session: group,
      sender: { platform_user_id: 'creator-platform', platform_display_name: 'creator' }, content: { type: 'text', text: '查询我的归档' },
      platform_timestamp: new Date().toISOString(), features: { is_mention_crab: true } }])
    const record = await stack.conversationRequests.forInputs(key, [source]).create({ source_id: source.source_id, delivery: 'origin' })
    const authority = new ConversationRequestAuthority(stack.conversationRequests, key, record.request_id, 'request', async kind => sources[kind] as never)
    await stack.startContinuationReconciliation()
    const loop = (stack.requestRunner as any).deps.createLoop({ source, request: record, authority, store: new ManagerSessionStore(join(directory, 'isolated')) })
    const state = createManagerToolFaceState()
    const tools = () => (loop as any).deps.toolFace(undefined, state)
    const search = tools().find((tool: any) => tool.name === 'search_tools')!
    expect(JSON.parse((await search.call({ query: mcpName, limit: 1 }, {})).output).loaded).toContain(mcpName)
    const tool = tools().find((item: any) => item.name === mcpName)!
    expect(await tool.call({}, {})).toMatchObject({ isError: false })
    expect(execute).toHaveBeenCalledOnce()
    expect(stack.principals.currentMasterAuthorization(key)).toBeUndefined()
    sources.friend.resolved.tool_access.mcp_skill = false
    expect(await tool.call({}, {})).toMatchObject({ isError: true })
    expect(execute).toHaveBeenCalledOnce()
  })

})
