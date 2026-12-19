import { requestSourceFor } from '../conversation-request-store.js'
import { workerRequestCaller } from './worker-request-context.js'
import { allowed } from '../../permissions/tool-authorization.js'
import { defineTool, type ToolDefinition } from '../../engine/index.js'
import type { ResolvedPermissions, CliAccessConfig, StoragePermission } from '../../types.js'
import type { WorkerImplId } from '../../workers/types.js'
import type { ToolFaceDeps } from './tool-face.js'
import { effectiveToolAccess, TOOL_ENTRY_EXPLANATIONS, type EffectiveToolAccessConfig, type EffectiveToolCategory, type ExecutionObservation } from 'crabot-shared'
import { executionAdmission } from '../../workers/execution-policy.js'
import { executionObservation } from '../../permissions/execution-observation.js'

export type DescribeExecutionTools = (impl: WorkerImplId, principal?: ResolvedPermissions) => ExecutionObservation
export interface ExecutionImplementation {
  impl: WorkerImplId
  ready: boolean | null
  admission: { status: 'allowed' | 'blocked' | 'conditional' | 'unknown'; reasons: string[] }
  observation: ExecutionObservation
}
export interface RequestExecutionCapabilities {
  schema_version: 1
  request_id: string
  request_sources: Array<
    | { kind: 'group' | 'friend'; subject_id: string; status: 'unavailable' }
    | { kind: 'group' | 'friend'; subject_id: string; is_master: boolean; status: 'available'; capabilities: ExecutionCapabilities }
  >
}
export interface ExecutionCapabilities {
  request_sources?: RequestExecutionCapabilities['request_sources']
  request?: {
    binding: import('../conversation-request.js').ConversationRequestBinding
    source: import('../request-permission-sources.js').ConversationRequestSource
    permission_sources: import('../request-permission-sources.js').ResolveRequestPermissionSourcesResult
  }
  schema_version: 1
  orchestration: { can_spawn: boolean; scope: 'current_manager'; reasons: string[] }
  authorization: {
    known: boolean
    source: 'current_principal' | 'worker_current' | 'missing'
    tool_access: EffectiveToolAccessConfig | null
    cli_access: CliAccessConfig | null
    storage: StoragePermission | null
    memory_scopes: string[] | null
    explanations: Record<EffectiveToolCategory, string>
    memory_enforcement: 'unverified'
  }
  role_capabilities: { role: 'manager'; child_profiles: string[] }
  execution: { implementations: ExecutionImplementation[] }
}

export function createExecutionCapabilitiesTool(deps: ToolFaceDeps): ToolDefinition {
  return defineTool({
    name: 'get_execution_capabilities',
    description: deps.requestAuthorization ? '核对当前执行边界的主体授权、角色职责和执行事实。共享主控只显示群公共授权，不代表发起人个人能力；独立请求显示固定来源及当前可用范围，不合并成一份更宽权限。worker_id 返回有权读取的 Worker 固定请求、分立的当前 request_sources 与最新主线记录；多来源能力逐份判断，不能只用顶层单一来源代表全部能力。planned 不代表实际收到工具，legacy_unknown 不代表权限被关闭。查询不派发、不授予权限；先按明确拒绝判断真实缺口。' : '核对主体授权、角色职责和执行事实。省略参数返回当前主体的新建计划；worker_id 返回当前会话 Worker 的固定主体和最新主线化身记录，impl 仅筛选新建计划。planned 不代表实际收到工具；legacy_unknown 不代表权限被关闭。工具调用明确拒绝前，不将缺记录或角色限制当成需要用户开权。查询不派发、不授予权限。',
    inputSchema: { type: 'object', properties: {
      worker_id: { type: 'string' }, impl: { type: 'string', enum: ['builtin', 'claude-code', 'codex'] },
    }, additionalProperties: false },
    isReadOnly: true,
    async call(input, callContext) {
      try {
        if (!input || typeof input !== 'object' || Array.isArray(input)
          || Object.keys(input).some(key => !['worker_id', 'impl'].includes(key))) throw new Error('仅接受 worker_id 或 impl')
        const args = input as { worker_id?: string; impl?: WorkerImplId }
        if (args.worker_id !== undefined && (typeof args.worker_id !== 'string' || !args.worker_id.trim())) throw new Error('worker_id 必须是非空字符串')
        if (args.impl !== undefined && !['builtin', 'claude-code', 'codex'].includes(args.impl)) throw new Error('未知执行实现')
        if (args.worker_id && args.impl) throw new Error('已有执行器的实现由台账决定，不同时接受 impl')
        const current = deps.workerContext()
        let principal = current.principalPermissions
        let implementations: WorkerImplId[] = args.impl ? [args.impl] : ['builtin', 'claude-code', 'codex']
        let request: ExecutionCapabilities['request']
        let recorded: ExecutionObservation | undefined
        let currentSources: import('../request-permission-sources.js').RequestPermissionSource[] | undefined
        if (args.worker_id) {
          const found = await deps.projectDocs.ledger.findWorker(args.worker_id)
          if (!found || found.managerKey !== current.managerKey) throw new Error('执行器不存在或不属于当前会话')
          if (deps.requestGuard) {
            const bound = await deps.requestGuard.load(args.worker_id)
            const caller = workerRequestCaller(callContext)
            if (caller) await deps.requestGuard.authorizeControl(args.worker_id, caller, async () => allowed)
            else if (bound && bound.worker.origin.request?.execution_scope !== 'group') throw new Error('REQUEST_CONTEXT_REQUIRED')
            if (bound) {
              request = { binding: bound.worker.origin.request!, source: requestSourceFor(bound.source), permission_sources: bound.request.permission_sources }
              currentSources = await deps.requestGuard.currentSources(args.worker_id)
            }
          } else if (found.worker.origin.request) throw new Error('CAPABILITY_UNKNOWN: Worker request guard unavailable')
          const incarnation = found.worker.incarnations.filter(item => item.forked_from === undefined).at(-1)
          if (!incarnation || incarnation.impl === 'legacy') throw new Error('该执行器没有现代主线化身')
          implementations = [incarnation.impl]
          principal = await deps.resolveWorkerPermissions?.(args.worker_id) ?? undefined
          recorded = incarnation.incarnation_id && deps.readExecutionObservation
            ? await deps.readExecutionObservation(args.worker_id, incarnation.incarnation_id, incarnation.impl)
            : executionObservation({ role: 'worker', impl: incarnation.impl, state: 'legacy_unknown', source: 'legacy',
                worker_id: args.worker_id, incarnation_id: incarnation.incarnation_id, constraints: ['该化身没有可核实记录；不从当前配置补推。'] })
        }
        const registry = deps.workerImplSnapshot?.()
        const entriesFor = (permissions: ResolvedPermissions | undefined) => implementations.map(impl => ({ impl,
          ready: registry?.statuses.find(item => item.impl === impl)?.ready ?? null,
          admission: executionAdmission(impl, permissions),
          observation: recorded ?? deps.describeExecutionTools?.(impl, permissions)
            ?? executionObservation({ role: 'worker', impl, source: 'execution_plan', constraints: ['当前装配计划不可核实。'] }),
        }))
        const authorizationFor = (permissions: ResolvedPermissions | undefined): ExecutionCapabilities['authorization'] => ({
          known: !!permissions, source: permissions ? args.worker_id ? 'worker_current' : 'current_principal' : 'missing',
          tool_access: permissions ? effectiveToolAccess(permissions.tool_access) : null,
          cli_access: permissions?.cli_access ?? null, storage: permissions?.storage ?? null,
          memory_scopes: permissions?.memory_scopes ?? null, explanations: TOOL_ENTRY_EXPLANATIONS, memory_enforcement: 'unverified',
        })
        const entries = entriesFor(principal)
        const eligible = args.worker_id ? [] : entries.filter(entry =>
          entry.impl !== 'builtin' && entry.ready === true && entry.admission.status === 'allowed')
        if (eligible.length && await deps.harness.personalExternalWorkersFull().catch(() => false)) {
          for (const entry of eligible) {
            entry.observation = { ...entry.observation, constraints: [
              ...entry.observation.constraints, '本实例三个外部工具名额已满。指定外部工具或必须用它时请等待，已登记工作仍沿用原工具。',
            ] }
          }
        }
        const result: ExecutionCapabilities = {
          schema_version: 1,
          ...(request ? { request } : {}),
          orchestration: { can_spawn: !!current.principalPermissions, scope: 'current_manager',
            reasons: current.principalPermissions ? [] : ['CAPABILITY_UNKNOWN: 新建执行器需要可信主体授权'] },
          authorization: authorizationFor(principal),
          role_capabilities: { role: 'manager', child_profiles: [...new Set(entries.flatMap(entry => entry.observation.child_profiles))] },
          execution: { implementations: entries },
        }
        if (currentSources) result.request_sources = currentSources.map(source => ({
          kind: source.kind, subject_id: source.subject_id, is_master: source.is_master, status: 'available',
          capabilities: { ...result, authorization: authorizationFor(source.resolved), execution: { implementations: entriesFor(source.resolved) } },
        }))
        return { isError: false, output: JSON.stringify(result) }
      } catch (error) { return { isError: true, output: `执行条件查询失败：${(error as Error).message}` } }
    },
  })
}
