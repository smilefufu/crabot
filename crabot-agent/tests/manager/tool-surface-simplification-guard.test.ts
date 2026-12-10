import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, it, expect, vi } from 'vitest'
import {
  NORMAL_MANAGER_CORE_NAMES,
  DAILY_REFLECTION_CORE_NAMES,
  MEMORY_GRAPH_REBUILD_CORE_NAMES,
  createManagerToolFaceState,
  serializedToolSetBytes,
} from '../../src/manager/tools/tool-catalog.js'
import { buildManagerToolFace, assertClosedToolFace, type ToolFaceDeps } from '../../src/manager/tools/tool-face.js'
import { MANAGER_IDENTITY, assembleManagerSystemPrompt } from '../../src/manager/prompt.js'
import { renderGuidance, guidanceNames } from '../../src/guidance/catalog.js'
import { BUILTIN_WORKER_PERMISSIONS } from '../../src/workers/builtin/runtime.js'
import { createCrabMemoryServer } from '../../src/mcp/crab-memory.js'
import { ManagerWorkboardStore } from '../../src/manager/workboard-store.js'
import { defineTool } from '../../src/engine/index.js'
import type { ManagerKey } from '../../src/manager/types.js'
import type { ResolvedPermissions } from '../../src/types.js'

const MANAGER_KEY = 'slack::sess-guard' as ManagerKey

function fullWritePermissions(): ResolvedPermissions {
  return {
    tool_access: {
      memory: true,
      messaging: true,
      task: true,
      mcp_skill: true,
      file_io: true,
      browser: true,
      shell: true,
      remote_exec: true,
      desktop: false,
    },
    cli_access: {
      provider: 'write',
      agent: 'write',
      mcp: 'write',
      skill: 'write',
      schedule: 'write',
      channel: 'write',
      friend: 'write',
      permission: 'write',
      config: 'write',
      undo: 'write',
    },
    storage: null,
    memory_scopes: [],
  }
}

function makeDeps(overrides: Partial<ToolFaceDeps> = {}): ToolFaceDeps {
  const perms = fullWritePermissions()
  return {
    harness: {} as never,
    workerContext: () => ({
      managerKey: MANAGER_KEY,
      reportTo: { channel_id: 'slack', session_id: 'sess-guard' },
      principalPermissions: perms,
    }),
    messagingDeps: {
      rpcClient: { call: vi.fn() } as never,
      moduleId: 'manager-test',
      getAdminPort: async () => 19001,
      resolveChannelPort: async () => 19009,
    },
    memoryServer: createCrabMemoryServer(
      {
        rpcClient: { callSensitive: vi.fn(), call: vi.fn() } as never,
        moduleId: 'manager-test',
        getMemoryPort: async () => 19100,
      },
      {
        accessContext: { actor_kind: 'conversation', memory_enabled: true },
        visibility: 'internal',
        scopes: [],
        isMasterPrivate: false,
      },
    ),
    callAdmin: vi.fn(async () => ({})) as unknown as ToolFaceDeps['callAdmin'],
    isSystemThread: false,
    workboard: {
      store: new ManagerWorkboardStore(join(tmpdir(), 'tool-surface-guard')),
      managerKey: MANAGER_KEY,
    },
    projectDocs: {
      ledger: { listWorkers: vi.fn(async () => []), findWorker: vi.fn(async () => undefined) } as never,
      readWorkerContext: vi.fn(async () => undefined),
      managerKey: MANAGER_KEY,
    },
    candidatePermissions: perms,
    selfManagement: {
      resolvePermissions: async () => perms,
      actorLabel: 'friend:master',
    },
    ...overrides,
  }
}

describe('Guard 1: 双 Agent 工具面简装防退化守卫', () => {
  it('锁定 NORMAL_MANAGER_CORE_NAMES 严格为 18 项且顺序不变（零核心膨胀）', () => {
    expect(NORMAL_MANAGER_CORE_NAMES).toEqual([
      'search_tools',
      'load_tool_family',
      'load_guidance',
      'get_execution_capabilities',
      'send_message',
      'get_history',
      'list_workers',
      'get_worker_state',
      'get_worker_activity',
      'send_to_worker',
      'get_worker_turn',
      'resolve_worker_turn',
      'get_worker_terminal',
      'spawn_worker',
      'cancel_pending_delegation',
      'inspect_workboard',
      'change_workboard',
      'inspect_project_docs',
    ])
    expect(NORMAL_MANAGER_CORE_NAMES).toHaveLength(18)
  })

  it('全权限 Master 场景首轮工具仅含 18 核心，self-management 工具绝不预装且 schema 预算受控', () => {
    const faceState = createManagerToolFaceState()
    const externalMcp = [
      defineTool({
        name: 'mcp__lineage-collab__queue_status',
        description: 'Queue status check',
        inputSchema: { type: 'object', properties: {} },
        isReadOnly: false,
        category: 'mcp_skill',
        call: async () => ({ output: 'ok', isError: false }),
      }),
    ]
    const initial = buildManagerToolFace(makeDeps({ faceState, externalMcpTools: externalMcp }))
    expect(initial.map((t) => t.name)).toEqual([...NORMAL_MANAGER_CORE_NAMES])
    for (const lazyName of ['inspect_crabot', 'manage_mcp', 'manage_skill', 'undo_crabot_change']) {
      expect(initial.map((t) => t.name)).not.toContain(lazyName)
    }
    // 首轮 schema 总字节保持精简，不因自管理扩展退化膨胀（<= 28 KiB）
    const bytes = serializedToolSetBytes(initial)
    expect(bytes).toBeLessThanOrEqual(28 * 1024)
  })

  it('tool_access.messaging=false 时即使 get_history 在核心工具面仍受运行时权限拦截', async () => {
    const faceState = createManagerToolFaceState()
    const basePerms = fullWritePermissions()
    const deniedPerms: ResolvedPermissions = {
      ...basePerms,
      tool_access: { ...basePerms.tool_access, messaging: false },
    }
    const tools = buildManagerToolFace(makeDeps({
      faceState,
      candidatePermissions: deniedPerms,
      workerContext: () => ({
        managerKey: MANAGER_KEY,
        reportTo: { channel_id: 'slack', session_id: 'sess-guard' },
        principalPermissions: deniedPerms,
      }),
      selfManagement: { resolvePermissions: async () => deniedPerms, actorLabel: 'friend:guest' },
    }))
    const getHistory = tools.find((t) => t.name === 'get_history')!
    expect(getHistory).toBeDefined()
    const res = await getHistory.call({ channel_id: 'ch-1', session_id: 's-1' }, {})
    expect(res.isError).toBe(true)
    expect(res.output).toContain('PERMISSION_DENIED')
  })

  it('专用 profile 与 Worker 角色严禁暴露 crabot / crabot_manage 控制面', () => {
    const dailyState = createManagerToolFaceState()
    const dailyInitial = buildManagerToolFace(makeDeps({
      faceState: dailyState,
      profile: 'daily_reflection',
      isBuiltinDailyReflection: true,
    }))
    expect(dailyInitial.map((t) => t.name)).toEqual([...DAILY_REFLECTION_CORE_NAMES])
    expect(dailyState.catalog!.loadFamily(dailyState, 'crabot').status).toBe('unavailable')
    expect(dailyState.catalog!.loadFamily(dailyState, 'crabot_manage').status).toBe('unavailable')

    const graphState = createManagerToolFaceState()
    const graphInitial = buildManagerToolFace(makeDeps({
      faceState: graphState,
      profile: 'memory_graph_rebuild',
    }))
    expect(graphInitial.map((t) => t.name)).toEqual([...MEMORY_GRAPH_REBUILD_CORE_NAMES])
    expect(graphState.catalog!.loadFamily(graphState, 'crabot_manage').status).toBe('unavailable')

    for (const domain of Object.keys(BUILTIN_WORKER_PERMISSIONS.cli_access) as Array<keyof typeof BUILTIN_WORKER_PERMISSIONS.cli_access>) {
      expect(BUILTIN_WORKER_PERMISSIONS.cli_access[domain]).toBe('none')
    }
    expect(() => assertClosedToolFace(dailyInitial)).not.toThrow()
  })

  it('核心提示词仅保留极简自省锚点，详细规程放在懒加载 guidance manager.self-management', () => {
    expect(MANAGER_IDENTITY).toContain('自查或调整自身配置时加载 crabot/crabot_manage 族，不让人类手改重启。')
    expect(guidanceNames('manager')).toContain('manager.self-management')
    const prompt = assembleManagerSystemPrompt({ managerKey: MANAGER_KEY, isSystemThread: false })
    expect(prompt).not.toContain('不可逆删除：首次不传 confirmation_token')
    expect(renderGuidance('manager', 'manager.self-management')).toContain('manage_mcp')
  })
})
