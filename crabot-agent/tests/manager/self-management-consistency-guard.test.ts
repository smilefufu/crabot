import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, it, expect, vi } from 'vitest'
import { CLI_DOMAINS, classifyCliSubcommand, type CliDomain } from 'crabot-shared'
import { INSPECT_CRABOT_DOMAIN_VIEWS } from '../../src/manager/tools/crabot-info.js'
import { buildManagerToolFace, type ToolFaceDeps } from '../../src/manager/tools/tool-face.js'
import { createManagerToolFaceState } from '../../src/manager/tools/tool-catalog.js'
import { createCrabMemoryServer } from '../../src/mcp/crab-memory.js'
import { ManagerWorkboardStore } from '../../src/manager/workboard-store.js'
import type { ManagerKey } from '../../src/manager/types.js'
import type { ResolvedPermissions } from '../../src/types.js'

const MANAGER_KEY = 'slack::sess-consistency' as ManagerKey

function makePermissions(fill: 'none' | 'read' | 'write'): ResolvedPermissions {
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
      provider: fill,
      agent: fill,
      mcp: fill,
      skill: fill,
      schedule: fill,
      channel: fill,
      friend: fill,
      permission: fill,
      config: fill,
      undo: fill,
    },
    storage: null,
    memory_scopes: [],
  }
}

function buildTestDeps(permissions: ResolvedPermissions, faceState = createManagerToolFaceState()): ToolFaceDeps {
  return {
    harness: {} as never,
    workerContext: () => ({
      managerKey: MANAGER_KEY,
      reportTo: { channel_id: 'slack', session_id: 'sess-consistency' },
      principalPermissions: permissions,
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
      store: new ManagerWorkboardStore(join(tmpdir(), 'consistency-guard')),
      managerKey: MANAGER_KEY,
    },
    projectDocs: {
      ledger: { listWorkers: vi.fn(async () => []), findWorker: vi.fn(async () => undefined) } as never,
      readWorkerContext: vi.fn(async () => undefined),
      managerKey: MANAGER_KEY,
    },
    faceState,
    candidatePermissions: permissions,
    selfManagement: {
      resolvePermissions: async () => permissions,
      actorLabel: 'friend:test',
    },
  }
}

describe('Guard 2: cli_access 10 域 × 读/写/路由三层一致性守卫', () => {
  it('CLI_DOMAINS 全部 10 个域均具备只读自省覆盖', () => {
    const readCoverage = new Set<CliDomain>([
      ...INSPECT_CRABOT_DOMAIN_VIEWS,
      'config', // inspect_crabot({ view: 'config' })
      'schedule', // list_schedules / get_schedule
    ])
    for (const domain of CLI_DOMAINS) {
      expect(readCoverage.has(domain), `缺少域 ${domain} 的只读自省入口`).toBe(true)
    }
    expect(readCoverage.size).toBe(CLI_DOMAINS.length)
  })

  it('全部 10 个 cli_access 写域互斥且完整分区到 Phase 1 已上线或 Phase 2/3 明确待办，禁止静默死域', () => {
    const phase1ImplementedWriteDomains: readonly CliDomain[] = ['schedule', 'mcp', 'skill', 'undo']
    const phasedFutureWriteDomains: Readonly<Record<string, 'Phase 2' | 'Phase 3'>> = {
      provider: 'Phase 2',
      config: 'Phase 2',
      agent: 'Phase 2',
      channel: 'Phase 2',
      friend: 'Phase 3',
      permission: 'Phase 3',
    }
    const union = new Set<CliDomain>([...phase1ImplementedWriteDomains, ...(Object.keys(phasedFutureWriteDomains) as CliDomain[])])
    expect(union.size).toBe(CLI_DOMAINS.length)
    for (const domain of CLI_DOMAINS) {
      const inPhase1 = phase1ImplementedWriteDomains.includes(domain)
      const inFuture = domain in phasedFutureWriteDomains
      expect(inPhase1 !== inFuture, `域 ${domain} 必须明确且唯一归属于 Phase 1 或 Phase 2/3`).toBe(true)
    }

    // 验证 Phase 1 已上线的管理写工具都能通过 Manager 工具族装载
    const state = createManagerToolFaceState()
    const deps = buildTestDeps(makePermissions('write'), state)
    buildManagerToolFace(deps)
    expect(state.catalog!.loadFamily(state, 'crabot_manage')).toMatchObject({
      status: 'loaded',
      loaded: expect.arrayContaining(['manage_mcp', 'manage_skill']),
    })
    expect(state.catalog!.loadFamily(state, 'crabot')).toMatchObject({
      status: 'loaded',
      loaded: expect.arrayContaining(['inspect_crabot', 'undo_crabot_change']),
    })
    expect(state.catalog!.loadFamily(state, 'schedule').loaded).toContain('list_schedules')
  })

  it('无权主体不可装载 crabot_manage，也不暴露写管理或 undo 工具', () => {
    const readOnlyState = createManagerToolFaceState()
    const readDeps = buildTestDeps(makePermissions('read'), readOnlyState)
    buildManagerToolFace(readDeps)
    expect(readOnlyState.catalog!.loadFamily(readOnlyState, 'crabot_manage')).toMatchObject({
      status: 'unavailable',
      complete: false,
      loaded: [],
    })
    expect(readOnlyState.catalog!.loadFamily(readOnlyState, 'crabot').loaded).not.toContain('undo_crabot_change')
    expect(readOnlyState.catalog!.missingToolOutput('manage_mcp')).toBe('TOOL_UNAVAILABLE')
    expect(readOnlyState.catalog!.missingToolOutput('manage_skill')).toBe('TOOL_UNAVAILABLE')
    expect(readOnlyState.catalog!.missingToolOutput('undo_crabot_change')).toBe('TOOL_UNAVAILABLE')
  })

  it('CLI 域分类表覆盖新增的 mcp update / mcp restart 命令', () => {
    expect(classifyCliSubcommand('mcp update')).toEqual({ domain: 'mcp', kind: 'write' })
    expect(classifyCliSubcommand('mcp restart')).toEqual({ domain: 'mcp', kind: 'write' })
  })
})
