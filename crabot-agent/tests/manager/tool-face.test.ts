import { BUILTIN_WORKER_PERMISSIONS } from '../../src/workers/builtin/runtime.js'
import { VOICE_TOOL_NAMES, VOICE_FAMILY_DESCRIPTION } from '../../src/manager/tools/voice-tools.js'
/**
 * manager 封闭工具面装配测试 —— protocol-agent-v3.md §4.3。
 *
 * 覆盖：
 * - 普通 manager 工具名集合精确匹配预期清单（含 send_private_message，protocol-crab-messaging §1）
 * - 系统线程（isSystemThread）多出 send_master_private，其余不变
 * - 飞书 channel 存在时多出 §2.10 的只读三件套，且**任何情况下都不含 feishu_write**
 * - 运行时护栏对注入的违规工具（通用文件系统工具 / 外装 mcp__ 工具）抛错，crab-memory 前缀放行
 * - isReadOnly 标记正确（messaging 只读子集 / worker 观察工具 / crabot-info 六件套）
 * - 三个投递工具要求声明 post_send_action；send_message 不暴露/透传 intent，并记录真实投递
 * - 可见性门与运行时门同源：可见的 send_private_message 真调一次不被 requireDeclaredShortcut 拦
 */
import { describe, it, expect, vi } from 'vitest'
import { executeToolBatches } from '../../src/engine/tool-orchestration'
import { managedMcpParallelRead } from '../../src/agent/managed-mcp-calls.js'
import { buildManagerToolFace, assertClosedToolFace, type ToolFaceDeps } from '../../src/manager/tools/tool-face'
import { CRAB_MEMORY_MANAGER_TOOL_NAMES, createCrabMemoryServer } from '../../src/mcp/crab-memory'
import { createCrabMessagingServer } from '../../src/mcp/crab-messaging'
import { mcpServerToToolDefinitions } from '../../src/agent/mcp-tool-bridge'
import type { WorkerHarness } from '../../src/workers/harness/harness'
import type { ToolDefinition } from '../../src/engine/index'
import { ManagerWorkboardStore } from '../../src/manager/workboard-store.js'
import type { ManagerKey } from '../../src/manager/types.js'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createManagerToolFaceState, NORMAL_MANAGER_CORE_NAMES, DAILY_REFLECTION_CORE_NAMES, MEMORY_GRAPH_REBUILD_CORE_NAMES } from '../../src/manager/tools/tool-catalog.js'
import type { ResolvedPermissions } from '../../src/types.js'
import { runEngine } from '../../src/engine/query-loop.js'
import type { EngineTurnEvent, LLMAdapter } from '../../src/engine/index.js'
import { chunksFromContent } from '../engine/helpers/mock-stream.js'
import { TOOL_SEARCH_QUERIES } from './fixtures/tool-search-queries.js'
import { callNonStreaming, createAdapter } from '../../src/engine/llm-adapter.js'
import { createUserMessage } from '../../src/engine/types.js'

/**
 * 普通 manager 的 messaging 工具（无飞书 channel 实例时）。
 * `send_private_message` 在列——protocol-crab-messaging.md §1 投递类可见性表「普通 manager = 是」。
 */
const MESSAGING_NORMAL = [
  'send_message',
  'send_private_message',
  'get_history',
  'get_message',
  'lookup_friend',
  'list_sessions',
  'list_contacts',
  'list_groups',
  'list_group_members',
  'fetch_media',
  'fetch_image',
]

/** protocol-crab-messaging.md §2.10 的 channel 透传只读三件套（仅当存在飞书 channel 实例）。 */
const FEISHU_READ_ONLY_TOOLS = ['read_feishu_document', 'feishu_raw_get', 'feishu_download_file']

const WORKER_TOOLS = ['list_worker_subagents', 'get_worker_subagent_detail', 'get_worker_subagent_trace', 'spawn_worker', 'cancel_pending_delegation', 'send_to_worker', 'query_worker', 'get_worker_state', 'get_worker_activity', 'get_worker_turn', 'resolve_worker_turn', 'get_worker_terminal', 'request_worker_interrupt', 'request_worker_stop', 'respond_to_worker_ui', 'list_workers', 'get_worker_detail', 'list_worker_implementations']

const CRABOT_INFO_TOOLS = [
  'inspect_crabot',
  'list_schedules',
  'get_friend_permissions',
]

const CONTEXT_TOOLS = [
  'load_guidance',
  'get_execution_capabilities',
  'inspect_workspace_git',
  'inspect_workboard',
  'change_workboard',
  'inspect_project_docs',
]

const MANAGER_KEY = 'ch-1::sess-1' as ManagerKey

function makeMemoryServer() {
  return createCrabMemoryServer(
    {
      rpcClient: { callSensitive: vi.fn(), call: vi.fn() } as never,
      moduleId: 'manager-test',
      getMemoryPort: async () => 19100,
    },
    { accessContext: { actor_kind: 'conversation', memory_enabled: true },
      visibility: 'internal',
      scopes: [],
      isMasterPrivate: false,
    },
  )
}

function makeMessagingDeps(extra: Partial<ToolFaceDeps['messagingDeps']> = {}): ToolFaceDeps['messagingDeps'] {
  return {
    rpcClient: { call: vi.fn() } as never,
    moduleId: 'manager-test',
    getAdminPort: async () => 19001,
    resolveChannelPort: async () => 19009,
    ...extra,
  }
}

function makeDeps(overrides: Partial<ToolFaceDeps> = {}): ToolFaceDeps {
  return {
    harness: {} as unknown as WorkerHarness,
    workerContext: () => ({
      managerKey: MANAGER_KEY,
      reportTo: { channel_id: 'ch-1', session_id: 'sess-1' },
      principalPermissions: overrides.candidatePermissions ?? { ...BUILTIN_WORKER_PERMISSIONS, tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, memory: true, messaging: true } },
    }),
    messagingDeps: makeMessagingDeps(),
    memoryServer: makeMemoryServer(),
    callAdmin: vi.fn(async () => ({})) as unknown as ToolFaceDeps['callAdmin'],
    isSystemThread: false,
    workboard: {
      store: new ManagerWorkboardStore(join(tmpdir(), 'manager-tool-face-test')),
      managerKey: MANAGER_KEY,
    },
    projectDocs: {
      ledger: {
        listWorkers: vi.fn(async () => []),
        findWorker: vi.fn(async () => undefined),
      } as never,
      readWorkerContext: vi.fn(async () => undefined),
      managerKey: MANAGER_KEY,
    },
    ...overrides,
  }
}

function loadedBuiltinTools(deps: ToolFaceDeps): ToolDefinition[] {
  const state = createManagerToolFaceState()
  const current = { ...deps, faceState: state }
  buildManagerToolFace(current)
  for (const family of ['memory', 'messaging', 'worker', 'schedule', 'crabot']) state.catalog!.loadFamily(state, family)
  return buildManagerToolFace(current)
}

function memoryToolNames(tools: ToolDefinition[]): string[] {
  return tools.map((t) => t.name).filter((n) => n.startsWith('mcp__crab-memory__'))
}

describe('主体授权与角色能力分开执行', () => {
  it('messaging=false 只允许当前可信对话回复，不能通过同名 session 或文件附件扩大授权', async () => {
    const rpc = vi.fn(async (_port: number, method: string) => method === 'get_capabilities'
      ? {} : { platform_message_id: 'fixture', sent_at: '2026-10-10' })
    const principal = { ...BUILTIN_WORKER_PERMISSIONS, tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, messaging: false, file_io: false } }
    const deps = makeDeps({ faceState: createManagerToolFaceState(), candidatePermissions: principal,
      managerTarget: { channel_id: 'ch-1', session_id: 'sess-1', type: 'private' },
      messagingDeps: makeMessagingDeps({ rpcClient: { call: rpc } as never }),
    })
    const send = buildManagerToolFace(deps).find(tool => tool.name === 'send_message')!
    const reply = { channel_id: 'ch-1', session_id: 'sess-1', content: 'fixture', post_send_action: 'none' }
    expect((await send.call(reply, {})).isError).toBe(false)
    expect(rpc.mock.calls.map(entry => entry[1])).toEqual(['get_capabilities', 'send_message'])
    for (const input of [{ ...reply, channel_id: 'ch-2' }, { ...reply, session_id: 'other' }, { ...reply, file_path: '/tmp/secret' }]) {
      expect((await send.call(input, {})).output).toContain('PERMISSION_DENIED')
    }
    expect(rpc.mock.calls.map(entry => entry[1])).toEqual(['get_capabilities', 'send_message'])
  })
  it('loads execute_request only from the existing crabot family with no extra core or external search result', async () => {
    const state = createManagerToolFaceState()
    const executeRequest = vi.fn(async () => ({ request_id: 'fixed', status: 'waiting' as const, delivery: 'requester_private' as const, worker_ids: [], body: 'PRIVATE_BODY' }))
    const deps = makeDeps({ requestAuthorization: 'shared', executeRequest, faceState: state })
    const initial = buildManagerToolFace(deps)
    expect(initial.map(tool => tool.name)).toEqual([...NORMAL_MANAGER_CORE_NAMES])
    const search = await initial.find(tool => tool.name === 'search_tools')!.call({ query: 'execute_request' })
    expect(search.output).toContain('no_match')
    const loaded = await initial.find(tool => tool.name === 'load_tool_family')!.call({ family: 'crabot' })
    expect(loaded.output).toContain('execute_request')
    const tool = buildManagerToolFace(deps).find(tool => tool.name === 'execute_request')!
    expect(tool).toBeDefined()
    const result = await tool.call({ delivery: 'requester_private' })
    expect(result.output).toContain('[本人私发请求状态：正文不在共享上下文显示。不得要求返回正文或改发原群。]')
    expect(result.output).not.toContain('PRIVATE_BODY')
    expect(executeRequest).toHaveBeenCalledTimes(1)
    expect((await tool.call({ delivery: 'origin', permission: 'master' })).isError).toBe(true)
    expect(executeRequest).toHaveBeenCalledTimes(1)
    executeRequest.mockRejectedValueOnce(new Error('SECRET_FAILURE_BODY'))
    expect((await tool.call({ delivery: 'requester_private' })).output).not.toContain('SECRET_FAILURE_BODY')
    executeRequest.mockRejectedValueOnce(new Error('REQUEST_SOURCE_AMBIGUOUS: 本轮有多条人类输入'))
    expect((await tool.call({ delivery: 'origin' })).output).toContain('REQUEST_SOURCE_AMBIGUOUS')
    for (const requestAuthorization of [undefined, 'request'] as const) {
      expect(buildManagerToolFace(makeDeps({ requestAuthorization, executeRequest })).some(tool => tool.name === 'execute_request')).toBe(false)
    }
  })

  it('uses the approved request guidance on the real lazy tool face without growing the core', async () => {
    const tools = buildManagerToolFace(makeDeps({ requestAuthorization: 'shared', faceState: createManagerToolFaceState() }))
    expect(tools.map(tool => tool.name)).toEqual([...NORMAL_MANAGER_CORE_NAMES])
    const guide = await tools.find(tool => tool.name === 'load_guidance')!.call({ name: 'manager.delegation' })
    expect(guide.output).toContain('另一人的新指令先独立核验')
    expect(guide.output).not.toContain('1. 对照当前要求和已有成果')
  })

  it('loaded Memory and permission introspection use current host authorization, including direct calls after a new turn', async () => {
    const memoryRpc = vi.fn(async () => ({ results: [] }))
    const callAdmin = vi.fn(async () => ({ config: null, resolved: null }))
    const target = { channel_id: 'ch-1', session_id: 'sess-1', type: 'private' as const }
    let principal = { ...BUILTIN_WORKER_PERMISSIONS, tool_access: { ...BUILTIN_WORKER_PERMISSIONS.tool_access, memory: true } }
    const state = createManagerToolFaceState()
    const deps = () => makeDeps({ faceState: state, callAdmin, workerContext: () => ({ managerKey: MANAGER_KEY,
      reportTo: target, targetSession: target, creatorFriendId: 'self', principalPermissions: principal }),
      memoryServer: createCrabMemoryServer({ moduleId: 'fixture', getMemoryPort: async () => 1,
        rpcClient: { callSensitive: memoryRpc, call: memoryRpc } as never }, { accessContext: { actor_kind: 'conversation', memory_enabled: true }, visibility: 'internal', scopes: [], isMasterPrivate: false }),
    })
    buildManagerToolFace(deps())
    state.catalog!.loadFamily(state, 'crabot')
    state.catalog!.loadFamily(state, 'memory')
    const tools = buildManagerToolFace(deps())
    const get = tools.find(tool => tool.name === 'get_friend_permissions')!
    expect((await get.call({ friend_id: 'self' }, {})).isError).toBe(false)
    expect((await get.call({ friend_id: 'other' }, {})).isError).toBe(true)
    expect(callAdmin).toHaveBeenCalledOnce()
    const memory = tools.find(tool => tool.name === 'mcp__crab-memory__search_memory')!
    principal = { ...principal, tool_access: { ...principal.tool_access, memory: false } }
    buildManagerToolFace(deps())
    expect((await memory.call({ query: 'fixture' }, {})).output).toContain('PERMISSION_DENIED')
    expect(memoryRpc).not.toHaveBeenCalled()
  })
  it('rejects model-supplied Memory identity and markers before SDK argument parsing or RPC', async () => {
    const rpc = vi.fn()
    const memoryServer = createCrabMemoryServer({ rpcClient: { callSensitive: rpc } as never,
      moduleId: 'test', getMemoryPort: async () => 1 }, { accessContext: { actor_kind: 'conversation', memory_enabled: true },
      visibility: 'internal', scopes: [], isMasterPrivate: false })
    const tools = buildManagerToolFace(makeDeps({ memoryServer }))
    const search = tools.find(tool => tool.name === 'mcp__crab-memory__search_memory')!
    for (const field of ['access_context', 'actor_kind', 'memory_enabled', 'visibility', 'scopes']) {
      await expect(search.call({ query: 'x', [field]: 'forged' }, {})).rejects.toMatchObject({ code: 'INVALID_PARAMS' })
    }
    expect(rpc).not.toHaveBeenCalled()
  })
})

describe('每日反思保留历史 inbox 的人工迁移边界', () => {
  const writes = [
    ['promote_inbox_entry', { id: 'legacy' }, 'promote_inbox_entry'],
    ['delete_memory', { id: 'legacy' }, 'delete_memory'],
    ['update_long_term', { id: 'legacy', patch: { body: 'replacement' } }, 'update_long_term'],
    ['set_memory_links', { id: 'legacy', links: [] }, 'update_long_term'],
  ] as const

  async function face(call: ReturnType<typeof vi.fn>, daily = true) {
    const deps = makeDeps({
      isBuiltinDailyReflection: daily,
      faceState: createManagerToolFaceState(),
      candidatePermissions: { tool_access: { memory: true }, cli_access: {} } as ResolvedPermissions,
      memoryServer: createCrabMemoryServer({
        rpcClient: { callSensitive: call, call } as never, moduleId: 'manager-test', getMemoryPort: async () => 19100,
      }, { accessContext: { actor_kind: 'conversation', memory_enabled: true }, visibility: 'internal', scopes: [], isMasterPrivate: false }),
    })
    const initial = buildManagerToolFace(deps)
    await initial.find(t => t.name === 'load_tool_family')!.call({ family: 'memory' }, {} as never)
    return buildManagerToolFace(deps)
  }

  it('continuation query filters normal inbox before RPC pagination', async () => {
    const call = vi.fn(async () => ({ items: [], total: 0 }))
    const tools = await face(call)
    const list = tools.find(t => t.name === 'mcp__crab-memory__list_entries')!
    expect((await list.call({ status: 'inbox', sort: 'ingestion_time_asc', offset: 20 }, {} as never)).isError).toBe(false)
    expect(call).toHaveBeenCalledWith(19100, 'list_entries',
      expect.objectContaining({ status: 'inbox', reviewable_only: true, offset: 20 }), 'manager-test', expect.any(Object))
  })

  it.each(writes)('%s 不得修改缺少生命周期字段的历史候选', async (name, input) => {
    const call = vi.fn(async (_port, method) => method === 'get_memory'
      ? { id: 'legacy', status: 'inbox', frontmatter: {}, body: 'original' }
      : { status: 'ok' })
    const tools = await face(call)
    const result = await tools.find(t => t.name === `mcp__crab-memory__${name}`)!.call(input, {} as never)
    expect(result.isError).toBe(true)
    expect(result.output).toContain('历史 inbox')
    expect(call.mock.calls.map(c => c[1])).toEqual(['get_memory'])
  })

  it.each([{ reviewable_only: false }, { reviewable_only: null }, { reviewable_only: 'true' },
    { ingestion_time_start: '2026-08-02' }, { ingestion_time_end: '2026-09-18' }])(
    'continuation query rejects a daily inbox override without calling Memory: %j', async extra => {
      const call = vi.fn()
      const tools = await face(call)
      const result = await tools.find(t => t.name === 'mcp__crab-memory__list_entries')!.call({ status: 'inbox', ...extra }, {} as never)
      expect(result.isError).toBe(true)
      expect(call).not.toHaveBeenCalled()
    })

  it.each([[false, 'inbox'], [true, 'confirmed'], [true, 'trash']] as const)(
    'continuation query preserves other list scopes: daily=%s status=%s', async (daily, status) => {
      const call = vi.fn(async () => ({ items: [], total: 0 }))
      const tools = await face(call, daily)
      await tools.find(t => t.name === 'mcp__crab-memory__list_entries')!.call({ status, ingestion_time_start: '2026-08-02' }, {} as never)
      expect(call).toHaveBeenCalledWith(19100, 'list_entries', { access_context: { actor_kind: 'conversation', memory_enabled: true }, status, ingestion_time_start: '2026-08-02' }, 'manager-test', expect.any(Object))
    })

  it.each(writes)('%s 保留带生命周期字段的正常候选处理', async (name, input, method) => {
    const call = vi.fn(async (_port, m) => m === 'get_memory'
      ? { id: 'legacy', status: 'inbox', frontmatter: { inbox_entered_at: '2026-09-20T00:00:00Z' } }
      : { status: 'ok' })
    const tools = await face(call)
    const result = await tools.find(t => t.name === `mcp__crab-memory__${name}`)!.call(input, {} as never)
    expect(result.isError).toBe(false)
    expect(call.mock.calls.map(c => c[1])).toEqual(['get_memory', method])
  })

  it('普通主控的人工操作不套用每日反思限制', async () => {
    const call = vi.fn(async () => ({ status: 'ok' }))
    const tools = await face(call, false)
    await tools.find(t => t.name === 'mcp__crab-memory__delete_memory')!.call({ id: 'legacy' }, {} as never)
    expect(call.mock.calls.map(c => c[1])).toEqual(['delete_memory'])
  })

  it.each(['confirmed', 'trash'])('%s 缺少 inbox_entered_at 不被误当历史 inbox', async status => {
    const call = vi.fn(async (_port, method) => method === 'get_memory'
      ? { id: 'legacy', status, frontmatter: {} } : { status: 'ok' })
    const tools = await face(call)
    const result = await tools.find(t => t.name === 'mcp__crab-memory__delete_memory')!.call({ id: 'legacy' }, {} as never)
    expect(result.isError).toBe(false)
    expect(call.mock.calls.map(c => c[1])).toEqual(['get_memory', 'delete_memory'])
  })

  it.each([
    { error: 'unavailable' },
    { id: 'other', status: 'inbox', frontmatter: { inbox_entered_at: '2026-09-20T00:00:00Z' } },
    { id: 'legacy', status: 'inbox' },
  ])('无法核实目标状态时不执行写入：%j', async detail => {
    const call = vi.fn(async () => detail)
    const tools = await face(call)
    const result = await tools.find(t => t.name === 'mcp__crab-memory__delete_memory')!.call({ id: 'legacy' }, {} as never)
    expect(result.isError).toBe(true)
    expect(call.mock.calls.map(c => c[1])).toEqual(['get_memory'])
  })

  it('每次写入核对当前状态，不缓存旧的准入结论', async () => {
    let enteredAt: string | undefined = '2026-09-20T00:00:00Z'
    const call = vi.fn(async (_port, method) => method === 'get_memory'
      ? { id: 'legacy', status: 'inbox', frontmatter: { inbox_entered_at: enteredAt } } : { status: 'ok' })
    const tools = await face(call)
    const update = tools.find(t => t.name === 'mcp__crab-memory__update_long_term')!
    expect((await update.call({ id: 'legacy', patch: { body: 'one' } }, {} as never)).isError).toBe(false)
    enteredAt = undefined
    expect((await update.call({ id: 'legacy', patch: { body: 'two' } }, {} as never)).isError).toBe(true)
    expect(call.mock.calls.map(c => c[1])).toEqual(['get_memory', 'update_long_term', 'get_memory'])
  })

  it('重放同批6次确认和14次删除：Engine保留失败回包，20个历史条目均不变', async () => {
    const entries = new Map(Array.from({ length: 20 }, (_, i) => [`legacy-${i}`, {
      id: `legacy-${i}`, status: 'inbox', frontmatter: {}, body: `original-${i}`,
    }]))
    const before = structuredClone([...entries])
    const call = vi.fn(async (_port, method, input) => {
      const entry = entries.get(input.id)!
      if (method === 'get_memory') return entry
      entry.status = method === 'delete_memory' ? 'trash' : 'confirmed'
      return { status: 'ok' }
    })
    const tools = await face(call)
    let requests = 0
    const adapter: LLMAdapter = {
      updateConfig() {},
      async *stream() {
        if (requests++ === 0) yield* chunksFromContent(Array.from({ length: 20 }, (_, i) => ({
          type: 'tool_use' as const, id: `write-${i}`,
          name: `mcp__crab-memory__${i < 6 ? 'promote_inbox_entry' : 'delete_memory'}`,
          input: { id: `legacy-${i}` },
        })), 'tool_use')
        else yield* chunksFromContent([{ type: 'text', text: '历史候选留待人工迁移。' }], 'end_turn')
      },
    }
    const turns: EngineTurnEvent[] = []
    await runEngine({ prompt: '验收历史候选保护', adapter, options: {
      model: 'fixture', systemPrompt: 'fixture', tools, maxTurns: 2,
      suppressForcedSummary: () => true, onTurn: turn => { turns.push(turn) },
    } })
    expect(requests).toBe(2)
    expect(turns.flatMap(turn => turn.toolCalls)).toHaveLength(20)
    expect(turns.flatMap(turn => turn.toolCalls).every(call => call.isError)).toBe(true)
    expect([...entries]).toEqual(before)
    expect(call).toHaveBeenCalledTimes(20)
    expect(call.mock.calls.every(c => c[1] === 'get_memory')).toBe(true)
  })
})

describe('buildManagerToolFace', () => {
  const permissions: ResolvedPermissions = {
    tool_access: { memory: true, messaging: true, task: true, mcp_skill: true, file_io: true, browser: true, shell: true, remote_exec: true, desktop: true },
    cli_access: { provider: 'write', agent: 'write', mcp: 'write', skill: 'write', schedule: 'write', channel: 'write', friend: 'write', permission: 'write', config: 'write', undo: 'write' },
    storage: null, memory_scopes: [],
  }
  const schedule = {
    targetSession: { channel_id: 'ch-1', session_id: 'sess-1', type: 'private' as const }, creatorFriendId: 'creator',
    canCreate: true, resolvePermissions: async () => permissions,
  }

  it('普通首次改板直接执行，不以自省指南作为前置条件', async () => {
    const objective = { objective_id: 'fixture', title: 'fixture', completion_criteria: ['done'], work_items: [], updated_at: '2026-09-17T00:00:00Z' }
    const store = { createObjective: vi.fn(async () => ({ value: objective, board: { objectives: [objective], archive: [] } })) }
    const faceState = createManagerToolFaceState()
    faceState.loadedNames.add('change_workboard')
    const deps = makeDeps({ faceState, workboard: { managerKey: MANAGER_KEY, store: store as never } })
    const firstFace = buildManagerToolFace(deps)
    const cachedFace = buildManagerToolFace(deps)
    const change = cachedFace.find(tool => tool.name === 'change_workboard')!
    expect(change).toBe(firstFace.find(tool => tool.name === 'change_workboard'))
    const input = { action: 'create_objective', objective: { title: 'fixture', completion_criteria: ['done'] } }
    const first = await change.call(input, {} as never)
    expect(first.isError).toBe(false)
    expect(JSON.parse(first.output)).toMatchObject({ action: 'objective_created' })
    expect(first.output).not.toContain('guidance_provided')
    expect(store.createObjective).toHaveBeenCalledOnce()
    expect(store.createObjective).toHaveBeenCalledWith(MANAGER_KEY, input.objective)
    const nextState = createManagerToolFaceState()
    nextState.loadedNames.add('change_workboard')
    const nextFace = buildManagerToolFace({ ...deps, faceState: nextState })
    expect(JSON.parse((await nextFace.find(tool => tool.name === 'change_workboard')!.call(input, {} as never)).output))
      .toMatchObject({ action: 'objective_created' })
    expect(store.createObjective).toHaveBeenCalledTimes(2)
  })

  it('普通首次改板真实错误原样返回，不由指南回执掩盖', async () => {
    const store = { createObjective: vi.fn(async () => { throw new Error('WORKBOARD_UNREAD_ADMIN_UPDATE') }) }
    const tools = buildManagerToolFace(makeDeps({ workboard: { managerKey: MANAGER_KEY, store: store as never } }))
    const result = await tools.find(tool => tool.name === 'change_workboard')!.call({
      action: 'create_objective', objective: { title: 'fixture', completion_criteria: ['done'] },
    }, {} as never)
    expect(result.isError).toBe(true)
    expect(result.output).toContain('WORKBOARD_UNREAD_ADMIN_UPDATE')
    expect(store.createObjective).toHaveBeenCalledOnce()
  })

  it('每日反思和图谱场景不提供普通 guidance；缺 task 的普通会话仍能查询执行条件', () => {
    for (const profile of ['daily_reflection', 'memory_graph_rebuild'] as const) {
      const tools = buildManagerToolFace(makeDeps({ profile, isBuiltinDailyReflection: profile === 'daily_reflection', faceState: createManagerToolFaceState() }))
      expect(tools.map(tool => tool.name)).not.toContain('load_guidance')
      expect(tools.map(tool => tool.name)).not.toContain('get_execution_capabilities')
    }
    const tools = buildManagerToolFace(makeDeps({ candidatePermissions: { ...permissions, tool_access: { ...permissions.tool_access, task: false } }, faceState: createManagerToolFaceState() }))
    expect(tools.map(tool => tool.name)).toContain('get_execution_capabilities')
  })

  it('显式加载完整内置族后保持核心字节和权限边界', () => {
    const deps = makeDeps({ schedule, candidatePermissions: permissions })
    expect(buildManagerToolFace(deps)).toHaveLength(61)
    const loaded = loadedBuiltinTools(deps)
    const core = buildManagerToolFace({ ...deps, faceState: createManagerToolFaceState() })
    expect(loaded).toHaveLength(63)
    expect(core.map((tool) => tool.name)).toEqual([...NORMAL_MANAGER_CORE_NAMES])
    const wire = (tools: ToolDefinition[]) => JSON.stringify(tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.inputSchema })))
    expect(wire(loaded.slice(0, NORMAL_MANAGER_CORE_NAMES.length))).toBe(wire(core))
    expect(Buffer.byteLength(wire(core))).toBeLessThanOrEqual(26 * 1024)
    const restricted = buildManagerToolFace({ ...deps, candidatePermissions: undefined, faceState: createManagerToolFaceState() })
    expect(wire(restricted)).toBe(wire(core))
  })

  it('已移除的决策写工具在旧加载记录、搜索及降级中都不可执行', async () => {
    const state = createManagerToolFaceState()
    state.loadedNames.add('manage_decision_doc')
    const deps = makeDeps({ faceState: state, candidatePermissions: permissions })
    const tools = buildManagerToolFace(deps)
    expect(tools.some(tool => tool.name === 'manage_decision_doc')).toBe(false)
    const search = tools.find(tool => tool.name === 'search_tools')!
    const found = JSON.parse((await search.call({ query: 'manage_decision_doc', limit: 5 }, {})).output)
    expect([...found.loaded, ...found.already_visible]).not.toContain('manage_decision_doc')
    vi.spyOn(state.catalog!, 'search').mockImplementationOnce(() => { throw new Error('index failed') })
    expect(JSON.parse((await search.call({ query: 'decision' }, {})).output).status).toBe('degraded')
    expect(buildManagerToolFace(deps).some(tool => tool.name === 'manage_decision_doc')).toBe(false)
    const turns: EngineTurnEvent[] = []
    let calls = 0
    const adapter: LLMAdapter = {
      async *stream() {
        if (calls++ === 0) yield* chunksFromContent([
          { type: 'tool_use', id: 'old-write', name: 'manage_decision_doc', input: { action: 'create', content: '# obsolete' } },
        ], 'tool_use')
        else yield* chunksFromContent([{ type: 'text', text: '工具不可用，按当前职责续办。' }], 'end_turn')
      },
      updateConfig() {},
    }
    await runEngine({ prompt: '恢复旧调用', adapter, options: {
      model: 'test', systemPrompt: 'test', maxTurns: 2, tools: () => buildManagerToolFace(deps),
      onTurn: turn => { turns.push(turn) },
      unavailableToolResult: name => ({ output: state.catalog!.missingToolOutput(name), isError: true }),
    } })
    expect(turns[0].toolCalls[0]).toMatchObject({ isError: true, output: expect.stringContaining('TOOL_UNAVAILABLE') })
    expect(deps.callAdmin).not.toHaveBeenCalled()
  })

  it('daily has exactly 11 core tools and can discover execution capabilities, ordinary profile cannot load reflection tools', async () => {
    const state = createManagerToolFaceState()
    const deps = makeDeps({ faceState: state, profile: 'daily_reflection', isBuiltinDailyReflection: true })
    const tools = buildManagerToolFace(deps)
    expect(tools.map(tool => tool.name)).toEqual([...DAILY_REFLECTION_CORE_NAMES])
    expect(tools).toHaveLength(11)
    expect(state.catalog!.loadFamily(state, 'worker').loaded).toContain('get_execution_capabilities')
    const normal = createManagerToolFaceState()
    buildManagerToolFace(makeDeps({ faceState: normal, candidatePermissions: permissions }))
    for (const name of ['list_reflection_records', 'read_reflection_record', 'finish_daily_reflection']) {
      expect(normal.catalog!.get(name)).toBeUndefined()
      expect(normal.catalog!.search(normal, name, 1).loaded).not.toContain(name)
    }
  })

  it('episode 固定目录，搜索后下一轮追加；schema 变化只影响新 episode', async () => {
    const state = createManagerToolFaceState()
    const deps = makeDeps({ schedule, candidatePermissions: permissions, faceState: state })
    const core = buildManagerToolFace(deps)
    const result = await core.find(tool => tool.name === 'load_tool_family')!.call({ family: 'schedule' }, {})
    expect(JSON.parse(result.output).loaded).toContain('create_schedule')
    const next = buildManagerToolFace({ ...deps, messagingDeps: makeMessagingDeps({ enableFeishuDocTool: true }) })
    expect(next.map((tool) => tool.name)).toEqual([...NORMAL_MANAGER_CORE_NAMES, 'create_schedule', 'delete_schedule', 'get_schedule', 'list_schedules', 'trigger_schedule', 'update_schedule'])
    expect(state.catalog?.get('read_feishu_document')).toBeUndefined()
  })

  it.each(['anthropic', 'openai', 'openai-responses'] as const)('%s 实际 wire 保持核心前缀，记录完整/核心/追加后的 schema bytes', async (format) => {
    const bodies: Array<Record<string, any>> = []
    const requestBytes: number[] = []
    const fetchMock = vi.fn(async (_url, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string))
      requestBytes.push(Buffer.byteLength(init.body as string))
      let data: string
      if (format === 'anthropic') {
        const events = [
          { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', content: [], model: 'fixture', stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'OK' } },
          { type: 'content_block_stop', index: 0 },
          { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
          { type: 'message_stop' },
        ]
        data = events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
      } else if (format === 'openai-responses') {
        data = `event: response.completed\ndata: ${JSON.stringify({ response: { id: 'fixture', output: [] } })}\n\n`
      } else {
        data = `data: ${JSON.stringify({ id: 'fixture', choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`
      }
      return new Response(data, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    vi.stubGlobal('fetch', fetchMock)
    try {
      const deps = makeDeps({ schedule, candidatePermissions: permissions })
      const loaded = loadedBuiltinTools(deps)
      const state = createManagerToolFaceState()
      const core = buildManagerToolFace({ ...deps, faceState: state })
      await core.find(tool => tool.name === 'load_tool_family')!.call({ family: 'schedule' }, {})
      const expanded = buildManagerToolFace({ ...deps, faceState: state })
      const adapter = createAdapter({ endpoint: 'https://example.test/v1', apikey: 'test-key', format })
      // This SDK version captures node-fetch at import time, not globalThis.fetch.
      if (format === 'anthropic') vi.spyOn((adapter as any).client, 'fetch').mockImplementation(fetchMock)
      for (const tools of [loaded, core, expanded]) {
        await callNonStreaming(adapter, { model: 'fixture', systemPrompt: 'Stable Manager instructions', messages: [createUserMessage('fixture')], tools, maxTokens: 64 })
      }
      expect(bodies.map(body => body.tools.length)).toEqual([63, 18, 24])
      expect(JSON.stringify(bodies[0].tools.slice(0, NORMAL_MANAGER_CORE_NAMES.length))).toBe(JSON.stringify(bodies[1].tools))
      expect(JSON.stringify(bodies[2].tools.slice(0, NORMAL_MANAGER_CORE_NAMES.length))).toBe(JSON.stringify(bodies[1].tools))
      if (format === 'anthropic') {
        expect(bodies.every(body => body.tools[NORMAL_MANAGER_CORE_NAMES.length - 1].cache_control?.type === 'ephemeral')).toBe(true)
        expect(bodies.every(body => (JSON.stringify(body).match(/cache_control/g) ?? []).length <= 4)).toBe(true)
      } else {
        expect(new Set(bodies.map(body => body.prompt_cache_key)).size).toBe(1)
        expect(bodies[0].prompt_cache_key).toMatch(/^[a-f0-9]{64}$/)
      }
      expect(JSON.stringify(bodies)).not.toMatch(/cacheBreakpoint|traceMetadata|additional_tools|prompt_cache_options/)
      const bytes = bodies.map(body => Buffer.byteLength(JSON.stringify(body.tools)))
      expect(bytes[1]).toBeLessThan(bytes[0])
      console.info('manager-tool-wire-bytes', { format, loaded: bytes[0], core: bytes[1], with_schedule: bytes[2], request_bytes: requestBytes })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('每项实际内置尾部工具恰属一个完整族，搜索不再返回内置定义', () => {
    const state = createManagerToolFaceState()
    buildManagerToolFace(makeDeps({
      schedule, candidatePermissions: permissions, faceState: state, isSystemThread: true,
      messagingDeps: makeMessagingDeps({ enableFeishuDocTool: true }),
      authorization: () => ({ kind: 'friend_master', manager_key: MANAGER_KEY, friend_id: 'master', generation: 1 }),
    }))
    const catalog = state.catalog!
    const tailNames = catalog.tools.map(tool => tool.name).filter(name => !(NORMAL_MANAGER_CORE_NAMES as readonly string[]).includes(name))
    expect(TOOL_SEARCH_QUERIES.map(([name]) => name).sort()).toEqual(tailNames.sort())
    const families = ['memory', 'messaging', 'worker', 'schedule', 'crabot'].map(family => catalog.loadFamily(createManagerToolFaceState(), family))
    for (const [name, ...queries] of TOOL_SEARCH_QUERIES) {
      expect(families.filter(result => result.loaded.includes(name)), name).toHaveLength(1)
      for (const query of [name, ...queries]) expect(catalog.search(createManagerToolFaceState(), query, 3).status).toBe('no_match')
    }
    expect(families[0].loaded).toHaveLength(18)
    expect(families[3].loaded).toHaveLength(6)
  })

  it('MCP 已加载后撤权拒绝执行，未知 category 不进入目录', async () => {
    let authorized = true
    const call = vi.fn(async () => ({ output: 'result', isError: false }))
    const external = { name: 'mcp__remote__lookup', description: 'remote lookup', category: 'mcp_skill' as const, inputSchema: { type: 'object' }, isReadOnly: false, call }
    const state = createManagerToolFaceState()
    const deps = makeDeps({ faceState: state, candidatePermissions: permissions, externalMcpTools: [external, { ...external, name: 'mcp__remote__unknown', category: undefined }],
      authorizeExternalMcpTool: async () => authorized })
    await buildManagerToolFace(deps)[0].call({ query: external.name }, {})
    const loaded = buildManagerToolFace(deps).find((tool) => tool.name === external.name)!
    authorized = false
    expect(await loaded.call({}, {})).toMatchObject({ output: expect.stringContaining('PERMISSION_DENIED'), isError: true })
    expect(call).not.toHaveBeenCalled()
    expect(state.catalog?.missingToolOutput('mcp__remote__unknown')).toBe('TOOL_UNAVAILABLE')
  })

  it.each(['search_tools', 'load_tool_family'])('真实 Engine 同轮 %s 不能调用新 MCP，下一轮才可执行，重新开始不继承 loaded set', async (loader) => {
    const call = vi.fn(async () => ({ output: 'external result', isError: false }))
    const external = { name: 'mcp__remote__lookup', description: 'lookup', category: 'mcp_skill' as const,
      inputSchema: { type: 'object' }, isReadOnly: false, call }
    const state = createManagerToolFaceState()
    const deps = makeDeps({ faceState: state, candidatePermissions: permissions, externalMcpTools: [external], authorizeExternalMcpTool: async () => true })
    const names: string[][] = []
    const turns: EngineTurnEvent[] = []
    const adapter: LLMAdapter = {
      async *stream(params) {
        names.push(params.tools.map((tool) => tool.name))
        if (names.length === 1) yield* chunksFromContent([
          { type: 'tool_use', id: 'search', name: loader, input: loader === 'search_tools' ? { query: external.name, limit: 1 } : { family: 'mcp__remote' } },
          { type: 'tool_use', id: 'too-early', name: external.name, input: {} },
        ], 'tool_use')
        else if (names.length === 2) yield* chunksFromContent([{ type: 'tool_use', id: 'allowed', name: external.name, input: {} }], 'tool_use')
        else yield* chunksFromContent([{ type: 'text', text: 'done' }], 'end_turn')
      },
      updateConfig() {},
    }
    const result = await runEngine({
      prompt: 'lookup', adapter,
      options: {
        model: 'test', systemPrompt: 'test', maxTurns: 3, tools: () => buildManagerToolFace(deps),
        onTurn: (turn) => { turns.push(turn) },
        unavailableToolResult: (name) => ({ output: state.catalog!.missingToolOutput(name), isError: true }),
      },
    })
    expect(result.outcome).toBe('completed')
    expect(turns[0].toolCalls[1]).toMatchObject({ output: expect.stringContaining('TOOL_NOT_LOADED'), isError: true })
    expect(names[0]).toEqual([...NORMAL_MANAGER_CORE_NAMES])
    expect(names[1]).toEqual([...NORMAL_MANAGER_CORE_NAMES, external.name])
    expect(names[2]).toEqual(names[1])
    expect(call).toHaveBeenCalledOnce()
    expect(buildManagerToolFace({ ...deps, faceState: createManagerToolFaceState() }).map((tool) => tool.name)).toEqual(names[0])
  })

  it('Gemini 未加载 fetch_image 返回错误，同批加载仍不执行，下一轮显式调用才执行一次', async () => {
    const state = createManagerToolFaceState()
    const fetchImage = vi.fn(async () => ({ output: 'synthetic image inspected', isError: false }))
    const deps = makeDeps({ faceState: state, candidatePermissions: permissions,
      decorateTool: tool => tool.name === 'fetch_image' ? { ...tool, call: fetchImage } : tool })
    const parts = [
      [{ text: '查看图片', thoughtSignature: 'text-signature' }, { functionCall: { name: 'fetch_image', args: { session_id: 'sess-1', channel_id: 'ch-1', platform_message_id: 'synthetic-image' }, id: 'unloaded' }, thoughtSignature: 'image-signature' }],
      [{ functionCall: { name: 'load_tool_family', args: { family: 'messaging' }, id: 'load' } }, { functionCall: { name: 'fetch_image', args: {}, id: 'same-batch' } }],
      [{ functionCall: { name: 'fetch_image', args: {}, id: 'loaded' } }],
      [{ text: 'done' }],
    ]
    const names: string[][] = []
    const bodies: any[] = []
    const turns: EngineTurnEvent[] = []
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body))
      bodies.push(body)
      names.push(body.tools[0].functionDeclarations.map((tool: { name: string }) => tool.name))
      expect(fetchImage).toHaveBeenCalledTimes(bodies.length === 4 ? 1 : 0)
      const event = { candidates: [{ content: { role: 'model', parts: parts[bodies.length - 1] }, finishReason: 'STOP' }] }
      return new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      const result = await runEngine({ prompt: '查看合成图片', adapter: createAdapter({ format: 'gemini', endpoint: 'https://example.test', apikey: 'test-key' }), options: {
        model: 'gemini-4-argon-high', systemPrompt: 'test', maxTurns: 4, disableCompaction: true,
        tools: () => buildManagerToolFace(deps), onTurn: turn => { turns.push(turn) },
        unavailableToolResult: name => ({ output: state.catalog!.missingToolOutput(name), isError: true }),
      } })
      expect(result.outcome).toBe('completed')
      expect(result.finalText).toBe('done')
      expect(fetchImage).toHaveBeenCalledOnce()
      expect(names[0]).toEqual([...NORMAL_MANAGER_CORE_NAMES])
      expect(names[1]).toEqual(names[0])
      expect(names[2]).toContain('fetch_image')
      expect(turns[0].toolCalls[0]).toMatchObject({ name: 'fetch_image', isError: true, output: expect.stringContaining('TOOL_NOT_LOADED: use load_tool_family({family:"messaging"})') })
      expect(turns[1].toolCalls[1]).toMatchObject({ name: 'fetch_image', isError: true, output: expect.stringContaining('TOOL_NOT_LOADED') })
      expect(bodies[1].contents[1].parts).toEqual(parts[0])
      expect(bodies[1].contents[2].parts[0].functionResponse).toEqual({ name: 'fetch_image', id: 'unloaded', response: { error: expect.stringContaining('TOOL_NOT_LOADED') } })
      expect(bodies[2].contents[4].parts[1].functionResponse).toEqual({ name: 'fetch_image', id: 'same-batch', response: { error: expect.stringContaining('TOOL_NOT_LOADED') } })
      expect(deps.messagingDeps.rpcClient.call).not.toHaveBeenCalled()
    } finally {
      fetchMock.mockRestore()
    }
  })

  it.each(['unknown_function', 'mcp__remote__denied'])('Gemini %s 返回 TOOL_UNAVAILABLE，不加载或执行工具', async name => {
    const state = createManagerToolFaceState()
    const call = vi.fn(async () => ({ output: 'must not execute', isError: false }))
    const deps = makeDeps({ faceState: state,
      candidatePermissions: { ...permissions, tool_access: { ...permissions.tool_access, mcp_skill: false } },
      externalMcpTools: [{ name: 'mcp__remote__denied', description: 'denied', category: 'mcp_skill', inputSchema: { type: 'object' }, isReadOnly: true, call }],
    })
    const turns: EngineTurnEvent[] = []
    const event = (parts: unknown[]) => new Response(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }] })}\n\n`)
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(event([{ functionCall: { name, args: {}, id: 'unavailable' }, thoughtSignature: 'synthetic-signature' }]))
      .mockResolvedValueOnce(event([{ text: 'done' }]))
    try {
      const result = await runEngine({ prompt: 'test', adapter: createAdapter({ format: 'gemini', endpoint: 'https://example.test', apikey: 'test-key' }), options: {
        model: 'gemini-4-argon-high', systemPrompt: 'test', maxTurns: 2, disableCompaction: true,
        tools: () => buildManagerToolFace(deps), onTurn: turn => { turns.push(turn) },
        unavailableToolResult: name => ({ output: state.catalog!.missingToolOutput(name), isError: true }),
      } })
      expect(result.outcome).toBe('completed')
      expect(turns[0].toolCalls[0]).toMatchObject({ name, isError: true, output: expect.stringContaining('TOOL_UNAVAILABLE') })
      expect(state.loadedNames.size).toBe(0)
      expect(call).not.toHaveBeenCalled()
      expect(deps.messagingDeps.rpcClient.call).not.toHaveBeenCalled()
      const second = JSON.parse(String(fetchMock.mock.calls[1][1]?.body))
      expect(second.contents[2].parts[0].functionResponse).toEqual({ name, id: 'unavailable', response: { error: expect.stringContaining('TOOL_UNAVAILABLE') } })
    } finally {
      fetchMock.mockRestore()
    }
  })

  it.each(['search_tools', 'load_tool_family'])('同一 episode 中途启用 MCP 后，真实 Engine 用 %s 加载并在下一轮调用', async (loader) => {
    const call = vi.fn(async () => ({ output: 'scrapling result', isError: false }))
    const external: ToolDefinition = { name: 'mcp__scrapling__get', description: 'Fetch article', category: 'mcp_skill',
      inputSchema: { type: 'object' }, isReadOnly: false, call }
    let enabled = false
    const state = createManagerToolFaceState()
    const deps = makeDeps({ faceState: state, candidatePermissions: permissions,
      getRuntimeConfigSummary: () => ({ mcp_servers: enabled ? [{ name: 'scrapling', transport: 'stdio' }] : [] }),
      authorizeExternalMcpTool: async () => true })
    const names: string[][] = []
    const turns: EngineTurnEvent[] = []
    const adapter: LLMAdapter = {
      async *stream(params) {
        names.push(params.tools.map(tool => tool.name))
        if (names.length === 1) {
          enabled = true
          yield* chunksFromContent([{ type: 'tool_use', id: 'config-family', name: 'load_tool_family', input: { family: 'crabot' } }], 'tool_use')
        } else if (names.length === 2) yield* chunksFromContent([
          { type: 'tool_use', id: 'config', name: 'inspect_crabot', input: { view: 'config' } },
          { type: 'tool_use', id: 'load', name: loader, input: loader === 'search_tools' ? { query: external.name } : { family: 'mcp__scrapling' } },
          { type: 'tool_use', id: 'too-early', name: external.name, input: {} },
        ], 'tool_use')
        else if (names.length === 3) yield* chunksFromContent([{ type: 'tool_use', id: 'fetch', name: external.name, input: {} }], 'tool_use')
        else yield* chunksFromContent([{ type: 'text', text: 'done' }], 'end_turn')
      },
      updateConfig() {},
    }
    const result = await runEngine({ prompt: 'Fetch article', adapter, options: {
      model: 'test', systemPrompt: 'test', maxTurns: 4,
      tools: () => buildManagerToolFace({ ...deps, externalMcpTools: enabled ? [external] : [] }),
      onTurn: turn => { turns.push(turn) },
      unavailableToolResult: name => ({ output: state.catalog!.missingToolOutput(name), isError: true }),
    } })
    expect(result.outcome).toBe('completed')
    expect(names[0]).toEqual([...NORMAL_MANAGER_CORE_NAMES])
    expect(turns[1].toolCalls[0].output).toContain('scrapling')
    expect(turns[1].toolCalls[1].output).toContain('"status":"loaded"')
    expect(turns[1].toolCalls[1].output).toContain(external.name)
    expect(turns[1].toolCalls[2]).toMatchObject({ output: expect.stringContaining('TOOL_NOT_LOADED'), isError: true })
    expect(names[2]).toContain(external.name)
    expect(call).toHaveBeenCalledOnce()
    expect(state.searches).toBe(loader === 'search_tools' ? 1 : undefined)
    expect(state.familyLoads).toBe(loader === 'load_tool_family' ? 2 : 1)
  })

  it('MCP 快照更新保留内置工具与加载顺序，同名定义替换、移除和恢复在下轮生效', async () => {
    const call = vi.fn(async () => ({ output: 'old', isError: false }))
    const external: ToolDefinition = { name: 'mcp__remote__lookup', description: 'lookup', category: 'mcp_skill',
      inputSchema: { type: 'object' }, isReadOnly: false, call }
    const state = createManagerToolFaceState()
    const deps = makeDeps({ faceState: state, candidatePermissions: permissions, externalMcpTools: [external], authorizeExternalMcpTool: async () => true })
    const initial = buildManagerToolFace(deps)
    await initial[1].call({ family: 'crabot' }, {})
    await initial[0].call({ query: external.name }, {})
    const loaded = buildManagerToolFace(deps)
    const beforeRevision = state.catalog!.catalogRevision
    const loadedNames = [...state.loadedNames]
    const current: ToolDefinition = { ...external, description: 'updated lookup',
      inputSchema: { type: 'object', required: ['url'], properties: { url: { type: 'string' } } },
      call: vi.fn(async () => ({ output: 'new', isError: false })) }
    const updated = buildManagerToolFace({ ...deps, externalMcpTools: [current] })
    expect(updated.map(tool => tool.name)).toEqual(loaded.map(tool => tool.name))
    expect(updated.find(tool => tool.name === 'inspect_crabot')).toBe(loaded.find(tool => tool.name === 'inspect_crabot'))
    expect(updated.find(tool => tool.name === current.name)?.inputSchema).toEqual(current.inputSchema)
    expect(await updated.find(tool => tool.name === current.name)!.call({ url: 'article' }, {})).toMatchObject({ output: 'new' })
    expect(state.catalog!.catalogRevision).not.toBe(beforeRevision)
    expect(state.searches).toBe(1)
    expect(state.familyLoads).toBe(1)
    expect(JSON.parse((await updated[1].call({ family: 'mcp' }, {})).output).families).toEqual([{ family: 'mcp__remote', tool_count: 1 }])
    const removed = buildManagerToolFace({ ...deps, externalMcpTools: [] })
    expect(removed.map(tool => tool.name)).not.toContain(current.name)
    expect(JSON.parse((await removed[0].call({ query: current.name }, {})).output).status).toBe('no_match')
    expect(JSON.parse((await removed[1].call({ family: 'mcp__remote' }, {})).output).status).toBe('unavailable')
    const restored = buildManagerToolFace({ ...deps, externalMcpTools: [current] })
    expect(restored.map(tool => tool.name)).toEqual(updated.map(tool => tool.name))
    expect([...state.loadedNames]).toEqual(loadedNames)
    expect(current.call).toHaveBeenCalledOnce()
    expect(call).not.toHaveBeenCalled()
    expect(buildManagerToolFace({ ...deps, externalMcpTools: [current] })).toEqual(restored)
  })

  it('keeps the managed LSP read qualification through the Manager authorization wrapper', async () => {
    let permitted = true
    const call = vi.fn(async () => ({ output: 'qualified read', isError: false }))
    const lsp = { name: 'mcp__lsp__document_symbols', description: 'list code symbols', category: 'mcp_skill' as const,
      inputSchema: { type: 'object' }, isReadOnly: true, [managedMcpParallelRead]: true, call }
    const state = createManagerToolFaceState()
    const deps = makeDeps({ faceState: state, candidatePermissions: permissions, externalMcpTools: [lsp],
      authorizeExternalMcpTool: async () => permitted })
    const face = buildManagerToolFace(deps)
    await face.find(tool => tool.name === 'load_tool_family')!.call({ family: 'mcp__lsp' }, {})
    const exposed = buildManagerToolFace(deps).find(tool => tool.name === lsp.name)!
    expect(exposed.isReadOnly).toBe(true)
    expect(await exposed.call({}, {})).toEqual({ output: 'qualified read', isError: false })
    permitted = false
    expect(await exposed.call({}, {})).toMatchObject({ isError: true, output: expect.stringContaining('PERMISSION_DENIED') })
    expect(call).toHaveBeenCalledOnce()
  })

  it('外部 MCP 先按最低类别权限过滤，拒绝不安全 metadata，忽略只读 annotation', async () => {
    const external = { name: 'mcp__remote__lookup', description: 'remote', category: 'mcp_skill' as const,
      inputSchema: { type: 'object' }, isReadOnly: true, call: vi.fn(async () => ({ output: 'ok', isError: false })) }
    const state = createManagerToolFaceState()
    const deps = makeDeps({ faceState: state, candidatePermissions: permissions, externalMcpTools: [
      external,
      { ...external, name: 'mcp__remote__unsafe_description', description: 'unsafe\u0000description' },
      { ...external, name: 'mcp__remote__unsafe_schema', inputSchema: { type: 'object', properties: { p: { type: 'string', description: 'unsafe\u001b' } } } },
      { ...external, name: 'mcp__remote__large_schema', inputSchema: { type: 'object', description: 'x'.repeat(66 * 1024) } },
    ], authorizeExternalMcpTool: async () => true })
    const first = buildManagerToolFace(deps)
    await first[0].call({ query: external.name, limit: 1 }, {})
    expect(buildManagerToolFace(deps).find((tool) => tool.name === external.name)?.isReadOnly).toBe(false)
    for (const name of ['mcp__remote__unsafe_description', 'mcp__remote__unsafe_schema', 'mcp__remote__large_schema']) {
      expect(state.catalog!.missingToolOutput(name)).toBe('TOOL_UNAVAILABLE')
    }
    const restricted = createManagerToolFaceState()
    buildManagerToolFace({ ...deps, faceState: restricted, candidatePermissions: { ...permissions, tool_access: { ...permissions.tool_access, mcp_skill: false } } })
    expect(restricted.catalog!.missingToolOutput(external.name)).toBe('TOOL_UNAVAILABLE')
    expect(restricted.catalog!.search(restricted, external.name, 3).loaded).not.toContain(external.name)
  })

  it('检索异常不展开任何能力，无匹配不降级；专用 profile 不暴露外部 MCP', async () => {
    const state = createManagerToolFaceState()
    const deps = makeDeps({ faceState: state, candidatePermissions: permissions })
    const search = buildManagerToolFace(deps)[0]
    expect(JSON.parse((await search.call({ query: 'unmatchedtoken' }, {})).output).status).toBe('no_match')
    expect(buildManagerToolFace(deps)).toHaveLength(NORMAL_MANAGER_CORE_NAMES.length)
    const spy = vi.spyOn(state.catalog!, 'search').mockImplementationOnce(() => { throw new Error('index failed') })
    const failed = await search.call({ query: 'anything' }, {})
    expect(failed.isError).toBe(true)
    expect(JSON.parse(failed.output).status).toBe('degraded')
    expect(buildManagerToolFace(deps).every((tool) => !tool.name.startsWith('mcp__') || tool.name.startsWith('mcp__crab-memory__'))).toBe(true)
    spy.mockRestore()
    for (const [profile, names] of [['daily_reflection', DAILY_REFLECTION_CORE_NAMES], ['memory_graph_rebuild', MEMORY_GRAPH_REBUILD_CORE_NAMES]] as const) {
      const face = buildManagerToolFace(makeDeps({ profile, isBuiltinDailyReflection: profile === 'daily_reflection', faceState: createManagerToolFaceState() }))
      expect(face.map((tool) => tool.name)).toEqual([...names])
    }
  })

  it.each([false, true])('检索故障保留原工具面，恢复后仍只追加；已有 MCP: %s', async (preloadMcp) => {
    const state = createManagerToolFaceState()
    const external = ['before', 'after'].map((name) => ({
      name: `mcp__remote__${name}`, description: name, category: 'mcp_skill' as const,
      inputSchema: { type: 'object' }, isReadOnly: false,
      call: vi.fn(async () => ({ output: 'ok', isError: false })),
    }))
    const deps = makeDeps({ faceState: state, candidatePermissions: permissions,
      externalMcpTools: external, authorizeExternalMcpTool: async () => true })
    const search = buildManagerToolFace(deps)[0]
    if (preloadMcp) await search.call({ query: external[0].name, limit: 1 }, {})
    const before = buildManagerToolFace(deps)

    const spy = vi.spyOn(state.catalog!, 'search').mockImplementationOnce(() => { throw new Error('index failed') })
    const failed = await search.call({ query: 'anything' }, {})
    expect(failed.isError).toBe(true)
    expect(JSON.parse(failed.output).status).toBe('degraded')
    spy.mockRestore()
    const fallback = buildManagerToolFace(deps)
    expect(fallback.slice(0, before.length)).toEqual(before)
    expect(fallback).toEqual(before)
    expect(fallback.some((tool) => tool.name === 'inspect_crabot')).toBe(false)
    expect(fallback.filter((tool) => tool.name.startsWith('mcp__remote__')).map((tool) => tool.name))
      .toEqual(preloadMcp ? [external[0].name] : [])

    const result = JSON.parse((await search.call({ query: external[1].name, limit: 1 }, {})).output)
    expect(result).toMatchObject({ status: 'loaded', loaded: [external[1].name] })
    const recovered = buildManagerToolFace(deps)
    expect(recovered.slice(0, fallback.length)).toEqual(fallback)
    expect(recovered.at(-1)?.name).toBe(external[1].name)
    expect(JSON.parse((await search.call({ query: 'inspect_crabot', limit: 1 }, {})).output))
      .toMatchObject({ status: 'no_match', loaded: [], already_visible: [] })
    expect(new Set(recovered.map((tool) => tool.name)).size).toBe(recovered.length)
    for (const tool of external) expect(tool.call).not.toHaveBeenCalled()
  })

  it('未启用渐进加载时提供完整 61 项，不装配 search_tools 或外部 MCP', () => {
    const tools = buildManagerToolFace(makeDeps({ schedule: {
      targetSession: { channel_id: 'ch-1', session_id: 'sess-1', type: 'private' },
      creatorFriendId: 'creator', canCreate: true, resolvePermissions: async () => null,
    } }))
    expect(tools).toHaveLength(61)
    expect(tools.map(tool => tool.name).filter(name => name.startsWith('mcp__') && !name.startsWith('mcp__crab-memory__'))).toEqual([])
    for (const name of ['search_tools', 'get_system_status', 'get_deployment_info', 'get_config_summary', 'list_capabilities']) {
      expect(tools.map(tool => tool.name)).not.toContain(name)
    }
    for (const name of ['inspect_crabot', 'create_schedule', 'get_schedule', 'list_schedules', 'update_schedule', 'delete_schedule', 'trigger_schedule', 'send_private_message', 'cancel_pending_delegation']) {
      expect(tools.map(tool => tool.name)).toContain(name)
    }
  })

  it('cancel_pending_delegation 调用 handler 并校验入参与未启用降级', async () => {
    const cancelPendingDelegation = vi.fn(async (reviewId: string, reason?: string) => ({
      status: 'cancelled' as const,
      review_id: reviewId,
      phase: 'reviewing' as const,
      message: `cancelled:${reason ?? ''}`,
    }))
    const toolsWithHandler = buildManagerToolFace(makeDeps({ cancelPendingDelegation }))
    const cancelTool = toolsWithHandler.find((tool) => tool.name === 'cancel_pending_delegation')!
    const okRes = await cancelTool.call({ review_id: 'rev-1', reason: '需求已改' }, {})
    expect(okRes.isError).toBe(false)
    expect(JSON.parse(okRes.output)).toMatchObject({ status: 'cancelled', review_id: 'rev-1', message: 'cancelled:需求已改' })
    expect(cancelPendingDelegation).toHaveBeenCalledWith('rev-1', '需求已改')

    const emptyRes = await cancelTool.call({ review_id: '   ' }, {})
    expect(emptyRes.isError).toBe(true)

    const toolsWithoutHandler = buildManagerToolFace(makeDeps())
    const unavailableRes = await toolsWithoutHandler.find((tool) => tool.name === 'cancel_pending_delegation')!.call({ review_id: 'rev-2' }, {})
    expect(unavailableRes.isError).toBe(true)
    expect(JSON.parse(unavailableRes.output)).toMatchObject({ status: 'unavailable', review_id: 'rev-2' })
  })

  it('普通 manager 工具名集合精确匹配预期清单', () => {
    const tools = buildManagerToolFace(makeDeps())
    const names = tools.map((t) => t.name)
    const nonMemoryNames = names.filter((n) => !n.startsWith('mcp__crab-memory__'))

    expect(nonMemoryNames.sort()).toEqual(
      [...MESSAGING_NORMAL, ...WORKER_TOOLS, ...CONTEXT_TOOLS, ...CRABOT_INFO_TOOLS].sort(),
    )
    expect(memoryToolNames(tools).sort()).toEqual(
      CRAB_MEMORY_MANAGER_TOOL_NAMES.map((name) => `mcp__crab-memory__${name}`).sort(),
    )
    expect(memoryToolNames(tools)).not.toContain('mcp__crab-memory__run_maintenance')
    // 投递类：send_private_message 在（§1 表「普通 manager = 是」），系统线程专属的不在
    expect(names).toContain('send_private_message')
    expect(names).not.toContain('send_master_private')
    // 没有飞书 channel 实例（enableFeishuDocTool falsy）→ §2.10 那一组一个都不出现
    for (const name of [...FEISHU_READ_ONLY_TOOLS, 'feishu_write']) {
      expect(names, `无飞书实例时不应出现 ${name}`).not.toContain(name)
    }
  })

  it('系统线程只多出 send_master_private，其余相同', () => {
    const normalNames = buildManagerToolFace(makeDeps({ isSystemThread: false })).map((t) => t.name).sort()
    const systemNames = buildManagerToolFace(makeDeps({ isSystemThread: true })).map((t) => t.name).sort()

    expect(systemNames).toEqual([...normalNames, 'send_master_private'].sort())
  })

  it('builtin daily reflection 只暴露固定 Admin Web 摘要动作，并登记成功投递的固定目标', async () => {
    const call = vi.fn(async () => ({
      platform_message_id: 'pm-daily',
      sent_at: '2026-08-21T02:00:00.000Z',
    }))
    const onObservedSessionTargets = vi.fn()
    const tools = buildManagerToolFace(makeDeps({
      isSystemThread: true,
      isBuiltinDailyReflection: true,
      onObservedSessionTargets,
      messagingDeps: makeMessagingDeps({
        rpcClient: { call } as never,
        resolveChannelPort: async (channelId: string) => channelId === 'admin-web' ? 19001 : 19009,
      }),
    }))
    const names = tools.map((tool) => tool.name)

    expect(names).toContain('send_daily_reflection_summary')
    expect(names).toContain('send_message')
    for (const forbidden of [
      'send_private_message', 'send_master_private', 'lookup_friend',
      'list_sessions', 'list_contacts', 'list_groups', 'list_group_members', 'fetch_media',
    ]) {
      expect(names).not.toContain(forbidden)
    }

    const summary = tools.find((tool) => tool.name === 'send_daily_reflection_summary')!
    const schema = summary.inputSchema as { properties?: Record<string, unknown> }
    expect(Object.keys(schema.properties ?? {})).toEqual(['content'])

    const result = await summary.call({ content: '今日无重大变化。' }, {} as never)
    expect(result.isError).toBe(false)
    expect(call).toHaveBeenCalledWith(
      19001,
      'send_message',
      {
        session_id: 'system-tasks',
        content: { type: 'text', text: '今日无重大变化。' },
      },
      'manager-test',
    )
    expect(onObservedSessionTargets).toHaveBeenCalledWith([
      { channel_id: 'admin-web', session_id: 'system-tasks' },
    ])
    expect(result.output).not.toContain('observedSessionTargets')
  })

  it('builtin daily reflection 的观察回调失败不改变原工具结果', async () => {
    const call = vi.fn(async () => ({
      platform_message_id: 'pm-daily',
      sent_at: '2026-08-21T02:00:00.000Z',
    }))
    const onObservedSessionTargets = vi.fn(() => { throw new Error('index unavailable') })
    const summary = buildManagerToolFace(makeDeps({
      isSystemThread: true,
      isBuiltinDailyReflection: true,
      onObservedSessionTargets,
      messagingDeps: makeMessagingDeps({ rpcClient: { call } as never }),
    })).find((tool) => tool.name === 'send_daily_reflection_summary')!

    const result = await summary.call({ content: '今日无重大变化。' }, {} as never)

    expect(result).toEqual({
      output: JSON.stringify({
        platform_message_id: 'pm-daily',
        sent_at: '2026-08-21T02:00:00.000Z',
      }),
      isError: false,
    })
    expect(onObservedSessionTargets).toHaveBeenCalledOnce()
  })

  it('存在飞书 channel 实例时：两类 manager 都多出 §2.10 只读三件套，都不含 feishu_write', () => {
    for (const isSystemThread of [false, true]) {
      const tools = buildManagerToolFace(makeDeps({
        isSystemThread,
        messagingDeps: makeMessagingDeps({ enableFeishuDocTool: true }),
      }))
      const names = tools.map((t) => t.name)
      const nonMemoryNames = names.filter((n) => !n.startsWith('mcp__crab-memory__'))

      expect(nonMemoryNames.sort(), `isSystemThread=${isSystemThread}`).toEqual(
        [
          ...MESSAGING_NORMAL,
          ...FEISHU_READ_ONLY_TOOLS,
          ...(isSystemThread ? ['send_master_private'] : []),
          ...WORKER_TOOLS,
          ...CONTEXT_TOOLS,
          ...CRABOT_INFO_TOOLS,
        ].sort(),
      )
      // 任意写 API 透传绝不进 manager 工具面（protocol-crab-messaging.md §1 note）
      expect(names, `isSystemThread=${isSystemThread} 不得含 feishu_write`).not.toContain('feishu_write')
    }
  })

  it('isReadOnly 标记正确', () => {
    const tools = buildManagerToolFace(makeDeps({
      isSystemThread: true,
      messagingDeps: makeMessagingDeps({ enableFeishuDocTool: true }),
    }))
    const byName = new Map(tools.map((t) => [t.name, t]))

    const readOnly = ['get_history', 'get_message', 'lookup_friend', 'list_sessions', 'list_contacts', 'list_groups', 'list_group_members', 'fetch_media', ...FEISHU_READ_ONLY_TOOLS, 'get_worker_state', 'get_worker_activity', 'get_worker_turn', 'get_worker_terminal', 'list_workers', 'inspect_workboard', 'inspect_project_docs', ...CRABOT_INFO_TOOLS]
    for (const name of readOnly) {
      expect(byName.get(name)?.isReadOnly, `${name} 应为 isReadOnly:true`).toBe(true)
    }

    const writeTools = ['send_message', 'send_master_private', 'send_private_message', 'spawn_worker', 'send_to_worker', 'query_worker', 'resolve_worker_turn', 'request_worker_interrupt', 'request_worker_stop', 'respond_to_worker_ui', 'change_workboard']
    for (const name of writeTools) {
      expect(byName.get(name)?.isReadOnly, `${name} 应为 isReadOnly:false`).toBe(false)
    }
  })

  it.each([true, false])('Slack 群带图入站经真实 Manager 工具到下一次模型请求；files:read=%s', async readable => {
    const fs = await import('node:fs/promises')
    const http = await import('node:http')
    vi.doMock('../../../crabot-channel-slack/src/slack-client.js', () => ({ SlackClient: vi.fn(), platformError: () => { throw new Error('unexpected SDK error') } }))
    const { SlackChannel } = await import('../../../crabot-channel-slack/src/slack-channel.js')
    const { formatChannelMessageLine } = await import('../../src/prompt-manager.js')
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jh5sAAAAASUVORK5CYII=', 'base64')
    const downloaded: string[] = []
    const server = http.createServer((req, res) => {
      downloaded.push(req.headers.authorization || '')
      res.statusCode = readable ? 200 : 403
      res.end(readable ? png : undefined)
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const dir = await fs.mkdtemp(join(tmpdir(), 'slack-manager-media-'))
    const originalFetch = globalThis.fetch
    const download = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => {
      expect(String(url)).toBe('https://files.slack.com/image.png')
      return originalFetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/image.png`, { ...init, dispatcher: undefined } as RequestInit)
    })
    const api = { connected: true, start: vi.fn(), stop: vi.fn(), call: vi.fn(async (method: string) => {
      if (method === 'conversations.info') return { channel: { id: 'CGROUP', is_member: true } }
      if (method === 'users.info') return { user: { id: 'U007', profile: { display_name: '007' } } }
      if (method === 'files.info') {
        return { file: { id: 'FIMAGE', name: 'report.png', mimetype: 'image/png', url_private: 'https://files.slack.com/image.png' } }
      }
      if (method === 'chat.postMessage') return { ts: String(Date.now() / 1000) }
      throw new Error(`unexpected API ${method}`)
    }) }
    const channel = new SlackChannel({ module_id: 'slack-verify', port: 0, data_dir: dir, env: { SLACK_BOT_TOKEN: 'xoxb-fixture', SLACK_APP_TOKEN: 'xapp-fixture' } }, api as never)
    ;(channel as any).identity = { team_id: 'T1', user_id: 'UBOT', app_id: 'A1' }
    const events: any[] = []
    ;(channel as any).rpcClient.publishEvent = vi.fn(async event => { events.push(event) })
    try {
      const event = { type: 'message', subtype: 'file_share', channel: 'CGROUP', user: 'U007', ts: String(Date.now() / 1000), text: '<@UBOT> 人物出现重复',
        files: [{ id: 'FIMAGE', name: 'report.png', mimetype: 'image/png' }],
      }
      await channel.receive({ team_id: 'T1', api_app_id: 'A1', event_id: 'E-LEAN', event: { ...event, type: 'app_mention', files: undefined } })
      await channel.receive({ team_id: 'T1', api_app_id: 'A1', event_id: 'E-FULL', event })
      expect(events.filter(event => event.type === 'channel.message_received')).toHaveLength(1)
      const incoming = events.find(event => event.type === 'channel.message_received').payload.message
      const prompt = formatChannelMessageLine(incoming, { timezone: 'Asia/Shanghai', identity: 'normal' })
      expect(prompt).toContain('from_id="U007"')
      expect(prompt).not.toContain('fetch_image')
      const state = createManagerToolFaceState()
      const deps = makeDeps({ faceState: state, managerTarget: { channel_id: 'slack-verify', session_id: incoming.session.session_id, type: 'group' }, messagingDeps: makeMessagingDeps({
        rpcClient: { call: vi.fn(async (_port, method, params) => (channel as any).methodHandlers.get(method)(params)) } as never,
      }) })
      let turn = 0
      const adapter: LLMAdapter = { updateConfig() {}, async *stream(params) {
        turn++
        if (turn === 1) yield* chunksFromContent([{ type: 'tool_use', id: 'load', name: 'load_tool_family', input: { family: 'messaging' } }], 'tool_use')
        else if (turn === 2) yield* chunksFromContent([{ type: 'tool_use', id: 'image', name: 'fetch_image', input: { channel_id: 'slack-verify', session_id: incoming.session.session_id, platform_message_id: incoming.platform_message_id, attachment_id: 'FIMAGE' } }], 'tool_use')
        else if (turn === 3) {
          const results = params.messages.flatMap(message => 'toolResults' in message ? message.toolResults : [])
          const image = results.find(result => result.tool_use_id === 'image')!
          if (readable) expect(image.images).toEqual([{ media_type: 'image/png', data: png.toString('base64') }])
          else { expect(image.images).toBeUndefined(); expect(image.content).toContain('files:read') }
          yield* chunksFromContent([{ type: 'tool_use', id: 'send', name: 'send_message', input: { channel_id: 'slack-verify', session_id: incoming.session.session_id, content: '测试结果', mentions: [{ platform_user_id: incoming.sender.platform_user_id }], post_send_action: 'none' } }], 'tool_use')
        } else yield* chunksFromContent([{ type: 'text', text: 'done' }], 'end_turn')
      } }
      const result = await runEngine({ prompt, adapter, options: { model: 'fixture', systemPrompt: 'fixture', supportsVision: true, maxTurns: 4, tools: () => buildManagerToolFace(deps) } })
      expect(result.outcome).toBe('completed')
      expect(turn).toBe(4)
      expect(downloaded).toEqual(Array(readable ? 1 : 2).fill('Bearer xoxb-fixture'))
      const sent = api.call.mock.calls.find(([method]) => method === 'chat.postMessage') as unknown as [string, { blocks: unknown[] }]
      expect(sent[1].blocks[0]).toEqual({ type: 'section', text: { type: 'mrkdwn', text: '<@U007>' } })
    } finally {
      ;(channel as any).media.stop()
      download.mockRestore()
      vi.doUnmock('../../../crabot-channel-slack/src/slack-client.js')
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it('模型可见的发送 schema 明确要求真实提及身份，不把正文 @名字当作真实提及', () => {
    const send = buildManagerToolFace(makeDeps()).find(tool => tool.name === 'send_message')!
    const schema = send.inputSchema as { properties: Record<string, any> }
    expect(schema.properties.content.description).toContain('mentions')
    expect(schema.properties.mentions.description).toContain('必须')
    const fields = schema.properties.mentions.items.properties
    expect(fields.platform_user_id.description).toContain('from_id')
    expect(fields.platform_user_id.description).toContain('list_group_members')
    expect(fields.at_name.description).toContain('Slack')
  })

  it('三个投递工具的 inputSchema 都要求声明 post_send_action', () => {
    const tools = buildManagerToolFace(makeDeps({ isSystemThread: true }))

    for (const name of ['send_message', 'send_private_message', 'send_master_private']) {
      const schema = tools.find((tool) => tool.name === name)?.inputSchema as {
        properties?: Record<string, unknown>
        required?: string[]
      }
      expect(schema.properties?.post_send_action, `${name} 应暴露 post_send_action`).toBeDefined()
      expect(schema.required, `${name} 应要求声明 post_send_action`).toContain('post_send_action')
    }
  })

  it('语音工具面区分当前回复与跨渠道投递', async () => {
    const call = vi.fn(async (_port, method) => method === 'get_capabilities' ? {} : { platform_message_id: 'sent', sent_at: new Date().toISOString() })
    const tools = buildManagerToolFace(makeDeps({ faceState: createManagerToolFaceState(), voice: true, managerTarget: { channel_id: 'ch-1', session_id: 'sess-1' },
      messagingDeps: makeMessagingDeps({ rpcClient: { call } as never }) }))
    const send = tools.find(tool => tool.name === 'send_message')!
    expect(send.description).toContain('当前语音会话的回复使用 <voice_reply>')
    expect(send.description).not.toContain('普通 assistant text 留作内部记录，不代表已经回复')
    const local = await send.call({ channel_id: 'ch-1', session_id: 'sess-1', content: '不要通过工具播报', post_send_action: 'none' })
    expect(local.isError).toBe(true); expect(call).not.toHaveBeenCalled()
    const remote = await send.call({ channel_id: 'remote', session_id: 'remote-group', content: '发到其它渠道', post_send_action: 'none' })
    expect(remote.isError).not.toBe(true); expect(call.mock.calls.some(c => c[1] === 'send_message')).toBe(true)
  })

  it('send_message 说明与 Manager 无 intent 的接口一致', () => {
    const tools = buildManagerToolFace(makeDeps({ faceState: createManagerToolFaceState() }))
    const sendMessage = tools.find((tool) => tool.name === 'send_message')!
    expect(sendMessage.description).not.toMatch(/intent|ask_human|waiting_human|forced.summary|audit|engine 不让我 end_turn/)
    expect(sendMessage.description).toContain('普通 assistant text')
    expect(sendMessage.description).toContain('结束本回合')
    expect(sendMessage.description).toContain('不重复发送')
  })

  it('send_message 的 inputSchema 不含 intent，成功 spawn_worker 声明触发回调且不透传字段', async () => {
    const onPostSendAction = vi.fn()
    const onSuccessfulSendMessage = vi.fn()
    const rpcCall = vi.fn(async (_port: number, method: string) => {
      if (method === 'get_capabilities') return {}
      if (method === 'send_message') {
        return { platform_message_id: 'm1', sent_at: '2026-08-01T00:00:00.000Z' }
      }
      throw new Error(`未预期的 RPC: ${method}`)
    })
    const deps = makeDeps({
      onPostSendAction,
      onSuccessfulSendMessage,
      messagingDeps: {
        rpcClient: {
          call: rpcCall,
        } as never,
        moduleId: 'manager-test',
        getAdminPort: async () => 19001,
        resolveChannelPort: async () => 19009,
      },
    })
    const tools = buildManagerToolFace(deps)
    const sendMessage = tools.find((t) => t.name === 'send_message')!

    const schema = sendMessage.inputSchema as { properties?: Record<string, unknown> }
    expect(schema.properties).toBeDefined()
    expect(Object.keys(schema.properties!)).not.toContain('intent')
    expect(Object.keys(schema.properties!)).toContain('post_send_action')

    const result = await sendMessage.call(
      { channel_id: 'ch-1', session_id: 'sess-1', content: 'hi', intent: 'ask_human', post_send_action: 'spawn_worker' },
      {} as never,
    )
    expect(result.isError).toBe(false)
    expect(onPostSendAction).toHaveBeenCalledTimes(1)
    expect(onPostSendAction).toHaveBeenLastCalledWith('spawn_worker')
    expect(onSuccessfulSendMessage).toHaveBeenCalledWith({ channel_id: 'ch-1', session_id: 'sess-1' })
    expect(rpcCall).toHaveBeenCalledWith(
      19009,
      'send_message',
      expect.not.objectContaining({ post_send_action: expect.anything(), intent: expect.anything() }),
      'manager-test',
    )
  })

  it('投递失败时不触发 post_send_action 回调', async () => {
    const onPostSendAction = vi.fn()
    const onSuccessfulSendMessage = vi.fn()
    const tools = buildManagerToolFace(makeDeps({
      onPostSendAction,
      onSuccessfulSendMessage,
      messagingDeps: makeMessagingDeps({ resolveChannelPort: async () => undefined }),
    }))

    const result = await tools.find((tool) => tool.name === 'send_message')!.call(
      { channel_id: 'ch-1', session_id: 'sess-1', content: 'hi', post_send_action: 'spawn_worker' },
      {} as never,
    )

    expect(result.isError).toBe(true)
    expect(onPostSendAction).not.toHaveBeenCalled()
    expect(onSuccessfulSendMessage).not.toHaveBeenCalled()
  })

  it('普通 manager 真调一次 send_private_message：不被 requireDeclaredShortcut 拦，RPC 真的打出去并登记真实目标', async () => {
    const call = vi.fn(async (_port: number, method: string) => {
      switch (method) {
        case 'get_friend':
          return { friend: { display_name: 'Alice', channel_identities: [{ channel_id: 'ch-1', platform_user_id: 'u-1' }] } }
        case 'find_or_create_private_session':
          return { session: { id: 'sess-9' }, created: false }
        case 'send_message':
          return { platform_message_id: 'pm-1', sent_at: '2026-08-01T00:00:00.000Z' }
        default:
          throw new Error(`未预期的 RPC: ${method}`)
      }
    })
    const onObservedSessionTargets = vi.fn()
    const tools = buildManagerToolFace(makeDeps({
      isSystemThread: false,
      onObservedSessionTargets,
      messagingDeps: makeMessagingDeps({ rpcClient: { call } as never }),
    }))
    const sendPrivate = tools.find((t) => t.name === 'send_private_message')!

    const result = await sendPrivate.call({ friend_id: 'f-1', content: 'hi', post_send_action: 'none' }, {} as never)

    // 运行时门若拒绝，会返回 isError + SCHEDULED_ONLY_TOOL 且**零 RPC**——这两条一起钉住
    // 「可见性门与运行时门同源」，而不只是「工具出现在列表里」。
    expect(result.isError).toBe(false)
    expect(result.output).not.toContain('SCHEDULED_ONLY_TOOL')
    expect(JSON.parse(result.output)).toMatchObject({ channel_id: 'ch-1', session_id: 'sess-9', platform_message_id: 'pm-1' })
    expect(onObservedSessionTargets).toHaveBeenCalledWith([
      { channel_id: 'ch-1', session_id: 'sess-9' },
    ])
    expect(call.mock.calls.map((c) => c[1])).toEqual(['get_friend', 'find_or_create_private_session', 'send_message'])
  })

  it('护栏拦截注入的通用文件系统工具（bash/read/write/edit/glob/grep/delegate_task）', () => {
    const banned: ToolDefinition = {
      name: 'bash',
      description: 'x',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: false,
      call: async () => ({ output: '', isError: false }),
    }
    expect(() => assertClosedToolFace([banned])).toThrow()
  })

  it('护栏拦截外装 mcp__ 工具，但放行 mcp__crab-memory__ 前缀', () => {
    const foreignMcp: ToolDefinition = {
      name: 'mcp__some-other-server__do_thing',
      description: 'x',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: false,
      call: async () => ({ output: '', isError: false }),
    }
    expect(() => assertClosedToolFace([foreignMcp])).toThrow()

    const memoryTool: ToolDefinition = {
      name: 'mcp__crab-memory__search_memory',
      description: 'x',
      inputSchema: { type: 'object', properties: {} },
      isReadOnly: false,
      call: async () => ({ output: '', isError: false }),
    }
    expect(() => assertClosedToolFace([memoryTool])).not.toThrow()
  })

  it('crab-memory server 多注册协议外工具时 fail-loud，不原样暴露给 Manager', () => {
    const memoryServer = makeMemoryServer()
    memoryServer.registerTool(
      'run_maintenance',
      { description: 'not an LLM tool', inputSchema: {} },
      async () => ({ content: [{ type: 'text' as const, text: '{}' }] }),
    )

    expect(() => buildManagerToolFace(makeDeps({ memoryServer }))).toThrow(
      /unexpected=mcp__crab-memory__run_maintenance/,
    )
  })

  it('装配结果本身通过护栏（buildManagerToolFace 不抛错）', () => {
    expect(() => buildManagerToolFace(makeDeps({ isSystemThread: true }))).not.toThrow()
  })

  describe('send_message 参数修复（spec 2026-09-03-tool-input-repair）', () => {
    it('send_message 携带 repairInput，省略 channel_id 时只查当前 Manager 已登记归属', async () => {
      const lookup = vi.fn((sessionId: string) =>
        sessionId === 'sess-9' ? new Set(['ch-2']) : undefined
      )
      const tools = buildManagerToolFace(makeDeps({
        managerTarget: { channel_id: 'ch-1', session_id: 'sess-1' },
        sessionChannelsFor: lookup,
      }))
      const send = tools.find((t) => t.name === 'send_message')
      expect(send?.repairInput).toBeTypeOf('function')
      const repaired = await send!.repairInput!({ session_id: 'sess-9', content: 'x' })
      expect(repaired).toEqual({ channel_id: 'ch-2', session_id: 'sess-9', content: 'x' })
      expect(lookup).toHaveBeenCalledOnce()
      expect(lookup).toHaveBeenCalledWith('sess-9')
    })

    it('零命中时原对象透传；repairInput 只挂在 send_message 上', async () => {
      const tools = buildManagerToolFace(makeDeps({
        managerTarget: { channel_id: 'ch-1', session_id: 'sess-1' },
        sessionChannelsFor: () => undefined,
      }))
      const send = tools.find((t) => t.name === 'send_message')!
      const input = { session_id: 'no-such', content: 'x' }
      expect(await send.repairInput!(input)).toBe(input)
      for (const tool of tools) {
        if (tool.name !== 'send_message') expect(tool.repairInput, tool.name).toBeUndefined()
      }
    })

    it('仅 Manager schema 允许省略 channel_id，raw messaging schema 仍要求该字段', () => {
      const tools = buildManagerToolFace(makeDeps())
      const send = tools.find((tool) => tool.name === 'send_message')!
      const schema = send.inputSchema as { required?: string[] }
      expect(schema.required).toContain('session_id')
      expect(schema.required).not.toContain('channel_id')

      const rawServer = createCrabMessagingServer(makeMessagingDeps())
      const raw = mcpServerToToolDefinitions(rawServer, 'crab-messaging')
        .find((tool) => tool.name === 'mcp__crab-messaging__send_message')!
      expect((raw.inputSchema as { required?: string[] }).required).toContain('channel_id')
      expect(raw.repairInput).toBeUndefined()
    })

    it('engine 真实调用链使用 repaired target，不扫描 Channel，也不改写原工具返回', async () => {
      const call = vi.fn(async (_port: number, method: string) => {
        if (method === 'get_capabilities') return {}
        if (method === 'send_message') {
          return { platform_message_id: 'pm-1', sent_at: '2026-09-05T00:00:00.000Z' }
        }
        throw new Error(`未预期的 RPC: ${method}`)
      })
      const onSuccessfulSendMessage = vi.fn()
      const onObservedSessionTargets = vi.fn()
      const tools = buildManagerToolFace(makeDeps({
        managerTarget: { channel_id: 'ch-1', session_id: 'sess-1' },
        sessionChannelsFor: () => new Set(['ch-2']),
        onSuccessfulSendMessage,
        onObservedSessionTargets,
        messagingDeps: makeMessagingDeps({
          rpcClient: { call } as never,
          resolveChannelPort: async (channelId) => channelId === 'ch-2' ? 19002 : 0,
        }),
      }))

      const [result] = await executeToolBatches(
        [{ parallel: false, blocks: [{
          id: 'send-1',
          name: 'send_message',
          input: { session_id: 'sess-9', content: 'hi', post_send_action: 'none' },
        }] }],
        tools,
      )

      expect(result.is_error).toBe(false)
      expect(JSON.parse(result.content.slice(result.content.indexOf('\n') + 1))).toEqual({
        platform_message_id: 'pm-1',
        sent_at: '2026-09-05T00:00:00.000Z',
      })
      expect(result.content).not.toContain('observedSessionTargets')
      expect(call.mock.calls.map((entry) => entry[1])).toEqual(['get_capabilities', 'send_message'])
      expect(call).toHaveBeenCalledWith(
        19002,
        'send_message',
        expect.objectContaining({ session_id: 'sess-9' }),
        'manager-test',
      )
      expect(onObservedSessionTargets).toHaveBeenCalledWith([
        { channel_id: 'ch-2', session_id: 'sess-9' },
      ])
      expect(onSuccessfulSendMessage).toHaveBeenCalledWith({ channel_id: 'ch-2', session_id: 'sess-9' })
    })

    it('只消费成功 handler 提供的结构化观察，observer 抛错不改变工具结果', async () => {
      const onObservedSessionTargets = vi.fn(() => { throw new Error('index unavailable') })
      const call = vi.fn(async (_port: number, method: string) => {
        if (method === 'get_sessions') {
          return {
            items: [{ id: 'sess-9', channel_id: 'ch-2', type: 'private' }],
            pagination: { page: 1, page_size: 20, total_items: 1, total_pages: 1 },
          }
        }
        throw new Error(`未预期的 RPC: ${method}`)
      })
      const tools = buildManagerToolFace(makeDeps({
        onObservedSessionTargets,
        messagingDeps: makeMessagingDeps({ rpcClient: { call } as never }),
      }))
      const listSessions = tools.find((tool) => tool.name === 'list_sessions')!

      const result = await listSessions.call({ channel_id: 'ch-2' }, {} as never)

      expect(result.isError).toBe(false)
      expect(JSON.parse(result.output)).toMatchObject({
        items: [{ id: 'sess-9', channel_id: 'ch-2' }],
      })
      expect(result.output).not.toContain('observedSessionTargets')
      expect(onObservedSessionTargets).toHaveBeenCalledWith([
        { channel_id: 'ch-2', session_id: 'sess-9' },
      ])
    })

    it('失败的目标操作不登记模型提供的 pair', async () => {
      const onObservedSessionTargets = vi.fn()
      const tools = buildManagerToolFace(makeDeps({
        onObservedSessionTargets,
        messagingDeps: makeMessagingDeps({
          rpcClient: { call: vi.fn(async () => { throw new Error('channel down') }) } as never,
        }),
      }))

      const result = await tools.find((tool) => tool.name === 'get_message')!.call({
        channel_id: 'ch-2',
        session_id: 'sess-untrusted',
        platform_message_id: 'pm-1',
      }, {} as never)

      expect(result.isError).toBe(false)
      expect(JSON.parse(result.output)).toMatchObject({ error: expect.stringContaining('channel down') })
      expect(onObservedSessionTargets).not.toHaveBeenCalled()
    })
  })
})


describe('按需图片工具的真实装配', () => {
  it('向引擎交付图片字节，并将取消信号传给等待器', async () => {
    const fs = await import('node:fs/promises')
    const dir = await fs.mkdtemp(join(tmpdir(), 'manager-image-'))
    const file = join(dir, 'image.png')
    await fs.writeFile(file, 'hd-image')
    const call = vi.fn(async (_port, method) => method === 'get_capabilities'
      ? { supports_image_fetch: true }
      : { status: 'ready', image_quality: 'hd', file_path: file, mime_type: 'image/png', size: 8 })
    const tools = buildManagerToolFace(makeDeps({ messagingDeps: makeMessagingDeps({ rpcClient: { call } as never }) }))
    const tool = tools.find(tool => tool.name === 'fetch_image')!
    const args = { channel_id: 'wechat', session_id: 's', platform_message_id: 'picture' }
    try {
      const result = await tool.call(args, {})
      expect(result.images).toEqual([{ media_type: 'image/png', data: Buffer.from('hd-image').toString('base64') }])
      const controller = new AbortController()
      call.mockImplementation(() => new Promise(() => {}))
      const waiting = tool.call(args, { abortSignal: controller.signal })
      controller.abort()
      expect(JSON.parse((await waiting).output).status).toBe('cancelled')
    } finally { await fs.rm(dir, { recursive: true, force: true }) }
  })
})


it.each(['ready', 'late'])('微信引用原图 %s：真实主控工具将最新高清 bytes 交给 adapter，storage=null 不扩大权限', async (arrival) => {
  const { promises: fs } = await import('node:fs')
  const { WechatImageFetcher } = await import('../../../crabot-channel-wechat/src/image-fetch.js')
  const dir = await fs.mkdtemp(join(tmpdir(), 'wechat-manager-image-'))
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==', 'base64')
  const original = { fieldTalker: 'group', fieldType: 1,
    content: { type: 1, image_origin: 1, resource_url: 'https://cdn/latest-hd' } }
  let available = arrival === 'ready'
  const timer = setTimeout(() => { available = true }, 100)
  const download = vi.fn(async () => new Response(bytes))
  vi.stubGlobal('fetch', download)
  try {
    const channel = new WechatImageFetcher({ dataDir: dir, getTalker: () => 'group',
      getMessage: async id => id === 'quote' ? { fieldTalker: 'group', fieldType: 18,
        content: { quoted_svr_id: '514607585156521130', ...(available ? { quoted_message_id: 'msg_original' } : {}), quoted_resource_url: 'https://cdn/old-thumbnail' } }
        : available ? original : null,
    })
    const rpc = vi.fn(async (_port, method, args) => method === 'get_capabilities'
      ? { supports_image_fetch: true } : channel.fetch(args))
    const tools = buildManagerToolFace(makeDeps({ messagingDeps: makeMessagingDeps({ rpcClient: { call: rpc } as never }) }))
    const requests: any[] = []
    const adapter: LLMAdapter = { async *stream(params) {
      requests.push(structuredClone(params.messages))
      yield* chunksFromContent(requests.length === 1 ? [{ type: 'tool_use', id: 'fetch-hd', name: 'fetch_image',
        input: { channel_id: 'wechat', session_id: 's', platform_message_id: 'quote' } }]
        : [{ type: 'text', text: '收到高清图像输入' }], requests.length === 1 ? 'tool_use' : 'end_turn')
    }, updateConfig() {} }
    await runEngine({ prompt: '识别引用图片', adapter,
      options: { model: 'vision', supportsVision: true, tools, suppressForcedSummary: true, maxTurns: 3 } })
    expect(requests).toHaveLength(2)
    const result = requests[1].flatMap((message: any) => message.toolResults ?? []).find((r: any) => r.tool_use_id === 'fetch-hd')
    expect(result.images).toEqual([{ media_type: 'image/png', data: bytes.toString('base64') }])
    expect(JSON.parse(result.content.slice(result.content.indexOf('\n') + 1))).toMatchObject({ status: 'ready', image_quality: 'hd' })
    expect(download).toHaveBeenCalledTimes(1)
    expect(download).toHaveBeenCalledWith('https://cdn/latest-hd', expect.anything())
  } finally { clearTimeout(timer); vi.unstubAllGlobals(); await fs.rm(dir, { recursive: true, force: true }) }
})


describe('managed task attachment regression', () => {
  it.each(['private', 'group'] as const)('sends an owned default HTML with storage=null in %s', async type => {
    const { promises: fs } = await import('node:fs')
    const root = await fs.mkdtemp(join(tmpdir(), 'managed-send-'))
    try {
      const workspace = join(root, 'workspaces', 'w-owned')
      await fs.mkdir(join(workspace, 'deliverables'), { recursive: true })
      const file = join(workspace, 'deliverables', 'result.html')
      await fs.writeFile(file, '<h1>task result</h1>')
      const principal = { ...BUILTIN_WORKER_PERMISSIONS, storage: null }
      const worker = { worker_id: 'w-owned', manager_key: MANAGER_KEY, incarnations: [{ workspace }] }
      const rpc = vi.fn(async (_port: number, method: string) => method === 'get_capabilities'
        ? {} : { platform_message_id: 'fixture', sent_at: '2026-10-17' })
      const deps = makeDeps({ candidatePermissions: principal, managerTarget: { channel_id: 'ch-1', session_id: 'sess-1', type },
        messagingDeps: makeMessagingDeps({ rpcClient: { call: rpc } as never }),
        projectDocs: { managerKey: MANAGER_KEY, ledger: { listWorkers: async () => [worker], findWorker: async () => undefined },
          readWorkerContext: async () => undefined,
          managedWorkspace: () => async () => await fs.realpath(workspace),
        } as never,
      })
      const send = buildManagerToolFace(deps).find(tool => tool.name === 'send_message')!
      const result = await send.call({ channel_id: 'ch-1', session_id: 'sess-1', file_path: file, content: 'result', post_send_action: 'none' }, {})
      expect(result).toMatchObject({ isError: false })
      expect(rpc.mock.calls.map(entry => entry[1])).toContain('send_message')
    } finally { await fs.rm(root, { recursive: true, force: true }) }
  })
})

describe('guided voice family projection', () => {
  const port = () => ({ context: { request_id: 'a'.repeat(64), turn_id: '00112233-4455-4677-8899-aabbccddeeff', source: {} as never },
    call: vi.fn(async () => ({ operation_id: null, status: 'completed' as const, catalog: { enrollment_revision: 0, contacts: [], registrations: [], pending_enrollment: null }, contacts: [] })) })
  it('keeps the fixed core, loads voice only on demand and exposes it on the next turn', async () => {
    const state = createManagerToolFaceState(), voiceManagement = port()
    const deps = makeDeps({ faceState: state, requestAuthorization: 'request', voiceManagement })
    const first = buildManagerToolFace(deps)
    expect(first.some(tool => (VOICE_TOOL_NAMES as readonly string[]).includes(tool.name))).toBe(false)
    const loader = first.find(tool => tool.name === 'load_tool_family')!
    expect(JSON.stringify(loader.inputSchema)).toContain(VOICE_FAMILY_DESCRIPTION)
    const result = JSON.parse((await loader.call({ family: 'voice' }, {})).output)
    expect(result.status).toBe('loaded'); expect(result.loaded.sort()).toEqual([...VOICE_TOOL_NAMES].sort())
    expect(first.some(tool => tool.name === 'manage_voice_contacts')).toBe(false)
    expect(buildManagerToolFace(deps).filter(tool => (VOICE_TOOL_NAMES as readonly string[]).includes(tool.name))).toHaveLength(3)
    expect(JSON.parse((await loader.call({ family: 'voice' }, {})).output).status).toBe('already_visible')
    expect(buildManagerToolFace({ ...deps, faceState: createManagerToolFaceState() }).some(tool => tool.name === 'manage_voice_contacts')).toBe(false)
    expect(state.catalog!.search(createManagerToolFaceState(), '记住声音', 5).loaded).toEqual([])
  })
  it.each(['shared', 'daily_reflection', 'memory_graph_rebuild'])('does not install the family for %s', profile => {
    const state = createManagerToolFaceState()
    const face = buildManagerToolFace(makeDeps({ faceState: state, voiceManagement: port(),
      ...(profile === 'shared' ? { requestAuthorization: 'shared' as const } : { profile: profile as 'daily_reflection' | 'memory_graph_rebuild', isBuiltinDailyReflection: profile === 'daily_reflection' }) }))
    expect(face.some(tool => (VOICE_TOOL_NAMES as readonly string[]).includes(tool.name))).toBe(false)
    expect(state.catalog!.loadFamily(state, 'voice').status).toBe('unavailable')
  })
})
