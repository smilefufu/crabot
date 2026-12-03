import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { buildManagerToolFace, type ToolFaceDeps } from '../../src/manager/tools/tool-face.js'
import { createManagerToolFaceState } from '../../src/manager/tools/tool-catalog.js'
import { createCrabMemoryServer } from '../../src/mcp/crab-memory.js'
import { ManagerWorkboardStore } from '../../src/manager/workboard-store.js'
import { RequestManagerToolScope } from '../../src/manager/tools/request-tool-scope.js'
import { allowed, denied } from '../../src/permissions/tool-authorization.js'
import type { ManagerKey } from '../../src/manager/types.js'
import type { ResolvedPermissions } from '../../src/types.js'
import type { RequestPermissionSource } from '../../src/manager/request-permission-sources.js'
import type { RequestOperationFrame } from '../../src/manager/conversation-request-authority.js'

const KEY = 'slack::sess-e2e' as ManagerKey

function makePermissions(overrides: Partial<ResolvedPermissions['cli_access']> = {}): ResolvedPermissions {
  return {
    tool_access: {
      memory: true,
      messaging: true,
      task: true,
      mcp_skill: true,
      file_io: true,
      browser: false,
      shell: false,
      remote_exec: false,
      desktop: false,
    },
    cli_access: {
      provider: 'none',
      agent: 'none',
      mcp: 'none',
      skill: 'none',
      schedule: 'none',
      channel: 'none',
      friend: 'none',
      permission: 'none',
      config: 'none',
      undo: 'none',
      ...overrides,
    },
    storage: null,
    memory_scopes: [],
  }
}

describe('Guard 3B: Manager 自我认知与自我管理端到端闭环（含群聊请求边界）', () => {
  let root: string

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'crabot-self-mgmt-e2e-'))
  })

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true })
  })

  it('Master 流程：crabot 自省(status/mcp/skill) -> manage_mcp update 保留 env + restart + confirm delete -> manage_skill update/restore -> undo_crabot_change', async () => {
    const perms = makePermissions({ mcp: 'write', skill: 'write', undo: 'write' })
    const liveStatuses = [
      { name: 'lineage-collab', status: 'error' as const, tool_count: 0, last_error: 'missing --env-file', last_updated_at: '2026-12-03T00:00:00Z' },
    ]
    const syncRuntimeConfig = vi.fn(async () => {})
    const mcpState: { args: string[]; envKeys: string[] } = {
      args: ['-I', 'mcp_server.py'],
      envKeys: ['LINEAGE_AGENT'],
    }
    const callAdmin = vi.fn(async (method: string, params: Record<string, unknown>) => {
      switch (method) {
        case 'get_system_health':
          return { status: 'healthy', config_revision: 12, modules: [{ module_id: 'crabot-agent', status: 'running' }] }
        case 'inspect_mcp_servers':
          return {
            items: [{
              id: 'mcp-1',
              name: 'lineage-collab',
              transport: 'stdio',
              command: 'python3',
              args: mcpState.args,
              env_keys: mcpState.envKeys,
              header_keys: [],
              enabled: true,
              is_builtin: false,
              is_essential: false,
              can_disable: true,
              created_at: 't',
              updated_at: 't',
            }],
          }
        case 'inspect_skills':
          return { items: [{ id: 'sk-1', name: 'my-skill', has_previous_version: true, enabled: true }] }
        case 'update_mcp_server': {
          mcpState.args = (params.args as string[]) ?? mcpState.args
          if (params.env_set) {
            mcpState.envKeys = Array.from(new Set([...mcpState.envKeys, ...Object.keys(params.env_set as Record<string, string>)])).sort()
          }
          return {
            server: { id: 'mcp-1', name: 'lineage-collab', args: mcpState.args, env_keys: mcpState.envKeys, header_keys: [] },
            undo_id: 'undo-mcp-upd',
            runtime_changed: true,
          }
        }
        case 'restart_mcp_server':
          liveStatuses[0] = { ...liveStatuses[0], status: 'connected', tool_count: 14, last_error: '' }
          return {
            restarted: true,
            status: 'connected',
            server_id: 'mcp-1',
            server_name: 'lineage-collab',
            tool_count: 14,
            reload_scope: 'Manager 下一轮工具目录与新建 builtin Worker 立即生效',
          }
        case 'delete_mcp_server':
          if (!params.confirmation_token) {
            return {
              status: 'confirmation_required',
              operation: 'mcp:delete',
              confirmation_token: 'confirm-tok-1',
              expires_at: '2026-12-03T01:00:00Z',
              side_effects: [{ type: 'mcp_tools_removed', summary: 'remove lineage-collab' }],
              rollback_difficulty: 'high',
            }
          }
          return { status: 'deleted', deleted: true, server_id: 'mcp-1', server_name: 'lineage-collab' }
        case 'update_skill':
          return { skill: { id: 'sk-1', name: 'my-skill', has_previous_version: true }, undo_id: 'undo-sk-upd' }
        case 'restore_skill':
          return { skill: { id: 'sk-1', name: 'my-skill', content: '# Restored v1' }, undo_id: 'undo-sk-rest' }
        case 'execute_undo':
          return {
            undone: true,
            dry_run: false,
            entry: { id: params.undo_id ?? 'undo-mcp-upd', operation: 'mcp:update', summary: 'restore', preview_description: 'restore', actor: 'friend:master', executed_at: 't', expires_at: 't' },
            affected_domains: ['mcp'],
          }
        default:
          throw new Error(`unexpected RPC ${method}`)
      }
    })

    const faceState = createManagerToolFaceState()
    const deps: ToolFaceDeps = {
      harness: {} as never,
      workerContext: () => ({ managerKey: KEY, reportTo: { channel_id: 'slack', session_id: 'sess-e2e' }, principalPermissions: perms }),
      messagingDeps: { rpcClient: { call: vi.fn() } as never, moduleId: 'm', getAdminPort: async () => 1, resolveChannelPort: async () => 2 },
      memoryServer: createCrabMemoryServer({ rpcClient: { callSensitive: vi.fn(), call: vi.fn() } as never, moduleId: 'm', getMemoryPort: async () => 3 },
        { accessContext: { actor_kind: 'conversation', memory_enabled: true }, visibility: 'internal', scopes: [], isMasterPrivate: false }),
      callAdmin: callAdmin as unknown as ToolFaceDeps['callAdmin'],
      isSystemThread: false,
      workboard: { store: new ManagerWorkboardStore(root), managerKey: KEY },
      projectDocs: { ledger: { listWorkers: vi.fn(), findWorker: vi.fn() } as never, readWorkerContext: vi.fn(), managerKey: KEY },
      faceState,
      candidatePermissions: perms,
      selfManagement: {
        resolvePermissions: async () => perms,
        actorLabel: 'friend:master',
        getMcpLiveStatuses: () => liveStatuses,
        syncRuntimeConfig,
      },
    }

    const core = buildManagerToolFace(deps)
    const loader = core.find((t) => t.name === 'load_tool_family')!
    expect((await loader.call({ family: 'crabot' }, {})).isError).toBe(false)
    expect((await loader.call({ family: 'crabot_manage' }, {})).isError).toBe(false)

    const loaded = buildManagerToolFace(deps)
    const inspectTool = loaded.find((t) => t.name === 'inspect_crabot')!
    const manageMcp = loaded.find((t) => t.name === 'manage_mcp')!
    const manageSkill = loaded.find((t) => t.name === 'manage_skill')!
    const undoTool = loaded.find((t) => t.name === 'undo_crabot_change')!

    const statusRes = JSON.parse((await inspectTool.call({ view: 'status' }, {})).output)
    expect(statusRes.mcp_live_statuses[0]).toMatchObject({ name: 'lineage-collab', status: 'error', last_error: 'missing --env-file' })

    const mcpView = JSON.parse((await inspectTool.call({ view: 'mcp' }, {})).output)
    expect(mcpView.items[0].live_status.status).toBe('error')

    const updMcp = JSON.parse((await manageMcp.call({
      action: 'update',
      ref: 'lineage-collab',
      args: ['-I', 'mcp_server.py', '--env-file=crabot-poll.env'],
      env_set: { NEW_FLAG: '1' },
    }, {})).output)
    expect(updMcp.server.env_keys).toEqual(['LINEAGE_AGENT', 'NEW_FLAG'])
    expect(updMcp.undo_id).toBe('undo-mcp-upd')
    expect(syncRuntimeConfig).toHaveBeenCalledTimes(1)

    const restartRes = JSON.parse((await manageMcp.call({ action: 'restart', ref: 'lineage-collab' }, {})).output)
    expect(restartRes).toMatchObject({ restarted: true, status: 'connected', tool_count: 14 })
    expect(restartRes.reload_scope).toContain('Manager')

    const confirmPreview = JSON.parse((await manageMcp.call({ action: 'delete', ref: 'lineage-collab' }, {})).output)
    expect(confirmPreview).toMatchObject({ status: 'confirmation_required', confirmation_token: 'confirm-tok-1' })

    const confirmDone = JSON.parse((await manageMcp.call({ action: 'delete', ref: 'lineage-collab', confirmation_token: 'confirm-tok-1' }, {})).output)
    expect(confirmDone).toMatchObject({ deleted: true })

    expect(JSON.parse((await manageSkill.call({ action: 'update', ref: 'my-skill', content: '# V2' }, {})).output)).toMatchObject({ undo_id: 'undo-sk-upd' })
    expect(JSON.parse((await manageSkill.call({ action: 'restore', ref: 'my-skill' }, {})).output)).toMatchObject({ skill: { content: '# Restored v1' } })

    const undoRes = JSON.parse((await undoTool.call({ undo_id: 'undo-mcp-upd' }, {})).output)
    expect(undoRes).toMatchObject({ undone: true, affected_domains: ['mcp'] })
    expect(syncRuntimeConfig).toHaveBeenCalled()
  })

  it('权限门控：仅读主体允许 inspect_crabot(mcp) 但拒绝 manage_mcp；零权限主体拒绝 inspect_crabot 域视图', async () => {
    let currentPerms = makePermissions({ mcp: 'read' })
    const faceState = createManagerToolFaceState()
    const deps: ToolFaceDeps = {
      harness: {} as never,
      workerContext: () => ({ managerKey: KEY, reportTo: { channel_id: 'slack', session_id: 'sess-e2e' }, principalPermissions: currentPerms }),
      messagingDeps: { rpcClient: { call: vi.fn() } as never, moduleId: 'm', getAdminPort: async () => 1, resolveChannelPort: async () => 2 },
      memoryServer: createCrabMemoryServer({ rpcClient: { callSensitive: vi.fn(), call: vi.fn() } as never, moduleId: 'm', getMemoryPort: async () => 3 },
        { accessContext: { actor_kind: 'conversation', memory_enabled: true }, visibility: 'internal', scopes: [], isMasterPrivate: false }),
      callAdmin: vi.fn(async () => ({ items: [] })) as unknown as ToolFaceDeps['callAdmin'],
      isSystemThread: false,
      workboard: { store: new ManagerWorkboardStore(root), managerKey: KEY },
      projectDocs: { ledger: { listWorkers: vi.fn(), findWorker: vi.fn() } as never, readWorkerContext: vi.fn(), managerKey: KEY },
      faceState,
      candidatePermissions: currentPerms,
      selfManagement: { resolvePermissions: async () => currentPerms },
    }
    buildManagerToolFace(deps)
    expect(faceState.catalog!.loadFamily(faceState, 'crabot_manage').status).toBe('unavailable')
    expect(faceState.catalog!.loadFamily(faceState, 'crabot').loaded).toContain('inspect_crabot')

    const inspectTool = buildManagerToolFace(deps).find((t) => t.name === 'inspect_crabot')!
    expect((await inspectTool.call({ view: 'mcp' }, {})).isError).toBe(false)

    // 撤销读权限后实时生效：下一次直接调用 inspect_crabot({ view: 'mcp' }) 返回 PERMISSION_DENIED
    currentPerms = makePermissions({})
    const deniedRes = await inspectTool.call({ view: 'mcp' }, {})
    expect(deniedRes.isError).toBe(true)
    expect(deniedRes.output).toContain('PERMISSION_DENIED')
  })

  it('群聊 execute_request 单来源复核：Master 来源放行 manage_mcp，非 Master 群成员严格拒绝', async () => {
    const groupSource: RequestPermissionSource = { kind: 'group', subject_id: KEY, is_master: false, resolved: makePermissions({}) }
    const masterSource: RequestPermissionSource = { kind: 'friend', subject_id: 'f-master', is_master: true, resolved: makePermissions({ mcp: 'write' }) }

    const buildScope = (activeSource: RequestPermissionSource) => {
      const scope = new RequestManagerToolScope({
        context: {
          request: {
            request_id: 'req-1',
            manager_key: KEY,
            delivery: { kind: 'origin' },
            permission_sources: { group: groupSource, friend: activeSource.kind === 'friend' ? activeSource : null },
          } as never,
          authority: {
            executionScope: 'request',
            currentSources: async () => [activeSource],
            run: async <T>(check: (s: RequestPermissionSource) => Promise<{ allowed: boolean; reason?: string }>, exec: (f: RequestOperationFrame) => Promise<T>) => {
              const decision = await check(activeSource)
              if (!decision.allowed) throw new Error(decision.reason ?? 'PERMISSION_DENIED')
              const frame: RequestOperationFrame = {
                ceiling: activeSource,
                current: activeSource,
                source: { message: { session: { session_id: 'sess-e2e' } } } as never,
              } as never
              return exec(frame)
            },
          } as never,
        } as never,
        raw: (actor) => ({
          harness: {} as never,
          workerContext: () => ({ managerKey: KEY, reportTo: { channel_id: 'slack', session_id: 'sess-e2e' }, principalPermissions: actor.resolved }),
          messagingDeps: { rpcClient: { call: vi.fn() } as never, moduleId: 'm', getAdminPort: async () => 1, resolveChannelPort: async () => 2 },
          memoryServer: createCrabMemoryServer({ rpcClient: { callSensitive: vi.fn(), call: vi.fn() } as never, moduleId: 'm', getMemoryPort: async () => 3 },
            { accessContext: { actor_kind: 'conversation', memory_enabled: true }, visibility: 'internal', scopes: [], isMasterPrivate: false }),
          callAdmin: vi.fn(async () => ({ restarted: true, status: 'connected', server_id: 'm1', server_name: 's1', tool_count: 2, reload_scope: 'ok' })) as unknown as ToolFaceDeps['callAdmin'],
          isSystemThread: false,
          workboard: { store: new ManagerWorkboardStore(root), managerKey: KEY },
          projectDocs: { ledger: { listWorkers: vi.fn(), findWorker: vi.fn() } as never, readWorkerContext: vi.fn(), managerKey: KEY },
          candidatePermissions: actor.resolved,
          selfManagement: { resolvePermissions: async () => actor.resolved, actorLabel: actor.subject_id },
        }),
        checkOperation: async (name, _input, actor) => {
          if (name === 'manage_mcp') {
            return actor.resolved.cli_access.mcp === 'write' ? allowed : denied('PERMISSION_DENIED', 'need mcp write')
          }
          return allowed
        },
      })
      const fsState = createManagerToolFaceState()
      const deps: ToolFaceDeps = {
        harness: {} as never,
        workerContext: () => ({ managerKey: KEY, reportTo: { channel_id: 'slack', session_id: 'sess-e2e' }, principalPermissions: activeSource.resolved }),
        messagingDeps: { rpcClient: { call: vi.fn() } as never, moduleId: 'm', getAdminPort: async () => 1, resolveChannelPort: async () => 2 },
        memoryServer: createCrabMemoryServer({ rpcClient: { callSensitive: vi.fn(), call: vi.fn() } as never, moduleId: 'm', getMemoryPort: async () => 3 },
          { accessContext: { actor_kind: 'conversation', memory_enabled: true }, visibility: 'internal', scopes: [], isMasterPrivate: false }),
        callAdmin: vi.fn(async () => ({ restarted: true, status: 'connected', server_id: 'm1', server_name: 's1', tool_count: 2, reload_scope: 'ok' })) as unknown as ToolFaceDeps['callAdmin'],
        isSystemThread: false,
        workboard: { store: new ManagerWorkboardStore(root), managerKey: KEY },
        projectDocs: { ledger: { listWorkers: vi.fn(), findWorker: vi.fn() } as never, readWorkerContext: vi.fn(), managerKey: KEY },
        faceState: fsState,
        candidatePermissions: masterSource.resolved,
        selfManagement: { resolvePermissions: async () => activeSource.resolved, actorLabel: activeSource.subject_id },
        decorateTool: scope.decorate,
      }
      buildManagerToolFace(deps)
      fsState.catalog!.loadFamily(fsState, 'crabot_manage')
      return buildManagerToolFace(deps).find((t) => t.name === 'manage_mcp')!
    }

    const masterManageMcp = buildScope(masterSource)
    const okRes = await masterManageMcp.call({ action: 'restart', ref: 's1' }, {})
    expect(okRes.isError).toBe(false)
    expect(JSON.parse(okRes.output)).toMatchObject({ restarted: true, status: 'connected' })

    const deniedManageMcp = buildScope(groupSource)
    const denyRes = await deniedManageMcp.call({ action: 'restart', ref: 's1' }, {})
    expect(denyRes.isError).toBe(true)
    expect(denyRes.output).toContain('PERMISSION_DENIED')
  })
})
