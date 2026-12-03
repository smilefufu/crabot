/**
 * Crabot 自我认知与自我管理共享契约与常量（2026-12-03）。
 */

export const NON_AGENT_CRABOT_SKILL_NAMES: ReadonlySet<string> = new Set([
  'memory-graph-linking',
  'crabot-cli',
])

export const IRREVERSIBLE_CONFIRM_OPERATIONS = [
  'mcp:delete',
  'skill:delete',
  'provider:delete',
  'schedule:delete',
  'schedule:trigger',
  'friend:delete',
  'permission:delete',
] as const

export type IrreversibleConfirmOperation = (typeof IRREVERSIBLE_CONFIRM_OPERATIONS)[number]

export const MCP_RELOAD_SCOPE_DESCRIPTION =
  'Manager 下一轮工具目录与新建 builtin Worker 立即生效；已在途的外部 CLI Worker 保持启动时配置快照，新派发任务立即生效。'

export type McpServerRuntimeConnectionState = 'connected' | 'disconnected' | 'error' | 'stale' | 'on_demand'

export interface McpServerLiveStatus {
  readonly name: string
  readonly status: McpServerRuntimeConnectionState
  readonly tool_count: number
  readonly last_error?: string
  readonly last_connected_at?: string
  readonly last_updated_at: string
}

export interface MaskedMCPServerView {
  readonly id: string
  readonly name: string
  readonly transport: 'stdio' | 'streamable-http' | 'sse'
  readonly description?: string
  readonly command?: string
  readonly args?: readonly string[]
  readonly url?: string
  readonly env_keys: readonly string[]
  readonly header_keys: readonly string[]
  readonly managed_runtime?: 'python' | 'node'
  readonly enabled: boolean
  readonly is_builtin: boolean
  readonly is_essential: boolean
  readonly can_disable: boolean
  readonly install_method?: 'npm' | 'pip' | 'binary' | 'local' | 'market' | 'manual'
  readonly created_at: string
  readonly updated_at: string
}

export interface MaskedSkillView {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly version: string
  readonly trigger_phrases?: readonly string[]
  readonly source_type: 'builtin' | 'imported' | 'scanned'
  readonly is_builtin: boolean
  readonly is_essential: boolean
  readonly can_disable: boolean
  readonly enabled: boolean
  readonly has_previous_version: boolean
  readonly created_at: string
  readonly updated_at: string
}

export interface MaskedSkillDetailView extends MaskedSkillView {
  readonly content: string
}

export interface AdminUndoEntryView {
  readonly id: string
  readonly executed_at: string
  readonly expires_at: string
  readonly actor: string
  readonly operation: string
  readonly summary: string
  readonly preview_description: string
}

export interface UndoExecutionResult {
  readonly undone: boolean
  readonly dry_run: boolean
  readonly entry: AdminUndoEntryView
  readonly affected_domains: readonly ('mcp' | 'skills')[]
  readonly result?: unknown
}

export interface ConfirmationSideEffect {
  readonly type: string
  readonly summary: string
  readonly targets?: readonly unknown[]
}

export interface ConfirmationRequiredResult {
  readonly status: 'confirmation_required'
  readonly operation: IrreversibleConfirmOperation
  readonly confirmation_token: string
  readonly expires_at: string
  readonly side_effects: readonly ConfirmationSideEffect[]
  readonly rollback_difficulty: string
}

export interface AgentMcpCallStatusResult {
  config_revision: number
  paused_server_names: string[]
}

export interface McpCallStatusResult {
  paused_server_ids: string[]
}

export interface McpRestartResult {
  readonly restarted: boolean
  readonly status: 'connected' | 'error' | 'disabled' | 'agent_unavailable'
  readonly server_id: string
  readonly server_name: string
  readonly tool_count: number
  readonly error?: string
  readonly reload_scope: string
}

export interface ReconnectMcpServerParams {
  readonly server_id?: string
  readonly server_name: string
}

export interface ReconnectMcpServerResult {
  readonly reconnected: boolean
  readonly status: 'connected' | 'error' | 'disabled'
  readonly server_name: string
  readonly tool_count: number
  readonly error?: string
}

export interface SystemHealthSummary {
  readonly status: 'healthy' | 'degraded'
  readonly checked_at: string
  readonly config_revision: number | null
  readonly module_manager_available: boolean
  readonly modules: ReadonlyArray<{
    readonly module_id: string
    readonly module_type: string
    readonly status: string
    readonly port?: number
  }>
  readonly channels: ReadonlyArray<{
    readonly id: string
    readonly name: string
    readonly platform: string
    readonly auto_start: boolean
    readonly module_registered: boolean
  }>
  readonly counts: {
    readonly mcp_servers_total: number
    readonly mcp_servers_enabled: number
    readonly skills_total: number
    readonly skills_enabled: number
    readonly providers_total: number
    readonly schedules_total: number
    readonly friends_total: number
    readonly permission_templates_total: number
  }
  readonly warnings?: readonly string[]
}
